# P2A：pi 技术验证报告（二期阶段 A）

- 日期：2026-12-25　开发：claude worker
- 分支：`feature/p2-a-spike`（文档提交 `a94c901` + 本报告、脚本与证据；提交号是 2026-12-25 rebase 到 main `64b25fc` 之后的），脚本在 `scripts/spike-pi/`，证据在 `docs/reports/assets/p2a-*.json`
- 依据：`docs/二期开发任务清单.md` A1–A9、`docs/design/二期-agent架构.md` v0.2 第 9.1 节
- **总结论：六条全部「过」，claude 三个子项全部「过」。接法定案：SDK 直嵌 sidecar。建议进 B。**
- 报告里的每个数字都由 `docs/reports/assets/p2a-*.json` 的证据文件支撑；少数只在控制台出现过的数字会标「控制台记录」。

## 〇、环境与版本（A1 的一部分）

| 项 | 版本（精确锁定） |
| --- | --- |
| Node | v26.13.0（nvm，`scripts/spike-pi/package.json` 里 `engines >= 26`） |
| `@earendil-works/pi-agent-core` | 1.11.0 |
| `@earendil-works/pi-ai` | 1.11.0 |
| `@earendil-works/pi-mcp` | 1.11.0 |
| `@earendil-works/pi-coding-agent` | 1.11.0（压缩函数从这里导入；pi CLI 全局安装同为 1.11.0） |
| esbuild | 0.27.2（打包 sidecar） |
| Tauri | crate 2.13.1、CLI 2.13.1（探针 app 与产品一致） |
| claude CLI | 2.1.351（`~/.local/bin/claude`，走 owner 的 magpie 0.1.6651 网关） |

postject 1.0.0-alpha.6 试过之后弃用（「八」第 3 条、「十」第 8 条），已从依赖里移除。

包结构事实（读包源码与实测）：pi-agent-core 是薄库（Agent 循环 + 事件 + 工具 + 钩子，无压缩）；pi-ai 是多服务商层（`createProvider`/`createModels` 可接任意 OpenAI 兼容端点）；pi-mcp 是 MCP 客户端（`McpClient`、`StdioTransport`、`StreamableHttpTransport` 等）；pi-coding-agent 是 CLI + 高层 SDK（会话、压缩、无头模式都在这个包里导出）。

## 一、六条判定

| # | 验证项 | 判定 | 关键数字 |
| --- | --- | --- | --- |
| a | 最小 agent + 读库 AgentTool + 白名单拦截 | **过** | 无工具一轮 stop=stop（首 token 52 ms）；`search_library` 真实查 SQLite 成功（durationMs=1）；`read_paper_text` 被 `beforeToolCall` 拦下（isError=true），模型改用检索结果作答 |
| b | 事件流映射 | **过** | 一轮 42 行折叠时间线（455 条原始事件）；映射表见「三」 |
| c | 模型连通 | **过** | Splash 流式 3 轮：首 token 85 / 37 / 33 ms；DeepSeek 真实 Key 1 轮：ok、首 token 338 ms |
| d | 上下文压缩 | **过** | 12.5 万（估算）/ 23 万（服务商口径）token 的会话 → 官方摘要函数生成 1,335 字（12.0 s）→ 压缩后 20,529 token；SDK 集成 16 轮自动压缩 2 次、其余轮次复用摘要零停顿、答对最早的信息 |
| e | sidecar 打包 | **过** | 单文件 bundle 0.54 MiB；Node SEA 可执行 139.46 MiB（strip + 重签名后 101.93 MiB）；冷启动 selftest P50 32 ms（strip 版 29 ms）≈ node 直跑 bundle 的 31 ms；真模型轮 847 ms；Tauri externalBin 两种构建都在 .app 里跑通 |
| f | 接法定案 | **SDK 直嵌**（过） | 理由见「六」；无头 json 模式实测 748 ms/轮、事件齐全但缺工具层钩子 |

claude 子项：g 受控参数组合 **过**（类 Dock 的干净环境里 exit 0、`tools=[]`、`mcp_servers=[]`、0 次工具调用、模型名 `group/smart-split[1m]`）；h 打包版 .app 发现顺序 **过**（最小环境 PATH 找不到、固定目录与登录 shell 都找得到）；i 时延 **过**（冷启动 P50 5,848 ms / 常驻 P50 1,786 ms / --resume P50 5,355 ms）。

## 二、a + c：agent、工具与模型连通（A1 / A2 / A4）

### A1 无工具一轮

