#!/usr/bin/env bash
# 清理构建快照：src-tauri/target/<profile>/build/<包名>/ 下每个只保留修改时间最新的一份。
# 背景：Tauri/cargo 的 build 脚本在前端 dist/或配置指纹变化时会多存一份完整快照（单份 1–2G），
# 开发密集时一天可攒数份。owner 立规（2026-12-29）：每次 build 完只留最新一份。
# 用法：scripts/prune-build-snaps.sh        # 手动跑，或在构建流程末尾调用
set -euo pipefail
cd "$(dirname "$0")/.."

for profile in debug release; do
  dir="src-tauri/target/$profile/build"
  [ -d "$dir" ] || continue
  for pkg in "$dir"/*/; do
    [ -d "$pkg" ] || continue
    latest=""
    count=0
    for snap in "$pkg"*/; do
      [ -d "$snap" ] || continue
      count=$((count + 1))
      if [ -z "$latest" ] || [ "$snap" -nt "$latest" ]; then
        latest="$snap"
      fi
    done
    [ "$count" -gt 1 ] || continue
    for snap in "$pkg"*/; do
      [ "$snap" = "$latest" ] && continue
      rm -rf "$snap"
      echo "pruned: $snap"
    done
    echo "kept:   $latest"
  done
done
