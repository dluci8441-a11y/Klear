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

echo "[DMG 1/4] 校验 $APP_BUNDLE 代码签名完整性..."
codesign --verify --deep --strict "$APP_BUNDLE"

DMG_NAME="Klear-${VERSION}-${ARCH}.dmg"
DMG_PATH="$ROOT_DIR/dist/$DMG_NAME"
STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/klear_dmg_staging.XXXXXX")"
chmod 755 "$STAGING_DIR"
RW_DMG_BASE="$(mktemp "${TMPDIR:-/tmp}/klear_dmg_rw.XXXXXX")"
RW_DMG="${RW_DMG_BASE}.dmg"
rm -f "$RW_DMG_BASE" "$RW_DMG"
MOUNT_DEV=""
MOUNT_DIR=""

cleanup() {
  if [ -n "${MOUNT_DEV:-}" ]; then
    hdiutil detach "$MOUNT_DEV" -quiet >/dev/null 2>&1 || hdiutil detach -force "$MOUNT_DEV" -quiet >/dev/null 2>&1 || true
    MOUNT_DEV=""
  fi
  rm -rf "$STAGING_DIR" "$RW_DMG" "$RW_DMG_BASE"
}
trap cleanup EXIT

echo "[DMG 2/4] 准备拖拽安装镜像内容 (Klear.app + Applications 快捷替身 + 商业级视觉资产)..."
ditto "$APP_BUNDLE" "$STAGING_DIR/Klear.app"
ln -s /Applications "$STAGING_DIR/Applications"

BG_FILE=""
if [ -f "$ROOT_DIR/assets/dmg_bg.png" ]; then
  mkdir -p "$STAGING_DIR/.background"
  if [ -f "$ROOT_DIR/assets/dmg_bg@2x.png" ] && command -v tiffutil >/dev/null 2>&1; then
    tiffutil -cathidpicheck "$ROOT_DIR/assets/dmg_bg.png" "$ROOT_DIR/assets/dmg_bg@2x.png" -out "$STAGING_DIR/.background/background.tiff"
    BG_FILE="background.tiff"
  else
    cp "$ROOT_DIR/assets/dmg_bg.png" "$STAGING_DIR/.background/background.png"
    BG_FILE="background.png"
  fi
fi

echo "[DMG 3/4] 构建可写镜像并应用 Finder 安装窗口排版..."
STAGE_MB="$(du -sm "$STAGING_DIR" | awk '{print $1}')"
hdiutil create \
  -volname "Klear" \
  -srcfolder "$STAGING_DIR" \
  -fs HFS+ \
  -fsargs "-c c=64,a=16,e=16" \
  -size "$((STAGE_MB + 34))m" \
  -format UDRW \
  -ov \
  "$RW_DMG" >/dev/null

ATTACH_OUT="$(hdiutil attach -readwrite -noverify -noautoopen "$RW_DMG")"
MOUNT_DEV="$(echo "$ATTACH_OUT" | awk '/^\/dev\//{print $1; exit}')"
MOUNT_DIR="$(echo "$ATTACH_OUT" | awk -F'\t' '/\/Volumes\//{print $NF; exit}')"
VOL_NAME="$(basename "$MOUNT_DIR")"

if [ "${KLEAR_DMG_SKIP_STYLE:-0}" != "1" ]; then
  if command -v osascript >/dev/null 2>&1; then
    BG_LINE=""
    if [ -n "$BG_FILE" ]; then
      BG_LINE="set background picture of viewOptions to file \".background:${BG_FILE}\""
    fi
    APPLESCRIPT="tell application \"Finder\"
  tell disk \"${VOL_NAME}\"
    open
    set current view of container window to icon view
    set toolbar visible of container window to false
    set statusbar visible of container window to false
    set the bounds of container window to {160, 140, 820, 588}
    set viewOptions to the icon view options of container window
    set arrangement of viewOptions to not arranged
    set icon size of viewOptions to 116
    set text size of viewOptions to 13
    ${BG_LINE}
    set position of item \"Klear.app\" of container window to {175, 200}
    set position of item \"Applications\" of container window to {485, 200}
    close
    open
    update without registering applications
    delay 1
    close
  end tell
end tell"

    if ! python3 -c '
import subprocess, sys
script = sys.stdin.read()
try:
    res = subprocess.run(["osascript", "-"], input=script, text=True, capture_output=True, timeout=25)
    if res.returncode != 0:
        sys.stderr.write(res.stderr or "osascript exited non-zero\n")
        sys.exit(res.returncode)
except subprocess.TimeoutExpired:
    sys.stderr.write("osascript timed out after 25s\n")
    sys.exit(124)
' <<< "$APPLESCRIPT"; then
      echo "⚠️  [Klear DMG] Finder 窗口排版跳过（无头 CI 或自动化权限受限），继续生成标准压缩镜像。"
    fi
  fi
fi

if [ -f "$ROOT_DIR/assets/Klear.icns" ]; then
  cp "$ROOT_DIR/assets/Klear.icns" "$MOUNT_DIR/.VolumeIcon.icns"
  test -f "$MOUNT_DIR/.VolumeIcon.icns"
fi

if command -v SetFile >/dev/null 2>&1; then
  if [ -f "$MOUNT_DIR/.VolumeIcon.icns" ]; then
    SetFile -a C "$MOUNT_DIR" || true
  fi
  if [ -d "$MOUNT_DIR/.background" ]; then
    SetFile -a V "$MOUNT_DIR/.background" || true
  fi
fi

rm -rf "$MOUNT_DIR/.fseventsd" 2>/dev/null || true
chmod -Rf go-w "$MOUNT_DIR" 2>/dev/null || true
sync
sleep 1

hdiutil detach "$MOUNT_DEV" -quiet >/dev/null 2>&1 || hdiutil detach -force "$MOUNT_DEV" -quiet >/dev/null 2>&1 || true
MOUNT_DEV=""

echo "[DMG 4/4] 压缩导出只读镜像 $DMG_PATH ..."
rm -f "$DMG_PATH" "${DMG_PATH}.sha256"
hdiutil convert "$RW_DMG" -format UDZO -imagekey zlib-level=9 -o "$DMG_PATH" >/dev/null

DMG_SIZE="$(du -h "$DMG_PATH" | awk '{print $1}')"
DMG_SHA256="$(shasum -a 256 "$DMG_PATH" | awk '{print $1}')"
printf "%s  %s\n" "$DMG_SHA256" "$DMG_NAME" > "${DMG_PATH}.sha256"

echo "✅ DMG 打包成功: $DMG_PATH"
echo "   文件大小: $DMG_SIZE"
echo "   SHA-256:  $DMG_SHA256"
