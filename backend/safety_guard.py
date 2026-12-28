"""Core safety guard for Klear.

This is the ONLY module in Klear allowed to import and invoke `send2trash`.
All deletion paths are routed through `SafetyGuard.safe_trash`.
"""

from __future__ import annotations

import atexit
import errno
import os
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import threading
import time
import unicodedata
import uuid
import weakref
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable

import psutil
from send2trash import send2trash

from .chat_registry import (
    CHAT_CORE_PROTECTED_EXTS,
    CHAT_CORE_PROTECTED_FILENAMES,
    CHAT_CORE_PROTECTED_SEGMENTS,
    is_allowed_chat_cleanup_path,
    is_chat_core_protected_path,
)
from .models import ScanScope, TrashItemResult, TrashResponse
from .proxy_registry import (
    PROXY_CONFIG_KEYWORDS,
    PROXY_DOT_CONFIG_PREFIXES,
    PROXY_EXACT_TOKENS,
    PROXY_PROTECTED_REL_PREFIXES,
    PROXY_QUIT_PROCESS_NAMES,
)
from .storage import StorageManager

# Hard-blocked system root paths (real paths resolved at runtime as well)
SYSTEM_FORBIDDEN_ROOTS: tuple[str, ...] = (
    "/",
    "/System",
    "/Library",
    "/usr",
    "/bin",
    "/sbin",
    "/private",
    "/etc",
    "/var",
    "/Applications",
    "/opt",
    "/Volumes",
    "/cores",
    "/dev",
)

EXTERNAL_VOLUME_SKIP_MOUNTS: frozenset[str] = frozenset({
    "macintosh hd",
    "macintosh hd - data",
    "recovery",
    "preboot",
    "vm",
    "update",
    "timemachine",
    "com.apple.timemachine.localsnapshots",
    "mobilebackups",
})

EXTERNAL_VOLUME_FORBIDDEN_NAMES: frozenset[str] = frozenset({
    ".trashes",
    ".spotlight-v100",
    ".fseventsd",
    ".temporaryitems",
    ".documentrevisions-v100",
    ".apdisk",
    ".volumeicon.icns",
    "backups.backupdb",
    ".timemachine",
})

# Sensitive user subtrees under HOME that are NEVER allowed in any scope
USER_SENSITIVE_REL_PATHS: tuple[str, ...] = (
    ".ssh",
    ".gnupg",
    "Library/Keychains",
    "Library/Cookies",
    "Library/Safari",
    "Library/Mail",
    "Library/Messages",
    "Library/Calendars",
    "Library/Contacts",
    "Library/Accounts",
    "Library/Passwords",
)

SHELL_STARTUP_FILENAMES: frozenset[str] = frozenset(
    {
        ".zshrc",
        ".bashrc",
        ".bash_profile",
        ".zprofile",
        ".profile",
        ".zshenv",
        ".cshrc",
        ".tcshrc",
        ".kshrc",
    }
)

RESTORE_FORBIDDEN_REL_ROOTS: tuple[str, ...] = (
    *USER_SENSITIVE_REL_PATHS,
    "Library/LaunchAgents",
)

# Read-only blackhole directories (iOS/iPadOS local backups & Xcode DeviceSupport/Archives):
# surfaced ONLY as read-only notices, never eligible for auto_cleanup/leftover_cleanup deletion
READONLY_NOTICE_PROTECTED_RELS: tuple[str, ...] = (
    "Library/Application Support/MobileSync",
    "Library/Developer/Xcode/iOS DeviceSupport",
    "Library/Developer/Xcode/watchOS DeviceSupport",
    "Library/Developer/Xcode/visionOS DeviceSupport",
    "Library/Developer/Xcode/tvOS DeviceSupport",
    "Library/Developer/Xcode/Archives",
    "Library/Developer/CoreSimulator/Devices",
    "Library/Developer/CoreSimulator/Profiles/Runtimes",
    "Library/Developer/CoreSimulator/Volumes",
    "Library/Group Containers/HUAQ24HBR6.dev.orbstack",
    "Library/Application Support/OrbStack",
    ".orbstack",
    ".colima",
    ".lima",
    ".local/share/containers",
    "Library/Containers/com.utmapp.UTM/Data/Documents",
)

# Developer project build artifact rules (validated by sibling manifest file + directory markers)
DEV_ARTIFACT_RULES: dict[str, dict[str, Any]] = {
    "node_modules": {
        "manifests": ("package.json",),
        "inner_marker": None,
        "label": "Node.js 依赖 (node_modules)",
        "rebuild_hint": "npm install / pnpm install / yarn",
    },
    ".venv": {
        "manifests": ("pyproject.toml", "requirements.txt", "setup.py", "Pipfile"),
        "inner_marker": "pyvenv.cfg",
        "label": "Python 虚拟环境 (.venv)",
        "rebuild_hint": "python -m venv .venv && pip install -r requirements.txt",
    },
    "venv": {
        "manifests": ("pyproject.toml", "requirements.txt", "setup.py", "Pipfile"),
        "inner_marker": "pyvenv.cfg",
        "label": "Python 虚拟环境 (venv)",
        "rebuild_hint": "python -m venv venv && pip install -r requirements.txt",
    },
    "target": {
        "manifests": ("Cargo.toml", "pom.xml"),
        "inner_marker": None,
        "label": "Rust / Maven 构建产物 (target)",
        "rebuild_hint": "cargo build / mvn package",
    },
    ".next": {
        "manifests": ("package.json",),
        "inner_marker": None,
        "label": "Next.js 构建缓存 (.next)",
        "rebuild_hint": "npm run build / next dev",
    },
    ".nuxt": {
        "manifests": ("package.json",),
        "inner_marker": None,
        "label": "Nuxt 构建缓存 (.nuxt)",
        "rebuild_hint": "npm run build / nuxt dev",
    },
    ".turbo": {
        "manifests": ("package.json",),
        "inner_marker": None,
        "label": "Turborepo 缓存 (.turbo)",
        "rebuild_hint": "turbo run build",
    },
    "Pods": {
        "manifests": ("Podfile",),
        "inner_marker": None,
        "label": "CocoaPods 依赖 (Pods)",
        "rebuild_hint": "pod install",
    },
    ".dart_tool": {
        "manifests": ("pubspec.yaml",),
        "inner_marker": None,
        "label": "Flutter / Dart 构建缓存 (.dart_tool)",
        "rebuild_hint": "flutter pub get / dart pub get",
    },
    ".svelte-kit": {
        "manifests": ("package.json",),
        "inner_marker": None,
        "label": "SvelteKit 构建缓存 (.svelte-kit)",
        "rebuild_hint": "npm run dev / npx svelte-kit sync",
    },
    ".parcel-cache": {
        "manifests": ("package.json",),
        "inner_marker": None,
        "label": "Parcel 打包缓存 (.parcel-cache)",
        "rebuild_hint": "npx parcel build",
    },
}

# Core input methods & security services protected in LaunchAgents
LAUNCH_AGENT_PROTECTED_KEYWORDS: tuple[str, ...] = (
    "inputmethod",
    "squirrel",
    "rime",
    "sogou",
    "wetype",
    "fcitx",
    "karabiner",
    "1password",
    "bitwarden",
    "keepass",
    "littlesnitch",
    "lulu",
    "blockblock",
    "oversight",
    "knockknock",
    "crowdstrike",
    "sentinelone",
    "jamf",
    "santa",
    "osquery",
)

# Personal document/media roots: never allowed as root deletion targets and never in auto_cleanup
USER_CORE_ROOT_REL_PATHS: tuple[str, ...] = (
    "",
    "Library",
    "Desktop",
    "Documents",
    "Pictures",
    "Movies",
    "Music",
    "Downloads",
)

# Native macOS non-"com.apple.*" user-level system directories that must never be flagged/trashed as leftovers
MACOS_NATIVE_USER_SYSTEM_DIRS: frozenset[str] = frozenset(
    {
        "fileprovider",
        "clouddocs",
        "addressbook",
        "callhistorydb",
        "crashreporter",
        "dock",
        "knowledge",
        "mobilesync",
        "syncservices",
        "icloud",
        "apple",
        "diskimages",
        "facetime",
        "preview",
        "quick look",
        "quicklook",
        "icdd",
        "animoji",
        "differentialprivacy",
    }
)

# Multi-app vendor root folders that must never be treated as a single app's uninstall companion
SHARED_VENDOR_ROOT_DIRS: frozenset[str] = frozenset(
    {
        "google",
        "microsoft",
        "adobe",
        "tencent",
        "bytedance",
        "alibaba",
        "apple",
        "jetbrains",
        "openai",
        "anthropic",
        "meta",
        "mozilla",
        "oracle",
        "autodesk",
        "dropbox",
        "amazon",
        "baidu",
        "netease",
        "huawei",
        "xiaomi",
    }
)

BROWSER_PROFILE_SUBDIRS: frozenset[str] = frozenset(
    {
        "google/chrome",
        "bravesoftware",
        "microsoft edge",
        "arc",
        "chromium",
        "vivaldi",
        "firefox",
        "zen",
    }
)

APP_UNINSTALL_LIBRARY_PARENTS: tuple[str, ...] = (
    "Library/Application Support",
    "Library/Caches",
    "Library/Containers",
    "Library/Group Containers",
    "Library/Preferences",
    "Library/Logs",
    "Library/Saved Application State",
)

# Core OS & active proxy/VPN processes must never be force-quit or unloaded via Klear
QUIT_PROTECTED_PROCESS_NAMES: frozenset[str] = frozenset(
    {
        "finder",
        "windowserver",
        "dock",
        "systemuiserver",
        "loginwindow",
        "wallpaperagent",
        "controlcenter",
        "notificationcenter",
        "spotlight",
        "launchd",
        "kernel_task",
        "coreaudiod",
        "mds",
        "mds_stores",
        "geod",
        "cloudd",
        "passd",
        "sirittsd",
        "voicetriggerd",
        "familycircled",
        "fileproviderd",
        "bird",
        "klear",
    }
    | set(PROXY_QUIT_PROCESS_NAMES)
)

_COMPACT_QUIT_PROTECTED_NAMES: frozenset[str] = frozenset(
    re.sub(r"[^a-z0-9]", "", x) for x in QUIT_PROTECTED_PROCESS_NAMES if re.sub(r"[^a-z0-9]", "", x)
)

APP_QUIT_ALIASES: dict[str, tuple[str, ...]] = {
    "微信": ("com.tencent.xinwechat", "wechat", "weixin", "微信"),
    "wechat": ("com.tencent.xinwechat", "wechat", "weixin", "微信"),
    "weixin": ("com.tencent.xinwechat", "wechat", "weixin", "微信"),
    "企业微信": ("com.tencent.weworkmac", "wecom", "wxwork", "企业微信"),
    "wecom": ("com.tencent.weworkmac", "wecom", "wxwork", "企业微信"),
    "wxwork": ("com.tencent.weworkmac", "wecom", "wxwork", "企业微信"),
    "飞书": ("com.electron.lark", "com.bytedance.feishu", "lark", "feishu", "larkshell", "飞书"),
    "lark": ("com.electron.lark", "lark", "larkshell", "飞书"),
    "larkshell": ("com.electron.lark", "com.bytedance.feishu", "lark", "feishu", "larkshell", "飞书"),
    "feishu": ("com.electron.lark", "com.bytedance.feishu", "feishu", "lark", "larkshell", "飞书"),
    "钉钉": ("com.alibaba.dingtalkmac", "dingtalk", "钉钉", "dingtalkmac"),
    "dingtalk": ("com.alibaba.dingtalkmac", "dingtalk", "钉钉", "dingtalkmac"),
    "qq": ("com.tencent.qq", "qq", "ntqq"),
    "ntqq": ("com.tencent.qq", "qq", "ntqq"),
    "telegram": ("ru.keepcoder.telegram", "org.telegram.desktop", "telegram", "telegram desktop"),
    "slack": ("com.tinyspeck.slackmacgap", "slack"),
    "discord": ("com.hnc.discord", "discord"),
    "google chrome": ("com.google.chrome", "google chrome", "chrome"),
    "chrome": ("com.google.chrome", "google chrome", "chrome"),
    "chromium": ("org.chromium.chromium", "chromium"),
    "microsoft edge": ("com.microsoft.edgemac", "microsoft edge"),
    "arc": ("company.thebrowser.browser", "arc"),
    "vivaldi": ("com.vivaldi.vivaldi", "vivaldi"),
    "brave browser": ("com.brave.browser", "brave browser", "brave"),
    "firefox": ("org.mozilla.firefox", "firefox"),
    "visual studio code": ("com.microsoft.vscode", "visual studio code", "code"),
    "code": ("com.microsoft.vscode", "visual studio code", "code"),
    "cursor": ("com.todesktop.230313mzl4w4u92", "cursor"),
    "windsurf": ("com.exafunction.windsurf", "windsurf"),
    "figma": ("com.figma.desktop", "figma"),
    "notion": ("notion.id", "notion"),
    "obsidian": ("md.obsidian", "obsidian"),
}

PROXY_PROTECTED_CONFIG_EXTS: frozenset[str] = frozenset(
    {
        ".yaml",
        ".yml",
        ".json",
        ".plist",
        ".conf",
        ".mmdb",
        ".dat",
        ".db",
        ".sqlite",
        ".sqlite3",
    }
)

# Browser login state, cookies, extensions, bookmarks protection
BROWSER_PROTECTED_PATH_PARTS: frozenset[str] = frozenset(
    {
        "cookies",
        "cookies-journal",
        "cookies.sqlite",
        "cookies.sqlite-wal",
        "local storage",
        "localstorage",
        "indexeddb",
        "extensions",
        "extension state",
        "extension rules",
        "local extension settings",
        "sync extension settings",
        "managed extension settings",
        "bookmarks",
        "bookmarks.bak",
        "bookmarks.plist",
        "extensions.plist",
        "login data",
        "login data for account",
        "web data",
        "history",
        "places.sqlite",
        "key4.db",
        "logins.json",
        "session storage",
        "sessions",
        "storage",
        "preferences",
        "secure preferences",
    }
)

# Safe browser pure HTTP disk cache directory names
BROWSER_CACHE_DIR_NAMES: frozenset[str] = frozenset(
    {
        "cache",
        "code cache",
        "gpucache",
        "grshadercache",
        "graphitedawncache",
        "dawngraphitecache",
        "shadercache",
        "cache2",
        "shader cache",
        "dawnwebgpucache",
        "cachestorage",
        "scriptcache",
    }
)

# Chromium browser Application Support roots whose strictly non-state leaf caches may be cleared
BROWSER_APP_SUPPORT_PROFILE_ROOTS: tuple[tuple[str, str], ...] = (
    ("Google Chrome", "Library/Application Support/Google/Chrome"),
    ("Microsoft Edge", "Library/Application Support/Microsoft Edge"),
    ("Arc", "Library/Application Support/Arc/User Data"),
    ("Brave Browser", "Library/Application Support/BraveSoftware/Brave-Browser"),
    ("Chromium", "Library/Application Support/Chromium"),
    ("Vivaldi", "Library/Application Support/Vivaldi"),
)

BROWSER_PROFILE_SAFE_LEAF_DIRS: frozenset[str] = frozenset(
    {
        "code cache",
        "gpucache",
        "grshadercache",
        "graphitedawncache",
        "dawngraphitecache",
        "dawnwebgpucache",
        "shadercache",
    }
)

BROWSER_SW_SAFE_LEAF_DIRS: frozenset[str] = frozenset(
    {
        "cachestorage",
        "scriptcache",
    }
)

# Strictly technical, rebuildable leaf caches for modern AI IDEs & creative apps
# (never touches User/, globalStorage/, workspaceStorage/, extensions, vaults, Cookies, or Login Data)
IDE_CREATIVE_APP_CACHE_ROOTS: tuple[tuple[str, str, str], ...] = (
    ("Visual Studio Code", "Library/Application Support/Code", "dev_ai_cache"),
    ("Cursor", "Library/Application Support/Cursor", "dev_ai_cache"),
    ("Windsurf", "Library/Application Support/Windsurf", "dev_ai_cache"),
    ("Figma", "Library/Application Support/Figma", "app_residuals"),
    ("Notion", "Library/Application Support/Notion", "app_residuals"),
    ("Obsidian", "Library/Application Support/obsidian", "app_residuals"),
)

IDE_CREATIVE_SAFE_LEAF_DIRS: frozenset[str] = frozenset(
    {
        "cache",
        "code cache",
        "gpucache",
        "cacheddata",
        "cachedextensionvsixs",
        "grshadercache",
        "graphitedawncache",
        "dawngraphitecache",
        "dawnwebgpucache",
        "shadercache",
    }
)

IDE_CREATIVE_PROTECTED_SEGMENTS: frozenset[str] = frozenset(
    {
        "user",
        "globalstorage",
        "workspacestorage",
        "extensions",
        "plugins",
        "cookies",
        "local storage",
        "indexeddb",
        "session storage",
        "network",
        "preferences",
        "local state",
        "databases",
        "blob_storage",
        "vault",
    }
)

IDE_CREATIVE_PROCESS_HINTS: tuple[
    tuple[tuple[str | tuple[str, str], ...], tuple[str, ...], str], ...
] = (
    ((("application support", "code"), "com.microsoft.vscode"), ("visual studio code", "code helper", "code"), "Visual Studio Code"),
    ((("application support", "cursor"), "com.todesktop.230313mzl4w4u92"), ("cursor",), "Cursor"),
    ((("application support", "windsurf"), "com.exafunction.windsurf"), ("windsurf",), "Windsurf"),
    ((("application support", "figma"), "com.figma.desktop"), ("figma",), "Figma"),
    ((("application support", "notion"), "notion.id"), ("notion",), "Notion"),
    ((("application support", "obsidian"), "md.obsidian"), ("obsidian",), "Obsidian"),
)

# Browser process hints keyed by segment-level path matchers
# Each entry: (segment_matchers, proc_hints, display_name)
# where segment_matchers is a tuple of either single exact segment strings or consecutive 2-segment tuples.
BROWSER_PROCESS_HINTS: tuple[
    tuple[tuple[str | tuple[str, str], ...], tuple[str, ...], str], ...
] = (
    ((("google", "chrome"), "com.google.chrome"), ("google chrome", "chrome"), "Google Chrome"),
    (("microsoft edge", "com.microsoft.edgemac"), ("microsoft edge", "msedge"), "Microsoft Edge"),
    (("company.thebrowser.browser", "arc"), ("arc",), "Arc"),
    (
        ("bravesoftware", "brave-browser", "com.brave.browser", "brave"),
        ("brave browser", "brave"),
        "Brave Browser",
    ),
    (("chromium", "org.chromium.chromium"), ("chromium",), "Chromium"),
    (("vivaldi", "com.vivaldi.vivaldi"), ("vivaldi",), "Vivaldi"),
    (("firefox", "org.mozilla.firefox"), ("firefox",), "Firefox"),
    (("safari", "com.apple.safari"), ("safari",), "Safari"),
)

# Common app name -> process name hints for ~/Library/Caches & ~/Library/Application Support
APP_PROCESS_HINTS: dict[str, tuple[str, ...]] = {
    "com.google.chrome": ("google chrome",),
    "com.microsoft.edgemac": ("microsoft edge",),
    "company.thebrowser.browser": ("arc",),
    "com.apple.safari": ("safari",),
    "org.mozilla.firefox": ("firefox",),
    "com.tinyspeck.slackmacgap": ("slack",),
    "com.hnc.discord": ("discord",),
    "com.tencent.xinwechat": ("wechat",),
    "com.tencent.weworkmac": ("wecom", "wxwork", "企业微信"),
    "com.alibaba.dingtalkmac": ("dingtalk", "钉钉"),
    "ru.keepcoder.telegram": ("telegram",),
    "org.telegram.desktop": ("telegram",),
    "com.tencent.qq": ("qq",),
    "com.spotify.client": ("spotify",),
    "com.microsoft.vscode": ("code", "code helper", "visual studio code"),
    "com.todesktop.230313mzl4w4u92": ("cursor",),
    "com.exafunction.windsurf": ("windsurf",),
    "com.figma.desktop": ("figma",),
    "notion.id": ("notion",),
    "md.obsidian": ("obsidian",),
    "com.docker.docker": ("docker", "com.docker"),
    "io.github.clash-verge-rev.clash-verge-rev": ("clash verge", "clash-verge", "mihomo"),
    "mihomo-party": ("mihomo party", "clash party", "mihomo"),
    "com.west2online.clashx": ("clashx",),
    "v2rayu": ("v2rayu", "v2ray"),
    "shadowsocksx-ng": ("shadowsocksx-ng", "ss-local"),
    "io.tailscale.ipn.macos": ("tailscale", "tailscaled", "ipnextension"),
    "com.cloudflare.1dot1dot1dot1.macos": ("cloudflare warp", "warp-svc"),
    "com.apple.dt.xcode": ("xcode",),
    "deriveddata": ("xcode",),
    "coresimulator": ("simulator", "xcode"),
    "jianyingpro": ("jianyingpro", "capcut"),
    "larkshell": ("lark", "feishu", "larkshell"),
    "com.kingsoft.wpsoffice.mac": ("wpsoffice", "wps"),
    "quarkclouddrive": ("quarkclouddrive",),
    "baidunetdisk": ("baidunetdisk",),
    "adobe": ("adobe premiere pro", "adobe after effects", "adobe media encoder", "adobe audition"),
}

