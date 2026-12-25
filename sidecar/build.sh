#!/bin/zsh
# B0：sidecar 产物管线（P2A 报告「八」3）。
# esbuild CJS 单文件 → node --build-sea → ad-hoc 签名 → strip → 重签名 →
# 拷入 ../src-tauri/binaries/pi-agent-<triple>（tauri.conf.json 的 externalBin 用）。
# postject 在 Node 26 上不可用（SEA magic 断言），别再试。
# 用法：zsh build.sh [--ensure]     --ensure：目标已存在就跳过（dev 启动加速）
set -o pipefail
cd "$(dirname "$0")" || exit 2
ROOT=..
OUT=/tmp/pr_smoke/p2b/sidecar
TRIPLE=aarch64-apple-darwin
TARGET="$ROOT/src-tauri/binaries/pi-agent-$TRIPLE"

if [[ "$1" == "--ensure" && -x "$TARGET" ]]; then
  echo "sidecar 已存在，--ensure 跳过构建：$TARGET"
  exit 0
fi
[[ -d node_modules ]] || pnpm install --frozen-lockfile || exit 1

mkdir -p "$OUT" "$ROOT/src-tauri/binaries"

# ---------- 1) esbuild bundle（CJS：SEA 入口要求 CJS 且禁顶层 await）----------
# banner + define：依赖里有模块在顶层做 fileURLToPath(import.meta.url)（找自己的包根），
# CJS 里 import.meta.url 是空的会直接崩；指到当前可执行文件上（SEA 里就是本产物）。
./node_modules/.bin/esbuild src/main.mjs --bundle --platform=node --format=cjs \
  --banner:js="var __SIDECAR_IMPORT_META_URL__ = require('url').pathToFileURL(process.execPath).href;" \
  --define:import.meta.url=__SIDECAR_IMPORT_META_URL__ \
  --outfile="$OUT/sidecar.cjs" --minify 2>"$OUT/esbuild.err"
BUNDLE_EXIT=$?
echo "bundle exit=$BUNDLE_EXIT size=$(stat -f %z "$OUT/sidecar.cjs" 2>/dev/null)"
[[ $BUNDLE_EXIT -eq 0 ]] || exit 1

# ---------- 2) Node SEA（Node 26 自带）----------
printf '{\n  "main": "%s/sidecar.cjs",\n  "output": "%s/sea-prep.blob",\n  "disableExperimentalSEAWarning": true\n}\n' "$OUT" "$OUT" > "$OUT/sea-config.json"
node --build-sea "$OUT/sea-config.json" 2>"$OUT/sea.err"
SEA_EXIT=$?
cp "$OUT/sea-prep.blob" "$TARGET"
chmod +x "$TARGET"
codesign --force --sign - "$TARGET" 2>>"$OUT/sea.err"
SIGN_EXIT=$?
echo "build-sea exit=$SEA_EXIT codesign exit=$SIGN_EXIT size=$(stat -f %z "$TARGET")"
[[ $SEA_EXIT -eq 0 && $SIGN_EXIT -eq 0 ]] || exit 1

# ---------- 3) strip 之后必须重签名，否则 SEA 识别失效、退化成普通 node ----------
cp "$TARGET" "$OUT/pi-agent-stripped"
strip "$OUT/pi-agent-stripped" 2>>"$OUT/sea.err"
STRIP_EXIT=$?
codesign --force --sign - "$OUT/pi-agent-stripped" 2>>"$OUT/sea.err"
RESIGN_EXIT=$?
cp "$OUT/pi-agent-stripped" "$TARGET"
chmod +x "$TARGET"
echo "strip exit=$STRIP_EXIT resign exit=$RESIGN_EXIT size=$(stat -f %z "$TARGET")"
[[ $STRIP_EXIT -eq 0 && $RESIGN_EXIT -eq 0 ]] || exit 1

# ---------- 4) 自检：产物要能以 SEA 形态跑起来（不联网）----------
SELFTEST=$("$TARGET" --selftest </dev/null 2>/dev/null | head -c 200)
echo "selftest: $SELFTEST"
[[ "$SELFTEST" == *'"ok"'* ]] || exit 3
