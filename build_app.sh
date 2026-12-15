#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

MAKE_DMG=0
DEFAULT_VER="$(tr -d '[:space:]' < "$SCRIPT_DIR/VERSION" 2>/dev/null || echo 1.0.2)"
RAW_VERSION="${KLEAR_VERSION:-$DEFAULT_VER}"
VERSION_EXPLICIT=0
TARGET_ARCH="${KLEAR_ARCH:-$(uname -m)}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dmg)
      MAKE_DMG=1
      shift
      ;;
    --version)
      if [ "$#" -lt 2 ]; then
        echo "[Klear] --version 需要指定版本号"
        exit 1
      fi
      RAW_VERSION="$2"
      VERSION_EXPLICIT=1
      shift 2
      ;;
    --arch)
      if [ "$#" -lt 2 ]; then
        echo "[Klear] --arch 需要指定架构（如 arm64 / x86_64）"
        exit 1
      fi
      TARGET_ARCH="$2"
      shift 2
      ;;
    -h|--help)
      echo "用法: ./build_app.sh [--dmg] [--version v${DEFAULT_VER#v}] [--arch arm64|x86_64]"
      exit 0
      ;;
    *)
      echo "[Klear] 未知参数: $1"
      exit 1
      ;;
  esac
done

APP_VERSION="${RAW_VERSION#v}"
DMG_VERSION="v${APP_VERSION}"
if [ "$VERSION_EXPLICIT" -eq 1 ] && [ "$APP_VERSION" != "${DEFAULT_VER#v}" ]; then
  echo "[Klear] 版本不一致：--version ($APP_VERSION) 与 VERSION 文件 (${DEFAULT_VER#v}) 不匹配，请先同步 VERSION 文件。"
  exit 1
fi
HOST_ARCH="$(uname -m)"
if [ "$TARGET_ARCH" != "$HOST_ARCH" ]; then
  echo "[Klear] 架构不匹配：当前宿主机为 ${HOST_ARCH}，无法直接打包原生 ${TARGET_ARCH} 二进制（请使用 --arch ${HOST_ARCH} 或在对应架构 Mac 构建）。"
  exit 1
fi

_is_usable_python() {
  local cand="$1"
  [ -n "$cand" ] && [ -x "$cand" ] || return 1
  if [ "$cand" = "/usr/bin/python3" ] && ! xcode-select -p >/dev/null 2>&1; then
    return 1
  fi
  "$cand" -c 'import sys, venv; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1
}

