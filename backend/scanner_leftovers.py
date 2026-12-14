"""Installed application & leftover scanner with UUID metadata, suite mapping, and activity filtering."""

from __future__ import annotations

import hashlib
import os
import plistlib
import re
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

import psutil

from .models import LeftoverItem, LeftoverScanResponse
from .safety_guard import (
    MACOS_NATIVE_USER_SYSTEM_DIRS,
    PROXY_CONFIG_KEYWORDS,
    SafetyGuard,
    ScanCancelledError,
    batch_du_size_bytes,
    format_bytes,
    get_path_size_bytes,
)

# Relative to user home directory
LEFTOVER_SCAN_DIRS: list[tuple[str, str]] = [
    ("Library/Application Support", "应用数据目录"),
    ("Library/Containers", "软件沙盒容器"),
    ("Library/Group Containers", "软件共享容器"),
    ("Library/Preferences", "软件偏好设置"),
    ("Library/Saved Application State", "窗口恢复记录"),
]

RECENT_ACTIVE_SECONDS = 14 * 86400
HIGH_CONFIDENCE_MIN_BYTES = 1024 * 1024  # 1 MB

UUID_DIR_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    re.IGNORECASE,
)
TEAM_ID_PREFIX_RE = re.compile(r"^[A-Z0-9]{8,12}\.")
REVERSE_DNS_PREFIX_RE = re.compile(r"^(?:com|org|net|io|cn|app|tv|me|dev|ai|co)\.", re.IGNORECASE)
NON_ALNUM_RE = re.compile(r"[^a-z0-9]")

# System / Apple / generic vendor tokens never flagged as leftovers
GENERIC_VENDOR_ALLOWLIST = {
    "apple",
    "com.apple.",
    "group.com.apple.",
    "crashreporter",
    "diagnosticreports",
    "system",
    "icloud",
    "cloudkit",
    "mobilesync",
    "syncservices",
    "caches",
    "logs",
    "tmp",
    "metadata",
    "launchagents",
    "preferences",
    "saved application state",
    "addressbook",
    "callhistorydb",
    "facedetection",
    "homekit",
    "knowledge",
    "mail",
    "messages",
    "safari",
    "siri",
    "spotlight",
    "webkit",
    "animoji",
    "familycircle",
    "icloudmailagent",
}

# Built-in suite / alias associations:
# If any trigger token is detected among installed apps, all companion tokens are considered active.
SUITE_ASSOCIATIONS: dict[str, tuple[set[str], set[str]]] = {
    "feishu": (
        {"feishu", "lark", "larkshell", "bytedancefeishu", "electronlark"},
        {"feishu", "lark", "larkshell", "larkmeeting", "larkdrive", "bytedancefeishu", "electronlark"},
    ),
    "adobe": (
        {"adobe", "photoshop", "illustrator", "premiere", "aftereffects", "lightroom", "acrobat", "creativecloud"},
        {"adobe", "dunamis", "accc", "acrobat", "creativecloud", "adobegcclient", "armdc"},
    ),
    "tencent": (
        {"wechat", "weixin", "wecom", "wxwork", "tencent", "qq", "qqmusic", "tenvideo"},
        {"wechat", "weixin", "wecom", "wxwork", "tencent", "qq"},
    ),
    "alibaba": (
        {"dingtalk", "aliworkbench", "alibaba", "alimail"},
        {"dingtalk", "aliworkbench", "alibaba", "alimail"},
    ),
    "jianying": (
        {"jianying", "jianyingpro", "capcut", "lemonlv", "lemonlvoverseas"},
        {"jianying", "jianyingpro", "capcut", "lemon"},
    ),
    "google": (
        {"google", "chrome", "googlechrome", "googledrive"},
        {"google", "chrome", "keystone"},
    ),
    "microsoft": (
        {"microsoft", "vscode", "visualstudiocode", "onedrive", "teams", "edge", "word", "excel", "powerpoint", "outlook"},
        {"microsoft", "vscode", "visualstudiocode", "onedrive", "teams"},
    ),
    "jetbrains": (
        {"jetbrains", "intellij", "pycharm", "webstorm", "goland", "clion", "datagrip", "rider", "rustrover"},
        {"jetbrains"},
    ),
    "openai": (
        {"openai", "chatgpt", "codex"},
        {"openai", "chatgpt", "codex"},
    ),
    "anthropic": (
        {"anthropic", "claude"},
        {"anthropic", "claude"},
    ),
    "raycast": (
        {"raycast"},
        {"raycast"},
    ),
    "docker": (
        {"docker", "dockerdesktop"},
        {"docker", "dockerdesktop"},
    ),
    "netease": (
        {"netease", "neteasemusic", "youdao"},
        {"netease", "neteasemusic", "youdao"},
    ),
    "baidu": (
        {"baidunetdisk", "baidu"},
        {"baidunetdisk", "baidu"},
    ),
}

