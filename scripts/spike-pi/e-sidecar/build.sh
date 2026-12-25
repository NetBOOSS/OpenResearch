#!/bin/zsh
# A6：sidecar 打包试验。
# 1) esbuild 把 e-sidecar/entry.mjs 与 pi 依赖打成一个 CJS 单文件（SEA 入口要求 CJS）；
# 2) node --build-sea 嵌进 node 可执行文件（Node 26 自带；postject 旧注法在 Node 26
#    会报 SEA magic 断言，见报告），产物 ad-hoc 重签名；
# 3) 体积对照：strip 之后再重签名（还能不能跑）、两种产物各 gzip 之后多大；
# 4) 量冷启动（node 直跑 bundle / SEA / strip 后的 SEA，selftest 不联网）；
# 5) 真栈验证（走 Splash），两种产物各跑一轮。
# 原始数字落在 $OUT/measurements.txt，由 summarize.mjs 汇总成 docs/reports/assets/p2a-e.json。
set -o pipefail
cd "$(dirname "$0")/.." || exit 2
OUT=/tmp/pr_smoke/p2a/sidecar
mkdir -p "$OUT"

# ---------- 1) esbuild bundle（CJS）----------
./node_modules/.bin/esbuild e-sidecar/entry.mjs --bundle --platform=node --format=cjs --outfile="$OUT/sidecar.cjs" --minify 2>"$OUT/esbuild.err"
BUNDLE_EXIT=$?
echo "bundle exit=$BUNDLE_EXIT size=$(stat -f %z "$OUT/sidecar.cjs" 2>/dev/null)"

# ---------- 2) Node SEA ----------
printf '{\n  "main": "%s/sidecar.cjs",\n  "output": "%s/sea-prep.blob",\n  "disableExperimentalSEAWarning": true\n}\n' "$OUT" "$OUT" > "$OUT/sea-config.json"
node --build-sea "$OUT/sea-config.json" 2>"$OUT/sea.err"
SEA_EXIT=$?
cp "$OUT/sea-prep.blob" "$OUT/paper-reader-agent"
chmod +x "$OUT/paper-reader-agent"
codesign --force --sign - "$OUT/paper-reader-agent" 2>>"$OUT/sea.err"
SIGN_EXIT=$?
echo "build-sea exit=$SEA_EXIT codesign exit=$SIGN_EXIT size=$(stat -f %z "$OUT/paper-reader-agent")"

# ---------- 3) 体积对照：strip 之后的 SEA（必须重签名才能跑）----------
cp "$OUT/paper-reader-agent" "$OUT/paper-reader-agent-stripped"
strip "$OUT/paper-reader-agent-stripped" 2>>"$OUT/sea.err"
STRIP_EXIT=$?
codesign --force --sign - "$OUT/paper-reader-agent-stripped" 2>>"$OUT/sea.err"
echo "strip exit=$STRIP_EXIT size=$(stat -f %z "$OUT/paper-reader-agent-stripped")"

gzip_bytes() { gzip -c "$1" | wc -c | tr -d ' '; }

# ---------- 4) 冷启动测量（selftest，不联网；新二进制的第一跑单独记）----------
{
  echo "node_bundle_size=$(stat -f %z "$OUT/sidecar.cjs")"
  echo "sea_size=$(stat -f %z "$OUT/paper-reader-agent")"
  echo "sea_stripped_size=$(stat -f %z "$OUT/paper-reader-agent-stripped")"
  echo "node_binary_size=$(stat -f %z "$(dirname "$(which node)")/node")"
  echo "sea_gzip_size=$(gzip_bytes "$OUT/paper-reader-agent")"
  echo "sea_stripped_gzip_size=$(gzip_bytes "$OUT/paper-reader-agent-stripped")"
  echo "node_bundle:$(node e-sidecar/measure.mjs --runs 5 -- node "$OUT/sidecar.cjs" --selftest)"
  echo "sea_binary:$(node e-sidecar/measure.mjs --runs 6 -- "$OUT/paper-reader-agent" --selftest)"
  echo "sea_stripped:$(node e-sidecar/measure.mjs --runs 6 -- "$OUT/paper-reader-agent-stripped" --selftest)"
} > "$OUT/measurements.txt"
cat "$OUT/measurements.txt"

# ---------- 5) 真栈验证（走 Splash）----------
"$OUT/paper-reader-agent" --ask 用一句话说明什么是知识蒸馏。 > "$OUT/ask-result.txt" 2>&1
echo "ask exit=$? $(head -c 300 "$OUT/ask-result.txt")"
"$OUT/paper-reader-agent-stripped" --ask 用一句话说明什么是知识蒸馏。 > "$OUT/ask-result-stripped.txt" 2>&1
echo "ask (stripped) exit=$? $(head -c 300 "$OUT/ask-result-stripped.txt")"
