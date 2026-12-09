"""User & system LaunchAgents auditor (identifies orphaned items & protects Apple/proxy daemons)."""

from __future__ import annotations

import hashlib
import os
import plistlib
import re
import threading
from datetime import datetime, timezone
from pathlib import Path

from .models import LaunchAgentItem, LaunchAgentsScanResponse
from .safety_guard import SafetyGuard, ScanCancelledError
from .scanner_leftovers import FRIENDLY_APP_NAMES, _normalize_token

EXACT_LAUNCH_AGENT_NAMES: dict[str, str] = {
    "com.google.keystone.agent": "Google 软件自动更新组件",
    "com.google.keystone.xpcservice": "Google 自动更新后台服务",
    "com.google.googleupdater.wake": "Google 自动更新唤醒任务",
    "com.lwouis.alt-tab-macos": "AltTab 窗口切换工具",
}

ROLE_SUFFIX_MAP: dict[str, str] = {
    "backup": "自动备份服务",
    "updater": "自动更新组件",
    "update": "自动更新组件",
    "wake": "自动更新唤醒任务",
    "daemon": "后台核心服务",
    "service": "后台核心服务",
    "xpcservice": "后台核心服务",
    "agent": "后台辅助组件",
    "helper": "后台辅助组件",
    "launcher": "开机启动项",
    "loginitem": "开机启动项",
    "monitor": "后台状态监测",
    "sync": "后台同步服务",
    "watchdog": "后台守护组件",
    "broker": "后台通信服务",
    "client": "后台客户端组件",
    "worker": "后台处理组件",
    "scheduler": "定时任务组件",
    "runner": "后台执行组件",
}

TLD_SEGMENTS = {"com", "org", "net", "io", "cn", "app", "dev", "me", "co", "ai", "mac", "macos"}
BRAND_CASE_MAP = {
    "google": "Google",
    "microsoft": "Microsoft",
    "adobe": "Adobe",
    "lark": "飞书",
    "feishu": "飞书",
    "qq": "QQ",
    "wechat": "微信",
    "wecom": "企业微信",
    "dingtalk": "钉钉",
    "telegram": "Telegram",
    "slack": "Slack",
    "discord": "Discord",
    "tailscale": "Tailscale",
    "jetbrains": "JetBrains",
    "docker": "Docker",
    "github": "GitHub",
    "openai": "OpenAI",
    "claude": "Claude",
}


def _extract_app_name_from_program(prog: str | None) -> str | None:
    if not prog:
        return None
    idx = prog.find(".app/")
    if idx != -1:
        app_root = Path(prog[: idx + 4])
        if app_root.stem:
            return app_root.stem
    return None


def _humanize_launch_agent_name(label: str, raw_stem: str, program_path: str | None = None) -> str:
    """Turn a LaunchAgent identifier into a clear Chinese/readable service title (never bare 'agent'/'daemon')."""
    for cand in (label.strip().lower(), raw_stem.strip().lower()):
        if cand in EXACT_LAUNCH_AGENT_NAMES:
            return EXACT_LAUNCH_AGENT_NAMES[cand]

    parts = [p for p in re.split(r"[.\s]+", label or raw_stem) if p]
    while parts and parts[0].lower() in TLD_SEGMENTS:
        parts.pop(0)

    # Extract trailing role descriptor instead of returning bare "agent"/"daemon"/"backup"/"wake"
    role_desc = ""
    if parts and parts[-1].lower() in ROLE_SUFFIX_MAP:
        last_low = parts.pop().lower()
        role_desc = ROLE_SUFFIX_MAP[last_low]
        # Collapse compound suffix like .GoogleUpdater.wake -> Google + 自动更新唤醒任务
        if parts and parts[-1].lower().endswith(("updater", "update", "keystone")) and last_low == "wake":
            role_desc = "自动更新唤醒任务"
            if len(parts) > 1:
                parts.pop()
    while parts and parts[-1].lower() in ROLE_SUFFIX_MAP:
        parts.pop()

    # Drop minor internal component codenames like ".hans" when vendor is clear
    if len(parts) >= 2 and parts[-1].lower() in {"hans", "ipc", "xpc", "core"}:
        parts.pop()

    subject = ""
    # Try matching friendly Chinese software names first
    for seg in reversed(parts):
        norm = _normalize_token(seg)
        if norm in FRIENDLY_APP_NAMES:
            subject = FRIENDLY_APP_NAMES[norm]
            break

    if not subject:
        app_stem = _extract_app_name_from_program(program_path)
        if app_stem:
            subject = app_stem
        elif parts:
            # Build clean title from meaningful segments (e.g. "my-app" -> "My App")
            target = parts[-1] if len(parts) >= 2 and parts[0].lower() not in BRAND_CASE_MAP else parts[0]
            if target.lower() in BRAND_CASE_MAP:
                subject = BRAND_CASE_MAP[target.lower()]
            else:
                words = [w for w in re.split(r"[-_]+", target) if w and w.lower() not in TLD_SEGMENTS]
                subject = " ".join(w.capitalize() if w.islower() else w for w in words) or target

    if not subject:
        subject = label or raw_stem

    if role_desc:
        return f"{subject} {role_desc}"
    return subject