# Exact bundle/group identifier -> friendly Chinese name mapping
EXACT_FRIENDLY_APP_NAMES: dict[str, str] = {
    "com.xingin.discover": "小红书",
    "com.yueyou.cyreader": "七猫小说",
    "group.com.2stable.2fa": "2FA 验证码数据（清理前请确认已备份）",
}

# Friendly readable display names for common software / leftover tokens
FRIENDLY_APP_NAMES: dict[str, str] = {
    "feishu": "飞书",
    "lark": "飞书 (Lark)",
    "larkshell": "飞书运行组件",
    "wechat": "微信",
    "weixin": "微信",
    "wecom": "企业微信",
    "wxwork": "企业微信",
    "qq": "QQ",
    "dingtalk": "钉钉",
    "jianyingpro": "剪映专业版",
    "jianying": "剪映",
    "capcut": "CapCut",
    "adobe": "Adobe 创意云",
    "dunamis": "Adobe 共享组件",
    "acrobat": "Adobe Acrobat",
    "vscode": "VS Code",
    "visualstudiocode": "VS Code",
    "googlechrome": "Google Chrome",
    "chrome": "Google Chrome",
    "arc": "Arc 浏览器",
    "raycast": "Raycast",
    "docker": "Docker",
    "chatgpt": "ChatGPT",
    "openai": "OpenAI",
    "claude": "Claude",
    "anthropic": "Anthropic",
    "cursor": "Cursor",
    "notion": "Notion",
    "figma": "Figma",
    "slack": "Slack",
    "zoom": "Zoom",
    "telegram": "Telegram",
    "discord": "Discord",
    "spotify": "Spotify",
    "obsidian": "Obsidian",
    "baidunetdisk": "百度网盘",
    "quark": "夸克网盘",
    "xunlei": "迅雷",
    "thunder": "迅雷",
    "wpsoffice": "WPS Office",
    "neteasemusic": "网易云音乐",
    "bilibili": "哔哩哔哩",
    "steam": "Steam",
    "epicgames": "Epic Games",
    "parallels": "Parallels Desktop",
    "vmware": "VMware Fusion",
    "iterm2": "iTerm2",
    "warp": "Warp 终端",
    "postman": "Postman",
    "sourcetree": "Sourcetree",
    "sketch": "Sketch",
    "blender": "Blender",
    "obs": "OBS Studio",
    "vlc": "VLC 播放器",
    "iina": "IINA 播放器",
    "keka": "Keka 压缩",
    "alfred": "Alfred",
    "1password": "1Password",
    "bitwarden": "Bitwarden",
    "jetbrains": "JetBrains 工具集",
    "pycharm": "PyCharm",
    "intellij": "IntelliJ IDEA",
}

OBSCURE_SUFFIX_WORDS = (
    "helper",
    "agent",
    "daemon",
    "service",
    "xpc",
    "appex",
    "plugin",
    "driver",
    "extension",
    "widget",
    "intent",
    "quicklook",
)


def _normalize_token(text: str) -> str:
    return NON_ALNUM_RE.sub("", text.lower())


def _humanize_app_name(raw_name: str, bundle_id: str | None = None) -> str:
    """Turn a bundle ID or directory name into a friendly Chinese/readable software name."""
    source = bundle_id or raw_name
    cleaned = source.strip()
    for suffix in (".savedState", ".plist", ".binarycookies", ".app"):
        if cleaned.lower().endswith(suffix.lower()):
            cleaned = cleaned[: -len(suffix)]
            break
    cleaned = TEAM_ID_PREFIX_RE.sub("", cleaned)

    exact_match = EXACT_FRIENDLY_APP_NAMES.get(cleaned.lower())
    if exact_match:
        return exact_match

    parts = [p for p in re.split(r"[.\s_-]+", cleaned) if p]
    meaningful = [
        p for p in parts
        if p.lower() not in {"com", "org", "net", "io", "cn", "app", "tv", "me", "dev", "ai", "co", "group"}
    ]

    for candidate in reversed(meaningful or parts):
        norm = _normalize_token(candidate)
        if norm in FRIENDLY_APP_NAMES:
            return FRIENDLY_APP_NAMES[norm]

    norm_full = _normalize_token(cleaned)
    for key, label in FRIENDLY_APP_NAMES.items():
        if len(key) >= 4 and key in norm_full:
            return label

    if len(meaningful) >= 2:
        last = meaningful[-1]
        if last.lower() in {"desktop", "macos", "mac", "client", "app", "pro", "cn"} and len(meaningful) >= 2:
            return " ".join(meaningful[-2:])
        return last
    if meaningful:
        return meaningful[0]
    return cleaned or raw_name