# Generic reverse-DNS / macOS bundle / vendor tokens that must NEVER drive heuristic process matching
GENERIC_PROCESS_TOKENS: frozenset[str] = frozenset(
    {
        "com",
        "org",
        "net",
        "io",
        "cn",
        "co",
        "me",
        "dev",
        "edu",
        "gov",
        "google",
        "apple",
        "microsoft",
        "adobe",
        "openai",
        "meta",
        "tencent",
        "alibaba",
        "bytedance",
        "jetbrains",
        "github",
        "amazon",
        "anthropic",
        "huawei",
        "baidu",
        "netease",
        "mozilla",
        "oracle",
        "app",
        "apps",
        "apple",
        "mac",
        "macos",
        "osx",
        "darwin",
        "desktop",
        "mobile",
        "helper",
        "helpers",
        "extension",
        "extensions",
        "widget",
        "widgets",
        "intent",
        "intents",
        "store",
        "cache",
        "caches",
        "log",
        "logs",
        "logger",
        "service",
        "services",
        "daemon",
        "daemons",
        "agent",
        "agents",
        "client",
        "clients",
        "launcher",
        "updater",
        "update",
        "installer",
        "data",
        "core",
        "main",
        "base",
        "common",
        "shared",
        "system",
        "user",
        "local",
        "cloud",
        "sync",
        "tool",
        "tools",
        "util",
        "utils",
        "utility",
        "utilities",
        "settings",
        "preferences",
        "manager",
        "server",
        "proxy",
        "vpn",
        "browser",
        "electron",
        "runtime",
        "framework",
        "plugin",
        "plugins",
        "xpc",
        "gui",
        "cli",
        "pro",
        "lite",
        "beta",
        "canary",
        "nightly",
        "release",
        "debug",
        "test",
        "tmp",
        "temp",
        "backup",
        "default",
        "profile",
        "group",
    }
)

# Allowed dev/AI cache relative paths under HOME for auto_cleanup
DEV_AI_CACHE_REL_PATHS: tuple[str, ...] = (
    "Library/Developer/Xcode/DerivedData",
    "Library/Developer/CoreSimulator/Caches",
    "Library/Caches/com.apple.dt.Xcode",
    "Library/Caches/Homebrew",
    ".cache/uv",
    ".cache/pip",
    "Library/Caches/pip",
    ".npm/_cacache",
    "Library/Caches/Yarn",
    "Library/Caches/go-build",
    "Library/Caches/ms-playwright",
    ".gradle/caches",
    ".m2/repository",
    "Library/pnpm/store",
    ".pnpm-store",
    "Library/Caches/pnpm",
    "Library/Caches/huggingface",
    ".cache/huggingface",
    "Library/Caches/CocoaPods",
    "Library/Caches/org.swift.swiftpm",
    "Library/Caches/com.apple.dt.XCBuild",
    "Library/Caches/pypoetry",
    "Library/Caches/JetBrains",
    ".cargo/registry/cache",
    ".cargo/registry/src",
    "go/pkg/mod/cache",
    ".bun/install/cache",
    "Library/Caches/deno",
    ".cache/deno",
    "Library/Caches/mise",
    ".cache/mise",
    "Library/Caches/composer",
    ".composer/cache",
    ".nuget/packages",
    "Library/Caches/Mozilla.sccache",
)

# Explicit safe residual directories under HOME (updates / pure media caches; never drafts/models/chats)
SAFE_APP_RESIDUAL_DIR_REL_PATHS: tuple[str, ...] = (
    "Movies/JianyingPro/User Data/Cache/agencycache",
    "Movies/JianyingPro/User Data/Cache/effect",
    "Movies/JianyingPro/User Data/Cache/render_cache",
    "Movies/JianyingPro/User Data/Cache/combination",
    "Library/Containers/com.kingsoft.wpsoffice.mac/Data/Library/Caches",
    "Library/Application Support/QuarkCloudDrive/Cache",
    "Library/Application Support/QuarkCloudDrive/logs",
    "Library/Application Support/BaiduNetdisk/Cache",
    "Library/Application Support/BaiduNetdisk/logs",
    "Library/Application Support/Adobe/Common/Media Cache Files",
    "Library/Application Support/Adobe/Common/Media Cache",
    "Library/Application Support/Adobe/Common/Peak Files",
    "Library/Application Support/LarkShell/update/update_downloading",
    "Library/Application Support/Google/GoogleUpdater/crx_cache",
    "Library/Application Support/com.apple.wallpaper/aerials/videos",
    "Library/Containers/com.apple.mail/Data/Library/Mail Downloads",
)


# Safe image extensions & max size for local duplicate thumbnail preview
THUMBNAIL_ALLOWED_EXTS: frozenset[str] = frozenset(
    {
        ".webp",
        ".jpg",
        ".jpeg",
        ".png",
        ".gif",
        ".heic",
        ".heif",
    }
)
MAX_THUMBNAIL_BYTES: int = 30 * 1024 * 1024


def safe_stat_status(path: Path | str) -> str:
    """Safely classify path without raising PermissionError on macOS TCC-protected directories."""
    try:
        st = os.lstat(os.fspath(path))
    except PermissionError:
        return "permission_denied"
    except (FileNotFoundError, NotADirectoryError):
        return "missing"
    except OSError as exc:
        if exc.errno in (errno.EPERM, errno.EACCES):
            return "permission_denied"
        return "missing"
    mode = st.st_mode
    if stat.S_ISLNK(mode):
        return "symlink"
    if stat.S_ISDIR(mode):
        return "dir"
    if stat.S_ISREG(mode):
        return "file"
    return "other"
# Chat DB / credential constants are single-sourced in backend/chat_registry.py and re-exported above.


def format_bytes(num_bytes: int) -> str:
    """Return human-readable binary/decimal-friendly size string."""
    size = float(max(0, num_bytes))
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if size < 1024.0 or unit == "TB":
            if unit == "B":
                return f"{int(size)} B"
            return f"{size:.2f} {unit}"
        size /= 1024.0
    return f"{num_bytes} B"


def get_file_disk_usage(st: os.stat_result) -> tuple[int, int, bool]:
    """Return (physical_bytes, logical_bytes, is_sparse) for a regular file stat result."""
    logical_size = max(0, int(st.st_size))
    st_flags = int(getattr(st, "st_flags", 0) or 0)
    is_dataless = bool(st_flags & 0x40000000)  # SF_DATALESS (iCloud / FileProvider placeholder)
    is_compressed = bool(st_flags & 0x00000020)  # UF_COMPRESSED (APFS transparent compression)
    if is_dataless:
        physical_size = 0
    elif hasattr(st, "st_blocks"):
        allocated = max(0, int(st.st_blocks) * 512)
        physical_size = min(logical_size, allocated)
    else:
        physical_size = logical_size
    is_sparse = (
        (not is_dataless)
        and (not is_compressed)
        and logical_size >= 1024 * 1024
        and physical_size < int(logical_size * 0.9)
    )
    return physical_size, logical_size, is_sparse


def get_path_size_bytes(
    path: Path,
    cancel_event: threading.Event | None = None,
    max_entries: int | None = None,
    deadline: float | None = None,
) -> int:
    """Calculate physical disk size of file or directory without following symlinks or crossing mounts."""
    if cancel_event is not None and cancel_event.is_set():
        raise ScanCancelledError("已停止当前扫描")
    try:
        if path.is_symlink():
            return 0
        root_st = path.stat(follow_symlinks=False)
        if path.is_file():
            return get_file_disk_usage(root_st)[0]
        if not path.is_dir():
            return 0
        root_dev = int(root_st.st_dev)
    except OSError:
        return 0

    total = 0
    visited = 0
    stack: list[Path] = [path]
    while stack:
        if cancel_event is not None and cancel_event.is_set():
            raise ScanCancelledError("已停止当前扫描")
        if deadline is not None and time.monotonic() >= deadline:
            break
        current = stack.pop()
        try:
            with os.scandir(current) as it:
                for entry in it:
                    visited += 1
                    if max_entries is not None and visited >= max_entries:
                        return total
                    if visited % 200 == 0:
                        if cancel_event is not None and cancel_event.is_set():
                            raise ScanCancelledError("已停止当前扫描")
                        if deadline is not None and time.monotonic() >= deadline:
                            return total
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_file(follow_symlinks=False):
                            st = entry.stat(follow_symlinks=False)
                            if int(st.st_dev) != root_dev:
                                continue
                            total += get_file_disk_usage(st)[0]
                        elif entry.is_dir(follow_symlinks=False):
                            st = entry.stat(follow_symlinks=False)
                            if int(st.st_dev) != root_dev:
                                continue
                            stack.append(Path(entry.path))
                    except OSError:
                        continue
        except OSError:
            continue
    return total


class ScanCancelledError(Exception):
    """Raised when an active scan is cancelled by the user or window close."""


