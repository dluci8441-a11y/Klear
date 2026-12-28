"""Safe garbage and cache scanner for Klear.

Covers 5 transparent categories:
1. app_cache: ~/Library/Caches subdirectories + pure HTTP browser disk caches
2. user_logs: ~/Library/Logs
3. proxy_logs: >10MB or >7d pure .log files inside proxy client log directories
4. old_installers: >14d .dmg / .pkg installers in ~/Downloads
5. dev_ai_cache: existing dev/AI toolchain caches (~/.cache, pip, Homebrew, npm, Xcode, etc.)
"""

from __future__ import annotations

import hashlib
import os
import plistlib
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from .models import CleanupItem, CleanupScanResponse
from .proxy_registry import PROXY_LOG_CANDIDATE_DIRS
from .safety_guard import (
    BROWSER_APP_SUPPORT_PROFILE_ROOTS,
    BROWSER_CACHE_DIR_NAMES,
    BROWSER_PROFILE_SAFE_LEAF_DIRS,
    BROWSER_SW_SAFE_LEAF_DIRS,
    DEV_AI_CACHE_REL_PATHS,
    IDE_CREATIVE_APP_CACHE_ROOTS,
    IDE_CREATIVE_SAFE_LEAF_DIRS,
    PROXY_CONFIG_KEYWORDS,
    SafetyGuard,
    ScanCancelledError,
    batch_du_size_bytes,
    format_bytes,
    get_file_disk_usage,
    get_path_size_bytes,
    safe_stat_status,
)

DEV_AI_MEDIUM_RISK_RELS: frozenset[str] = frozenset(
    {
        ".gradle/caches",
        ".m2/repository",
        "Library/pnpm/store",
        ".pnpm-store",
        "Library/Caches/pnpm",
        "Library/Caches/huggingface",
        ".cache/huggingface",
        ".cargo/registry/src",
        "go/pkg/mod/cache",
        ".nuget/packages",
    }
)

DEV_AI_DESCRIPTIONS: dict[str, tuple[str, str, str]] = {
    "Library/Developer/Xcode/DerivedData": (
        "Xcode 编译产物与索引缓存 (DerivedData)",
        "存放 Xcode 构建项目生成的中间编译文件与索引数据（不触碰源码与签名证书）。",
        "下次打开项目构建时会自动按需重新编译，常可释放数 GB 至数十 GB。",
    ),
    "Library/Developer/CoreSimulator/Caches": (
        "iOS Simulator 模拟器运行时缓存",
        "存放 Xcode iOS 模拟器产生的临时缓存数据（不触碰已安装的模拟器镜像）。",
        "不影响工程源码，后续启动模拟器时按需重建缓存。",
    ),
    ".cache/uv": (
        "Python uv 包下载缓存 (~/.cache/uv)",
        "存放 uv 安装 Python 依赖时留下的 wheel 与解包缓存。",
        "已安装的虚拟环境完全不受影响，后续安装同版本包时再按需缓存。",
    ),
    ".cache/pip": (
        "Python pip 用户缓存 (~/.cache/pip)",
        "存放 pip 在用户目录下载的 wheel 与源码包缓存。",
        "已安装的虚拟环境与 Python 包完全不受影响。",
    ),
    ".cache": (
        "通用开发与 CLI 工具缓存 (~/.cache)",
        "存放 ruff、pre-commit、playwright 等开发工具的本地缓存。",
        "相关工具下次使用时按需重新拉取缓存，不影响已配置环境或代码。",
    ),
    ".npm/_cacache": (
        "Node.js npm 包缓存 (~/.npm/_cacache)",
        "存放 npm 安装前端依赖时缓存的压缩包与索引。",
        "已安装的 node_modules 完全不受影响，后续 npm install 会重新下载。",
    ),
    "Library/Caches/pip": (
        "Python pip 下载缓存",
        "存放 pip 安装 Python 包时留下的 wheel 与源码压缩包。",
        "已安装的虚拟环境与 Python 包完全不受影响。",
    ),
    "Library/Caches/Homebrew": (
        "Homebrew 安装包缓存",
        "存放 brew install/upgrade 下载的历史公式压缩包与 Bottles（也可在终端运行 brew cleanup -s 清理）。",
        "已安装的命令行工具与软件不受影响，建议定期清理释放空间。",
    ),
    "Library/Caches/com.apple.dt.Xcode": (
        "Xcode 系统缓存目录",
        "存放 Xcode 运行期间产生的临时接口与资源缓存。",
        "下次启动 Xcode 时会自动重建，不影响已安装证书与工程代码。",
    ),
    "Library/Caches/Yarn": (
        "Yarn 依赖缓存",
        "存放 Yarn 离线镜像与包缓存。",
        "不影响已有项目的依赖，重新安装时按需下载。",
    ),
    "Library/Caches/pnpm": (
        "pnpm 全局临时缓存 (中风险)",
        "存放 pnpm 元数据与下载临时缓存。",
        "默认不勾选；清理后重新安装依赖需再次联网拉取。",
    ),
    "Library/pnpm/store": (
        "pnpm 全局硬链接依赖仓 (中风险)",
        "存放 pnpm 内容寻址全局包仓库（通常占用数 GB）。",
        "默认不勾选；不影响已链接好的项目，新装依赖时需重新下载。",
    ),
    ".pnpm-store": (
        "pnpm 仓库缓存 (~/.pnpm-store · 中风险)",
        "存放 pnpm 跨项目共享的依赖包缓存。",
        "默认不勾选；清理后新项目安装依赖需重新从镜像拉取。",
    ),
    ".gradle/caches": (
        "Gradle 构建与依赖缓存 (~/.gradle/caches · 中风险)",
        "存放 Android / Java 项目下载的 Gradle 版本与依赖 Jar 包。",
        "默认不勾选；清理后重新构建项目需要再次联网下载依赖。",
    ),
    ".m2/repository": (
        "Maven 本地依赖仓库 (~/.m2/repository · 中风险)",
        "存放 Maven 构建工具缓存的第三方 Java 构件。",
        "默认不勾选；清理后下次 mvn 构建时需重新从远程仓库拉取。",
    ),
    "Library/Caches/go-build": (
        "Go 编译构建缓存",
        "存放 go build 产生的中间目标文件。",
        "不影响源码或已生成二进制，下次编译自动重建。",
    ),
    "Library/Caches/huggingface": (
        "HuggingFace 模型缓存 (中风险)",
        "存放本地下载的模型权重与分词器缓存（通常体积较大）。",
        "默认不勾选；删除后需要再次使用相关模型时需重新下载。",
    ),
    ".cache/huggingface": (
        "HuggingFace 模型缓存 (~/.cache/huggingface · 中风险)",
        "存放本地下载的大模型权重、Safetensors 与数据集缓存。",
        "默认不勾选；删除后重新加载模型时需再次下载数 GB 文件。",
    ),
    "Library/Caches/ms-playwright": (
        "Playwright 浏览器内核缓存",
        "存放自动化测试下载的 Chromium/WebKit 缓存副本。",
        "需要运行 Playwright 测试时可通过 playwright install 恢复。",
    ),
    ".cache/torch": (
        "PyTorch 模型与权重缓存 (~/.cache/torch · 中风险)",
        "存放 PyTorch / torchvision 下载的本地模型权重与 hub 缓存。",
        "默认不勾选；删除后重新加载模型时需再次下载。",
    ),
    ".cache/whisper": (
        "Whisper 语音模型缓存 (~/.cache/whisper · 中风险)",
        "存放本地 Whisper 模型权重文件（通常数百 MB 至数 GB）。",
        "默认不勾选；清理后下次转录时需重新拉取模型。",
    ),
    ".cache/modelscope": (
        "ModelScope 模型缓存 (~/.cache/modelscope · 中风险)",
        "存放魔搭社区本地下载的模型权重与数据集缓存。",
        "默认不勾选；清理后再次加载模型时需重新下载。",
    ),
    ".cache/lm-studio": (
        "LM Studio 本地缓存 (~/.cache/lm-studio · 中风险)",
        "存放 LM Studio 本地大语言模型运行时缓存文件。",
        "默认不勾选；清理前请确认不误删已缓存的大体积模型。",
    ),
    ".cache/ms-playwright": (
        "Playwright 浏览器内核缓存 (~/.cache/ms-playwright)",
        "存放自动化测试下载的 Chromium / WebKit 浏览器副本。",
        "需要运行测试时可通过 playwright install 恢复。",
    ),
    ".cache/puppeteer": (
        "Puppeteer 浏览器缓存 (~/.cache/puppeteer)",
        "存放 Puppeteer 下载的无头浏览器缓存。",
        "不影响工程代码，下次运行时按需重新下载。",
    ),
    ".cache/pre-commit": (
        "pre-commit 钩子环境缓存 (~/.cache/pre-commit)",
        "存放 Git pre-commit 拉取的孤立检查工具虚拟环境。",
        "下次提交代码时会自动按需重建，安全可清。",
    ),
    ".cache/bazel": (
        "Bazel 构建缓存 (~/.cache/bazel)",
        "存放 Bazel 编译产生的本地构建对象缓存。",
        "清理后下次构建时按需重新生成，不影响项目源码。",
    ),
    "Library/Caches/CocoaPods": (
        "CocoaPods 依赖下载缓存",
        "存放 iOS / macOS 项目执行 pod install 缓存的 Spec 与源码压缩包。",
        "不影响已有工程的 Pods 目录与代码，下次重新拉取依赖时按需缓存。",
    ),
    "Library/Caches/org.swift.swiftpm": (
        "Swift Package Manager 下载缓存",
        "存放 SwiftPM 拉取开源依赖仓库与二进制构件的本地缓存。",
        "不影响源码或已解析工程，下次构建需要拉取远端包时自动重建。",
    ),
    "Library/Caches/com.apple.dt.XCBuild": (
        "Xcode XCBuild 构建缓存",
        "存放 Xcode 新构建系统产生的索引与编译临时缓存数据。",
        "不影响工程源码、证书或归档，下次编译时自动重建。",
    ),
    "Library/Caches/pypoetry": (
        "Python Poetry 包缓存",
        "存放 Poetry 管理 Python 依赖时缓存的 wheel 与压缩包。",
        "已安装的 Poetry 虚拟环境完全不受影响。",
    ),
    "Library/Caches/JetBrains": (
        "JetBrains IDE 缓存与索引 (Caches)",
        "存放 PyCharm / IntelliJ IDEA / WebStorm 等 IDE 的临时缓存与文件索引（绝不触碰 Application Support 插件与配置）。",
        "不影响 IDE 设置、插件与项目源码，下次打开 IDE 时会自动重建索引。",
    ),
    ".cargo/registry/cache": (
        "Rust Cargo crate 下载归档 (~/.cargo/registry/cache)",
        "存放 cargo build 下载的压缩 crate 包文件（绝不触碰 ~/.cargo/bin 工具链）。",
        "已编译产物与已安装命令不受影响，后续构建需要对应 crate 时自动下载。",
    ),
    ".cargo/registry/src": (
        "Rust Cargo 已解压源码缓存 (~/.cargo/registry/src · 中风险)",
        "存放 Cargo 解压后的 crate 源码副本，通常占用数百 MB 至数 GB（绝不触碰 ~/.cargo/bin）。",
        "默认不勾选；清理后离线编译将不可用，联网编译时按需重新解压。",
    ),
    "go/pkg/mod/cache": (
        "Go 模块下载缓存 (~/go/pkg/mod/cache · 中风险)",
        "存放 go mod download 缓存的依赖 zip 归档（不触碰已安装二进制 ~/go/bin）。",
        "默认不勾选；清理后重新拉取新模块需联网下载。",
    ),
    ".bun/install/cache": (
        "Bun 全局依赖缓存 (~/.bun/install/cache)",
        "存放 Bun 安装 JavaScript / TypeScript 依赖时缓存的包归档（不触碰 ~/.bun/bin）。",
        "已安装项目的 node_modules 完全不受影响，后续 bun install 按需重新缓存。",
    ),
    "Library/Caches/deno": (
        "Deno 运行时依赖缓存 (Library/Caches/deno)",
        "存放 Deno 编译与远程模块缓存副本（不触碰 ~/.deno/bin）。",
        "不影响工程源码，后续运行 deno run 时按需重新缓存。",
    ),
    ".cache/deno": (
        "Deno 模块缓存 (~/.cache/deno)",
        "存放 Deno 下载缓存的远端模块与编译产物。",
        "不影响工程源码，下次执行时自动按需重建。",
    ),
    "Library/Caches/mise": (
        "mise 运行时下载缓存 (Library/Caches/mise)",
        "存放 mise / rtx 下载语言工具链时的临时安装包缓存（不触碰已安装版本）。",
        "已安装的 Node / Python / Go 版本完全不受影响。",
    ),
    ".cache/mise": (
        "mise 工具链缓存 (~/.cache/mise)",
        "存放 mise 下载的压缩归档与远端索引缓存。",
        "已切换好的工具链与环境完全不受影响。",
    ),
    "Library/Caches/composer": (
        "PHP Composer 依赖缓存 (Library/Caches/composer)",
        "存放 Composer 安装 PHP 扩展包下载的 zip 归档缓存。",
        "不影响已有项目 vendor 目录，下次安装按需下载。",
    ),
    ".composer/cache": (
        "PHP Composer 依赖缓存 (~/.composer/cache)",
        "存放旧版或跨工具路径下的 Composer 下载包缓存。",
        "不影响已安装依赖，后续按需重新缓存。",
    ),
    ".nuget/packages": (
        ".NET NuGet 全局包缓存 (~/.nuget/packages · 中风险)",
        "存放 .NET / C# 项目恢复的 NuGet 包全局缓存。",
        "默认不勾选；清理后重新执行 dotnet restore 需联网下载。",
    ),
    "Library/Caches/Mozilla.sccache": (
        "sccache 分布式编译缓存 (Library/Caches/Mozilla.sccache)",
        "存放 Rust / C++ sccache 本地编译缓存对象（不影响工具二进制与源码）。",
        "安全可清，后续编译时自动重新填充缓存。",
    ),
}