`node a-agent-tool.mjs` 第一阶段：Splash 上 stop=stop，首 token 52 ms（模型已热；本会话最冷的第一轮实测 3,768 ms，是 Splash 把模型唤醒的时间，控制台记录），usage in=4 / out=205（reasoning 63、cacheRead 64）。

### A2 读库工具与白名单拦截

- 临时库：`node:sqlite` 建在与一期 `0001_init.sql` 相同 schema 的临时库里，播种 5 篇文献（不碰 owner 真实库）。
- 工具 A `search_library`（**在白名单里**）：LIKE 检索标题/作者/年份/备注，返回文献卡片 JSON。
- 工具 B `read_paper_text`（**故意不在白名单里**）：正常实现，但 `beforeToolCall` 见名不在白名单就 `{ block: true, reason }`。
- 实测：模型先调 `search_library(query="Deep Residual Learning for Image Recognition")`（返回 1 条，durationMs=1），接着按我的要求调 `read_paper_text(paper_id=4, from_page=5, to_page=5)` → 被拦截，循环发出 isError=true 的工具结果 → 模型转而列出检索到的文献信息，并说明「读取正文的工具在本会话不可用，不能凭记忆编造原文」。拦截记录见证据里的 `blocks`。
- 这两层（只注册自有工具 + `beforeToolCall` 兜底）就是设计 4.2 说的权限系统，实测成立。

### A4 模型连通

- Splash（127.0.0.1:18000，只发请求）：pi-ai `createProvider` + openai-completions API 接上，3 轮流式全部 stop=stop，首 token 85 / 37 / 33 ms，整轮 509 / 628 / 921 ms；第 2、3 轮 cacheRead=32，llama.cpp 的提示缓存在生效。
- DeepSeek 真实 Key：`c2-deepseek.mjs` 运行时用 `fs` 读 `api_key.md`（解析 `## 服务商` + 裸 Key 行），1 轮 ok、首 token 338 ms、总 632 ms、in=22 / out=30；输出与证据里只有「deepseek + ok + sk-d…168f（35 位）+ 延迟」。权限分类器没有拦这一步（读文件的是测试程序本身，输出符合红线）；三家云端的完整连通 PM 已另行验证，不阻塞。

## 三、b：事件流映射（A3）

工具一轮的完整时间线（`formatTimeline` 的原样输出，连续同类增量折叠；原始 455 条在 `p2a-a.json`；`←` 后是我加的注）：

```
     0ms  agent_start
     0ms  turn_start
     0ms  message_start   ← 用户的提问入轨
     0ms  message_end
    11ms  message_start   ← 助手消息 #1
    48ms  message_update (thinking_start) 共 0 字
    48ms  message_update (thinking_delta) ×36 共 159 字
   403ms  message_update (toolcall_start) 共 0 字
   403ms  message_update (toolcall_delta) ×12 共 0 字
   573ms  message_update (thinking_end) 共 0 字
   573ms  message_update (toolcall_end) 共 0 字 → search_library
   573ms  message_end stop=toolUse usage(in=23 out=68 cacheRead=352) tools=[search_library]
   573ms  tool_execution_start → search_library
   577ms  tool_execution_end → search_library isError=false
   577ms  message_start   ← 工具结果入轨
   577ms  message_end
   577ms  turn_end stop=toolUse usage(in=23 out=68 cacheRead=352) tools=[search_library]
   577ms  turn_start
   586ms  message_start   ← 助手消息 #2
   723ms  message_update (thinking_start) 共 0 字
   723ms  message_update (thinking_delta) ×143 共 630 字
  2101ms  message_update (toolcall_start) 共 0 字
  2101ms  message_update (toolcall_delta) ×6 共 0 字
  2598ms  message_update (thinking_end) 共 0 字
  2598ms  message_update (toolcall_end) 共 0 字 → read_paper_text
  2598ms  message_end stop=toolUse usage(in=193 out=198 cacheRead=352) tools=[read_paper_text]
  2598ms  tool_execution_start → read_paper_text
  2599ms  tool_execution_end → read_paper_text isError=true   ← beforeToolCall 拦截（没有 durationMs）
  2599ms  message_start   ← 拦截结果入轨
  2599ms  message_end
  2599ms  turn_end stop=toolUse usage(in=193 out=198 cacheRead=352) tools=[read_paper_text]
  2599ms  turn_start
  2607ms  message_start   ← 助手消息 #3：最终回答
  2763ms  message_update (thinking_start) 共 0 字
  2763ms  message_update (thinking_delta) ×32 共 146 字
  3070ms  message_update (text_start) 共 0 字
  3070ms  message_update (text_delta) ×190 共 351 字
  4568ms  message_update (thinking_end) 共 0 字   ← 在流结束时才发，不在思考转正文的那一刻
  4568ms  message_update (text_end) 共 0 字
  4568ms  message_end stop=stop usage(in=261 out=224 cacheRead=512) tools=[]
  4568ms  turn_end stop=stop usage(in=261 out=224 cacheRead=512) tools=[]
  4568ms  agent_end messages=6
```

