# 文献阅读器二期：Agent 架构设计（复用 Agent 做科研助手）

- 版本：v0.2（覆盖 v0.1；决策已由 owner 全部拍板，评审意见 P1/P2 已全部落实）
- 日期：2026-12-25
- 作者：系统架构师
- 范围：右侧 AI 栏改由 Agent 驱动（内置 pi，可选外接 claude CLI）；应用内工具桥；能力分工；科研助手产品形态；风险与分期
- 约束：全本地数据；Tauri 2 / Rust / Vue3 不变；界面中文；不改一期代码；本文暂不入 git（评审通过后随二期任务清单一起提交）

## 变更记录

### v0.4（2026-12-26，三期 R2/T2–T4 事后补记）

- **供应商设置简化**：设置页「模型服务」改成 CC-switch / magpie 的路子。点一下预设（DeepSeek / 智谱 / TokenPlus / Moonshot·Kimi / 阿里通义 / SiliconFlow / OpenRouter / Splash / 自定义）就进入添加表单，名称、地址、默认模型按预设填好，通常只差 API Key；列表上是一个「当前使用」单选，科研助手、翻译、备用通道都用选中的这一份。存储不变（`model_providers` 表），迁移 0012 把类型约束从 6 种扩到 10 种；Ollama 不再是预设，老库里的 Ollama 配置照常可用。第 8 节风险表里「多服务商预设可切换」的应对不变。
- **应用内更新通道（T3，意见 3）**：`tauri-plugin-updater`。启动后在后台静默问一次 GitHub Releases 上的 `latest.json`，有新版本才在右下角提示；读者点了「下载并安装」才下载，装完重启生效。调试构建不做启动检查。更新包用私钥签名、应用用编进去的公钥验，并开着 `requireSignedVersion`（签名里记的版本号必须和清单一致，挡住「旧包的签名配高版本号」）。私钥放在仓库外；发版走 `scripts/release.sh`（见 README「发版与更新通道」）。发布仓库目前是私有的，应用里的更新检查会以 404 失败，这条限制如实保留。
- **工具确认框挂在工具箱顶层（T4）**：二期做工具确认时留下的位置问题——确认框原来在 AI 面板里，切到「备注」标签就看不见了。现在它属于右侧工具箱本身，不属于任何一个标签：工具挂起时切标签，它还在、还能答。没选「切标签自动暂停」，因为挂起的工具在主应用那头限时等着（一般 90 秒，入库 60 秒），暂停要改工具桥的协议。收起整个工具箱时它跟原来一样不显示。
- **sidecar 测试有界（T4）**：`pnpm --dir sidecar test` 走 `sidecar/run-tests.mjs`，每个用例 60 秒、整个运行 180 秒；没装依赖时第一条失败就写明「先执行 `pnpm install --dir sidecar`」。起因是没装依赖的工作区里 `mcp-serve` 的用例会无限等待（那批用例已随 T1 删除）。

### v0.3（2026-12-26，三期 R2/T1 事后补记）

- **后端只剩 pi**：`ClaudeCliBackend`（4.3）与「直连后端」作为用户可见路线退役，代码已删；DirectApiBackend 保留为**内部备用通道**（sidecar 没能出结果时单轮顶上，界面只标「备用通道」）。
- **外部 Agent 接入（6.1）退役**：sidecar 的 `--mcp-serve` 子命令与设置里的「Claude CLI」「外部 Agent」两个区块已删；`bridge.runtime` 只服务 pi。5.1 的运行时文件与 5.2 的工具口径不变。
- 4.4 的会话模型不变：`chat_sessions.backend` / `chat_messages.backend` 两列保留，旧会话（claude / direct 的消息）照常只读打开。正文其余处仍是二期设计原文，未逐句改写。

### v0.2（2026-12-25）

- 后端格局改写：二期主路线改为**内置 pi**（Node sidecar）；claude CLI 降为可选外接；**codex 适配器整节删除**；DirectApiBackend 保留（批任务 + 兜底）。
- 阶段 A 首项改为「pi 技术验证」，时间盒 2–3 天，通过标准六条（见 9.1）。
- claude 路线启动参数按评审改：不用 `--bare`（避免 magpie 认证失效），受控靠空工作目录 + `--strict-mcp-config` + `--tools ""` + `--permission-mode dontAsk --permission-prompts none`；新增「CLI 发现顺序」小节，必验点要求用打包版 .app。
- 令牌传递统一为**运行时文件**（0600，含通道地址 + 令牌），5.1 按 pi sidecar 形态重写。
- 降级轮的上下文拼装按后端走：直连轮（用户选定或降级）恢复一期注入。
- 修正 v0.1 第 2 节与 4.4 节关于 `chat_messages.session_id` 的矛盾：该列已存在，迁移不再重复加列（见 4.4）。
- 新增场景「研究现状扫描」（7.4）及配套学术检索工具（5.2）；新增「后期能力（不进二期）」（7.5）。
- 新增「外部 Agent 接入工具桥」最小版（6.1、9 阶段 E 末尾）。
- 文末「待 owner 确认」改为「已拍板决策记录」。

