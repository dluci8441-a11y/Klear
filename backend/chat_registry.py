"""Single source of truth for 8 mainstream macOS chat/collaboration apps & core DB iron-law rules.

Consumed jointly by `ChatAppScanner` (`backend/scanner_chat.py`) and `SafetyGuard`
(`backend/safety_guard.py`) so scan targets and deletion protections never drift.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .models import ScanScope

UNIVERSAL_CHAT_STORAGE_TIP = (
    "已对聊天数据库（SQLite/MMKV/LevelDB）、加密密钥与登录 Cookie 执行绝对死锁；仅整理纯缓存、日志及 30 天前单文件媒体（APFS 共享块实际释放空间可能略有浮动）"
)

CHAT_CORE_PROTECTED_EXTS: frozenset[str] = frozenset(
    {
        ".db",
        ".db-wal",
        ".db-shm",
        ".db-journal",
        ".sqlite",
        ".sqlite3",
        ".sqlite-wal",
        ".sqlite-shm",
        ".sqlite-journal",
        ".ldb",
        ".key",
        ".mmkv",
        ".crc",
    }
)

CHAT_CORE_PROTECTED_SEGMENTS: frozenset[str] = frozenset(
    {
        "db_storage",
        "nt_db",
        "leveldb",
        "database",
        "config",
        "account",
        "accounts",
        "accounts-metadata",
        "backup",
        "backups",
        "mmkv",
        "login",
        "cookies",
        "local storage",
        "indexeddb",
        "session storage",
        "login data",
        "web data",
        "history",
        "gcm store",
        "clientcertificates",
        "settings",
        "setting",
        "db-newkey-mark",
        "seed",
        "key",
        "keys",
    }
)

CHAT_CORE_PROTECTED_FILENAMES: frozenset[str] = frozenset(
    {
        "cookies",
        "cookies-journal",
        "history",
        "history-journal",
        "login data",
        "login data-journal",
        "login data for account",
        "login data for account-journal",
        "web data",
        "web data-journal",
        "account web data",
        "account web data-journal",
        "affiliation database",
        "affiliation database-journal",
        "dips",
        "dips-wal",
        "local state",
        "preferences",
        "secure preferences",
        "disk_cleanup_config",
        "db-newkey-mark",
        "last_version",
        "last_jssdk_version",
        "lark_version",
        "variations",
        "first run",
        "root-state.json",
        "settings.json",
        "key_datas",
        "usertag",
        "maps",
    }
)


@dataclass(frozen=True)
class ChatToolSpec:
    app_id: str
    display_name: str
    bundle_ids: tuple[str, ...]
    app_bundles: tuple[str, ...]
    process_hints: tuple[str, ...]
    data_roots: tuple[tuple[str, str], ...]
    cache_subpaths: tuple[tuple[str, tuple[str, ...], str, str], ...] = ()
    media_subpaths: tuple[tuple[str, tuple[str, ...], str], ...] = ()
    quit_aliases: tuple[str, ...] = ()
    storage_tip: str = UNIVERSAL_CHAT_STORAGE_TIP


CHAT_TOOL_SPECS: tuple[ChatToolSpec, ...] = (
    ChatToolSpec(
        app_id="wechat",
        display_name="微信",
        bundle_ids=("com.tencent.xinWeChat",),
        app_bundles=("WeChat.app", "微信.app"),
        process_hints=("wechat", "weixin", "微信"),
        data_roots=(
            ("wechat_v4", "Library/Containers/com.tencent.xinWeChat/Data"),
            ("wechat_legacy", "Library/Application Support/com.tencent.xinWeChat"),
        ),
        cache_subpaths=(
            ("wechat_v4", ("tmp",), "微信临时文件", "微信运行时产生的临时解压与媒体转码文件。"),
            ("wechat_v4", ("Library", "Caches"), "微信容器缓存", "微信内置浏览器、图片加载与更新下载临时缓存。"),
            ("wechat_v4", ("Library", "Logs"), "微信容器运行日志", "微信故障排查与运行过程日志，安全可删。"),
            (
                "wechat_v4",
                ("Documents", "xwechat_files", "all_users", "log"),
                "微信全局运行日志",
                "微信 4.x 客户端全局调试日志。",
            ),
        ),
        quit_aliases=("微信", "wechat", "weixin"),
    ),
    ChatToolSpec(
        app_id="wecom",
        display_name="企业微信",
        bundle_ids=("com.tencent.WeWorkMac",),
        app_bundles=("WeCom.app", "WXWork.app", "企业微信.app"),
        process_hints=("wework", "wecom", "wxwork", "企业微信"),
        data_roots=(("wecom", "Library/Containers/com.tencent.WeWorkMac/Data"),),
        cache_subpaths=(
            ("wecom", ("Library", "Caches"), "企业微信容器缓存", "企业微信内置工作台、图片浏览与升级下载缓存。"),
            ("wecom", ("tmp",), "企业微信临时文件", "企业微信运行过程中的临时解压与传输中转文件。"),
        ),
        quit_aliases=("企业微信", "wecom", "wework", "wxwork"),
    ),
    ChatToolSpec(
        app_id="feishu",
        display_name="飞书",
        bundle_ids=("com.electron.lark", "com.bytedance.feishu"),
        app_bundles=("Feishu.app", "Lark.app", "飞书.app"),
        process_hints=("lark", "feishu", "larkshell", "飞书"),
        data_roots=(("feishu", "Library/Application Support/LarkShell"),),
        cache_subpaths=(
            ("feishu", ("update", "update.noindex"), "飞书旧版本更新预备包", "飞书自动更新下载解压后的旧版升级临时应用包，绝不影响当前主程序。"),
            ("feishu", ("update", "update_downloading"), "飞书更新下载残留", "飞书后台下载更新包残留的临时文件。"),
            ("feishu", ("sdk_storage", "log"), "飞书运行与音视频日志", "含运行状态与音视频引擎诊断日志，绝不触碰聊天数据库。"),
            ("feishu", ("sandbox_runtime", ".cache"), "飞书插件沙盒包缓存", "小程序与工作台插件运行时包缓存，可随时按需重新拉取。"),
            ("feishu", ("CodeCache",), "飞书页面脚本编译缓存", "内置网页引擎脚本字节码缓存。"),
            ("feishu", ("GraphiteDawnCache",), "飞书图形引擎缓存", "图形着色器临时缓存。"),
            ("feishu", ("GrShaderCache",), "飞书图形渲染缓存", "图形渲染临时缓存。"),
            ("feishu", ("ShaderCache",), "飞书全局渲染缓存", "硬件图形渲染临时缓存。"),
            ("feishu", ("iron", "GraphiteDawnCache"), "飞书主界面图形缓存", "界面图形渲染临时缓存。"),
            ("feishu", ("iron", "GrShaderCache"), "飞书主界面着色缓存", "界面渲染临时缓存。"),
            ("feishu", ("iron", "ShaderCache"), "飞书主界面渲染缓存", "硬件渲染临时缓存。"),
        ),
        quit_aliases=("飞书", "feishu", "lark", "larkshell"),
    ),
    ChatToolSpec(
        app_id="dingtalk",
        display_name="钉钉",
        bundle_ids=("com.alibaba.DingTalkMac",),
        app_bundles=("DingTalk.app", "钉钉.app"),
        process_hints=("dingtalk", "dingtalkmac", "钉钉"),
        data_roots=(
            ("dingtalk_support", "Library/Application Support/DingTalkMac"),
            ("dingtalk_container", "Library/Containers/com.alibaba.DingTalkMac/Data"),
        ),
        cache_subpaths=(
            ("dingtalk_support", ("Cache",), "钉钉网络缓存", "钉钉内置工作台与消息网页资源缓存。"),
            ("dingtalk_support", ("Code Cache",), "钉钉脚本编译缓存", "钉钉客户端页面脚本字节码缓存。"),
            ("dingtalk_support", ("GPUCache",), "钉钉图形着色缓存", "客户端硬件图形渲染缓存。"),
            ("dingtalk_support", ("DawnGraphiteCache",), "钉钉图形引擎缓存", "图形着色器临时缓存。"),
            ("dingtalk_support", ("DawnWebGPUCache",), "钉钉 WebGPU 缓存", "图形计算临时缓存。"),
            ("dingtalk_support", ("tmp",), "钉钉临时文件", "钉钉运行过程中产生的临时交换文件。"),
            ("dingtalk_support", ("logs",), "钉钉运行日志", "客户端调试与运行日志，不影响聊天记录。"),
            ("dingtalk_container", ("Library", "Caches"), "钉钉容器缓存", "沙盒容器临时图片与网页资源缓存。"),
            ("dingtalk_container", ("tmp",), "钉钉容器临时文件", "沙盒容器临时中转文件。"),
            ("dingtalk_container", ("Library", "Application Support", "DingTalkMac", "Cache"), "钉钉容器网页缓存", "容器内置网页磁盘缓存。"),
            ("dingtalk_container", ("Library", "Application Support", "DingTalkMac", "Code Cache"), "钉钉容器脚本缓存", "容器脚本编译缓存。"),
            ("dingtalk_container", ("Library", "Application Support", "DingTalkMac", "GPUCache"), "钉钉容器图形缓存", "容器图形渲染缓存。"),
        ),
        quit_aliases=("钉钉", "dingtalk", "dingtalkmac"),
    ),
    ChatToolSpec(
        app_id="qq",
        display_name="QQ",
        bundle_ids=("com.tencent.qq",),
        app_bundles=("QQ.app",),
        process_hints=("qq", "ntqq", "com.tencent.qq"),
        data_roots=(("qq", "Library/Containers/com.tencent.qq/Data"),),
        cache_subpaths=(
            ("qq", ("Library", "Caches"), "QQ 容器缓存", "QQ 图片预加载、更新下载与网页缓存。"),
            ("qq", ("tmp",), "QQ 临时文件", "QQ 传输中转与临时解压文件。"),
        ),
        quit_aliases=("qq", "com.tencent.qq"),
    ),
    ChatToolSpec(
        app_id="telegram",
        display_name="Telegram",
        bundle_ids=("ru.keepcoder.Telegram", "org.telegram.desktop"),
        app_bundles=("Telegram.app", "Telegram Desktop.app"),
        process_hints=("telegram",),
        data_roots=(
            ("telegram_cache", "Library/Caches/ru.keepcoder.Telegram"),
            ("telegram_native", "Library/Group Containers/6N38VWS5BX.ru.keepcoder.Telegram"),
            ("telegram_desktop", "Library/Application Support/Telegram Desktop"),
        ),
        cache_subpaths=(
            ("telegram_cache", (), "Telegram 系统缓存", "Telegram 原生端系统图片、缩略图与网络临时缓存。"),
            ("telegram_desktop", ("tdata", "user_data"), "Telegram Desktop 媒体缓存", "Telegram Desktop 本地可重建媒体与语音缓存（绝不触碰密钥文件）。"),
        ),
        quit_aliases=("telegram",),
    ),
    ChatToolSpec(
        app_id="slack",
        display_name="Slack",
        bundle_ids=("com.tinyspeck.slackmacgap",),
        app_bundles=("Slack.app",),
        process_hints=("slack",),
        data_roots=(
            ("slack_support", "Library/Application Support/Slack"),
            ("slack_container", "Library/Containers/com.tinyspeck.slackmacgap/Data/Library/Application Support/Slack"),
        ),
        cache_subpaths=(
            ("slack_support", ("Cache",), "Slack 静态资源缓存", "Slack 工作区图片与静态资源磁盘缓存（绝不触碰 Cookies/Local Storage）。"),
            ("slack_support", ("Code Cache",), "Slack 脚本字节码缓存", "内置引擎脚本编译缓存。"),
            ("slack_support", ("GPUCache",), "Slack 图形缓存", "硬件加速渲染临时缓存。"),
            ("slack_support", ("DawnGraphiteCache",), "Slack 图形引擎缓存", "图形着色器临时缓存。"),
            ("slack_support", ("DawnWebGPUCache",), "Slack WebGPU 缓存", "图形计算临时缓存。"),
            ("slack_support", ("Service Worker", "CacheStorage"), "Slack Service Worker 缓存", "离线资源缓存，登录态完整保留。"),
            ("slack_support", ("Service Worker", "ScriptCache"), "Slack Service Worker 脚本缓存", "脚本编译缓存，可安全重建。"),
            ("slack_support", ("logs",), "Slack 运行日志", "客户端调试运行日志。"),
            ("slack_container", ("Cache",), "Slack 容器资源缓存", "App Store 版静态资源磁盘缓存。"),
            ("slack_container", ("Code Cache",), "Slack 容器脚本缓存", "App Store 版脚本编译缓存。"),
            ("slack_container", ("GPUCache",), "Slack 容器图形缓存", "App Store 版图形渲染缓存。"),
            ("slack_container", ("DawnGraphiteCache",), "Slack 容器图形引擎缓存", "图形着色器临时缓存。"),
            ("slack_container", ("DawnWebGPUCache",), "Slack 容器 WebGPU 缓存", "图形计算临时缓存。"),
            ("slack_container", ("Service Worker", "CacheStorage"), "Slack 容器 SW 缓存", "离线资源缓存。"),
            ("slack_container", ("Service Worker", "ScriptCache"), "Slack 容器 SW 脚本缓存", "脚本编译缓存。"),
            ("slack_container", ("logs",), "Slack 容器日志", "客户端运行日志。"),
        ),
        quit_aliases=("slack",),
    ),
    ChatToolSpec(
        app_id="discord",
        display_name="Discord",
        bundle_ids=("com.hnc.Discord",),
        app_bundles=("Discord.app",),
        process_hints=("discord",),
        data_roots=(("discord", "Library/Application Support/discord"),),
        cache_subpaths=(
            ("discord", ("Cache",), "Discord 媒体与资源缓存", "Discord 频道图片预览与静态资源缓存（绝不触碰登录 Token 与 LevelDB）。"),
            ("discord", ("Code Cache",), "Discord 脚本字节码缓存", "内置网页脚本编译缓存。"),
            ("discord", ("GPUCache",), "Discord 图形缓存", "客户端硬件图形渲染缓存。"),
            ("discord", ("DawnGraphiteCache",), "Discord 图形引擎缓存", "图形着色器临时缓存。"),
            ("discord", ("DawnWebGPUCache",), "Discord WebGPU 缓存", "图形计算临时缓存。"),
            ("discord", ("Crashpad", "completed"), "Discord 崩溃转储日志", "历史崩溃诊断报告文件。"),
        ),
        quit_aliases=("discord",),
    ),
)

CHAT_TOOL_SPEC_BY_ID: dict[str, ChatToolSpec] = {spec.app_id: spec for spec in CHAT_TOOL_SPECS}


def match_chat_root(parts_low: tuple[str, ...]) -> tuple[str, tuple[str, ...]] | None:
    """Map home-relative lowercased path components to (root_kind, subparts_lower)."""
    if len(parts_low) < 3 or parts_low[0] != "library":
        return None
    parent = parts_low[1]
    leaf = parts_low[2]
    if parent == "containers":
        if leaf == "com.tencent.xinwechat":
            return "wechat_v4", parts_low[3:]
        if leaf == "com.tencent.weworkmac":
            return "wecom", parts_low[3:]
        if leaf == "com.alibaba.dingtalkmac":
            return "dingtalk_container", parts_low[3:]
        if leaf == "com.tencent.qq":
            return "qq", parts_low[3:]
        if leaf == "com.tinyspeck.slackmacgap":
            return "slack_container", parts_low[3:]
    elif parent == "application support":
        if leaf == "com.tencent.xinwechat":
            return "wechat_legacy", parts_low[3:]
        if leaf == "larkshell":
            return "feishu", parts_low[3:]
        if leaf == "dingtalkmac":
            return "dingtalk_support", parts_low[3:]
        if leaf == "telegram desktop":
            return "telegram_desktop", parts_low[3:]
        if leaf == "slack":
            return "slack_support", parts_low[3:]
        if leaf == "discord":
            return "discord", parts_low[3:]
    elif parent == "group containers" and leaf == "6n38vws5bx.ru.keepcoder.telegram":
        return "telegram_native", parts_low[3:]
    elif parent == "caches" and leaf == "ru.keepcoder.telegram":
        return "telegram_cache", parts_low[3:]
    return None


def is_chat_core_protected_path(
    parts_low: tuple[str, ...],
    real_path: str,
    scope: ScanScope | str = "auto_cleanup",
) -> str | None:
    """Enforce iron-law DB/credential/token locks across all 8 chat apps."""
    if scope == "app_uninstall":
        return None
    parsed = match_chat_root(parts_low)
    if parsed is None:
        return None
    root_kind, sub = parsed
    if not sub:
        if root_kind == "telegram_cache":
            return None if scope == "chat_cleanup" else "Telegram 系统缓存目录请在聊天工具专清中整理"
        return "聊天应用数据根目录受铁律保护，禁止整目录清理"

    joined = "/".join(sub)
    name_low = sub[-1]
    ext = Path(real_path).suffix.lower()

    if any(seg in CHAT_CORE_PROTECTED_SEGMENTS for seg in sub):
        return "聊天数据库、账号凭证与配置目录受铁律保护，严禁移入废纸篓"

    if (
        ext in CHAT_CORE_PROTECTED_EXTS
        or name_low.endswith(("-wal", "-shm", "-journal"))
        or ".db-" in name_low
        or ".sqlite" in name_low
        or name_low in CHAT_CORE_PROTECTED_FILENAMES
        or name_low.startswith(("persistent_storage", "first_party_sets", "enmicromsg", "fts", "d877f783d5d3ef8c"))
    ):
        return "聊天核心数据库与登录凭据文件（.db/.sqlite/.ldb/.key）受铁律保护，严禁移入废纸篓"

    if root_kind == "wechat_v4":
        if joined in {
            "data",
            "data/documents",
            "data/documents/xwechat_files",
            "data/documents/xwechat_files/all_users",
            "data/library",
        }:
            return "微信核心容器根目录受保护，仅允许清理明确的缓存与过期接收文件"
        if len(sub) == 4 and sub[:3] == ("data", "documents", "xwechat_files"):
            return "微信账号主目录受保护，禁止整账号目录清理"
        if len(sub) >= 5 and sub[4] == "msg" and len(sub) <= 6:
            return "微信消息媒体根目录受保护，仅允许逐项清理超期大文件"

    elif root_kind == "wechat_legacy":
        if len(sub) <= 3 or sub[-1] in ("message", "messagetemp", "video", "file"):
            return "微信消息根目录受保护，仅允许逐项清理超期大文件"

    elif root_kind == "wecom":
        if joined in {"data", "data/documents", "data/documents/profiles", "data/library"}:
            return "企业微信核心容器根目录受保护"
        if len(sub) >= 4 and sub[:3] == ("data", "documents", "profiles"):
            if len(sub) == 4:
                return "企业微信账号主目录受保护，禁止整账号目录清理"
            if sub[4] in ("data", "database", "setting"):
                return "企业微信账号数据库与设置受铁律保护"
            if len(sub) == 5 and sub[4] in ("file", "image", "video"):
                return "企业微信历史媒体根目录受保护，仅允许逐项清理超期单文件"

    elif root_kind == "feishu":
        if joined in {"sdk_storage", "aha", "aha/users", "iron", "iron/users", "update", "sandbox_runtime"}:
            return "飞书核心应用数据目录受保护，仅允许清理明确的缓存、日志与更新残留"
        if (len(sub) == 2 and sub[0] == "sdk_storage" and sub[1] != "log") or (
            len(sub) == 3 and sub[0] == "sdk_storage" and sub[2] == "resources"
        ):
            return "飞书账号核心数据目录受保护"
        if (
            len(sub) == 4
            and sub[0] == "sdk_storage"
            and sub[2] == "resources"
            and sub[3] in ("files", "medias", "images", "audios", "avatars", "stickers", "external", "unified", "reaction", "larklog")
        ):
            return "飞书媒体根目录受保护，仅允许逐项清理超期接收文件"
        if sub[-1] in ("profile_explorer", "profile_main", "service worker", "database"):
            return "飞书内置浏览器登录与配置根目录受保护"

    elif root_kind in ("dingtalk_support", "dingtalk_container"):
        if root_kind == "dingtalk_container" and joined in {"data", "data/library", "data/library/application support", "data/library/application support/dingtalkmac", "data/documents"}:
            return "钉钉容器核心根目录受保护"
        if "documents" in sub:
            doc_idx = sub.index("documents")
            rel_doc = sub[doc_idx + 1 :]
            if len(rel_doc) == 0 or len(rel_doc) == 1:
                return "钉钉账号与文档核心目录受保护"
            if len(rel_doc) == 2 and rel_doc[-1] in ("file", "image", "video", "files", "images", "videos"):
                return "钉钉文档与接收媒体根目录受保护，仅允许逐项清理超期单文件"

    elif root_kind == "qq":
        if joined in {"data", "data/library", "data/library/application support", "data/library/application support/qq", "data/documents"}:
            return "QQ 核心容器根目录受保护"
        if len(sub) >= 5 and sub[:4] == ("data", "library", "application support", "qq"):
            tail = sub[4:]
            if tail[0] == "global" or len(tail) == 1:
                return "QQ 账号与全局核心数据目录受保护"
            if len(tail) >= 2 and tail[1] == "nt_data" and len(tail) <= 3:
                return "QQ 接收媒体根目录受保护，仅允许逐项清理超期单文件"

    elif root_kind == "telegram_native":
        if (
            joined in {"appstore", "stable", "beta"}
            or (len(sub) == 1 and sub[0].startswith("account-"))
            or (len(sub) == 2 and sub[0] in ("appstore", "stable", "beta"))
        ):
            return "Telegram 账号主目录受保护"
        if "postbox" in sub:
            pb_idx = sub.index("postbox")
            tail = sub[pb_idx + 1 :]
            if not tail or tail[0] == "db" or (tail[0] == "media" and len(tail) == 1):
                return "Telegram postbox 数据库受铁律保护，仅允许逐项清理超期媒体缓存"

    elif root_kind == "telegram_desktop":
        if sub[0] == "tdata":
            if len(sub) == 1 or sub[1] != "user_data":
                return "Telegram Desktop tdata 根目录及加密密钥文件受铁律保护，严禁删除"

    elif root_kind == "slack_container":
        if joined in {
            "data",
            "data/library",
            "data/library/preferences",
            "data/library/application support",
            "data/library/application support/slack",
        }:
            return "Slack 核心容器根目录受保护"
        if len(sub) >= 4 and sub[:4] == ("data", "library", "application support", "slack"):
            slack_sub = sub[4:]
            if slack_sub and slack_sub[0] in ("network", "storage", "service worker") and len(slack_sub) == 1:
                return "聊天应用登录与存储根目录受保护"
            if len(slack_sub) >= 2 and slack_sub[:2] == ("storage", "root-state.json"):
                return "Slack 工作区核心状态文件受铁律保护"

    elif root_kind in ("slack_support", "discord"):
        if sub[0] in ("network", "storage", "service worker") and len(sub) == 1:
            return "聊天应用登录与存储根目录受保护"
        if len(sub) >= 2 and sub[:2] == ("storage", "root-state.json"):
            return "Slack 工作区核心状态文件受铁律保护"

    return None


def is_allowed_chat_cleanup_path(parts_low: tuple[str, ...], real_path: str) -> str | None:
    """Strict allowlist for scope='chat_cleanup' across all 8 supported chat apps."""
    parsed = match_chat_root(parts_low)
    if parsed is None:
        return "聊天工具专清仅允许操作已录入聊天软件的安全缓存或超期单文件媒体"
    root_kind, sub = parsed
    p_obj = Path(real_path)

    if root_kind == "wechat_v4":
        if sub == ("data", "tmp") or (len(sub) >= 2 and sub[:2] == ("data", "tmp")):
            return None
        if len(sub) >= 3 and sub[:2] == ("data", "library") and sub[2] in ("caches", "logs"):
            return None
        if len(sub) >= 5 and sub[:4] == ("data", "documents", "xwechat_files", "all_users") and sub[4] == "log":
            return None
        if len(sub) >= 5 and sub[:3] == ("data", "documents", "xwechat_files") and sub[3] != "all_users":
            if sub[4] in ("cache", "temp", "log") or any(x in sub[4:] for x in ("cache", "code cache", "gpucache")):
                return None
            if len(sub) >= 7 and sub[4] == "msg" and sub[5] in ("video", "file", "attach"):
                return None if p_obj.is_file() else "微信接收视频与文件仅允许单文件清理，禁止整目录移入废纸篓"
        return "该微信路径不在安全专清允许范围内，已自动跳过"

    if root_kind == "wechat_legacy":
        if len(sub) >= 6 and sub[2] == "message" and sub[3] == "messagetemp" and sub[5] in ("video", "file"):
            return None if p_obj.is_file() else "微信接收视频与文件仅允许单文件清理，禁止整目录移入废纸篓"
        return "该微信路径不在安全专清允许范围内，已自动跳过"

    if root_kind == "wecom":
        if len(sub) >= 2 and sub[:2] == ("data", "tmp"):
            return None
        if len(sub) >= 3 and sub[:2] == ("data", "library") and sub[2] == "caches":
            return None
        if len(sub) >= 5 and sub[:3] == ("data", "documents", "profiles"):
            if sub[4] in ("caches", "temp"):
                return None
            if len(sub) >= 6 and sub[4] in ("file", "image", "video"):
                return None if p_obj.is_file() else "企业微信接收媒体仅允许单文件清理，禁止整目录移入废纸篓"
        return "该企业微信路径不在安全专清允许范围内，已自动跳过"

    if root_kind == "feishu":
        if sub and sub[0] in ("codecache", "graphitedawncache", "grshadercache", "shadercache"):
            return None
        if len(sub) >= 2 and (
            sub[:2] in {("sandbox_runtime", ".cache"), ("iron", "graphitedawncache"), ("iron", "grshadercache"), ("iron", "shadercache"), ("update", "update_downloading"), ("update", "update.noindex"), ("sdk_storage", "log")}
        ):
            return None
        if len(sub) >= 4 and sub[0] == "sdk_storage" and sub[2] == "resources" and sub[3] == "temp":
            return None
        if len(sub) >= 6 and sub[0] == "aha" and sub[1] == "users" and sub[3] == "profile_explorer" and (
            (sub[4] == "service worker" and sub[5] in ("cachestorage", "scriptcache"))
            or sub[4] in ("gpucache", "dawngraphitecache", "dawnwebgpucache")
        ):
            return None
        if len(sub) >= 5 and sub[0] == "iron" and sub[1] == "users" and sub[3] == "profile_main" and sub[4] in (
            "gpucache", "dawngraphitecache", "dawnwebgpucache"
        ):
            return None
        if len(sub) >= 5 and sub[0] == "sdk_storage" and sub[2] == "resources" and sub[3] in ("files", "medias", "images"):
            return None if p_obj.is_file() else "飞书历史接收媒体与文件仅允许单文件清理，禁止整目录移入废纸篓"
        return "该飞书路径不在安全专清允许范围内，已自动跳过"

    if root_kind in ("dingtalk_support", "dingtalk_container"):
        tail = sub
        if root_kind == "dingtalk_container":
            if len(sub) >= 2 and sub[:2] == ("data", "tmp"):
                return None
            if len(sub) >= 3 and sub[:2] == ("data", "library") and sub[2] == "caches":
                return None
            if len(sub) >= 5 and sub[:4] == ("data", "library", "application support", "dingtalkmac"):
                tail = sub[4:]
            elif len(sub) >= 5 and sub[:2] == ("data", "documents") and sub[3] in ("file", "image", "video", "files", "images", "videos"):
                return None if p_obj.is_file() else "钉钉历史接收文件仅允许单文件清理"
            else:
                return "该钉钉容器路径不在安全专清允许范围内"
        if tail and tail[0] in ("cache", "code cache", "gpucache", "dawngraphitecache", "dawnwebgpucache", "tmp", "logs", "caches"):
            return None
        if len(tail) >= 4 and tail[0] == "documents" and tail[2] in ("file", "image", "video", "files", "images", "videos"):
            return None if p_obj.is_file() else "钉钉历史接收文件仅允许单文件清理"
        return "该钉钉路径不在安全专清允许范围内，已自动跳过"

    if root_kind == "qq":
        if len(sub) >= 2 and sub[:2] == ("data", "tmp"):
            return None
        if len(sub) >= 3 and sub[:2] == ("data", "library") and sub[2] == "caches":
            return None
        if len(sub) >= 6 and sub[:4] == ("data", "library", "application support", "qq") and sub[4].startswith("nt_qq_"):
            if sub[5] == "nt_temp":
                return None
            if len(sub) >= 8 and sub[5] == "nt_data" and sub[6] in ("pic", "video", "file"):
                return None if p_obj.is_file() else "QQ 历史接收媒体仅允许单文件清理，禁止整目录移入废纸篓"
        return "该 QQ 路径不在安全专清允许范围内，已自动跳过"

    if root_kind == "telegram_cache":
        return None
    if root_kind == "telegram_native":
        if "postbox" in sub:
            pb_idx = sub.index("postbox")
            tail = sub[pb_idx + 1 :]
            if len(tail) >= 2 and tail[0] == "media":
                return None if p_obj.is_file() else "Telegram postbox 媒体仅允许单文件清理"
        return "该 Telegram 路径不在安全专清允许范围内"
    if root_kind == "telegram_desktop":
        if len(sub) >= 2 and sub[:2] == ("tdata", "user_data"):
            return None
        return "Telegram Desktop 仅允许清理 tdata/user_data 媒体缓存，密钥目录已锁定"

    if root_kind == "slack_container":
        if len(sub) >= 5 and sub[:4] == ("data", "library", "application support", "slack"):
            slack_sub = sub[4:]
            if slack_sub[0] in ("cache", "code cache", "gpucache", "dawngraphitecache", "dawnwebgpucache", "logs"):
                return None
            if len(slack_sub) >= 2 and slack_sub[0] == "service worker" and slack_sub[1] in ("cachestorage", "scriptcache"):
                return None
        return "该 Slack 路径不在安全专清允许范围内"

    if root_kind == "slack_support":
        if sub and sub[0] in ("cache", "code cache", "gpucache", "dawngraphitecache", "dawnwebgpucache", "logs"):
            return None
        if len(sub) >= 2 and sub[0] == "service worker" and sub[1] in ("cachestorage", "scriptcache"):
            return None
        return "该 Slack 路径不在安全专清允许范围内"

    if root_kind == "discord":
        if sub and sub[0] in ("cache", "code cache", "gpucache", "dawngraphitecache", "dawnwebgpucache"):
            return None
        if len(sub) >= 2 and sub[:2] == ("crashpad", "completed"):
            return None
        return "该 Discord 路径不在安全专清允许范围内"

    return "路径不在聊天工具专清允许范围内"
