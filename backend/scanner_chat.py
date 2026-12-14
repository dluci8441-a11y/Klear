"""Read-only space breakdown & tiered safe cleaner for 8 mainstream macOS chat/collaboration apps."""

from __future__ import annotations

import hashlib
import os
import plistlib
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal

from .chat_registry import (
    CHAT_TOOL_SPEC_BY_ID,
    CHAT_TOOL_SPECS,
    UNIVERSAL_CHAT_STORAGE_TIP,
    ChatToolSpec,
)
from .models import ChatAppSummary, ChatAppsScanResponse, ChatCleanupItem
from .safety_guard import (
    THUMBNAIL_ALLOWED_EXTS,
    SafetyGuard,
    format_bytes,
    get_file_disk_usage,
    safe_stat_status,
)
from .scanner_space import ScanCancelledError

WECHAT_STORAGE_TIP = UNIVERSAL_CHAT_STORAGE_TIP
OLD_MEDIA_MIN_AGE_DAYS = 30.0
OLD_MEDIA_MIN_BYTES = 1 * 1024 * 1024  # 1 MB threshold for received videos/files/images


def _chat_item_id(app_id: str, path: str) -> str:
    return hashlib.sha1(f"chat:{app_id}:{path}".encode("utf-8")).hexdigest()[:12]


def _check_cancelled(cancel_event: threading.Event | None) -> None:
    if cancel_event is not None and cancel_event.is_set():
        raise ScanCancelledError("已停止当前扫描")


def _scandir_fallback_size(
    path: Path,
    cancel_event: threading.Event | None = None,
    max_entries: int = 12000,
    timeout: float = 1.8,
) -> tuple[int, bool, bool]:
    total = 0
    count = 0
    needs_fda = False
    timed_out = False
    seen_inodes: set[tuple[int, int]] = set()
    deadline = time.monotonic() + timeout
    stack: list[Path] = [path]
    while stack:
        cur = stack.pop()
        if count % 200 == 0:
            _check_cancelled(cancel_event)
            if time.monotonic() > deadline:
                return total, needs_fda, True
        try:
            with os.scandir(cur) as it:
                for entry in it:
                    count += 1
                    if count % 200 == 0:
                        _check_cancelled(cancel_event)
                        if time.monotonic() > deadline:
                            return total, needs_fda, True
                    if count > max_entries:
                        return total, needs_fda, True
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_file(follow_symlinks=False):
                            st = entry.stat(follow_symlinks=False)
                            inode_key = (int(st.st_dev), int(st.st_ino))
                            if inode_key in seen_inodes:
                                continue
                            seen_inodes.add(inode_key)
                            total += get_file_disk_usage(st)[0]
                        elif entry.is_dir(follow_symlinks=False):
                            stack.append(Path(entry.path))
                    except PermissionError:
                        needs_fda = True
                    except OSError:
                        continue
        except PermissionError:
            needs_fda = True
        except OSError:
            continue
    return total, needs_fda, timed_out