_find_system_python() {
  local cand=""
  for cand in \
    "${PYTHON_BIN:-}" \
    "/opt/homebrew/bin/python3.13" \
    "/opt/homebrew/bin/python3.12" \
    "/opt/homebrew/bin/python3.11" \
    "/opt/homebrew/bin/python3.10" \
    "/opt/homebrew/bin/python3" \
    "/usr/local/bin/python3.13" \
    "/usr/local/bin/python3.12" \
    "/usr/local/bin/python3.11" \
    "/usr/local/bin/python3.10" \
    "/usr/local/bin/python3" \
    "/Library/Frameworks/Python.framework/Versions/3.13/bin/python3" \
    "/Library/Frameworks/Python.framework/Versions/3.12/bin/python3" \
    "/Library/Frameworks/Python.framework/Versions/3.11/bin/python3" \
    "$(command -v python3.13 || true)" \
    "$(command -v python3.12 || true)" \
    "$(command -v python3.11 || true)" \
    "$(command -v python3.10 || true)" \
    "$(command -v python3 || true)"; do
    if _is_usable_python "$cand"; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

VENV_PYTHON="$SCRIPT_DIR/.venv/bin/python"
if [ -n "${PYTHON_BIN:-}" ]; then
  if ! _is_usable_python "$PYTHON_BIN"; then
    echo "[Klear] 指定的 PYTHON_BIN 不可用（需 Python 3.10+ 且包含 venv 模块）: $PYTHON_BIN"
    exit 1
  fi
  if [ -x "$VENV_PYTHON" ] && [ "$PYTHON_BIN" = "$VENV_PYTHON" ]; then
    ACTIVE_PYTHON="$VENV_PYTHON"
  else
    if [ -d "$SCRIPT_DIR/.venv" ] && ! _is_usable_python "$VENV_PYTHON"; then
      echo "[0/5] 检测到已损坏的 .venv，正在清理重建..."
      rm -rf "$SCRIPT_DIR/.venv"
    fi
    if [ ! -d "$SCRIPT_DIR/.venv" ]; then
      echo "[0/5] 使用指定 PYTHON_BIN ($PYTHON_BIN) 初始化独立虚拟环境 (.venv)..."
      "$PYTHON_BIN" -m venv "$SCRIPT_DIR/.venv"
    fi
    ACTIVE_PYTHON="$VENV_PYTHON"
  fi
elif [ -x "$VENV_PYTHON" ] && _is_usable_python "$VENV_PYTHON"; then
  ACTIVE_PYTHON="$VENV_PYTHON"
else
  if [ -d "$SCRIPT_DIR/.venv" ]; then
    echo "[0/5] 检测到已损坏或不兼容的 .venv，正在重建..."
    rm -rf "$SCRIPT_DIR/.venv"
  fi
  HOST_PYTHON="$(_find_system_python || true)"
  if [ -z "$HOST_PYTHON" ]; then
    echo "[Klear] 未检测到可用的 Python 3.10+ 运行环境（已跳过 /usr/bin/python3 占位符）。"
    echo "        请通过 Homebrew 安装: brew install python@3.11，或设置 PYTHON_BIN 环境变量。"
    exit 1
  fi
  echo "[0/5] 首次初始化独立虚拟环境 (.venv) using $HOST_PYTHON..."
  "$HOST_PYTHON" -m venv "$SCRIPT_DIR/.venv"
  ACTIVE_PYTHON="$VENV_PYTHON"
fi

PYINSTALLER_BIN="$(dirname "$ACTIVE_PYTHON")/pyinstaller"

echo "[1/5] 检查 PyWebView 与 PyInstaller 打包依赖..."
if ! "$ACTIVE_PYTHON" -c "import fastapi, uvicorn, send2trash, psutil, webview, PyInstaller, objc, Cocoa, WebKit, Quartz" >/dev/null 2>&1; then
  "$ACTIVE_PYTHON" -m pip install --upgrade pip >/dev/null 2>&1 || true
  "$ACTIVE_PYTHON" -m pip install -r "$SCRIPT_DIR/requirements-desktop.txt"
fi

echo "[2/5] 生成 macOS 应用图标 (assets/Klear.icns)..."
"$ACTIVE_PYTHON" "$SCRIPT_DIR/scripts/generate_icon.py"

echo "[3/5] 使用 PyInstaller (--onedir) 构建 dist/Klear.app..."
rm -rf "$SCRIPT_DIR/build" "$SCRIPT_DIR/dist" "$SCRIPT_DIR/Klear.spec"

if [ ! -x "$PYINSTALLER_BIN" ]; then
  PYINSTALLER_CMD=("$ACTIVE_PYTHON" -m PyInstaller)
else
  PYINSTALLER_CMD=("$PYINSTALLER_BIN")
fi

"${PYINSTALLER_CMD[@]}" \
  --onedir \
  --windowed \
  --noconfirm \
  --clean \
  --optimize 2 \
  --name "Klear" \
  --icon "$SCRIPT_DIR/assets/Klear.icns" \
  --osx-bundle-identifier "com.klear.app" \
  --add-data "$SCRIPT_DIR/frontend:frontend" \
  --add-data "$SCRIPT_DIR/VERSION:." \
  --hidden-import "uvicorn" \
  --hidden-import "uvicorn.logging" \
  --hidden-import "uvicorn.loops" \
  --hidden-import "uvicorn.loops.auto" \
  --hidden-import "uvicorn.loops.asyncio" \
  --hidden-import "uvicorn.protocols" \
  --hidden-import "uvicorn.protocols.http" \
  --hidden-import "uvicorn.protocols.http.auto" \
  --hidden-import "uvicorn.protocols.http.h11_impl" \
  --hidden-import "uvicorn.lifespan" \
  --hidden-import "uvicorn.lifespan.on" \
  --hidden-import "uvicorn.lifespan.off" \
  --hidden-import "fastapi" \
  --hidden-import "fastapi.responses" \
  --hidden-import "fastapi.staticfiles" \
  --hidden-import "starlette" \
  --hidden-import "starlette.responses" \
  --hidden-import "starlette.staticfiles" \
  --hidden-import "starlette.middleware" \
  --hidden-import "pydantic" \
  --hidden-import "pydantic_core" \
  --hidden-import "anyio" \
  --hidden-import "anyio._backends._asyncio" \
  --hidden-import "h11" \
  --hidden-import "webview" \
  --hidden-import "webview.platforms.cocoa" \
  --hidden-import "objc" \
  --hidden-import "Cocoa" \
  --hidden-import "Foundation" \
  --hidden-import "AppKit" \
  --hidden-import "WebKit" \
  --hidden-import "Quartz" \
  --hidden-import "PyObjCTools" \
  --hidden-import "PyObjCTools.AppHelper" \
  --hidden-import "send2trash" \
  --hidden-import "psutil" \
  --exclude-module "PIL" \
  --exclude-module "pygments" \
  --exclude-module "setuptools" \
  --exclude-module "pkg_resources" \
  --exclude-module "distutils" \
  --exclude-module "PyInstaller" \
  --exclude-module "httpx" \
  --exclude-module "httpcore" \
  --exclude-module "starlette.testclient" \
  --exclude-module "fastapi.testclient" \
  --exclude-module "unittest" \
  --exclude-module "pydoc_data" \
  --exclude-module "pydantic.v1" \
  --exclude-module "pytest" \
  --exclude-module "_pytest" \
  --exclude-module "tkinter" \
  --exclude-module "pip" \
  --exclude-module "webview.platforms.winforms" \
  --exclude-module "webview.platforms.edgechromium" \
  --exclude-module "webview.platforms.gtk" \
  --exclude-module "webview.platforms.qt" \
  --exclude-module "webview.platforms.android" \
  --exclude-module "webview.platforms.mshtml" \
  --exclude-module "clr" \
  --exclude-module "pythonnet" \
  --exclude-module "_codecs_jp" \
  --exclude-module "_codecs_hk" \
  --exclude-module "_codecs_cn" \
  --exclude-module "_codecs_kr" \
  --exclude-module "_codecs_tw" \
  --exclude-module "_codecs_iso2022" \
  --exclude-module "_multibytecodec" \
  --exclude-module "lzma" \
  --exclude-module "_lzma" \
  --exclude-module "bz2" \
  --exclude-module "_bz2" \
  --exclude-module "sqlite3" \
  --exclude-module "_sqlite3" \
  --exclude-module "readline" \
  --exclude-module "pdb" \
  --exclude-module "doctest" \
  --exclude-module "difflib" \
  --exclude-module "ftplib" \
  --exclude-module "imaplib" \
  --exclude-module "poplib" \
  --exclude-module "smtplib" \
  --exclude-module "telnetlib" \
  --exclude-module "nntplib" \
  --exclude-module "xmlrpc" \
  --exclude-module "turtle" \
  --exclude-module "turtledemo" \
  --exclude-module "venv" \
  --exclude-module "ensurepip" \
  --exclude-module "lib2to3" \
  --exclude-module "idlelib" \
  --exclude-module "test" \
  --exclude-module "pydoc" \
  --exclude-module "uvicorn.protocols.websockets" \
  --exclude-module "uvicorn.protocols.websockets.auto" \
  --exclude-module "websockets" \
  --exclude-module "wsproto" \
  --exclude-module "watchfiles" \
  --exclude-module "uvloop" \
  --exclude-module "httptools" \
  --exclude-module "yaml" \
  --exclude-module "dotenv" \
  --exclude-module "multipart" \
  "$SCRIPT_DIR/desktop_app.py"

rm -rf "$SCRIPT_DIR/dist/Klear"
APP_BUNDLE="$SCRIPT_DIR/dist/Klear.app"
PLIST_PATH="$APP_BUNDLE/Contents/Info.plist"

echo "[4/5] 完善 Info.plist 元数据..."
"$ACTIVE_PYTHON" - "$PLIST_PATH" "$APP_VERSION" <<'PY'
import plistlib
import sys
from pathlib import Path

plist_path = Path(sys.argv[1])
short_ver = sys.argv[2]
with open(plist_path, "rb") as f:
    info = plistlib.load(f)

info.update(
    {
        "CFBundleIdentifier": "com.klear.app",
        "CFBundleName": "Klear",
        "CFBundleDisplayName": "Klear",
        "CFBundleShortVersionString": short_ver,
        "CFBundleVersion": short_ver,
        "NSHighResolutionCapable": True,
        "LSMinimumSystemVersion": "12.0",
        "LSApplicationCategoryType": "public.app-category.utilities",
        "NSPrincipalClass": "NSApplication",
    }
)

with open(plist_path, "wb") as f:
    plistlib.dump(info, f)
PY

echo "[5/5] 执行代码签名并校验完整性..."
SIGN_IDENTITY="${KLEAR_SIGN_IDENTITY:-}"
if [ -n "${SIGN_IDENTITY}" ]; then
  if security find-identity -v -p codesigning 2>/dev/null | grep -F "\"${SIGN_IDENTITY}\"" >/dev/null 2>&1; then
    echo "      使用指定证书「${SIGN_IDENTITY}」签名..."
    codesign --force --deep --sign "${SIGN_IDENTITY}" "$APP_BUNDLE"
  else
    echo "      未检测到指定证书「${SIGN_IDENTITY}」，平滑降级使用 ad-hoc 签名 (-)..."
    codesign --force --deep --sign - "$APP_BUNDLE"
  fi
elif security find-identity -v -p codesigning 2>/dev/null | grep -F "\"Klear Local\"" >/dev/null 2>&1; then
  echo "      检测到本机固定证书「Klear Local」，正在签名以保持系统磁盘权限稳定..."
  codesign --force --deep --sign "Klear Local" "$APP_BUNDLE"
else
  echo "      未检测到「Klear Local」证书，平滑降级使用临时 ad-hoc 签名 (-)。"
  codesign --force --deep --sign - "$APP_BUNDLE"
fi
codesign --verify --deep --strict "$APP_BUNDLE"

echo ""
echo "✅ 构建成功: $APP_BUNDLE"
echo "   可将其拖入 /Applications（应用程序），并在「系统设置 -> 隐私与安全性 -> 完全磁盘访问权限」中添加 Klear.app。"

if [ "$MAKE_DMG" -eq 1 ]; then
  echo ""
  "$SCRIPT_DIR/scripts/build_dmg.sh" "$APP_BUNDLE" "$DMG_VERSION" "$TARGET_ARCH"
fi
