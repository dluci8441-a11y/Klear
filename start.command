#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# 1. Bypass proxy for loopback traffic so local UI/API works reliably in global/TUN proxy mode
export NO_PROXY="127.0.0.1,localhost,::1"
export no_proxy="127.0.0.1,localhost,::1"

# 2. Pick a real Python 3.10+ interpreter (skip uninitialized /usr/bin/python3 Xcode CLT stub)
PYTHON_BIN=""
for candidate in \
  "/opt/homebrew/bin/python3.12" \
  "/opt/homebrew/bin/python3.11" \
  "/opt/homebrew/bin/python3.10" \
  "/opt/homebrew/bin/python3" \
  "/usr/local/bin/python3.12" \
  "/usr/local/bin/python3.11" \
  "/usr/local/bin/python3.10" \
  "/usr/local/bin/python3" \
  "/Library/Frameworks/Python.framework/Versions/3.12/bin/python3" \
  "/Library/Frameworks/Python.framework/Versions/3.11/bin/python3" \
  "$(command -v python3.12 || true)" \
  "$(command -v python3.11 || true)" \
  "$(command -v python3 || true)"; do
  [ -n "$candidate" ] && [ -x "$candidate" ] || continue
  # /usr/bin/python3 on a blank macOS without Command Line Tools triggers an interactive popup
  if [ "$candidate" = "/usr/bin/python3" ] && ! xcode-select -p >/dev/null 2>&1; then
    continue
  fi
  if "$candidate" -c 'import sys, venv; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1; then
    PYTHON_BIN="$candidate"
    break
  fi
done

if [ -z "$PYTHON_BIN" ]; then
  echo "[Klear] 未检测到可用的 Python 3.10+ 运行环境（已跳过系统占位 /usr/bin/python3）。"
  echo "  安装方式二选一："
  echo "  1) Homebrew: brew install python@3.11"
  echo "  2) 前往 https://www.python.org/downloads/macos/ 下载官方 macOS 安装包"
  exit 1
fi

# 3. Auto-create virtual environment & install minimal core dependencies
if [ ! -d ".venv" ]; then
  echo "[Klear] 首次启动，正在创建独立虚拟环境 (.venv)..."
  "$PYTHON_BIN" -m venv .venv
fi

# shellcheck disable=SC1091
source .venv/bin/activate

if ! python -c "import fastapi, uvicorn, send2trash, psutil" >/dev/null 2>&1; then
  echo "[Klear] 正在安装核心依赖 (fastapi, uvicorn, send2trash, psutil)..."
  python -m pip install --upgrade pip >/dev/null 2>&1 || true
  pip install -r requirements.txt
fi

if [ -z "${KLEAR_PORT:-}" ]; then
  KLEAR_PORT="$(python -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
fi
export KLEAR_PORT
URL="http://127.0.0.1:${KLEAR_PORT}"
export KLEAR_ALLOWED_PORT="${KLEAR_PORT}"
export KLEAR_TOKEN="${KLEAR_TOKEN:-$(python -c 'import secrets; print(secrets.token_urlsafe(32))')}"
export KLEAR_BOOT_NONCE="${KLEAR_BOOT_NONCE:-$(python -c 'import secrets; print(secrets.token_urlsafe(32))')}"
echo "[Klear] 启动本地安全服务：$URL (仅绑定 127.0.0.1，零遥测，已启用一次性引导票据与随机会话鉴权)"

# Launch browser once server responds (pass token via curl stdin config so it never appears in ps argv)
(
  for _ in $(seq 1 30); do
    if printf 'header = "X-Klear-Token: %s"\n' "${KLEAR_TOKEN}" | curl --noproxy '*' -fsS --config - "${URL}/api/health" >/dev/null 2>&1; then
      open "${URL}/?boot_nonce=${KLEAR_BOOT_NONCE}"
      exit 0
    fi
    sleep 0.3
  done
) &

exec uvicorn backend.app:app --host 127.0.0.1 --port "$KLEAR_PORT"