「pi 事件 → 设计 4.1 `AgentEvent`」映射表（B2 可直接用）：

| pi（SDK / json 模式） | AgentEvent | 说明 |
| --- | --- | --- |
| `agent_start` | `Started` | 模型名不在这里；从随后 `message_end` 的 `message.model` 读（每条助手消息都带） |
| `message_update` 内层 `text_delta` | `TextDelta` | 打字机增量，直接透传字符串；界面从「思考中」切到「回答中」以 `text_start` 为准 |
| `message_update` 内层 `thinking_delta` | `ReasoningDelta` | Splash / DeepSeek 的思考流都在这 |
| `message_update` 内层 `toolcall_*`、`thinking_end`、`text_end` | （不映射） | 参数流与定界符，界面不需要；调试用 |
| `tool_execution_start` | `ToolCall` | 有 `toolName` 与 `args`，`summary` 自拼 |
| `tool_execution_end` | `ToolResult` | 自带 `isError`；真正执行过的才有 `durationMs`（被拦截的是立即结果，没有这个字段） |
| `message_end` 的 `message.usage` | `Usage` | input / output / cacheRead / cacheWrite / reasoning / totalTokens 都有。`turn_end` 带的是同一条消息，别重复发 |
| `turn_end` 且 stopReason=stop（随后 `agent_end`） | `Done` | 一轮结束。`agent_end.messages` 是本次新增的消息（本例 6 条），不是全量历史 |
| `message_end` stopReason=error / aborted、`errorMessage` | `Failed` | 失败按 `errorMessage` 分类（认证 / 网络 / 超时） |
| （无对应） | `PermissionRequest` | 写工具的确认由主应用工具桥发，不是 pi 事件 |
| json 模式多出的 `session`、`agent_settled` | 未知事件容忍 | 仅 CLI 无头模式有；SDK 没有 |

## 四、d：上下文压缩（A5）

**结论：压缩可以在 SDK 里复用，不需要自己写摘要算法；但「何时压、压到哪、压完记在哪」这一段官方不从包根导出，要自接。自接代码已经写出来并实测通过：`scripts/spike-pi/lib/compaction-glue.mjs`，119 行（不含注释）。**

### 复用边界（读 pi-coding-agent 1.11.0 源码与导出表）

- **直接复用**（从 `@earendil-works/pi-coding-agent` 包根导入）：`shouldCompact`、`estimateTokens`、`generateSummaryWithUsage`（官方摘要提示词、会话序列化、失败判定都在里面）、`DEFAULT_COMPACTION_SETTINGS`（reserveTokens 16,384 / keepRecentTokens 20,000）。
- **必须自接**：
  1. **摘要缓存**。pi-agent-core 的 `transformContext` 只改「这一次发给模型的消息」，不回写 `agent.state.messages`（`dist/agent-loop.js` 的 `streamAssistantResponse`）。不缓存的话，过了阈值每次请求都会重新摘要，而一次摘要就是一次大请求。
  2. **token 口径**。官方 `estimateTokens` 是「字符数 ÷ 4」，对中文低估约一倍（见下）。阈值判断要用服务商回报的口径：上一条有效助手消息的 `totalTokens` + 其后消息的估算。官方也是这么做的（`estimateContextTokens`），但它不从包根导出。
  3. **切点**。只在「一轮的开始」（user 消息）处下刀，不把工具调用和它的结果切开。
- **不采用的官方路线**：`AgentSession` + `SessionManager.appendCompaction` 能做整套自动压缩，但它连着 pi 的会话文件、设置管理器和扩展运行时，和「会话状态归应用」冲突；它用的 `prepareCompaction` 也不从包根导出。

### 实测一：库层面（≥10 万 token）

661 条消息、估算 125,233 token 的会话，`shouldCompact`（窗口 131,072、官方默认设置）= true；`generateSummaryWithUsage` 真跑：摘要 1,335 字、12.0 s、输出 1,249 token；压缩后 20,529 token。

