"""Installed macOS application scanner, strict companion correlator, and cached PNG icon extractor."""

from __future__ import annotations

import hashlib
import json
import os
import plistlib
import re
import struct
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from .models import AppAssociatedItem, InstalledAppItem, InstalledAppsScanResponse
from .safety_guard import (
    SHARED_VENDOR_ROOT_DIRS,
    SafetyGuard,
    ScanCancelledError,
    batch_du_size_bytes,
    format_bytes,
    get_path_size_bytes,
)
from .scanner_leftovers import (
    EXACT_FRIENDLY_APP_NAMES,
    TEAM_ID_PREFIX_RE,
    UUID_DIR_RE,
    _humanize_app_name,
    _normalize_token,
)

APP_COMPANION_SCAN_DIRS: list[tuple[str, str, str]] = [
    ("Library/Application Support", "应用数据", "存放该软件的配置与本地支持数据"),
    ("Library/Caches", "应用缓存", "软件运行时生成的临时缓存，卸载时可一并移除"),
    ("Library/Containers", "沙盒容器", "macOS 为该软件分配的独立沙盒运行数据"),
    ("Library/Group Containers", "共享容器", "该软件专属应用组共享的本地数据"),
    ("Library/Preferences", "偏好设置", "记录软件界面布局与常规偏好的本地设置文件"),
    ("Library/Logs", "运行日志", "软件日常运行时留下的故障排查日志记录"),
    ("Library/Saved Application State", "窗口状态", "记录软件上次关闭时的窗口位置与状态"),
]

# Explicit app-specific overrides for readable display names
APP_DISPLAY_OVERRIDES: dict[str, str] = {
    "com.google.drivefs": "Google Drive",
    "com.google.drivefs.shortcuts.docs": "Google Docs",
    "com.google.drivefs.shortcuts.sheets": "Google Sheets",
    "com.google.drivefs.shortcuts.slides": "Google Slides",
    "com.lemon.lvpro": "剪映专业版",
    "videofusion-macos": "剪映专业版",
    "com.electron.lark": "飞书 (Lark)",
    "com.bytedance.feishu": "飞书",
    "com.tencent.xinwechat": "微信",
    "com.tencent.weworkmac": "企业微信",
    "com.tencent.qq": "QQ",
    "ru.keepcoder.telegram": "Telegram",
    "org.telegram.desktop": "Telegram Desktop",
    "com.tinyspeck.slackmacgap": "Slack",
    "com.hnc.discord": "Discord",
    "com.quark.clouddrive.desktop": "夸克网盘",
    "com.baidu.baidunetdisk-mac": "百度网盘",
    "com.alibaba.dingtalkmac": "钉钉",
    "com.kingsoft.wpsoffice.mac": "WPS Office",
    "com.netease.163music": "网易云音乐",
    "com.xingin.rednote": "小红书",
    "io.github.clash-verge-rev.clash-verge-rev": "Clash Verge Rev",
    "com.follow.clash": "FlClash",
    "com.metacubex.clashx.meta": "ClashX Meta",
    "ws.stash.app.mac": "Stash",
    "com.crossutility.quantumult-x": "Quantumult X",
    "io.nekohasekai.sfm": "sing-box (SFM)",
    "app.hiddify.com": "Hiddify",
    "com.nebula.karing": "Karing",
    "io.tailscale.ipn.macos": "Tailscale",
    "com.zerotier.zerotier-one": "ZeroTier",
    "com.wireguard.macos": "WireGuard",
    "com.cloudflare.1dot1dot1dot1.macos": "Cloudflare WARP",
    "net.mullvad.vpn": "Mullvad VPN",
    "com.docker.docker": "Docker Desktop",
    "com.openai.chat": "ChatGPT",
    "com.klear.app": "Klear",
}

# Strictly vetted 1-to-1 companion directories that do not match the main bundle ID
EXACT_APP_COMPANIONS: dict[str, set[str]] = {
    "com.electron.lark": {"larkshell"},
    "com.bytedance.feishu": {"larkshell"},
    "com.google.drivefs": {"google/drivefs"},
}

# Vendor & generic tokens forbidden from matching standalone companion folders across unrelated apps
GENERIC_UNINSTALL_TOKENS: frozenset[str] = frozenset(
    SHARED_VENDOR_ROOT_DIRS
    | {
        "com",
        "org",
        "net",
        "io",
        "cn",
        "tv",
        "me",
        "dev",
        "ai",
        "co",
        "app",
        "apps",
        "mac",
        "macos",
        "osx",
        "desktop",
        "client",
        "helper",
        "agent",
        "daemon",
        "service",
        "launcher",
        "updater",
        "update",
        "github",
        "gitlab",
        "sourceforge",
        "electron",
        "flutter",
        "drive",
        "cloud",
        "studio",
        "docs",
        "sheets",
        "slides",
        "pro",
        "tools",
        "tool",
        "office",
        "browser",
        "player",
        "editor",
        "sync",
        "backup",
        "manager",
        "connect",
        "notes",
        "note",
        "web",
        "mail",
        "chat",
        "video",
        "music",
        "photo",
        "photos",
        "reader",
        "viewer",
        "suite",
        "work",
        "assistant",
        "shortcut",
        "shortcuts",
    }
)