### v0.1（2026-12-25）

- 初稿：claude/codex CLI + 直连三后端、MCP 桥、分工、产品形态、风险与分期。

---

## 0. 结论先行

1. **主路线**：内置 pi（github.com/earendil-works/pi，MIT）作为默认 Agent 后端，以 Node sidecar 子进程形态嵌入 Tauri；先做 2–3 天技术验证，六条标准全过才进入开发。
2. **可选外接**：claude CLI 作为 owner 自用的可切换后端保留，参数走受控环境方案；codex 路线删除。
3. **工具桥**：Agent 工具统一经「本机通道 + 运行时文件令牌」回到主应用取数。pi 路线在 SDK 层只注册自己的工具，`beforeToolCall` 兜底拦截；外部 claude/codex 在二期末尾以最小版接入（仅应用运行时可用，只读）。
4. **分工**：要看文献库、要多轮、要检索的走 Agent；要稳定结构化输出、并发、可续跑的批任务（全文翻译、图谱抽取）继续走直连。
5. **上下文**：Agent 后端最小注入 + 工具拉取，压缩交给 pi；直连后端（选定或降级轮）沿用一期注入。**拼装按后端走**。
6. **分期**：A 技术验证 → B PiBackend + 降级 → C 会话模型（文献会话 → 工作台会话）+ claude 可选外接 → D 工具桥只读 + 前置改造 → E 联动、写工具、研究现状扫描、外部 Agent 最小接入。

**三个前置依赖**（v0.1 已核对代码，不变）：一期没有页级全文缓存；没有全文检索（无 FTS5、无 tag 表）；`chat_messages.session_id` 列已存在但固定 `"default"`。

---

## 1. 需求与约束汇总

| 类别 | 内容 |
|---|---|
| 业务目标 | 软件承担科研助手能力：科研问答、跨文献综合、写作辅助、精读拆解深聊、研究现状扫描 |
| owner 方向 | 复用成熟 Agent 实现，不自研 Agent 循环和上下文压缩；token 成本不作为约束 |
| 不变约束 | 数据全本地（CLI/pi 云端调用除外，与一期一致）；Tauri 2 / Rust / Vue3；界面中文；不改一期代码 |
| 继承约束 | 一期二期清单本有 MCP（FOK 的令牌 + 工具设计可借鉴） |
| 外部依赖 | pi 系列 npm 包（pi-agent-core / pi-ai / pi-mcp）；Node 运行时（sidecar 打包）；本机 magpie 网关与 OpenAI 兼容服务商预设；可选的 claude CLI |
| 明确不做 | Windows（二期不做，仅隔离平台代码）；打标签写操作；常驻对外 MCP 服务（三期） |
| 非功能指标（建议值） | 首字延迟 P50 ≤ 4s、P95 ≤ 10s（sidecar 已预热）；Agent 不可用时 2s 内自动降级并提示；流式中断不丢已输出文本；一次工具调用返回 ≤ 20k 字符 |

pi 事实基线（项目经理 2026-12-25 核对仓库得出，阶段 A 仍要实测确认）：pi-agent-core 是库形态的 Agent 循环 + 事件流；pi-ai 是多服务商 LLM 层（OpenAI / Anthropic / Google 等，OpenAI 兼容端点可用）；pi-mcp 是 MCP 客户端；三者独立 npm 包；官方接法有无头 JSON、RPC、TypeScript SDK 三种；无子代理 / 计划模式；**无内置权限系统**（由我们在 SDK 层只注册自己的工具并加 `beforeToolCall` 兜底）。

---

## 2. 一期现状（与本设计相关的部分）

| 项 | 现状 | 位置 |
|---|---|---|
| 对话命令 | `send_chat_message`，参数含 `page_text` 与可选 `full_text`，历史取 12 条 | `src-tauri/src/commands.rs:388-407` |
| 流式机制 | `tauri::ipc::Channel<StreamEvent>`（delta / reasoning / done） | `commands.rs:224-231`、`llm/mod.rs:214`、`src/api/chat.ts:13-17` |
| HTTP/SSE | reqwest 0.13 + 自研 SSE 解析 | `llm/mod.rs:587-610`、`llm/sse.rs` |
| 会话 | `chat_messages` 表**已有** `session_id` 列，固定写 `"default"`，流结束后才落库 | `0001_init.sql`、`commands.rs:371`、`chat/mod.rs:47` |
| 翻译批处理 | mpsc + tokio::spawn，并发上限默认 2，分段缓存表 `translations` | `translate/mod.rs:18,247-278` |
| 全文抽取 | 仅前端 pdf.js；Rust 的 pdf-extract 只用于首页元数据 | `src/reader/text.ts:304-390`、`paper/metadata.rs:110-113` |
| 进程调用 | 无 sidecar、无 `std::process::Command`、无 shell 插件 | `Cargo.toml`、`lib.rs:20-21` |
| 状态与 DB | `AppState { db, default_library_root }`；`Db = Mutex<Connection>`，锁不跨 await | `commands.rs:17-20`、`db/mod.rs:31-32` |