# Pure HTTP disk cache locations for mainstream browsers (never touches Cookies/Extensions/LocalStorage)
BROWSER_HTTP_CACHE_TARGETS: tuple[tuple[str, str, str], ...] = (
    ("Google Chrome HTTP 缓存", "Library/Caches/Google/Chrome", "Google Chrome"),
    ("Microsoft Edge HTTP 缓存", "Library/Caches/Microsoft Edge", "Microsoft Edge"),
    ("Arc 浏览器 HTTP 缓存", "Library/Caches/Arc", "Arc"),
    ("Arc 浏览器 HTTP 缓存", "Library/Caches/company.thebrowser.browser", "Arc"),
    ("Brave 浏览器 HTTP 缓存", "Library/Caches/BraveSoftware", "Brave Browser"),
    ("Firefox 浏览器 HTTP 缓存", "Library/Caches/Firefox", "Firefox"),
)

IGNORED_METADATA_NAMES: frozenset[str] = frozenset(
    {
        ".ds_store",
        ".localized",
        "thumbs.db",
        "desktop.ini",
    }
)

# macOS background daemon-locked user caches that should never be auto-checked
SYSTEM_RESIDENT_CACHES: dict[str, str] = {
    "geoservices": "macOS 定位与地图守护进程 (geod) 长期锁定的系统常驻缓存",
    "cloudkit": "macOS iCloud CloudKit 守护进程 (cloudd) 长期锁定的系统常驻缓存",
    "passkit": "macOS 钱包与票券服务 (passd) 长期锁定的系统常驻缓存",
    "familycircle": "macOS 家人共享守护进程长期锁定的系统常驻缓存",
    "siritts": "macOS Siri 语音合成守护进程长期锁定的系统常驻缓存",
    "voicetrigger": "macOS 语音唤醒守护进程长期锁定的系统常驻缓存",
}

SYSTEM_RESIDENT_DAEMONS: frozenset[str] = frozenset(
    {
        "wallpaperagent",
        "geod",
        "cloudd",
        "passd",
        "sirittsd",
        "voicetriggerd",
        "familycircled",
        "finder",
        "windowserver",
        "dock",
        "systemuiserver",
        "fileproviderd",
        "bird",
        "mds",
        "mds_stores",
        "coreaudiod",
        "notificationcenter",
        "controlcenter",
    }
)

SYSTEM_RESIDENT_LOGS: dict[str, str] = {
    "discrecording.log": "macOS 访达 (Finder) 与光盘刻录框架长期占用的系统日志",
}

KNOWN_GUI_QUIT_BUNDLES: dict[str, str] = {
    "google chrome": "com.google.Chrome",
    "chrome": "com.google.Chrome",
    "chromium": "org.chromium.Chromium",
    "microsoft edge": "com.microsoft.edgemac",
    "arc": "company.thebrowser.Browser",
    "brave browser": "com.brave.Browser",
    "vivaldi": "com.vivaldi.Vivaldi",
    "firefox": "org.mozilla.firefox",
    "wechat": "com.tencent.xinWeChat",
    "weixin": "com.tencent.xinWeChat",
    "微信": "com.tencent.xinWeChat",
    "lark": "com.electron.lark",
    "larkshell": "com.electron.lark",
    "feishu": "com.electron.lark",
    "飞书": "com.electron.lark",
    "xcode": "com.apple.dt.Xcode",
    "simulator": "com.apple.iphonesimulator",
    "jianyingpro": "com.lemon.lvpro",
    "capcut": "com.lemon.lvpro",
    "wpsoffice": "com.kingsoft.wpsoffice.mac",
    "wps": "com.kingsoft.wpsoffice.mac",
    "quarkclouddrive": "com.quark.clouddrive",
    "baidunetdisk": "com.baidu.BaiduNetdisk-mac",
    "adobe premiere pro": "com.adobe.PremierePro",
    "adobe after effects": "com.adobe.AfterEffects",
    "adobe media encoder": "com.adobe.ame.application",
    "adobe audition": "com.adobe.Audition",
    "visual studio code": "com.microsoft.VSCode",
    "code": "com.microsoft.VSCode",
    "cursor": "com.todesktop.230313mzl4w4u92",
    "windsurf": "com.exafunction.windsurf",
    "figma": "com.figma.Desktop",
    "notion": "notion.id",
    "obsidian": "md.obsidian",
}


INCOMPLETE_DOWNLOAD_EXTS: frozenset[str] = frozenset(
    {
        ".crdownload",
        ".download",
        ".part",
    }
)

