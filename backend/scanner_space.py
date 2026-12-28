"""Space Lens and Czkawka-inspired 3-stage Duplicate File Scanner."""

from __future__ import annotations

import hashlib
import os
import plistlib
import re
import shutil
import subprocess
import threading
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Literal

from .safety_guard import EXTERNAL_VOLUME_FORBIDDEN_NAMES

def _get_pil():
    """Lazy-import Pillow only as fallback when macOS Quartz is unavailable."""
    try:
        from PIL import Image, ImageOps

        Image.MAX_IMAGE_PIXELS = 50_000_000
        return Image, ImageOps
    except ImportError:  # pragma: no cover
        return None, None


def _has_quartz() -> bool:
    try:
        import Foundation  # noqa: F401
        import Quartz  # noqa: F401

        return True
    except ImportError:
        return False


def _compute_dhash64_quartz(image_path: Path) -> tuple[int, int, int, str] | None:
    """Compute 64-bit dHash via native macOS Quartz CGImageSource (supports HEIC/JPEG/PNG/WebP)."""
    try:
        import Foundation
        import Quartz
    except ImportError:
        return None

    try:
        url = Foundation.NSURL.fileURLWithPath_(str(image_path))
        src = Quartz.CGImageSourceCreateWithURL(url, None)
        if src is None:
            return None
        props = Quartz.CGImageSourceCopyPropertiesAtIndex(src, 0, None) or {}
        orient = int(props.get(Quartz.kCGImagePropertyOrientation, 1) or 1)
        uti = str(Quartz.CGImageSourceGetType(src) or "")
        fmt = uti.split(".")[-1].upper() if uti else image_path.suffix.lstrip(".").upper()
        if fmt == "HEIF":
            fmt = "HEIC"
        elif fmt == "TIFF":
            fmt = "TIFF"
        cg = Quartz.CGImageSourceCreateImageAtIndex(src, 0, None)
        if cg is None:
            return None
        raw_w = int(Quartz.CGImageGetWidth(cg))
        raw_h = int(Quartz.CGImageGetHeight(cg))
        if raw_w <= 0 or raw_h <= 0:
            return None
        if raw_w * raw_h > 50_000_000:
            return None
        width, height = (raw_h, raw_w) if orient in (5, 6, 7, 8) else (raw_w, raw_h)

        cs = Quartz.CGColorSpaceCreateDeviceGray()
        if cs is None:
            return None
        buf = bytearray(9 * 8)
        ctx = Quartz.CGBitmapContextCreate(buf, 9, 8, 8, 9, cs, Quartz.kCGImageAlphaNone)
        if ctx is None:
            return None
        Quartz.CGContextSetInterpolationQuality(ctx, Quartz.kCGInterpolationHigh)

        half_pi = 1.5707963267948966
        if orient == 2:
            Quartz.CGContextTranslateCTM(ctx, 9, 0)
            Quartz.CGContextScaleCTM(ctx, -1, 1)
        elif orient == 3:
            Quartz.CGContextTranslateCTM(ctx, 9, 8)
            Quartz.CGContextScaleCTM(ctx, -1, -1)
        elif orient == 4:
            Quartz.CGContextTranslateCTM(ctx, 0, 8)
            Quartz.CGContextScaleCTM(ctx, 1, -1)
        elif orient == 5:
            Quartz.CGContextTranslateCTM(ctx, 9, 8)
            Quartz.CGContextRotateCTM(ctx, half_pi)
            Quartz.CGContextScaleCTM(ctx, -1, 1)
        elif orient == 6:
            Quartz.CGContextTranslateCTM(ctx, 0, 8)
            Quartz.CGContextRotateCTM(ctx, -half_pi)
        elif orient == 7:
            Quartz.CGContextRotateCTM(ctx, -half_pi)
            Quartz.CGContextScaleCTM(ctx, -1, 1)
        elif orient == 8:
            Quartz.CGContextTranslateCTM(ctx, 9, 0)
            Quartz.CGContextRotateCTM(ctx, half_pi)

        draw_w, draw_h = (8, 9) if orient in (5, 6, 7, 8) else (9, 8)
        Quartz.CGContextDrawImage(ctx, Quartz.CGRectMake(0, 0, draw_w, draw_h), cg)

        diff = 0
        for row in range(8):
            row_start = row * 9
            for col in range(8):
                diff = (diff << 1) | (1 if buf[row_start + col] > buf[row_start + col + 1] else 0)
        return diff, width, height, fmt
    except Exception:
        return None

from .models import (
    DuplicateFileEntry,
    DuplicateGroup,
    DuplicateScanResponse,
    LocalSnapshotItem,
    LocalSnapshotsResponse,
    SimilarImageEntry,
    SimilarImageGroup,
    SimilarImageScanResponse,
    SpaceChildEntry,
    SpaceEntry,
    SpaceLensResponse,
    SpaceTypeBucket,
)