影响：引入 sidecar 与（可选的）外部 CLI 是本项目第一次管理外部子进程，需要新增进程生命周期、取消、僵尸进程回收的处理；平台相关代码集中在独立模块，为三期 Windows 留口。

---

## 3. 整体架构

```
┌──────────────────────────── WebView (Vue3) ────────────────────────────┐
│ AiPanel / ChatPanel / MessageBubble / 会话列表 / 引用芯片 / 确认对话框   │
└───────────────┬───────────────────────────── Channel<AgentEvent> ──────┘
                │ invoke
┌───────────────▼──────────────────────── Rust (src-tauri) ──────────────┐
│ commands/agent.rs    agent_send / agent_cancel / bridge_confirm        │
│ agent/mod.rs         AgentService：会话编排、降级、取消、事件归一化       │
│ agent/backend.rs     trait AgentBackend                                │
│ agent/pi.rs          PiBackend（默认）                                  │
│ agent/claude.rs      ClaudeCliBackend（可选外接）                       │
│ agent/direct.rs      DirectApiBackend（包装现有 llm 模块；批任务+兜底）  │
│ bridge/mod.rs        工具桥服务端：本机通道 + 运行时文件令牌             │
│ bridge/tools.rs      工具实现（复用 paper/note/chat 模块；只读为主）     │
│ llm/ translate/      保持不变（批任务仍走直连）                          │
│ sidecar/             pi sidecar 的启动、监督、协议适配（平台隔离层）      │
└──────┬──────────────────┬──────────────────────┬──────────────────────┘
       │ 子进程(stdio)     │ 可选子进程             │ 本机通道（socket/命名管道）
┌──────▼──────────┐ ┌─────▼──────────┐   ┌────────▼──────────────────┐
│ pi sidecar      │ │ claude CLI     │   │ 外部 Agent（二期末尾最小版）│
│ pi-agent-core   │ │ （可选，owner   │   │ 终端里的 claude/codex      │
│ AgentTool 桥客户端│ │  自用切换）     │   │ 经 mcp-serve 用只读工具    │
└──────┬──────────┘ └─────┬──────────┘   └───────────────────────────┘
       │ 本机通道（同一套） │ --mcp-config
       ▼                 ▼
   运行时文件（0600：通道地址 + 令牌）→ 主应用工具桥
```

要点：

- pi 是**库形态**，Agent 循环跑在我们自己打包的 Node sidecar 里，工具以 `AgentTool` 直接注册（SDK 层），不需要为它单独跑 MCP server。
- 外部进程（sidecar、可选的 claude、二期末尾的外部 Agent）全部通过**同一套**通道 + 运行时文件回到主应用取数，安全机制只写一份。
- 主应用仍是数据的唯一权威：一切读写在主进程把关，sidecar 与 CLI 不直接碰 `library.db`。

---

## 4. 接入方式

### 4.1 统一后端接口

```rust
pub enum AgentEvent {
    Started { backend: AgentKind, session_ref: String, model: String }, // 模型名从事件里读，不写死
    TextDelta(String),
    ReasoningDelta(String),
    ToolCall { id: String, name: String, summary: String }, // 界面显示为“正在检索文献库…”
    ToolResult { id: String, ok: bool, brief: String },
    PermissionRequest { id: String, tool: String, summary: String }, // 写操作前弹确认
    Usage { input: u64, output: u64 },
    Done { stop: StopKind },
    Failed { kind: FailureKind, message: String },
}
pub trait AgentBackend: Send {
    fn kind(&self) -> AgentKind; // Pi | Claude | Direct
    async fn start(&mut self, session: Option<&str>, context: &TurnContext) -> Result<(), AgentError>;
    async fn send(&mut self, text: &str) -> Result<(), AgentError>;
    async fn cancel(&mut self);
}
```

`DirectApiBackend` 把现有 `llm::StreamEvent` 映射成 `AgentEvent`，前端只认一种事件流。模型名一律从后端事件里读（pi 的初始化事件 / claude 的 `init` 事件），代码与设置里都不写死——owner 的 magpie 路由组可能随时换底层模型。

### 4.2 PiBackend（默认，内置）

