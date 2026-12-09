#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# 1. Bypass proxy for loopback traffic so local UI/API works reliably in global/TUN proxy mode
export NO_PROXY="127.0.0.1,localhost,::1"
export no_proxy="127.0.0.1,localhost,::1"

# 2. Reuse valid .venv if present, or pick a real Python 3.10+ interpreter (skip uninitialized /usr/bin/python3 stub)
_is_usable_python() {
  local cand="$1"
  [ -n "$cand" ] && [ -x "$cand" ] || return 1
  if [ "$cand" = "/usr/bin/python3" ] && ! xcode-select -p >/dev/null 2>&1; then
    return 1
  fi
  "$cand" -c 'import sys, venv; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1
}

if [ ! -x ".venv/bin/python" ] || ! _is_usable_python ".venv/bin/python"; then
  if [ -d ".venv" ]; then
    echo "[Klear] 检测到已损坏或不兼容的 .venv，正在清理重建..."
    rm -rf ".venv"
  fi
  PYTHON_BIN=""
  for candidate in \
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
    "$(command -v python3 || true)"; do
    if _is_usable_python "$candidate"; then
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

  echo "[Klear] 首次启动，正在创建独立虚拟环境 (.venv)..."
  "$PYTHON_BIN" -m venv .venv
fi

# shellcheck disable=SC1091
source .venv/bin/activate

if ! python -c "import fastapi, uvicorn, send2trash, psutil, PIL" >/dev/null 2>&1; then
  echo "[Klear] 正在安装核心依赖 (fastapi, uvicorn, send2trash, psutil, Pillow)..."
  python -m pip install --upgrade pip >/dev/null 2>&1 || true
  python -m pip install -r requirements.txt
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
  for _ in $(seq 1 60); do
    if printf 'header = "X-Klear-Token: %s"\n' "${KLEAR_TOKEN}" | curl --noproxy '*' -fsS --config - "${URL}/api/health" >/dev/null 2>&1; then
      open "${URL}/?boot_nonce=${KLEAR_BOOT_NONCE}"
      exit 0
    fi
    sleep 0.25
  done
) &

exec python -m uvicorn backend.app:app --host 127.0.0.1 --port "$KLEAR_PORT"
