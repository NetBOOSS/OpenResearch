#!/bin/zsh
# 构建 e/h 的探针 .app（p2a-mini）。图标直接拷产品现成的，sidecar 拷 e-sidecar/build.sh 的产物；
# 这两样都不入库（见仓库 .gitignore）。
# 用法：zsh build.sh [stripped]     带 stripped 就打 strip + 重签名后的 SEA
set -o pipefail
cd "$(dirname "$0")" || exit 2
ROOT=../../..
SIDE=/tmp/pr_smoke/p2a/sidecar
VARIANT=${1:-}

if [[ "$VARIANT" == stripped ]]; then
  SIDECAR="$SIDE/paper-reader-agent-stripped"
elif [[ -z "$VARIANT" ]]; then
  SIDECAR="$SIDE/paper-reader-agent"
else
  echo "用法：zsh build.sh [stripped]" >&2
  exit 2
fi
[[ -x "$SIDECAR" ]] || { echo "找不到 sidecar：$SIDECAR（先跑 zsh e-sidecar/build.sh）" >&2; exit 1; }
[[ -d node_modules ]] || pnpm install --frozen-lockfile || exit 1

mkdir -p src-tauri/icons src-tauri/binaries
cp "$ROOT"/src-tauri/icons/{32x32.png,128x128.png,128x128@2x.png,icon.icns,icon.ico} src-tauri/icons/ || exit 1
cp "$SIDECAR" src-tauri/binaries/paper-reader-agent-aarch64-apple-darwin || exit 1

CARGO_TARGET_DIR=/tmp/pr_smoke/p2a/tauri-target pnpm tauri build
