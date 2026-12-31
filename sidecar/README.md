# pi sidecar（二期 B0/B3/B4，D 起带工具；三期 R2 起只服务 pi）

主应用（Tauri/Rust）与 pi 之间的桥：一个 Node SEA 单文件可执行，由主应用作为子进程拉起，
双方在 **stdio 上按行交换 JSON**。pi 的 Agent 循环跑在这里（`@earendil-works/pi-agent-core`
与 `pi-ai`，压缩函数取自 `pi-coding-agent`），配置与历史每轮由主应用传入，会话与压缩状态
都由主应用持有（应用是唯一权威，sidecar 无状态）。

二期 D 起 sidecar 还承担两件事：**只读工具与联动 / 写工具**（`AgentTool` 定义在
`src/tools.mjs`，执行经本机 IPC 的工具桥进主应用，见下）与**学术检索**
（`src/academic.mjs`，二期 E4：arXiv / Semantic Scholar / OpenAlex 三个公开 API 的直调，
sidecar 自己出网；三期 R5-A/A4 起检索之前先经工具桥的闸 `external_search`——桥按会话的
权限档决定直接放行还是先问读者，没放行就不出网）。（二期 D4 的 `--mcp-serve` 子命令——claude 与外部 Agent 经
它只读接入——在三期 R2/T1 随这两个后端一起退役，工具桥只服务 pi。）

## 构建（B0 产物管线）

```
pnpm sidecar:build           # = node sidecar/build.mjs：esbuild → node --build-sea
                             # macOS 再签名 → strip → 重签名；Windows 产出 .exe
pnpm sidecar:ensure          # 已有真产物（大于 1 MiB）就跳过，占位文件不算
pnpm --dir sidecar test      # node --test（压缩模块的单元测试，不联网）
```

`pnpm --dir sidecar test` 走 `run-tests.mjs`，有两道时限：每个用例 60 秒；整个运行 180 秒，到点整组终止、
以 1 退出。只有前者不够——超时的用例会被记成失败，但它里面还在跑的等待循环会让测试进程不退出。
没装依赖时，`test/00-dependencies.test.mjs` 会第一个报出「先执行 `pnpm install --dir sidecar`」。
（三期 R2/T4 之前，没装依赖的工作区里 mcp-serve 的用例会无限等待，`node --test` 永远不结束；
那批用例已随外部 Agent 入口一起删除。）直接跑 `node --test` 只有逐用例的超时，没有总时限。

产物落在 `src-tauri/binaries/pi-agent-<triple>`（Windows 为 `pi-agent-<triple>.exe`，均不入库；
`tauri.conf.json` 的 `externalBin` 引用它，包内与主程序同目录）。macOS **strip 之后必须重签名**，否则
SEA 识别失效、二进制退化成普通 node（P2A 报告「五」踩过）。postject 在 Node 26 上不可用。

`cargo test` / `clippy` 不依赖真实产物：`src-tauri/build.rs` 会在二进制缺失时放一个占位
脚本，让没跑过 sidecar 构建的机器也能编译测试；真正的产物由 `tauri build` 的
`beforeBuildCommand` 自动生成。

## 协议

主应用 → sidecar（stdin，每行一条）：

| 消息       | 字段                                                                                                                                                                                                                                                                                                                            | 说明                                                                                                                                                                                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `selftest` | —                                                                                                                                                                                                                                                                                                                               | 自检（不联网），回 `selftest_ok`                                                                                                                                                                                                                                                               |
| `turn`     | `id`、`provider{baseUrl,apiKey,model,providerType,contextWindow?,maxTokens?}`、`systemPrompt`、`messages[{role,content,images?}]`（全量历史）、`compaction{summary,coveredCount,baselineTokens,baselineMessageCount}`、`text`、`images?`、`sessionRef`（审计里的调用方）、`bridgeRuntime`（工具桥运行时文件路径；给了才有工具） | 跑一轮；一次只允许一轮。没有思考开关：sidecar 一律不请求推理参数，关思考（一期的「快速回答」）由应用把那一轮改走直连。`images`（三期 R5-A/A3）是本轮附的图片 `[{mimeType,data}]`（data 是不带前缀的 base64），和 `text` 一起进本轮的 user 消息；历史消息的 `images` 同一形状，没有就不带这个键 |
| `cancel`   | `id`                                                                                                                                                                                                                                                                                                                            | 取消进行中的那轮（不杀进程）                                                                                                                                                                                                                                                                   |
| `shutdown` | —                                                                                                                                                                                                                                                                                                                               | 优雅退出                                                                                                                                                                                                                                                                                       |

sidecar → 主应用（stdout，每行一条）：