def batch_du_size_bytes(
    paths: list[Path],
    cancel_event: threading.Event | None = None,
    timeout: float = 6.0,
    max_workers: int = 6,
    chunk_size: int = 16,
) -> dict[str, int]:
    """Compute physical disk usage in parallel batched `du -sk` invocations (cancellable)."""
    results: dict[str, int] = {}
    unique_dirs: list[Path] = []
    seen_dirs: set[str] = set()

    for raw_p in paths:
        if cancel_event is not None and cancel_event.is_set():
            raise ScanCancelledError("已停止当前扫描")
        p = Path(raw_p)
        key = str(p)
        if key in results or key in seen_dirs:
            continue
        status = safe_stat_status(p)
        if status in ("symlink", "missing", "permission_denied", "other"):
            results[key] = 0
            continue
        if status == "file":
            try:
                results[key] = get_file_disk_usage(p.stat(follow_symlinks=False))[0]
            except OSError:
                results[key] = 0
            continue
        seen_dirs.add(key)
        unique_dirs.append(p)

    if not unique_dirs:
        return results

    workers = max(1, min(max_workers, len(unique_dirs)))
    eff_chunk = max(1, min(chunk_size, max(1, (len(unique_dirs) + workers - 1) // workers)))
    chunks = [unique_dirs[i : i + eff_chunk] for i in range(0, len(unique_dirs), eff_chunk)]

    def _run_chunk(chunk: list[Path]) -> dict[str, int]:
        if cancel_event is not None and cancel_event.is_set():
            raise ScanCancelledError("已停止当前扫描")
        chunk_res: dict[str, int] = {}
        try:
            proc = subprocess.Popen(
                ["du", "-skx", "--", *[str(d) for d in chunk]],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
            )
        except OSError:
            for d in chunk:
                if cancel_event is not None and cancel_event.is_set():
                    raise ScanCancelledError("已停止当前扫描")
                chunk_res[str(d)] = get_path_size_bytes(d, cancel_event=cancel_event)
            return chunk_res

        deadline = time.monotonic() + timeout
        stdout_text = ""
        timed_out = False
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
                timed_out = True
                try:
                    proc.terminate()
                    proc.wait(timeout=0.3)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass
                break
            try:
                stdout_text, _ = proc.communicate(timeout=min(0.05, rem))
                break
            except subprocess.TimeoutExpired:
                continue

        if not timed_out and stdout_text:
            for line in stdout_text.splitlines():
                if "\t" not in line:
                    continue
                kib_s, p_s = line.split("\t", 1)
                kib_s = kib_s.strip()
                if kib_s.isdigit():
                    chunk_res[p_s.rstrip("\n")] = int(kib_s) * 1024

        for d in chunk:
            d_str = str(d)
            if d_str not in chunk_res:
                if cancel_event is not None and cancel_event.is_set():
                    raise ScanCancelledError("已停止当前扫描")
                # Retry missing dir individually with a bounded du before capped scandir fallback
                single_ok = False
                try:
                    sproc = subprocess.Popen(
                        ["du", "-skx", "--", d_str],
                        stdout=subprocess.PIPE,
                        stderr=subprocess.DEVNULL,
                        text=True,
                    )
                    s_deadline = time.monotonic() + min(2.5, max(1.0, timeout * 0.45))
                    while True:
                        if cancel_event is not None and cancel_event.is_set():
                            try:
                                sproc.terminate()
                                sproc.wait(timeout=0.3)
                            except Exception:
                                try:
                                    sproc.kill()
                                except Exception:
                                    pass
                            raise ScanCancelledError("已停止当前扫描")
                        s_rem = s_deadline - time.monotonic()
                        if s_rem <= 0:
                            try:
                                sproc.terminate()
                                sproc.wait(timeout=0.3)
                            except Exception:
                                try:
                                    sproc.kill()
                                except Exception:
                                    pass
                            break
                        try:
                            s_out, _ = sproc.communicate(timeout=min(0.05, s_rem))
                            for line in (s_out or "").splitlines():
                                if "\t" in line:
                                    kib_s, _ = line.split("\t", 1)
                                    if kib_s.strip().isdigit():
                                        chunk_res[d_str] = int(kib_s.strip()) * 1024
                                        single_ok = True
                                        break
                            break
                        except subprocess.TimeoutExpired:
                            continue
                except OSError:
                    pass
                if not single_ok:
                    chunk_res[d_str] = get_path_size_bytes(
                        d,
                        cancel_event=cancel_event,
                        max_entries=8000,
                        deadline=time.monotonic() + 0.8,
                    )
        return chunk_res

    if len(chunks) == 1 or workers == 1:
        for ch in chunks:
            results.update(_run_chunk(ch))
    else:
        pool = ThreadPoolExecutor(max_workers=workers)
        futures = [pool.submit(_run_chunk, ch) for ch in chunks]
        try:
            for fut in futures:
                results.update(fut.result())
        except BaseException:
            if cancel_event is not None:
                cancel_event.set()
            for rem in futures:
                rem.cancel()
            pool.shutdown(wait=False, cancel_futures=True)
            raise
        else:
            pool.shutdown(wait=True)

    return results


def normalize_macos_path(path: str | Path) -> str:
    """Canonicalize path for case-insensitive APFS & Unicode NFD/NFC equivalence."""
    expanded = os.path.abspath(os.path.expanduser(str(path)))
    real = os.path.realpath(expanded)
    return unicodedata.normalize("NFD", real).casefold()


def _norm_str(text: str) -> str:
    return unicodedata.normalize("NFD", str(text)).casefold()


@dataclass
class ValidationResult:
    allowed: bool
    raw_path: str
    real_path: str
    reason: str | None = None
    running_app: str | None = None


class SafetyGuard:
    """Centralized safety guard enforcing all Klear red lines."""

    _TERMINAL_OR_IDE_APP_STEMS: frozenset[str] = frozenset(
        {
            "terminal",
            "iterm",
            "iterm2",
            "warp",
            "alacritty",
            "kitty",
            "wezterm",
            "hyper",
            "tabby",
            "rio",
            "ghostty",
            "visual studio code",
            "code",
            "cursor",
            "zed",
            "windsurf",
            "pycharm",
            "intellij idea",
            "webstorm",
            "goland",
            "clion",
            "antigravity",
        }
    )
    _TERMINAL_OR_IDE_BID_PREFIXES: tuple[str, ...] = (
        "com.apple.terminal",
        "com.googlecode.iterm2",
        "dev.warp.",
        "org.alacritty",
        "net.kovidgoyal.kitty",
        "com.github.wez.wezterm",
        "com.microsoft.vscode",
        "com.todesktop.230313mzl4w4u92",
        "dev.zed.",
        "com.exafunction.windsurf",
        "com.jetbrains.",
    )
    _SHELL_NAMES: frozenset[str] = frozenset(
        {
            "launchd",
            "zsh",
            "bash",
            "sh",
            "fish",
            "nu",
            "tcsh",
            "csh",
            "dash",
            "tmux",
            "screen",
            "login",
        }
    )

    @staticmethod
    def _is_klear_self_id(value: str | None) -> bool:
        v = (value or "").strip().lower()
        if not v:
            return False
        base = os.path.basename(v)
        exact = {"klear", "klear.app", "com.klear.app", "com.klear.app.plist", "com.klear.app.savedstate"}
        if v in exact or base in exact:
            return True
        if v.startswith("com.klear.app.") or base.startswith("com.klear.app."):
            return True
        if "/klear.app/" in v:
            return True
        return False

    def __init__(
        self,
        home_dir: Path | str | None = None,
        storage: StorageManager | None = None,
        trash_fn: Callable[[str], None] | None = None,
        running_processes_fn: Callable[[], list[tuple[int, str, str]]] | None = None,
        open_files_fn: Callable[[str], list[tuple[int, str]]] | None = None,
        app_dirs: list[Path] | None = None,
        bootout_fn: Callable[[str], None] | None = None,
        running_apps_fn: Callable[[], list[Any]] | None = None,
        launchctl_fn: Callable[[list[str]], tuple[int, str, str]] | None = None,
        volumes_root: Path | str | None = None,
    ) -> None:
        raw_home = Path(home_dir).expanduser() if home_dir is not None else Path.home()
        self.home_dir = Path(os.path.realpath(raw_home))
        raw_volumes = Path(volumes_root).expanduser() if volumes_root is not None else Path("/Volumes")
        self._raw_volumes_root = str(raw_volumes)
        try:
            self.volumes_root = Path(os.path.realpath(raw_volumes))
        except OSError:
            self.volumes_root = raw_volumes
        self._enforce_diff_volume_dev = (
            os.path.realpath(self._raw_volumes_root) == os.path.realpath("/Volumes")
        )
        self.storage = storage if storage is not None else StorageManager(home_dir=self.home_dir)
        if getattr(self.storage, "_home_dir", None) is None:
            self.storage._home_dir = self.home_dir
        self._trash_fn = trash_fn if trash_fn is not None else send2trash
        self._running_processes_fn = running_processes_fn
        self._open_files_fn = open_files_fn
        self._bootout_fn = bootout_fn
        self._running_apps_fn = running_apps_fn
        self._launchctl_fn = launchctl_fn
        self._trash_lock = threading.Lock()
        self._dup_lock = threading.Lock()
        self._duplicate_groups_by_mode: dict[str, dict[str, list[set[str]]]] = {}
        self._duplicate_norm_to_real_by_mode: dict[str, dict[str, str]] = {}
        self._proc_cache_lock = threading.Lock()
        self._proc_cache: list[tuple[int, str, str]] = []
        self._proc_tokens_cache: list[tuple[int, str, str, str, frozenset[str], frozenset[str]]] = []
        self._proc_cache_ts: float = 0.0
        self._dynamic_proxy_lock = threading.Lock()
        self._dynamic_proxy_refresh_lock = threading.Lock()
        self._dynamic_proxy_lock_cache: dict[str, frozenset[str]] = {
            "process_names": frozenset(),
            "bundle_ids": frozenset(),
            "config_dirs": frozenset(),
        }
        self._dynamic_proxy_lock_ts: float = -1e9
        self._ql_lock = threading.Lock()
        self._ql_proc: subprocess.Popen[Any] | None = None
        guard_ref = weakref.ref(self)

        def _cleanup_ql() -> None:
            g = guard_ref()
            if g is not None:
                g.close_quicklook()

        atexit.register(_cleanup_ql)

        raw_app_dirs = app_dirs if app_dirs is not None else [Path("/Applications"), self.home_dir / "Applications"]
        self.allowed_app_roots: list[str] = []
        for ad in raw_app_dirs:
            try:
                rp = os.path.realpath(os.path.expanduser(str(ad)))
                if _norm_str(rp) != "/system" and not _norm_str(rp).startswith("/system/"):
                    if rp not in self.allowed_app_roots:
                        self.allowed_app_roots.append(rp)
            except OSError:
                continue
        self.allowed_app_roots_norms: set[str] = {_norm_str(p) for p in self.allowed_app_roots}

        self.system_forbidden_reals: set[str] = {
            os.path.realpath(p) for p in SYSTEM_FORBIDDEN_ROOTS
        }
        # On macOS /etc -> /private/etc, /var -> /private/var; keep literal roots too
        self.system_forbidden_literals: set[str] = set(SYSTEM_FORBIDDEN_ROOTS)
        self.system_forbidden_norms: set[str] = {
            _norm_str(p) for p in (self.system_forbidden_reals | self.system_forbidden_literals)
        }

        self.sensitive_user_reals: set[str] = {
            os.path.realpath(self.home_dir / rel) for rel in USER_SENSITIVE_REL_PATHS
        }
        self.sensitive_user_norms: set[str] = {_norm_str(p) for p in self.sensitive_user_reals}
        self.restore_forbidden_norms: set[str] = {
            _norm_str(os.path.realpath(self.home_dir / rel)) for rel in RESTORE_FORBIDDEN_REL_ROOTS
        }
        self.core_root_reals: set[str] = {
            os.path.realpath(self.home_dir / rel) if rel else str(self.home_dir)
            for rel in USER_CORE_ROOT_REL_PATHS
        }
        self.core_root_norms: set[str] = {_norm_str(p) for p in self.core_root_reals}
        self._safe_residual_roots: tuple[str, ...] = tuple(
            os.path.realpath(self.home_dir / r) for r in SAFE_APP_RESIDUAL_DIR_REL_PATHS
        )
        self._jy_download_dir: str = os.path.realpath(
            self.home_dir / "Movies" / "JianyingPro" / "User Data" / "Download"
        )
        self._caches_root: str = os.path.realpath(self.home_dir / "Library" / "Caches")
        self._logs_root: str = os.path.realpath(self.home_dir / "Library" / "Logs")
        self._downloads_root: str = os.path.realpath(self.home_dir / "Downloads")
        self._dot_cache_root: str = os.path.realpath(self.home_dir / ".cache")
        self._dev_roots: tuple[str, ...] = tuple(
            os.path.realpath(self.home_dir / d) for d in DEV_AI_CACHE_REL_PATHS
        )

    @staticmethod
    def _is_under(candidate: str, root: str) -> bool:
        c_norm = _norm_str(candidate)
        r_norm = _norm_str(root)
        if c_norm == r_norm:
            return True
        prefix = r_norm.rstrip("/") + "/"
        return c_norm.startswith(prefix)

    @staticmethod
    def _is_strictly_under(candidate: str, root: str) -> bool:
        c_norm = _norm_str(candidate)
        r_norm = _norm_str(root)
        prefix = r_norm.rstrip("/") + "/"
        return c_norm.startswith(prefix)

    @staticmethod
    def _rel_under_root(real_path: str, root_real: str) -> str | None:
        """Case-insensitive & NFD-normalized relative path under root_real (safe against APFS case drift)."""
        real_nfd = unicodedata.normalize("NFD", str(real_path))
        root_nfd = unicodedata.normalize("NFD", str(root_real))
        real_norm = real_nfd.casefold()
        root_norm = root_nfd.casefold()
        if real_norm == root_norm:
            return ""
        prefix = root_norm.rstrip("/") + "/"
        if real_norm.startswith(prefix):
            root_parts = Path(root_nfd).parts
            real_parts = Path(real_nfd).parts
            rel_parts = real_parts[len(root_parts) :]
            return os.path.join(*rel_parts) if rel_parts else ""
        return None

    def _rel_to_home(self, real_path: str) -> str | None:
        return self._rel_under_root(real_path, str(self.home_dir))

    def _is_system_or_tm_volume(self, vol_dir: Path) -> bool:
        """Return True if vol_dir is a macOS boot/system volume, Time Machine backup, symlink, or unmounted stub."""
        name_low = vol_dir.name.lower()
        if name_low in EXTERNAL_VOLUME_SKIP_MOUNTS or name_low.endswith(".timemachine"):
            return True
        if vol_dir.is_symlink():
            return True
        try:
            if (vol_dir / "System" / "Library" / "CoreServices").exists():
                return True
            if (vol_dir / "Backups.backupdb").exists() or (vol_dir / ".timemachine").exists():
                return True
            if (vol_dir / "tmbootpicker.efi").exists():
                return True
        except OSError:
            return True
        if self._enforce_diff_volume_dev:
            try:
                root_dev = os.lstat("/").st_dev
                vol_dev = os.lstat(vol_dir).st_dev
                if vol_dev == root_dev:
                    return True
            except OSError:
                return True
        return False

    def list_external_volumes(self) -> list[dict[str, Any]]:
        """Enumerate safe, mounted external/removable volumes under volumes_root (excluding OS & Time Machine)."""
        out: list[dict[str, Any]] = []
        if not os.path.isdir(self.volumes_root):
            return out
        try:
            with os.scandir(self.volumes_root) as it:
                entries = list(it)
        except OSError:
            return out
        for entry in entries:
            if entry.name.startswith(".") or entry.is_symlink():
                continue
            try:
                if not entry.is_dir(follow_symlinks=False):
                    continue
            except OSError:
                continue
            vol_path = Path(entry.path)
            if self._is_system_or_tm_volume(vol_path):
                continue
            try:
                real_vol = os.path.realpath(entry.path)
            except OSError:
                continue
            if not self._is_strictly_under(real_vol, str(self.volumes_root)):
                continue
            if self._is_system_or_tm_volume(Path(real_vol)):
                continue
            try:
                du = shutil.disk_usage(real_vol)
                total_bytes = int(du.total)
                free_bytes = int(du.free)
                used_bytes = max(0, total_bytes - free_bytes)
            except OSError:
                continue
            writable = os.access(real_vol, os.W_OK)
            out.append({
                "name": entry.name,
                "path": real_vol,
                "total_bytes": total_bytes,
                "total_human": format_bytes(total_bytes),
                "free_bytes": free_bytes,
                "free_human": format_bytes(free_bytes),
                "used_bytes": used_bytes,
                "used_human": format_bytes(used_bytes),
                "writable": writable,
            })
        out.sort(key=lambda item: str(item.get("name", "")).lower())
        return out

    def resolve_external_volume_root(self, real_path: str) -> str | None:
        """Return safe external volume mount root if real_path sits at or inside an external drive."""
        rel = self._rel_under_root(real_path, str(self.volumes_root))
        if not rel or rel == "." or rel.startswith(".."):
            return None
        vol_name = rel.split(os.sep)[0]
        if not vol_name or vol_name.startswith("."):
            return None
        raw_vol = Path(self._raw_volumes_root) / vol_name
        real_vol = Path(self.volumes_root) / vol_name
        if raw_vol.is_symlink() or real_vol.is_symlink():
            return None
        if not os.path.isdir(real_vol):
            return None
        if self._is_system_or_tm_volume(raw_vol) or self._is_system_or_tm_volume(real_vol):
            return None
        return str(real_vol)

    def is_external_volume_metadata_path(self, real_path: str, ext_root: str) -> str | None:
        """Protect volume metadata, Spotlight/FSEvents indexes, and external .Trashes from access or trash."""
        try:
            rel = os.path.relpath(real_path, ext_root)
        except ValueError:
            return "外接磁盘路径越界"
        if rel == ".":
            return None
        parts = Path(rel).parts
        for part in parts:
            low = part.lower()
            if low in EXTERNAL_VOLUME_FORBIDDEN_NAMES or low.endswith(".timemachine"):
                return "外接磁盘系统与索引元数据受保护，禁止操作"
        if parts and parts[0].lower() == "system":
            if (Path(ext_root) / "System" / "Library" / "CoreServices").exists():
                return "疑似系统卷目录，受保护禁止操作"
        return None

    def is_allowed_space_path(self, real_path: str) -> bool:
        """Return True when real_path is under HOME or inside a safe non-metadata external volume."""
        if self._is_under(real_path, str(self.home_dir)):
            return True
        ext_root = self.resolve_external_volume_root(real_path)
        if ext_root is None:
            return False
        return self.is_external_volume_metadata_path(real_path, ext_root) is None

    def _check_symlink_escape(self, raw_path: str, real_path: str) -> str | None:
        """Detect direct or ancestor symlinks escaping out of home_dir/external volume or into forbidden areas."""
        expanded = os.path.abspath(os.path.expanduser(raw_path))
        try:
            if os.path.islink(expanded):
                return f"拒绝符号链接对象（防逃逸保护）：{raw_path} -> {real_path}"
        except OSError:
            pass

        # Walk path components from root/home to check ancestor symlinks
        parts = Path(expanded).parts
        cur = Path(parts[0])
        home_norm = _norm_str(str(self.home_dir)).rstrip("/") + "/"
        vol_norm = _norm_str(str(self.volumes_root)).rstrip("/") + "/"
        raw_vol_norm = _norm_str(self._raw_volumes_root).rstrip("/") + "/"
        for part in parts[1:]:
            cur = cur / part
            try:
                is_lnk = cur.is_symlink()
            except OSError:
                is_lnk = False
            if is_lnk:
                # Allow OS-level /var -> /private/var only if outside home; inside home never allow symlink traversal
                cur_str = str(cur)
                if self._is_under(cur_str, str(self.home_dir)) or home_norm.startswith(
                    _norm_str(cur_str).rstrip("/") + "/"
                ):
                    target_real = os.path.realpath(cur)
                    # On macOS temp dirs like /var/folders -> /private/var/folders may sit above sandbox home_dir
                    if not home_norm.startswith(_norm_str(target_real).rstrip("/") + "/"):
                        return f"路径包含符号链接逃逸风险（{cur} -> {target_real}）"
                elif (
                    self._is_under(cur_str, str(self.volumes_root))
                    or self._is_under(cur_str, self._raw_volumes_root)
                ):
                    target_real = os.path.realpath(cur)
                    return f"外接磁盘路径包含符号链接逃逸风险（{cur} -> {target_real}）"
                elif (
                    vol_norm.startswith(_norm_str(cur_str).rstrip("/") + "/")
                    or raw_vol_norm.startswith(_norm_str(cur_str).rstrip("/") + "/")
                ):
                    target_real = os.path.realpath(cur)
                    target_norm = _norm_str(target_real).rstrip("/") + "/"
                    if target_norm == "/" or not (
                        vol_norm.startswith(target_norm) or raw_vol_norm.startswith(target_norm)
                    ):
                        return f"外接磁盘路径包含符号链接逃逸风险（{cur} -> {target_real}）"
        return None

    def _is_absolute_forbidden(self, real_path: str, allow_external_volume: bool = False) -> str | None:
        rp_norm = _norm_str(real_path)
        if rp_norm in self.system_forbidden_norms:
            return "系统核心目录受绝对保护，禁止任何操作"

        # Any path inside system roots outside home_dir (and outside /tmp /var/folders sandbox only if home_dir is there)
        if self._is_under(real_path, str(self.home_dir)):
            if rp_norm in self.core_root_norms:
                return "个人核心目录根路径受保护，禁止直接删除整个目录"

            for sens in self.sensitive_user_reals:
                if self._is_under(real_path, sens):
                    return f"用户敏感隐私目录受绝对保护（{sens}）"

            return None

        if allow_external_volume:
            ext_root = self.resolve_external_volume_root(real_path)
            if ext_root is not None:
                meta_err = self.is_external_volume_metadata_path(real_path, ext_root)
                if meta_err:
                    return meta_err
                return None

        return f"路径位于用户主目录之外（{real_path}），受显式允许根目录限制拦截"

    @staticmethod
    def _matches_proxy_field(field: str, *, allow_slash: bool = False) -> bool:
        """Match static proxy/VPN keywords and ambiguity-safe exact tokens."""
        fld = (field or "").strip().lower()
        if not fld:
            return False
        for kw in PROXY_CONFIG_KEYWORDS:
            if len(kw) >= 5:
                if kw in fld:
                    return True
            else:
                sep = r"[.\-_\s/]" if allow_slash else r"[.\-_\s]"
                if fld == kw or re.search(rf"(?:^|{sep}){re.escape(kw)}(?:$|{sep})", fld):
                    return True
        clean = fld
        for sfx in (".savedstate", ".plist", ".app"):
            if clean.endswith(sfx):
                clean = clean[: -len(sfx)]
                break
        if clean in PROXY_EXACT_TOKENS:
            return True
        return False

    def _extract_safe_proxy_config_dir(self, path_str: str | None) -> str | None:
        """Accept only safe leaf config/data directories under HOME for dynamic locking (never broad roots)."""
        if not path_str:
            return None
        try:
            real_p = os.path.realpath(os.path.abspath(os.path.expanduser(path_str)))
        except OSError:
            return None
        p_obj = Path(real_p)
        if not p_obj.is_dir():
            p_obj = p_obj.parent
            real_p = str(p_obj)
        rel = self._rel_to_home(real_p)
        if not rel:
            return None
        parts = Path(rel).parts
        parts_low = [p.lower() for p in parts]
        if len(parts_low) < 2:
            return None
        if parts_low[0] == ".config" and len(parts_low) >= 2:
            return os.path.realpath(str(self.home_dir / ".config" / parts[1]))
        if parts_low[0] == "library" and parts_low[1] in (
            "application support",
            "containers",
            "group containers",
            "caches",
        ):
            if len(parts_low) >= 3 and parts_low[2] not in SHARED_VENDOR_ROOT_DIRS:
                return os.path.realpath(str(self.home_dir / parts[0] / parts[1] / parts[2]))
            if len(parts_low) >= 4:
                return os.path.realpath(str(self.home_dir / parts[0] / parts[1] / parts[2] / parts[3]))
        return None

    @staticmethod
    def _parse_proxy_cmdline_args(argv: list[str] | None, exe_path: str = "") -> tuple[list[str], list[str]]:
        """Extract .app bundles and config directory args directly from argv tokens without space splitting."""
        app_bundles: list[str] = []
        config_candidates: list[str] = []
        seen_apps: set[str] = set()
        seen_cfgs: set[str] = set()

        def _maybe_add_app(raw_str: str) -> None:
            s = (raw_str or "").strip()
            if ".app/" in s:
                cand = s.split(".app/", 1)[0] + ".app"
            elif s.lower().endswith(".app"):
                cand = s
            else:
                return
            if cand.startswith("/") and cand not in seen_apps:
                seen_apps.add(cand)
                app_bundles.append(cand)

        def _add_cfg(raw_val: str) -> None:
            val = (raw_val or "").strip()
            if val and not val.startswith("-") and val not in seen_cfgs:
                seen_cfgs.add(val)
                config_candidates.append(val)

        if exe_path:
            _maybe_add_app(exe_path)

        tokens = [str(t) for t in (argv or []) if t is not None]
        flag_exact = ("--config", "-d", "-f", "-c", "--home")
        flag_eq = ("--config=", "--home=", "-d=", "-f=", "-c=")
        idx = 0
        while idx < len(tokens):
            tok = tokens[idx]
            _maybe_add_app(tok)
            if tok in flag_exact and idx + 1 < len(tokens):
                _add_cfg(tokens[idx + 1])
                idx += 2
                continue
            matched_eq = False
            for pfx in flag_eq:
                if tok.startswith(pfx):
                    _add_cfg(tok[len(pfx) :])
                    matched_eq = True
                    break
            if not matched_eq and tok.startswith("-d") and len(tok) > 2 and "/" in tok:
                _add_cfg(tok[2:])
            idx += 1

        return app_bundles, config_candidates

    def _collect_dynamic_proxy_lock(self) -> dict[str, frozenset[str]]:
        """Zero-sudo live proxy/VPN discovery via scutil --proxy, listening lsof, and active .appex helpers."""
        empty = {
            "process_names": frozenset(),
            "bundle_ids": frozenset(),
            "config_dirs": frozenset(),
        }
        # Keep sandboxed tests fast and hermetic unless explicitly mocked
        if os.path.realpath(self.home_dir) != os.path.realpath(Path.home()):
            return empty

        proc_names: set[str] = set()
        bundle_ids: set[str] = set()
        config_dirs: set[str] = set()

        def _is_terminal_or_ide_bundle(app_path: str, bid_low: str = "", stem_low: str = "") -> bool:
            st = stem_low or Path(app_path).stem.strip().lower()
            if st in self._TERMINAL_OR_IDE_APP_STEMS:
                return True
            if bid_low and any(bid_low == pfx or bid_low.startswith(pfx) for pfx in self._TERMINAL_OR_IDE_BID_PREFIXES):
                return True
            return False

        def _record_app_bundle(app_path: str) -> None:
            meta = self._read_app_plist_meta(app_path)
            bid_raw = meta["bundle_id"].strip()
            bid = bid_raw.lower()
            stem_raw = Path(app_path).stem.strip()
            stem = stem_raw.lower()
            if _is_terminal_or_ide_bundle(app_path, bid_low=bid, stem_low=stem):
                return
            if bid and not bid.startswith("com.apple."):
                bundle_ids.add(bid)
                for parent_rel in ("Library/Application Support", "Library/Containers"):
                    cand = os.path.realpath(str(self.home_dir / parent_rel / bid_raw))
                    if os.path.isdir(cand):
                        safe_dir = self._extract_safe_proxy_config_dir(cand)
                        if safe_dir:
                            config_dirs.add(safe_dir)
            for raw_name in (stem_raw, meta["name"].strip(), meta["executable"].strip()):
                cand_low = raw_name.lower()
                if cand_low and len(cand_low) >= 2 and cand_low not in self._TERMINAL_OR_IDE_APP_STEMS:
                    proc_names.add(cand_low)
                    for probe_name in (raw_name, cand_low):
                        safe_sup = self._extract_safe_proxy_config_dir(
                            str(self.home_dir / "Library" / "Application Support" / probe_name)
                        )
                        if safe_sup and os.path.isdir(safe_sup):
                            config_dirs.add(safe_sup)

        def _inspect_pid_tree(pid: int) -> None:
            try:
                p = psutil.Process(int(pid))
                pname = (p.name() or "").strip().lower()
                if (
                    pname
                    and not pname.startswith("com.apple.")
                    and pname not in self._SHELL_NAMES
                    and pname not in self._TERMINAL_OR_IDE_APP_STEMS
                ):
                    proc_names.add(pname)
                try:
                    p_exe_self = (p.exe() or "").strip()
                except Exception:
                    p_exe_self = ""
                try:
                    argv_self = p.cmdline() or []
                except Exception:
                    argv_self = []
                app_bundles, cfg_cands = self._parse_proxy_cmdline_args(argv_self, p_exe_self)
                for app_b in app_bundles:
                    _record_app_bundle(app_b)
                for tok in cfg_cands:
                    safe_dir = self._extract_safe_proxy_config_dir(tok)
                    if safe_dir:
                        config_dirs.add(safe_dir)

                parent = p.parent()
                depth = 0
                while parent is not None and depth < 4:
                    depth += 1
                    try:
                        p_exe = (parent.exe() or "").strip()
                    except Exception:
                        p_exe = ""
                    p_name = (parent.name() or "").strip().lower()
                    if p_name in self._SHELL_NAMES or p_name in self._TERMINAL_OR_IDE_APP_STEMS:
                        break
                    if ".app/" in p_exe:
                        app_bundle = p_exe.split(".app/", 1)[0] + ".app"
                        if _is_terminal_or_ide_bundle(app_bundle):
                            break
                        _record_app_bundle(app_bundle)
                    elif p_name and not p_name.startswith("com.apple."):
                        proc_names.add(p_name)
                    parent = parent.parent()
            except Exception:
                pass

        # 1. Inspect active macOS system proxy ports (`scutil --proxy`)
        active_ports: set[int] = set()
        try:
            sc_out = subprocess.run(
                ["scutil", "--proxy"],
                capture_output=True,
                text=True,
                errors="replace",
                timeout=2.0,
                check=False,
            )
            if sc_out.returncode == 0 and sc_out.stdout:
                txt = sc_out.stdout
                for en_key, port_key in (
                    ("HTTPEnable", "HTTPPort"),
                    ("HTTPSEnable", "HTTPSPort"),
                    ("SOCKSEnable", "SOCKSPort"),
                ):
                    if re.search(rf"{en_key}\s*:\s*1\b", txt):
                        m_port = re.search(rf"{port_key}\s*:\s*(\d+)", txt)
                        if m_port:
                            pnum = int(m_port.group(1))
                            if 1 <= pnum <= 65535:
                                active_ports.add(pnum)
        except Exception:
            pass

        if active_ports:
            ports_arg = ",".join(str(p) for p in sorted(active_ports))
            try:
                lsof_out = subprocess.run(
                    ["lsof", "-nP", "-t", f"-iTCP:{ports_arg}", "-sTCP:LISTEN"],
                    capture_output=True,
                    text=True,
                    errors="replace",
                    timeout=2.0,
                    check=False,
                )
                for line in (lsof_out.stdout or "").splitlines():
                    line = line.strip()
                    if line.isdigit():
                        _inspect_pid_tree(int(line))
            except Exception:
                pass

        # 2. Scan running processes for third-party PacketTunnel / .appex VPN helpers
        net_helper_hints = (
            "packettunnel",
            "networkextension",
            "ipnextension",
            "tunnel",
            "wireguard",
            "tailscale",
            "mihomo",
            "sing-box",
            "clash",
            "v2ray",
            "xray",
            "shadowrocket",
            "surge",
            "hiddify",
            "flclash",
            "nekoray",
            "karing",
            "mullvad",
            "protonvpn",
            "openvpn",
            "warp",
            "zerotier",
            "anyconnect",
        )
        for pid, pname, pcmd in self._get_running_processes():
            pcmd_low = (pcmd or "").lower()
            pname_low = (pname or "").lower()
            if (".appex/" in pcmd_low and not pcmd_low.startswith("/system/")) and any(
                h in pcmd_low or h in pname_low for h in net_helper_hints
            ):
                _inspect_pid_tree(pid)

        return {
            "process_names": frozenset(proc_names),
            "bundle_ids": frozenset(bundle_ids),
            "config_dirs": frozenset(config_dirs),
        }

    def _get_dynamic_proxy_lock(self, refresh: bool = False) -> dict[str, frozenset[str]]:
        """Return cached live proxy/VPN locks (20s monotonic TTL with single-flight refresh)."""
        now = time.monotonic()
        with self._dynamic_proxy_lock:
            if not refresh and (now - self._dynamic_proxy_lock_ts) < 20.0:
                return self._dynamic_proxy_lock_cache
        with self._dynamic_proxy_refresh_lock:
            now2 = time.monotonic()
            with self._dynamic_proxy_lock:
                if not refresh and (now2 - self._dynamic_proxy_lock_ts) < 20.0:
                    return self._dynamic_proxy_lock_cache
            snapshot = self._collect_dynamic_proxy_lock()
            with self._dynamic_proxy_lock:
                self._dynamic_proxy_lock_cache = snapshot
                self._dynamic_proxy_lock_ts = time.monotonic()
                return self._dynamic_proxy_lock_cache

    def is_proxy_protected(self, real_path: str, scope: ScanScope | str = "auto_cleanup") -> str | None:
        """Enforce absolute proxy & VPN client configuration protection rules (static + dynamic)."""
        rel = self._rel_to_home(real_path)
        if rel is None:
            return None

        rel_lower = rel.lower()
        parts_lower = [p.lower() for p in Path(rel).parts]
        ext = Path(real_path).suffix.lower()

        is_proxy_path = False

        # 1. Explicit mainstream proxy/VPN client prefixes (segment-boundary safe)
        for prefix in PROXY_PROTECTED_REL_PREFIXES:
            p_low = prefix.lower()
            if rel_lower == p_low or rel_lower.startswith(p_low + "/"):
                is_proxy_path = True
                break

        # 1b. ~/.config/<proxy-prefix>* (supports clash-verge-rev, sing-box, etc.)
        if not is_proxy_path and len(parts_lower) >= 2 and parts_lower[0] == ".config":
            cfg_entry = parts_lower[1]
            if any(cfg_entry.startswith(pfx) for pfx in PROXY_DOT_CONFIG_PREFIXES):
                is_proxy_path = True

        # 2. Containers / Group Containers containing mainstream proxy/VPN clients
        if not is_proxy_path and len(parts_lower) >= 3 and parts_lower[0] == "library":
            if parts_lower[1] in ("containers", "group containers"):
                container_name = parts_lower[2]
                if self._matches_proxy_field(container_name):
                    is_proxy_path = True

        # 3. Any config/support/preferences/caches/logs path matching proxy/VPN keywords or exact tokens
        if not is_proxy_path:
            watched_roots = (
                ".config/",
                "library/application support/",
                "library/preferences/",
                "library/caches/",
                "library/logs/",
                "library/saved application state/",
            )
            if any(rel_lower.startswith(w) for w in watched_roots):
                for seg in parts_lower:
                    if self._matches_proxy_field(seg):
                        is_proxy_path = True
                        break

        # 4. Dynamic live proxy/VPN discovery (active scutil/lsof port owners & .appex VPN helpers)
        if not is_proxy_path:
            dyn = self._get_dynamic_proxy_lock()
            for dyn_dir in dyn.get("config_dirs", ()):
                if self._is_under(real_path, dyn_dir):
                    is_proxy_path = True
                    break
            if not is_proxy_path and dyn.get("bundle_ids"):
                watched_bid_parents = (
                    "application support",
                    "preferences",
                    "caches",
                    "containers",
                    "group containers",
                    "logs",
                    "saved application state",
                )
                if len(parts_lower) >= 3 and parts_lower[0] == "library" and parts_lower[1] in watched_bid_parents:
                    entry_low = parts_lower[2]
                    for bid in dyn["bundle_ids"]:
                        if (
                            entry_low == bid
                            or entry_low.startswith(bid + ".")
                            or entry_low == f"{bid}.plist"
                            or entry_low == f"{bid}.savedstate"
                        ):
                            is_proxy_path = True
                            break

        if not is_proxy_path:
            return None

        # File-level hard block for all proxy config/subscription/geo files in EVERY scope
        if ext in PROXY_PROTECTED_CONFIG_EXTS:
            return f"代理/VPN 客户端配置、规则、订阅或 Geo 数据库文件受铁律保护（{ext}），严禁移入废纸篓"

        # Only proxy_log_cleanup may touch qualifying .log files inside a logs directory
        if scope == "proxy_log_cleanup":
            p_obj = Path(real_path)
            in_logs_dir = any(seg in ("logs", "log") for seg in parts_lower[:-1]) or rel_lower.startswith(
                "library/logs/"
            )
            if not in_logs_dir:
                return "代理/VPN 客户端非日志目录受铁律保护"
            if p_obj.is_dir() or ext != ".log":
                return "代理日志专清仅允许清理纯 .log 日志文件，禁止目录或其他文件"
            try:
                st = p_obj.stat(follow_symlinks=False)
                age_days = (time.time() - st.st_mtime) / 86400.0
                if st.st_size <= 10 * 1024 * 1024 and age_days <= 7.0:
                    return "代理日志文件未超过 10MB 且未超过 7 天，暂不清理"
            except OSError as exc:
                return f"无法读取代理日志文件状态：{exc}"
            return None

        return "代理/VPN 客户端目录及配置受铁律保护，禁止纳入自动清理、专清或残留删除"

    def is_browser_state_protected(self, real_path: str) -> str | None:
        """Protect browser Cookies, LocalStorage, IndexedDB, Extensions, Bookmarks, History."""
        rel = self._rel_to_home(real_path)
        if rel is None:
            return None

        parts_lower = [p.lower() for p in Path(rel).parts]
        exact_browser_segments = {
            "chrome",
            "microsoft edge",
            "edge",
            "arc",
            "safari",
            "firefox",
            "brave",
            "bravesoftware",
            "brave-browser",
            "mozilla",
            "chromium",
            "company.thebrowser.browser",
            "com.google.chrome",
            "com.microsoft.edgemac",
            "com.brave.browser",
            "org.mozilla.firefox",
            "com.apple.safari",
            "vivaldi",
            "com.vivaldi.vivaldi",
        }
        in_browser_tree = any(seg in exact_browser_segments for seg in parts_lower)
        if not in_browser_tree:
            return None

        if any(seg == "safari" for seg in parts_lower) and "library/safari" in rel.lower():
            return "Safari 浏览器登录态、历史记录与扩展数据受绝对保护"

        for seg in parts_lower:
            if seg in BROWSER_PROTECTED_PATH_PARTS or seg.endswith(".sqlite") or seg.endswith(".db"):
                return f"浏览器登录态/扩展/书签数据（{seg}）受保护，严禁清理"

        return None

    def is_allowed_browser_profile_cache_path(self, real_path: str | Path) -> bool:
        """Allow ONLY strictly non-state Chromium GPU/Code/ServiceWorker CacheStorage leaf directories."""
        real_path_str = os.path.realpath(str(real_path))
        rel = self._rel_to_home(real_path_str)
        if not rel:
            return False
        parts_low = [p.lower() for p in Path(rel).parts]
        for seg in parts_low:
            if seg in BROWSER_PROTECTED_PATH_PARTS or seg.endswith(".sqlite") or seg.endswith(".db"):
                return False

        for _, root_rel in BROWSER_APP_SUPPORT_PROFILE_ROOTS:
            root_real = os.path.realpath(self.home_dir / root_rel)
            sub_rel = self._rel_under_root(real_path_str, root_real)
            if not sub_rel:
                continue
            sub_parts = [p.lower() for p in Path(sub_rel).parts]
            if len(sub_parts) == 1 and sub_parts[0] in BROWSER_PROFILE_SAFE_LEAF_DIRS:
                return True
            if len(sub_parts) == 2 and sub_parts[1] in BROWSER_PROFILE_SAFE_LEAF_DIRS:
                return True
            if (
                len(sub_parts) == 3
                and sub_parts[1] == "service worker"
                and sub_parts[2] in BROWSER_SW_SAFE_LEAF_DIRS
            ):
                return True
        return False

    def is_allowed_ide_creative_cache_path(self, real_path: str | Path) -> bool:
        """Allow ONLY strictly technical, rebuildable leaf cache dirs for AI IDEs & creative apps."""
        real_path_str = os.path.realpath(str(real_path))
        rel = self._rel_to_home(real_path_str)
        if not rel:
            return False
        parts_low = [p.lower() for p in Path(rel).parts]
        for seg in parts_low:
            if (
                seg in IDE_CREATIVE_PROTECTED_SEGMENTS
                or seg.endswith((".sqlite", ".sqlite3", ".db", ".vscdb", ".json"))
            ):
                return False

        for _, root_rel, _ in IDE_CREATIVE_APP_CACHE_ROOTS:
            root_real = os.path.realpath(self.home_dir / root_rel)
            sub_rel = self._rel_under_root(real_path_str, root_real)
            if not sub_rel:
                continue
            sub_parts = [p.lower() for p in Path(sub_rel).parts]
            if len(sub_parts) == 1 and sub_parts[0] in IDE_CREATIVE_SAFE_LEAF_DIRS:
                return True
        return False

    @staticmethod
    def _extract_app_bundle_stems(pcmd: str) -> set[str]:
        if not pcmd:
            return set()
        matches = re.findall(r"(?:^|/|\s)([^/\s][^/]*?)\.app(?:/|$|\s)", pcmd, flags=re.IGNORECASE)
        return {m.strip().lower() for m in matches if m.strip()}

    @staticmethod
    def _split_identifier_tokens(text: str) -> set[str]:
        if not text:
            return set()
        tokens: set[str] = set()
        for raw_part in re.split(r"[^a-zA-Z0-9]+", text):
            if not raw_part:
                continue
            tokens.add(raw_part.lower())
            camel_split = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", raw_part)
            camel_split = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", camel_split)
            for sub in camel_split.split():
                if sub:
                    tokens.add(sub.lower())
        return tokens

    @classmethod
    def _matches_process_hint(cls, hint: str, pname: str, pcmd: str) -> bool:
        hint_low = hint.strip().lower()
        pname_low = pname.strip().lower()
        if not hint_low:
            return False
        bundle_stems = cls._extract_app_bundle_stems(pcmd)
        if pname_low == hint_low or hint_low in bundle_stems:
            return True
        # Strict word-boundary match on process name; never fuzzy substring on short tokens or raw cmdline
        if pname_low and re.search(
            rf"(?<![a-z0-9]){re.escape(hint_low)}(?![a-z0-9])", pname_low
        ):
            return True
        return False

    @staticmethod
    def _matches_browser_path(
        parts_lower: list[str], matchers: tuple[str | tuple[str, str], ...]
    ) -> bool:
        for matcher in matchers:
            if isinstance(matcher, tuple):
                first, second = matcher
                for idx in range(len(parts_lower) - 1):
                    if parts_lower[idx] == first and parts_lower[idx + 1] == second:
                        return True
            else:
                if matcher in parts_lower:
                    return True
        return False

    def _tokenize_proc_entry(self, pid: int, name: str, cmd: str) -> tuple[int, str, str, str, frozenset[str], frozenset[str]]:
        pname_low = name.strip().lower()
        bundle_stems = frozenset(self._extract_app_bundle_stems(cmd))
        toks: set[str] = set()
        for tok in self._split_identifier_tokens(name):
            if len(tok) >= 4 and tok not in GENERIC_PROCESS_TOKENS:
                toks.add(tok)
        for stem in bundle_stems:
            if len(stem) >= 4 and stem not in GENERIC_PROCESS_TOKENS:
                toks.add(stem)
            for tok in self._split_identifier_tokens(stem):
                if len(tok) >= 4 and tok not in GENERIC_PROCESS_TOKENS:
                    toks.add(tok)
        pname_compact = re.sub(r"[^a-z0-9]", "", pname_low)
        if len(pname_compact) >= 4 and pname_compact not in GENERIC_PROCESS_TOKENS:
            toks.add(pname_compact)
        return (pid, name, cmd, pname_low, bundle_stems, frozenset(toks))

    def _get_running_processes_tokenized(self) -> list[tuple[int, str, str, str, frozenset[str], frozenset[str]]]:
        if self._running_processes_fn is not None:
            return [self._tokenize_proc_entry(pid, name, cmd) for pid, name, cmd in self._running_processes_fn()]
        now = time.monotonic()
        with self._proc_cache_lock:
            if self._proc_tokens_cache and (now - self._proc_cache_ts) < 1.5:
                return list(self._proc_tokens_cache)
        self._get_running_processes()
        with self._proc_cache_lock:
            return list(self._proc_tokens_cache)

    def _get_running_processes(self) -> list[tuple[int, str, str]]:
        if self._running_processes_fn is not None:
            return self._running_processes_fn()
        now = time.monotonic()
        with self._proc_cache_lock:
            if self._proc_cache and (now - self._proc_cache_ts) < 1.5:
                return list(self._proc_cache)
        procs: list[tuple[int, str, str]] = []
        toks: list[tuple[int, str, str, str, frozenset[str], frozenset[str]]] = []
        for proc in psutil.process_iter(["pid", "name", "cmdline"]):
            try:
                info = proc.info
                pid = int(info.get("pid") or 0)
                name = str(info.get("name") or "")
                cmd = " ".join(info.get("cmdline") or [])
                procs.append((pid, name, cmd))
                toks.append(self._tokenize_proc_entry(pid, name, cmd))
            except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
                continue
        with self._proc_cache_lock:
            self._proc_cache = list(procs)
            self._proc_tokens_cache = list(toks)
            self._proc_cache_ts = time.monotonic()
        return procs

    def invalidate_process_cache(self) -> None:
        with self._proc_cache_lock:
            self._proc_cache = []
            self._proc_tokens_cache = []
            self._proc_cache_ts = 0.0

    @staticmethod
    def _ns_attr(obj: Any, attr: str) -> Any:
        val = getattr(obj, attr, None)
        if callable(val):
            try:
                return val()
            except Exception:
                return None
        return val

    def _list_running_ns_apps(self) -> list[Any]:
        if self._running_apps_fn is not None:
            return list(self._running_apps_fn())
        try:
            import AppKit

            return list(AppKit.NSWorkspace.sharedWorkspace().runningApplications())
        except Exception:
            return []

    def is_protected_from_quit(
        self,
        bundle_id: str | None = None,
        app_name: str | None = None,
        pid: int | None = None,
    ) -> str | None:
        """Strictly forbid quitting Apple system processes, Klear itself, or proxy/VPN clients."""
        if pid is not None and int(pid) == os.getpid():
            return "Klear 自身受保护，禁止退出"

        bid = (bundle_id or "").strip().lower()
        name = (app_name or "").strip().lower()
        if not bid and not name:
            return "缺少目标应用标识"

        if bid.startswith("com.apple."):
            return "Apple 系统进程与应用受保护，禁止退出"

        if self._is_klear_self_id(bid) or self._is_klear_self_id(name):
            return "Klear 自身受保护，禁止退出"

        compact_name = re.sub(r"[^a-z0-9]", "", name)
        if name in QUIT_PROTECTED_PROCESS_NAMES or (
            compact_name and compact_name in _COMPACT_QUIT_PROTECTED_NAMES
        ):
            return "系统核心进程或受保护代理/组网客户端禁止退出"

        dyn = self._get_dynamic_proxy_lock()
        if (bid and bid in dyn.get("bundle_ids", ())) or (name and name in dyn.get("process_names", ())):
            return "正在运行的代理或 VPN 服务受动态锁定保护，禁止退出"

        for field in (bid, name):
            if self._matches_proxy_field(field):
                return "受保护代理与组网客户端禁止退出"
        return None

    def resolve_running_gui_bundle_id(self, app_name: str | None) -> str | None:
        """Resolve a safe GUI bundle identifier for a running user app display name."""
        raw_name = (app_name or "").strip()
        if not raw_name:
            return None
        if self.is_protected_from_quit(app_name=raw_name) is not None:
            return None
        aliases = set(APP_QUIT_ALIASES.get(raw_name.lower(), (raw_name.lower(),)))
        aliases.add(raw_name.lower())
        for ns_app in self._list_running_ns_apps():
            act_policy = self._ns_attr(ns_app, "activationPolicy")
            bid = str(self._ns_attr(ns_app, "bundleIdentifier") or "").strip()
            loc_name = str(self._ns_attr(ns_app, "localizedName") or "").strip()
            burl = self._ns_attr(ns_app, "bundleURL")
            bpath = str(self._ns_attr(burl, "path") or "") if burl is not None else ""
            stem = Path(bpath).stem.strip() if bpath else ""
            eurl = self._ns_attr(ns_app, "executableURL")
            epath = str(self._ns_attr(eurl, "path") or "") if eurl is not None else ""
            ename = Path(epath).name.strip() if epath else ""
            is_gui = (act_policy == 0) if act_policy is not None else bool(
                bpath.lower().endswith(".app") or bid
            )
            if not is_gui or not bid:
                continue
            cand_fields = {x.lower() for x in (bid, loc_name, stem, ename) if x}
            if aliases & cand_fields:
                if self.is_protected_from_quit(bundle_id=bid, app_name=loc_name or stem) is None:
                    return bid
        return None

    def graceful_quit_app(
        self,
        bundle_id: str | None = None,
        app_name: str | None = None,
        wait_seconds: float = 3.5,
    ) -> dict[str, Any]:
        """Gently request a running GUI app to quit via NSRunningApplication.terminate() (Cmd+Q)."""
        prot = self.is_protected_from_quit(bundle_id=bundle_id, app_name=app_name)
        if prot:
            return {"success": False, "blocked": True, "exited": False, "message": prot}

        req_bid = (bundle_id or "").strip().lower()
        req_name = (app_name or "").strip()
        aliases = set(APP_QUIT_ALIASES.get(req_name.lower(), ())) if req_name else set()
        if req_name:
            aliases.add(req_name.lower())
        if req_bid:
            aliases.add(req_bid)

        running_apps = self._list_running_ns_apps()
        bid_matches: list[Any] = []
        name_matches: list[Any] = []

        for ns_app in running_apps:
            app_bid = str(self._ns_attr(ns_app, "bundleIdentifier") or "").strip()
            app_bid_low = app_bid.lower()
            loc_name = str(self._ns_attr(ns_app, "localizedName") or "").strip()
            burl = self._ns_attr(ns_app, "bundleURL")
            bpath = str(self._ns_attr(burl, "path") or "") if burl is not None else ""
            stem = Path(bpath).stem.strip() if bpath else ""
            eurl = self._ns_attr(ns_app, "executableURL")
            epath = str(self._ns_attr(eurl, "path") or "") if eurl is not None else ""
            ename = Path(epath).name.strip() if epath else ""
            act_policy = self._ns_attr(ns_app, "activationPolicy")
            is_gui = (act_policy in (0, 1)) if act_policy is not None else bool(
                bpath.lower().endswith(".app") or app_bid
            )

            if req_bid and app_bid_low == req_bid:
                bid_matches.append(ns_app)
            elif is_gui and aliases:
                cand_fields = {x.lower() for x in (app_bid, loc_name, stem, ename) if x}
                if aliases & cand_fields:
                    name_matches.append(ns_app)

        matched_apps = bid_matches if bid_matches else name_matches
        if not matched_apps:
            self.invalidate_process_cache()
            label = req_name or (bundle_id or "")
            return {
                "success": True,
                "blocked": False,
                "exited": True,
                "already_exited": True,
                "app_name": label,
                "bundle_id": bundle_id,
                "message": f"「{label}」当前未在运行，已自动刷新状态",
            }

        # Re-verify every resolved running app against quit red lines BEFORE calling terminate()
        display_name = req_name or ""
        matched_bid = bundle_id
        for ns_app in matched_apps:
            app_bid = str(self._ns_attr(ns_app, "bundleIdentifier") or "").strip()
            loc_name = str(self._ns_attr(ns_app, "localizedName") or "").strip()
            burl = self._ns_attr(ns_app, "bundleURL")
            bpath = str(self._ns_attr(burl, "path") or "") if burl is not None else ""
            stem = Path(bpath).stem.strip() if bpath else ""
            pid_val = self._ns_attr(ns_app, "processIdentifier")
            app_pid = int(pid_val) if isinstance(pid_val, int) else None
            prot_err = self.is_protected_from_quit(
                bundle_id=app_bid or None,
                app_name=loc_name or stem or None,
                pid=app_pid,
            )
            if prot_err:
                return {"success": False, "blocked": True, "exited": False, "message": prot_err}
            if not display_name:
                display_name = loc_name or stem or app_bid
            if not matched_bid and app_bid:
                matched_bid = app_bid

        for ns_app in matched_apps:
            try:
                ns_app.terminate()
            except Exception:
                pass

        def _is_done(ns_app: Any) -> bool:
            term_val = self._ns_attr(ns_app, "isTerminated")
            if term_val is not None:
                return bool(term_val)
            pid_val = self._ns_attr(ns_app, "processIdentifier")
            if isinstance(pid_val, int) and pid_val > 0:
                return not psutil.pid_exists(pid_val)
            return False

        deadline = time.monotonic() + max(0.1, float(wait_seconds))
        all_exited = all(_is_done(a) for a in matched_apps)
        while not all_exited and time.monotonic() < deadline:
            time.sleep(0.15)
            all_exited = all(_is_done(a) for a in matched_apps)

        if all_exited:
            # Give Electron/Chromium Helper child processes a brief settle buffer (0.25~0.45s max)
            settle_deadline = time.monotonic() + min(0.45, float(wait_seconds))
            while time.monotonic() < settle_deadline:
                self.invalidate_process_cache()
                procs = self._get_running_processes()
                still_helper = False
                for _pid, pname, pcmd in procs:
                    p_low = pname.strip().lower()
                    pcmd_low = (pcmd or "").lower()
                    if any(len(a) >= 4 and (a == p_low or f"{a}.app/" in pcmd_low) for a in aliases):
                        still_helper = True
                        break
                if not still_helper:
                    break
                time.sleep(0.15)
            self.invalidate_process_cache()
            return {
                "success": True,
                "blocked": False,
                "exited": True,
                "already_exited": False,
                "app_name": display_name,
                "bundle_id": matched_bid,
                "message": f"已安全退出「{display_name}」",
            }
        self.invalidate_process_cache()
        return {
            "success": True,
            "blocked": False,
            "exited": False,
            "already_exited": False,
            "app_name": display_name,
            "bundle_id": matched_bid,
            "message": "已发送安全退出请求，该软件可能有未保存的窗口，请先处理后再刷新",
        }

    def detect_running_app_for_path(self, real_path: str) -> str | None:
        """Check whether a known app or browser corresponding to this path is currently running."""
        rel = self._rel_to_home(real_path)
        parts = Path(rel or real_path).parts
        parts_lower = [p.lower() for p in parts]
        procs = self._get_running_processes_tokenized()

        # Check browser processes first via exact segment / segment-pair matchers
        for matchers, proc_hints, display_name in BROWSER_PROCESS_HINTS:
            if self._matches_browser_path(parts_lower, matchers):
                for _pid, pname, pcmd, _pname_low, _bstems, _ptoks in procs:
                    if any(self._matches_process_hint(h, pname, pcmd) for h in proc_hints):
                        return display_name

        # Check modern AI IDE & creative app processes via exact segment / segment-pair matchers
        for matchers, proc_hints, display_name in IDE_CREATIVE_PROCESS_HINTS:
            if self._matches_browser_path(parts_lower, matchers):
                for _pid, pname, pcmd, _pname_low, _bstems, _ptoks in procs:
                    if any(self._matches_process_hint(h, pname, pcmd) for h in proc_hints):
                        return display_name

        # Check mapped app identifiers by path segment (never arbitrary substring across unrelated names)
        for app_key, proc_hints in APP_PROCESS_HINTS.items():
            if any(
                seg == app_key or seg.startswith(app_key + ".") or seg == f"{app_key}.plist"
                for seg in parts_lower
            ):
                for _pid, pname, pcmd, _pname_low, _bstems, _ptoks in procs:
                    if any(self._matches_process_hint(h, pname, pcmd) for h in proc_hints):
                        return pname or app_key

        # Heuristic match on folder/file name under Caches / Application Support / Containers / Logs
        if len(parts) >= 3 and parts_lower[0] == "library" and parts_lower[1] in (
            "caches",
            "application support",
            "containers",
            "logs",
        ):
            item_name = parts[2]
            for suffix in (".savedState", ".plist", ".binarycookies"):
                if item_name.lower().endswith(suffix.lower()):
                    item_name = item_name[: -len(suffix)]
            item_low = item_name.lower()

            # Build meaningful tokens (>= 4 chars and not generic stopwords)
            raw_tokens = [t.lower() for t in re.split(r"[.\-_\s]+", item_name) if t]
            item_tokens = {
                t for t in raw_tokens if len(t) >= 4 and t not in GENERIC_PROCESS_TOKENS
            }
            if item_tokens:
                for _pid, pname, _pcmd, pname_low, bundle_stems, proc_tokens in procs:
                    if item_low == pname_low or item_low in bundle_stems:
                        return pname
                    if item_tokens & proc_tokens:
                        return pname
        return None

    def _get_open_file_holders(self, real_path: str) -> list[tuple[int, str]]:
        if self._open_files_fn is not None:
            return self._open_files_fn(real_path)

        holders: list[tuple[int, str]] = []
        seen_pids: set[int] = set()

        # 1. Try lsof (fast and accurate for both files and directory subtrees; -F pcn includes process name)
        lsof_succeeded = False
        try:
            proc = subprocess.run(
                ["lsof", "-nP", "-F", "pcn", "--", real_path],
                capture_output=True,
                text=True,
                timeout=2.0,
                check=False,
            )
            if proc.returncode in (0, 1):
                lsof_succeeded = True
            if proc.stdout:
                cur_pid: int | None = None
                cur_cmd = ""
                for line in proc.stdout.splitlines():
                    if line.startswith("p"):
                        cur_cmd = ""
                        try:
                            cur_pid = int(line[1:])
                        except ValueError:
                            cur_pid = None
                    elif line.startswith("c"):
                        cur_cmd = line[1:].strip()
                    elif line.startswith("n") and cur_pid is not None:
                        if cur_pid not in seen_pids and cur_pid != os.getpid():
                            seen_pids.add(cur_pid)
                            resolved_name = cur_cmd
                            if not resolved_name:
                                try:
                                    resolved_name = psutil.Process(cur_pid).name() or ""
                                except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
                                    resolved_name = ""
                            holders.append((cur_pid, resolved_name))
        except (OSError, subprocess.TimeoutExpired):
            lsof_succeeded = False

        if lsof_succeeded:
            return holders

        # 2. psutil fallback only when lsof failed or timed out
        for proc in psutil.process_iter(["pid", "name"]):
            try:
                pid = int(proc.info["pid"])
                if pid == os.getpid() or pid in seen_pids:
                    continue
                for f in proc.open_files():
                    f_real = os.path.realpath(f.path)
                    if self._is_under(f_real, real_path):
                        seen_pids.add(pid)
                        holders.append((pid, str(proc.info.get("name") or "")))
                        break
            except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess, OSError):
                continue

        return holders

    def get_directory_open_holders_map(
        self, root_dir: Path, entry_real_paths: list[str]
    ) -> dict[str, list[tuple[int, str]]]:
        """Batch-detect processes holding open handles under entry_real_paths via fast `lsof -u` prefix filter."""
        result: dict[str, list[tuple[int, str]]] = {rp: [] for rp in entry_real_paths}
        if not entry_real_paths:
            return result
        if self._open_files_fn is not None:
            for rp in entry_real_paths:
                result[rp] = list(self._open_files_fn(rp))
            return result

        root_real_prefix = _norm_str(os.path.realpath(root_dir)).rstrip("/") + "/"
        root_raw_prefix = _norm_str(os.path.abspath(str(root_dir))).rstrip("/") + "/"
        norm_targets = [(rp, _norm_str(rp), _norm_str(rp).rstrip("/") + "/") for rp in entry_real_paths]
        seen_by_entry: dict[str, set[int]] = {rp: set() for rp in entry_real_paths}

        try:
            proc = subprocess.run(
                ["lsof", "-nP", "-F", "pcn", "-u", str(os.getuid())],
                capture_output=True,
                text=True,
                timeout=2.5,
                check=False,
            )
            if proc.stdout:
                cur_pid: int | None = None
                cur_cmd = ""
                for line in proc.stdout.splitlines():
                    if line.startswith("p"):
                        cur_cmd = ""
                        try:
                            cur_pid = int(line[1:])
                        except ValueError:
                            cur_pid = None
                    elif line.startswith("c"):
                        cur_cmd = line[1:].strip()
                    elif line.startswith("n") and cur_pid is not None and cur_pid != os.getpid():
                        open_path = line[1:]
                        if not open_path.startswith("/"):
                            continue
                        raw_norm = _norm_str(open_path)
                        if not (
                            raw_norm.startswith(root_real_prefix)
                            or raw_norm.startswith(root_raw_prefix)
                        ):
                            continue
                        open_norm = _norm_str(os.path.realpath(open_path))
                        for rp, rp_norm, rp_prefix in norm_targets:
                            if open_norm == rp_norm or open_norm.startswith(rp_prefix):
                                if cur_pid not in seen_by_entry[rp]:
                                    seen_by_entry[rp].add(cur_pid)
                                    result[rp].append((cur_pid, cur_cmd))
        except (OSError, subprocess.TimeoutExpired):
            pass

        return result

    @staticmethod
    def _format_holder(pid: int, name: str) -> str:
        clean_name = (name or "").strip()
        if not clean_name or re.fullmatch(r"pid\s*:?\s*\d+", clean_name, flags=re.IGNORECASE):
            return f"PID {pid}"
        return f"{clean_name} (PID {pid})"

    def check_occupancy(self, real_path: str, scope: ScanScope = "auto_cleanup") -> str | None:
        """Block deletion if associated app is running or any process holds open handles."""
        if not (scope == "proxy_log_cleanup" and safe_stat_status(real_path) == "file"):
            running_app = self.detect_running_app_for_path(real_path)
            if running_app:
                return f"关联应用「{running_app}」正在运行中，请先退出后再清理（防损坏正在写入的缓存）"

        holders = self._get_open_file_holders(real_path)
        if holders:
            summary = ", ".join(self._format_holder(pid, name) for pid, name in holders[:3])
            return f"文件或目录正在被进程占用：{summary}，已阻止清理"
        return None

    def is_high_risk_protected(self, real_path: str, scope: ScanScope) -> str | None:
        """Enforce high-risk protections for .git, Docker/VM images, .app bundles, dylibs, and hidden config roots."""
        rel = self._rel_to_home(real_path)
        is_home = True
        if rel is None or not rel:
            ext_root = self.resolve_external_volume_root(real_path)
            if not ext_root:
                return None
            rel = self._rel_under_root(real_path, ext_root)
            if not rel:
                return None
            is_home = False

        parts = Path(rel).parts
        parts_lower = [p.lower() for p in parts]
        name_low = parts_lower[-1] if parts_lower else ""
        ext = Path(real_path).suffix.lower()

        if is_home and parts_lower and parts_lower[0] == ".trash":
            return "macOS 废纸篓目录（已安全移入但尚未彻底释放空间，确认无误后请在访达中清空废纸篓）"

        if ".git" in parts_lower:
            return "Git 仓库内部文件（.git）受保护，严禁直接删除以免损坏代码仓库"

        if (
            name_low in ("docker.raw", "docker.qcow2")
            or "com.docker.docker" in parts_lower
            or "group.com.docker" in parts_lower
        ):
            return "Docker 镜像与虚拟磁盘数据受保护，请通过 Docker Desktop 或执行 docker system prune 清理"

        if ext in (".qcow2", ".vmdk", ".vdi", ".vhdx") or any(
            seg.endswith(".pvm") for seg in parts_lower
        ):
            return "虚拟机磁盘镜像受保护，请通过对应虚拟机客户端管理清理"

        is_dev_node_modules_app = scope == "dev_artifact_cleanup" and "node_modules" in parts_lower[:-1]
        if not is_dev_node_modules_app and any(seg.endswith(".app") for seg in parts_lower[:-1]):
            return "位于 .app 应用包内部的文件受保护，删除会破坏应用签名导致软件闪退"

        if is_home and scope == "launch_agent_cleanup":
            user_agents_root = os.path.realpath(self.home_dir / "Library" / "LaunchAgents")
            if os.path.realpath(Path(real_path).parent) != user_agents_root or not real_path.lower().endswith(".plist"):
                return "开机自启清理仅允许用户目录 ~/Library/LaunchAgents 下的 .plist 文件（系统全局启动项禁止移除）"
            la_prot = self.is_protected_launch_agent(real_path)
            if la_prot:
                return la_prot
            return None

        if scope in ("manual_space", "manual_duplicate"):
            if ext == ".dylib" or any(seg.endswith(".framework") for seg in parts_lower):
                return "运行库/框架文件（.dylib/.framework）受高危锁定，请通过「访达定位」人工核对"

            if is_home and parts_lower and parts_lower[0].startswith(".") and ext in (
                ".sqlite",
                ".sqlite3",
                ".db",
                ".db-wal",
                ".db-shm",
            ):
                return "隐藏配置目录下的活跃数据库文件受高危锁定，请先通过「访达定位」人工核对"

            if is_home and len(parts) == 1 and parts[0].startswith(".") and Path(real_path).is_dir():
                return "主目录隐藏配置根目录禁止整目录一键移入废纸篓，请点击下钻查看具体子文件后再处理"

        if is_home and scope in ("leftover_cleanup", "auto_cleanup", "app_uninstall"):
            native_err = self.is_macos_native_user_system_path(real_path)
            if native_err:
                return native_err

        return None

    def is_chat_core_protected(self, real_path: str, scope: ScanScope = "auto_cleanup") -> str | None:
        """Iron-law protection for 8-app chat databases, login states, keys, and configs."""
        if scope == "app_uninstall":
            return None
        rel = self._rel_to_home(real_path)
        if not rel:
            return None
        parts_low = tuple(p.lower() for p in Path(rel).parts)
        return is_chat_core_protected_path(parts_low, real_path, scope=scope)

    def _is_allowed_chat_cleanup_target(self, real_path: str) -> str | None:
        """Allowlist check strictly for scope='chat_cleanup' targets inside supported chat tools."""
        rel = self._rel_to_home(real_path)
        if not rel:
            return "聊天工具专清仅允许操作对应聊天软件的安全缓存或超期接收媒体文件"
        parts_low = tuple(p.lower() for p in Path(rel).parts)
        return is_allowed_chat_cleanup_path(parts_low, real_path)

    def is_macos_native_user_system_path(self, real_path: str) -> str | None:
        """Protect native non-com.apple.* macOS user-level system directories (e.g. FileProvider, CloudDocs)."""
        rel = self._rel_to_home(real_path)
        if not rel:
            return None
        parts = Path(rel).parts
        if len(parts) < 2 or parts[0].lower() != "library":
            return None

        second_low = parts[1].lower()
        target_entry: str | None = None
        if second_low in (
            "application support",
            "containers",
            "group containers",
            "preferences",
            "saved application state",
        ):
            if len(parts) >= 3:
                target_entry = parts[2]
        elif second_low in MACOS_NATIVE_USER_SYSTEM_DIRS:
            target_entry = parts[1]

        if not target_entry:
            return None

        clean_low = target_entry.strip().lower()
        for sfx in (".savedstate", ".plist"):
            if clean_low.endswith(sfx):
                clean_low = clean_low[: -len(sfx)]
                break

        if clean_low in MACOS_NATIVE_USER_SYSTEM_DIRS:
            return "macOS 原生系统用户目录受保护，禁止作为软件残留清理"
        return None

    def _validate_scope(self, real_path: str, scope: ScanScope) -> str | None:
        if scope in ("manual_space", "manual_duplicate"):
            ext_root = self.resolve_external_volume_root(real_path)
            if ext_root is not None:
                if _norm_str(real_path) == _norm_str(ext_root):
                    return "禁止直接删除外接磁盘根目录本身"
                meta_err = self.is_external_volume_metadata_path(real_path, ext_root)
                if meta_err:
                    return meta_err
                return None

        rel = self._rel_to_home(real_path)
        if rel is None:
            return "路径不在当前用户目录下"

        rel_lower = rel.lower()

        if scope == "auto_cleanup":
            # Explicitly allowed safe residual subtrees (e.g., JianyingPro update/agencycache, LarkShell, GoogleUpdater, etc.)
            if any(self._is_under(real_path, sr) for sr in self._safe_residual_roots):
                return None

            p_obj = Path(real_path)
            if (
                safe_stat_status(p_obj) == "file"
                and os.path.realpath(p_obj.parent) == self._jy_download_dir
                and p_obj.name.lower().startswith("update.dmg")
            ):
                return None

            # Explicitly forbidden personal doc folders in auto_cleanup
            for doc_dir in ("documents", "pictures", "movies", "music", "desktop"):
                if rel_lower == doc_dir or rel_lower.startswith(doc_dir + "/"):
                    return "个人文档/媒体目录绝不纳入自动垃圾扫描"

            if self._is_strictly_under(real_path, self._caches_root) or self._is_strictly_under(
                real_path, self._logs_root
            ):
                return None

            if any(self._is_under(real_path, dr) for dr in self._dev_roots):
                return None

            if self._is_strictly_under(real_path, self._dot_cache_root):
                return None

            if self.is_allowed_browser_profile_cache_path(real_path):
                return None

            if self.is_allowed_ide_creative_cache_path(real_path):
                return None

            if self._is_strictly_under(real_path, self._downloads_root):
                st_dl = safe_stat_status(p_obj)
                if st_dl == "file" and p_obj.suffix.lower() in (".dmg", ".pkg", ".xip", ".crdownload", ".download", ".part"):
                    return None
                if st_dl == "dir" and p_obj.suffix.lower() == ".download":
                    return None
                return "Downloads 目录仅允许自动清理超期安装包（.dmg/.pkg/.xip）或未完成下载残留"

            return "路径不在安全自动清理允许的根目录白名单内"

        if scope == "chat_cleanup":
            return self._is_allowed_chat_cleanup_target(real_path)

        if scope == "proxy_log_cleanup":
            # Must pass is_proxy_protected check with scope='proxy_log_cleanup'
            if "logs" not in rel_lower and "log" not in rel_lower:
                return "代理日志专清仅允许位于 Logs 目录内的 .log 文件"
            return None

        if scope == "leftover_cleanup":
            allowed_parents = (
                "Library/Application Support",
                "Library/Containers",
                "Library/Group Containers",
                "Library/Preferences",
                "Library/Saved Application State",
            )
            matched = False
            for parent_rel in allowed_parents:
                parent_real = os.path.realpath(self.home_dir / parent_rel)
                if self._is_strictly_under(real_path, parent_real):
                    matched = True
                    break
            if not matched:
                return "残留清理仅允许 ~/Library 五大应用支持目录下的子项"
            name_lower = Path(real_path).name.lower()
            if name_lower.startswith("com.apple."):
                return "Apple 系统核心组件受保护，禁止作为软件残留清理"
            native_err = self.is_macos_native_user_system_path(real_path)
            if native_err:
                return native_err
            return None

        if scope == "app_uninstall":
            matched = False
            for parent_rel in APP_UNINSTALL_LIBRARY_PARENTS:
                parent_real = os.path.realpath(self.home_dir / parent_rel)
                if self._is_strictly_under(real_path, parent_real):
                    matched = True
                    break
            if not matched:
                return "卸载关联数据仅允许 ~/Library 受管应用数据目录下的子项"
            name_lower = Path(real_path).name.lower()
            if name_lower.startswith("com.apple."):
                return "Apple 系统核心组件受保护，禁止在应用卸载中清理"
            if self._is_klear_self_id(name_lower):
                return "Klear 自身受保护，禁止卸载清理"
            vendor_err = self.is_shared_vendor_root(real_path)
            if vendor_err:
                return vendor_err
            browser_sub_err = self._is_browser_profile_root_for_uninstall(real_path)
            if browser_sub_err:
                return browser_sub_err
            native_err = self.is_macos_native_user_system_path(real_path)
            if native_err:
                return native_err
            return None

        if scope == "launch_agent_cleanup":
            user_agents_root = os.path.realpath(self.home_dir / "Library" / "LaunchAgents")
            if os.path.realpath(Path(real_path).parent) != user_agents_root or not real_path.lower().endswith(".plist"):
                return "开机自启清理仅允许用户目录 ~/Library/LaunchAgents 下的 .plist 文件（系统全局启动项禁止移除）"
            la_prot = self.is_protected_launch_agent(real_path)
            if la_prot:
                return la_prot
            return None

        if scope in ("manual_space", "manual_duplicate"):
            # Must be strictly inside home_dir and not a root directory
            if _norm_str(real_path) in self.core_root_norms:
                return "禁止删除个人核心根目录本身"
            return None

        if scope == "dev_artifact_cleanup":
            ok, msg = self.is_valid_dev_artifact_dir(real_path)
            return None if ok else msg

        if scope == "ai_model_cleanup":
            ok, msg = self.is_valid_ai_model_target(real_path)
            return None if ok else msg

        return f"未知的清理作用域：{scope}"

    def is_valid_ai_model_target(self, real_path: str) -> tuple[bool, str]:
        """Allow ONLY self-contained single AI model directories (never entire hub roots or shared Ollama blobs)."""
        p_real = Path(real_path)
        if safe_stat_status(p_real) != "dir":
            return False, "AI 模型清理仅支持完整模型文件夹"

        rel = self._rel_to_home(real_path)
        if not rel:
            return False, "路径必须位于当前用户主目录内"

        parts = Path(rel).parts
        parts_low = [p.lower() for p in parts]
        if ".git" in parts_low or any(seg.endswith(".app") for seg in parts_low):
            return False, "路径包含 .git 或 .app 受保护边界"
        if self.is_klear_self_path(real_path):
            return False, "Klear 自身目录受保护"

        if len(parts_low) >= 2 and parts_low[0] == ".ollama" and parts_low[1] == "models":
            return False, "Ollama 采用共享分片存储，请复制并在终端运行 `ollama rm <模型>` 安全移除"

        # 1. HuggingFace / MLX hub: ~/.cache/huggingface/hub/models--* or ~/Library/Caches/huggingface/hub/models--*
        if parts_low[:3] == [".cache", "huggingface", "hub"] and len(parts) == 4:
            leaf = parts[3]
            if (leaf.startswith("models--") and len(leaf) > 8) or (leaf.startswith("datasets--") and len(leaf) > 10):
                return True, "huggingface"
            return False, "仅支持单个 HuggingFace / MLX 模型或数据集缓存目录"
        if parts_low[:4] == ["library", "caches", "huggingface", "hub"] and len(parts) == 5:
            leaf = parts[4]
            if (leaf.startswith("models--") and len(leaf) > 8) or (leaf.startswith("datasets--") and len(leaf) > 10):
                return True, "huggingface"
            return False, "仅支持单个 HuggingFace / MLX 模型或数据集缓存目录"

        # 2. LM Studio: ~/.lmstudio/models/<publisher>/<repo> or ~/.cache/lm-studio/models/<publisher>/<repo>
        if parts_low[:2] == [".lmstudio", "models"] and len(parts) == 4:
            if not parts[2].startswith(".") and not parts[3].startswith("."):
                return True, "lmstudio"
        if parts_low[:3] == [".cache", "lm-studio", "models"] and len(parts) == 5:
            if not parts[3].startswith(".") and not parts[4].startswith("."):
                return True, "lmstudio"

        # 3. ModelScope: ~/.cache/modelscope/hub/models/<org>/<repo> or ~/.cache/modelscope/hub/<org>/<repo>
        if parts_low[:4] == [".cache", "modelscope", "hub", "models"] and len(parts) == 6:
            if not parts[4].startswith(".") and not parts[5].startswith("."):
                return True, "modelscope"
        if parts_low[:3] == [".cache", "modelscope", "hub"] and len(parts) == 5:
            if parts_low[3] not in ("models", ".locks", "temp", "tmp") and not parts[3].startswith(".") and not parts[4].startswith("."):
                return True, "modelscope"

        return False, "仅支持单个本地 AI 模型目录（严禁整目录删除模型总仓或共享分片）"

    def is_valid_dev_artifact_dir(self, raw_or_real_path: str) -> tuple[bool, str]:
        """Validate a developer build artifact directory against sibling project manifest + inner markers."""
        expanded = os.path.abspath(os.path.expanduser(str(raw_or_real_path)))
        if os.path.islink(expanded):
            return False, "开发者构建目录不允许为符号链接"
        real_path = os.path.realpath(expanded)
        p_real = Path(real_path)
        if safe_stat_status(p_real) != "dir":
            return False, "目标不是有效的目录"

        rel = self._rel_to_home(real_path)
        if not rel:
            return False, "路径必须位于当前用户主目录内"

        parts_lower = [p.lower() for p in Path(rel).parts]
        if parts_lower[0] == "library" or parts_lower[0] == ".trash":
            return False, "禁止将 Library 或废纸篓内目录识别为工程构建产物"
        if ".git" in parts_lower or any(seg.endswith(".app") for seg in parts_lower):
            return False, "路径包含 .git 或 .app 受保护边界"
        if self.is_klear_self_path(real_path):
            return False, "Klear 自身工程/运行目录受保护"

        rule = DEV_ARTIFACT_RULES.get(p_real.name)
        if not rule:
            return False, f"不支持的构建目录名：{p_real.name}"

        parent_dir = p_real.parent
        matched_manifest: str | None = None
        for mf in rule["manifests"]:
            if safe_stat_status(parent_dir / mf) == "file":
                matched_manifest = mf
                break
        if not matched_manifest:
            expected = " / ".join(rule["manifests"])
            return False, f"父目录缺少工程清单 ({expected})，禁止作为构建产物清理"

        inner_marker = rule.get("inner_marker")
        if inner_marker and safe_stat_status(p_real / inner_marker) != "file":
            return False, f"缺少虚拟环境标识 {inner_marker}，禁止清理"

        return True, matched_manifest

    def is_shared_vendor_root(self, real_path: str) -> str | None:
        """Protect multi-app vendor root dirs (~/Library/Application Support/Google, Microsoft, etc.)."""
        rel = self._rel_to_home(real_path)
        if not rel:
            return None
        parts = Path(rel).parts
        if (
            len(parts) == 3
            and parts[0].lower() == "library"
            and parts[1].lower() in ("application support", "caches", "logs")
            and parts[2].strip().lower() in SHARED_VENDOR_ROOT_DIRS
        ):
            return "厂商级共享总目录受保护，禁止作为单款软件关联数据整目录删除"
        return None

    def _is_browser_profile_root_for_uninstall(self, real_path: str) -> str | None:
        """Prevent app uninstallers from attaching browser profile roots."""
        rel = self._rel_to_home(real_path)
        if not rel:
            return None
        parts = [p.lower() for p in Path(rel).parts]
        if len(parts) >= 3 and parts[0] == "library" and parts[1] in ("application support", "caches"):
            sub1 = parts[2]
            sub2 = f"{parts[2]}/{parts[3]}" if len(parts) >= 4 else ""
            if sub1 in BROWSER_PROFILE_SUBDIRS or sub2 in BROWSER_PROFILE_SUBDIRS:
                return "浏览器用户数据目录受登录态铁律保护，禁止随其他软件联动清理"
        return None

    def is_protected_launch_agent(self, real_path: str) -> str | None:
        """Protect Apple system LaunchAgents, Klear itself, and proxy/VPN background daemons."""
        p = Path(real_path)
        fields = [p.stem.lower(), p.name.lower()]
        if p.is_file():
            try:
                with p.open("rb") as f:
                    data = plistlib.load(f)
                label = str(data.get("Label") or "").strip().lower()
                if label:
                    fields.append(label)
                prog = str(data.get("Program") or "").strip().lower()
                if prog:
                    fields.append(prog)
                for arg in data.get("ProgramArguments") or []:
                    if isinstance(arg, str) and arg.strip():
                        fields.append(arg.strip().lower())
                        break
            except Exception:
                pass

        dyn = self._get_dynamic_proxy_lock()
        dyn_bids = dyn.get("bundle_ids", ())
        dyn_procs = dyn.get("process_names", ())

        for fld in fields:
            if not fld:
                continue
            if fld.startswith("com.apple.") or "/system/library/" in fld or fld.startswith("/usr/"):
                return "Apple 系统后台项受保护，禁止移除"
            if self._is_klear_self_id(fld):
                return "Klear 自身受保护，禁止移除"
            if fld in dyn_bids or fld in dyn_procs or any(dbid in fld for dbid in dyn_bids if len(dbid) >= 5):
                return "受保护代理/VPN 后台服务，禁止移除"
            if self._matches_proxy_field(fld, allow_slash=True):
                return "受保护代理/VPN 后台服务，禁止移除"
            for sec_kw in LAUNCH_AGENT_PROTECTED_KEYWORDS:
                if len(sec_kw) >= 5:
                    if sec_kw in fld:
                        return "核心输入法或安全守护后台项受保护，禁止停用或移除"
                elif fld == sec_kw or re.search(rf"(?:^|[.\-_\s/]){re.escape(sec_kw)}(?:$|[.\-_\s/])", fld):
                    return "核心输入法或安全守护后台项受保护，禁止停用或移除"
        return None

    def _run_launchctl(self, args: list[str], timeout: float = 5.0) -> tuple[int, str, str]:
        if self._launchctl_fn is not None:
            return self._launchctl_fn(args)
        try:
            proc = subprocess.run(
                ["launchctl", *args],
                capture_output=True,
                text=True,
                errors="replace",
                timeout=timeout,
                check=False,
            )
            return proc.returncode, proc.stdout or "", proc.stderr or ""
        except (OSError, subprocess.TimeoutExpired) as exc:
            return -1, "", str(exc)

    def get_disabled_launch_agent_labels(self) -> set[str]:
        """Query per-user disabled LaunchAgent labels via `launchctl print-disabled gui/<uid>`."""
        uid = os.getuid() if hasattr(os, "getuid") else 501
        rc, out, _ = self._run_launchctl(["print-disabled", f"gui/{uid}"])
        if rc != 0 or not out:
            return set()
        disabled: set[str] = set()
        for m in re.finditer(r'"([^"]+)"\s*=>\s*(disabled|true)\b', out, re.IGNORECASE):
            disabled.add(m.group(1).strip())
        return disabled

    def toggle_launch_agent(self, raw_plist_path: str, action: str) -> dict[str, Any]:
        """Non-destructively disable or re-enable a non-protected user LaunchAgent without altering its plist."""
        if action not in ("disable", "enable"):
            return {"success": False, "blocked": False, "reason": "不支持的启停操作"}
        if not raw_plist_path or not str(raw_plist_path).strip():
            return {"success": False, "blocked": False, "reason": "缺少自启配置文件路径"}

        expanded = os.path.abspath(os.path.expanduser(str(raw_plist_path).strip()))
        if os.path.islink(expanded):
            return {"success": False, "blocked": True, "reason": "符号链接自启项受保护，禁止操作"}

        real_path = os.path.realpath(expanded)
        sym_err = self._check_symlink_escape(expanded, real_path)
        if sym_err:
            return {"success": False, "blocked": True, "reason": sym_err}

        p = Path(real_path)
        user_agents_real = os.path.realpath(self.home_dir / "Library" / "LaunchAgents")
        if _norm_str(os.path.realpath(p.parent)) != _norm_str(user_agents_real):
            return {
                "success": False,
                "blocked": True,
                "reason": "仅允许启停当前用户 ~/Library/LaunchAgents 目录内的普通配置文件",
            }
        if p.suffix.lower() != ".plist" or not p.is_file():
            return {"success": False, "blocked": False, "reason": "目标开机自启配置文件不存在"}

        prot = self.is_protected_launch_agent(real_path)
        if prot:
            return {"success": False, "blocked": True, "reason": prot}

        label = p.stem
        try:
            with p.open("rb") as f:
                plist_data = plistlib.load(f)
            if isinstance(plist_data, dict):
                raw_lbl = str(plist_data.get("Label") or "").strip()
                if raw_lbl:
                    label = raw_lbl
        except Exception:
            pass

        if not re.fullmatch(r"[A-Za-z0-9._@+\-]{1,200}", label):
            return {"success": False, "blocked": True, "reason": "该配置的 Label 格式不受支持，已拒绝操作"}

        uid = os.getuid() if hasattr(os, "getuid") else 501
        target_spec = f"gui/{uid}/{label}"
        domain_spec = f"gui/{uid}"

        if action == "disable":
            rc_dis, _, err_dis = self._run_launchctl(["disable", target_spec])
            if rc_dis != 0:
                return {
                    "success": False,
                    "blocked": False,
                    "reason": f"未能停用「{label}」：{err_dis.strip() or f'launchctl 返回 {rc_dis}'}",
                }
            rc_boot, _, _ = self._run_launchctl(["bootout", domain_spec, real_path])
            # rc 3/5/113 commonly mean the service is currently unloaded/not running — safe after disable
            return {
                "success": True,
                "action": "disable",
                "label": label,
                "plist_path": real_path,
                "is_disabled": True,
                "already_stopped": rc_boot in (3, 5, 113),
                "message": f"已无损停用「{label}」，原配置文件完好保留，可随时一键恢复",
            }

        rc_en, _, err_en = self._run_launchctl(["enable", target_spec])
        if rc_en != 0:
            return {
                "success": False,
                "blocked": False,
                "reason": f"未能恢复启用「{label}」：{err_en.strip() or f'launchctl 返回 {rc_en}'}",
            }
        rc_boot, _, err_boot = self._run_launchctl(["bootstrap", domain_spec, real_path])
        # rc 5 / 37 can happen if already loaded or service requires next login context
        boot_note = ""
        if rc_boot not in (0, 5, 37) and err_boot.strip():
            boot_note = "（已解除禁用，部分后台项将在下次登录时生效）"
        return {
            "success": True,
            "action": "enable",
            "label": label,
            "plist_path": real_path,
            "is_disabled": False,
            "message": f"已恢复启用「{label}」{boot_note}",
        }

    def _bootout_launch_agent(self, real_plist_path: str) -> None:
        """Unload a user LaunchAgent via launchctl bootout before moving its plist to Trash."""
        if self._bootout_fn is not None:
            self._bootout_fn(real_plist_path)
            return
        try:
            uid = os.getuid() if hasattr(os, "getuid") else 501
            subprocess.run(
                ["launchctl", "bootout", f"gui/{uid}", real_plist_path],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
                check=False,
            )
        except Exception:
            pass

    def is_allowed_top_level_app_bundle(self, real_path: str) -> bool:
        """Return True ONLY for top-level *.app directories directly under allowed_app_roots."""
        p = Path(real_path)
        if p.suffix.lower() != ".app" or not p.is_dir():
            return False
        rp_norm = _norm_str(real_path)
        if rp_norm == "/system" or rp_norm.startswith("/system/"):
            return False
        parent_norm = _norm_str(os.path.realpath(p.parent))
        return parent_norm in self.allowed_app_roots_norms

    @staticmethod
    def _read_app_plist_meta(app_real_path: str) -> dict[str, str]:
        plist_path = Path(app_real_path) / "Contents" / "Info.plist"
        meta = {"bundle_id": "", "name": "", "display_name": "", "executable": "", "version": "", "icon_file": ""}
        if not plist_path.is_file():
            return meta
        try:
            with plist_path.open("rb") as f:
                data = plistlib.load(f)
            meta["bundle_id"] = str(data.get("CFBundleIdentifier") or "").strip()
            meta["name"] = str(data.get("CFBundleName") or "").strip()
            meta["display_name"] = str(data.get("CFBundleDisplayName") or "").strip()
            meta["executable"] = str(data.get("CFBundleExecutable") or "").strip()
            meta["version"] = str(
                data.get("CFBundleShortVersionString") or data.get("CFBundleVersion") or ""
            ).strip()
            meta["icon_file"] = str(data.get("CFBundleIconFile") or "").strip()
        except Exception:
            pass
        return meta

    def is_protected_app_bundle(self, raw_path: str, real_path: str) -> str | None:
        """Protect Apple system apps, Klear itself, symlinks, and proxy/VPN clients."""
        expanded = os.path.abspath(os.path.expanduser(raw_path))
        if real_path == "/System" or real_path.startswith("/System/"):
            return "Apple 系统应用受保护，不可卸载"
        if os.path.islink(expanded):
            return "软链接应用受保护（如由 Homebrew Cask 安装，请使用 brew uninstall --cask 卸载）"

        meta = self._read_app_plist_meta(real_path)
        bid_low = meta["bundle_id"].lower()
        stem_low = Path(real_path).stem.lower()
        fields = [bid_low, stem_low, meta["name"].lower(), meta["display_name"].lower(), meta["executable"].lower()]

        if bid_low.startswith("com.apple."):
            return "Apple 系统应用受保护，不可卸载"
        if any(self._is_klear_self_id(f) for f in fields if f):
            return "Klear 自身受保护，不可卸载"

        dyn = self._get_dynamic_proxy_lock()
        if bid_low and bid_low in dyn.get("bundle_ids", ()):
            return "系统/代理保护 · 不可卸载（当前运行中的代理/VPN 客户端受动态铁律锁定）"
        for f in fields:
            if not f:
                continue
            if f in dyn.get("process_names", ()) or self._matches_proxy_field(f):
                return "系统/代理保护 · 不可卸载（代理与 VPN 客户端受铁律锁定）"
        return None

    def detect_running_app_bundle(self, raw_path: str, real_path: str) -> str | None:
        """Detect if a specific .app bundle is currently running."""
        expanded = os.path.abspath(os.path.expanduser(raw_path))
        meta = self._read_app_plist_meta(real_path)
        stem = Path(real_path).stem
        candidates = {
            c.lower()
            for c in (stem, meta["name"], meta["display_name"], meta["executable"])
            if c and len(c.strip()) >= 2
        }
        procs = self._get_running_processes()
        prefix_real = real_path.rstrip("/") + "/"
        prefix_exp = expanded.rstrip("/") + "/"

        for _pid, pname, pcmd in procs:
            pcmd_str = pcmd or ""
            if prefix_real in pcmd_str or prefix_exp in pcmd_str:
                return meta["display_name"] or meta["name"] or stem
            pname_low = pname.strip().lower()
            if pname_low in candidates:
                return meta["display_name"] or meta["name"] or stem
            bundle_stems = self._extract_app_bundle_stems(pcmd_str)
            if candidates & bundle_stems:
                return meta["display_name"] or meta["name"] or stem
        return None

    def validate_for_app_icon(self, raw_path: str) -> ValidationResult:
        """Strictly validate a top-level .app path before serving/extracting its icon PNG."""
        expanded = os.path.abspath(os.path.expanduser(raw_path))
        real_path = os.path.realpath(expanded)
        if os.path.islink(expanded):
            return ValidationResult(False, raw_path, real_path, "禁止通过符号链接读取应用图标")
        if not self.is_allowed_top_level_app_bundle(real_path):
            return ValidationResult(False, raw_path, real_path, "仅允许读取受支持应用程序目录内的顶层 .app 图标")
        return ValidationResult(True, raw_path, real_path)

    def is_klear_self_path(self, real_path: str) -> str | None:
        """Protect Klear's own bundle, runtime data directory, and Library state across all scopes."""
        data_real = os.path.realpath(self.storage.data_dir)
        if self._is_under(real_path, data_real):
            return "Klear 自身运行数据与回执目录受保护，禁止删除"

        for app_root in self.allowed_app_roots:
            own_bundle = os.path.realpath(os.path.join(app_root, "Klear.app"))
            if self._is_under(real_path, own_bundle):
                return "Klear 自身应用本体受保护，禁止删除"

        rel = self._rel_to_home(real_path)
        if rel:
            parts_low = [p.lower() for p in Path(rel).parts]
            if len(parts_low) >= 2 and parts_low[0] == "applications":
                if parts_low[1] == "klear.app" or self._is_klear_self_id(parts_low[1]):
                    return "Klear 自身应用本体受保护，禁止删除"
            if len(parts_low) >= 3 and parts_low[0] == "library" and parts_low[1] in (
                "application support",
                "caches",
                "preferences",
                "containers",
                "group containers",
                "logs",
                "saved application state",
            ):
                if self._is_klear_self_id(parts_low[2]):
                    return "Klear 自身应用数据与配置受保护，禁止删除"
        return None

    def validate_for_scan(self, raw_path: str, scope: ScanScope = "auto_cleanup") -> ValidationResult:
        """First realpath check before exposing an item in scan results."""
        expanded = os.path.abspath(os.path.expanduser(raw_path))
        real_path = os.path.realpath(expanded)

        if scope == "app_uninstall":
            if os.path.islink(expanded):
                return ValidationResult(False, raw_path, real_path, "符号链接或系统应用受保护，禁止卸载")
            if self.is_allowed_top_level_app_bundle(real_path):
                if _norm_str(real_path) in self.storage.get_exclusion_norm_paths():
                    return ValidationResult(False, raw_path, real_path, "已在永久排除列表中")
                prot_err = self.is_protected_app_bundle(raw_path, real_path)
                if prot_err:
                    return ValidationResult(False, raw_path, real_path, prot_err)
                running_app = self.detect_running_app_bundle(raw_path, real_path)
                return ValidationResult(True, raw_path, real_path, None, running_app=running_app)

        sym_err = self._check_symlink_escape(raw_path, real_path)
        if sym_err:
            return ValidationResult(False, raw_path, real_path, sym_err)

        allow_ext = scope in ("manual_space", "manual_duplicate")
        abs_err = self._is_absolute_forbidden(real_path, allow_external_volume=allow_ext)
        if abs_err:
            return ValidationResult(False, raw_path, real_path, abs_err)

        klear_err = self.is_klear_self_path(real_path)
        if klear_err:
            return ValidationResult(False, raw_path, real_path, klear_err)

        excl_norms = self.storage.get_exclusion_norm_paths()
        if excl_norms:
            real_norm = _norm_str(real_path)
            if any(
                real_norm == ex or real_norm.startswith(ex.rstrip("/") + "/")
                for ex in excl_norms
            ):
                return ValidationResult(False, raw_path, real_path, "已在永久排除列表中")

        browser_err = self.is_browser_state_protected(real_path)
        if browser_err:
            return ValidationResult(False, raw_path, real_path, browser_err)

        proxy_err = self.is_proxy_protected(real_path, scope=scope)
        if proxy_err:
            return ValidationResult(False, raw_path, real_path, proxy_err)

        high_risk_err = self.is_high_risk_protected(real_path, scope=scope)
        if high_risk_err:
            return ValidationResult(False, raw_path, real_path, high_risk_err)

        chat_err = self.is_chat_core_protected(real_path, scope=scope)
        if chat_err:
            return ValidationResult(False, raw_path, real_path, chat_err)

        if scope in ("auto_cleanup", "leftover_cleanup"):
            rel_ro = self._rel_to_home(real_path)
            if rel_ro is not None:
                rel_ro_low = rel_ro.replace("\\", "/").lower()
                for ro_prefix in READONLY_NOTICE_PROTECTED_RELS:
                    ro_low = ro_prefix.lower()
                    if rel_ro_low == ro_low or rel_ro_low.startswith(ro_low + "/"):
                        return ValidationResult(
                            False,
                            raw_path,
                            real_path,
                            "iOS 本地备份或 Xcode 归档受只读提示保护，不纳入自动清理，请在访达或系统设置中手动管理",
                        )

        scope_err = self._validate_scope(real_path, scope)
        if scope_err:
            return ValidationResult(False, raw_path, real_path, scope_err)

        running_app = self.detect_running_app_for_path(real_path)
        return ValidationResult(True, raw_path, real_path, None, running_app=running_app)

    def validate_for_trash(self, raw_path: str, scope: ScanScope = "auto_cleanup") -> ValidationResult:
        """Second realpath check right before moving to macOS Trash (defends against TOCTOU)."""
        scan_check = self.validate_for_scan(raw_path, scope=scope)
        if not scan_check.allowed:
            return scan_check

        real_path = scan_check.real_path
        if not os.path.exists(real_path):
            return ValidationResult(False, raw_path, real_path, "目标文件或目录已不存在")

        if scope == "app_uninstall" and scan_check.running_app:
            return ValidationResult(
                False,
                raw_path,
                real_path,
                f"软件「{scan_check.running_app}」正在运行，请先退出软件后再卸载",
                running_app=scan_check.running_app,
            )

        # For manual_space / manual_duplicate on a directory, also make sure it doesn't contain proxy/browser protected subitems
        p_real = Path(real_path)
        is_top_app_uninstall = scope == "app_uninstall" and self.is_allowed_top_level_app_bundle(real_path)
        if safe_stat_status(p_real) == "dir" and not is_top_app_uninstall:
            for child_prot in self._scan_protected_descendants(p_real, scope=scope):
                return ValidationResult(
                    False,
                    raw_path,
                    real_path,
                    f"目录内包含受保护子项（{child_prot}），已整项拦截",
                )

        occ_err = self.check_occupancy(real_path, scope=scope)
        if occ_err:
            return ValidationResult(
                False,
                raw_path,
                real_path,
                occ_err,
                running_app=scan_check.running_app,
            )

        return scan_check

    def register_duplicate_groups(self, groups: list[list[str]], mode: str = "exact") -> None:
        """Index latest scanned duplicate groups by normalized realpath per mode to enforce keep-at-least-1."""
        index: dict[str, list[set[str]]] = {}
        norm_to_real: dict[str, str] = {}
        for grp in groups:
            norm_map: set[str] = set()
            for p in grp:
                np = normalize_macos_path(p)
                norm_map.add(np)
                norm_to_real.setdefault(np, os.path.realpath(os.path.expanduser(p)))
            if len(norm_map) < 2:
                continue
            for np in norm_map:
                index.setdefault(np, []).append(norm_map)
        with self._dup_lock:
            self._duplicate_groups_by_mode[mode] = index
            self._duplicate_norm_to_real_by_mode[mode] = norm_to_real

    def validate_for_thumbnail(self, raw_path: str) -> ValidationResult:
        """Strictly validate a local image path before serving thumbnail preview."""
        expanded = os.path.abspath(os.path.expanduser(raw_path))
        real_path = os.path.realpath(expanded)

        sym_err = self._check_symlink_escape(raw_path, real_path)
        if sym_err:
            return ValidationResult(False, raw_path, real_path, sym_err)

        abs_err = self._is_absolute_forbidden(real_path, allow_external_volume=True)
        if abs_err:
            return ValidationResult(False, raw_path, real_path, abs_err)

        browser_err = self.is_browser_state_protected(real_path)
        if browser_err:
            return ValidationResult(False, raw_path, real_path, browser_err)

        proxy_err = self.is_proxy_protected(real_path, scope="manual_space")
        if proxy_err:
            return ValidationResult(False, raw_path, real_path, proxy_err)

        high_risk_err = self.is_high_risk_protected(real_path, scope="manual_space")
        if high_risk_err:
            return ValidationResult(False, raw_path, real_path, high_risk_err)

        p = Path(real_path)
        if not p.is_file():
            return ValidationResult(False, raw_path, real_path, "预览目标不是有效文件")
        if p.suffix.lower() not in THUMBNAIL_ALLOWED_EXTS:
            return ValidationResult(False, raw_path, real_path, "仅支持预览常见图片缩略图")
        try:
            if p.stat(follow_symlinks=False).st_size > MAX_THUMBNAIL_BYTES:
                return ValidationResult(False, raw_path, real_path, "图片体积超过预览上限 (30 MB)")
        except OSError:
            return ValidationResult(False, raw_path, real_path, "无法读取图片文件")

        return ValidationResult(True, raw_path, real_path)

    def _scan_protected_descendants(
        self,
        root_dir: Path,
        max_depth: int = 8,
        scope: ScanScope = "manual_space",
        max_entries: int = 12000,
    ) -> Iterable[str]:
        """Check nested descendants before trashing to protect .git, VMs, proxies, browsers, chats, and exclusions."""
        excl_norms = self.storage.get_exclusion_norm_paths()
        queue: deque[tuple[Path, int]] = deque([(root_dir, 0)])
        visited = 0
        while queue:
            cur, depth = queue.popleft()
            if depth > max_depth or visited >= max_entries:
                continue
            try:
                with os.scandir(cur) as it:
                    for entry in it:
                        visited += 1
                        if visited > max_entries:
                            return
                        try:
                            if entry.is_symlink():
                                target = os.path.realpath(entry.path)
                                if scope == "dev_artifact_cleanup":
                                    # Trashing a venv/node_modules only moves the symlink itself, not host interpreters;
                                    # only guard symlinks pointing inside sensitive HOME subdirs (e.g. ~/.ssh).
                                    if self._is_under(target, str(self.home_dir)) and self._is_absolute_forbidden(target):
                                        yield entry.name
                                else:
                                    allow_ext = scope in ("manual_space", "manual_duplicate")
                                    if self._is_absolute_forbidden(target, allow_external_volume=allow_ext):
                                        yield entry.name
                                continue
                            e_real = os.path.realpath(entry.path)
                            if excl_norms:
                                e_norm = _norm_str(e_real)
                                if any(e_norm == ex or e_norm.startswith(ex.rstrip("/") + "/") for ex in excl_norms):
                                    yield entry.name
                            if self.is_klear_self_path(e_real):
                                yield entry.name
                            if self.is_high_risk_protected(e_real, scope=scope):
                                yield entry.name
                            if self.is_proxy_protected(e_real, scope="manual_space"):
                                yield entry.name
                            if self.is_browser_state_protected(e_real):
                                yield entry.name
                            if scope != "app_uninstall" and self.is_chat_core_protected(e_real, scope=scope):
                                yield entry.name
                            if entry.is_dir(follow_symlinks=False) and depth < max_depth:
                                queue.append((Path(entry.path), depth + 1))
                        except OSError:
                            continue
            except OSError:
                continue

    def can_restore_original_path(self, original_path: str | None) -> bool:
        """Return True iff original_path passes safe_restore destination policy (excludes LaunchAgents, shell rc)."""
        if not original_path:
            return False
        expanded_dest = os.path.abspath(os.path.expanduser(str(original_path)))
        dest_path = Path(expanded_dest)
        if dest_path.name.lower() in SHELL_STARTUP_FILENAMES:
            return False
        parent_dir = dest_path.parent
        probe_cur = parent_dir
        try:
            while safe_stat_status(probe_cur) == "missing" and probe_cur != probe_cur.parent:
                probe_cur = probe_cur.parent
            real_existing_parent = os.path.realpath(probe_cur)
            rel_parts = (
                dest_path.relative_to(probe_cur).parts
                if self._is_under(str(dest_path), str(probe_cur))
                else ()
            )
            resolved_dest = (
                os.path.normpath(os.path.join(real_existing_parent, *rel_parts))
                if rel_parts
                else os.path.normpath(expanded_dest)
            )
        except OSError:
            resolved_dest = os.path.normpath(expanded_dest)
        dest_norm = _norm_str(resolved_dest)
        for forb_norm in self.restore_forbidden_norms:
            if self._is_under(dest_norm, forb_norm):
                return False
        return True

    @staticmethod
    def _cocoa_trash_item(real_path: Path) -> tuple[bool, str | None]:
        """Atomically move item to macOS Trash via NSFileManager and return exact resulting trash POSIX path."""
        try:
            import Foundation
        except Exception:
            return False, None
        try:
            url = Foundation.NSURL.fileURLWithPath_(str(real_path))
            fm = Foundation.NSFileManager.defaultManager()
            ok, resulting_url, _err = fm.trashItemAtURL_resultingItemURL_error_(url, None, None)
            if ok:
                res_p = resulting_url.path() if resulting_url is not None else None
                if res_p:
                    return True, os.path.realpath(str(res_p))
                return True, None
        except Exception:
            return False, None
        return False, None

    def safe_trash(
        self,
        paths: list[str],
        scope: ScanScope = "auto_cleanup",
        duplicate_groups: list[list[str]] | None = None,
    ) -> TrashResponse:
        """Move validated paths to macOS Trash via send2trash under lock & inode verification."""
        results: list[TrashItemResult] = []
        trashed_count = 0
        blocked_count = 0
        error_count = 0
        reclaimed_bytes = 0
        trashed_records: list[dict[str, Any]] = []
        trashed_norm_paths: set[str] = set()

        explicit_group_index: dict[str, list[set[str]]] = {}
        explicit_norm_to_real: dict[str, str] = {}
        if scope == "manual_duplicate" and duplicate_groups:
            for grp in duplicate_groups:
                norm_set: set[str] = set()
                for p in grp:
                    np = normalize_macos_path(p)
                    norm_set.add(np)
                    explicit_norm_to_real.setdefault(np, os.path.realpath(os.path.expanduser(p)))
                if len(norm_set) >= 2:
                    for np in norm_set:
                        explicit_group_index.setdefault(np, []).append(norm_set)

        with self._trash_lock:
            with self._dup_lock:
                registered_indices = [idx_map for idx_map in self._duplicate_groups_by_mode.values()]
                merged_norm_to_real = dict(explicit_norm_to_real)
                for n2r in self._duplicate_norm_to_real_by_mode.values():
                    merged_norm_to_real.update(n2r)

            for raw_path in paths:
                check = self.validate_for_trash(raw_path, scope=scope)
                if not check.allowed:
                    blocked_count += 1
                    results.append(
                        TrashItemResult(
                            path=raw_path,
                            real_path=check.real_path,
                            status="blocked",
                            size_bytes=0,
                            reason=check.reason,
                        )
                    )
                    continue

                check_norm = _norm_str(check.real_path)
                if scope == "manual_duplicate":
                    candidate_groups = list(explicit_group_index.get(check_norm, []))
                    for reg_idx in registered_indices:
                        candidate_groups.extend(reg_idx.get(check_norm, []))
                    would_delete_last = False
                    for grp_norms in candidate_groups:
                        surviving = [
                            m
                            for m in grp_norms
                            if m != check_norm
                            and m not in trashed_norm_paths
                            and os.path.exists(merged_norm_to_real.get(m, m))
                        ]
                        if len(surviving) == 0:
                            would_delete_last = True
                            break
                    if would_delete_last:
                        blocked_count += 1
                        results.append(
                            TrashItemResult(
                                path=raw_path,
                                real_path=check.real_path,
                                status="blocked",
                                size_bytes=0,
                                reason="每组重复文件至少保留 1 份，已自动拦截最后 1 个副本防误删",
                            )
                        )
                        continue

                real_p = Path(check.real_path)
                try:
                    orig_st = os.lstat(real_p)
                    orig_dev_ino: tuple[int, int] | None = (orig_st.st_dev, orig_st.st_ino)
                    if stat.S_ISREG(orig_st.st_mode):
                        item_size = get_file_disk_usage(orig_st)[0]
                    elif stat.S_ISDIR(orig_st.st_mode):
                        item_size = batch_du_size_bytes([real_p], timeout=3.0).get(str(real_p), 0)
                    else:
                        item_size = 0
                except OSError:
                    orig_dev_ino = None
                    item_size = get_path_size_bytes(real_p)

                trash_dir = self.home_dir / ".Trash"
                trash_status = safe_stat_status(trash_dir)
                before_trash_names: set[str] = set()
                trash_perm_error = trash_status == "permission_denied"
                cocoa_enabled = self._trash_fn is send2trash and sys.platform == "darwin"
                if not cocoa_enabled and trash_status == "dir":
                    try:
                        before_trash_names = set(os.listdir(trash_dir))
                    except PermissionError:
                        trash_perm_error = True
                        before_trash_names = set()
                    except OSError:
                        before_trash_names = set()
                try:
                    if scope == "launch_agent_cleanup":
                        self._bootout_launch_agent(str(real_p))

                    recorded_trash_path: str | None = None
                    trashed_via_cocoa = False
                    if cocoa_enabled:
                        cocoa_ok, cocoa_res_path = self._cocoa_trash_item(real_p)
                        if cocoa_ok:
                            trashed_via_cocoa = True
                            if cocoa_res_path and safe_stat_status(cocoa_res_path) not in ("missing", "permission_denied"):
                                recorded_trash_path = cocoa_res_path
                                trash_perm_error = False

                    if not trashed_via_cocoa:
                        if trash_status == "dir" and not trash_perm_error and not before_trash_names:
                            try:
                                before_trash_names = set(os.listdir(trash_dir))
                            except PermissionError:
                                trash_perm_error = True
                            except OSError:
                                pass
                        self._trash_fn(str(real_p))

                    is_ext_vol_item = self.resolve_external_volume_root(str(real_p)) is not None

                    if (
                        not is_ext_vol_item
                        and recorded_trash_path is None
                        and safe_stat_status(trash_dir) == "dir"
                        and orig_dev_ino is not None
                        and not trash_perm_error
                    ):
                        try:
                            after_trash_names = set(os.listdir(trash_dir))
                            added_names = sorted(after_trash_names - before_trash_names)
                            candidates = added_names if added_names else []
                            if real_p.name in after_trash_names and real_p.name not in candidates:
                                candidates.append(real_p.name)
                            for cand_name in candidates:
                                cand_path = trash_dir / cand_name
                                try:
                                    cand_st = os.lstat(cand_path)
                                    if (cand_st.st_dev, cand_st.st_ino) == orig_dev_ino:
                                        recorded_trash_path = os.path.realpath(cand_path)
                                        break
                                except OSError:
                                    continue
                        except PermissionError:
                            trash_perm_error = True
                            recorded_trash_path = None
                        except OSError:
                            recorded_trash_path = None

                    if (
                        not is_ext_vol_item
                        and trash_perm_error
                        and recorded_trash_path is None
                        and cocoa_enabled
                    ):
                        probed = self._probe_finder_trash_path(real_p.name)
                        if probed and orig_dev_ino is not None:
                            try:
                                probed_st = os.lstat(probed)
                                if (probed_st.st_dev, probed_st.st_ino) == orig_dev_ino:
                                    recorded_trash_path = os.path.realpath(probed)
                                    trash_perm_error = False
                            except OSError:
                                recorded_trash_path = None

                    if is_ext_vol_item:
                        recorded_trash_path = None
                        restore_avail = False
                        item_needs_fda = False
                        trash_reason = "已安全移入外接盘废纸篓（可在访达废纸篓中放回）"
                    else:
                        policy_can_restore = self.can_restore_original_path(str(real_p))
                        restore_avail = bool(recorded_trash_path) and not trash_perm_error and policy_can_restore
                        item_needs_fda = bool(trash_perm_error and not recorded_trash_path and policy_can_restore)
                        trash_reason = (
                            "已安全移入废纸篓"
                            if not item_needs_fda
                            else "已移入废纸篓（未授完全磁盘访问权限，暂无法自动回执还原路径）"
                        )

                    trashed_count += 1
                    reclaimed_bytes += item_size
                    trashed_norm_paths.add(check_norm)
                    rec_item_id = uuid.uuid4().hex[:12]
                    results.append(
                        TrashItemResult(
                            path=raw_path,
                            real_path=str(real_p),
                            status="trashed",
                            size_bytes=item_size,
                            reason=trash_reason,
                            item_id=rec_item_id,
                            trash_path=recorded_trash_path,
                            restore_available=restore_avail,
                            needs_fda=item_needs_fda,
                        )
                    )
                    trashed_records.append(
                        {
                            "item_id": rec_item_id,
                            "name": real_p.name,
                            "path": str(real_p),
                            "original_path": str(real_p),
                            "trash_path": recorded_trash_path,
                            "restore_available": restore_avail,
                            "needs_fda": item_needs_fda,
                            "restored": False,
                            "size_bytes": item_size,
                            "size_human": format_bytes(item_size),
                        }
                    )
                except Exception:  # pragma: no cover - defensive fallback
                    error_count += 1
                    err_msg = (
                        "该软件需要管理员权限，请在访达的应用程序中拖入废纸篓，再回到此处清理关联数据"
                        if scope == "app_uninstall" and real_p.suffix.lower() == ".app"
                        else "移入废纸篓时遇到系统占用或权限限制，请先在访达中检查后再试"
                    )
                    results.append(
                        TrashItemResult(
                            path=raw_path,
                            real_path=str(real_p),
                            status="error",
                            size_bytes=0,
                            reason=err_msg,
                        )
                    )

        ts = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
        receipt_id = uuid.uuid4().hex[:10]

        if trashed_count > 0:
            self.storage.append_history(
                {
                    "receipt_id": receipt_id,
                    "timestamp": ts,
                    "scope": scope,
                    "trashed_count": trashed_count,
                    "reclaimed_bytes": reclaimed_bytes,
                    "reclaimed_human": format_bytes(reclaimed_bytes),
                    "items": trashed_records,
                }
            )

        return TrashResponse(
            receipt_id=receipt_id,
            timestamp=ts,
            scope=scope,
            trashed_count=trashed_count,
            blocked_count=blocked_count,
            error_count=error_count,
            reclaimed_bytes=reclaimed_bytes,
            reclaimed_human=format_bytes(reclaimed_bytes),
            results=results,
        )

    def reveal_in_finder(self, raw_path: str) -> tuple[bool, str]:
        """Reveal a path in Finder using `open -R` after verifying it is under HOME, an allowed .app, or an external volume."""
        expanded = os.path.abspath(os.path.expanduser(raw_path))
        real_path = os.path.realpath(expanded)
        is_symlinked_app = (
            os.path.islink(expanded)
            and expanded.lower().endswith(".app")
            and os.path.isdir(real_path)
            and _norm_str(os.path.realpath(Path(expanded).parent)) in self.allowed_app_roots_norms
        )
        if not (
            self._is_under(real_path, str(self.home_dir))
            or self.is_allowed_top_level_app_bundle(real_path)
            or is_symlinked_app
            or self.is_allowed_space_path(real_path)
        ):
            return False, "仅允许在访达中定位当前用户目录、应用程序或外接磁盘内的安全路径"
        if not os.path.exists(expanded):
            return False, "目标文件或文件夹已不存在"
        try:
            subprocess.run(["open", "-R", expanded], check=True, timeout=5)
            return True, "已在访达中定位"
        except Exception:
            return False, "打开访达失败，请手动前往该目录查看"

    def is_valid_trash_entry(self, raw_trash_path: str | None) -> tuple[bool, str]:
        """Verify that raw_trash_path resolves strictly inside the user's ~/.Trash directory and exists."""
        if not raw_trash_path:
            return False, "缺少废纸篓内路径记录"
        expanded = os.path.abspath(os.path.expanduser(raw_trash_path))
        if os.path.islink(expanded):
            return False, "废纸篓内记录为符号链接，已拒绝还原"
        trash_root = os.path.realpath(self.home_dir / ".Trash")
        real_trash = os.path.realpath(expanded)
        if not self._is_strictly_under(real_trash, trash_root):
            return False, "仅允许从当前用户废纸篓 (.Trash) 目录内还原文件"
        try:
            os.lstat(real_trash)
        except PermissionError:
            return False, "NEED_FDA:读取废纸篓需要「完全磁盘访问权限」，请前往系统设置授权后重启 Klear"
        except OSError:
            return False, "文件已不在废纸篓中（可能已被手动清空或此前已还原）"
        return True, real_trash

    def safe_restore(
        self,
        receipt_id: str | None = None,
        item_id: str | None = None,
        item_index: int | None = None,
        trash_path: str | None = None,
        original_path: str | None = None,
    ) -> dict[str, Any]:
        """Restore strictly by server-side cleanup receipt record without overwriting or sensitive path writes."""
        if not receipt_id:
            return {"success": False, "reason": "缺少有效的清理回执编号，已拒绝还原"}

        with self._trash_lock:
            matched = self.storage.find_history_item(
                receipt_id=receipt_id,
                item_id=item_id,
                item_index=item_index,
                trash_path=trash_path,
                original_path=original_path,
            )
            if matched is None:
                return {"success": False, "reason": "未在服务端清理回执中找到对应记录，已拦截越权还原"}

            _rec, stored_item = matched
            if stored_item.get("restored"):
                return {"success": False, "reason": "该文件此前已完成还原"}

            stored_trash = stored_item.get("trash_path")
            stored_orig = stored_item.get("original_path") or stored_item.get("path")
            if not stored_trash or not stored_orig:
                return {"success": False, "reason": "该回执缺少完整的废纸篓路径映射，请在访达废纸篓中手动放回"}

            # Reject if caller attempted to override stored paths with a mismatched target
            if trash_path and normalize_macos_path(trash_path) != normalize_macos_path(stored_trash):
                return {"success": False, "reason": "传入的废纸篓路径与服务端回执不一致，已拦截"}
            if original_path and _norm_str(os.path.abspath(os.path.expanduser(original_path))) != _norm_str(
                os.path.abspath(os.path.expanduser(stored_orig))
            ):
                return {"success": False, "reason": "传入的还原目标路径与服务端回执不一致，已拦截"}

            ok_trash, trash_or_err = self.is_valid_trash_entry(stored_trash)
            if not ok_trash:
                return {"success": False, "reason": trash_or_err}
            real_trash = trash_or_err

            expanded_dest = os.path.abspath(os.path.expanduser(stored_orig))
            if os.path.islink(expanded_dest) or os.path.exists(expanded_dest):
                return {
                    "success": False,
                    "reason": "原位置已存在同名文件或文件夹，为防止误覆盖已拦截本次还原",
                }

            dest_path = Path(expanded_dest)
            parent_dir = dest_path.parent
            probe_cur = parent_dir
            while not probe_cur.exists() and probe_cur != probe_cur.parent:
                probe_cur = probe_cur.parent
            real_existing_parent = os.path.realpath(probe_cur)
            rel_parts = dest_path.relative_to(probe_cur).parts if self._is_under(str(dest_path), str(probe_cur)) else ()
            resolved_dest = os.path.normpath(os.path.join(real_existing_parent, *rel_parts)) if rel_parts else os.path.normpath(expanded_dest)

            sym_err = self._check_symlink_escape(str(parent_dir), str(real_existing_parent))
            if sym_err:
                return {"success": False, "reason": sym_err}

            dest_norm = _norm_str(resolved_dest)
            # Never restore into sensitive directories, LaunchAgents, or shell startup scripts
            if dest_path.name.lower() in SHELL_STARTUP_FILENAMES:
                return {"success": False, "reason": "禁止还原至终端启动配置文件，请人工检查"}
            for forb_norm in self.restore_forbidden_norms:
                if self._is_under(dest_norm, forb_norm):
                    return {"success": False, "reason": "目标还原位置属于系统隐私或后台自启受限目录，已拦截"}

            is_in_home = (
                self._is_strictly_under(resolved_dest, str(self.home_dir))
                and dest_norm not in self.core_root_norms
            )
            is_top_app = (
                dest_path.suffix.lower() == ".app"
                and _norm_str(os.path.realpath(parent_dir)) in self.allowed_app_roots_norms
            )
            if not (is_in_home or is_top_app):
                return {"success": False, "reason": "目标还原位置不在允许的安全根目录内"}

            # Guard against cross-volume partial move failures
            try:
                trash_st = os.lstat(real_trash)
                parent_st = os.stat(real_existing_parent)
                if trash_st.st_dev != parent_st.st_dev:
                    need_bytes = get_path_size_bytes(Path(real_trash)) + 16 * 1024 * 1024
                    if shutil.disk_usage(real_existing_parent).free < need_bytes:
                        return {"success": False, "reason": "目标磁盘可用空间不足，无法安全跨卷还原"}
            except OSError:
                pass

            try:
                parent_dir.mkdir(parents=True, exist_ok=True)
                shutil.move(real_trash, expanded_dest)
                self.storage.mark_history_item_restored(
                    receipt_id,
                    real_trash,
                    stored_orig,
                    item_id=stored_item.get("item_id"),
                )
                return {
                    "success": True,
                    "restored_path": expanded_dest,
                    "message": "已安全还原至原位置",
                }
            except OSError as exc:
                return {"success": False, "reason": f"还原文件时系统拒绝或磁盘空间不足：{exc}"}

    def open_trash_in_finder(self) -> tuple[bool, str]:
        """Open user's macOS Trash folder in Finder."""
        trash_dir = self.home_dir / ".Trash"
        status = safe_stat_status(trash_dir)
        target = str(trash_dir) if status == "dir" else str(self.home_dir)
        try:
            subprocess.run(["open", target], check=False, timeout=5)
            return True, "已在访达中打开废纸篓"
        except Exception:
            return False, "无法打开废纸篓，请点击屏幕右下角废纸篓图标查看"

    def validate_for_quicklook(self, raw_path: str) -> ValidationResult:
        """Strictly validate a user file for read-only native Quick Look preview."""
        if not raw_path or not str(raw_path).strip():
            return ValidationResult(False, raw_path, "", "缺少要预览的文件路径")

        expanded = os.path.abspath(os.path.expanduser(str(raw_path)))
        if os.path.islink(expanded):
            return ValidationResult(False, raw_path, expanded, "符号链接受保护，禁止预览")

        real_path = os.path.realpath(expanded)
        sym_err = self._check_symlink_escape(expanded, real_path)
        if sym_err:
            return ValidationResult(False, raw_path, real_path, sym_err)

        if not (
            self._is_strictly_under(real_path, str(self.home_dir))
            or self.resolve_external_volume_root(real_path) is not None
        ):
            return ValidationResult(False, raw_path, real_path, "仅允许预览当前用户目录或外接磁盘内的普通文件")

        abs_err = self._is_absolute_forbidden(real_path, allow_external_volume=True)
        if abs_err:
            return ValidationResult(False, raw_path, real_path, abs_err)

        p = Path(real_path)
        if p.name.lower() in SHELL_STARTUP_FILENAMES:
            return ValidationResult(False, raw_path, real_path, "终端启动配置文件受保护，禁止预览")

        browser_err = self.is_browser_state_protected(real_path)
        if browser_err:
            return ValidationResult(False, raw_path, real_path, browser_err)

        proxy_err = self.is_proxy_protected(real_path, scope="manual_space")
        if proxy_err:
            return ValidationResult(False, raw_path, real_path, proxy_err)

        if not p.is_file():
            return ValidationResult(False, raw_path, real_path, "仅支持预览已存在的普通文件")

        try:
            st = os.lstat(real_path)
            # SF_DATALESS (0x40000000) indicates APFS cloud-only placeholder (iCloud / OneDrive)
            if int(getattr(st, "st_flags", 0)) & 0x40000000:
                return ValidationResult(False, raw_path, real_path, "该文件仅存储在云端，请在访达下载后再预览")
        except OSError:
            pass

        return ValidationResult(True, raw_path, real_path)

    def close_quicklook(self) -> None:
        """Terminate any Quick Look child process launched by this SafetyGuard."""
        with self._ql_lock:
            prev = self._ql_proc
            self._ql_proc = None
            if prev is not None and prev.poll() is None:
                try:
                    prev.terminate()
                    prev.wait(timeout=0.3)
                except Exception:
                    try:
                        prev.kill()
                    except Exception:
                        pass

    def quicklook_path(self, raw_path: str) -> tuple[bool, str]:
        """Launch non-blocking macOS Quick Look (`qlmanage -p`), closing any prior instance first."""
        chk = self.validate_for_quicklook(raw_path)
        if not chk.allowed:
            return False, chk.reason or "不支持预览该路径"

        ql_bin = "/usr/bin/qlmanage"
        if not os.path.exists(ql_bin):
            ql_bin = "qlmanage"

        self.close_quicklook()
        with self._ql_lock:
            try:
                self._ql_proc = subprocess.Popen(
                    [ql_bin, "-p", chk.real_path],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    start_new_session=True,
                )
                return True, "已呼出系统快速预览"
            except Exception:
                return False, "未能打开系统快速预览"

    @staticmethod
    def _probe_finder_trash_path(item_name: str) -> str | None:
        """Best-effort Finder query for trashed POSIX path when ~/.Trash hits TCC PermissionError."""
        if not item_name or sys.platform != "darwin":
            return None
        script = "\n".join(
            [
                "on run argv",
                "set targetName to item 1 of argv",
                'tell application "Finder"',
                "set hits to (every item of trash whose name is targetName)",
                "if (count of hits) is 0 then return \"\"",
                "return POSIX path of (last item of hits as alias)",
                "end tell",
                "end run",
            ]
        )
        try:
            proc = subprocess.run(
                ["osascript", "-e", script, "--", item_name],
                capture_output=True,
                text=True,
                timeout=2.0,
                check=False,
            )
            out = (proc.stdout or "").strip()
            if proc.returncode == 0 and out.startswith("/"):
                return out.rstrip("/") or out
        except Exception:
            pass
        return None

    def inspect_trash_top_items(self, limit: int = 30) -> dict[str, Any]:
        """Inspect ~/.Trash Top N entries with server-receipt matching (P0-3 compliant, strictly read-only)."""
        trash_dir = self.home_dir / ".Trash"
        t_status = safe_stat_status(trash_dir)
        if t_status == "permission_denied":
            return {
                "total_bytes": 0,
                "total_human": "0 B",
                "total_count": 0,
                "items": [],
                "needs_fda": True,
            }
        if t_status != "dir":
            return {
                "total_bytes": 0,
                "total_human": "0 B",
                "total_count": 0,
                "items": [],
                "needs_fda": False,
            }

        # Map active server-side receipts keyed by normalized trash_path
        receipt_map: dict[str, tuple[str, dict[str, Any], int, str]] = {}
        for rec in self.storage.get_history(limit=200):
            rec_id = str(rec.get("receipt_id") or "")
            rec_ts = str(rec.get("timestamp") or "")
            for idx, it in enumerate(rec.get("items") or []):
                if it.get("restored"):
                    continue
                t_path = it.get("trash_path")
                if not t_path:
                    continue
                norm_t = normalize_macos_path(t_path)
                if norm_t not in receipt_map:
                    receipt_map[norm_t] = (rec_id, it, idx, rec_ts)

        raw_entries: list[tuple[str, Path, bool, float]] = []
        try:
            with os.scandir(trash_dir) as it:
                for entry in it:
                    if entry.is_symlink():
                        continue
                    if entry.name.lower() in (".ds_store", ".localized"):
                        continue
                    p = Path(entry.path)
                    try:
                        st = entry.stat(follow_symlinks=False)
                        mtime = float(st.st_mtime)
                        is_dir = entry.is_dir(follow_symlinks=False)
                    except OSError:
                        continue
                    raw_entries.append((entry.name, p, is_dir, mtime))
        except PermissionError:
            return {
                "total_bytes": 0,
                "total_human": "0 B",
                "total_count": 0,
                "items": [],
                "needs_fda": True,
            }
        except OSError:
            pass

        if not raw_entries:
            return {
                "total_bytes": 0,
                "total_human": "0 B",
                "total_count": 0,
                "items": [],
                "needs_fda": False,
            }

        size_map = batch_du_size_bytes(
            [p for _, p, _, _ in raw_entries],
            timeout=5.0,
            max_workers=4,
            chunk_size=16,
        )

        rows: list[dict[str, Any]] = []
        total_bytes = 0
        for name, p, is_dir, mtime in raw_entries:
            sz = max(0, int(size_map.get(str(p), 0)))
            total_bytes += sz
            real_p = os.path.realpath(p)
            norm_p = normalize_macos_path(real_p)
            matched = receipt_map.get(norm_p)
            can_restore = False
            rec_id: str | None = None
            item_id: str | None = None
            item_idx: int | None = None
            orig_path: str | None = None
            source = "external"

            if matched is not None and self.is_valid_trash_entry(real_p)[0]:
                rec_id, stored_it, idx_val, _rec_ts = matched
                orig_cand = stored_it.get("original_path") or stored_it.get("path")
                if orig_cand and self.can_restore_original_path(str(orig_cand)):
                    can_restore = True
                    source = "klear"
                    item_id = stored_it.get("item_id")
                    item_idx = idx_val
                    orig_path = str(orig_cand)
                elif orig_cand:
                    source = "klear"
                    item_id = stored_it.get("item_id")
                    item_idx = idx_val
                    orig_path = str(orig_cand)

            rows.append(
                {
                    "name": name,
                    "trash_path": real_p,
                    "is_dir": is_dir,
                    "size_bytes": sz,
                    "size_human": format_bytes(sz),
                    "trashed_at": datetime.fromtimestamp(mtime, timezone.utc).astimezone().isoformat(timespec="seconds"),
                    "source": source,
                    "can_restore": can_restore,
                    "receipt_id": rec_id,
                    "item_id": item_id,
                    "item_index": item_idx,
                    "original_path": orig_path,
                }
            )

        rows.sort(key=lambda r: r["size_bytes"], reverse=True)
        top_rows = rows[: max(1, int(limit))]
        denom = max(1, total_bytes)
        for r in top_rows:
            r["percent"] = round((r["size_bytes"] / denom) * 100.0, 1) if total_bytes > 0 else 0.0

        return {
            "total_bytes": total_bytes,
            "total_human": format_bytes(total_bytes),
            "total_count": len(rows),
            "items": top_rows,
            "needs_fda": False,
        }

    def expand_home_path(self, raw_path: str) -> str:
        """Expand leading `~` anchored to `self.home_dir` rather than ambient process HOME."""
        s = str(raw_path or "").strip()
        if s == "~":
            return str(self.home_dir)
        if s.startswith("~/"):
            return os.path.abspath(os.path.join(str(self.home_dir), s[2:]))
        return os.path.abspath(os.path.expanduser(s))

    def validate_pinned_space_dir(self, raw_path: str) -> tuple[bool, str]:
        """Validate a user-pinned quick directory for Space Lens (under HOME, existing dir, non-sensitive)."""
        if not raw_path or not isinstance(raw_path, str):
            return False, "目录路径不能为空"
        s = raw_path.strip()
        if not s or len(s) > 512:
            return False, "目录路径无效或过长"

        expanded = self.expand_home_path(s)
        if os.path.islink(expanded):
            return False, "禁止钉选符号链接目录"
        real_path = os.path.realpath(expanded)
        sym_err = self._check_symlink_escape(expanded, real_path)
        if sym_err:
            return False, sym_err

        if not self.is_allowed_space_path(real_path):
            return False, "仅支持钉选当前用户主目录或安全外接磁盘中的文件夹"

        abs_err = self._is_absolute_forbidden(real_path, allow_external_volume=True)
        if abs_err:
            return False, abs_err

        trash_real = os.path.realpath(self.home_dir / ".Trash")
        if self._is_under(real_path, trash_real):
            return False, "不支持钉选废纸篓目录"

        if not os.path.isdir(real_path):
            return False, f"目录不存在：{s}"

        return True, real_path