两个要带进 B 的数字：

- **摘要请求的提示是 230,367 token，而被摘要的那部分按「字符数 ÷ 4」只估到 105,043**（约 2.2 倍）。中文内容按字符数估 token 会严重偏低。
- **冷缓存时这一次摘要要 2 分钟**：本会话第一次跑（控制台记录）耗时 123,807 ms、in=230,367；证据里这次 Splash 的前缀缓存已经热了（cacheRead=230,336、in=31），12.0 s 基本都是生成摘要的时间。

### 实测二：SDK 集成（官方默认参数等比缩小）

窗口缩到 24,576（机制验证；Splash 实际窗口更大），参数按官方默认等比缩小：reserveTokens 3,072 → 阈值 21,504，keepRecentTokens 3,750。16 轮真实对话：

| 轮次 | 请求前上下文（服务商口径） | 动作 | 请求后 |
| --- | --- | --- | --- |
| 1–8 | 1,013 → 19,035 | 不压缩 | 20,318 |
| 9 | 21,521（过阈值） | 首次摘要，19.5 s | 10,860 |
| 10–13 | 11,955 → 19,368 | 复用摘要，停顿 0 ms | 20,654 |
| 14 | 21,857 | 增量更新摘要（并入上次覆盖之后的消息），23.1 s | 11,204 |
| 15–16 | 12,299 / 13,652 | 复用摘要，停顿 0 ms | 13,830 |

最后一轮问「最开始讨论的第一篇论文标题是什么」，答：《Attention Is All You Need》，并指出那条笔记正文自己标的是「第 2 条《BERT》」——这个对不上是我造测试数据时的序号错位（不是故意留的），恰好说明两次摘要之后模型看到的信息仍然保真。

另外两项检查：

- **切点自检**（不联网）：一段带工具调用与结果的 72 条消息，扫 109 种保留量，切点落在非 user 消息上的次数为 0。
- **中文低估幅度**：未压缩的 8 轮里「服务商口径 ÷ 字符数 ÷ 4 估算」= 2.62 / 2.19 / 2.08 / 2.06 / 2.07 / 2.07 / 2.07 / 2.06。首轮偏高是因为系统提示与对话模板的固定开销。

### 实测三：反例——保留量占比过大

同一套代码，只把参数换成 reserveTokens 16,384（阈值 8,192）、keepRecentTokens 3,000（占阈值 37%）：第 3 轮就到了 6,648；第 4 轮压缩（7.8 s）之后服务商口径是 8,570，仍然高于阈值；第 5、6 轮又各压缩一次（11.5 s、10.5 s）——**连续 3 轮，每轮都停十来秒**。压缩后的「摘要 + 保留的最近内容」必须离阈值足够远，否则每轮都压。官方默认的比例（保留量约为阈值的 17%）没有这个问题。

### 工作量预估

压缩这条线在 B 阶段按 **1 天** 估：胶水代码已有（119 行，可直接当起点），剩下的是每个模型的阈值配置（来自 `model_providers`）、摘要与「覆盖到哪」随会话持久化、「压缩中」状态事件、测试。两点设计约束：

- 一次摘要要 8–23 s（本机实测 7.8–23.1 s；冷缓存可到 2 分钟），必须有「压缩中」的状态给界面，并且不能被看门狗当成卡死。
- 摘要会越滚越长（本例 4,120 字 → 更新一次后 5,265 字，输出 token 从 1,296 涨到 2,266），需要设上限或用 `customInstructions` 收紧。

## 五、e + h：sidecar 打包与打包版 .app 里的 CLI 发现（A6 / A8-h）

### A6 打包链路（实测可用）

1. esbuild：`--bundle --platform=node --format=cjs --minify` → **568,437 字节（0.54 MiB）单文件**。要点：SEA 入口必须是 CJS 且不能有顶层 await（首版 ESM 直接报错，见「十」）。
2. Node SEA：Node 26 自带 `node --build-sea <config>` 一步生成可执行 → **146,238,576 字节（139.46 MiB）**，ad-hoc 重签名后可跑（node 二进制本身 147,346,864 字节，两者相差不到 1%）。
3. **strip + 重签名**：`strip <产物>` 之后再 `codesign --force --sign -` → **106,877,040 字节（101.93 MiB），小 27%**，selftest 与真模型轮都还能跑。注意顺序：只 strip 不重签名的那份起不来（会退化成普通 node，报 `bad option: --selftest`）。
4. 冷启动（`--selftest`，不联网，各 5 次）：SEA **31–34 ms（P50 32）**；strip 版 28–33 ms（P50 29）；`node bundle.cjs` 直跑 29–32 ms（P50 31）——**打包形态没有启动开销**。换新二进制后的第一跑是 816 ms（strip 版 636 ms），只发生一次。
5. 真栈：SEA 可执行 `--ask` 起完整 agent 经 Splash 回答，847 ms（strip 版 707 ms）。
6. Tauri externalBin：真 `tauri build` 出的 `p2a-mini.app`，`Contents/MacOS/paper-reader-agent` 即 SEA 产物。