**形态**：Node sidecar 子进程，由主应用启动并监督。

- 打包：sidecar 脚本 + Node 运行时一起打进 Tauri 包（打包方式与体积是验证点 e）；主应用与 sidecar 之间用 stdio 传协议消息，sidecar 内用 pi-agent-core 驱动 Agent 循环。
- 接法：TypeScript SDK 直嵌 sidecar（首选）或无头 JSON / RPC 模式，阶段 A 定（验证点 f）。
- 工具注册：SDK 层只注册我们的工具（`AgentTool`），不注册 pi 自带的 shell / 文件类工具；再加 `beforeToolCall` 钩子做兜底拦截——白名单之外一律拒绝并记录。pi 没有内置权限系统，这两层就是我们的权限系统。
- 模型连通：pi-ai 指向软件现有 OpenAI 兼容服务商预设（DeepSeek / 智谱 / TokenPlus / splash，`model_providers` 表已有），或直接指向本机 magpie 网关；阶段 A 验证点 c。
- 上下文压缩：优先复用 pi 自带的 compaction / `transformContext` 机制，能否在 SDK 里生效是验证点 d；不行则自接 `transformContext`（按轮次截断 + 摘要），但这是验证不通过时的退路，不是默认方案。
- 生命周期：随应用启动即拉起并预热（面板未打开也保持常驻，内存占用小）；崩溃自动重启（指数退避，3 次失败转降级）；应用退出时优雅关闭。

**TurnContext（每轮注入的最小上下文，Agent 后端共用）**：文献元数据（标题/作者/年份）、当前页原文、用户选区、当前页已有笔记标题。整篇注入停用（决策 4）。

### 4.3 ClaudeCliBackend（可选外接，owner 自用）

```
claude -p
  --output-format stream-json --verbose --input-format stream-json
  --include-partial-messages
  --strict-mcp-config --mcp-config <临时配置>（指向 mcp-serve，见 5.1）
  --tools ""
  --permission-mode dontAsk --permission-prompts none
  --append-system-prompt-file <科研助手角色提示>
  [--resume <session_id>]
  工作目录 = 应用数据目录下固定的空目录
```

- **不用 `--bare`**（P1-①）：完整加载用户配置，magpie 的认证与路由照常生效；隔离靠空工作目录 + `--strict-mcp-config` + 关工具。代价是带入全局 hooks / 技能 / CLAUDE.md（实测约 3 万 input tokens，owner 明确 token 不是约束）。
- **权限双保险**（P2-⑤）：`--tools ""` 之外再显式 `--permission-mode dontAsk --permission-prompts none`，即使关工具在某版本未生效，需审批的调用也会被直接拒绝而不是挂住。写类工具（`append_note`）不走 CLI 权限，由工具桥在主应用侧弹确认（`PermissionRequest`）。
- **不传 `--model`**：沿用用户自己的配置（magpie 路由组），面板显示的模型名从 `init` 事件读（P2-⑦）。
- **工作目录固定**（P2-⑥）：`<app_data>/agent-workspace/`，常空；不用随机临时目录，会话续接与排障都稳。
- 双向流式：stdin 写用户消息，stdout 读 JSONL，进程在面板会话期间常驻、逐轮对话；应用重启后 `--resume` 续接。事件映射同 v0.1（`stream_event` → 增量，`tool_use`/`tool_result` → 工具事件，`result` → `Done` + `Usage`）。

**CLI 发现顺序**（P1-②，新增小节）：

1. 设置页手填路径（最高优先，显示当前生效路径与版本）。
2. 依次探测固定目录：`~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`、`~/.nvm/versions/node/*/bin`。
3. 以上都失败时，用登录 shell（`zsh -l -i -c 'command -v claude'`）探测一次并**缓存结果**，设置页可重试。
4. 必验点：以上必须在**打包后的 .app** 里验证——macOS 从 Dock/Finder 启动的应用 PATH 里没有 shell 配置的目录，`tauri dev` 继承终端 PATH，测不出来。找不到 → 后端标「未检测到」，不阻塞默认 pi 路线。

### 4.4 会话管理

新增迁移 `0004_agent_sessions.sql`（核对过 `0001_init.sql`：`chat_messages.session_id` **列已存在**，迁移只新建表和回填，不重复加列——修正 v0.1 矛盾）：

```sql
CREATE TABLE chat_sessions (
  id TEXT PRIMARY KEY,
  paper_id TEXT REFERENCES papers(id),        -- NULL = 工作台会话
  kind TEXT NOT NULL CHECK (kind IN ('paper','workspace')),
  title TEXT NOT NULL,
  backend TEXT NOT NULL,                      -- pi | claude | direct
  agent_session_id TEXT,                      -- pi 会话句柄 / claude session_id
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
-- chat_messages.session_id 已存在：一期固定 'default' 的历史行回填为每文献一个“历史会话”
ALTER TABLE chat_messages ADD COLUMN tool_calls TEXT;  -- JSON，可空
```