def _is_clear_readable_name(raw_name: str, bundle_id: str | None = None) -> bool:
    """Return True if the candidate resolves to a clear human-readable app name."""
    source = (bundle_id or raw_name).strip()
    if UUID_DIR_RE.match(source):
        return False

    lower = source.lower()
    for sfx in (".savedstate", ".plist", ".binarycookies"):
        if lower.endswith(sfx):
            lower = lower[: -len(sfx)]
            break

    # Extension / anonymous / hex-like containers are uncertain
    parts = [p for p in re.split(r"[._-]+", lower) if p]
    if not parts:
        return False
    if any(parts[-1].endswith(word) for word in OBSCURE_SUFFIX_WORDS):
        return False
    if re.fullmatch(r"[0-9a-f]{8,}", _normalize_token(parts[-1])):
        return False
    return len(_normalize_token(parts[-1])) >= 2


@dataclass
class InstalledAppIndex:
    bundle_ids: set[str] = field(default_factory=set)
    app_names: set[str] = field(default_factory=set)
    normalized_tokens: set[str] = field(default_factory=set)
    active_suites: set[str] = field(default_factory=set)
    suppressed_suite_tokens: set[str] = field(default_factory=set)
    app_count: int = 0


def _collect_plist_into_index(app_path: Path, index: InstalledAppIndex, seen_apps: set[str]) -> None:
    try:
        real_app = os.path.realpath(app_path)
    except OSError:
        real_app = str(app_path)
    if real_app in seen_apps:
        return
    seen_apps.add(real_app)

    index.app_count += 1
    stem = app_path.stem
    index.app_names.add(stem.lower())
    norm_stem = _normalize_token(stem)
    if len(norm_stem) >= 3:
        index.normalized_tokens.add(norm_stem)

    plist_path = app_path / "Contents" / "Info.plist"
    if not plist_path.exists():
        return
    try:
        with plist_path.open("rb") as f:
            plist = plistlib.load(f)
    except Exception:
        return

    bid = plist.get("CFBundleIdentifier")
    if isinstance(bid, str) and bid.strip():
        bid_l = bid.strip().lower()
        index.bundle_ids.add(bid_l)
        for seg in bid_l.split("."):
            norm_seg = _normalize_token(seg)
            if len(norm_seg) >= 3 and norm_seg not in {
                "com",
                "org",
                "net",
                "app",
                "mac",
                "macos",
                "desktop",
                "github",
                "gitlab",
                "sourceforge",
                "electron",
                "flutter",
            }:
                index.normalized_tokens.add(norm_seg)
        norm_bid = _normalize_token(bid_l)
        if len(norm_bid) >= 4:
            index.normalized_tokens.add(norm_bid)

    for key in ("CFBundleName", "CFBundleDisplayName", "CFBundleExecutable"):
        val = plist.get(key)
        if isinstance(val, str) and val.strip():
            val_l = val.strip().lower()
            index.app_names.add(val_l)
            norm_val = _normalize_token(val_l)
            if len(norm_val) >= 3:
                index.normalized_tokens.add(norm_val)


def _discover_running_app_bundles() -> list[Path]:
    """Find .app bundle roots of currently running processes (catches portable / custom-dir apps)."""
    found: list[Path] = []
    seen: set[str] = set()
    try:
        proc_iter = psutil.process_iter(["exe", "cmdline"])
    except Exception:
        return found

    for proc in proc_iter:
        try:
            candidates = []
            exe = proc.info.get("exe")
            if exe:
                candidates.append(exe)
            for arg in proc.info.get("cmdline") or []:
                if isinstance(arg, str) and ".app/" in arg:
                    candidates.append(arg)
            for c in candidates:
                idx = c.find(".app/")
                if idx == -1 and c.endswith(".app"):
                    idx = len(c) - 4
                if idx != -1:
                    app_root = c[: idx + 4]
                    if app_root not in seen and os.path.isdir(app_root):
                        seen.add(app_root)
                        found.append(Path(app_root))
        except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
            continue
    return found