| 打进 .app 的 sidecar | .app 大小 | 包内 selftest（open / 最小环境） | 包内真模型轮（open / 最小环境） |
| --- | --- | --- | --- |
| SEA 原样（139.46 MiB） | 149.13 MiB | 47 / 32 ms | 821 / 777 ms |
| strip + 重签名（101.93 MiB） | 111.59 MiB | 38 / 31 ms | 701 / 703 ms |

体积结论：**主要成本就是 Node 运行时本身**，脚本只占 0.54 MiB。SEA 产物 gzip 后 44,059,133 字节（42.0 MiB），strip 版 gzip 后 38,726,734 字节（36.9 MiB），即 DMG 增量约 37–42 MB。建议 B 阶段直接采用 strip 路线（已验证可跑），二期末再看要不要换更小的运行时。

### A8-h 打包版 .app 里的发现顺序（设计 4.3 必验点）

用 `p2a-mini.app`（真 Tauri 打包、externalBin 含 sidecar、不开窗口的探针）实测：

| 启动方式 | PATH | claude / pi / node |
| --- | --- | --- |
| `open`（从终端） | **继承调用方的完整 PATH**（54 条，nvm、`~/.local/bin`、Homebrew 都在） | 三者都在 PATH 上直接找到 |
| 最小环境（`env -i HOME USER PATH=/usr/bin:/bin:/usr/sbin:/sbin`，等同 Dock/Finder 给的） | 只有 4 条系统目录 | PATH 上**找不到**；固定目录探测**全部找到**（claude → `~/.local/bin/claude`，node 与 pi → `~/.nvm/versions/node/v26.13.0/bin/`）；登录 shell `zsh -l -i -c 'command -v …'` 也全部找到 |

三个结论：

1. 设计的四步发现顺序成立，本机第二步（固定目录）即命中，登录 shell 可作兜底且应缓存。
2. **`open` 与 `tauri dev` 一样会掩盖问题**（都带着终端的环境），这条必验点必须在最小环境或真实 Dock 点击下测——本次用 `env -i` 模拟并如实标注，真实 Dock 点击没有做。
3. **从终端 `open` 出来的 .app 还会继承终端的全部环境变量**（本次 112 个，其中有 25 个 `ANTHROPIC_*` / `CLAUDE_CODE_*`）。claude 后端如果原样继承，模型路由可能被这些变量改掉；C5 启动 claude 子进程时要自己构造环境（见「八」）。

探针原始输出在 `p2a-h-open.json` / `p2a-h-minimal.json`（PATH 只记条数与发现相关的目录，环境变量只记名字不记值）。

## 六、f：接法定案 —— SDK 直嵌 sidecar

**定案：TypeScript SDK 直嵌 sidecar（`@earendil-works/pi-agent-core` + `pi-ai`，压缩函数取自 `pi-coding-agent`）。**

理由：

1. **控制粒度**：本产品的两个命门——工具白名单（`beforeToolCall`）与上下文压缩（`transformContext`）——都只在 SDK 层存在。无头 json 模式实测事件齐全（748 ms/轮，72 行 JSONL，事件词汇与 SDK 相同，另多 `session`/`agent_settled` 两类；三次试跑 748 / 764 / 1,079 ms，后两个是控制台记录），但没有这两个钩子；要在外壳进程里做拦截就得写 pi 扩展，耦合更深。
2. **配置归属**：SDK 在进程内用 `createProvider` 接服务商（c1/c2 已证），不依赖 pi CLI 的用户级配置目录（models.json / 凭据库）；无头模式得靠 `PI_CODING_AGENT_DIR` 指过去的配置，和「模型配置来自应用的 `model_providers` 表」冲突。
3. **版本与状态归属**：SDK 版本由我们的 lockfile 锁死；CLI 是用户全局安装。会话状态设计上归应用（4.4），SDK 直嵌最自然（压缩那条线也印证了：会话与摘要得由应用自己持有）。
4. json / rpc 模式保留两个用途：调试观察通道（一条命令拿到全事件流），以及万一 SDK 剧变时的应急退路。