SIMILAR_IMAGE_EXTS: frozenset[str] = frozenset(
    {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tiff", ".tif", ".gif", ".heic", ".heif"}
)
from .safety_guard import (
    THUMBNAIL_ALLOWED_EXTS,
    SafetyGuard,
    ScanCancelledError,
    format_bytes,
    get_file_disk_usage,
)

EDGE_CHUNK_BYTES = 4096
FULL_CHUNK_BYTES = 65536
_SF_DATALESS = 0x40000000

_SPACE_TYPE_ORDER: tuple[tuple[str, str, str], ...] = (
    ("media", "影音与图片", "media"),
    ("disk_image", "镜像与安装包", "disk_image"),
    ("archive", "压缩归档", "archive"),
    ("model_data", "模型与数据", "model_data"),
    ("doc", "文档与代码", "doc"),
    ("other", "其他文件", "all"),
)

_SPACE_MEDIA_EXTS = frozenset({
    ".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v", ".flv", ".ts",
    ".mp3", ".wav", ".flac", ".aac", ".m4a", ".aiff", ".ogg",
    ".psd", ".ai", ".raw", ".cr2", ".nef", ".arw", ".dng", ".heic", ".tiff", ".tif", ".png", ".jpg", ".jpeg", ".gif", ".webp",
})
_SPACE_DISK_IMAGE_EXTS = frozenset({
    ".dmg", ".iso", ".img", ".pkg", ".vmdk", ".vdi", ".qcow2", ".vhdx", ".sparseimage", ".sparsebundle",
})
_SPACE_ARCHIVE_EXTS = frozenset({
    ".zip", ".tar", ".gz", ".tgz", ".xz", ".bz2", ".7z", ".rar", ".zst", ".whl",
})
_SPACE_MODEL_DATA_EXTS = frozenset({
    ".safetensors", ".gguf", ".bin", ".pt", ".pth", ".onnx", ".ckpt", ".mlmodel",
    ".parquet", ".sqlite", ".sqlite3", ".db", ".sql", ".dump",
})
_SPACE_DOC_CODE_EXTS = frozenset({
    ".pdf", ".key", ".pptx", ".ppt", ".docx", ".doc", ".xlsx", ".xls",
    ".pages", ".numbers", ".sketch", ".fig", ".xd", ".epub",
    ".md", ".txt", ".json", ".yaml", ".yml", ".py", ".js", ".ts", ".tsx", ".swift", ".rs", ".go", ".c", ".cpp", ".h",
})


def _classify_space_file_type(filename: str) -> str:
    dot_idx = filename.rfind(".")
    if dot_idx <= 0:
        return "other"
    ext = filename[dot_idx:].lower()
    if ext in _SPACE_MEDIA_EXTS:
        return "media"
    if ext in _SPACE_DISK_IMAGE_EXTS:
        return "disk_image"
    if ext in _SPACE_ARCHIVE_EXTS:
        return "archive"
    if ext in _SPACE_MODEL_DATA_EXTS:
        return "model_data"
    if ext in _SPACE_DOC_CODE_EXTS:
        return "doc"
    return "other"


def _is_cloud_placeholder(name: str, st: os.stat_result | None = None) -> bool:
    """Return True for iCloud `.icloud` stubs or macOS `SF_DATALESS` cloud files (avoid hydration)."""
    if name.startswith(".") and name.lower().endswith(".icloud"):
        return True
    if st is not None and (int(getattr(st, "st_flags", 0) or 0) & _SF_DATALESS):
        return True
    return False


def _sha256_head_tail(file_path: Path, size: int) -> str:
    """Compute SHA-256 over the first 4KB + last 4KB (Czkawka stage 2 pre-hash)."""
    h = hashlib.sha256()
    with open(file_path, "rb") as f:
        head = f.read(EDGE_CHUNK_BYTES)
        h.update(head)
        if size > EDGE_CHUNK_BYTES:
            tail_offset = max(EDGE_CHUNK_BYTES, size - EDGE_CHUNK_BYTES)
            f.seek(tail_offset)
            tail = f.read(EDGE_CHUNK_BYTES)
            h.update(tail)
    return h.hexdigest()


def _sha256_full(file_path: Path) -> str:
    """Compute full file SHA-256 hash (Czkawka stage 3 exact match)."""
    h = hashlib.sha256()
    with open(file_path, "rb") as f:
        while True:
            chunk = f.read(FULL_CHUNK_BYTES)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


class SpaceScanner:
    """Read-only space analyzer and 3-stage duplicate finder with symlink loop immunity."""

    def __init__(self, guard: SafetyGuard) -> None:
        self.guard = guard
        self.home = guard.home_dir

    def _resolve_target_dir(self, target_dir: str | None, scope_label: str) -> tuple[str, Path]:
        """Resolve directory (`~` anchored to `self.home`) and enforce HOME or safe external volume boundary."""
        raw = (target_dir or str(self.home)).strip()
        if raw == "~":
            expanded = str(self.home)
        elif raw.startswith("~/"):
            expanded = os.path.abspath(os.path.join(str(self.home), raw[2:]))
        else:
            expanded = os.path.abspath(os.path.expanduser(raw))
        real_target = os.path.realpath(expanded)
        target_path = Path(real_target)
        if not self.guard.is_allowed_space_path(real_target):
            raise ValueError(f"{scope_label}仅允许当前用户目录 ({self.home}) 或安全外接磁盘内的路径")
        if not target_path.exists() or not target_path.is_dir():
            raise ValueError(f"目标路径不是有效目录：{real_target}")
        return real_target, target_path

    def scan_space_lens(
        self,
        target_dir: str | None = None,
        min_large_mb: int = 200,
        cancel_event: threading.Event | None = None,
        progress_cb: Callable[[str, str, int, int], None] | None = None,
    ) -> SpaceLensResponse:
        raw_target = target_dir or str(self.home)
        real_target, target_path = self._resolve_target_dir(raw_target, "空间透镜")

        min_large_bytes = max(1, min_large_mb) * 1024 * 1024
        root_dev = int(os.lstat(real_target).st_dev)
        state_lock = threading.Lock()
        abort_event = threading.Event()
        global_seen_hardlinks: set[tuple[int, int]] = set()
        skipped_perm = 0
        skipped_symlink = 0
        large_files: list[SpaceEntry] = []
        type_totals: dict[str, list[int]] = {k: [0, 0] for k, _, _ in _SPACE_TYPE_ORDER}
        prog_files = 0
        prog_bytes = 0
        last_prog_ts = 0.0

        def _flush_progress(
            phase: str,
            current_item: str,
            delta_files: int = 0,
            delta_bytes: int = 0,
            force: bool = False,
        ) -> None:
            nonlocal prog_files, prog_bytes, last_prog_ts
            if delta_files or delta_bytes or force:
                now = time.monotonic()
                with state_lock:
                    prog_files += delta_files
                    prog_bytes += delta_bytes
                    if progress_cb is not None and (force or (now - last_prog_ts) >= 0.15):
                        last_prog_ts = now
                        progress_cb(phase, current_item, prog_files, prog_bytes)

        def _make_large_file(
            name: str,
            path_str: str,
            st: os.stat_result,
            phys_size: int,
            logical_size: int,
            is_sparse: bool,
        ) -> SpaceEntry:
            chk = self.guard.validate_for_scan(path_str, scope="manual_space")
            mtime_val = float(st.st_mtime)
            try:
                mtime_iso = datetime.fromtimestamp(mtime_val, timezone.utc).astimezone().isoformat(
                    timespec="seconds"
                )
            except (OSError, OverflowError, ValueError):
                mtime_iso = None
            return SpaceEntry(
                name=name,
                path=path_str,
                is_dir=False,
                size_bytes=phys_size,
                size_human=format_bytes(phys_size),
                logical_size_bytes=logical_size if is_sparse else None,
                logical_size_human=format_bytes(logical_size) if is_sparse else None,
                is_sparse=is_sparse,
                percent=0.0,
                can_trash=chk.allowed,
                block_reason=chk.reason,
                mtime=mtime_val,
                mtime_iso=mtime_iso,
            )

        def _check_cancel() -> None:
            if abort_event.is_set() or (cancel_event is not None and cancel_event.is_set()):
                raise ScanCancelledError("已停止当前扫描")

        def _format_tcc_restricted_entry(raw_p: str) -> dict[str, str]:
            known_tcc_labels = (
                ("Library/Mail", "Apple 邮件库 (Mail)"),
                ("Library/Containers/com.apple.mail/Data/Library/Mail Downloads", "Apple 邮件下载附件缓存"),
                ("Library/Messages", "信息 (Messages) 附件库"),
                ("Library/Safari", "Safari 浏览器受保护数据"),
                ("Library/Application Support/MobileSync/Backup", "iOS / iPadOS 本地设备备份"),
                (".Trash", "系统废纸篓 (~/.Trash)"),
            )
            rel = self.guard._rel_to_home(raw_p)
            display_path = f"~/{rel}" if rel else raw_p
            label = Path(raw_p).name or display_path
            if rel:
                rel_low = rel.lower()
                for prefix, friendly in known_tcc_labels:
                    if rel_low == prefix.lower() or rel_low.startswith(prefix.lower() + "/"):
                        label = friendly
                        break
            return {
                "label": label,
                "path": raw_p,
                "display_path": display_path,
            }

        perm_denied_paths: list[str] = []
        perm_denied_seen: set[str] = set()
        perm_lock = threading.Lock()

        def _record_perm_denied(raw_p: str) -> None:
            with perm_lock:
                if len(perm_denied_paths) >= 12 or raw_p in perm_denied_seen:
                    return
                perm_denied_seen.add(raw_p)
                perm_denied_paths.append(raw_p)

        def _scan_top_subdir(
            top_name: str,
            top_dir_path: Path,
        ) -> tuple[
            str,
            str,
            int,
            list[tuple[str, str, bool, int]],
            list[SpaceEntry],
            int,
            int,
            dict[tuple[int, int], tuple[int, str | None, str | None, str]],
            dict[str, list[int]],
        ]:
            local_perm = 0
            local_symlink = 0
            local_large: list[SpaceEntry] = []
            local_files = 0
            local_bytes = 0
            local_type_stats: dict[str, list[int]] = {}
            # Map (st_dev, st_ino) -> (phys_size, top_direct_child_path, large_file_path, type_key) for st_nlink > 1
            local_hardlinks: dict[tuple[int, int], tuple[int, str | None, str | None, str]] = {}

            def _record_local_file(
                st: os.stat_result,
                child_bucket_path: str,
                file_path: str,
                type_key: str,
            ) -> tuple[int, int, bool, bool]:
                phys, logical, sparse = get_file_disk_usage(st)
                if getattr(st, "st_nlink", 1) > 1:
                    ino_key = (int(st.st_dev), int(st.st_ino))
                    if ino_key in local_hardlinks:
                        return 0, logical, sparse, False
                    lf_key = file_path if phys >= min_large_bytes else None
                    local_hardlinks[ino_key] = (phys, child_bucket_path, lf_key, type_key)
                slot = local_type_stats.get(type_key)
                if slot is None:
                    local_type_stats[type_key] = [phys, 1]
                else:
                    slot[0] += phys
                    slot[1] += 1
                return phys, logical, sparse, True

            def _walk_size(start_dir: Path, bucket_path: str) -> int:
                nonlocal local_perm, local_symlink, local_files, local_bytes
                sub_sz = 0
                stack: list[Path] = [start_dir]
                while stack:
                    _check_cancel()
                    cur = stack.pop()
                    try:
                        with os.scandir(cur) as it:
                            for entry in it:
                                _check_cancel()
                                try:
                                    if entry.is_symlink():
                                        local_symlink += 1
                                        continue
                                    if entry.is_file(follow_symlinks=False):
                                        st = entry.stat(follow_symlinks=False)
                                        if int(st.st_dev) != root_dev:
                                            continue
                                        t_key = _classify_space_file_type(entry.name)
                                        phys_size, logical_size, is_sparse, first_in_subdir = _record_local_file(
                                            st, bucket_path, entry.path, t_key
                                        )
                                        sub_sz += phys_size
                                        local_files += 1
                                        local_bytes += phys_size
                                        if local_files >= 400:
                                            _flush_progress("正在统计目录体积", top_name, local_files, local_bytes)
                                            local_files = 0
                                            local_bytes = 0
                                        if first_in_subdir and phys_size >= min_large_bytes:
                                            local_large.append(
                                                _make_large_file(
                                                    entry.name,
                                                    entry.path,
                                                    st,
                                                    phys_size,
                                                    logical_size,
                                                    is_sparse,
                                                )
                                            )
                                    elif entry.is_dir(follow_symlinks=False):
                                        if ext_root_for_scan is not None:
                                            en_low = entry.name.lower()
                                            if en_low in EXTERNAL_VOLUME_FORBIDDEN_NAMES or en_low.endswith(".timemachine"):
                                                continue
                                        st = entry.stat(follow_symlinks=False)
                                        if int(st.st_dev) != root_dev:
                                            continue
                                        stack.append(Path(entry.path))
                                except PermissionError:
                                    local_perm += 1
                                    _record_perm_denied(entry.path)
                                except OSError:
                                    continue
                    except PermissionError:
                        local_perm += 1
                        _record_perm_denied(str(cur))
                    except OSError:
                        continue
                return sub_sz

            _flush_progress("正在统计目录体积", top_name, force=True)
            subtotal = 0
            direct_children: list[tuple[str, str, bool, int]] = []
            _check_cancel()
            try:
                with os.scandir(top_dir_path) as it:
                    for entry in it:
                        _check_cancel()
                        try:
                            if entry.is_symlink():
                                local_symlink += 1
                                continue
                            if entry.is_file(follow_symlinks=False):
                                st = entry.stat(follow_symlinks=False)
                                if int(st.st_dev) != root_dev:
                                    continue
                                t_key = _classify_space_file_type(entry.name)
                                phys_size, logical_size, is_sparse, first_in_subdir = _record_local_file(
                                    st, entry.path, entry.path, t_key
                                )
                                subtotal += phys_size
                                local_files += 1
                                local_bytes += phys_size
                                if local_files >= 400:
                                    _flush_progress("正在统计目录体积", top_name, local_files, local_bytes)
                                    local_files = 0
                                    local_bytes = 0
                                if phys_size > 0:
                                    direct_children.append((entry.name, entry.path, False, phys_size))
                                if first_in_subdir and phys_size >= min_large_bytes:
                                    local_large.append(
                                        _make_large_file(
                                            entry.name,
                                            entry.path,
                                            st,
                                            phys_size,
                                            logical_size,
                                            is_sparse,
                                        )
                                    )
                            elif entry.is_dir(follow_symlinks=False):
                                if ext_root_for_scan is not None:
                                    en_low = entry.name.lower()
                                    if en_low in EXTERNAL_VOLUME_FORBIDDEN_NAMES or en_low.endswith(".timemachine"):
                                        continue
                                st = entry.stat(follow_symlinks=False)
                                if int(st.st_dev) != root_dev:
                                    continue
                                sub_sz = _walk_size(Path(entry.path), entry.path)
                                subtotal += sub_sz
                                if sub_sz > 0:
                                    direct_children.append((entry.name, entry.path, True, sub_sz))
                        except PermissionError:
                            local_perm += 1
                            _record_perm_denied(entry.path)
                        except OSError:
                            continue
            except PermissionError:
                local_perm += 1
                _record_perm_denied(str(top_dir_path))
            except OSError:
                pass

            if local_files or local_bytes:
                _flush_progress("正在统计目录体积", top_name, local_files, local_bytes)
            return top_name, str(top_dir_path), subtotal, direct_children, local_large, local_perm, local_symlink, local_hardlinks, local_type_stats

        child_sizes: list[
            tuple[str, str, bool, int, int | None, bool, list[tuple[str, str, bool, int]]]
        ] = []
        top_subdirs: list[tuple[str, str]] = []
        total_bytes = 0
        top_files = 0
        top_file_bytes = 0
        ext_root_for_scan = self.guard.resolve_external_volume_root(real_target)
        _flush_progress("正在读取一级目录结构", Path(real_target).name or "~", force=True)
        _check_cancel()
        try:
            with os.scandir(target_path) as top_it:
                for entry in top_it:
                    _check_cancel()
                    try:
                        if entry.is_symlink():
                            skipped_symlink += 1
                            continue
                        if entry.is_file(follow_symlinks=False):
                            st = entry.stat(follow_symlinks=False)
                            if int(st.st_dev) != root_dev:
                                continue
                            sz, logical_sz, is_sparse = get_file_disk_usage(st)
                            counted_top = True
                            if getattr(st, "st_nlink", 1) > 1:
                                ino_key = (int(st.st_dev), int(st.st_ino))
                                if ino_key in global_seen_hardlinks:
                                    sz = 0
                                    counted_top = False
                                else:
                                    global_seen_hardlinks.add(ino_key)
                            if counted_top:
                                t_key = _classify_space_file_type(entry.name)
                                type_totals[t_key][0] += sz
                                type_totals[t_key][1] += 1
                            total_bytes += sz
                            top_files += 1
                            top_file_bytes += sz
                            child_sizes.append(
                                (entry.name, entry.path, False, sz, logical_sz if is_sparse else None, is_sparse, [])
                            )
                            if sz >= min_large_bytes:
                                large_files.append(
                                    _make_large_file(
                                        entry.name,
                                        entry.path,
                                        st,
                                        sz,
                                        logical_sz,
                                        is_sparse,
                                    )
                                )
                        elif entry.is_dir(follow_symlinks=False):
                            if ext_root_for_scan is not None:
                                en_low = entry.name.lower()
                                if en_low in EXTERNAL_VOLUME_FORBIDDEN_NAMES or en_low.endswith(".timemachine"):
                                    continue
                            st = entry.stat(follow_symlinks=False)
                            if int(st.st_dev) != root_dev:
                                continue
                            top_subdirs.append((entry.name, entry.path))
                    except PermissionError:
                        skipped_perm += 1
                        _record_perm_denied(entry.path)
                    except OSError:
                        continue
        except PermissionError:
            skipped_perm += 1
            _record_perm_denied(str(target_path))

        if top_files or top_file_bytes:
            _flush_progress("正在统计目录体积", Path(real_target).name or "~", top_files, top_file_bytes, force=True)

        subdir_results: list[
            tuple[
                str,
                str,
                int,
                list[tuple[str, str, bool, int]],
                list[SpaceEntry],
                int,
                int,
                dict[tuple[int, int], tuple[int, str | None, str | None, str]],
                dict[str, list[int]],
            ]
        ] = []
        if len(top_subdirs) == 1:
            dname, dpath = top_subdirs[0]
            subdir_results.append(_scan_top_subdir(dname, Path(dpath)))
        elif len(top_subdirs) > 1:
            workers = min(4, len(top_subdirs))
            pool = ThreadPoolExecutor(max_workers=workers)
            futures = [pool.submit(_scan_top_subdir, dname, Path(dpath)) for dname, dpath in top_subdirs]
            try:
                for fut in as_completed(futures):
                    _check_cancel()
                    subdir_results.append(fut.result())
            except BaseException:
                abort_event.set()
                if cancel_event is not None:
                    cancel_event.set()
                for f in futures:
                    f.cancel()
                pool.shutdown(wait=False, cancel_futures=True)
                raise
            else:
                pool.shutdown(wait=True)

        # Deterministically sort subdirs before hardlink dedup so ownership is 100% repeatable
        subdir_results.sort(key=lambda item: (item[0], item[1]))
        for t_name, t_path, sz, direct_children, l_large, l_perm, l_sym, l_hardlinks, l_types in subdir_results:
            skipped_perm += l_perm
            skipped_symlink += l_sym
            for tk, (tb, tc) in l_types.items():
                if tk in type_totals:
                    type_totals[tk][0] += tb
                    type_totals[tk][1] += tc
            if l_hardlinks:
                dc_deduct: dict[str, int] = defaultdict(int)
                removed_large: set[str] = set()
                for ino_key, (h_phys, dc_path, lf_path, h_tkey) in l_hardlinks.items():
                    if ino_key in global_seen_hardlinks:
                        sz = max(0, sz - h_phys)
                        if h_tkey in type_totals:
                            type_totals[h_tkey][0] = max(0, type_totals[h_tkey][0] - h_phys)
                            type_totals[h_tkey][1] = max(0, type_totals[h_tkey][1] - 1)
                        if dc_path and h_phys > 0:
                            dc_deduct[dc_path] += h_phys
                        if lf_path:
                            removed_large.add(lf_path)
                    else:
                        global_seen_hardlinks.add(ino_key)
                if dc_deduct:
                    direct_children = [
                        (cn, cp, cis_dir, max(0, csz - dc_deduct.get(cp, 0)))
                        for cn, cp, cis_dir, csz in direct_children
                    ]
                    direct_children = [c for c in direct_children if c[3] > 0]
                if removed_large:
                    l_large = [lf for lf in l_large if lf.path not in removed_large]
            total_bytes += sz
            large_files.extend(l_large)
            child_sizes.append((t_name, t_path, True, sz, None, False, direct_children))

        _flush_progress("正在聚合双环占比与大文件排行", "", force=True)
        child_sizes.sort(key=lambda x: (-x[3], x[0]))
        top_entries: list[SpaceEntry] = []
        denom = total_bytes if total_bytes > 0 else 1
        for name, cpath, is_dir, sz, logical_sz, is_sparse, raw_children in child_sizes[:20]:
            chk = self.guard.validate_for_scan(cpath, scope="manual_space")
            sub_entries: list[SpaceChildEntry] = []
            if is_dir and sz > 0 and raw_children:
                sorted_kids = sorted(raw_children, key=lambda c: c[3], reverse=True)
                for kname, kpath, kis_dir, ksz in sorted_kids[:5]:
                    if ksz <= 0:
                        continue
                    sub_entries.append(
                        SpaceChildEntry(
                            name=kname,
                            path=kpath,
                            is_dir=kis_dir,
                            size_bytes=ksz,
                            size_human=format_bytes(ksz),
                            percent=round((ksz / denom) * 100.0, 2),
                            parent_percent=round((ksz / sz) * 100.0, 2),
                        )
                    )
            top_entries.append(
                SpaceEntry(
                    name=name,
                    path=cpath,
                    is_dir=is_dir,
                    size_bytes=sz,
                    size_human=format_bytes(sz),
                    logical_size_bytes=logical_sz,
                    logical_size_human=format_bytes(logical_sz) if logical_sz is not None else None,
                    is_sparse=is_sparse,
                    percent=round((sz / denom) * 100.0, 2),
                    can_trash=chk.allowed,
                    block_reason=chk.reason,
                    children=sub_entries,
                )
            )

        large_files.sort(key=lambda x: (-x.size_bytes, x.path))
        for lf in large_files:
            lf.percent = round((lf.size_bytes / denom) * 100.0, 2)

        # Build breadcrumbs relative to external volume root or home_dir
        if ext_root_for_scan is not None:
            ext_root_path = Path(ext_root_for_scan)
            vol_label = ext_root_path.name or ext_root_for_scan
            breadcrumbs: list[dict[str, str]] = [{"name": vol_label, "path": ext_root_for_scan}]
            try:
                rel_ext = os.path.relpath(real_target, ext_root_for_scan)
            except ValueError:
                rel_ext = "."
            if rel_ext and rel_ext != "." and not rel_ext.startswith(".."):
                acc = ext_root_path
                for part in Path(rel_ext).parts:
                    acc = acc / part
                    breadcrumbs.append({"name": part, "path": str(acc)})
            parent_path = (
                str(target_path.parent)
                if os.path.realpath(real_target) != os.path.realpath(ext_root_for_scan)
                and self.guard._is_under(str(target_path.parent), ext_root_for_scan)
                else None
            )
        else:
            breadcrumbs = [{"name": "~", "path": str(self.home)}]
            rel = self.guard._rel_to_home(real_target)
            if rel:
                acc = self.home
                for part in Path(rel).parts:
                    acc = acc / part
                    breadcrumbs.append({"name": part, "path": str(acc)})

            parent_path = (
                str(target_path.parent)
                if real_target != str(self.home) and self.guard._is_under(str(target_path.parent), str(self.home))
                else None
            )

        space_trend = None
        if real_target == str(self.home):
            mount = "/System/Volumes/Data" if os.path.exists("/System/Volumes/Data") else str(self.home)
            try:
                du = shutil.disk_usage(mount)
                du_total = du.total
                du_free = du.free
                du_used = du.total - du.free
            except OSError:
                du_total = total_bytes
                du_free = 0
                du_used = total_bytes
            top_dirs_map = {e.name: e.size_bytes for e in top_entries if e.is_dir}
            self.guard.storage.record_space_trend(
                used_bytes=du_used,
                total_bytes=du_total,
                free_bytes=du_free,
                top_dirs=top_dirs_map,
            )
            space_trend = self.guard.storage.summarize_space_trend()

        type_breakdown: list[SpaceTypeBucket] = []
        for t_key, t_label, lf_filter in _SPACE_TYPE_ORDER:
            tb, tc = type_totals.get(t_key, [0, 0])
            if tc <= 0 and tb <= 0:
                continue
            type_breakdown.append(
                SpaceTypeBucket(
                    key=t_key,
                    label=t_label,
                    size_bytes=tb,
                    size_human=format_bytes(tb),
                    percent=round((tb / denom) * 100.0, 1) if total_bytes > 0 else 0.0,
                    file_count=tc,
                    large_filter_key=lf_filter,
                )
            )
        type_breakdown.sort(key=lambda b: (-b.size_bytes, b.key))

        tcc_restricted_dirs = [_format_tcc_restricted_entry(p) for p in perm_denied_paths]
        return SpaceLensResponse(
            current_path=raw_target,
            real_path=real_target,
            parent_path=parent_path,
            breadcrumbs=breadcrumbs,
            total_size_bytes=total_bytes,
            total_size_human=format_bytes(total_bytes),
            top_entries=top_entries,
            large_files=large_files[:100],
            skipped_permission_count=skipped_perm,
            skipped_symlink_count=skipped_symlink,
            scanned_at=datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            space_trend=space_trend,
            file_type_breakdown=type_breakdown,
            tcc_restricted_dirs=tcc_restricted_dirs,
        )

    def scan_duplicates(
        self,
        target_dir: str,
        min_size_kb: int = 1,
        cancel_event: threading.Event | None = None,
        progress_cb: Callable[[str, str, int, int], None] | None = None,
    ) -> DuplicateScanResponse:
        """Czkawka 3-stage duplicate finder:
        Stage 1: Group regular files by byte size.
        Stage 2: Compute 4KB head + 4KB tail SHA-256 pre-hash.
        Stage 3: Compute full SHA-256 hash only for remaining collisions.
        """
        def _check_cancel() -> None:
            if cancel_event is not None and cancel_event.is_set():
                raise ScanCancelledError("已停止当前扫描")

        real_target, target_path = self._resolve_target_dir(target_dir, "重复文件扫描")

        min_bytes = max(1, min_size_kb * 1024)
        total_files_scanned = 0
        scanned_bytes = 0
        last_prog_ts = 0.0

        def _emit_dup(phase: str, cur_item: str, files_n: int, bytes_n: int, force: bool = False) -> None:
            nonlocal last_prog_ts
            if progress_cb is None:
                return
            now = time.monotonic()
            if force or (now - last_prog_ts) >= 0.15:
                last_prog_ts = now
                progress_cb(phase, cur_item, files_n, bytes_n)

        root_dev = int(os.lstat(real_target).st_dev)
        exclusions = self.guard.storage.get_exclusion_norm_paths()
        seen_inodes: set[tuple[int, int]] = set()
        skipped_cloud = 0
        _emit_dup("遍历目录并按大小初筛", target_path.name or "~", 0, 0, force=True)

        # Stage 1: Group by file size (deduplicating hard links pointing to identical physical inode)
        by_size: dict[int, list[Path]] = defaultdict(list)
        stack: list[Path] = [target_path]
        while stack:
            _check_cancel()
            cur = stack.pop()
            try:
                with os.scandir(cur) as it:
                    for entry in it:
                        _check_cancel()
                        try:
                            if entry.is_symlink():
                                continue
                            ep = Path(entry.path)
                            if exclusions:
                                ep_norm = self.guard.storage._norm_key(str(ep))
                                if any(ep_norm == ex or ep_norm.startswith(ex.rstrip("/") + "/") for ex in exclusions):
                                    continue
                            if entry.is_dir(follow_symlinks=False):
                                st_dir = entry.stat(follow_symlinks=False)
                                if int(st_dir.st_dev) != root_dev:
                                    continue
                                e_real = os.path.realpath(ep)
                                # Skip sensitive/proxy/high-risk/klear/chat-db protected folders during traversal
                                if self.guard._is_absolute_forbidden(e_real, allow_external_volume=True):
                                    continue
                                if self.guard.is_klear_self_path(e_real):
                                    continue
                                if self.guard.is_proxy_protected(e_real, scope="manual_duplicate"):
                                    continue
                                if self.guard.is_browser_state_protected(e_real):
                                    continue
                                if self.guard.is_chat_core_protected(e_real, scope="manual_duplicate"):
                                    continue
                                if self.guard.is_high_risk_protected(e_real, scope="manual_duplicate"):
                                    continue
                                stack.append(ep)
                            elif entry.is_file(follow_symlinks=False):
                                st = entry.stat(follow_symlinks=False)
                                if int(st.st_dev) != root_dev:
                                    continue
                                if _is_cloud_placeholder(entry.name, st):
                                    skipped_cloud += 1
                                    continue
                                if getattr(st, "st_nlink", 1) > 1:
                                    ino_key = (int(st.st_dev), int(st.st_ino))
                                    if ino_key in seen_inodes:
                                        continue
                                    seen_inodes.add(ino_key)
                                total_files_scanned += 1
                                scanned_bytes += max(0, int(st.st_size))
                                if total_files_scanned % 400 == 0:
                                    _emit_dup(
                                        "遍历目录并按大小初筛",
                                        cur.name or "~",
                                        total_files_scanned,
                                        scanned_bytes,
                                    )
                                if st.st_size >= min_bytes:
                                    by_size[st.st_size].append(ep)
                        except OSError:
                            continue
            except OSError:
                continue

        stage1_candidates = [
            (sz, paths) for sz, paths in by_size.items() if len(paths) > 1
        ]
        stage1_file_count = sum(len(paths) for _, paths in stage1_candidates)
        _emit_dup("计算头尾 SHA-256 预哈希", f"{stage1_file_count} 个同大小候选", total_files_scanned, scanned_bytes, force=True)

        # Stage 2: Head+Tail 4KB partial SHA-256
        by_partial: dict[tuple[int, str], list[Path]] = defaultdict(list)
        prehashed = 0
        for sz, paths in stage1_candidates:
            for fp in paths:
                _check_cancel()
                try:
                    ph = _sha256_head_tail(fp, sz)
                    by_partial[(sz, ph)].append(fp)
                    prehashed += 1
                    if prehashed % 40 == 0:
                        _emit_dup("计算头尾 SHA-256 预哈希", f"{prehashed}/{stage1_file_count} · {fp.name}", total_files_scanned, scanned_bytes)
                except OSError:
                    continue

        stage2_candidates = [
            (sz, paths) for (sz, _), paths in by_partial.items() if len(paths) > 1
        ]
        stage2_file_count = sum(len(paths) for _, paths in stage2_candidates)
        _emit_dup("校验完整 SHA-256 指纹", f"{stage2_file_count} 个预哈希碰撞项", total_files_scanned, scanned_bytes, force=True)

        # Stage 3: Full SHA-256
        by_full: dict[tuple[int, str], list[Path]] = defaultdict(list)
        fullhashed = 0
        for sz, paths in stage2_candidates:
            for fp in paths:
                _check_cancel()
                try:
                    fh = _sha256_full(fp)
                    by_full[(sz, fh)].append(fp)
                    fullhashed += 1
                    if fullhashed % 10 == 0:
                        _emit_dup("校验完整 SHA-256 指纹", f"{fullhashed}/{stage2_file_count} · {fp.name}", total_files_scanned, scanned_bytes)
                except OSError:
                    continue

        groups: list[DuplicateGroup] = []
        total_wasted = 0
        stage3_file_count = 0

        for (sz, full_hash), paths in by_full.items():
            if len(paths) < 2:
                continue
            stage3_file_count += len(paths)
            entries: list[DuplicateFileEntry] = []
            for fp in paths:
                try:
                    mtime = fp.stat(follow_symlinks=False).st_mtime
                except OSError:
                    mtime = 0.0
                chk = self.guard.validate_for_scan(str(fp), scope="manual_duplicate")
                entries.append(
                    DuplicateFileEntry(
                        path=str(fp),
                        name=fp.name,
                        mtime=mtime,
                        mtime_iso=datetime.fromtimestamp(mtime, tz=timezone.utc)
                        .astimezone()
                        .isoformat(timespec="seconds"),
                        can_trash=chk.allowed,
                        block_reason=chk.reason,
                    )
                )
            entries.sort(key=lambda e: (e.mtime, len(e.path), e.path))
            wasted = sz * (len(entries) - 1)
            total_wasted += wasted
            has_different_names = len({e.name for e in entries}) > 1
            is_image = Path(entries[0].name).suffix.lower() in THUMBNAIL_ALLOWED_EXTS
            groups.append(
                DuplicateGroup(
                    group_id=full_hash[:12],
                    sha256=full_hash,
                    size_bytes=sz,
                    size_human=format_bytes(sz),
                    wasted_bytes=wasted,
                    wasted_human=format_bytes(wasted),
                    has_different_names=has_different_names,
                    is_image=is_image,
                    files=entries,
                )
            )

        groups.sort(key=lambda g: g.wasted_bytes, reverse=True)
        self.guard.register_duplicate_groups([[e.path for e in g.files] for g in groups], mode="exact")

        return DuplicateScanResponse(
            target_path=real_target,
            scanned_at=datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            funnel={
                "total_files_scanned": total_files_scanned,
                "stage1_size_candidates": stage1_file_count,
                "stage2_partial_hash_candidates": stage2_file_count,
                "stage3_exact_duplicate_files": stage3_file_count,
                "skipped_cloud_placeholders": skipped_cloud,
            },
            total_groups=len(groups),
            total_wasted_bytes=total_wasted,
            total_wasted_human=format_bytes(total_wasted),
            groups=groups,
        )

    def scan_similar_images(
        self,
        target_dir: str,
        sensitivity: Literal["strict", "relaxed"] = "strict",
        min_size_kb: int = 10,
        cancel_event: threading.Event | None = None,
    ) -> SimilarImageScanResponse:
        """Find visually similar images using 64-bit dHash + Hamming clustering (Quartz native with PIL fallback)."""
        if not _has_quartz():
            img_cls, _ = _get_pil()
            if img_cls is None:
                raise ValueError("图片相似分析引擎尚未就绪，请检查系统 Quartz/图形环境")

        real_target, target_path = self._resolve_target_dir(target_dir, "相似图片分析")
        exclusions = self.guard.storage.get_exclusion_norm_paths()

        max_distance = 6 if sensitivity == "strict" else 12
        min_bytes = max(0, min_size_kb) * 1024
        skipped_roots = {
            os.path.realpath(self.home / ".Trash"),
            os.path.realpath(self.home / "Library" / "Containers" / "com.docker.docker"),
        }

        def _check_cancel() -> None:
            if cancel_event is not None and cancel_event.is_set():
                raise ScanCancelledError("相似图片扫描已取消")

        root_dev = int(os.lstat(real_target).st_dev)
        candidates: list[dict[str, Any]] = []
        total_images_scanned = 0
        skipped_cloud = 0
        seen_inodes: set[tuple[int, int]] = set()

        def _same_dev_dir(dpath: str) -> bool:
            try:
                return int(os.lstat(dpath).st_dev) == root_dev
            except OSError:
                return False

        ext_root_sim = self.guard.resolve_external_volume_root(real_target)
        for root, dirs, files in os.walk(real_target, followlinks=False):
            _check_cancel()
            next_dirs: list[str] = []
            for d in dirs:
                d_full = os.path.join(root, d)
                if os.path.islink(d_full) or d in {".git", ".Trash"}:
                    continue
                if ext_root_sim is not None:
                    d_low = d.lower()
                    if d_low in EXTERNAL_VOLUME_FORBIDDEN_NAMES or d_low.endswith(".timemachine"):
                        continue
                d_real = os.path.realpath(d_full)
                if d_real in skipped_roots or not _same_dev_dir(d_full):
                    continue
                if exclusions:
                    d_norm = self.guard.storage._norm_key(d_real)
                    if any(d_norm == ex or d_norm.startswith(ex.rstrip("/") + "/") for ex in exclusions):
                        continue
                next_dirs.append(d)
            dirs[:] = next_dirs
            for fname in files:
                _check_cancel()
                if Path(fname).suffix.lower() not in SIMILAR_IMAGE_EXTS:
                    continue
                fp = Path(root) / fname
                try:
                    if fp.is_symlink():
                        continue
                    st = fp.stat(follow_symlinks=False)
                    if int(st.st_dev) != root_dev or not os.path.isfile(fp):
                        continue
                    if _is_cloud_placeholder(fname, st):
                        skipped_cloud += 1
                        continue
                    if st.st_size < min_bytes:
                        continue
                    if getattr(st, "st_nlink", 1) > 1:
                        ino_key = (int(st.st_dev), int(st.st_ino))
                        if ino_key in seen_inodes:
                            continue
                        seen_inodes.add(ino_key)
                except OSError:
                    continue

                chk = self.guard.validate_for_scan(str(fp), scope="manual_duplicate")
                if not chk.allowed:
                    continue

                total_images_scanned += 1
                info = compute_dhash64(fp)
                if info is None:
                    continue
                dhash, w, h, fmt_label = info
                candidates.append(
                    {
                        "path": str(fp),
                        "name": fp.name,
                        "size_bytes": st.st_size,
                        "width": w,
                        "height": h,
                        "resolution": f"{w}×{h}",
                        "format_label": fmt_label,
                        "mtime": st.st_mtime,
                        "dhash": dhash,
                        "can_trash": chk.allowed,
                        "block_reason": chk.reason,
                    }
                )

        clusters = cluster_similar_images(candidates, max_distance=max_distance, cancel_event=cancel_event)
        groups: list[SimilarImageGroup] = []
        total_reclaimable = 0

        for cidx, members in enumerate(clusters):
            if len(members) < 2:
                continue
            # Best quality first: highest pixel count -> largest size -> earliest mtime
            members.sort(key=lambda m: (-(m["width"] * m["height"]), -m["size_bytes"], m["mtime"], m["path"]))

            # Compute actual max Hamming distance observed in this cluster
            obs_dist = 0
            for i in range(len(members)):
                for j in range(i + 1, len(members)):
                    d = (members[i]["dhash"] ^ members[j]["dhash"]).bit_count()
                    if d > obs_dist:
                        obs_dist = d

            entries: list[SimilarImageEntry] = []
            for midx, m in enumerate(members):
                entries.append(
                    SimilarImageEntry(
                        path=m["path"],
                        name=m["name"],
                        size_bytes=m["size_bytes"],
                        size_human=format_bytes(m["size_bytes"]),
                        width=m["width"],
                        height=m["height"],
                        resolution=m["resolution"],
                        format_label=m["format_label"],
                        mtime=m["mtime"],
                        mtime_iso=datetime.fromtimestamp(m["mtime"], tz=timezone.utc)
                        .astimezone()
                        .isoformat(timespec="seconds"),
                        is_recommended_keep=(midx == 0),
                        can_trash=m["can_trash"],
                        block_reason=m["block_reason"],
                    )
                )

            reclaimable = sum(e.size_bytes for e in entries[1:])
            total_reclaimable += reclaimable
            gid = hashlib.sha256(f"{members[0]['dhash']}:{cidx}:{members[0]['path']}".encode()).hexdigest()[:12]
            groups.append(
                SimilarImageGroup(
                    group_id=gid,
                    max_distance=obs_dist,
                    reclaimable_bytes=reclaimable,
                    reclaimable_human=format_bytes(reclaimable),
                    files=entries,
                )
            )

        groups.sort(key=lambda g: g.reclaimable_bytes, reverse=True)
        self.guard.register_duplicate_groups([[e.path for e in g.files] for g in groups], mode="similar")

        return SimilarImageScanResponse(
            target_path=real_target,
            sensitivity=sensitivity,
            scanned_at=datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            total_images_scanned=total_images_scanned,
            skipped_cloud_count=skipped_cloud,
            total_groups=len(groups),
            total_reclaimable_bytes=total_reclaimable,
            total_reclaimable_human=format_bytes(total_reclaimable),
            groups=groups,
        )

    @staticmethod
    def list_local_snapshots() -> LocalSnapshotsResponse:
        """Read APFS local snapshots on / without root privileges."""
        thin_cmd = "tmutil thinlocalsnapshots / 10000000000 4"
        try:
            proc = subprocess.run(
                ["tmutil", "listlocalsnapshots", "/"],
                capture_output=True,
                text=True,
                timeout=8,
                check=False,
            )
            output = proc.stdout or ""
        except Exception:
            output = ""

        snaps = parse_local_snapshots(output)
        purgeable_bytes = _read_apfs_purgeable_bytes()
        purgeable_human = format_bytes(purgeable_bytes)
        if snaps:
            explanation = (
                "删除大文件后若「系统数据」或可用空间未立刻回升，通常是 APFS 本地快照仍在临时保留历史数据块；"
                "系统会在存储紧张时自动收回，也可手动复制下方命令按时间逐个移除或整体瘦身。"
            )
        elif purgeable_bytes > 0:
            explanation = (
                f"当前 APFS 卷仍有约 {purgeable_human} 系统可自动回收空间（Purgeable），"
                "并非实际残留文件；磁盘紧张时 macOS 会自动腾出这部分空间。"
            )
        else:
            explanation = "未检测到阻塞空间回收的 APFS 本地快照。"
        return LocalSnapshotsResponse(
            checked_at=datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            count=len(snaps),
            has_snapshots=len(snaps) > 0,
            snapshots=snaps,
            thin_command=thin_cmd,
            notice=(
                "系统在更新或备份前自动留下的还原点，通常系统会在空间紧张时自动释放；如急需腾出空间可手动清理"
                if snaps
                else "未发现隐藏本地快照，系统空间干净"
            ),
            purgeable_bytes=purgeable_bytes,
            purgeable_human=purgeable_human,
            explanation=explanation,
        )

    @staticmethod
    def thin_local_snapshots() -> dict[str, Any]:
        """Thin local APFS snapshots via transparent one-time macOS administrator prompt."""
        cmd_text = "tmutil thinlocalsnapshots / 10000000000 4"
        osa_script = f'do shell script "{cmd_text}" with administrator privileges'
        try:
            proc = subprocess.run(
                ["osascript", "-e", osa_script],
                capture_output=True,
                text=True,
                timeout=90,
                check=False,
            )
            rc = proc.returncode
            out = (proc.stdout or "").strip()
            err = (proc.stderr or "").strip()
        except Exception as exc:
            return {
                "success": False,
                "command": cmd_text,
                "message": f"未能完成快照空间释放：{exc}",
                "output": "",
            }

        if rc == 0:
            return {
                "success": True,
                "command": cmd_text,
                "message": "已完成系统本地快照空间释放（不会影响个人文件）。",
                "output": out,
            }
        return {
            "success": False,
            "command": cmd_text,
            "message": f"未完成授权或执行失败：{err or '用户取消'}",
            "output": out,
        }


def compute_dhash64(image_path: Path) -> tuple[int, int, int, str] | None:
    """Compute 64-bit difference hash (dHash) using native macOS Quartz (or Pillow fallback)."""
    q_res = _compute_dhash64_quartz(image_path)
    if q_res is not None:
        return q_res

    Image, ImageOps = _get_pil()
    if Image is None or ImageOps is None:
        return None
    try:
        with Image.open(image_path) as raw_img:
            fmt = (raw_img.format or image_path.suffix.lstrip(".")).upper()
            img = ImageOps.exif_transpose(raw_img)
            width, height = img.size
            gray = img.convert("L").resize((9, 8), Image.Resampling.LANCZOS)
            pixels = (
                list(gray.get_flattened_data())
                if hasattr(gray, "get_flattened_data")
                else list(gray.getdata())
            )
        diff = 0
        for row in range(8):
            row_start = row * 9
            for col in range(8):
                left = pixels[row_start + col]
                right = pixels[row_start + col + 1]
                diff = (diff << 1) | (1 if left > right else 0)
        return diff, width, height, fmt
    except Exception:
        return None


def cluster_similar_images(
    items: list[dict[str, Any]],
    max_distance: int,
    cancel_event: threading.Event | None = None,
) -> list[list[dict[str, Any]]]:
    """Group items by 64-bit dHash Hamming distance using 4x16-bit Multi-Index Hashing & cancellation."""
    n = len(items)
    if n < 2:
        return []
    parent = list(range(n))

    def _check_cancel() -> None:
        if cancel_event is not None and cancel_event.is_set():
            raise ScanCancelledError("相似图片聚类已取消")

    def _find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def _union(a: int, b: int) -> None:
        ra, rb = _find(a), _find(b)
        if ra != rb:
            parent[rb] = ra

    hashes = [int(it["dhash"]) for it in items]

    if n <= 350:
        for i in range(n):
            if i % 50 == 0:
                _check_cancel()
            hi = hashes[i]
            for j in range(i + 1, n):
                if (hi ^ hashes[j]).bit_count() <= max_distance:
                    _union(i, j)
    elif max_distance <= 7:
        # 4x16-bit Multi-Index Hashing: Hamming <= 7 guarantees at least one 16-bit band has <= 1 differing bit
        band_tables: list[dict[int, list[int]]] = [defaultdict(list) for _ in range(4)]
        for idx, h in enumerate(hashes):
            if idx % 200 == 0:
                _check_cancel()
            for b in range(4):
                seg = (h >> (b * 16)) & 0xFFFF
                band_tables[b][seg].append(idx)

        for idx, h in enumerate(hashes):
            if idx % 100 == 0:
                _check_cancel()
            seen_candidates: set[int] = set()
            for b in range(4):
                seg = (h >> (b * 16)) & 0xFFFF
                for c_idx in band_tables[b].get(seg, ()):
                    if c_idx > idx:
                        seen_candidates.add(c_idx)
                for bit in range(16):
                    for c_idx in band_tables[b].get(seg ^ (1 << bit), ()):
                        if c_idx > idx:
                            seen_candidates.add(c_idx)
            for c_idx in seen_candidates:
                if (h ^ hashes[c_idx]).bit_count() <= max_distance:
                    _union(idx, c_idx)
    else:
        # For wider distance (e.g. 12), use 4x16-bit coarse grouping + 8x8-bit exact/1-bit MIH (12//8=1 guaranteed)
        band_tables_8: list[dict[int, list[int]]] = [defaultdict(list) for _ in range(8)]
        for idx, h in enumerate(hashes):
            if idx % 200 == 0:
                _check_cancel()
            for b in range(8):
                seg = (h >> (b * 8)) & 0xFF
                band_tables_8[b][seg].append(idx)

        for idx, h in enumerate(hashes):
            if idx % 100 == 0:
                _check_cancel()
            seen_candidates: set[int] = set()
            for b in range(8):
                seg = (h >> (b * 8)) & 0xFF
                for c_idx in band_tables_8[b].get(seg, ()):
                    if c_idx > idx:
                        seen_candidates.add(c_idx)
                if max_distance < 16:
                    for bit in range(8):
                        for c_idx in band_tables_8[b].get(seg ^ (1 << bit), ()):
                            if c_idx > idx:
                                seen_candidates.add(c_idx)
            for c_idx in seen_candidates:
                if (h ^ hashes[c_idx]).bit_count() <= max_distance:
                    _union(idx, c_idx)

    buckets: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for idx, it in enumerate(items):
        buckets[_find(idx)].append(it)
    return [grp for grp in buckets.values() if len(grp) >= 2]


SNAPSHOT_TIME_RE = re.compile(r"(\d{4}-\d{2}-\d{2})-(\d{2})(\d{2})(\d{2})")


def _read_apfs_purgeable_bytes() -> int:
    """Read zero-sudo APFS purgeable space estimate on / via `diskutil info -plist /`."""
    try:
        proc = subprocess.run(
            ["diskutil", "info", "-plist", "/"],
            capture_output=True,
            timeout=5,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout:
            return 0
        plist = plistlib.loads(proc.stdout)
        if not isinstance(plist, dict):
            return 0
        explicit = plist.get("APFSVolumePurgeableSpace") or plist.get("PurgeableSpace")
        if isinstance(explicit, (int, float)) and explicit > 0:
            return int(explicit)
        avail = plist.get("APFSContainerFree")
        vol_avail = plist.get("VolumeAvailableSpace")
        vol_free = plist.get("VolumeFreeSpace")
        if isinstance(vol_avail, (int, float)) and isinstance(vol_free, (int, float)):
            diff = int(vol_avail) - int(vol_free)
            if diff > 0:
                return diff
        if isinstance(vol_avail, (int, float)) and isinstance(avail, (int, float)):
            diff = int(vol_avail) - int(avail)
            if diff > 0:
                return diff
    except Exception:
        return 0
    return 0


def parse_local_snapshots(output: str) -> list[LocalSnapshotItem]:
    """Parse `tmutil listlocalsnapshots /` lines into user-friendly snapshot items."""
    items: list[LocalSnapshotItem] = []
    for raw_line in (output or "").splitlines():
        line = raw_line.strip()
        if not line or line.lower().startswith("snapshots for"):
            continue
        if "com.apple." not in line and "." not in line:
            continue
        m = SNAPSHOT_TIME_RE.search(line)
        ts_label = f"{m.group(1)} {m.group(2)}:{m.group(3)}:{m.group(4)}" if m else "时间未知（系统还原点）"
        delete_cmd = f"tmutil deletelocalsnapshots {m.group(0)}" if m else ""
        lower = line.lower()
        kind = "Time Machine 本地快照" if "timemachine" in lower else "系统更新/内部还原点"
        items.append(
            LocalSnapshotItem(
                name=line,
                timestamp_label=ts_label,
                kind=kind,
                delete_command=delete_cmd,
            )
        )
    return items
