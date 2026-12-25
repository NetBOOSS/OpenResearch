# pi sidecar（二期 B0/B3/B4）

主应用（Tauri/Rust）与 pi 之间的桥：一个 Node SEA 单文件可执行，由主应用作为子进程拉起，
双方在 **stdio 上按行交换 JSON**。pi 的 Agent 循环跑在这里（`@earendil-works/pi-agent-core`

- `pi-ai`，压缩函数取自 `pi-coding-agent`），配置与历史每轮由主应用传入，会话与压缩状态
  都由主应用持有（应用是唯一权威，sidecar 无状态）。

## 构建（B0 产物管线）

```
pnpm sidecar:build           # = zsh sidecar/build.sh：esbuild → node --build-sea → 签名 → strip → 重签名
pnpm sidecar:ensure          # 目标已存在就跳过（tauri dev 的 beforeDevCommand 用它）
pnpm --dir sidecar test      # node --test（压缩模块的单元测试，不联网）
```

产物落在 `src-tauri/binaries/pi-agent-aarch64-apple-darwin`（不入库；`tauri.conf.json` 的
`externalBin` 引用它，打出来的 .app 里与主程序同目录）。**strip 之后必须重签名**，否则
SEA 识别失效、二进制退化成普通 node（P2A 报告「五」踩过）。postject 在 Node 26 上不可用。

`cargo test` / `clippy` 不依赖真实产物：`src-tauri/build.rs` 会在二进制缺失时放一个占位
脚本，让没跑过 sidecar 构建的机器也能编译测试；真正的产物由 `tauri build` 的
`beforeBuildCommand` 自动生成。

## 协议

主应用 → sidecar（stdin，每行一条）：

| 消息       | 字段                                                                                                                                                                                                                                          | 说明                             |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `selftest` | —                                                                                                                                                                                                                                             | 自检（不联网），回 `selftest_ok` |
| `turn`     | `id`、`provider{baseUrl,apiKey,model,providerType,contextWindow?,maxTokens?}`、`systemPrompt`、`messages[{role,content}]`（全量历史）、`compaction{summary,coveredCount,baselineTokens,baselineMessageCount}`、`text`、`thinking("on"/"off")` | 跑一轮；一次只允许一轮           |
| `cancel`   | `id`                                                                                                                                                                                                                                          | 取消进行中的那轮（不杀进程）     |
| `shutdown` | —                                                                                                                                                                                                                                             | 优雅退出                         |

sidecar → 主应用（stdout，每行一条）：

| 消息                                  | 说明                                                                                                                                                           |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ready`                               | 启动完成（带各依赖版本）                                                                                                                                       |
| `pi`                                  | 蒸馏后的 pi 事件（见下），主应用侧做事件归一化（B2）                                                                                                           |
| `compacting` `{on}`                   | 压缩开始 / 结束（界面「压缩中」，看门狗停表）                                                                                                                  |
| `compaction` `{summary,coveredCount}` | 压缩一发生就发，主应用立刻落库（B4 约束 2）                                                                                                                    |
| `turn_done`                           | 一轮结束：`stop(stop/aborted/error)`、`content`、`reasoning`、`model`、`contextTokens`（下一轮 baseline 的服务商口径）、`baselineMessageCount`、失败时 `error` |
| `fatal`                               | 入口级失败                                                                                                                                                     |

蒸馏后的 pi 事件（`pi.event`）只保留前端要用的字段：`agent_start`、`turn_start`、
`message_update{inner:text_delta/thinking_delta,text_start,delta}`、
`message_end{stopReason,model,usage,toolCalls}`、`turn_end{stopReason}`、
`agent_end{messageCount}`、`tool_execution_start{toolName,args}`、
`tool_execution_end{toolName,isError,durationMs}`。原始 `message_update` 带整条 partial
消息，每个增量全量发，管道上吃不消，所以蒸馏在 sidecar 侧做。

## 压缩（B4，src/compaction.mjs）

官方纯函数（`shouldCompact` / `estimateTokens` / `generateSummaryWithUsage`）+ 自接胶水，
五条约束见模块头注释。要点：token 用服务商回报的口径（本轮内的 usage；跨轮用应用传回的
baseline）；摘要与覆盖位置由应用持久化、每轮传回；切点只落 user 消息；保留量约阈值 17%；
压缩期间发 `compacting` 状态。沿自阶段 A 的 `scripts/spike-pi/lib/compaction-glue.mjs`，
P2A 报告「四」有完整实测。