def build_installed_app_index(app_dirs: list[Path] | None = None) -> InstalledAppIndex:
    """Parse Info.plist from all .app bundles under Applications and custom app folders."""
    use_default_discovery = app_dirs is None
    if app_dirs is None:
        home = Path.home()
        app_dirs = [
            Path("/Applications"),
            home / "Applications",
            Path("/System/Applications"),
            Path("/System/Applications/Utilities"),
            Path("/Applications/Utilities"),
            home / "Library" / "Application Support" / "LarkShell" / "app",
        ]

    index = InstalledAppIndex()
    seen_apps: set[str] = set()

    for root in app_dirs:
        if not root.exists():
            continue
        try:
            for entry in os.scandir(root):
                ep = Path(entry.path)
                if entry.is_dir(follow_symlinks=False):
                    if ep.suffix.lower() == ".app":
                        _collect_plist_into_index(ep, index, seen_apps)
                    else:
                        # Scan one subfolder level (e.g. /Applications/Utilities or JetBrains Toolbox)
                        try:
                            for sub in os.scandir(ep):
                                sub_p = Path(sub.path)
                                if sub.is_dir(follow_symlinks=False) and sub_p.suffix.lower() == ".app":
                                    _collect_plist_into_index(sub_p, index, seen_apps)
                        except OSError:
                            continue
        except OSError:
            continue

    if use_default_discovery:
        for running_app in _discover_running_app_bundles():
            _collect_plist_into_index(running_app, index, seen_apps)

    # Compute active software suites from all collected bundle IDs, app names, and tokens
    all_signals = set(index.normalized_tokens)
    for bid in index.bundle_ids:
        all_signals.add(_normalize_token(bid))
        for seg in bid.split("."):
            norm = _normalize_token(seg)
            if norm:
                all_signals.add(norm)
    for aname in index.app_names:
        norm = _normalize_token(aname)
        if norm:
            all_signals.add(norm)

    for suite_name, (triggers, companions) in SUITE_ASSOCIATIONS.items():
        if any(
            trig in all_signals or any(trig in sig for sig in all_signals if len(sig) >= 4)
            for trig in triggers
        ):
            index.active_suites.add(suite_name)
            index.suppressed_suite_tokens.update(companions)

    return index


def _get_latest_mtime(path: Path, max_entries: int = 200) -> float:
    """Inspect directory and immediate children mtime (bounded by max_entries for speed)."""
    try:
        latest = path.stat().st_mtime
    except OSError:
        return 0.0

    if not path.is_dir():
        return latest

    count = 0
    probe_dirs = [path]
    # Sandbox containers store active user data inside Data/ and Data/Library/
    data_dir = path / "Data"
    if data_dir.is_dir():
        probe_dirs.append(data_dir)
        data_lib = data_dir / "Library"
        if data_lib.is_dir():
            probe_dirs.append(data_lib)

    for d in probe_dirs:
        try:
            with os.scandir(d) as it:
                for sub in it:
                    count += 1
                    try:
                        st = sub.stat(follow_symlinks=False)
                        if st.st_mtime > latest:
                            latest = st.st_mtime
                    except OSError:
                        pass
                    if count >= max_entries:
                        return latest
        except OSError:
            continue

    return latest