@dataclass(frozen=True)
class _IndexedLibEntry:
    name: str
    path: str
    real_path: str
    location_type: str
    explain: str
    match_key: str  # resolved bundle ID (for UUID containers) or entry/subentry name
    rel_subkey: str  # lowercase name or vendor/subentry path (e.g. "google/drivefs")


@dataclass
class _AppCandidate:
    entry_path: str
    real_str: str
    is_symlink: bool
    stem: str
    bundle_id: str
    bundle_id_orig: str
    version: str
    display_name: str
    app_size_bytes: int
    is_shortcut: bool
    protect_reason: str | None
    running_app: str | None
    exact_names: set[str]
    arch: str = "unknown"
    arch_label: str = ""
    is_intel_only: bool = False
    install_source: str = "standalone"
    install_source_label: str = "独立安装"
    brew_cask_token: str | None = None
    brew_uninstall_command: str = ""


_CPU_TYPE_ARM64 = 0x0100000C
_CPU_TYPE_X86_64 = 0x01000007
_CPU_TYPE_X86 = 0x00000007


def detect_app_architecture(app_real_path: str, executable_name: str = "") -> tuple[str, str, bool]:
    """Read Mach-O / Universal Fat header directly (zero subprocesses) to identify architecture."""
    macos_dir = Path(app_real_path) / "Contents" / "MacOS"
    exe_path: Path | None = None
    if executable_name:
        cand = macos_dir / executable_name
        if cand.is_file() and not cand.is_symlink():
            exe_path = cand
    if exe_path is None and macos_dir.is_dir():
        try:
            for ent in os.scandir(macos_dir):
                if ent.is_file(follow_symlinks=False):
                    exe_path = Path(ent.path)
                    break
        except OSError:
            pass
    if exe_path is None:
        return "unknown", "", False

    try:
        with exe_path.open("rb") as f:
            header = f.read(680)
    except OSError:
        return "unknown", "", False

    if len(header) < 8:
        return "unknown", "", False

    if header.startswith(b"#!"):
        return "script", "脚本/通用", False

    magic_be = struct.unpack(">I", header[:4])[0]
    magic_le = struct.unpack("<I", header[:4])[0]
    cpus: set[int] = set()

    if magic_be in (0xFEEDFACF, 0xFEEDFACE):
        cpus.add(struct.unpack(">I", header[4:8])[0])
    elif magic_le in (0xFEEDFACF, 0xFEEDFACE):
        cpus.add(struct.unpack("<I", header[4:8])[0])
    elif magic_be == 0xCAFEBABE:
        nfat = struct.unpack(">I", header[4:8])[0]
        if 1 <= nfat <= 20:
            needed = 8 + nfat * 20
            if len(header) < needed:
                try:
                    with exe_path.open("rb") as f:
                        header = f.read(needed)
                except OSError:
                    pass
            count = min(nfat, max(0, (len(header) - 8) // 20))
            for i in range(count):
                off = 8 + i * 20
                cpus.add(struct.unpack(">I", header[off : off + 4])[0])
    elif magic_be == 0xCAFEBABF:
        nfat = struct.unpack(">I", header[4:8])[0]
        if 1 <= nfat <= 15:
            needed = 8 + nfat * 32
            if len(header) < needed:
                try:
                    with exe_path.open("rb") as f:
                        header = f.read(needed)
                except OSError:
                    pass
            count = min(nfat, max(0, (len(header) - 8) // 32))
            for i in range(count):
                off = 8 + i * 32
                cpus.add(struct.unpack(">I", header[off : off + 4])[0])
    else:
        return "unknown", "", False

    has_arm64 = _CPU_TYPE_ARM64 in cpus
    has_x86 = (_CPU_TYPE_X86_64 in cpus) or (_CPU_TYPE_X86 in cpus)
    if has_arm64 and has_x86:
        return "universal", "通用 (Universal)", False
    if has_arm64:
        return "apple_silicon", "Apple Silicon 原生", False
    if has_x86:
        return "intel", "Intel (Rosetta)", True
    return "unknown", "", False


def _resolve_uuid_bundle_id(container_dir: Path) -> str | None:
    meta_plist = container_dir / ".com.apple.containermanagerd.metadata.plist"
    if not meta_plist.is_file():
        return None
    try:
        with meta_plist.open("rb") as f:
            meta = plistlib.load(f)
        bid = meta.get("MCMMetadataIdentifier")
        if isinstance(bid, str) and bid.strip():
            return bid.strip()
    except Exception:
        return None
    return None


def _build_library_entries(home_dir: Path) -> list[_IndexedLibEntry]:
    entries: list[_IndexedLibEntry] = []
    drill_parents = {"Library/Application Support", "Library/Caches", "Library/Logs"}

    for rel_dir, loc_label, explain in APP_COMPANION_SCAN_DIRS:
        scan_root = home_dir / rel_dir
        if not scan_root.is_dir():
            continue
        try:
            with os.scandir(scan_root) as it:
                for sub in it:
                    if sub.name.startswith(".") or sub.name in {".DS_Store", ".localized"}:
                        continue
                    sub_path = Path(sub.path)

                    # Drill 1 level into shared vendor root folders (e.g. Google/DriveFS) and NEVER emit the parent
                    if (
                        rel_dir in drill_parents
                        and sub.name.strip().lower() in SHARED_VENDOR_ROOT_DIRS
                        and sub.is_dir(follow_symlinks=False)
                    ):
                        try:
                            with os.scandir(sub.path) as sub_it:
                                for child in sub_it:
                                    if child.name.startswith(".") or child.name in {".DS_Store", ".localized"}:
                                        continue
                                    rel_sub = f"{sub.name}/{child.name}"
                                    entries.append(
                                        _IndexedLibEntry(
                                            name=rel_sub,
                                            path=child.path,
                                            real_path=os.path.realpath(child.path),
                                            location_type=loc_label,
                                            explain=explain,
                                            match_key=child.name,
                                            rel_subkey=rel_sub.lower(),
                                        )
                                    )
                        except OSError:
                            pass
                        continue

                    match_key = sub.name
                    if rel_dir == "Library/Containers" and UUID_DIR_RE.match(sub.name):
                        resolved = _resolve_uuid_bundle_id(sub_path)
                        if not resolved:
                            continue
                        match_key = resolved

                    entries.append(
                        _IndexedLibEntry(
                            name=sub.name,
                            path=sub.path,
                            real_path=os.path.realpath(sub.path),
                            location_type=loc_label,
                            explain=explain,
                            match_key=match_key,
                            rel_subkey=match_key.lower(),
                        )
                    )
        except OSError:
            continue
    return entries


def _strip_entry_name(raw_name: str) -> str:
    res = raw_name
    for suffix in (".savedState", ".plist", ".binarycookies", ".lockfile"):
        if res.lower().endswith(suffix.lower()):
            res = res[: -len(suffix)]
    return TEAM_ID_PREFIX_RE.sub("", res)


def _choose_display_name(stem: str, bundle_id: str, meta: dict[str, str]) -> str:
    bid_low = bundle_id.lower().strip()
    if bid_low in APP_DISPLAY_OVERRIDES:
        return APP_DISPLAY_OVERRIDES[bid_low]
    if bid_low in EXACT_FRIENDLY_APP_NAMES:
        return EXACT_FRIENDLY_APP_NAMES[bid_low]
    stem_low = stem.lower().strip()
    if stem_low in APP_DISPLAY_OVERRIDES:
        return APP_DISPLAY_OVERRIDES[stem_low]

    plist_disp = (meta.get("display_name") or meta.get("name") or "").strip()
    # Prefer readable .app filename stem when Info.plist CFBundleName is an internal codename (e.g. drivefs/lvpro)
    if stem and plist_disp:
        last_bid_seg = bid_low.split(".")[-1] if bid_low else ""
        if (
            plist_disp.lower() == last_bid_seg
            and (" " in stem or len(stem) > len(plist_disp) + 2)
            and plist_disp.lower() != stem_low
        ):
            return stem

    raw_title = plist_disp or stem
    friendly = _humanize_app_name(raw_title, bundle_id or None)
    # Only replace raw_title with _humanize_app_name if it resolved to an explicit friendly Chinese name
    if friendly and friendly != raw_title and any("\u4e00" <= ch <= "\u9fff" for ch in friendly):
        return friendly
    if " " in stem and len(stem) >= len(raw_title):
        return stem
    return raw_title or stem


def _find_icns_path(app_real: Path, icon_file: str) -> Path | None:
    res_dir = app_real / "Contents" / "Resources"
    if not res_dir.is_dir():
        return None
    if icon_file:
        candidates = [res_dir / icon_file]
        if not icon_file.lower().endswith(".icns"):
            candidates.append(res_dir / f"{icon_file}.icns")
        for c in candidates:
            if c.is_file():
                return c
    try:
        for entry in os.scandir(res_dir):
            if entry.is_file() and entry.name.lower().endswith(".icns"):
                return Path(entry.path)
    except OSError:
        pass
    return None


def extract_app_icon_png(guard: SafetyGuard, app_real_path: str) -> Path | None:
    """Convert a validated .app bundle icon into a cached 96x96 PNG file under ~/Library/Caches."""
    app_real = Path(app_real_path)
    if not app_real.is_dir():
        return None

    cache_dir = guard.home_dir / "Library" / "Caches" / "Klear" / "app_icons"
    cache_dir.mkdir(parents=True, exist_ok=True)

    try:
        mtime = app_real.stat().st_mtime
    except OSError:
        mtime = 0.0
    cache_key = hashlib.sha256(f"{app_real_path}:{mtime}".encode("utf-8")).hexdigest()[:16]
    out_png = cache_dir / f"{cache_key}.png"
    if out_png.is_file() and out_png.stat().st_size > 0:
        return out_png

    tmp_png = cache_dir / f".{cache_key}.{os.getpid()}.{threading.get_ident()}.tmp.png"
    meta = guard._read_app_plist_meta(app_real_path)
    icns_path = _find_icns_path(app_real, meta.get("icon_file", ""))

    def _prune_icon_cache(limit: int = 200) -> None:
        try:
            cached = [p for p in cache_dir.iterdir() if p.is_file() and p.suffix.lower() == ".png" and not p.name.startswith(".")]
            if len(cached) > limit:
                cached.sort(key=lambda p: p.stat().st_mtime)
                for old_p in cached[: len(cached) - limit]:
                    old_p.unlink(missing_ok=True)
        except OSError:
            pass

    if icns_path is not None:
        try:
            subprocess.run(
                ["sips", "-s", "format", "png", "-z", "96", "96", str(icns_path), "--out", str(tmp_png)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
                check=False,
            )
            if tmp_png.is_file() and tmp_png.stat().st_size > 0:
                os.replace(tmp_png, out_png)
                _prune_icon_cache()
                return out_png
        except Exception:
            pass
        finally:
            tmp_png.unlink(missing_ok=True)

    try:
        from AppKit import NSBitmapImageFileTypePNG, NSBitmapImageRep, NSWorkspace  # type: ignore

        ws = NSWorkspace.sharedWorkspace()
        ns_img = ws.iconForFile_(str(app_real))
        if ns_img is not None:
            ns_img.setSize_((96.0, 96.0))
            tiff_data = ns_img.TIFFRepresentation()
            if tiff_data is not None:
                rep = NSBitmapImageRep.imageRepWithData_(tiff_data)
                if rep is not None:
                    png_data = rep.representationUsingType_properties_(NSBitmapImageFileTypePNG, None)
                    if png_data is not None:
                        tmp_png.write_bytes(bytes(png_data))
                        if tmp_png.is_file() and tmp_png.stat().st_size > 0:
                            os.replace(tmp_png, out_png)
                            _prune_icon_cache()
                            return out_png
    except Exception:
        pass
    finally:
        tmp_png.unlink(missing_ok=True)

    return None


def _fast_app_bundle_size(app_path: Path, cancel_event: threading.Event | None = None, timeout: float = 2.0) -> int:
    """Fast cancellable .app size calculation via du -sk with safe Python fallback."""
    if cancel_event is not None and cancel_event.is_set():
        raise ScanCancelledError("已停止应用扫描")
    try:
        proc = subprocess.Popen(
            ["du", "-skx", "--", str(app_path)],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
        )
    except OSError:
        return get_path_size_bytes(app_path)

    deadline = time.monotonic() + timeout
    out = ""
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
            raise ScanCancelledError("已停止应用扫描")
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
            return get_path_size_bytes(app_path)
        try:
            out, _ = proc.communicate(timeout=min(0.05, rem))
            break
        except subprocess.TimeoutExpired:
            continue

    tok = (out or "").strip().split()[:1]
    if tok and tok[0].isdigit():
        return int(tok[0]) * 1024
    return get_path_size_bytes(app_path)


MDLS_NULL_MARKER = "__KLEAR_NULL__"


def parse_mdls_timestamp(raw_val: str) -> datetime | None:
    """Parse Spotlight mdls timestamp string; return None conservatively for (null) or invalid."""
    val = (raw_val or "").strip()
    if not val or val in {MDLS_NULL_MARKER, "(null)", "null"}:
        return None
    for fmt in ("%Y-%m-%d %H:%M:%S %z", "%Y-%m-%d %H:%M:%S"):
        try:
            dt = datetime.strptime(val, fmt)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt
        except ValueError:
            continue
    return None


def parse_mdls_batch_output(paths: list[str], raw_stdout: str) -> dict[str, datetime | None]:
    """Parse batched mdls kMDItemLastUsedDate output with strict 1:1 path alignment."""
    if not paths or not raw_stdout:
        return {}
    if "\x00" in raw_stdout or (len(paths) == 1 and "kMDItemLastUsedDate" not in raw_stdout):
        parts = raw_stdout.split("\x00")
        if len(parts) == len(paths) + 1 and parts[-1] == "":
            parts.pop()
        if len(parts) != len(paths):
            return {}
        return {p: parse_mdls_timestamp(v) for p, v in zip(paths, parts)}

    vals: list[str] = []
    for line in raw_stdout.splitlines():
        stripped = line.strip()
        if stripped.startswith("kMDItemLastUsedDate") and "=" in stripped:
            vals.append(stripped.split("=", 1)[1].strip())
    if len(vals) != len(paths):
        return {}
    return {p: parse_mdls_timestamp(v) for p, v in zip(paths, vals)}


def format_last_used_label(days: int) -> str:
    """Format elapsed days since last use into a concise Chinese label."""
    if days <= 0:
        return "上次使用：今天"
    if days == 1:
        return "上次使用：昨天"
    if days < 30:
        return f"上次使用：{days} 天前"
    if days < 365:
        return f"上次使用：{days // 30} 个月前"
    return f"上次使用：{days // 365} 年前"


def batch_query_app_last_used(
    app_paths: list[str],
    now: datetime | None = None,
    cancel_event: threading.Event | None = None,
) -> dict[str, tuple[str | None, int | None, str | None, bool]]:
    """Query Spotlight kMDItemLastUsedDate in batches. Unknown/(null) never marks is_unused_90d."""
    if not app_paths:
        return {}

    ref_now = now or datetime.now(timezone.utc)
    if ref_now.tzinfo is None:
        ref_now = ref_now.replace(tzinfo=timezone.utc)

    results: dict[str, tuple[str | None, int | None, str | None, bool]] = {}
    chunk_size = 200
    for i in range(0, len(app_paths), chunk_size):
        if cancel_event is not None and cancel_event.is_set():
            raise ScanCancelledError("已停止应用扫描")
        chunk = app_paths[i : i + chunk_size]
        mdls_cmd = [
            "mdls",
            "-raw",
            "-name",
            "kMDItemLastUsedDate",
            "-nullMarker",
            MDLS_NULL_MARKER,
            *chunk,
        ]
        try:
            if cancel_event is None:
                proc = subprocess.run(
                    mdls_cmd,
                    capture_output=True,
                    text=True,
                    timeout=4.0,
                    check=False,
                )
                stdout_txt = proc.stdout or ""
            else:
                proc = subprocess.Popen(
                    mdls_cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    text=True,
                )
                deadline = time.monotonic() + 4.0
                stdout_txt = ""
                while True:
                    if cancel_event.is_set():
                        try:
                            proc.terminate()
                            proc.wait(timeout=0.3)
                        except Exception:
                            try:
                                proc.kill()
                            except Exception:
                                pass
                        raise ScanCancelledError("已停止应用扫描")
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
                        raise subprocess.TimeoutExpired("mdls", 4.0)
                    try:
                        stdout_txt, _ = proc.communicate(timeout=min(0.05, rem))
                        break
                    except subprocess.TimeoutExpired:
                        continue
        except ScanCancelledError:
            raise
        except (FileNotFoundError, subprocess.TimeoutExpired, OSError):
            continue

        parsed = parse_mdls_batch_output(chunk, stdout_txt)
        for p in chunk:
            dt = parsed.get(p)
            if dt is None:
                results[p] = (None, None, None, False)
                continue
            delta_secs = (ref_now - dt.astimezone(timezone.utc)).total_seconds()
            days = max(0, int(delta_secs // 86400))
            iso = dt.astimezone().isoformat(timespec="seconds")
            label = format_last_used_label(days)
            results[p] = (iso, days, label, days > 90)
    return results


class AppScanner:
    """Scan installed macOS applications with zero cross-app collateral companion correlation."""

    def __init__(
        self,
        guard: SafetyGuard,
        app_dirs: list[Path] | None = None,
        caskroom_dirs: list[Path] | None = None,
    ):
        self.guard = guard
        self.app_dirs = app_dirs
        self.caskroom_dirs = caskroom_dirs

    @staticmethod
    def _build_homebrew_cask_map(caskroom_dirs: list[Path]) -> tuple[dict[str, str], list[str]]:
        """Map installed Homebrew Cask .app bundle names/stems to cask tokens without invoking brew CLI."""
        app_to_token: dict[str, str] = {}
        caskroom_reals: list[str] = []
        app_rb_re = re.compile(
            r"""(?:^|\s)app\s+["']([^"']+\.app)["'](?:[^\n#]*?target:\s*["']([^"']+\.app)["'])?""",
            re.MULTILINE,
        )

        def _extract_json_apps(txt: str) -> list[str]:
            found: list[str] = []
            try:
                data = json.loads(txt)
            except Exception:
                return found
            if not isinstance(data, dict):
                return found
            artifacts = data.get("artifacts")
            if not isinstance(artifacts, list):
                return found
            for art in artifacts:
                if not isinstance(art, dict):
                    continue
                app_val = art.get("app")
                if not isinstance(app_val, list):
                    continue
                target_name = ""
                source_name = ""
                for elem in app_val:
                    if isinstance(elem, str) and elem.strip().lower().endswith(".app") and not source_name:
                        source_name = elem.strip()
                    elif isinstance(elem, dict):
                        tgt = elem.get("target")
                        if isinstance(tgt, str) and tgt.strip().lower().endswith(".app"):
                            target_name = tgt.strip()
                chosen = target_name or source_name
                if chosen:
                    found.append(chosen)
            return found

        for cr_dir in caskroom_dirs:
            if not cr_dir.exists() or not cr_dir.is_dir():
                continue
            caskroom_reals.append(os.path.realpath(cr_dir))
            try:
                token_entries = list(os.scandir(cr_dir))
            except OSError:
                continue
            for tok_ent in token_entries:
                if tok_ent.name.startswith(".") or not tok_ent.is_dir(follow_symlinks=False):
                    continue
                token = tok_ent.name
                try:
                    sub_entries = list(os.scandir(tok_ent.path))
                except OSError:
                    continue
                for sub_ent in sub_entries:
                    if not sub_ent.is_dir(follow_symlinks=False):
                        continue
                    if sub_ent.name == ".metadata":
                        # Walk Caskroom/<token>/.metadata/<ver>/<ts>/Casks/<token>.{rb,json}
                        for root, _dirs, files in os.walk(sub_ent.path):
                            for fn in files:
                                low_fn = fn.lower()
                                if not (low_fn.endswith(".rb") or low_fn.endswith(".json")):
                                    continue
                                try:
                                    txt = Path(os.path.join(root, fn)).read_text(encoding="utf-8", errors="ignore")
                                except OSError:
                                    continue
                                if low_fn.endswith(".rb"):
                                    matches = [(tgt or src) for src, tgt in app_rb_re.findall(txt)]
                                else:
                                    matches = _extract_json_apps(txt)
                                for raw_app in matches:
                                    base = os.path.basename(raw_app.strip()).lower()
                                    if base.endswith(".app"):
                                        app_to_token.setdefault(base, token)
                                        app_to_token.setdefault(Path(base).stem.lower(), token)
                    elif not sub_ent.name.startswith("."):
                        try:
                            for ver_ent in os.scandir(sub_ent.path):
                                if ver_ent.name.lower().endswith(".app"):
                                    base = ver_ent.name.lower()
                                    app_to_token.setdefault(base, token)
                                    app_to_token.setdefault(Path(base).stem.lower(), token)
                        except OSError:
                            continue
        return app_to_token, caskroom_reals

    @staticmethod
    def _detect_app_install_source(
        app_entry_path: str,
        app_real_path: str,
        stem: str,
        cask_map: dict[str, str],
        caskroom_reals: list[str],
    ) -> tuple[str, str, str | None, str]:
        """Classify app install origin as App Store, Homebrew Cask, or Standalone."""
        if (Path(app_real_path) / "Contents" / "_MASReceipt" / "receipt").is_file():
            return "app_store", "App Store", None, ""

        for cr_real in caskroom_reals:
            cr_prefix = cr_real.rstrip("/") + "/"
            if app_real_path.startswith(cr_prefix):
                rel = app_real_path[len(cr_prefix) :]
                token = rel.split(os.sep)[0] if rel else ""
                if token and not token.startswith("."):
                    return "homebrew_cask", "Homebrew Cask", token, f"brew uninstall --cask {token}"

        for key in (
            Path(app_entry_path).name.lower(),
            Path(app_real_path).name.lower(),
            stem.lower(),
        ):
            token = cask_map.get(key)
            if token:
                return "homebrew_cask", "Homebrew Cask", token, f"brew uninstall --cask {token}"

        return "standalone", "独立安装", None, ""

    @staticmethod
    def _build_exact_names(stem: str, meta: dict[str, str]) -> set[str]:
        exact: set[str] = set()
        for src in (stem, meta.get("name", ""), meta.get("display_name", ""), meta.get("executable", "")):
            nt = _normalize_token(src)
            if len(nt) >= 4 and nt not in GENERIC_UNINSTALL_TOKENS:
                exact.add(nt)
        return exact

    @staticmethod
    def _match_score(entry: _IndexedLibEntry, app: _AppCandidate) -> tuple[int, int]:
        """Return (priority_score, specificity_len). Higher wins ownership; 0 means no match."""
        stripped = _strip_entry_name(entry.match_key)
        lower = stripped.lower().strip()
        if not lower:
            return 0, 0

        # Strip optional Apple "group." prefix when comparing Group Containers against app bundle ID
        group_core = lower[6:] if lower.startswith("group.") else lower
        bid = app.bundle_id

        # 1. Exact Bundle ID / explicit Group Container match (highest specificity)
        if bid:
            if lower == bid or group_core == bid:
                return 100, len(bid) + 100
            if (
                lower.startswith(bid + ".")
                or group_core.startswith(bid + ".")
            ):
                return 95, len(bid)

        # 2. Explicitly mapped single-app companion directories
        companions = EXACT_APP_COMPANIONS.get(bid, set())
        if entry.rel_subkey in companions or lower in companions:
            return 90, len(entry.rel_subkey)

        # Nested shortcut components (e.g. Google Docs/Sheets/Slides < 1MB) ONLY match their own exact Bundle ID
        if app.is_shortcut:
            return 0, 0

        # 3. Exact non-generic application name match (for folders like ~/Library/Application Support/QuarkCloudDrive)
        norm = _normalize_token(stripped)
        if (
            norm
            and len(norm) >= 4
            and norm not in GENERIC_UNINSTALL_TOKENS
            and lower not in SHARED_VENDOR_ROOT_DIRS
            and norm in app.exact_names
        ):
            return 80, len(norm)

        return 0, 0

    def scan_installed_apps(
        self,
        cancel_event: threading.Event | None = None,
        progress_cb: Callable[[str, str, int, int], None] | None = None,
    ) -> InstalledAppsScanResponse:
        roots = self.app_dirs if self.app_dirs is not None else [Path(p) for p in self.guard.allowed_app_roots]
        caskroom_dirs = (
            self.caskroom_dirs
            if self.caskroom_dirs is not None
            else [Path("/opt/homebrew/Caskroom"), Path("/usr/local/Caskroom")]
        )
        cask_map, caskroom_reals = self._build_homebrew_cask_map(caskroom_dirs)
        if progress_cb is not None:
            progress_cb("正在索引系统资源库关联目录", "Library", 0, 0)
        lib_entries = _build_library_entries(self.guard.home_dir)

        seen_real_apps: set[str] = set()
        candidates: list[_AppCandidate] = []

        # Pass 1: collect all installed apps first so cross-app ownership exclusivity can be enforced
        for root in roots:
            if cancel_event is not None and cancel_event.is_set():
                raise ScanCancelledError("已停止应用扫描")
            if not root.exists() or not root.is_dir():
                continue
            try:
                dir_entries = list(os.scandir(root))
            except OSError:
                continue

            for entry in dir_entries:
                if cancel_event is not None and cancel_event.is_set():
                    raise ScanCancelledError("已停止应用扫描")
                ep = Path(entry.path)
                if ep.suffix.lower() != ".app":
                    continue
                if not (entry.is_dir(follow_symlinks=False) or entry.is_symlink()):
                    continue

                real_str = os.path.realpath(entry.path)
                if real_str in seen_real_apps or not os.path.isdir(real_str):
                    continue
                seen_real_apps.add(real_str)

                meta = self.guard._read_app_plist_meta(real_str)
                stem = ep.stem
                bundle_id_orig = meta.get("bundle_id", "").strip()
                bundle_id = bundle_id_orig.lower()
                display_name = _choose_display_name(stem, bundle_id, meta)
                version = meta.get("version", "")

                protect_reason = self.guard.is_protected_app_bundle(entry.path, real_str)
                running_app = None if protect_reason else self.guard.detect_running_app_bundle(entry.path, real_str)
                arch, arch_label, is_intel_only = detect_app_architecture(real_str, meta.get("executable", ""))
                inst_src, inst_label, brew_tok, brew_cmd = self._detect_app_install_source(
                    entry.path, real_str, stem, cask_map, caskroom_reals
                )

                candidates.append(
                    _AppCandidate(
                        entry_path=entry.path,
                        real_str=real_str,
                        is_symlink=entry.is_symlink(),
                        stem=stem,
                        bundle_id=bundle_id,
                        bundle_id_orig=bundle_id_orig,
                        version=version,
                        display_name=display_name,
                        app_size_bytes=0,
                        is_shortcut=False,
                        protect_reason=protect_reason,
                        running_app=running_app,
                        exact_names=self._build_exact_names(stem, meta),
                        arch=arch,
                        arch_label=arch_label,
                        is_intel_only=is_intel_only,
                        install_source=inst_src,
                        install_source_label=inst_label,
                        brew_cask_token=brew_tok,
                        brew_uninstall_command=brew_cmd,
                    )
                )
                if progress_cb is not None and len(candidates) % 5 == 0:
                    progress_cb("正在识别应用清单与芯片架构", display_name or stem, len(candidates), 0)

        if progress_cb is not None:
            progress_cb("正在计算应用本体体积与最近使用时间", f"{len(candidates)} 个应用", len(candidates), 0)

        # Pass 1.2 + 1.5: compute bundle physical sizes (small chunks so large bundles like Xcode don't block others)
        # concurrently with single batched Spotlight last-used query
        pool = ThreadPoolExecutor(max_workers=2)
        f_bundles = pool.submit(
            batch_du_size_bytes,
            [Path(app.real_str) for app in candidates],
            cancel_event,
            6.0,
            8,
            2,
        )
        f_last_used = pool.submit(
            batch_query_app_last_used,
            [app.real_str for app in candidates],
            None,
            cancel_event,
        )
        try:
            bundle_size_map = f_bundles.result()
            last_used_map = f_last_used.result()
        except BaseException:
            if cancel_event is not None:
                cancel_event.set()
            f_bundles.cancel()
            f_last_used.cancel()
            pool.shutdown(wait=False, cancel_futures=True)
            raise
        else:
            pool.shutdown(wait=True)

        bundle_bytes_total = 0
        for app in candidates:
            app_size = bundle_size_map.get(app.real_str, 0)
            app.app_size_bytes = app_size
            bundle_bytes_total += max(0, int(app_size))
            app.is_shortcut = (
                (".shortcuts." in app.bundle_id or "shortcut" in app.bundle_id)
                and app_size < 1024 * 1024
            ) or (
                app_size < 128 * 1024
                and app.stem.lower() in {"google docs", "google sheets", "google slides"}
            )

        if progress_cb is not None:
            progress_cb("正在统计应用配套支持与缓存体积", f"{len(candidates)} 个应用", len(candidates), bundle_bytes_total)

        # Pass 2: assign each Library entry to at most ONE highest-scoring owner app
        owner_map: dict[int, list[_IndexedLibEntry]] = {i: [] for i in range(len(candidates))}
        for lib_ent in lib_entries:
            best_idx: int | None = None
            best_rank = (0, 0)
            tie = False
            for idx, app in enumerate(candidates):
                rank = self._match_score(lib_ent, app)
                if rank <= (0, 0):
                    continue
                if rank > best_rank:
                    best_rank = rank
                    best_idx = idx
                    tie = False
                elif rank == best_rank and best_rank[0] < 95:
                    tie = True
            if best_idx is not None and not tie:
                owner_map[best_idx].append(lib_ent)

        # Pass 3: validate owned companion items through SafetyGuard(scope="app_uninstall")
        allowed_entries_by_idx: dict[int, list[_IndexedLibEntry]] = {}
        all_assoc_paths: list[Path] = []
        seen_batch_paths: set[str] = set()
        for idx, app in enumerate(candidates):
            if cancel_event is not None and cancel_event.is_set():
                raise ScanCancelledError("已停止应用扫描")
            if app.protect_reason:
                allowed_entries_by_idx[idx] = []
                continue
            seen_assoc_reals: set[str] = set()
            valid_list: list[_IndexedLibEntry] = []
            for lib_ent in owner_map[idx]:
                if lib_ent.real_path in seen_assoc_reals:
                    continue
                chk = self.guard.validate_for_scan(lib_ent.path, scope="app_uninstall")
                if not chk.allowed:
                    continue
                seen_assoc_reals.add(lib_ent.real_path)
                valid_list.append(lib_ent)
                if lib_ent.real_path not in seen_batch_paths:
                    seen_batch_paths.add(lib_ent.real_path)
                    all_assoc_paths.append(Path(lib_ent.real_path))
            allowed_entries_by_idx[idx] = valid_list

        assoc_size_map = batch_du_size_bytes(
            all_assoc_paths,
            cancel_event=cancel_event,
            timeout=6.0,
            max_workers=8,
            chunk_size=8,
        )

        items: list[InstalledAppItem] = []
        for idx, app in enumerate(candidates):
            associated_items: list[AppAssociatedItem] = []
            for lib_ent in allowed_entries_by_idx.get(idx, []):
                asize = assoc_size_map.get(lib_ent.real_path, 0)
                if asize <= 0:
                    continue
                associated_items.append(
                    AppAssociatedItem(
                        id=f"assoc_{hashlib.sha1(lib_ent.real_path.encode('utf-8')).hexdigest()[:12]}",
                        name=lib_ent.name,
                        location_type=lib_ent.location_type,
                        path=lib_ent.real_path,
                        size_bytes=asize,
                        size_human=format_bytes(asize),
                        explain=lib_ent.explain,
                        can_trash=True,
                        block_reason=None,
                    )
                )
            associated_items.sort(key=lambda a: a.size_bytes, reverse=True)

            assoc_size = sum(a.size_bytes for a in associated_items)
            total_size = app.app_size_bytes + assoc_size

            has_icon = False
            if not app.is_symlink and self.guard.is_allowed_top_level_app_bundle(app.real_str):
                has_icon = (Path(app.real_str) / "Contents" / "Resources").is_dir()

            items.append(
                InstalledAppItem(
                    id=f"app_{hashlib.sha1(app.real_str.encode('utf-8')).hexdigest()[:12]}",
                    name=app.stem,
                    display_name=app.display_name,
                    bundle_id=app.bundle_id_orig or None,
                    version=app.version,
                    app_path=app.entry_path,
                    has_icon=has_icon,
                    app_size_bytes=app.app_size_bytes,
                    app_size_human=format_bytes(app.app_size_bytes),
                    associated_size_bytes=assoc_size,
                    associated_size_human=format_bytes(assoc_size),
                    total_size_bytes=total_size,
                    total_size_human=format_bytes(total_size),
                    is_protected=bool(app.protect_reason),
                    protect_reason=app.protect_reason,
                    is_shortcut=app.is_shortcut,
                    is_running=bool(app.running_app),
                    running_app=app.running_app,
                    can_graceful_quit=bool(
                        app.running_app
                        and not app.protect_reason
                        and self.guard.is_protected_from_quit(
                            bundle_id=app.bundle_id_orig or None,
                            app_name=app.display_name or app.stem,
                        )
                        is None
                    ),
                    last_used_iso=last_used_map.get(app.real_str, (None, None, None, False))[0],
                    days_since_last_used=last_used_map.get(app.real_str, (None, None, None, False))[1],
                    last_used_label=last_used_map.get(app.real_str, (None, None, None, False))[2],
                    is_unused_90d=last_used_map.get(app.real_str, (None, None, None, False))[3],
                    arch=app.arch,
                    arch_label=app.arch_label,
                    is_intel_only=app.is_intel_only,
                    install_source=app.install_source,
                    install_source_label=app.install_source_label,
                    brew_cask_token=app.brew_cask_token,
                    brew_uninstall_command=app.brew_uninstall_command,
                    associated_items=associated_items,
                )
            )

        items.sort(key=lambda x: (-x.total_size_bytes, x.display_name.lower()))
        grand_total = sum(x.total_size_bytes for x in items)

        return InstalledAppsScanResponse(
            scanned_at=datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            apps_count=len(items),
            total_size_bytes=grand_total,
            total_size_human=format_bytes(grand_total),
            items=items,
        )