## 七、claude 子项（A8 g / h / i）

- **h**：见「五」。

- **g 受控参数组合**：空固定目录 + `--strict-mcp-config` + `--tools ""` + `--permission-mode dontAsk --permission-prompts none` + `-p` 流式 JSON。**在类 Dock 的干净环境里跑**（只有 HOME / USER / LOGNAME / SHELL / TMPDIR / PATH 六个变量，PATH = 系统目录 + claude 所在目录，和产品从 Dock 启动后「固定目录发现 CLI」的场景一致）：

  | 环境 | exit | 进程总耗时 | 单轮 `duration_ms` | token（in / out） |
  | --- | --- | --- | --- | --- |
  | 干净环境 | 0 | 2,955 ms | 2,053 | 4,412 / 3 |
  | 继承终端环境（对照） | 0 | 1,971 ms | 1,108 | 4,413 / 3 |

  两次都：回答正确（「2」）、**0 次工具调用**、init 事件里 `tools=[]`、`mcp_servers=[]`、`permissionMode=dontAsk`、模型名 `group/smart-split[1m]`——干净环境下路由来自 owner 的用户级 `~/.claude/settings.json`，magpie 认证可用。
  要注意三点：claude 2.1.351 的 init 事件是 `type:"system", subtype:"init"`，模型名在它的 `model` 字段；magpie 的组名会触发 `[claude-code:unrecognized_model]` 警告，无害但要容忍；本会话对 claude 的第一次调用耗时 37,977 ms（控制台记录），之后都在 2–3 s。

- **i 常驻逐轮时延（各 10 次，干净环境；每轮只让模型回一个字）**：

  | 系列 | P50 | P95 | 备注 |
  | --- | --- | --- | --- |
  | 冷启动 `-p` | 5,848 ms | 8,975 ms | 首事件稳定在 3,097–3,130 ms（P50 3,121），是 claude 自身启动；P95 是一次 8,975 ms 的离群值 |
  | 冷启动 `-p`，继承终端环境（对照） | 5,839 ms | 6,509 ms | 环境干净与否对冷启动没有影响 |
  | 常驻（stream-json 双向） | **1,786 ms** | 2,458 ms | 首字 P50 1,676 ms |
  | `--resume` 续接 | 5,355 ms | 7,255 ms | ≈ 冷启动；恢复本身不额外花时间，但也没省 |

  对照主路线：pi sidecar 冷启动约 30 ms（差约 180 倍）、Splash 预热后首字 33–85 ms（逐轮差约 21–54 倍）——**差一到两个数量级**，支持「pi 默认、claude 可选」的定位；ClaudeCliBackend 按设计常驻是对的（P50 省 4.1 s/轮）。常驻的 P95 不稳：第一次测（继承终端环境，控制台记录）是 5,344 ms，这次是 2,458 ms，慢的时候是 magpie 路由的偶发延迟，n=10 估不准尾部。

## 八、B–E 任务清单修订建议

1. **B2（事件归一化）**：按「三」的映射表实现；契约测试样本直接用 `p2a-a.json` 的时间线；注意三条：界面从「思考中」切到「回答中」以 `text_start` 为准（`thinking_end` 在流结束时才发）；`Usage` 只在 `message_end` 发一次；未知事件容忍清单里加上 `session` / `agent_settled`（CLI 模式才有）。
2. **B3**：模型名从每条助手消息的 `message.model` 读（`message_end` 时就有），不要等不存在的 `agent_start` 载荷。
3. **B 阶段新增一条（sidecar 产物管线）**：esbuild CJS 单文件 → `node --build-sea` → ad-hoc 签名 → `strip` → 再签名 → 拷入 `binaries/<name>-<triple>`。按 strip 版算：可执行 101.93 MiB、DMG 增量约 37 MB。postject 路线在 Node 26 上不可用，别再试。
4. **B 阶段新增一条（上下文压缩接入）**：从 `scripts/spike-pi/lib/compaction-glue.mjs`（119 行）起步，按 1 天估。五条约束：
   - token 用服务商回报的口径，不要用「字符数 ÷ 4」（中文低估约 2.1 倍，会在该压的时候不压）；
   - 摘要与「覆盖到哪条消息」由应用持有并随会话持久化（`transformContext` 不回写）；
   - 切点只落在 user 消息上；
   - 保留量约为阈值的 17%（官方比例），压缩后要留足余量（反例：占比 37% 时连续 3 轮每轮都压）；
   - 发「压缩中」状态事件，一次摘要 8–23 s、冷缓存可到 2 分钟；给摘要长度设上限。