# Explicit safe residual directories (updates & pure media caches; never drafts/models/chats)
APP_RESIDUAL_DIR_SPECS: tuple[tuple[str, str, str, str, str, str], ...] = (
    (
        "Movies/JianyingPro/User Data/Cache/agencycache",
        "剪映代理缓存 (agencycache)",
        "软件媒体缓存",
        "low",
        "剪映生成的高清素材代理临时缓存（铁律锁定 Projects 草稿、Resources 素材与 SupplysStore 本地模型）。",
        "不影响已有工程草稿和本地模型，再次编辑时按需重建代理。",
    ),
    (
        "Movies/JianyingPro/User Data/Cache/effect",
        "剪映特效临时包缓存 (effect)",
        "软件媒体缓存",
        "low",
        "剪映下载使用的滤镜/贴纸临时缓存包（铁律锁定 Projects 草稿、Resources 素材与 SupplysStore 模型）。",
        "不影响任何剪辑工程与本地素材，打开用到对应特效的工程时会自动按需拉取。",
    ),
    (
        "Movies/JianyingPro/User Data/Cache/render_cache",
        "剪映渲染预合成缓存 (render_cache)",
        "软件媒体缓存",
        "low",
        "剪映时间线实时预览产生的临时渲染缓存（绝不触碰 Projects 草稿与源素材）。",
        "不影响工程时间线与导出文件，再次预览复杂片段时会重新预渲染。",
    ),
    (
        "Movies/JianyingPro/User Data/Cache/combination",
        "剪映复合片段缓存 (combination)",
        "软件媒体缓存",
        "low",
        "剪映复合片段中间预览缓存（绝不触碰 Projects 草稿与 SupplysStore 模型）。",
        "不影响工程内容与导出结果。",
    ),
    (
        "Library/Containers/com.kingsoft.wpsoffice.mac/Data/Library/Caches",
        "WPS Office 纯临时缓存",
        "办公软件缓存",
        "low",
        "WPS 客户端图标、网页视图与模板缩略图缓存（绝不触碰本地文档、云文档同步与自动恢复草稿）。",
        "不影响已打开文档历史与登录态，下次启动时按需重建。",
    ),
    (
        "Library/Application Support/QuarkCloudDrive/Cache",
        "夸克网盘纯界面缓存",
        "网盘工具缓存",
        "low",
        "夸克网盘桌面客户端界面与预览临时缓存（绝不触碰下载任务与已保存文件）。",
        "不影响网盘登录状态与本地下载目录。",
    ),
    (
        "Library/Application Support/QuarkCloudDrive/logs",
        "夸克网盘运行日志",
        "网盘工具缓存",
        "low",
        "夸克网盘客户端生成的本地诊断文本日志（绝不触碰账户与下载数据）。",
        "清理历史日志不影响软件功能与登录状态。",
    ),
    (
        "Library/Application Support/BaiduNetdisk/Cache",
        "百度网盘纯界面缓存",
        "网盘工具缓存",
        "low",
        "百度网盘桌面客户端界面资源缓存（绝不触碰下载文件与传输同步配置）。",
        "不影响网盘登录态与已下载内容。",
    ),
    (
        "Library/Application Support/BaiduNetdisk/logs",
        "百度网盘运行日志",
        "网盘工具缓存",
        "low",
        "百度网盘桌面客户端本地运行日志（绝不触碰同步盘目录与下载数据）。",
        "不影响下载记录与账户配置。",
    ),
    (
        "Library/Application Support/Adobe/Common/Media Cache Files",
        "Adobe 媒体峰形缓存 (Media Cache Files · 中风险)",
        "创作媒体缓存",
        "medium",
        "Premiere Pro / After Effects 等生成的音视频波形与索引缓存（绝不触碰工程与源素材）。",
        "默认不勾选；清理后再次打开剪辑工程时软件会重新生成音频波形缓存。",
    ),
    (
        "Library/Application Support/Adobe/Common/Media Cache",
        "Adobe 媒体索引数据库缓存 (Media Cache · 中风险)",
        "创作媒体缓存",
        "medium",
        "Adobe 音视频剪辑软件生成的临时媒体元数据索引（绝不触碰工程文件与原始素材）。",
        "默认不勾选；清理后再次打开工程时软件会自动按需重建索引。",
    ),
    (
        "Library/Application Support/Adobe/Common/Peak Files",
        "Adobe 音频波形峰值缓存 (Peak Files · 中风险)",
        "创作媒体缓存",
        "medium",
        "Premiere Pro / Audition 渲染时间线音频波形时生成的 .pek 缓存文件（绝不触碰源音频）。",
        "默认不勾选；清理后打开旧工程时会重新扫描生成波形图。",
    ),
    (
        "Library/Application Support/Google/GoogleUpdater/crx_cache",
        "GoogleUpdater 扩展更新缓存 (crx_cache)",
        "软件残留更新包",
        "low",
        "GoogleUpdater 下载组件更新包留下的本地缓存目录。",
        "不影响已安装的 Chrome 或其他 Google 软件，后续更新时按需拉取。",
    ),
    (
        "Library/Application Support/com.apple.wallpaper/aerials/videos",
        "macOS 动态航拍壁纸缓存",
        "系统动态壁纸缓存",
        "medium",
        "macOS 下载的高清航拍动态壁纸视频文件缓存。",
        "系统动态壁纸缓存，移入废纸篓后如再次选用会自动重新下载。",
    ),
    (
        "Library/Containers/com.apple.mail/Data/Library/Mail Downloads",
        "Apple 邮件下载附件副本 (Mail Downloads)",
        "邮件附件副本缓存",
        "low",
        "macOS 自带「邮件」App 打开或预览附件时在本地留下的临时副本（绝不触碰邮件正文与收件箱数据库）。",
        "仅清理本地打开过的副本文件，邮件原文与服务器附件完好保留。",
    ),
)


def _item_id(category: str, path: str) -> str:
    return hashlib.sha1(f"{category}:{path}".encode("utf-8")).hexdigest()[:12]


