#!/bin/zsh
# 起 p2a-mini 探针两次（open / 最小环境），把每次的输出拷成带名字的文件，供
# e-sidecar/summarize.mjs 读取。探针启动后自己写 app-probe.json 然后退出。
# 用法：zsh run-probe.sh [后缀]     后缀用来区分不同构建（例如 -stripped）
set -o pipefail
APP=/tmp/pr_smoke/p2a/tauri-target/release/bundle/macos/p2a-mini.app
EXE="$APP/Contents/MacOS/p2a-tauri-mini"
P2A=/tmp/pr_smoke/p2a
SUFFIX=${1:-}
OUT="$P2A/app-probe.json"

# 这次 .app 里打进的是哪个 sidecar、整个 .app 多大（构建后立刻记，免得后面被换掉）。
printf '{"appKib": %s, "externalBinBytes": %s}\n' \
  "$(du -sk "$APP" | cut -f1)" \
  "$(stat -f %z "$APP/Contents/MacOS/paper-reader-agent")" > "$P2A/app-probe-meta$SUFFIX.json"

wait_for_probe() {
  # 最多等 120 秒。
  local waited=0
  while [[ ! -f "$OUT" ]]; do
    sleep 0.2
    waited=$((waited + 1))
    if (( waited > 600 )); then
      echo "探针超时：没有写出 $OUT" >&2
      return 1
    fi
  done
  sleep 1
}

rm -f "$OUT"
open "$APP"
wait_for_probe || exit 1
cp "$OUT" "$P2A/app-probe-open$SUFFIX.json"

rm -f "$OUT"
env -i HOME="$HOME" USER="$USER" PATH=/usr/bin:/bin:/usr/sbin:/sbin "$EXE"
wait_for_probe || exit 1
cp "$OUT" "$P2A/app-probe-minimal$SUFFIX.json"

echo "probe done: suffix='$SUFFIX' meta=$(cat "$P2A/app-probe-meta$SUFFIX.json")"