规则：

- 每个应用会话记录 `backend` + `agent_session_id`；同一会话中途降级到直连后，回到 Agent 时仍续接原会话，历史不丢。
- 应用自己是聊天记录的**权威副本**（落 `chat_messages`）。claude 后端在 `~/.claude` 下还会留一份它自己的会话记录；pi sidecar 的会话状态存应用数据目录。均在“全本地”前提下，设置页说明。
- 同一会话同一时刻只允许一轮进行中；轮次内发送按钮变“停止”。
- `agent_cancel` 结束本轮不杀常驻进程；应用退出统一回收。
- 文献会话先做，工作台会话排后（决策 2，阶段 C 内分两步）。

### 4.5 启动延迟

| 手段 | 说明 |
|---|---|
| sidecar 预热 | 应用启动即拉起 pi sidecar，面板输入时进程已就绪；claude 后端在面板打开时预热 |
| 首包看门狗 | 启动/每轮开始后 60s 无任何事件 → 判定卡死，结束进程并按 4.6 处理 |
| 轮次超时 | 每轮 120s 无事件 → 取消并提示，保留已输出文本 |
| 感知优化 | 预热期间输入框可用，首字前显示“助手启动中…” |

基线数据阶段 A 实测补齐：sidecar 冷启动、预热后首字、会话恢复耗时，各测 10 次取 P50/P95；claude 常驻逐轮时延同测（仅可选后端，不阻塞主路线）。

### 4.6 失败降级

| 故障 | 判定 | 处理 |
|---|---|---|
| sidecar 起不来 / 崩溃 | 启动失败或运行中退出 | 自动重启（指数退避）；3 次失败 → 该轮降级直连 |
| 模型连通失败 | pi-ai 报认证 / 网络类错误 | 检查 `model_providers`；提示切换服务商或 magpie；该轮降级 |
| claude 未安装 / 未登录 | 发现顺序失败，或首个事件前非零退出 | 后端标「未检测到」；选用它的会话该轮降级直连，界面显示“已降级为直连模型” |
| 启动卡死 | 看门狗超时 | 结束进程，降级 |
| 中途断流 | 已输出部分文本后进程退出 | 保留已输出内容并标记“已中断”，**不**自动重发（避免重复回答） |

**降级轮的上下文（P1-③）**：上下文拼装按后端走——降级到直连的那一轮，恢复一期注入（当前页全文；用户开过“带全文”就带全文），因为直连模型没有工具，最小上下文不够用。用户主动选直连时同理。

降级只发生在轮次级，不改会话默认后端；连续 3 次降级提示检查设置。

---

## 5. 工具桥（原 MCP 桥，按 pi 形态重写）

### 5.1 通道与安全

- **运行时文件**（P1-④）：主应用启动时在应用数据目录写 `<app_data>/bridge.runtime`（权限 0600，内容：通道地址 + 一次性令牌）。sidecar、claude 的 `--mcp-config` 指向的 `mcp-serve`、外部 Agent 注册的 `mcp-serve`，启动时都读这一个文件；令牌不匹配直接拒绝。会话结束令牌轮换，文件随应用退出删除。claude 不再用每会话临时配置文件，统一这一套机制。
- **通道**：本机 Unix domain socket（Windows 为命名管道，代码隔离在三期）。消费者两类：
  - pi sidecar：内置桥客户端，`AgentTool` 定义在 sidecar 里，执行时经通道调主应用；
  - 外部 Agent：`mcp-serve` 子命令以 MCP server 身份接入（二期末尾最小版，见 6.1）。
- **权限模型**：工具在主应用侧实现，读工具直接执行；写工具（`append_note`、`import_papers`）触发 `PermissionRequest`，用户确认后才执行。pi 侧另有 `beforeToolCall` 白名单兜底；claude 侧有关闭工具 + dontAsk 双保险。
- **隔离**：claude 用 `--strict-mcp-config` 只加载我们给的配置，用户全局注册的其它 MCP server 不会被面板 Agent 加载。
- **审计**：所有工具调用写审计日志（时间、会话、工具、参数摘要、耗时、结果大小）。

### 5.2 工具清单

命名空间 `paper_reader`，工具描述中文为主，明确告诉 Agent 何时调用。

**只读工具（第一批，8 个）**