def _fast_dir_size_bytes(
    path: Path,
    cancel_event: threading.Event | None = None,
    timeout: float = 3.5,
) -> tuple[int, bool, bool]:
    """Fast, cancellable physical disk size via native `du -sk` returning (bytes, needs_fda, is_estimated)."""
    _check_cancelled(cancel_event)
    st_kind = safe_stat_status(path)
    if st_kind == "permission_denied":
        return 0, True, False
    if st_kind in ("missing", "symlink", "other"):
        return 0, False, False
    if st_kind == "file":
        try:
            return get_file_disk_usage(path.stat(follow_symlinks=False))[0], False, False
        except PermissionError:
            return 0, True, False
        except OSError:
            return 0, False, False

    try:
        with os.scandir(path) as it:
            next(it, None)
    except PermissionError:
        return 0, True, False
    except OSError:
        return 0, False, False

    try:
        proc = subprocess.Popen(
            ["du", "-skx", "--", str(path)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
    except OSError:
        return _scandir_fallback_size(path, cancel_event=cancel_event, timeout=timeout)

    deadline = time.monotonic() + timeout
    out = ""
    err = ""
    while True:
        if cancel_event is not None and cancel_event.is_set():
            try:
                proc.terminate()
                proc.wait(timeout=0.3)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
            raise ScanCancelledError("已停止当前扫描")
        rem = deadline - time.monotonic()
        if rem <= 0:
            try:
                proc.terminate()
                proc.wait(timeout=0.3)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
            est_sz, est_fda, _ = _scandir_fallback_size(
                path, cancel_event=cancel_event, max_entries=6000, timeout=0.8
            )
            return est_sz, est_fda, True
        try:
            out, err = proc.communicate(timeout=min(0.05, rem))
            break
        except subprocess.TimeoutExpired:
            continue

    needs_fda = "operation not permitted" in (err or "").lower()
    first_tok = (out or "").strip().split()[:1]
    if first_tok and first_tok[0].isdigit():
        return int(first_tok[0]) * 1024, needs_fda, False
    if needs_fda:
        return 0, True, False
    return _scandir_fallback_size(path, cancel_event=cancel_event, timeout=min(timeout, 1.5))


class ChatAppScanner:
    """Scans WeChat v4.x and Feishu/Lark caches & >30d received media without ever touching DBs."""

    def __init__(self, guard: SafetyGuard) -> None:
        self.guard = guard
        self.home = guard.home_dir
        self.app_dirs = [Path(p) for p in guard.allowed_app_roots]

    def _is_chat_app_running(self, hints: tuple[str, ...]) -> bool:
        for _pid, pname, pcmd in self.guard._get_running_processes():
            for h in hints:
                if self.guard._matches_process_hint(h, pname, pcmd):
                    return True
        return False

    def _make_item(
        self,
        *,
        app_id: str,
        app_name: str,
        tier: Literal["temp_cache", "old_media"],
        tier_label: str,
        name: str,
        target: Path,
        size_bytes: int,
        what_is_it: str,
        after_delete: str,
        app_running: bool,
        modified_days_ago: float | None = None,
    ) -> ChatCleanupItem | None:
        if size_bytes < 1024:
            return None
        chk = self.guard.validate_for_scan(str(target), scope="chat_cleanup")
        if not chk.allowed:
            return None
        risk_level = "low" if tier == "temp_cache" else "medium"
        is_blocked = app_running
        running_label = app_name if app_running else chk.running_app
        block_reason = (
            f"检测到「{app_name}」正在运行，请先完全退出软件后再清理"
            if app_running
            else None
        )
        ext = target.suffix.lower() if target.is_file() else ""
        return ChatCleanupItem(
            id=_chat_item_id(app_id, chk.real_path),
            app_id=app_id,
            app_name=app_name,
            tier=tier,
            tier_label=tier_label,
            name=name,
            path=chk.real_path,
            size_bytes=size_bytes,
            size_human=format_bytes(size_bytes),
            what_is_it=what_is_it,
            risk_level=risk_level,
            after_delete=after_delete,
            default_checked=(tier == "temp_cache" and not is_blocked),
            running_app=running_label,
            is_blocked=is_blocked,
            block_reason=block_reason,
            modified_days_ago=modified_days_ago,
            is_image=(target.is_file() and ext in THUMBNAIL_ALLOWED_EXTS),
            scope="chat_cleanup",
        )

    def _scan_old_media_files(
        self,
        *,
        app_id: str,
        app_name: str,
        media_dir: Path,
        kind_label: str,
        app_running: bool,
        cancel_event: threading.Event | None = None,
        max_items: int = 80,
        time_budget: float = 1.5,
    ) -> list[ChatCleanupItem]:
        _check_cancelled(cancel_event)
        if not media_dir.is_dir() or media_dir.is_symlink():
            return []
        now = time.time()
        deadline = time.monotonic() + time_budget
        found: list[ChatCleanupItem] = []
        stack: list[Path] = [media_dir]
        visited = 0
        max_entries = 6000
        while stack and visited < max_entries:
            cur = stack.pop()
            if visited % 150 == 0:
                _check_cancelled(cancel_event)
                if time.monotonic() > deadline:
                    break
            try:
                with os.scandir(cur) as it:
                    for entry in it:
                        visited += 1
                        if visited % 150 == 0:
                            _check_cancelled(cancel_event)
                            if time.monotonic() > deadline:
                                break
                        if visited >= max_entries:
                            break
                        try:
                            if entry.is_symlink():
                                continue
                            if entry.is_dir(follow_symlinks=False):
                                stack.append(Path(entry.path))
                                continue
                            if not entry.is_file(follow_symlinks=False):
                                continue
                            # Skip WeChat encrypted .dat blobs so msg/attach stays fast
                            if entry.name.lower().endswith(".dat"):
                                continue
                            st = entry.stat(follow_symlinks=False)
                            phys, _, _ = get_file_disk_usage(st)
                            if phys < OLD_MEDIA_MIN_BYTES:
                                continue
                            age_days = max(0.0, (now - st.st_mtime) / 86400.0)
                            if age_days < OLD_MEDIA_MIN_AGE_DAYS:
                                continue
                            fpath = Path(entry.path)
                            item = self._make_item(
                                app_id=app_id,
                                app_name=app_name,
                                tier="old_media",
                                tier_label="30 天前大文件与视频",
                                name=f"{kind_label}：{entry.name}",
                                target=fpath,
                                size_bytes=phys,
                                what_is_it=f"距今约 {int(age_days)} 天未修改的历史{kind_label}，仅移入废纸篓、绝不影响文字聊天记录数据库。",
                                after_delete="默认不勾选；如已在本地另存或不再需要可放心清理。",
                                app_running=app_running,
                                modified_days_ago=round(age_days, 1),
                            )
                            if item is not None:
                                found.append(item)
                        except OSError:
                            continue
            except OSError:
                continue
        found.sort(key=lambda x: x.size_bytes, reverse=True)
        return found[:max_items]

    def _scan_wechat(self, cancel_event: threading.Event | None = None) -> ChatAppSummary:
        _check_cancelled(cancel_event)
        app_name = "微信"
        root = self.home / "Library" / "Containers" / "com.tencent.xinWeChat" / "Data"
        legacy_root = self.home / "Library" / "Application Support" / "com.tencent.xinWeChat"
        root_status = safe_stat_status(root)
        leg_status = safe_stat_status(legacy_root)
        installed = (
            root_status != "missing"
            or leg_status != "missing"
            or any(
                safe_stat_status(base / app_b) != "missing"
                for base in self.app_dirs
                for app_b in ("WeChat.app", "微信.app")
            )
        )
        is_running = self._is_chat_app_running(("wechat", "weixin"))
        wechat_bid = "com.tencent.xinWeChat"
        wechat_quit = bool(
            is_running
            and self.guard.is_protected_from_quit(bundle_id=wechat_bid, app_name="WeChat") is None
        )
        if not installed:
            return ChatAppSummary(
                app_id="wechat",
                app_name=app_name,
                installed=False,
                needs_fda=False,
                is_running=is_running,
                running_app=app_name if is_running else None,
                bundle_id=wechat_bid,
                can_graceful_quit=wechat_quit,
                root_path=str(root),
                total_bytes=0,
                total_human="0 B",
                temp_cache_bytes=0,
                temp_cache_human="0 B",
                old_media_bytes=0,
                old_media_human="0 B",
                protected_core_bytes=0,
                protected_core_human="0 B",
                reclaimable_bytes=0,
                reclaimable_human="0 B",
                items=[],
            )

        total_bytes = 0
        needs_fda = root_status == "permission_denied" or leg_status == "permission_denied"
        is_estimated = False
        if root_status == "dir":
            sz, fda_hit, est_hit = _fast_dir_size_bytes(root, cancel_event=cancel_event, timeout=4.0)
            total_bytes += sz
            needs_fda = needs_fda or fda_hit
            is_estimated = is_estimated or est_hit
        if leg_status == "dir":
            sz_leg, fda_leg, est_leg = _fast_dir_size_bytes(legacy_root, cancel_event=cancel_event, timeout=2.5)
            total_bytes += sz_leg
            needs_fda = needs_fda or fda_leg
            is_estimated = is_estimated or est_leg

        items: list[ChatCleanupItem] = []

        if root_status == "dir" and not needs_fda:
            # 1. Container-level caches, logs & tmp
            container_cache_specs = [
                (root / "tmp", "微信临时文件", "微信运行时产生的临时解压与媒体转码文件。"),
                (root / "Library" / "Caches", "微信容器缓存", "微信内置浏览器、图片加载与更新下载临时缓存。"),
                (root / "Library" / "Logs", "微信容器运行日志", "微信故障排查与运行过程日志，安全可删。"),
                (
                    root / "Documents" / "xwechat_files" / "all_users" / "log",
                    "微信全局运行日志",
                    "微信 4.x 客户端全局调试日志。",
                ),
            ]
            for cpath, cname, cdesc in container_cache_specs:
                _check_cancelled(cancel_event)
                if cpath.is_dir() and not cpath.is_symlink():
                    csz, _, cest = _fast_dir_size_bytes(cpath, cancel_event=cancel_event, timeout=2.0)
                    is_estimated = is_estimated or cest
                    it = self._make_item(
                        app_id="wechat",
                        app_name=app_name,
                        tier="temp_cache",
                        tier_label="纯临时缓存与日志",
                        name=cname,
                        target=cpath,
                        size_bytes=csz,
                        what_is_it=cdesc,
                        after_delete="不影响聊天记录、登录状态及已保存文件，下次启动按需重建。",
                        app_running=is_running,
                    )
                    if it:
                        items.append(it)

            # 2. Per-account WeChat 4.x xwechat_files/<account>/ subdirs
            xw_root = root / "Documents" / "xwechat_files"
            if xw_root.is_dir() and not xw_root.is_symlink():
                try:
                    for acc_entry in os.scandir(xw_root):
                        _check_cancelled(cancel_event)
                        if acc_entry.is_symlink() or not acc_entry.is_dir(follow_symlinks=False):
                            continue
                        if acc_entry.name == "all_users":
                            continue
                        acc_dir = Path(acc_entry.path)
                        for sub_name, sub_title, sub_desc in (
                            ("cache", "账号图片与富媒体缓存", "账号日常浏览朋友圈与聊天产生的图片缩略图与临时缓存。"),
                            ("temp", "账号临时交换文件", "传输中断或预览产生的临时中转文件。"),
                            ("log", "账号运行日志", "单账号调试日志，不影响任何聊天记录。"),
                        ):
                            _check_cancelled(cancel_event)
                            sub_p = acc_dir / sub_name
                            if sub_p.is_dir() and not sub_p.is_symlink():
                                ssz, _, sest = _fast_dir_size_bytes(sub_p, cancel_event=cancel_event, timeout=2.0)
                                is_estimated = is_estimated or sest
                                it = self._make_item(
                                    app_id="wechat",
                                    app_name=app_name,
                                    tier="temp_cache",
                                    tier_label="纯临时缓存与日志",
                                    name=f"{sub_title} · {acc_entry.name[:12]}",
                                    target=sub_p,
                                    size_bytes=ssz,
                                    what_is_it=sub_desc,
                                    after_delete="绝不触碰 db_storage 核心聊天数据库，清理后不影响聊天记录与登录态。",
                                    app_running=is_running,
                                )
                                if it:
                                    items.append(it)

                        # Medium-risk >30d old received videos/files
                        for media_sub, media_label in (
                            ("video", "历史接收视频"),
                            ("file", "历史接收文件"),
                            ("attach", "历史聊天附件"),
                        ):
                            items.extend(
                                self._scan_old_media_files(
                                    app_id="wechat",
                                    app_name=app_name,
                                    media_dir=acc_dir / "msg" / media_sub,
                                    kind_label=media_label,
                                    app_running=is_running,
                                    cancel_event=cancel_event,
                                    time_budget=1.2,
                                )
                            )
                except PermissionError:
                    needs_fda = True
                except OSError:
                    pass

        # Optional legacy WeChat 3.x old MessageTemp videos/files fallback
        if legacy_root.is_dir() and not legacy_root.is_symlink():
            legacy_deadline = time.monotonic() + 4.0
            try:
                for ver_entry in os.scandir(legacy_root):
                    _check_cancelled(cancel_event)
                    if time.monotonic() >= legacy_deadline:
                        break
                    if ver_entry.is_symlink() or not ver_entry.is_dir(follow_symlinks=False):
                        continue
                    for acc_entry in os.scandir(ver_entry.path):
                        _check_cancelled(cancel_event)
                        if time.monotonic() >= legacy_deadline:
                            break
                        if acc_entry.is_symlink() or not acc_entry.is_dir(follow_symlinks=False):
                            continue
                        msg_temp = Path(acc_entry.path) / "Message" / "MessageTemp"
                        if not msg_temp.is_dir() or msg_temp.is_symlink():
                            continue
                        for conv_entry in os.scandir(msg_temp):
                            _check_cancelled(cancel_event)
                            rem_budget = legacy_deadline - time.monotonic()
                            if rem_budget <= 0:
                                break
                            if conv_entry.is_symlink() or not conv_entry.is_dir(follow_symlinks=False):
                                continue
                            for media_sub, media_label in (("Video", "历史接收视频"), ("File", "历史接收文件")):
                                rem_budget = legacy_deadline - time.monotonic()
                                if rem_budget <= 0:
                                    break
                                items.extend(
                                    self._scan_old_media_files(
                                        app_id="wechat",
                                        app_name=app_name,
                                        media_dir=Path(conv_entry.path) / media_sub,
                                        kind_label=media_label,
                                        app_running=is_running,
                                        cancel_event=cancel_event,
                                        time_budget=min(0.8, rem_budget),
                                    )
                                )
            except OSError:
                pass

        temp_bytes = sum(i.size_bytes for i in items if i.tier == "temp_cache")
        media_bytes = sum(i.size_bytes for i in items if i.tier == "old_media")
        total_bytes = max(total_bytes, temp_bytes + media_bytes)
        protected_bytes = max(0, total_bytes - temp_bytes - media_bytes)
        reclaimable_bytes = sum(i.size_bytes for i in items if not i.is_blocked)
        items.sort(key=lambda x: (0 if x.tier == "temp_cache" else 1, -x.size_bytes))

        return ChatAppSummary(
            app_id="wechat",
            app_name=app_name,
            installed=True,
            needs_fda=needs_fda,
            is_running=is_running,
            running_app=app_name if is_running else None,
            bundle_id=wechat_bid,
            can_graceful_quit=wechat_quit,
            root_path=str(root),
            total_bytes=total_bytes,
            total_human=format_bytes(total_bytes),
            temp_cache_bytes=temp_bytes,
            temp_cache_human=format_bytes(temp_bytes),
            old_media_bytes=media_bytes,
            old_media_human=format_bytes(media_bytes),
            protected_core_bytes=protected_bytes,
            protected_core_human=format_bytes(protected_bytes),
            reclaimable_bytes=reclaimable_bytes,
            reclaimable_human=format_bytes(reclaimable_bytes),
            is_estimated=is_estimated,
            items=items,
        )

    def _scan_feishu(self, cancel_event: threading.Event | None = None) -> ChatAppSummary:
        _check_cancelled(cancel_event)
        app_name = "飞书"
        root = self.home / "Library" / "Application Support" / "LarkShell"
        installed = (
            root.exists()
            or any(
                (base / app_b).exists()
                for base in self.app_dirs
                for app_b in ("Lark.app", "Feishu.app", "飞书.app")
            )
        )
        is_running = self._is_chat_app_running(("lark", "feishu", "larkshell"))
        feishu_bid = self._detect_spec_bundle_id(CHAT_TOOL_SPEC_BY_ID["feishu"])
        feishu_quit = bool(
            is_running
            and self.guard.is_protected_from_quit(bundle_id=feishu_bid, app_name="Lark") is None
        )
        if not installed or safe_stat_status(root) != "dir":
            return ChatAppSummary(
                app_id="feishu",
                app_name=app_name,
                installed=installed,
                needs_fda=safe_stat_status(root) == "permission_denied",
                is_running=is_running,
                running_app=app_name if is_running else None,
                bundle_id=feishu_bid,
                can_graceful_quit=feishu_quit,
                root_path=str(root),
                total_bytes=0,
                total_human="0 B",
                temp_cache_bytes=0,
                temp_cache_human="0 B",
                old_media_bytes=0,
                old_media_human="0 B",
                protected_core_bytes=0,
                protected_core_human="0 B",
                reclaimable_bytes=0,
                reclaimable_human="0 B",
                items=[],
            )

        total_bytes, needs_fda, is_estimated = _fast_dir_size_bytes(root, cancel_event=cancel_event, timeout=4.0)
        items: list[ChatCleanupItem] = []

        # 1. Fixed root-level temp caches, update residuals & logs inside LarkShell
        fixed_specs = [
            (
                root / "update" / "update.noindex",
                "飞书旧版本更新预备包",
                "飞书自动更新下载解压后的旧版升级临时应用包，绝不影响当前正在使用的飞书主程序。",
            ),
            (
                root / "update" / "update_downloading",
                "飞书更新下载残留",
                "飞书后台下载更新包残留的临时文件。",
            ),
            (
                root / "sdk_storage" / "log",
                "飞书运行与音视频日志",
                "含运行状态与音视频引擎诊断日志，绝不触碰聊天数据库。",
            ),
            (
                root / "sandbox_runtime" / ".cache",
                "飞书插件沙盒包缓存",
                "小程序与工作台插件运行时包缓存，可随时按需重新拉取。",
            ),
            (root / "CodeCache", "飞书页面脚本编译缓存", "内置网页引擎脚本字节码缓存。"),
            (root / "GraphiteDawnCache", "飞书图形引擎缓存", "图形着色器临时缓存。"),
            (root / "GrShaderCache", "飞书图形渲染缓存", "图形渲染临时缓存。"),
            (root / "ShaderCache", "飞书全局渲染缓存", "硬件图形渲染临时缓存。"),
            (root / "iron" / "GraphiteDawnCache", "飞书主界面图形缓存", "界面图形渲染临时缓存。"),
            (root / "iron" / "GrShaderCache", "飞书主界面着色缓存", "界面渲染临时缓存。"),
            (root / "iron" / "ShaderCache", "飞书主界面渲染缓存", "硬件渲染临时缓存。"),
        ]
        for cpath, cname, cdesc in fixed_specs:
            _check_cancelled(cancel_event)
            if cpath.is_dir() and not cpath.is_symlink():
                csz, _, cest = _fast_dir_size_bytes(cpath, cancel_event=cancel_event, timeout=2.0)
                is_estimated = is_estimated or cest
                it = self._make_item(
                    app_id="feishu",
                    app_name=app_name,
                    tier="temp_cache",
                    tier_label="纯临时缓存与日志",
                    name=cname,
                    target=cpath,
                    size_bytes=csz,
                    what_is_it=cdesc,
                    after_delete="不影响飞书登录态、通讯录与聊天数据库，使用过程中按需自动重建。",
                    app_running=is_running,
                )
                if it:
                    items.append(it)

        # 2. Per-user Chromium Service Worker / GPU caches under aha/users/<uid>/profile_explorer & iron/users/<uid>/profile_main
        aha_users = root / "aha" / "users"
        if aha_users.is_dir() and not aha_users.is_symlink():
            try:
                for uentry in os.scandir(aha_users):
                    _check_cancelled(cancel_event)
                    if uentry.is_symlink() or not uentry.is_dir(follow_symlinks=False):
                        continue
                    prof = Path(uentry.path) / "profile_explorer"
                    if not prof.is_dir():
                        continue
                    for sub_p, title, desc in (
                        (
                            prof / "Service Worker" / "CacheStorage",
                            "飞书文档与工作台离线缓存",
                            "飞书文档、多维表格与内置网页离线静态资源缓存，仅缓存资源包、不删账号数据与登录态。",
                        ),
                        (
                            prof / "Service Worker" / "ScriptCache",
                            "飞书网页脚本离线缓存",
                            "内置浏览引擎脚本静态缓存。",
                        ),
                        (prof / "GPUCache", "飞书内置浏览器图像缓存", "临时渲染缓存。"),
                        (prof / "DawnGraphiteCache", "飞书内置浏览器图形缓存", "临时图形渲染缓存。"),
                        (prof / "DawnWebGPUCache", "飞书内置浏览器网页图形缓存", "临时图形渲染缓存。"),
                    ):
                        _check_cancelled(cancel_event)
                        if sub_p.is_dir() and not sub_p.is_symlink():
                            ssz, _, sest = _fast_dir_size_bytes(sub_p, cancel_event=cancel_event, timeout=2.0)
                            is_estimated = is_estimated or sest
                            it = self._make_item(
                                app_id="feishu",
                                app_name=app_name,
                                tier="temp_cache",
                                tier_label="纯临时缓存与日志",
                                name=title,
                                target=sub_p,
                                size_bytes=ssz,
                                what_is_it=desc,
                                after_delete="不影响飞书登录状态（已锁定保护 Cookies/IndexedDB），重新打开文档时自动拉取。",
                                app_running=is_running,
                            )
                            if it:
                                items.append(it)
            except OSError:
                pass

        iron_users = root / "iron" / "users"
        if iron_users.is_dir() and not iron_users.is_symlink():
            try:
                for uentry in os.scandir(iron_users):
                    _check_cancelled(cancel_event)
                    if uentry.is_symlink() or not uentry.is_dir(follow_symlinks=False):
                        continue
                    prof = Path(uentry.path) / "profile_main"
                    for cname, ctitle in (
                        ("GPUCache", "飞书主窗口图像缓存"),
                        ("DawnGraphiteCache", "飞书主窗口图形缓存"),
                        ("DawnWebGPUCache", "飞书主窗口网页图形缓存"),
                    ):
                        _check_cancelled(cancel_event)
                        sub_p = prof / cname
                        if sub_p.is_dir() and not sub_p.is_symlink():
                            ssz, _, sest = _fast_dir_size_bytes(sub_p, cancel_event=cancel_event, timeout=1.5)
                            is_estimated = is_estimated or sest
                            it = self._make_item(
                                app_id="feishu",
                                app_name=app_name,
                                tier="temp_cache",
                                tier_label="纯临时缓存与日志",
                                name=ctitle,
                                target=sub_p,
                                size_bytes=ssz,
                                what_is_it="主界面的临时渲染缓存目录。",
                                after_delete="不影响聊天与登录状态。",
                                app_running=is_running,
                            )
                            if it:
                                items.append(it)
            except OSError:
                pass

        # 3. sdk_storage/<uid>/resources/temp & >30d media/files
        sdk_dir = root / "sdk_storage"
        if sdk_dir.is_dir() and not sdk_dir.is_symlink():
            try:
                for entry in os.scandir(sdk_dir):
                    _check_cancelled(cancel_event)
                    if entry.is_symlink() or not entry.is_dir(follow_symlinks=False) or entry.name == "log":
                        continue
                    res_dir = Path(entry.path) / "resources"
                    if not res_dir.is_dir():
                        continue
                    temp_dir = res_dir / "temp"
                    if temp_dir.is_dir() and not temp_dir.is_symlink():
                        tsz, _, test_hit = _fast_dir_size_bytes(temp_dir, cancel_event=cancel_event, timeout=1.5)
                        is_estimated = is_estimated or test_hit
                        it = self._make_item(
                            app_id="feishu",
                            app_name=app_name,
                            tier="temp_cache",
                            tier_label="纯临时缓存与日志",
                            name="飞书消息临时传输缓存",
                            target=temp_dir,
                            size_bytes=tsz,
                            what_is_it="文件预览与上传下载过程中留下的临时缓存目录。",
                            after_delete="不影响已发送或历史接收的文件与聊天数据库。",
                            app_running=is_running,
                        )
                        if it:
                            items.append(it)

                    for msub, mlabel in (
                        ("files", "历史接收文件"),
                        ("medias", "历史接收视频与媒体"),
                        ("images", "历史接收高清原图"),
                    ):
                        items.extend(
                            self._scan_old_media_files(
                                app_id="feishu",
                                app_name=app_name,
                                media_dir=res_dir / msub,
                                kind_label=mlabel,
                                app_running=is_running,
                                cancel_event=cancel_event,
                                time_budget=1.2,
                            )
                        )
            except OSError:
                pass

        temp_bytes = sum(i.size_bytes for i in items if i.tier == "temp_cache")
        media_bytes = sum(i.size_bytes for i in items if i.tier == "old_media")
        total_bytes = max(total_bytes, temp_bytes + media_bytes)
        protected_bytes = max(0, total_bytes - temp_bytes - media_bytes)
        reclaimable_bytes = sum(i.size_bytes for i in items if not i.is_blocked)
        items.sort(key=lambda x: (0 if x.tier == "temp_cache" else 1, -x.size_bytes))

        return ChatAppSummary(
            app_id="feishu",
            app_name=app_name,
            installed=True,
            needs_fda=needs_fda,
            is_running=is_running,
            running_app=app_name if is_running else None,
            bundle_id=feishu_bid,
            can_graceful_quit=feishu_quit,
            root_path=str(root),
            total_bytes=total_bytes,
            total_human=format_bytes(total_bytes),
            temp_cache_bytes=temp_bytes,
            temp_cache_human=format_bytes(temp_bytes),
            old_media_bytes=media_bytes,
            old_media_human=format_bytes(media_bytes),
            protected_core_bytes=protected_bytes,
            protected_core_human=format_bytes(protected_bytes),
            reclaimable_bytes=reclaimable_bytes,
            reclaimable_human=format_bytes(reclaimable_bytes),
            is_estimated=is_estimated,
            items=items,
        )

    def _detect_spec_bundle_id(self, spec: ChatToolSpec) -> str:
        """Resolve installed bundle identifier from .app/Contents/Info.plist or fall back to spec."""
        for base in self.app_dirs:
            for bundle_name in spec.app_bundles:
                plist_p = base / bundle_name / "Contents" / "Info.plist"
                if plist_p.is_file():
                    try:
                        with plist_p.open("rb") as pf:
                            bid = str(plistlib.load(pf).get("CFBundleIdentifier") or "").strip()
                        if bid:
                            return bid
                    except Exception:
                        pass
        return spec.bundle_ids[0] if spec.bundle_ids else ""

    def _scan_spec_dynamic_subtrees(
        self,
        spec: ChatToolSpec,
        roots_map: dict[str, Path],
        *,
        is_running: bool,
        cancel_event: threading.Event | None,
    ) -> tuple[list[ChatCleanupItem], bool]:
        """Collect per-account dynamic caches and >30d media items for WeCom/DingTalk/QQ/Telegram."""
        extra_items: list[ChatCleanupItem] = []
        is_estimated = False

        if spec.app_id == "wecom" and "wecom" in roots_map and roots_map["wecom"].is_dir():
            profiles_dir = roots_map["wecom"] / "Documents" / "Profiles"
            if profiles_dir.is_dir() and not profiles_dir.is_symlink():
                try:
                    for prof in os.scandir(profiles_dir):
                        _check_cancelled(cancel_event)
                        if prof.is_symlink() or not prof.is_dir(follow_symlinks=False):
                            continue
                        p_dir = Path(prof.path)
                        for sub_n, title, desc in (
                            ("Caches", "企业微信账号缓存", "企业微信账号局部资源与网页渲染缓存。"),
                            ("Temp", "企业微信账号临时文件", "企业微信账号会话过程临时中转文件。"),
                        ):
                            target = p_dir / sub_n
                            if target.is_dir() and not target.is_symlink():
                                sz, _, est = _fast_dir_size_bytes(target, cancel_event=cancel_event, timeout=1.5)
                                is_estimated = is_estimated or est
                                it = self._make_item(
                                    app_id=spec.app_id,
                                    app_name=spec.display_name,
                                    tier="temp_cache",
                                    tier_label="纯临时缓存与日志",
                                    name=title,
                                    target=target,
                                    size_bytes=sz,
                                    what_is_it=desc,
                                    after_delete="不影响聊天数据库与登录凭证。",
                                    app_running=is_running,
                                )
                                if it:
                                    extra_items.append(it)
                        for msub, mlabel in (("File", "历史接收文件"), ("Image", "历史接收图片"), ("Video", "历史接收视频")):
                            extra_items.extend(
                                self._scan_old_media_files(
                                    app_id=spec.app_id,
                                    app_name=spec.display_name,
                                    media_dir=p_dir / msub,
                                    kind_label=mlabel,
                                    app_running=is_running,
                                    cancel_event=cancel_event,
                                    time_budget=1.2,
                                )
                            )
                except OSError:
                    pass

        elif spec.app_id == "dingtalk":
            doc_roots: list[Path] = []
            if "dingtalk_support" in roots_map and roots_map["dingtalk_support"].is_dir():
                doc_roots.append(roots_map["dingtalk_support"] / "Documents")
            if "dingtalk_container" in roots_map and roots_map["dingtalk_container"].is_dir():
                doc_roots.append(roots_map["dingtalk_container"] / "Documents")
            for docs_dir in doc_roots:
                if not docs_dir.is_dir() or docs_dir.is_symlink():
                    continue
                try:
                    for acc in os.scandir(docs_dir):
                        _check_cancelled(cancel_event)
                        if acc.is_symlink() or not acc.is_dir(follow_symlinks=False):
                            continue
                        acc_p = Path(acc.path)
                        for msub, mlabel in (("File", "历史接收文件"), ("Image", "历史接收图片"), ("Video", "历史接收视频")):
                            for sub_variant in (acc_p / msub, acc_p / (msub + "s")):
                                extra_items.extend(
                                    self._scan_old_media_files(
                                        app_id=spec.app_id,
                                        app_name=spec.display_name,
                                        media_dir=sub_variant,
                                        kind_label=mlabel,
                                        app_running=is_running,
                                        cancel_event=cancel_event,
                                        time_budget=1.0,
                                    )
                                )
                except OSError:
                    pass

        elif spec.app_id == "qq" and "qq" in roots_map and roots_map["qq"].is_dir():
            qq_base = roots_map["qq"] / "Library" / "Application Support" / "QQ"
            if qq_base.is_dir() and not qq_base.is_symlink():
                try:
                    for acc in os.scandir(qq_base):
                        _check_cancelled(cancel_event)
                        if acc.is_symlink() or not acc.is_dir(follow_symlinks=False):
                            continue
                        if not acc.name.lower().startswith("nt_qq_"):
                            continue
                        acc_p = Path(acc.path)
                        nt_temp = acc_p / "nt_temp"
                        if nt_temp.is_dir() and not nt_temp.is_symlink():
                            sz, _, est = _fast_dir_size_bytes(nt_temp, cancel_event=cancel_event, timeout=1.5)
                            is_estimated = is_estimated or est
                            it = self._make_item(
                                app_id=spec.app_id,
                                app_name=spec.display_name,
                                tier="temp_cache",
                                tier_label="纯临时缓存与日志",
                                name="QQ 消息临时下载缓存",
                                target=nt_temp,
                                size_bytes=sz,
                                what_is_it="NTQQ 消息传输与预览产生的临时文件（不触碰 nt_db 数据库）。",
                                after_delete="不影响聊天记录、好友关系与登录态。",
                                app_running=is_running,
                            )
                            if it:
                                extra_items.append(it)
                        nt_data = acc_p / "nt_data"
                        if nt_data.is_dir():
                            for msub, mlabel in (("Pic", "历史接收图片"), ("Video", "历史接收视频"), ("File", "历史接收文件")):
                                extra_items.extend(
                                    self._scan_old_media_files(
                                        app_id=spec.app_id,
                                        app_name=spec.display_name,
                                        media_dir=nt_data / msub,
                                        kind_label=mlabel,
                                        app_running=is_running,
                                        cancel_event=cancel_event,
                                        time_budget=1.2,
                                    )
                                )
                except OSError:
                    pass

        elif spec.app_id == "telegram" and "telegram_native" in roots_map and roots_map["telegram_native"].is_dir():
            tg_group = roots_map["telegram_native"]
            tg_acc_bases: list[Path] = [tg_group]
            for sub_env in ("appstore", "stable", "beta"):
                cand_env = tg_group / sub_env
                if cand_env.is_dir() and not cand_env.is_symlink():
                    tg_acc_bases.append(cand_env)
            seen_media_dirs: set[str] = set()
            for acc_base in tg_acc_bases:
                try:
                    for entry in os.scandir(acc_base):
                        _check_cancelled(cancel_event)
                        if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                            continue
                        if not entry.name.lower().startswith("account-"):
                            continue
                        media_dir = Path(entry.path) / "postbox" / "media"
                        media_real = os.path.realpath(media_dir)
                        if media_real in seen_media_dirs:
                            continue
                        seen_media_dirs.add(media_real)
                        extra_items.extend(
                            self._scan_old_media_files(
                                app_id=spec.app_id,
                                app_name=spec.display_name,
                                media_dir=media_dir,
                                kind_label="历史接收媒体",
                                app_running=is_running,
                                cancel_event=cancel_event,
                                time_budget=1.5,
                            )
                        )
                except OSError:
                    pass

        return extra_items, is_estimated

    def _scan_spec_generic(
        self,
        spec: ChatToolSpec,
        cancel_event: threading.Event | None = None,
    ) -> ChatAppSummary:
        """Registry-driven read-only breakdown & safe item discovery for non-WeChat/Feishu chat apps."""
        _check_cancelled(cancel_event)
        roots_map: dict[str, Path] = {key: self.home / rel for key, rel in spec.data_roots}
        root_statuses: dict[str, str] = {key: safe_stat_status(p) for key, p in roots_map.items()}
        existing_roots = [p for key, p in roots_map.items() if root_statuses.get(key) != "missing"]
        app_installed = any(
            safe_stat_status(base / app_b) != "missing"
            for base in self.app_dirs
            for app_b in spec.app_bundles
        )
        installed = bool(existing_roots or app_installed)
        is_running = self._is_chat_app_running(spec.process_hints)
        bid = self._detect_spec_bundle_id(spec)
        can_quit = bool(
            is_running
            and self.guard.is_protected_from_quit(bundle_id=bid, app_name=spec.display_name) is None
        )
        primary_root = existing_roots[0] if existing_roots else next(iter(roots_map.values()), self.home)

        if not installed:
            return ChatAppSummary(
                app_id=spec.app_id,
                app_name=spec.display_name,
                installed=False,
                needs_fda=False,
                is_running=is_running,
                running_app=spec.display_name if is_running else None,
                bundle_id=bid,
                can_graceful_quit=can_quit,
                root_path=str(primary_root),
                total_bytes=0,
                total_human="0 B",
                temp_cache_bytes=0,
                temp_cache_human="0 B",
                old_media_bytes=0,
                old_media_human="0 B",
                protected_core_bytes=0,
                protected_core_human="0 B",
                reclaimable_bytes=0,
                reclaimable_human="0 B",
                items=[],
            )

        total_bytes = 0
        fda_blocked_root_keys: set[str] = {
            key for key, st in root_statuses.items() if st == "permission_denied"
        }
        is_estimated = False
        for root_key, r_path in roots_map.items():
            if root_statuses.get(root_key) != "dir":
                continue
            sz, fda_hit, est_hit = _fast_dir_size_bytes(r_path, cancel_event=cancel_event, timeout=3.0)
            total_bytes += sz
            if fda_hit:
                fda_blocked_root_keys.add(root_key)
            is_estimated = is_estimated or est_hit
        needs_fda = bool(fda_blocked_root_keys)

        items: list[ChatCleanupItem] = []
        for root_key, rel_parts, title, desc in spec.cache_subpaths:
            if root_key in fda_blocked_root_keys:
                continue
            _check_cancelled(cancel_event)
            base_root = roots_map.get(root_key)
            if base_root is None or root_statuses.get(root_key) != "dir":
                continue
            target = base_root.joinpath(*rel_parts) if rel_parts else base_root
            t_status = safe_stat_status(target)
            if t_status == "permission_denied":
                needs_fda = True
                continue
            if t_status in ("missing", "symlink", "other"):
                continue
            sz, fda_sub, est = _fast_dir_size_bytes(target, cancel_event=cancel_event, timeout=1.8)
            if fda_sub:
                needs_fda = True
                continue
            is_estimated = is_estimated or est
            it = self._make_item(
                app_id=spec.app_id,
                app_name=spec.display_name,
                tier="temp_cache",
                tier_label="纯临时缓存与日志",
                name=title,
                target=target,
                size_bytes=sz,
                what_is_it=desc,
                after_delete="不影响聊天数据库与登录凭证，下次打开按需重建。",
                app_running=is_running,
            )
            if it:
                items.append(it)

        readable_roots_map = {
            k: v for k, v in roots_map.items() if k not in fda_blocked_root_keys
        }
        if readable_roots_map:
            dyn_items, dyn_est = self._scan_spec_dynamic_subtrees(
                spec,
                readable_roots_map,
                is_running=is_running,
                cancel_event=cancel_event,
            )
            items.extend(dyn_items)
            is_estimated = is_estimated or dyn_est

        temp_bytes = sum(i.size_bytes for i in items if i.tier == "temp_cache")
        media_bytes = sum(i.size_bytes for i in items if i.tier == "old_media")
        total_bytes = max(total_bytes, temp_bytes + media_bytes)
        protected_bytes = max(0, total_bytes - temp_bytes - media_bytes)
        reclaimable_bytes = sum(i.size_bytes for i in items if not i.is_blocked)
        items.sort(key=lambda x: (0 if x.tier == "temp_cache" else 1, -x.size_bytes))

        return ChatAppSummary(
            app_id=spec.app_id,
            app_name=spec.display_name,
            installed=True,
            needs_fda=needs_fda,
            is_running=is_running,
            running_app=spec.display_name if is_running else None,
            bundle_id=bid,
            can_graceful_quit=can_quit,
            root_path=str(primary_root),
            total_bytes=total_bytes,
            total_human=format_bytes(total_bytes),
            temp_cache_bytes=temp_bytes,
            temp_cache_human=format_bytes(temp_bytes),
            old_media_bytes=media_bytes,
            old_media_human=format_bytes(media_bytes),
            protected_core_bytes=protected_bytes,
            protected_core_human=format_bytes(protected_bytes),
            reclaimable_bytes=reclaimable_bytes,
            reclaimable_human=format_bytes(reclaimable_bytes),
            is_estimated=is_estimated,
            items=items,
        )

    def scan_chat_apps(
        self,
        cancel_event: threading.Event | None = None,
    ) -> ChatAppsScanResponse:
        _check_cancelled(cancel_event)

        def _scan_one(spec: ChatToolSpec) -> ChatAppSummary:
            _check_cancelled(cancel_event)
            if spec.app_id == "wechat":
                return self._scan_wechat(cancel_event=cancel_event)
            if spec.app_id == "feishu":
                return self._scan_feishu(cancel_event=cancel_event)
            return self._scan_spec_generic(spec, cancel_event=cancel_event)

        installed_apps: list[ChatAppSummary] = []
        pool = ThreadPoolExecutor(max_workers=4)
        futures = [pool.submit(_scan_one, spec) for spec in CHAT_TOOL_SPECS]
        try:
            for fut in futures:
                _check_cancelled(cancel_event)
                summary = fut.result()
                if summary.installed:
                    installed_apps.append(summary)
        except BaseException:
            if cancel_event is not None:
                cancel_event.set()
            for rem in futures:
                rem.cancel()
            pool.shutdown(wait=False, cancel_futures=True)
            raise
        else:
            pool.shutdown(wait=True)

        total_reclaimable = sum(a.reclaimable_bytes for a in installed_apps)
        return ChatAppsScanResponse(
            scanned_at=datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            total_reclaimable_bytes=total_reclaimable,
            total_reclaimable_human=format_bytes(total_reclaimable),
            tip=UNIVERSAL_CHAT_STORAGE_TIP,
            apps=installed_apps,
            supported_apps=[{"app_id": s.app_id, "app_name": s.display_name} for s in CHAT_TOOL_SPECS],
        )
