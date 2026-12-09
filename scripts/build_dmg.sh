#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT_DIR"

APP_BUNDLE="${1:-$ROOT_DIR/dist/Klear.app}"
DEFAULT_VER="$(tr -d '[:space:]' < "$ROOT_DIR/VERSION" 2>/dev/null || echo 1.0.1)"
RAW_VERSION="${2:-${KLEAR_VERSION:-v${DEFAULT_VER#v}}}"
ARCH="${3:-${KLEAR_ARCH:-$(uname -m)}}"

if [ ! -d "$APP_BUNDLE" ]; then
  echo "[Klear DMG] 未找到应用包: $APP_BUNDLE"
  exit 1
fi

case "$RAW_VERSION" in
  v*) VERSION="$RAW_VERSION" ;;
  *) VERSION="v$RAW_VERSION" ;;
esac

echo "[DMG 1/3] 校验 $APP_BUNDLE 代码签名完整性..."
codesign --verify --deep --strict "$APP_BUNDLE"

DMG_NAME="Klear-${VERSION}-${ARCH}.dmg"
DMG_PATH="$ROOT_DIR/dist/$DMG_NAME"
STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/klear_dmg_staging.XXXXXX")"

cleanup() {
  rm -rf "$STAGING_DIR"
}
trap cleanup EXIT

echo "[DMG 2/3] 准备拖拽安装镜像内容 (Klear.app + Applications 快捷替身)..."
ditto "$APP_BUNDLE" "$STAGING_DIR/Klear.app"
ln -s /Applications "$STAGING_DIR/Applications"

echo "[DMG 3/3] 使用 macOS 原生 hdiutil 打包 $DMG_PATH ..."
rm -f "$DMG_PATH" "${DMG_PATH}.sha256"
hdiutil create \
  -volname "Klear" \
  -srcfolder "$STAGING_DIR" \
  -ov \
  -format UDZO \
  "$DMG_PATH" >/dev/null

DMG_SIZE="$(du -h "$DMG_PATH" | awk '{print $1}')"
DMG_SHA256="$(shasum -a 256 "$DMG_PATH" | awk '{print $1}')"
printf "%s  %s\n" "$DMG_SHA256" "$DMG_NAME" > "${DMG_PATH}.sha256"

echo "✅ DMG 打包成功: $DMG_PATH"
echo "   文件大小: $DMG_SIZE"
echo "   SHA-256:  $DMG_SHA256"