| 工具 | 入参 | 返回 | 依赖 |
|---|---|---|---|
| `search_library` | query, limit | 匹配文献列表（标题、作者、年份、摘要片段、匹配原因） | 新增 FTS5 虚表（标题/摘要/作者/笔记） |
| `list_collections` | 无 | 文献夹树及各夹文献数 | 现有 `collections` |
| `get_paper_meta` | paper_ids[] | 元数据、阅读进度、字数 | 现有 `papers` |
| `read_paper_text` | paper_id, from_page, to_page | 分页原文（单次 ≤ 10 页，超长截断并提示续读） | **新增页级文本缓存** |
| `read_notes` | paper_id, page? | 该文献（或该页）全部笔记 | 现有 `notes` |
| `read_translation` | paper_id, from_page, to_page | 已有译文段落，未翻译则明确返回“无” | 现有 `translations` |
| `get_reading_status` | 无 | 最近阅读、在读、未读列表 | 现有 `papers.current_page` |
| `get_session_context` | 无 | 当前打开的文献、当前页、用户选区 | 内存状态 |

**交互工具（第二批，2 个）**

| 工具 | 作用 |
|---|---|
| `open_paper`（paper_id, page） | 应用跳转到某篇某页，“带我去看这个结论出处” |
| `ask_user`（question, options[]） | Agent 向用户提问，应用弹确认框，Agent 阻塞等待 |

**写工具（第三批，2 个；打标签不做——决策 3）**

| 工具 | 作用 | 保护 |
|---|---|---|
| `append_note`（paper_id, page, content） | 对话结论存为笔记 | 需确认；只追加；单条 ≤ 2000 字（与一期一致） |
| `import_papers`（items[]） | 研究现状扫描的清单一键入库 | 需确认；复用一期导入与查重逻辑；只新增不改既有记录 |

**学术检索工具（研究现状扫描用，阶段 E）**

| 工具 | 说明 |
|---|---|
| `search_academic`（source: arxiv / semanticscholar / openalex, query, limit） | sidecar 内直调公开 API（带 UA 与限速），返回结构化结果（标题、作者、年份、摘要、DOI/链接、引用数如源提供）；不依赖模型自带搜索 |
| `web_search`（query） | 可选；可用性列为验证项（9.1），不可用则研究现状扫描只基于学术源 |

学术检索工具跑在 sidecar 里（Node 天然适合 outbound HTTP），不经过工具桥；`import_papers` 必须经桥回主应用以复用一期导入。

### 5.3 两个前置改造（不改一期代码，属二期新增）

1. **页级文本缓存**：新表 `paper_pages(paper_id, page_no, text, text_hash)`。抽取沿用一期前端 pdf.js 的成果（段落重建质量已验收），打开文献时按页回传 Rust 落库；后台任务批量补齐未打开过的文献。
2. **FTS5**：迁移启用 FTS5 虚表 + 触发器同步；中文分词方案（bigram vs `simple`）验证阶段对比后定；未就绪前 `search_library` 用 LIKE 兜底。

---

## 6. 分工边界

| 能力 | 走向 | 理由 |
|---|---|---|
| 划词问答、当前页问答 | Agent（pi） | 需要读笔记、译文、跨页上下文 |
| 跨文献综合（“这三篇方法上的差异”） | Agent（pi，工作台会话） | 必须靠检索 + 多次读取 |
| 写作辅助（综述段落、方法描述、改写） | Agent（pi） | 多轮迭代，长上下文 |
| 精读拆解的追问深聊 | Agent（pi） | 对话式 |
| 笔记整理 / 归纳 | Agent（pi）+ `append_note` | 需要写回 |
| 研究现状扫描 | Agent（pi，工作台会话）+ 学术检索工具 | 检索 + 综合 + 入库闭环 |
| 全文翻译（批处理） | API 直连 | 分段并发、断点续跑、按 `source_hash` 缓存；不需要工具 |
| 划词翻译 | API 直连 | 低延迟、单轮 |
| 图谱抽取 | API 直连 | 结构化批任务，JSON Schema 约束，Agent 做既慢又不稳定 |
| 标题/元数据精修 | API 直连 | 同上 |

判断口径：**要不要“看”文献库、要不要多轮** → Agent；**要“稳定结构化输出 + 并发 + 可续跑”** → 直连。

### 6.1 外部 Agent 接入（二期末尾最小版——决策 6）

- 应用**运行时**：终端或 Orca 里的 claude / codex 可把 `mcp-serve` 注册为自己的 MCP server，使用 8 个只读工具（不含写与交互工具）；行为记入审计日志。
- 应用**未运行**：`mcp-serve` 检测不到运行时文件或通道不通时，工具返回明确错误“请先打开文献阅读器”，不挂起、不自行拉起应用。
- 完整常驻服务（开机自启、权限分级、多客户端并发）留三期，本文不展开。

---

## 7. 科研助手的产品形态

### 7.1 会话

- AI 栏顶部会话列表：新建、重命名、删除、按文献筛选。
- 两类会话（决策 2，都做，工作台排后）：**文献会话**（默认，绑定当前文献）与**工作台会话**（不绑定文献，面向跨文献综合、写作与研究现状扫描）。
- 一期固定 `"default"` 的历史记录迁移成每个文献一个“历史会话”。