def _extract_program_path(plist_data: dict) -> str | None:
    prog = plist_data.get("Program")
    if isinstance(prog, str) and prog.strip():
        return prog.strip()
    args = plist_data.get("ProgramArguments")
    if isinstance(args, list) and args:
        first = args[0]
        if isinstance(first, str) and first.strip():
            return first.strip()
    return None


def _program_exists_on_disk(prog: str | None) -> bool:
    if not prog:
        return True
    expanded = os.path.expanduser(prog)
    # System/shell interpreters or relative binaries are assumed valid unless absolute path is missing
    if not expanded.startswith("/"):
        return True
    if os.path.exists(expanded):
        return True
    # Also check .app bundle root if executable inside Something.app/Contents/MacOS/...
    idx = expanded.find(".app/")
    if idx != -1:
        return os.path.exists(expanded[: idx + 4])
    return False


class LaunchAgentScanner:
    """Scan ~/Library/LaunchAgents (manageable) and /Library/LaunchAgents (read-only reference)."""

    def __init__(
        self,
        guard: SafetyGuard,
        user_agents_dir: Path | None = None,
        system_agents_dir: Path | None = None,
    ) -> None:
        self.guard = guard
        self.user_agents_dir = (
            user_agents_dir
            if user_agents_dir is not None
            else self.guard.home_dir / "Library" / "LaunchAgents"
        )
        self.system_agents_dir = (
            system_agents_dir
            if system_agents_dir is not None
            else Path("/Library/LaunchAgents")
        )

    def _scan_dir(
        self,
        directory: Path,
        scope_level: str,
        cancel_event: threading.Event | None = None,
        disabled_labels: set[str] | None = None,
    ) -> list[LaunchAgentItem]:
        results: list[LaunchAgentItem] = []
        if cancel_event is not None and cancel_event.is_set():
            raise ScanCancelledError("已停止开机自启项检查")
        if not directory.is_dir():
            return results

        try:
            entries = list(os.scandir(directory))
        except OSError:
            return results

        for entry in entries:
            if cancel_event is not None and cancel_event.is_set():
                raise ScanCancelledError("已停止开机自启项检查")
            if not entry.name.lower().endswith(".plist"):
                continue
            if entry.is_symlink():
                continue
            if not entry.is_file(follow_symlinks=False):
                continue

            real_str = os.path.realpath(entry.path)
            raw_stem = Path(entry.name).stem
            label = raw_stem
            run_at_load = False
            keep_alive = False
            program_path: str | None = None

            try:
                with open(real_str, "rb") as f:
                    plist_data = plistlib.load(f)
                if isinstance(plist_data, dict):
                    label = str(plist_data.get("Label") or raw_stem).strip() or raw_stem
                    run_at_load = bool(plist_data.get("RunAtLoad", False))
                    ka = plist_data.get("KeepAlive", False)
                    keep_alive = bool(ka) if not isinstance(ka, dict) else bool(ka)
                    program_path = _extract_program_path(plist_data)
            except Exception:
                pass

            display_name = _humanize_launch_agent_name(label, raw_stem, program_path)
            program_exists = _program_exists_on_disk(program_path)
            prot_reason = self.guard.is_protected_launch_agent(real_str)
            is_disabled = (scope_level == "user") and bool(disabled_labels and label in disabled_labels)
            is_orphaned = (scope_level == "user") and (prot_reason is None) and (not program_exists)
            can_toggle = False
            if scope_level == "system_global":
                is_protected = True
                can_trash = False
                block_reason = prot_reason or "系统级全局自启项（只读参考，不在此直接移除）"
                explain = (
                    "开机或所有用户登录时加载的系统全局自启配置，仅作知情参考。"
                    if run_at_load
                    else "系统全局后台服务配置，仅作知情参考。"
                )
            else:
                if prot_reason:
                    is_protected = True
                    can_trash = False
                    block_reason = prot_reason
                    explain = "系统、输入法/安全守护或受保护代理/VPN 的后台自启项，已自动锁定防止异常或断网。"
                else:
                    chk = self.guard.validate_for_scan(entry.path, scope="launch_agent_cleanup")
                    is_protected = False
                    can_trash = chk.allowed
                    block_reason = chk.reason
                    can_toggle = bool(program_exists or is_disabled)
                    if is_disabled:
                        explain = "已无损停用（原配置文件完好保留，不随系统加载）；需要时可随时一键恢复。"
                    elif is_orphaned:
                        explain = "原软件已删，但后台启动项仍在残留（推荐停用并移除，不影响任何当前软件）。"
                    elif run_at_load:
                        explain = "开机登录后自动启动；支持「无损停用」随时恢复，也可在确认后移入废纸篓。"
                    else:
                        explain = "随软件按需唤醒的后台服务；支持无损停用，仅在彻底弃用时才建议移入废纸篓。"

            results.append(
                LaunchAgentItem(
                    id=f"la_{hashlib.sha1(real_str.encode('utf-8')).hexdigest()[:12]}",
                    label=label,
                    display_name=display_name,
                    plist_path=real_str,
                    scope_level="user" if scope_level == "user" else "system_global",
                    run_at_load=run_at_load,
                    keep_alive=keep_alive,
                    program_path=program_path,
                    program_exists=program_exists,
                    is_orphaned=is_orphaned,
                    is_protected=is_protected,
                    protect_reason=prot_reason if is_protected else None,
                    can_trash=can_trash,
                    block_reason=block_reason,
                    explain=explain,
                    is_disabled=is_disabled,
                    can_toggle=can_toggle,
                )
            )
        return results

    def scan_launch_agents(self, cancel_event: threading.Event | None = None) -> LaunchAgentsScanResponse:
        disabled_labels = self.guard.get_disabled_launch_agent_labels()
        user_items = self._scan_dir(
            self.user_agents_dir,
            "user",
            cancel_event=cancel_event,
            disabled_labels=disabled_labels,
        )
        sys_items = self._scan_dir(
            self.system_agents_dir,
            "system_global",
            cancel_event=cancel_event,
            disabled_labels=disabled_labels,
        )
        all_items = user_items + sys_items

        # Orphaned user items pinned at very top, then active user items, then read-only system items
        all_items.sort(
            key=lambda x: (
                0 if x.scope_level == "user" else 1,
                0 if x.is_orphaned else 1,
                1 if x.is_protected else 0,
                x.display_name.lower(),
            )
        )
        orphaned_count = sum(1 for x in all_items if x.is_orphaned)
        return LaunchAgentsScanResponse(
            scanned_at=datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            total_count=len(all_items),
            orphaned_count=orphaned_count,
            user_count=len(user_items),
            system_count=len(sys_items),
            items=all_items,
        )
