"""Scanner for rebuildable developer project build artifacts (node_modules, .venv, target, .next, Pods)."""

from __future__ import annotations

import hashlib
import os
import threading
import time
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from .models import DevArtifactItem, DevArtifactsScanResponse
from .safety_guard import (
    DEV_ARTIFACT_RULES,
    SafetyGuard,
    ScanCancelledError,
    batch_du_size_bytes,
    format_bytes,
)

_SF_DATALESS_FLAG = 0x40000000
_ALLOWED_HIDDEN_ARTIFACTS = frozenset(name for name in DEV_ARTIFACT_RULES if name.startswith("."))
_SKIP_ROOT_SEGMENTS = frozenset(
    {
        "library",
        ".trash",
        "pictures",
        "movies",
        "music",
        "applications",
        ".git",
    }
)


def _artifact_id(path_str: str) -> str:
    return hashlib.sha1(path_str.encode("utf-8", errors="ignore")).hexdigest()[:16]


class DevArtifactsScanner:
    """Safely discover rebuildable project dependency/build directories under user directories."""

    def __init__(self, guard: SafetyGuard) -> None:
        self.guard = guard

    def _resolve_root(self, raw_path: str | None) -> Path:
        raw = str(raw_path or "~").strip() or "~"
        expanded = os.path.abspath(self.guard.expand_home_path(raw))
        real_str = os.path.realpath(expanded)
        home_real = os.path.realpath(self.guard.home_dir)
        if not self.guard._is_under(real_str, home_real):
            raise ValueError("扫描目录必须位于当前用户主目录内")
        p = Path(real_str)
        if not p.is_dir():
            raise ValueError("目标目录不存在或不是文件夹")
        return p

    def scan(
        self,
        root_path: str = "~",
        min_age_days: int = 0,
        max_depth: int = 6,
        min_size_bytes: int = 1024 * 1024,
        cancel_event: threading.Event | None = None,
        progress_cb: Callable[[dict[str, Any]], None] | None = None,
    ) -> DevArtifactsScanResponse:
        def _check_cancel() -> None:
            if cancel_event is not None and cancel_event.is_set():
                raise ScanCancelledError("已停止当前扫描")

        root = self._resolve_root(root_path)
        root_real = os.path.realpath(root)
        home_real = os.path.realpath(self.guard.home_dir)
        try:
            root_dev = os.lstat(root_real).st_dev
        except OSError:
            root_dev = None

        candidates: list[dict[str, Any]] = []
        skipped_count = 0
        visited_dirs = 0
        now_ts = time.time()

        queue: deque[tuple[Path, int]] = deque([(root, 0)])
        while queue:
            _check_cancel()
            cur_dir, depth = queue.popleft()
            visited_dirs += 1
            if progress_cb and (visited_dirs == 1 or visited_dirs % 25 == 0):
                progress_cb(
                    {
                        "phase": "正在检索工程构建产物",
                        "current_item": str(cur_dir),
                        "files_scanned": len(candidates),
                        "bytes_scanned": 0,
                    }
                )
            try:
                with os.scandir(cur_dir) as it:
                    for entry in it:
                        _check_cancel()
                        try:
                            if entry.is_symlink():
                                continue
                            if not entry.is_dir(follow_symlinks=False):
                                continue
                            st = entry.stat(follow_symlinks=False)
                            if root_dev is not None and st.st_dev != root_dev:
                                skipped_count += 1
                                continue
                            if getattr(st, "st_flags", 0) & _SF_DATALESS_FLAG:
                                skipped_count += 1
                                continue
                            name = entry.name
                            name_low = name.lower()
                            if name_low.endswith(".app"):
                                skipped_count += 1
                                continue
                            if depth == 0 and os.path.realpath(cur_dir) == home_real and name_low in _SKIP_ROOT_SEGMENTS:
                                skipped_count += 1
                                continue
                            if name_low == ".git" or name_low in ("library", ".trash"):
                                skipped_count += 1
                                continue

                            entry_path = entry.path
                            if name in DEV_ARTIFACT_RULES:
                                ok_art, manifest_or_reason = self.guard.is_valid_dev_artifact_dir(entry_path)
                                if ok_art:
                                    manifest_name = manifest_or_reason
                                    manifest_path = Path(entry_path).parent / manifest_name
                                    try:
                                        m_stat = manifest_path.stat(follow_symlinks=False)
                                        eff_mtime = max(float(st.st_mtime), float(m_stat.st_mtime))
                                    except OSError:
                                        eff_mtime = float(st.st_mtime)
                                    age_days = max(0.0, round((now_ts - eff_mtime) / 86400.0, 1))
                                    if min_age_days > 0 and age_days < float(min_age_days):
                                        continue
                                    candidates.append(
                                        {
                                            "path": os.path.realpath(entry_path),
                                            "artifact_type": name,
                                            "manifest_file": manifest_name,
                                            "mtime": eff_mtime,
                                            "age_days": age_days,
                                        }
                                    )
                                    # Stop descending into matched dependency tree (e.g. node_modules/*/node_modules)
                                    continue

                            if name.startswith(".") and name not in _ALLOWED_HIDDEN_ARTIFACTS:
                                continue

                            if depth + 1 < max_depth:
                                queue.append((Path(entry_path), depth + 1))
                        except PermissionError:
                            skipped_count += 1
                        except OSError:
                            skipped_count += 1
            except PermissionError:
                skipped_count += 1
            except OSError:
                skipped_count += 1

        _check_cancel()
        candidate_paths = [Path(c["path"]) for c in candidates]
        sizes_map = (
            batch_du_size_bytes(candidate_paths, cancel_event=cancel_event, max_workers=4, chunk_size=12, timeout=6.0)
            if candidate_paths
            else {}
        )

        items: list[DevArtifactItem] = []
        type_counts: dict[str, int] = {}
        total_bytes = 0

        for cand in candidates:
            _check_cancel()
            art_path = cand["path"]
            size_b = int(sizes_map.get(art_path, 0) or 0)
            if size_b < min_size_bytes:
                continue

            chk = self.guard.validate_for_scan(art_path, scope="dev_artifact_cleanup")
            art_type = cand["artifact_type"]
            rule = DEV_ARTIFACT_RULES[art_type]
            project_dir = Path(art_path).parent
            mtime_iso = datetime.fromtimestamp(cand["mtime"], tz=timezone.utc).astimezone().isoformat(timespec="seconds")

            if chk.allowed:
                total_bytes += size_b
                type_counts[art_type] = type_counts.get(art_type, 0) + 1

            items.append(
                DevArtifactItem(
                    id=_artifact_id(chk.real_path),
                    artifact_type=art_type,
                    artifact_label=rule["label"],
                    project_name=project_dir.name or str(project_dir),
                    project_path=str(project_dir),
                    path=chk.real_path,
                    manifest_file=cand["manifest_file"],
                    size_bytes=size_b,
                    size_human=format_bytes(size_b),
                    modified_days_ago=cand["age_days"],
                    mtime_iso=mtime_iso,
                    rebuild_hint=rule["rebuild_hint"],
                    is_blocked=not chk.allowed,
                    block_reason=chk.reason if not chk.allowed else None,
                    scope="dev_artifact_cleanup",
                )
            )

        items.sort(key=lambda x: (-int(x.size_bytes), x.path))
        if progress_cb:
            progress_cb(
                {
                    "phase": "已完成工程构建产物整理",
                    "current_item": "",
                    "files_scanned": len(items),
                    "bytes_scanned": total_bytes,
                }
            )

        return DevArtifactsScanResponse(
            scanned_at=datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            root_path=root_real,
            min_age_days=int(min_age_days),
            total_reclaimable_bytes=total_bytes,
            total_reclaimable_human=format_bytes(total_bytes),
            items=items,
            type_counts=type_counts,
            skipped_count=skipped_count,
        )