### 7.2 与文献 / 笔记的联动

- **引用芯片**：工具结果里每段原文/译文都带 `ref:<paper_id>#p<页码>`，系统提示要求 Agent 在结论后标注；界面渲染成可点击芯片，点击跳转对应文献与页。
- **工具调用卡片**：显示“检索了 3 篇”“读取了第 5–9 页”，点击展开结果摘要。
- **回答存为笔记**：助手消息上有“存为笔记”按钮，带页码写入当前文献。
- **跳转**：Agent 可调用 `open_paper` 把阅读器带到出处。

### 7.3 上下文策略（按后端拼装——决策 4）

| 后端 | 注入 |
|---|---|
| Agent（pi / claude） | 最小注入：文献元数据、当前页原文、用户选区、当前页笔记标题；其余工具拉取；压缩交给 pi（验证点 d） |
| 直连（用户选定 **或降级轮**） | 一期做法：当前页全文，用户开过“带全文”就带全文 |

不推荐整篇/多篇注入：长文撑爆上下文，每轮重复计费，跨文献不可行。角色提示（`--append-system-prompt-file` / pi 的 system prompt）写明：你是科研助手；中文回答；先检索再回答，不臆造文献内容；引用输出 `ref:` 标记；写操作先征得同意。

### 7.4 研究现状扫描（新场景）

流程：工作台会话里用户说出新想法（一句话或一段描述）→ 助手先与用户确认检索方向（`ask_user`）→ `search_academic` 多源检索（arXiv / Semantic Scholar / OpenAlex，可选网页搜索补充）→ 综合输出固定结构的报告：**谁在做 / 用什么方法 / 最新进展 / 没人做的空白 / 值得精读的论文清单** → 清单每条带来源链接，一键“入库”（`import_papers`，确认后走一期导入与查重）→ 入库后可直接“开始精读”，跳到文献会话。

边界：检索只调公开学术 API，不依赖模型自带搜索；报告落会话记录，不另建文档体系；引用数为源站数据，界面标注数据来源与抓取时间。

### 7.5 后期能力（不进二期范围）

- **制定实验计划**：工作台会话中基于研究现状扫描产出的方案，细化为实验计划并结果存档。依赖工作台会话与研究扫描先行，放三期。

### 7.6 界面要点（中文）

- 顶栏后端切换：科研助手（内置）/ Claude（可选外接）/ 直连模型，显示状态（就绪 / 启动中 / 已降级 / 未检测到）。
- 思考过程折叠；工具调用以卡片显示。
- 停止按钮；中断后可“重新生成”。

---

## 8. 风险清单与应对

| 风险 | 影响 | 等级 | 应对 |
|---|---|---|---|
| pi 生态年轻，SDK 接口变动 | 阶段 B 后返工 | 高 | 锁版本；sidecar 内薄封装隔离 API；阶段 A 六条全过才动工；失败退路是 claude 外接路线（参数已定） |
| Node sidecar 打包体积 / 启动开销 | 安装包变大、首启变慢 | 中 | 验证点 e 实测（体积 + 冷启动）；不达标再评估最小化打包方案 |
| pi 无内置权限系统 | 越权风险 | 高 | 只注册自有工具 + `beforeToolCall` 白名单兜底；工具实现在主应用侧把关 |
| 上下文压缩在 SDK 不可用 | 长会话退化 | 中 | 验证点 d 先行；退路是自接 `transformContext` |
| claude 升级后参数/格式变化 | 可选后端失效 | 低（不阻塞主路线） | 适配器容忍未知事件；契约测试；版本探测与记录 |
| 打包 App 找不到 CLI | claude 后端永远“未检测到” | 中 | 发现顺序小节（4.3）+ 打包版必验 |
| magpie / 服务商不可用 | Agent 与直连同时失效 | 中 | 与一期同险；多服务商预设可切换 |
| 学术 API 限流 / 字段变化 | 研究扫描质量下降 | 中 | 限速 + 重试 + 多源冗余；结构化结果做字段容错 |
| 网页搜索不可用 | 扫描只基于学术源 | 低 | 列验证项，不可用则降级为纯学术源并告知用户 |
| 输出格式不稳定（Markdown、公式） | 渲染问题 | 中 | 复用一期 `render.ts`（marked + DOMPurify + KaTeX）；失败降级纯文本 |
| 安全：Agent 执行任意命令 | 数据风险 | 高 | pi 只注册自有工具；claude 关工具 + dontAsk 双保险 + 空工作目录 + `--strict-mcp-config`；写工具确认 |
| CLI/sidecar 自身留存会话记录 | 用户预期落差 | 低 | 设置页说明；pi 会话状态在应用数据目录内 |
| Windows | — | 不进二期 | 进程与通道代码平台隔离（`sidecar/` 模块），三期再做 |
| 页级缓存 / FTS5 工作量 | 拖慢工具桥 | 中 | 与适配器并行；FTS 未就绪 LIKE 兜底 |