5. **B1 / B4（监督与看门狗）**：sidecar 冷启动基线约 30 ms（换新二进制后第一跑约 0.6–0.8 s，只一次），真模型轮 <1 s（Splash 热），60 s 首包看门狗余量充足；把「Splash 冷唤醒首字可到约 3.8 s」「压缩停顿 8–23 s」与「进程卡死」区分开（进程存活与首字超时分开判）。
6. **B5（降级直连）**：c2 证明 pi-ai 直连 DeepSeek 可行；降级实现维持设计（Rust 直连包装），但可把「sidecar 内 pi-ai 直连」记为备选简化。
7. **C5（ClaudeCliBackend）**：落地 g 的参数组合；init 事件按 `system`/`init` 解析、模型名取 `model` 字段；容忍 `unrecognized_model` 警告；进程按设计常驻（P50 省约 4.1 s/轮）；`--resume` 不比冷启动快，续接的价值在历史不丢，不在延迟。**启动子进程时自己构造环境**（只给 HOME / USER / LOGNAME / SHELL / TMPDIR / PATH），不要继承：从终端 `open` 出来的应用带着 25 个 `ANTHROPIC_*` / `CLAUDE_CODE_*` 变量，会盖掉用户级配置；干净环境已验证可用。
8. **C 阶段补充**：h 的教训写进实现——发现顺序的验证不能靠 `open` / `tauri dev`（都带终端环境），自动化验证要用最小环境起进程（`scripts/spike-pi/tauri-mini/run-probe.sh` 可直接复用）；真实 Dock 点击的验证留给人工点检。
9. **D / E**：pi-mcp 1.11.0 一个包同时提供客户端与服务端形态（`McpClient` + `StdioTransport` / `StreamableHttpTransport`），E7 的 `mcp-serve` 最小版可以直接用它；`scripts/spike-pi/lib/common.mjs` 的 `openAICompatible` / `streamFnOf` 可作为 B 阶段 sidecar 骨架的起点，`lib/temp-library.mjs` 可复用为集成测试夹具。
10. **A → B 移交**：依赖锁已在 `scripts/spike-pi/package.json`（1.11.0 全家）；B 阶段把这份锁并进产品侧的 sidecar 工程时保持同版本。

## 九、安全小结

- `api_key.md`：全程只有 `c2-deepseek.mjs` 在运行时用 `fs` 读过一次；没有任何 shell 命令打印、cat、grep 它；它不在任何提交里。输出与证据只有服务商名 + 成败 + 打码 Key（头尾各 4 位）+ 延迟。
- Splash：只发了 HTTP 请求（a / c1 / d / e / f 的模型调用），没有起停。
- magpie / claude：g 与 i 一共 74 个极短请求（每轮只回一个字），走 owner 自己的配置；受控组合下 0 次工具执行、工作目录是专门的空目录 `/tmp/pr_smoke/p2a/agent-workspace`。
- 临时数据都在 `/tmp/pr_smoke/p2a/`（临时库、SEA、Tauri target、探针输出、agent-workspace），不碰 owner 的真实数据库。
- 进证据文件的环境信息只有：PATH 的条数与发现相关的目录、环境变量名（不含值）。
- 提交前对本次要提交的 39 个文件做了泄漏自查（密钥形态：`sk-` 风格 / 鉴权头 / 智谱风格 / 40 位以上十六进制 / Key 文件名字样）：前三种 0 命中；40 位以上十六进制 377 处，全部是 `scripts/spike-pi/tauri-mini/src-tauri/Cargo.lock` 里的依赖校验和；Key 文件名字样 7 处，全部是 README、脚本注释、`.gitignore` 与本报告里提到这个文件名，没有任何内容。

## 十、过程事故（如实）

