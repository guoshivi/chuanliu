#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

BIN="./chuanliu"
if [[ ! -f "$BIN" ]]; then
  if [[ -f "./target/release/chuanliu" ]]; then
    BIN="./target/release/chuanliu"
  else
    echo "[川流不息] 未检测到编译好的 chuanliu，正在使用 cargo 编译 Release 版本..."
    cargo build --release
    BIN="./target/release/chuanliu"
  fi
fi

chmod +x "$BIN"
# Remove macOS quarantine attribute if present
xattr -dr com.apple.quarantine . 2>/dev/null || true

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "[提示] 未检测到 ffmpeg。如需使用图转视频/拼图/合规探测，请先在终端执行："
  echo "       brew install ffmpeg"
  echo ""
fi

URL="http://127.0.0.1:8765/dashboard"
echo "[川流不息] 正在启动本地工作台：$URL"

if [[ -d "/Applications/Ego.app" ]]; then
  (sleep 1 && open -a "Ego" "$URL") &
else
  (sleep 1 && open "$URL") &
fi

exec "$BIN" serve --host 127.0.0.1 --port 8765