class CleanupScanner:
    """Scans safe-to-inspect cache, log, installer, and dev/AI cache locations."""

    def __init__(self, guard: SafetyGuard) -> None:
        self.guard = guard
        self.home = guard.home_dir

    def _resolve_quit_capability(
        self,
        running_app: str | None,
        fallback_name: str = "",
        is_resident: bool = False,
    ) -> tuple[bool, str | None]:
        """Return (can_graceful_quit, bundle_id) for non-resident GUI apps allowed to quit."""
        if is_resident or not running_app:
            return False, None
        raw = running_app.strip()
        low = raw.lower()
        if (
            low.startswith("pid ")
            or " helper" in low
            or low.endswith(("_service", "service", "daemon", "agent", "helper", "worker"))
        ):
            return False, None
        bid = KNOWN_GUI_QUIT_BUNDLES.get(low)
        if not bid:
            bid = self.guard.resolve_running_gui_bundle_id(raw)
        if not bid and fallback_name:
            fb = fallback_name.strip()
            if (
                "." in fb
                and fb.count(".") >= 2
                and " " not in fb
                and not fb.lower().startswith("com.apple.")
                and not fb.lower().endswith((".log", ".txt", ".plist", ".dmg", ".pkg"))
            ):
                bid = fb
        if self.guard.is_protected_from_quit(bundle_id=bid, app_name=raw) is not None:
            return False, None
        return True, bid

    def scan_all(
        self,
        cancel_event: threading.Event | None = None,
        progress_cb: Callable[[str, str, int, int], None] | None = None,
    ) -> CleanupScanResponse:
        def _check_cancel() -> None:
            if cancel_event is not None and cancel_event.is_set():
                raise ScanCancelledError("已停止当前扫描")

        _check_cancel()
        if progress_cb is not None:
            progress_cb("正在检查运行中进程与安全边界", "", 0, 0)
        # Pre-warm running processes snapshot once before parallel sub-scanner fan-out
        self.guard._get_running_processes()

        named_tasks: list[tuple[str, Callable[[], list[CleanupItem]]]] = [
            ("用户应用缓存", lambda: self._scan_app_caches(cancel_event=cancel_event)),
            ("软件更新与媒体缓存", lambda: self._scan_app_residuals(cancel_event=cancel_event)),
            ("浏览器 HTTP 缓存", lambda: self._scan_browser_http_caches(cancel_event=cancel_event)),
            ("浏览器技术缓存", lambda: self._scan_browser_profile_caches(cancel_event=cancel_event)),
            ("AI IDE 与创作工具技术缓存", lambda: self._scan_ide_creative_caches(cancel_event=cancel_event)),
            ("用户运行日志", lambda: self._scan_user_logs(cancel_event=cancel_event)),
            ("代理膨胀日志", self._scan_proxy_logs),
            ("下载目录旧安装包", self._scan_old_installers),
            ("未完成下载残留", self._scan_incomplete_downloads),
            ("开发与 AI 工具缓存", lambda: self._scan_dev_ai_caches(cancel_event=cancel_event)),
        ]
        items: list[CleanupItem] = []
        running_bytes = 0
        with ThreadPoolExecutor(max_workers=4) as pool:
            fut_map = {pool.submit(fn): label for label, fn in named_tasks}
            for fut in as_completed(fut_map):
                _check_cancel()
                label = fut_map[fut]
                batch = fut.result()
                items.extend(batch)
                running_bytes += sum(i.size_bytes for i in batch)
                if progress_cb is not None:
                    progress_cb("正在扫描低风险缓存与技术目录", label, len(items), running_bytes)
        _check_cancel()

        # Deduplicate by realpath and eliminate parent/child overlap (keep deeper specific entries)
        seen: set[str] = set()
        path_deduped: list[CleanupItem] = []
        for item in items:
            rp = os.path.realpath(item.path)
            if rp in seen:
                continue
            seen.add(rp)
            path_deduped.append(item)

        all_reals = [os.path.realpath(i.path) for i in path_deduped]
        deduped: list[CleanupItem] = []
        for item in path_deduped:
            rp = os.path.realpath(item.path)
            if any(self.guard._is_strictly_under(other, rp) for other in all_reals):
                continue
            deduped.append(item)

        deduped.sort(key=lambda x: x.size_bytes, reverse=True)

        total_bytes = sum(
            i.size_bytes for i in deduped if not i.is_blocked and not i.is_system_resident
        )
        category_meta = {
            "app_cache": "用户应用缓存",
            "app_residuals": "软件更新与媒体缓存",
            "user_logs": "用户日志",
            "proxy_logs": "代理膨胀日志专清",
            "old_installers": "Downloads 安装包与断点残留",
            "dev_ai_cache": "开发与 AI 工具缓存",
        }
        cat_summary: list[dict[str, Any]] = []
        for cat_key, cat_label in category_meta.items():
            cat_items = [
                i for i in deduped if i.category == cat_key and not i.is_system_resident
            ]
            cat_bytes = sum(i.size_bytes for i in cat_items)
            cat_summary.append(
                {
                    "key": cat_key,
                    "label": cat_label,
                    "count": len(cat_items),
                    "size_bytes": cat_bytes,
                    "size_human": format_bytes(cat_bytes),
                }
            )

        if progress_cb is not None:
            progress_cb("正在核对只读空间与 TCC 权限边界", "", len(deduped), total_bytes)
        readonly_notices, readonly_needs_fda = self._scan_readonly_notices(cancel_event=cancel_event)
        tcc_restricted = self._probe_tcc_restricted_dirs()
        if progress_cb is not None:
            progress_cb("扫描完成", "", len(deduped), total_bytes)
        return CleanupScanResponse(
            scanned_at=datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            total_reclaimable_bytes=total_bytes,
            total_reclaimable_human=format_bytes(total_bytes),
            categories=cat_summary,
            items=deduped,
            read_only_notices=readonly_notices,
            tcc_restricted_dirs=tcc_restricted,
            needs_fda=bool(readonly_needs_fda or tcc_restricted),
        )

    def _probe_tcc_restricted_dirs(self) -> list[dict[str, str]]:
        """Non-destructively probe macOS TCC-protected directories so missing FDA is never mistaken for 0 B."""
        tcc_specs: tuple[tuple[str, str], ...] = (
            ("Apple 邮件库 (Mail)", "Library/Mail"),
            ("Apple 邮件下载附件缓存", "Library/Containers/com.apple.mail/Data/Library/Mail Downloads"),
            ("信息 (Messages) 附件库", "Library/Messages"),
            ("Safari 浏览器受保护数据", "Library/Safari"),
            ("iOS / iPadOS 本地设备备份", "Library/Application Support/MobileSync/Backup"),
            ("系统废纸篓 (~/.Trash)", ".Trash"),
        )
        restricted: list[dict[str, str]] = []
        for label, rel_path in tcc_specs:
            target = self.home / rel_path
            st = safe_stat_status(target)
            if st == "missing" or st == "symlink":
                continue
            denied = st == "permission_denied"
            if not denied and st == "dir":
                try:
                    with os.scandir(target) as it:
                        next(it, None)
                except PermissionError:
                    denied = True
                except OSError as exc:
                    if exc.errno in (1, 13):
                        denied = True
            if denied:
                restricted.append(
                    {
                        "label": label,
                        "path": str(target),
                        "display_path": f"~/{rel_path}",
                    }
                )
        return restricted

    def _scan_docker_readonly_notice(self) -> list[dict[str, Any]]:
        """Return read-only disk usage notices for Docker VM images (never added to trashable items)."""
        notices: list[dict[str, Any]] = []
        candidates = [
            ("Docker Desktop 虚拟磁盘 (Docker.raw)", self.home / "Library" / "Containers" / "com.docker.docker" / "Data" / "vms" / "0" / "data" / "Docker.raw"),
            ("Docker Desktop 虚拟磁盘 (Docker.qcow2)", self.home / "Library" / "Containers" / "com.docker.docker" / "Data" / "vms" / "0" / "data" / "Docker.qcow2"),
        ]
        for label, disk_path in candidates:
            if disk_path.is_symlink() or not disk_path.is_file():
                continue
            try:
                st = disk_path.stat(follow_symlinks=False)
            except OSError:
                continue
            phys_bytes, logical_bytes, _is_sparse = get_file_disk_usage(st)
            if phys_bytes < 1024:
                continue
            notices.append(
                {
                    "id": _item_id("docker_readonly", str(disk_path)),
                    "kind": "docker",
                    "kind_label": "Docker 虚拟盘",
                    "title": label,
                    "path": os.path.realpath(disk_path),
                    "size_bytes": phys_bytes,
                    "size_human": format_bytes(phys_bytes),
                    "logical_size_human": format_bytes(logical_bytes),
                    "command": "docker system prune",
                    "tip": "Docker 虚拟磁盘包含镜像、容器与数据卷，已受安全守卫锁定绝不移入废纸篓。请在终端确认无用资源后执行下方命令或通过 Docker Desktop 清理。",
                }
            )
        return notices

    def _scan_ios_backup_readonly_notices(
        self,
        cancel_event: threading.Event | None = None,
    ) -> tuple[list[dict[str, Any]], bool]:
        """Read-only scan of iOS/iPadOS local MobileSync backups (never added to trashable items)."""
        backup_root = self.home / "Library" / "Application Support" / "MobileSync" / "Backup"
        b_stat = safe_stat_status(backup_root)
        if b_stat == "permission_denied":
            return [], True
        if b_stat != "dir":
            return [], False

        subdirs: list[tuple[str, Path]] = []
        try:
            with os.scandir(backup_root) as it:
                for entry in it:
                    if cancel_event is not None and cancel_event.is_set():
                        raise ScanCancelledError("已停止当前扫描")
                    if entry.name.startswith(".") or entry.is_symlink():
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        subdirs.append((entry.name, Path(entry.path)))
        except PermissionError:
            return [], True
        except OSError:
            return [], False

        if not subdirs:
            return [], False

        size_map = batch_du_size_bytes(
            [p for _, p in subdirs],
            cancel_event=cancel_event,
            timeout=6.0,
            max_workers=4,
            chunk_size=16,
        )

        notices: list[dict[str, Any]] = []
        for dir_name, bdir in subdirs:
            if cancel_event is not None and cancel_event.is_set():
                raise ScanCancelledError("已停止当前扫描")
            size_b = max(0, int(size_map.get(str(bdir), 0)))
            if size_b < 1024:
                continue

            device_name = ""
            product_label = ""
            last_backup_str = ""
            info_plist = bdir / "Info.plist"
            if info_plist.is_file() and not info_plist.is_symlink():
                try:
                    with info_plist.open("rb") as f:
                        pdata = plistlib.load(f)
                    if isinstance(pdata, dict):
                        device_name = str(
                            pdata.get("Device Name") or pdata.get("Display Name") or ""
                        ).strip()
                        product_label = str(
                            pdata.get("Product Name") or pdata.get("Product Type") or ""
                        ).strip()
                        raw_dt = pdata.get("Last Backup Date")
                        if isinstance(raw_dt, datetime):
                            dt_loc = (
                                raw_dt.astimezone()
                                if raw_dt.tzinfo is not None
                                else raw_dt.replace(tzinfo=timezone.utc).astimezone()
                            )
                            last_backup_str = dt_loc.strftime("%Y-%m-%d %H:%M")
                        elif raw_dt:
                            last_backup_str = str(raw_dt).strip()[:16]
                except Exception:
                    pass

            title_device = device_name or f"iOS 设备备份 ({dir_name[:8]})"
            meta_parts: list[str] = []
            if product_label:
                meta_parts.append(f"机型：{product_label}")
            if last_backup_str:
                meta_parts.append(f"最后备份：{last_backup_str}")

            notices.append(
                {
                    "id": _item_id("ios_backup_readonly", str(bdir)),
                    "kind": "ios_backup",
                    "kind_label": "iOS 本地备份",
                    "title": f"iOS / iPadOS 本地备份 · {title_device}",
                    "path": os.path.realpath(bdir),
                    "size_bytes": size_b,
                    "size_human": format_bytes(size_b),
                    "meta": " · ".join(meta_parts),
                    "command": "",
                    "tip": "包含本机整机加密或完整设备备份，绝不纳入一键删除。如确认不再需要，请前往「系统设置 -> 通用 -> 储存空间 -> iOS 文件」或点击右侧定位在访达边栏设备页管理删除。",
                }
            )
        notices.sort(key=lambda n: n.get("size_bytes", 0), reverse=True)
        return notices, False

    def _scan_xcode_blackhole_readonly_notices(
        self,
        cancel_event: threading.Event | None = None,
    ) -> list[dict[str, Any]]:
        """Read-only scan of large Xcode DeviceSupport, Simulator Devices, and Archives folders."""
        specs: tuple[tuple[Path, str, str, str, str], ...] = (
            (
                self.home / "Library" / "Developer" / "Xcode" / "iOS DeviceSupport",
                "Xcode 设备调试符号库 (iOS DeviceSupport)",
                "Xcode 大型目录",
                "",
                "真机调试历史 iOS 版本的符号表黑洞目录，建议按旧版本号在「系统设置 -> 储存空间 -> 开发者」或访达中核对后清理。",
            ),
            (
                self.home / "Library" / "Developer" / "Xcode" / "watchOS DeviceSupport",
                "Xcode 手表调试符号库 (watchOS DeviceSupport)",
                "Xcode 大型目录",
                "",
                "Apple Watch 真机调试历史系统的符号表缓存目录，建议按旧版本号在访达中核对后手动清理。",
            ),
            (
                self.home / "Library" / "Developer" / "Xcode" / "visionOS DeviceSupport",
                "Xcode 头显调试符号库 (visionOS DeviceSupport)",
                "Xcode 大型目录",
                "",
                "Apple Vision Pro 调试历史系统的符号表缓存目录，建议按旧版本号在访达中核对后手动清理。",
            ),
            (
                self.home / "Library" / "Developer" / "Xcode" / "tvOS DeviceSupport",
                "Xcode 电视调试符号库 (tvOS DeviceSupport)",
                "Xcode 大型目录",
                "",
                "Apple TV 真机调试历史系统的符号表缓存目录，建议按旧版本号在访达中核对后手动清理。",
            ),
            (
                self.home / "Library" / "Developer" / "CoreSimulator" / "Devices",
                "Xcode 模拟器设备实例 (CoreSimulator/Devices)",
                "Xcode 模拟器",
                "xcrun simctl delete unavailable",
                "包含 iOS / watchOS / visionOS 模拟器的完整虚拟设备系统与 App 数据；盲目手动删除易破坏运行时索引，请使用官方命令清理已失效模拟器。",
            ),
            (
                self.home / "Library" / "Developer" / "CoreSimulator" / "Profiles" / "Runtimes",
                "Xcode 模拟器系统镜像 (CoreSimulator Runtimes)",
                "Xcode 模拟器运行时",
                "xcrun simctl runtime delete --notUsedSinceDays 30",
                "存放已下载的 iOS / watchOS / visionOS / tvOS 模拟器系统映像，单份常达数 GB；请通过 Xcode 或 xcrun simctl runtime 安全移除。",
            ),
            (
                self.home / "Library" / "Developer" / "CoreSimulator" / "Volumes",
                "Xcode 模拟器磁盘卷镜像 (CoreSimulator Volumes)",
                "Xcode 模拟器运行时",
                "xcrun simctl runtime list",
                "存放 Xcode 挂载或解包的模拟器磁盘映像卷；请配合 xcrun simctl runtime 与 Xcode Settings -> Components 管理，切勿直接手删。",
            ),
            (
                self.home / "Library" / "Developer" / "Xcode" / "Archives",
                "Xcode 应用打包归档 (Archives)",
                "Xcode 大型目录",
                "",
                "包含历史打包上传的 .xcarchive 与符号表 (.dSYM)，可能关系线上版本崩溃定位，仅作只读提醒，请通过 Xcode Organizer 管理删除。",
            ),
        )
        targets: list[tuple[Path, str, str, str, str]] = []
        for path_obj, title, kind_label, cmd, tip in specs:
            if safe_stat_status(path_obj) == "dir":
                targets.append((path_obj, title, kind_label, cmd, tip))
        if not targets:
            return []

        size_map = batch_du_size_bytes(
            [t[0] for t in targets],
            cancel_event=cancel_event,
            timeout=6.0,
            max_workers=2,
            chunk_size=4,
        )
        notices: list[dict[str, Any]] = []
        for path_obj, title, kind_label, cmd, tip in targets:
            size_b = max(0, int(size_map.get(str(path_obj), 0)))
            if size_b < 1024:
                continue
            notices.append(
                {
                    "id": _item_id("xcode_readonly", str(path_obj)),
                    "kind": "xcode_readonly",
                    "kind_label": kind_label,
                    "title": title,
                    "path": os.path.realpath(path_obj),
                    "size_bytes": size_b,
                    "size_human": format_bytes(size_b),
                    "meta": "",
                    "command": cmd,
                    "tip": tip,
                }
            )
        return notices

    def _scan_dev_readonly_notices(
        self,
        cancel_event: threading.Event | None = None,
    ) -> list[dict[str, Any]]:
        """Read-only scan of Conda package caches (hardlinked to envs; never auto-trashed)."""
        conda_specs = (
            (self.home / ".conda" / "pkgs", "Conda 包下载缓存 (~/.conda/pkgs)"),
            (self.home / "miniconda3" / "pkgs", "Miniconda 包下载缓存 (~/miniconda3/pkgs)"),
            (self.home / "anaconda3" / "pkgs", "Anaconda 包下载缓存 (~/anaconda3/pkgs)"),
            (self.home / "miniforge3" / "pkgs", "Miniforge 包下载缓存 (~/miniforge3/pkgs)"),
        )
        targets: list[tuple[Path, str]] = []
        seen_real: set[str] = set()
        for path_obj, title in conda_specs:
            if safe_stat_status(path_obj) != "dir":
                continue
            rp = os.path.realpath(path_obj)
            if rp in seen_real:
                continue
            seen_real.add(rp)
            targets.append((path_obj, title))
        if not targets:
            return []

        size_map = batch_du_size_bytes(
            [t[0] for t in targets],
            cancel_event=cancel_event,
            timeout=6.0,
            max_workers=2,
            chunk_size=4,
        )
        notices: list[dict[str, Any]] = []
        for path_obj, title in targets:
            size_b = max(0, int(size_map.get(str(path_obj), 0)))
            if size_b < 1024:
                continue
            notices.append(
                {
                    "id": _item_id("conda_readonly", str(path_obj)),
                    "kind": "conda_readonly",
                    "kind_label": "Conda 包缓存",
                    "title": title,
                    "path": os.path.realpath(path_obj),
                    "size_bytes": size_b,
                    "size_human": format_bytes(size_b),
                    "meta": "",
                    "command": "conda clean --all",
                    "tip": "Conda 包缓存通常与虚拟环境通过硬链接共享，直接拖入废纸篓难以释放真实体积且有损索引；请使用官方命令安全清理未被引用的包缓存。",
                }
            )
        return notices

    def _scan_container_vm_readonly_notices(
        self,
        cancel_event: threading.Event | None = None,
    ) -> list[dict[str, Any]]:
        """Read-only scan of container/VM virtual disks (OrbStack, Colima, Podman, Lima, UTM)."""
        vm_specs = (
            (
                self.home / "Library" / "Group Containers" / "HUAQ24HBR6.dev.orbstack",
                "OrbStack 容器与虚拟机磁盘 (Group Container)",
                "docker system prune",
                "包含 OrbStack 的 Docker 镜像卷与 Linux 虚拟机磁盘数据；直接移入废纸篓可能损坏正在使用的容器卷，请用官方 CLI 或 OrbStack 界面清理。",
            ),
            (
                self.home / "Library" / "Application Support" / "OrbStack",
                "OrbStack 应用虚拟磁盘数据",
                "docker system prune",
                "存放 OrbStack 虚拟机与本地卷镜像；请通过 docker system prune 或 OrbStack 管理界面安全释放空间。",
            ),
            (
                self.home / ".orbstack",
                "OrbStack 用户态运行数据 (~/.orbstack)",
                "docker system prune",
                "存放 OrbStack 运行时配置与数据；仅作只读提醒，不直接移入废纸篓。",
            ),
            (
                self.home / ".colima",
                "Colima 虚拟机与容器磁盘 (~/.colima)",
                "colima status && docker system prune",
                "包含 Colima Lima 虚拟机磁盘映像与容器层；请先在 Colima / Docker 内清理镜像或使用 colima delete。",
            ),
            (
                self.home / ".local" / "share" / "containers",
                "Podman 容器与镜像存储 (~/.local/share/containers)",
                "podman system prune -a",
                "存放 Podman 本地镜像与容器卷，直接手删容易损坏存储索引；请运行 podman system prune 安全回收。",
            ),
            (
                self.home / ".lima",
                "Lima 虚拟机磁盘映像 (~/.lima)",
                "limactl list",
                "包含 Lima Linux 虚拟机磁盘文件 (diffdisk/basedisk)；请用 limactl stop / limactl delete 管理废弃实例。",
            ),
            (
                self.home / "Library" / "Containers" / "com.utmapp.UTM" / "Data" / "Documents",
                "UTM 虚拟机磁盘包 (.utm)",
                "",
                "包含完整的 macOS / Linux / Windows 虚拟系统磁盘镜像；直接清理可能丢失整台虚拟机，请直接在 UTM 应用内删除不需要的系统。",
            ),
        )
        targets: list[tuple[Path, str, str, str]] = []
        seen_real: set[str] = set()
        for path_obj, title, cmd, tip in vm_specs:
            if safe_stat_status(path_obj) != "dir":
                continue
            rp = os.path.realpath(path_obj)
            if rp in seen_real:
                continue
            seen_real.add(rp)
            targets.append((path_obj, title, cmd, tip))
        if not targets:
            return []

        size_map = batch_du_size_bytes(
            [t[0] for t in targets],
            cancel_event=cancel_event,
            timeout=6.0,
            max_workers=2,
            chunk_size=4,
        )
        notices: list[dict[str, Any]] = []
        for path_obj, title, cmd, tip in targets:
            size_b = max(0, int(size_map.get(str(path_obj), 0)))
            if size_b < 1024:
                continue
            notices.append(
                {
                    "id": _item_id("container_vm_readonly", str(path_obj)),
                    "kind": "container_vm_readonly",
                    "kind_label": "容器与虚拟机磁盘",
                    "title": title,
                    "path": os.path.realpath(path_obj),
                    "size_bytes": size_b,
                    "size_human": format_bytes(size_b),
                    "meta": "",
                    "command": cmd,
                    "tip": tip,
                }
            )
        return notices

    def _scan_readonly_notices(self, cancel_event: threading.Event | None = None) -> tuple[list[dict[str, Any]], bool]:
        """Collect all read-only large space notices (Docker/Container VMs, iOS backups, Xcode & Conda blackholes)."""
        notices: list[dict[str, Any]] = []
        notices.extend(self._scan_docker_readonly_notice())
        notices.extend(self._scan_container_vm_readonly_notices(cancel_event=cancel_event))
        ios_notices, ios_needs_fda = self._scan_ios_backup_readonly_notices(cancel_event=cancel_event)
        notices.extend(ios_notices)
        notices.extend(self._scan_xcode_blackhole_readonly_notices(cancel_event=cancel_event))
        notices.extend(self._scan_dev_readonly_notices(cancel_event=cancel_event))
        notices.sort(key=lambda n: int(n.get("size_bytes") or 0), reverse=True)
        return notices, ios_needs_fda

    def _scan_app_caches(self, cancel_event: threading.Event | None = None) -> list[CleanupItem]:
        results: list[CleanupItem] = []
        caches_dir = self.home / "Library" / "Caches"
        if not caches_dir.is_dir():
            return results

        dev_cache_set = {
            os.path.realpath(self.home / rel) for rel in DEV_AI_CACHE_REL_PATHS
        }
        browser_cache_roots = {
            os.path.realpath(self.home / rel) for _, rel, _ in BROWSER_HTTP_CACHE_TARGETS
        }

        candidates: list[tuple[str, Path, Any]] = []
        try:
            with os.scandir(caches_dir) as it:
                for entry in it:
                    if cancel_event is not None and cancel_event.is_set():
                        raise ScanCancelledError("已停止当前扫描")
                    if entry.is_symlink():
                        continue
                    if entry.name.lower() in IGNORED_METADATA_NAMES or entry.name.startswith("."):
                        continue
                    if SafetyGuard._is_klear_self_id(entry.name):
                        continue
                    entry_path = Path(entry.path)
                    real_p = os.path.realpath(entry_path)
                    if real_p in dev_cache_set:
                        continue
                    if any(
                        self.guard._is_under(br, real_p) or self.guard._is_under(real_p, br)
                        for br in browser_cache_roots
                    ):
                        continue
                    if entry.name.startswith("com.apple.") and entry.name not in (
                        "com.apple.Safari",
                    ):
                        # Keep generic Apple system caches out unless explicitly dev cache
                        continue

                    check = self.guard.validate_for_scan(str(entry_path), scope="auto_cleanup")
                    if not check.allowed:
                        continue
                    candidates.append((entry.name, entry_path, check))
        except OSError:
            pass

        size_map = batch_du_size_bytes(
            [ep for _, ep, _ in candidates],
            cancel_event=cancel_event,
            timeout=6.0,
            max_workers=4,
            chunk_size=16,
        )

        for entry_name, entry_path, check in candidates:
            size_b = size_map.get(str(entry_path), 0)
            if size_b < 1024:
                continue

            running = check.running_app
            is_blocked = bool(running)
            block_reason = (
                f"检测到「{running}」正在运行，请先退出应用后再清理此缓存"
                if running
                else None
            )
            resident_desc = SYSTEM_RESIDENT_CACHES.get(entry_name.lower())
            is_daemon_locked = bool(
                running and running.strip().lower() in SYSTEM_RESIDENT_DAEMONS
            )
            is_resident = bool(resident_desc) or is_daemon_locked
            if resident_desc:
                cat_label = "系统常驻缓存"
                what_is_it = f"{resident_desc}，通常处于后台进程占用状态，不建议常规清理。"
                risk_level = "medium"
                after_delete = "常被系统守护进程占用并由安全守卫拦截；即便清理也会被 macOS 立即重建。"
                default_checked = False
            elif is_daemon_locked:
                cat_label = "系统常驻缓存"
                what_is_it = f"系统后台常驻进程 ({running}) 正在使用的缓存，一般无需手动处理。"
                risk_level = "medium"
                after_delete = "属于系统持续托管目录，即使清空也会按需重建。"
                default_checked = False
            else:
                cat_label = "用户应用缓存"
                what_is_it = f"「{entry_name}」在本地生成的临时缓存目录，用于加快图片与接口加载。"
                risk_level = "low"
                after_delete = "不影响软件登录状态和用户设置，下次打开应用时会按需重新生成缓存。"
                default_checked = not is_blocked

            can_quit, quit_bid = self._resolve_quit_capability(
                running, fallback_name=entry_name, is_resident=is_resident
            )
            results.append(
                CleanupItem(
                    id=_item_id("app_cache", check.real_path),
                    category="app_cache",
                    category_label=cat_label,
                    name=entry_name,
                    path=check.real_path,
                    size_bytes=size_b,
                    size_human=format_bytes(size_b),
                    what_is_it=what_is_it,
                    risk_level=risk_level,
                    after_delete=after_delete,
                    default_checked=default_checked,
                    running_app=running,
                    running_bundle_id=quit_bid,
                    can_graceful_quit=can_quit,
                    is_blocked=is_blocked,
                    block_reason=block_reason,
                    is_system_resident=is_resident,
                    scope="auto_cleanup",
                )
            )
        return results

    def _scan_browser_http_caches(self, cancel_event: threading.Event | None = None) -> list[CleanupItem]:
        """Scan ONLY pure HTTP disk cache folders inside browsers; protect login state strictly."""
        results: list[CleanupItem] = []
        targets: list[tuple[str, str, Path, Any]] = []
        for display_name, rel_root, browser_label in BROWSER_HTTP_CACHE_TARGETS:
            if cancel_event is not None and cancel_event.is_set():
                raise ScanCancelledError("已停止当前扫描")
            root = self.home / rel_root
            if not root.is_dir() or root.is_symlink():
                continue

            # Walk at most depth 3 to locate pure Cache / Code Cache / cache2 folders
            found_cache_dirs: list[Path] = []
            queue: list[tuple[Path, int]] = [(root, 0)]
            while queue:
                cur, depth = queue.pop(0)
                if depth > 3:
                    continue
                try:
                    with os.scandir(cur) as it:
                        for entry in it:
                            if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                                continue
                            if entry.name.lower() in BROWSER_CACHE_DIR_NAMES:
                                found_cache_dirs.append(Path(entry.path))
                            elif depth < 3:
                                queue.append((Path(entry.path), depth + 1))
                except OSError:
                    continue

            # If browser stores directly inside Cache root (e.g. Arc/Chrome Default/Cache)
            if not found_cache_dirs:
                found_cache_dirs = [root]

            for cdir in found_cache_dirs:
                check = self.guard.validate_for_scan(str(cdir), scope="auto_cleanup")
                if not check.allowed:
                    continue
                targets.append((display_name, browser_label, cdir, check))

        size_map = batch_du_size_bytes(
            [cdir for _, _, cdir, _ in targets],
            cancel_event=cancel_event,
            timeout=6.0,
            max_workers=4,
            chunk_size=8,
        )

        for display_name, browser_label, cdir, check in targets:
            size_b = size_map.get(str(cdir), 0)
            if size_b < 1024:
                continue
            running = check.running_app or self.guard.detect_running_app_for_path(check.real_path)
            is_blocked = bool(running)
            block_reason = (
                f"检测到「{running or browser_label}」正在运行，已禁止清理并请先退出浏览器（已保护 Cookies/登录态/扩展）"
                if is_blocked
                else None
            )
            can_quit, quit_bid = self._resolve_quit_capability(
                running or (browser_label if is_blocked else None), is_resident=False
            )
            results.append(
                CleanupItem(
                    id=_item_id("app_cache", check.real_path),
                    category="app_cache",
                    category_label="用户应用缓存",
                    name=f"{display_name} ({cdir.parent.name}/{cdir.name})",
                    path=check.real_path,
                    size_bytes=size_b,
                    size_human=format_bytes(size_b),
                    what_is_it=f"{browser_label} 纯网页静态资源磁盘缓存（绝不触碰 Cookies、LocalStorage、扩展与书签）。",
                    risk_level="low",
                    after_delete="各类网站登录态、扩展分流规则完整保留，仅重新缓存网页图片/JS。",
                    default_checked=(not is_blocked),
                    running_app=running,
                    running_bundle_id=quit_bid,
                    can_graceful_quit=can_quit,
                    is_blocked=is_blocked,
                    block_reason=block_reason,
                    scope="auto_cleanup",
                )
            )
        return results

    def _scan_browser_profile_caches(self, cancel_event: threading.Event | None = None) -> list[CleanupItem]:
        """Scan Chromium GPU/Code/Shader/ServiceWorker CacheStorage directories under strict allowlist."""
        results: list[CleanupItem] = []
        targets: list[tuple[str, Path, bool, str, Any]] = []

        for browser_label, rel_root in BROWSER_APP_SUPPORT_PROFILE_ROOTS:
            if cancel_event is not None and cancel_event.is_set():
                raise ScanCancelledError("已停止当前扫描")
            root = self.home / rel_root
            if not root.is_dir() or root.is_symlink():
                continue

            found: list[tuple[Path, bool, str]] = []
            try:
                with os.scandir(root) as it:
                    for entry in it:
                        if cancel_event is not None and cancel_event.is_set():
                            raise ScanCancelledError("已停止当前扫描")
                        if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                            continue
                        low = entry.name.lower()
                        if low in BROWSER_PROFILE_SAFE_LEAF_DIRS:
                            found.append((Path(entry.path), False, entry.name))
                            continue

                        # Inspect profile folder (e.g. Default, Profile 1)
                        try:
                            with os.scandir(entry.path) as prof_it:
                                for sub in prof_it:
                                    if sub.is_symlink() or not sub.is_dir(follow_symlinks=False):
                                        continue
                                    sub_low = sub.name.lower()
                                    if sub_low in BROWSER_PROFILE_SAFE_LEAF_DIRS:
                                        found.append((Path(sub.path), False, f"{entry.name}/{sub.name}"))
                                    elif sub_low == "service worker":
                                        try:
                                            with os.scandir(sub.path) as sw_it:
                                                for sw_sub in sw_it:
                                                    if sw_sub.is_symlink() or not sw_sub.is_dir(follow_symlinks=False):
                                                        continue
                                                    if sw_sub.name.lower() in BROWSER_SW_SAFE_LEAF_DIRS:
                                                        found.append(
                                                            (
                                                                Path(sw_sub.path),
                                                                True,
                                                                f"{entry.name}/Service Worker/{sw_sub.name}",
                                                            )
                                                        )
                                        except OSError:
                                            continue
                        except OSError:
                            continue
            except OSError:
                continue

            for cdir, is_sw, sub_label in found:
                chk = self.guard.validate_for_scan(str(cdir), scope="auto_cleanup")
                if not chk.allowed:
                    continue
                targets.append((browser_label, cdir, is_sw, sub_label, chk))

        if not targets:
            return results

        size_map = batch_du_size_bytes(
            [cdir for _, cdir, _, _, _ in targets],
            cancel_event=cancel_event,
            timeout=6.0,
            max_workers=4,
            chunk_size=8,
        )

        for browser_label, cdir, is_sw, sub_label, chk in targets:
            size_b = size_map.get(str(cdir), 0)
            if size_b < 1024:
                continue
            running = chk.running_app or self.guard.detect_running_app_for_path(chk.real_path)
            is_blocked = bool(running)
            block_reason = (
                f"检测到「{running or browser_label}」正在运行，已禁止清理并请先退出浏览器（已保护 Cookies/登录态/扩展）"
                if is_blocked
                else None
            )
            can_quit, quit_bid = self._resolve_quit_capability(
                running or (browser_label if is_blocked else None), is_resident=False
            )
            if is_sw:
                what_desc = f"{browser_label} PWA / 网页离线静态资源缓存（绝不触碰 Cookies、登录态、LocalStorage 与 Service Worker 数据库）。"
                after_desc = "站点登录态、密码与扩展完整保留；常访问的 PWA 离线网页资源会在下次打开时重新缓存。"
            else:
                what_desc = f"{browser_label} 着色器与脚本编译技术缓存（绝不触碰 Cookies、密码、书签与扩展）。"
                after_desc = "网站登录态、扩展分流规则完整保留，仅按需重建 GPU/JS 编译缓存。"
            results.append(
                CleanupItem(
                    id=_item_id("app_cache", chk.real_path),
                    category="app_cache",
                    category_label="用户应用缓存",
                    name=f"{browser_label} 技术缓存 ({sub_label})",
                    path=chk.real_path,
                    size_bytes=size_b,
                    size_human=format_bytes(size_b),
                    what_is_it=what_desc,
                    risk_level="medium" if is_sw else "low",
                    after_delete=after_desc,
                    default_checked=(False if is_sw else (not is_blocked)),
                    running_app=running,
                    running_bundle_id=quit_bid,
                    can_graceful_quit=can_quit,
                    is_blocked=is_blocked,
                    block_reason=block_reason,
                    scope="auto_cleanup",
                )
            )
        return results

    def _scan_ide_creative_caches(self, cancel_event: threading.Event | None = None) -> list[CleanupItem]:
        """Scan strictly technical, rebuildable leaf caches for AI IDEs & creative tools."""
        results: list[CleanupItem] = []
        targets: list[tuple[str, str, Path, str, Any]] = []

        for app_label, rel_root, category_key in IDE_CREATIVE_APP_CACHE_ROOTS:
            if cancel_event is not None and cancel_event.is_set():
                raise ScanCancelledError("已停止当前扫描")
            root = self.home / rel_root
            if safe_stat_status(root) != "dir":
                continue
            try:
                with os.scandir(root) as it:
                    for entry in it:
                        if cancel_event is not None and cancel_event.is_set():
                            raise ScanCancelledError("已停止当前扫描")
                        if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                            continue
                        if entry.name.lower() not in IDE_CREATIVE_SAFE_LEAF_DIRS:
                            continue
                        cdir = Path(entry.path)
                        chk = self.guard.validate_for_scan(str(cdir), scope="auto_cleanup")
                        if not chk.allowed:
                            continue
                        targets.append((app_label, category_key, cdir, entry.name, chk))
            except OSError:
                continue

        if not targets:
            return results

        size_map = batch_du_size_bytes(
            [cdir for _, _, cdir, _, _ in targets],
            cancel_event=cancel_event,
            timeout=6.0,
            max_workers=4,
            chunk_size=12,
        )

        for app_label, category_key, cdir, leaf_name, chk in targets:
            size_b = size_map.get(str(cdir), 0)
            if size_b < 1024:
                continue
            running = chk.running_app or self.guard.detect_running_app_for_path(chk.real_path)
            is_blocked = bool(running)
            block_reason = (
                f"检测到「{running or app_label}」正在运行，已禁止清理并请先退出应用（已保护配置与工作区）"
                if is_blocked
                else None
            )
            can_quit, quit_bid = self._resolve_quit_capability(
                running or (app_label if is_blocked else None), is_resident=False
            )
            cat_label = "开发与 AI 工具缓存" if category_key == "dev_ai_cache" else "创作与效率工具缓存"
            results.append(
                CleanupItem(
                    id=_item_id(category_key, chk.real_path),
                    category=category_key,
                    category_label=cat_label,
                    name=f"{app_label} 技术缓存 ({leaf_name})",
                    path=chk.real_path,
                    size_bytes=size_b,
                    size_human=format_bytes(size_b),
                    what_is_it=(
                        f"{app_label} 界面渲染、脚本编译或扩展安装包缓存（绝不触碰设置、登录态、工作区与笔记库）。"
                    ),
                    risk_level="low",
                    after_delete="账号登录、插件、设置与本地项目完全保留，下次启动应用时按需重建技术缓存。",
                    default_checked=(not is_blocked),
                    running_app=running,
                    running_bundle_id=quit_bid,
                    can_graceful_quit=can_quit,
                    is_blocked=is_blocked,
                    block_reason=block_reason,
                    scope="auto_cleanup",
                )
            )
        return results

    def _scan_user_logs(self, cancel_event: threading.Event | None = None) -> list[CleanupItem]:
        results: list[CleanupItem] = []
        logs_dir = self.home / "Library" / "Logs"
        if not logs_dir.is_dir():
            return results

        raw_candidates: list[tuple[str, Path, Any]] = []
        try:
            with os.scandir(logs_dir) as it:
                for entry in it:
                    if cancel_event is not None and cancel_event.is_set():
                        raise ScanCancelledError("已停止当前扫描")
                    if entry.is_symlink():
                        continue
                    if entry.name.lower() in IGNORED_METADATA_NAMES or entry.name.startswith("."):
                        continue
                    if SafetyGuard._is_klear_self_id(entry.name):
                        continue
                    entry_path = Path(entry.path)
                    # Proxy logs under ~/Library/Logs are handled by dedicated proxy_logs scanner
                    name_low = entry.name.lower()
                    if any(kw in name_low for kw in PROXY_CONFIG_KEYWORDS):
                        continue
                    check = self.guard.validate_for_scan(str(entry_path), scope="auto_cleanup")
                    if not check.allowed:
                        continue
                    raw_candidates.append((entry.name, entry_path, check))
        except OSError:
            pass

        size_map = batch_du_size_bytes(
            [ep for _, ep, _ in raw_candidates],
            cancel_event=cancel_event,
            timeout=6.0,
            max_workers=4,
            chunk_size=16,
        )
        candidates: list[tuple[str, Any, int]] = []
        for name, ep, chk in raw_candidates:
            size_b = size_map.get(str(ep), 0)
            if size_b >= 1024:
                candidates.append((name, chk, size_b))

        holders_map = self.guard.get_directory_open_holders_map(
            logs_dir, [chk.real_path for _, chk, _ in candidates]
        )

        for entry_name, check, size_b in candidates:
            name_low = entry_name.lower()
            open_holders = holders_map.get(check.real_path, [])
            holder_names = [nm.strip() for _pid, nm in open_holders if nm and nm.strip()]
            running = check.running_app
            resident_desc = SYSTEM_RESIDENT_LOGS.get(name_low)
            is_daemon_holder = any(h.lower() in SYSTEM_RESIDENT_DAEMONS for h in holder_names) or bool(
                running and running.strip().lower() in SYSTEM_RESIDENT_DAEMONS
            )
            is_resident_log = bool(resident_desc) or is_daemon_holder

            if is_resident_log:
                holder_label = running or (holder_names[0] if holder_names else "Finder")
                results.append(
                    CleanupItem(
                        id=_item_id("user_logs", check.real_path),
                        category="user_logs",
                        category_label="系统常驻日志",
                        name=entry_name,
                        path=check.real_path,
                        size_bytes=size_b,
                        size_human=format_bytes(size_b),
                        what_is_it=resident_desc
                        or f"系统常驻进程（{holder_label}）持续写入的系统诊断日志，通常长期处于打开状态。",
                        risk_level="medium",
                        after_delete="属于系统长期占用文件，已自动归入常驻保护列表以免全选清理时误触发拦截。",
                        default_checked=False,
                        running_app=holder_label,
                        is_blocked=True,
                        block_reason=resident_desc
                        or f"系统常驻进程「{holder_label}」长期占用，已自动归入常驻保护",
                        is_system_resident=True,
                        can_graceful_quit=False,
                        scope="auto_cleanup",
                    )
                )
            elif running or open_holders:
                holder_label = running or (
                    holder_names[0] if holder_names else f"PID {open_holders[0][0]}"
                )
                can_quit, quit_bid = self._resolve_quit_capability(
                    holder_label, fallback_name=entry_name, is_resident=False
                )
                results.append(
                    CleanupItem(
                        id=_item_id("user_logs", check.real_path),
                        category="user_logs",
                        category_label="用户日志",
                        name=entry_name,
                        path=check.real_path,
                        size_bytes=size_b,
                        size_human=format_bytes(size_b),
                        what_is_it=f"「{entry_name}」运行过程中产生的诊断日志与崩溃记录。",
                        risk_level="low",
                        after_delete="仅移入废纸篓清理历史诊断文本，不影响软件功能与设置。",
                        default_checked=False,
                        running_app=holder_label,
                        running_bundle_id=quit_bid,
                        can_graceful_quit=can_quit,
                        is_blocked=True,
                        block_reason=f"检测到进程「{holder_label}」正在占用该日志，已自动锁定以防报错",
                        scope="auto_cleanup",
                    )
                )
            else:
                results.append(
                    CleanupItem(
                        id=_item_id("user_logs", check.real_path),
                        category="user_logs",
                        category_label="用户日志",
                        name=entry_name,
                        path=check.real_path,
                        size_bytes=size_b,
                        size_human=format_bytes(size_b),
                        what_is_it=f"「{entry_name}」运行过程中产生的诊断日志与崩溃记录。",
                        risk_level="low",
                        after_delete="仅移入废纸篓清理历史诊断文本，不影响软件功能与设置。",
                        default_checked=True,
                        running_app=None,
                        is_blocked=False,
                        block_reason=None,
                        scope="auto_cleanup",
                    )
                )

        return results

    def _scan_proxy_logs(self) -> list[CleanupItem]:
        """Scan ONLY >10MB or >7d pure .log files inside known proxy client log directories."""
        results: list[CleanupItem] = []
        candidate_log_dirs: list[tuple[str, Path]] = [
            (label, self.home / rel) for label, rel in PROXY_LOG_CANDIDATE_DIRS
        ]

        now = time.time()
        for label, log_dir in candidate_log_dirs:
            if not log_dir.is_dir() or log_dir.is_symlink():
                continue
            try:
                for root, dirs, files in os.walk(log_dir, followlinks=False):
                    # Prune symlinks
                    dirs[:] = [d for d in dirs if not (Path(root) / d).is_symlink()]
                    for fname in files:
                        if fname.startswith(".") or fname.lower() in IGNORED_METADATA_NAMES:
                            continue
                        fpath = Path(root) / fname
                        if fpath.is_symlink() or fpath.suffix.lower() != ".log":
                            continue
                        check = self.guard.validate_for_scan(str(fpath), scope="proxy_log_cleanup")
                        if not check.allowed:
                            continue
                        try:
                            st = fpath.stat(follow_symlinks=False)
                        except OSError:
                            continue
                        age_days = round((now - st.st_mtime) / 86400.0, 1)
                        if st.st_size <= 10 * 1024 * 1024 and age_days <= 7.0:
                            continue
                        results.append(
                            CleanupItem(
                                id=_item_id("proxy_logs", check.real_path),
                                category="proxy_logs",
                                category_label="代理膨胀日志专清",
                                name=f"{label} / {fname}",
                                path=check.real_path,
                                size_bytes=st.st_size,
                                size_human=format_bytes(st.st_size),
                                what_is_it=f"代理客户端生成的历史纯文本日志（{age_days} 天前，仅此 .log 文件，配置与节点订阅绝对锁定）。",
                                risk_level="medium",
                                after_delete="仅清理膨胀的纯文本日志，所有 .yaml/.json/.conf/.mmdb 订阅与规则零触碰。",
                                default_checked=False,
                                running_app=check.running_app,
                                is_blocked=False,
                                block_reason=None,
                                scope="proxy_log_cleanup",
                                modified_days_ago=age_days,
                            )
                        )
            except OSError:
                continue
        return results

    def _scan_old_installers(self) -> list[CleanupItem]:
        results: list[CleanupItem] = []
        downloads_dir = self.home / "Downloads"
        if not downloads_dir.is_dir():
            return results

        now = time.time()
        try:
            with os.scandir(downloads_dir) as it:
                for entry in it:
                    if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                        continue
                    if entry.name.startswith("."):
                        continue
                    fpath = Path(entry.path)
                    if fpath.suffix.lower() not in (".dmg", ".pkg", ".xip"):
                        continue
                    try:
                        st = fpath.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    age_days = (now - st.st_mtime) / 86400.0
                    if age_days <= 14.0:
                        continue
                    check = self.guard.validate_for_scan(str(fpath), scope="auto_cleanup")
                    if not check.allowed:
                        continue
                    results.append(
                        CleanupItem(
                            id=_item_id("old_installers", check.real_path),
                            category="old_installers",
                            category_label="Downloads 旧安装包 (>14天)",
                            name=entry.name,
                            path=check.real_path,
                            size_bytes=st.st_size,
                            size_human=format_bytes(st.st_size),
                            what_is_it=f"下载目录中超过 {int(age_days)} 天未修改的 macOS 安装包（{fpath.suffix.lower()}）。",
                            risk_level="medium",
                            after_delete="移入废纸篓不会影响已安装到「应用程序」的软件，如需重装可再下载。",
                            default_checked=False,
                            scope="auto_cleanup",
                            modified_days_ago=round(age_days, 1),
                        )
                    )
        except OSError:
            pass
        return results

    def _scan_incomplete_downloads(self) -> list[CleanupItem]:
        """Scan >7d incomplete download fragments (.crdownload/.download/.part) in ~/Downloads."""
        results: list[CleanupItem] = []
        downloads_dir = self.home / "Downloads"
        if not downloads_dir.is_dir():
            return results

        now = time.time()
        try:
            with os.scandir(downloads_dir) as it:
                for entry in it:
                    if entry.is_symlink() or entry.name.startswith("."):
                        continue
                    fpath = Path(entry.path)
                    ext = fpath.suffix.lower()
                    if ext not in INCOMPLETE_DOWNLOAD_EXTS:
                        continue
                    is_regular = entry.is_file(follow_symlinks=False)
                    is_safari_bundle = entry.is_dir(follow_symlinks=False) and ext == ".download"
                    if not (is_regular or is_safari_bundle):
                        continue
                    try:
                        st = fpath.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    age_days = (now - st.st_mtime) / 86400.0
                    if age_days <= 7.0:
                        continue
                    size_b = get_path_size_bytes(fpath)
                    if size_b < 512:
                        continue
                    check = self.guard.validate_for_scan(str(fpath), scope="auto_cleanup")
                    if not check.allowed:
                        continue
                    results.append(
                        CleanupItem(
                            id=_item_id("old_installers", check.real_path),
                            category="old_installers",
                            category_label="未完成下载残留 (>7天)",
                            name=entry.name,
                            path=check.real_path,
                            size_bytes=size_b,
                            size_human=format_bytes(size_b),
                            what_is_it=(
                                f"下载目录中超过 {int(age_days)} 天未修改的断点文件（{ext}），"
                                "可能是中断未完成的下载残留，确认当前无下载任务后可移入废纸篓。"
                            ),
                            risk_level="medium",
                            after_delete="移入废纸篓后如仍需该文件可重新下载，不会影响已完成下载的文件。",
                            default_checked=False,
                            scope="auto_cleanup",
                            modified_days_ago=round(age_days, 1),
                        )
                    )
        except OSError:
            pass
        return results

    def _scan_app_residuals(self, cancel_event: threading.Event | None = None) -> list[CleanupItem]:
        """Scan explicitly safe app updater packages and media caches (never drafts/models/chats)."""
        results: list[CleanupItem] = []

        # 1. JianyingPro update.dmg* residual installers
        jy_download_dir = self.home / "Movies" / "JianyingPro" / "User Data" / "Download"
        if jy_download_dir.is_dir() and not jy_download_dir.is_symlink():
            try:
                with os.scandir(jy_download_dir) as it:
                    for entry in it:
                        if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                            continue
                        if entry.name.startswith(".") or not entry.name.lower().startswith("update.dmg"):
                            continue
                        fpath = Path(entry.path)
                        size_b = get_path_size_bytes(fpath)
                        if size_b < 1024:
                            continue
                        check = self.guard.validate_for_scan(str(fpath), scope="auto_cleanup")
                        if not check.allowed:
                            continue
                        running = check.running_app
                        is_blocked = bool(running)
                        can_quit, quit_bid = self._resolve_quit_capability(running, is_resident=False)
                        results.append(
                            CleanupItem(
                                id=_item_id("app_residuals", check.real_path),
                                category="app_residuals",
                                category_label="软件残留更新包",
                                name=f"剪映残留更新包 ({entry.name})",
                                path=check.real_path,
                                size_bytes=size_b,
                                size_human=format_bytes(size_b),
                                what_is_it="剪映更新下载残留的安装包文件（绝不触碰 Projects 草稿与 SupplysStore 本地模型）。",
                                risk_level="low",
                                after_delete="移入废纸篓不影响剪映工程草稿、素材与本地模型。",
                                default_checked=(not is_blocked),
                                running_app=running,
                                running_bundle_id=quit_bid,
                                can_graceful_quit=can_quit,
                                is_blocked=is_blocked,
                                block_reason=(
                                    f"检测到「{running}」正在运行，建议先退出后再清理"
                                    if running
                                    else None
                                ),
                                scope="auto_cleanup",
                            )
                        )
            except OSError:
                pass

        # 2. Explicit safe media/update residual directories
        res_targets: list[tuple[Path, Any, str, str, str, str, str, str]] = []
        for rel_path, title, cat_label, risk, what_is_it, after_del in APP_RESIDUAL_DIR_SPECS:
            target = self.home / rel_path
            if safe_stat_status(target) not in ("dir", "file"):
                continue
            check = self.guard.validate_for_scan(str(target), scope="auto_cleanup")
            if not check.allowed:
                continue
            res_targets.append((target, check, rel_path, title, cat_label, risk, what_is_it, after_del))

        res_sizes = batch_du_size_bytes(
            [t for t, *_ in res_targets],
            cancel_event=cancel_event,
            timeout=6.0,
            max_workers=4,
            chunk_size=16,
        )
        for target, check, rel_path, title, cat_label, risk, what_is_it, after_del in res_targets:
            size_b = res_sizes.get(str(target), 0)
            if size_b < 1024:
                continue
            running = check.running_app
            is_blocked = bool(running)
            is_resident_res = (
                "com.apple.wallpaper" in rel_path.lower()
                or bool(running and running.strip().lower() in SYSTEM_RESIDENT_DAEMONS)
            )
            can_quit, quit_bid = self._resolve_quit_capability(running, is_resident=is_resident_res)
            results.append(
                CleanupItem(
                    id=_item_id("app_residuals", check.real_path),
                    category="app_residuals",
                    category_label=cat_label,
                    name=title,
                    path=check.real_path,
                    size_bytes=size_b,
                    size_human=format_bytes(size_b),
                    what_is_it=what_is_it,
                    risk_level=risk,
                    after_delete=after_del,
                    default_checked=(risk == "low" and not is_blocked and not is_resident_res),
                    running_app=running,
                    running_bundle_id=quit_bid,
                    can_graceful_quit=can_quit,
                    is_blocked=is_blocked,
                    block_reason=(
                        f"检测到「{running}」正在运行，建议先退出后再清理" if running else None
                    ),
                    is_system_resident=is_resident_res,
                    scope="auto_cleanup",
                )
            )

        return results

    def _scan_dev_ai_caches(self, cancel_event: threading.Event | None = None) -> list[CleanupItem]:
        results: list[CleanupItem] = []
        dev_targets: list[tuple[str, Path, Any, bool]] = []
        seen_real: set[str] = set()
        for rel_path in DEV_AI_CACHE_REL_PATHS:
            target = self.home / rel_path
            if safe_stat_status(target) not in ("dir", "file"):
                continue
            check = self.guard.validate_for_scan(str(target), scope="auto_cleanup")
            if not check.allowed:
                continue
            seen_real.add(os.path.realpath(check.real_path))
            dev_targets.append((rel_path, target, check, rel_path in DEV_AI_MEDIUM_RISK_RELS))

        # Scan immediate subdirectories under ~/.cache so tool caches (torch, whisper, modelscope, etc.) are visible
        dot_cache_dir = self.home / ".cache"
        if safe_stat_status(dot_cache_dir) == "dir":
            low_risk_dot_cache = {"ruff", "pre-commit", "ms-playwright", "puppeteer", "bazel", "mypy", "fontconfig", "yarn", "eslint", "typescript"}
            try:
                with os.scandir(dot_cache_dir) as it:
                    for entry in it:
                        if cancel_event is not None and cancel_event.is_set():
                            raise ScanCancelledError("已停止当前扫描")
                        if entry.name.startswith(".") or entry.is_symlink():
                            continue
                        if not entry.is_dir(follow_symlinks=False):
                            continue
                        sub_p = Path(entry.path)
                        rel_sub = f".cache/{entry.name}"
                        check = self.guard.validate_for_scan(str(sub_p), scope="auto_cleanup")
                        if not check.allowed:
                            continue
                        rp = os.path.realpath(check.real_path)
                        if rp in seen_real:
                            continue
                        seen_real.add(rp)
                        is_med = entry.name.lower() not in low_risk_dot_cache
                        dev_targets.append((rel_sub, sub_p, check, is_med))
            except OSError:
                pass

        dev_sizes = batch_du_size_bytes(
            [t for _, t, _, _ in dev_targets],
            cancel_event=cancel_event,
            timeout=6.0,
            max_workers=4,
            chunk_size=16,
        )
        for rel_path, target, check, is_med in dev_targets:
            size_b = dev_sizes.get(str(target), 0)
            if size_b < 1024:
                continue
            if rel_path in DEV_AI_DESCRIPTIONS:
                name, what_is_it, after_del = DEV_AI_DESCRIPTIONS[rel_path]
            elif rel_path.startswith(".cache/"):
                sub_name = rel_path.split("/", 1)[1]
                name = f"{sub_name} 用户缓存 (~/.cache/{sub_name})"
                what_is_it = "存放开发工具或本地模型运行期间产生的缓存文件。"
                after_del = "默认不勾选；建议核对后按需清理，不影响已配置环境。"
            else:
                name = rel_path
                what_is_it = "开发或 AI 工具本地缓存目录。"
                after_del = "清理后相关工具按需重建缓存。"
            risk = "medium" if is_med else "low"
            running = check.running_app
            can_quit, quit_bid = self._resolve_quit_capability(running, is_resident=False)
            results.append(
                CleanupItem(
                    id=_item_id("dev_ai_cache", check.real_path),
                    category="dev_ai_cache",
                    category_label="开发与 AI 工具缓存",
                    name=name,
                    path=check.real_path,
                    size_bytes=size_b,
                    size_human=format_bytes(size_b),
                    what_is_it=what_is_it,
                    risk_level=risk,
                    after_delete=after_del,
                    default_checked=(risk == "low" and not bool(running)),
                    running_app=running,
                    running_bundle_id=quit_bid,
                    can_graceful_quit=can_quit,
                    is_blocked=bool(running),
                    block_reason=(
                        f"检测到「{running}」正在运行，建议先退出后再清理" if running else None
                    ),
                    scope="auto_cleanup",
                )
            )
        return results