1. **heredoc 一次空操作**：查 schema 时敲了 `python3 - <<'PY'`（空 body）。Orca 指南禁止，哪怕空操作；无文件改动。
2. **路径算错，证据写到了仓库外**：`f-headless-probe.mjs` 首版用 `../../../` 从 `scripts/spike-pi/` 解析，落到了 `/Users/netboss/project/docs/reports/assets/p2a-f.json`。想 `rm -rf` 清掉时被 auto mode 权限分类器拦下——尊重拦截没有再动它，**那个残留文件留给 owner 处置**。脚本已改为统一的 `writeEvidence`。
3. **首版冷启动计时虚高**：计时把前后两次 python 启动（约 80 ms）算进了冷启动，得出「SEA 114 ms」；包内探针量到的 31–47 ms 才是对的。换成进程内计时（`e-sidecar/measure.mjs`）后是 32 ms，报告按新数字写。
4. **首版压缩集成每次请求都重新摘要**：第一版 `transformContext` 没有缓存摘要，过阈值后连续三轮各摘要一次（6.5–15.6 s），而且保留段的切法可能把工具调用和结果切开。重核证据时发现（`tokensBeforeRequest` 压缩后不降），改为缓存摘要 + user 消息处下刀 + 服务商口径，见「四」。
5. **「strip 后 103.7 MiB」首版是一份跑不起来的二进制的体积**：当时只 strip 没重签名，SEA 识别失效。本版在构建脚本里按「strip → 重签名」重做并实测可跑（101.93 MiB）。
6. **g / i 首版继承了本 worker 终端的环境**（112 个变量）：和 h 里「`open` 掩盖问题」是同一个坑。两版都改为默认在干净环境里跑，并保留继承环境做对照。
7. **h 的证据首版抄了整条 PATH**（含 owner 其他工程的工具链目录）：改为只记条数与发现相关的目录。
8. **postject 旧注入法在 Node 26 失败**（SEA magic 断言）→ 改用 `node --build-sea`，依赖已移除。
9. **tauri-mini 前两次构建失败**（缺 icon.png；icon.png 非 RGBA）→ 改用产品的 icon 集合后成功。
10. **SEA 入口格式**：首版 ESM + 顶层 await 在 SEA 里跑不了 → 改 CJS + `main()` 包装；连带修了 `lib/common.mjs` 的模块级 URL 构造（打包形态没有 `import.meta.url`）。
11. **g 首版解析错事件类型**（找 `type:"init"`，实为 `system`/`init`）→ 修正后模型名读到。
12. **报告初稿与证据不符，提交前重核改正**（本次重核对回证据文件与本会话记录）：c1 的 cacheRead（写成 512，实为 32）；`search_library` 的返回条数与耗时（写成 5 条 4 ms，实为 1 条、durationMs=1）；f 的时延（写成 749–1,079，证据是 748）；g 的 token 与单轮耗时取自另一次运行；i 的首事件 P50；时间线是手工缩过的 26 行（改为脚本原样的 42 行）；冷启动 114 ms（见第 3 条）；压缩的行数与工期（写成约 40 行 / 0.5 天，实为 119 行 / 1 天）；「刻意留的出入」其实是测试数据的序号错位。
13. `pnpm install` 提示 esbuild 的 postinstall 被忽略（pnpm 默认策略）：二进制经 optionalDependencies 正常可用，无需 approve。

## 十一、复现

见 `scripts/spike-pi/README.md`（逐条命令、sidecar 构建与探针 app 的构建和两种启动方式、临时文件位置）。证据文件的落盘时间从 12:35 到 13:52（UTC）。

### 证据文件清单（`docs/reports/assets/`）

| 文件 | 内容 |
| --- | --- |
| `p2a-a.json` | A1 / A2 / A3：版本、无工具一轮、工具一轮（含拦截记录与完整事件时间线） |
| `p2a-c1.json` / `p2a-c2.json` | A4：Splash 3 轮（首 token / 总时 / 用量）；DeepSeek 1 轮（打码 Key + 延迟） |
| `p2a-d.json` | A5：12.5 万 token 会话与官方摘要的用量耗时、切点自检、SDK 集成的两组参数逐轮观察与最终回答 |
| `p2a-e.json` | A6：bundle / SEA / strip 版的体积、gzip、冷启动统计、真模型轮；两种构建的 Tauri 包内 sidecar 结果 |
| `p2a-f.json` | A7：无头 json 模式的事件类型与延迟、CLI 模式旗标 |
| `p2a-g.json` | A8-g：受控参数组合在干净环境与继承环境下的 init 字段、模型名、用量、stderr 警告 |
| `p2a-h-open.json` / `p2a-h-minimal.json` | A8-h：打包版 .app 在 open / 最小环境两种启动下的环境摘要与发现结果原始输出 |
| `p2a-i.json` | A8-i：冷启动（两种环境）/ 常驻 / --resume 各 10 次的逐次与 P50 / P95 |