class LeftoverScanner:
    """Detect orphaned app leftovers with UUID container resolution, suite rules, and activity filtering."""

    def __init__(self, guard: SafetyGuard, app_dirs: list[Path] | None = None):
        self.guard = guard
        self.app_dirs = app_dirs

    @staticmethod
    def _strip_known_suffixes(name: str) -> str:
        res = name
        for suffix in (".savedState", ".plist", ".binarycookies", ".lockfile"):
            if res.lower().endswith(suffix.lower()):
                res = res[: -len(suffix)]
        # Strip Group Container team ID prefixes (e.g., "UBF8T346G9.Office" -> "Office")
        res = TEAM_ID_PREFIX_RE.sub("", res)
        return res

    @staticmethod
    def _is_generic_or_system(raw_text: str) -> bool:
        lower = raw_text.lower()
        stripped_low = LeftoverScanner._strip_known_suffixes(raw_text).strip().lower()
        if stripped_low in MACOS_NATIVE_USER_SYSTEM_DIRS or lower in MACOS_NATIVE_USER_SYSTEM_DIRS:
            return True
        return any(allow in lower for allow in GENERIC_VENDOR_ALLOWLIST)

    @staticmethod
    def _matches_proxy_keywords(raw_text: str) -> bool:
        lower = raw_text.lower()
        return any(kw in lower for kw in PROXY_CONFIG_KEYWORDS)

    def _matches_installed_or_suite(self, candidate_name: str, index: InstalledAppIndex) -> bool:
        stripped = self._strip_known_suffixes(candidate_name)
        lower = stripped.lower()

        if self._is_generic_or_system(lower):
            return True

        # Exact or prefix bundle ID match
        for bid in index.bundle_ids:
            if lower == bid or lower.startswith(bid + ".") or bid.startswith(lower + "."):
                return True

        # Exact app name match
        if lower in index.app_names:
            return True

        norm = _normalize_token(stripped)
        if not norm:
            return True

        # Suite suppression (e.g. Feishu/LarkShell, Adobe/com.adobe.dunamis, WeChat/Tencent)
        for s_tok in index.suppressed_suite_tokens:
            if len(s_tok) >= 3 and (s_tok == norm or s_tok in norm):
                return True

        if norm in index.normalized_tokens:
            return True

        # Sub-segments separated by dots or spaces
        parts = [p for p in re.split(r"[.\s_-]+", lower) if p]
        for part in parts:
            np = _normalize_token(part)
            if len(np) >= 3 and np in index.suppressed_suite_tokens:
                return True
            if len(np) >= 4 and np in index.normalized_tokens:
                return True

        # Substring token check (strict min length >= 5 to avoid short-token collisions)
        for tok in index.normalized_tokens:
            if len(tok) >= 5 and (tok in norm or (len(norm) >= 5 and norm in tok)):
                return True

        return False

    def _resolve_uuid_container(self, container_dir: Path, index: InstalledAppIndex) -> tuple[bool, str | None]:
        """Resolve UUID sandbox container via .com.apple.containermanagerd.metadata.plist.

        Returns (should_keep, resolved_bundle_id).
        Unreadable, system, anonymous/extension, proxy, or active-suite UUID containers are hidden (False, None).
        """
        meta_plist = container_dir / ".com.apple.containermanagerd.metadata.plist"
        if not meta_plist.is_file():
            return False, None

        try:
            with meta_plist.open("rb") as f:
                meta = plistlib.load(f)
        except Exception:
            return False, None

        bundle_id = meta.get("MCMMetadataIdentifier")
        if not isinstance(bundle_id, str) or not bundle_id.strip():
            return False, None

        bundle_id = bundle_id.strip()
        lower = bundle_id.lower()

        if self._is_generic_or_system(lower) or self._matches_proxy_keywords(lower):
            return False, None
        if self.guard.is_proxy_protected(lower, scope="leftover_cleanup"):
            return False, None
        if self._matches_installed_or_suite(bundle_id, index):
            return False, None
        if self.guard.detect_running_app_for_path(bundle_id):
            return False, None

        # Must be a clear third-party app bundle ID (never an anonymous/widget/extension/single-token ID)
        parts = [p for p in bundle_id.split(".") if p]
        if len(parts) < 2 or not _is_clear_readable_name(bundle_id, bundle_id):
            return False, None

        return True, bundle_id

    def scan_leftovers(self, cancel_event: threading.Event | None = None) -> LeftoverScanResponse:
        def _check_cancel() -> None:
            if cancel_event is not None and cancel_event.is_set():
                raise ScanCancelledError("已停止当前残余扫描")

        _check_cancel()
        home = self.guard.home_dir
        index = build_installed_app_index(self.app_dirs)
        candidates: list[dict[str, Any]] = []
        now = time.time()

        for rel_dir, loc_label in LEFTOVER_SCAN_DIRS:
            _check_cancel()
            scan_root = home / rel_dir
            if not scan_root.exists() or not scan_root.is_dir():
                continue

            try:
                entries = list(os.scandir(scan_root))
            except OSError:
                continue

            for entry in entries:
                _check_cancel()
                ename = entry.name
                if ename.startswith(".") or ename in {".DS_Store", ".localized"}:
                    continue
                if SafetyGuard._is_klear_self_id(ename):
                    continue

                epath = Path(entry.path)
                resolved_bundle_id: str | None = None

                # Resolve UUID sandbox containers cleanly instead of exposing raw UUID gibberish
                if rel_dir == "Library/Containers" and UUID_DIR_RE.match(ename):
                    if not entry.is_dir(follow_symlinks=False):
                        continue
                    should_keep, resolved_bundle_id = self._resolve_uuid_container(epath, index)
                    if not should_keep or not resolved_bundle_id:
                        continue
                else:
                    if self._matches_installed_or_suite(ename, index):
                        continue

                # Skip anything modified within the last 14 days (actively in use)
                latest_mtime = _get_latest_mtime(epath)
                if latest_mtime > 0 and (now - latest_mtime) < RECENT_ACTIVE_SECONDS:
                    continue
                days_inactive = max(0, int((now - latest_mtime) // 86400)) if latest_mtime > 0 else 15

                check = self.guard.validate_for_scan(entry.path, scope="leftover_cleanup")
                if not check.allowed:
                    continue
                # Never list leftovers whose owning app/tool is currently running
                if check.running_app:
                    continue

                candidates.append(
                    {
                        "epath": epath,
                        "ename": ename,
                        "loc_label": loc_label,
                        "resolved_bundle_id": resolved_bundle_id,
                        "days_inactive": days_inactive,
                        "check": check,
                    }
                )

        size_map = batch_du_size_bytes(
            [c["epath"] for c in candidates],
            cancel_event=cancel_event,
            timeout=6.0,
            max_workers=4,
            chunk_size=16,
        )
        items: list[LeftoverItem] = []
        for cand in candidates:
            _check_cancel()
            epath = cand["epath"]
            ename = cand["ename"]
            loc_label = cand["loc_label"]
            resolved_bundle_id = cand["resolved_bundle_id"]
            days_inactive = cand["days_inactive"]
            check = cand["check"]

            size_bytes = max(0, int(size_map.get(str(epath), 0)))
            if size_bytes <= 0:
                continue

            # Never show raw UUID in primary name if resolved to a real bundle ID
            visible_name = resolved_bundle_id or ename
            display_name = _humanize_app_name(ename, resolved_bundle_id)
            is_high = size_bytes >= HIGH_CONFIDENCE_MIN_BYTES and _is_clear_readable_name(
                ename, resolved_bundle_id
            )
            confidence = "high" if is_high else "low"

            if resolved_bundle_id:
                what_is_it = (
                    f"位于「{loc_label}」（已解析应用标识 {resolved_bundle_id}），"
                    f"未在当前已安装软件中找到对应程序，且已超过 {days_inactive} 天未更新。"
                )
                matched_hint = "沙盒容器未匹配到已安装软件"
            else:
                what_is_it = (
                    f"位于「{loc_label}」，未在当前已安装软件中找到对应程序，"
                    f"且已超过 {days_inactive} 天未更新。"
                )
                matched_hint = "未匹配到已安装软件"

            items.append(
                LeftoverItem(
                    id=f"leftover_{hashlib.sha1(check.real_path.encode('utf-8')).hexdigest()[:12]}",
                    name=visible_name,
                    display_name=display_name,
                    location_type=loc_label,
                    path=check.real_path,
                    size_bytes=size_bytes,
                    size_human=format_bytes(size_bytes),
                    what_is_it=what_is_it,
                    risk_level="medium",
                    after_delete="移入废纸篓后不影响当前已安装软件；如后续重装该软件，重新初始化即可。",
                    default_checked=False,  # Mandatory: never default-check leftovers
                    matched_hint=matched_hint,
                    confidence=confidence,
                    days_inactive=days_inactive,
                    resolved_bundle_id=resolved_bundle_id,
                )
            )

        # Primary high-confidence items first (largest first), followed by low-confidence items
        items.sort(key=lambda x: (0 if x.confidence == "high" else 1, -x.size_bytes))
        total_bytes = sum(i.size_bytes for i in items)
        return LeftoverScanResponse(
            scanned_at=datetime.now(timezone.utc).isoformat(),
            installed_apps_count=index.app_count,
            installed_bundle_ids_sample=sorted(index.bundle_ids)[:25],
            total_size_bytes=total_bytes,
            total_size_human=format_bytes(total_bytes),
            items=items,
        )