| 消息                                  | 说明                                                                                                                                                                                                     |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ready`                               | 启动完成（带各依赖版本）                                                                                                                                                                                 |
| `pi`                                  | 蒸馏后的 pi 事件（见下），主应用侧做事件归一化（B2）                                                                                                                                                     |
| `compacting` `{on}`                   | 压缩开始 / 结束（界面「压缩中」，看门狗停表）                                                                                                                                                            |
| `compaction` `{summary,coveredCount}` | 压缩一发生就发，主应用立刻落库（B4 约束 2）                                                                                                                                                              |
| `turn_done`                           | 一轮结束（权威结果）：`id`、`stop(stop/aborted/error)`、`content`、`reasoning`、`model`、`contextTokens`（下一轮 baseline 的服务商口径）、`baselineMessageCount`、模型层出错时 `error`（pi-ai 给的原因） |
| `fatal`                               | 入口级失败                                                                                                                                                                                               |

蒸馏后的 pi 事件（`pi.event`）只保留前端要用的字段：`agent_start`、`turn_start`、
`message_update{inner:text_delta/thinking_delta,text_start,delta}`、
`message_end` / `turn_end` 的 `{stopReason,errorMessage,model,usage,toolCalls}`、
`agent_end{messageCount}`、`tool_execution_start{toolCallId,toolName,args}`、
`tool_execution_end{toolCallId,toolName,isError,durationMs,headline,excerpt}`（`headline` 是结果
文本的首行，界面卡片的标题；`excerpt` 是结果开头 600 字，卡片展开后的摘要）。原始 `message_update` 带整条 partial
消息，每个增量全量发，管道上吃不消，所以蒸馏在 sidecar 侧做。

## 工具桥（二期 D3/D4；R2/T1 起只服务 pi）

工具本体全在主应用（Rust）里；sidecar 只是消费方。发现入口是运行时文件
`bridge.runtime`（主应用启动时写、退出即删；Unix 权限 0600，内容仍是 `{socket, token}`，
`socket` 在 Windows 指向 named pipe）：

- **pi 路线**：`turn` 消息带 `bridgeRuntime`（路径）时，`src/tools.mjs` 的 13 个
  `AgentTool`（8 个只读 + 二期 E 的 search_academic / open_paper / ask_user /
  append_note / import_papers）注册进 Agent 循环；执行时 `src/bridge-client.mjs` 每次调用起一条连接、
  一行请求一行应答（只读 12 秒上限；要读者确认的工具与外部检索的闸 165 秒——它们在桥
  那头等读者点头、下载 PDF），审计里的调用方是 `pi:<会话号>`。
  `beforeToolCall` 白名单只放行这 13 个名字（闸 `external_search` 不在其中：模型自己叫它
  会被拦下，只有 sidecar 替 search_academic 去调）。要不要先弹确认框由桥按会话的权限档
  决定（三期 R5-A/A4：请求批准 / 接受编辑 / 替我批准 / 完全访问），sidecar 不掺和。
- **claude / 外部 Agent 路线（已退役）**：二期 D4 曾有 `--mcp-serve` 子命令以 MCP
  server 身份在 stdio 上只读接入，claude（`--mcp-config`）与终端里的外部 Agent 都用它；
  三期 R2/T1 随这两个后端一起删除。审计表里历史的 `mcp` / `claude` / `codex` 调用方
  记录仍然可读。

请求一行 JSON：`{id, token, caller, tool, args, session_id}`（`session_id` 三期 R4/T4 起，
桥按它查会话的作用域与权限档）；应答一行：`{id, ok, text, truncated, chars}`；只有闸
`external_search` 的应答多一项 `granted`（放行与否，不给模型看）。
`chars` 是截断前的字符数；超过 20,000 时 `text` 被截到上限并带一句缩小范围的提示
（`truncated: true`）。令牌不符回 `{ok: false, code: "unauthorized"}`；令牌不符与未知工具
都记审计。

桥侧的令牌校验、审计与工具的实现（含读者确认通道）见 `src-tauri/src/bridge/`。

## 压缩（B4，src/compaction.mjs）

官方纯函数（`shouldCompact` / `estimateTokens` / `generateSummaryWithUsage`）+ 自接胶水，
五条约束见模块头注释。要点：token 用服务商回报的口径（本轮内的 usage；跨轮用应用传回的
baseline）；摘要与覆盖位置由应用持久化、每轮传回；切点只落 user 消息；保留量约阈值 17%；
压缩期间发 `compacting` 状态。沿自阶段 A 的 `scripts/spike-pi/lib/compaction-glue.mjs`，
P2A 报告「四」有完整实测。

B8 实测补上的三条（都有单元测试）：

- **分段摘要**。pi-ai 发请求前按「字符数 ÷ 3.5」估输入，估到窗口之外时把输出上限压到
  1 个 token，摘要请求必然以「撞上限」收场；而摘要没存下来，之后每一轮都重来、每一轮都
  降级。要摘要的那一段超过一次请求的预算（默认窗口 131,072 时约 11.2 万 token）时，在
  user 消息处切开，从最早的一段起依次摘要，后一段接着前一段的摘要更新。最多 4 段；再多时
  留最早的一段与最近的几段，中段的丢掉并在摘要里注明。
- **撞了输出上限但已经有正文**：当可用的摘要收下，截到 `MAX_SUMMARY_CHARS`（官方一律按
  失败处理）。正文不足 300 字符仍按失败。
- **做到一半失败**：已经摘要完的前几段照常生效（摘要与覆盖位置照常交给应用落库），没摘要
  到的部分原样留在上下文里，下一轮过阈值时接着压。