**不回避的短板**：主路线押在 pi 这个年轻项目上，其演进速度和接口稳定性不受本应用控制；内置 Node 运行时会显著增加安装包体积。换取的是完整掌控 Agent 行为（SDK 层工具注册与拦截）、不依赖外部 CLI 登录态、以及比外接 CLI 更好的嵌入体验。若阶段 A 不过，退路是已定参数的 claude 外接路线，产品形态不变。

---

## 9. 分期落地

### 9.1 阶段 A：技术验证（时间盒 2–3 天，全部出结论才进 B）

**pi 六条（首要，owner 已定）**：

- a) `pi-agent-core` 起最小 agent，把一个读文献库的工具注册为 `AgentTool` 并调通；
- b) 事件流映射到前端渲染（文本增量 / 工具调用 / 轮次结束）；
- c) 模型连通：用现有 OpenAI 兼容预设（DeepSeek / 智谱 / TokenPlus / splash）或本机 magpie 网关；
- d) 上下文压缩有着落（compaction 能否 SDK 复用，或自接 `transformContext`）；
- e) Node sidecar 打包进 Tauri 的体积与启动开销可接受（记录具体数字）；
- f) SDK 直嵌 vs 无头 JSON / RPC 二选一定案。

**claude 子项（0.5 天，仅可选后端）**：

- g) 受控参数组合在完整加载（magpie 生效）下跑通：空固定工作目录 + `--strict-mcp-config` + `--tools ""` + `--permission-mode dontAsk --permission-prompts none`，确认 magpie 认证可用、无工具可执行；
- h) CLI 发现顺序在**打包版 .app** 里验证（dev 模式不算）；
- i) 常驻进程逐轮时延实测（冷启动 / 预热首字 / `--resume` 恢复，各 10 次）。

（v0.1 的 codex 必验点全部删除。）

### 9.2 开发阶段

| 阶段 | 内容 | 产出 / 验收 |
|---|---|---|
| **B. PiBackend + 降级** | sidecar 启动监督、`AgentBackend` trait、`PiBackend`、`DirectApiBackend` 包装、事件归一化、取消、看门狗、后端状态显示 | 右侧栏用 pi 流式对话；杀掉 sidecar 自动降级直连，降级轮带一期注入 |
| **C. 会话模型 + claude 可选外接** | `0004` 迁移、文献会话列表、会话续接；随后工作台会话；`ClaudeCliBackend` + 发现顺序 | 多会话可用；重启续接；claude 可切换 |
| **D. 工具桥只读 + 前置改造** | 页级文本缓存、FTS5、运行时文件 + 通道、8 个只读工具、审计日志 | pi 能回答“我库里哪些文献提到 X”并给出处 |
| **E. 联动 + 写工具 + 研究扫描 + 外部接入** | `ref:` 引用芯片、`open_paper`、`ask_user`、`append_note`、学术检索工具、`import_papers`、`mcp-serve` 最小版 | 引用可跳转；结论可存笔记；研究现状扫描可入库；外部 Agent 在应用运行时可用只读工具 |
| 后续（三期） | 常驻对外 MCP 服务、制定实验计划、Windows、图谱/精读卡片另出设计 | 另立设计稿 |

---

## 10. 已拍板决策记录（2026-12-25，owner）

| # | 问题 | 决策 |
|---|---|---|
| 1 | 默认后端 | 内置 pi；claude 可选外接；直连兜底 |
| 2 | 工作台会话 | 做，排在文献会话之后（阶段 C） |
| 3 | 写操作 | 二期只开 `append_note`（确认、只追加、限长）；打标签不做 |
| 4 | 整篇注入 | Agent 模式停用；降级/选定直连的轮次恢复一期注入；拼装按后端走 |
| 5 | Windows | 不进二期；平台相关代码隔离 |
| 6 | 外部 Agent 接 MCP | 二期末尾最小版：应用运行时只读可用，未运行提示先打开应用；完整常驻服务留三期 |
| — | 后端主路线 | 先试 pi（MIT），阶段 A 六条验证通过才开发；claude 降为可选；codex 删除 |
| — | 评审 P1×4 | `--bare` 不作默认；CLI 发现顺序 + 打包版必验；降级轮上下文按后端；令牌改运行时文件（0600，通道地址 + 令牌） |
| — | 评审 P2×4 | claude 权限双保险；固定空工作目录；模型名不写死（从事件读）；`session_id` 矛盾修正（列已存在，迁移不加列） |
