# P2B：阶段 B 验收报告（PiBackend 进应用）

- 日期：2026-12-26　开发：claude worker
- 分支：`feature/p2-stage-b`（基于 main `1feeca7`）。提交：`1346142` sidecar 与产物管线（B0/B3/B4 的 sidecar 侧）、`15e4672` 监督器与事件归一化（B1/B2）、`91833fb` 轮次、看门狗、降级与压缩持久化（B3–B6）、`c5e213e` 前端 AI 栏（B7）；本报告和证据单独一个提交。
- 依据：`docs/二期开发任务清单.md` v2 的 B0–B8 修订表、P2A 报告「八」的修订建议；设计稿 `docs/design/二期-agent架构.md` v0.2 的 4.1 / 4.2 / 4.5 / 4.6 / 7.6（冲突处以任务清单为准）。
- **总结论：B0–B8 全部做完，门禁全绿。任务清单 B8 点名的五条场景在联调桥上全部实测通过，其中「界面显示压缩中」另在浏览器里的真实界面上取证。建议进阶段 C。**
- 没有覆盖到的：Tauri 真窗口和打包版 .app 没有实测（全部走联调桥，见「七」第 1、2 条）；工具桥不在本阶段。
- 报告里的每个数字都由 `docs/reports/assets/p2b-*` 的证据文件算出来：核对脚本把每句话重新算一遍，再逐句在本报告里找。少数只存在于会话记录里的数字会标「会话记录」。

## 〇、环境与版本

| 项 | 版本 |
| --- | --- |
| 系统 | macOS 27.3（26C62），arm64 |
| Node | v26.13.0 |
| `@earendil-works/pi-agent-core` / `pi-ai` / `pi-mcp` / `pi-coding-agent` | 1.11.0（sidecar 的依赖，锁在 lockfile 里） |
| esbuild | 0.27.2 |
| Tauri | crate 2.13.1、CLI 2.13.1 |
| 新增的 Rust 依赖 | `tokio-util` 0.7（轮次的取消令牌） |
| 模型服务 | 本机 Splash，`unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M`。只向它发请求，没有起停 |

**怎么测的。** 联调桥（`src-tauri/examples/m5_ui_bridge.rs`）跑的是同一套 Rust 命令本体 + 真 sidecar 产物（`src-tauri/binaries/` 下刚构建的那一个）+ `/tmp` 下的临时库，不碰应用数据库。本阶段给桥补了两处：启动时和主应用一样预热 sidecar（原来桥不预热，和 `lib.rs` 的启动路径对不上）；加了 `debug_seed_paper` / `debug_seed_chat` / `debug_agent_state` 三条铺垫命令，因为 `chat_messages` 的全文检索触发器要用应用自己注册的分词函数，`sqlite3` 命令行插不进去。

界面取证用的是 `pnpm dev` + 浏览器（Playwright）+ 仓库根的 `smoke-bridge.html`：同一套前端代码、真实的 Rust 命令本体、真实的 sidecar 和模型服务，只是不经 Tauri 自己的 IPC 传输层。

## 一、做了什么（对照任务清单）

| 项 | 内容 | 落点 |
| --- | --- | --- |
| B0 | sidecar 产物管线：esbuild → Node SEA → 签名 → strip → 重签名；`--selftest` 自检；`externalBin` 注册 | `sidecar/build.sh`、`src-tauri/build.rs`、`tauri.conf.json`（上个提交已完成，本阶段重建后的数字见「三」） |
| B1 / B2 | 监督器（拉起、握手、退避重起、三次失败转降级、代次号）与 pi 事件归一化 | `src-tauri/src/sidecar/mod.rs`、`src-tauri/src/agent/{backend,normalize}.rs` |
| B3 | PiBackend 流式对话：应用每轮把服务商配置、全量历史和压缩状态发给 sidecar，sidecar 跑 pi 的 Agent 循环 | `src-tauri/src/agent/{pi,prompts}.rs`、`src-tauri/src/commands.rs`（`agent_send` / `agent_cancel` / `agent_backend_status`）、`sidecar/src/{main,pi-agent}.mjs` |
| B4 | 上下文压缩接入，五条约束逐条落地；摘要与覆盖位置由应用持有、随会话持久化 | `sidecar/src/compaction.mjs`、`src-tauri/src/agent/store.rs`、迁移 `0007_agent_state.sql` |
| B5 | 看门狗与取消：首包、断流、压缩停顿分开判；取消不杀常驻进程 | `src-tauri/src/agent/pi.rs`（`Watchdog`） |
| B6 | 降级到直连：该轮改走一期的直连，按一期方式注入当前页、选区、全文 | `src-tauri/src/agent/{mod,direct}.rs` |
| B7 | 前端 AI 栏：统一事件流的渲染、停止、后端状态芯片、回答方式切换 | `src/api/agent.ts`、`src/ai/store.ts`、`src/components/ai/{ChatPanel,MessageBubble}.vue`、`src/components/layout/AiPanel.vue` |
| B8 | 验收：门禁 + 桥实测 + 界面取证 + 本报告 | 证据 `docs/reports/assets/p2b-*` |

几条贯穿全局的约定，评审时值得先看：

- **终止事件契约。** 一轮恰好一条终止事件：`Done{stop}` 或 `Failed{kind,message}`。后端自己失败时不发终止事件，而是把错误交回 `AgentService`，由它决定降级、中断还是报错。
- **降级规则。** pi 失败且还没有任何输出，这一轮改走直连；已经有输出，就以「中断」收口并保留文本，不重发。显式选直连、「快速回答」、「补充全文」固定走直连。连续 3 次降级起，提示里加一句「已连续 N 次降级，请检查模型服务设置。」。
- **持久化。** 只有正常答完的轮次才入库（两条消息 + pi 的 baseline）；停止、中断、出错的轮次不入库。压缩一发生就落库，不等这一轮结束。
- **看门狗。** 默认时限：首包 60 秒（首包指模型的第一口输出，`agent_start` / `turn_start` 这类记账事件不算）、出字后断流 120 秒、压缩期间停表但总时长上限 300 秒；取消后给 sidecar 5 秒收口。进程没了立刻收口，不等看门狗。
- **监督器。** 启动后 15 秒内没报 ready 算失败；失败按 1 秒、2 秒退避重试，第 3 次转降级；降级后冷却 60 秒，冷却期内每轮直接走直连，过了再探一次。可执行文件不存在时直接转降级，状态显示「未检测到」。

## 二、门禁

`pnpm verify` = `format:check` + `lint` + `typecheck` + `test`（vitest 和 sidecar 的 node --test）+ `check:rust`（`cargo clippy --all-targets -D warnings`），另外单独跑 `cargo test`。最后一个代码提交 `c5e213e` 实跑的结果（日志在 `p2b-verify.txt`、`p2b-cargo-test.txt`、`p2b-gate-context.txt`）：

- 前端 vitest 479 个测试（29 个文件）全过
- sidecar 的 node --test 19 个全过
- cargo test 241 个库测试全过（agent 模块 36 个、sidecar 模块 9 个、迁移 5 个）
- prettier、eslint、vue-tsc、clippy 都没有告警

四个代码提交每一个都是过了门禁才提交的（验证 → `cargo test` 带看门狗 → 泄漏扫描 → 暂存 → 提交，用 `&&` 串成一条）。

## 三、B0 产物与启动数字

产物（`pnpm sidecar:build`，日志在 `p2b-sidecar-build.txt`）：

- bundle 4,606,286 字节 → 签名后的 SEA 150,293,328 字节 → strip 并重签名后 110,931,792 字节
- 最终产物 110,931,792 字节，sha256 08ccbdf1d1cf4205e525cf21fcec5f491f0965ac113f13024b0a263d7398cf08，codesign --verify --strict 通过
- selftest 通过

启动（`p2b-startup.json`，每次都是新进程 + 新库）：

- 应用启动到 sidecar 就绪：5 次全新启动分别是 153 / 189 / 180 / 193 / 167 毫秒（最短 153、中位 180、最长 193）。这段时间里主界面不被阻塞——预热是后台起的。
- 桥自己的 HTTP 接口 15–29 毫秒就可用了
- 启动后紧接着的第一轮 1,185–1,393 毫秒答完，首字 839–954 毫秒，5 次都由 pi 正常答完
- 桥进程被结束 21–22 毫秒后 sidecar 自行退出（父进程没了，标准输入跟着关闭）——主应用崩溃或被强杀时不会留下孤儿进程。

说明：这 5 次量的时候模型服务是热的。模型冷唤醒时的首字要另算，P2A 报告「八」第 5 条记的是「Splash 冷唤醒首字可到约 3.8 秒」，这次没有重新量。换新二进制后的第一跑也比上面慢（P2A 记为 0.6–0.8 秒，只一次）。

## 四、B8 点名的五条场景

全部对着最终构建实测：桥 `91833fb` 的二进制 + 上面的 sidecar 产物 + 本机 Splash。时间都从「发出这一轮」算起。

| # | 场景 | 判定 | 关键读数 |
| --- | --- | --- | --- |
| 1 | 对话 | 过 | 两轮都走 pi；热态一轮 0.4–0.9 秒 |
| 2 | 杀 sidecar 降级 | 过 | 18 毫秒降级直连并提示；约 1.24 秒后新进程就绪，下一轮回到 pi |
| 3 | 断网降级 | 过 | 连接被拒 18 毫秒内两步都报错；黑洞端点 60 秒首包看门狗触发后降级 |
| 4 | 长会话触发压缩且界面显示「压缩中」 | 过 | 状态事件 `compacting`；真实界面芯片「压缩中…」、气泡「正在压缩对话历史…」 |
| 5 | 压缩后仍答对最早信息 | 过 | 暗号 ORCHID-7429 答对；摘要落库，下一轮复用、不再压缩 |

### 1. 对话

`p2b-chat.json`：第 1 轮 901 毫秒（首个事件 24、思考 85、首字 523），第 2 轮 445 毫秒（首字 361）；两轮都走 pi，进程没有更换（pid 20634），第 2 轮接着上文答「循环（recurrence）和卷积（convolutions）。（第 1 页）」。

### 2. 杀 sidecar 降级

`p2b-kill-idle.json`——空闲时 kill -9：发出后 18 毫秒降级（「科研助手没能回答（pi sidecar 进程已退出），这一轮改用直连模型。」），直连 1,663 毫秒答完（首字 794）；从杀掉到新进程就绪 1,242 毫秒；下一轮回到 pi，1,308 毫秒；pid 20634 → 21411，失败计数 0。

`p2b-kill-mid.json`——回答中途 kill -9：首字出现在 3,045 毫秒，杀掉后 19 毫秒以中断收口（failed:sidecar，「回答中断，已输出的内容已保留（pi sidecar 进程已退出）。」）；结果 stop=interrupted，已输出的「**先说明」保留，没有重发（后端仍是 pi、degraded=false）；从杀掉到新进程就绪 1,250 毫秒，下一轮 pi 563 毫秒。

从杀掉到新进程就绪的 1.24 秒是「1 秒退避 + 约 0.2 秒拉起到 ready」，和「三」里的启动数字对得上。

### 3. 断网降级

`p2b-offline-refused.json`（把服务商指向没人监听的端口）——服务商指向被拒的端口：18 毫秒内两步都失败——pi 报「科研助手没能回答（网络错误：Connection error.: bad port），这一轮改用直连模型。」，直连随后以 failed:network 收口（Connection refused (os error 61)）；sidecar 进程没有动（pid 21446，状态 ready），切回可用的配置后下一轮 pi 878 毫秒。

`p2b-offline-hang.json`（黑洞端点：连得上，但对端永不应答）——服务商指向黑洞端点：60,018 毫秒首包看门狗触发（「科研助手没能回答（超时：pi 60 秒内模型没有返回任何内容（进程还在，可能卡住了）），这一轮改用直连模型。 已连续 4 次降级，请检查模型服务设置。」），sidecar 被杀掉（此刻状态 stopped、pid 无）；直连又等了 120,021 毫秒的读超时，以 failed:timeout 收口，整轮 180,039 毫秒；切回后 pi 1,283 毫秒恢复（新 pid 22256）。

这一条有两点要说明。提示里的「已连续 4 次」是对的：这个桥实例在它之前刚跑过「连杀三次」，中间没有成功的 pi 轮，计数接着往下数。被杀掉的 sidecar 不会自己重起，下一轮发出时才拉起（状态停在 stopped）。

### 4. 长会话触发压缩，界面显示「压缩中」

`p2b-compaction.json`——种入 144 条消息、564,241 字符（按字符数 ÷ 4 估算 141,060 token，阈值 114,688），首条消息里埋了暗号 ORCHID-7429。

经桥发一轮：第 1 轮 32,513 毫秒，状态序列 starting → ready → compacting → ready → answering：「压缩中」从 23 到 25,158 毫秒（25,135 毫秒），首字 32,450 毫秒，答「ORCHID-7429」；后端 pi、没有降级；摘要 5,898 字符、覆盖 124 条消息、含暗号=true；落库的 baseline 是 16,837 token / 146 条。

真实界面（`p2b-ui-compaction.json`，截图留在 `/tmp/pr_smoke/p2b/shots/`，不入库）：

- 浏览器里的真实界面（第 2 次）：发送后 36 毫秒气泡显示「正在思考…」，77 毫秒芯片变成「压缩中…」、气泡变成「正在压缩对话历史…」，28,117 毫秒回到「就绪」，35,477 毫秒答完——「压缩中…」一共显示了 28,040 毫秒，回答是「ORCHID-7429」，回答下方标着「科研助手」和模型名，没有降级提示
- 第 1 次：242 毫秒出现「压缩中…」，1,980 毫秒处截图，最后同样答「ORCHID-7429」；两次落库的摘要分别是 6,565 和 5,332 字符，都含暗号，都覆盖 124 条
- 两次的落库状态：coveredCount 124 / 124，baselineMessageCount 146 / 146，baselineTokens 17,598 / 17,363

压缩本身是两段摘要（原因见「六」第 3 条）。把每一次摘要请求都记下来的结果（`p2b-summary-probe.json`）：同一段对话单独跑压缩模块（不经桥）：分 2 段，摘要了 124 条消息。第 1 段提示 73,899 token（缓存命中 73,888），输出 2,472 token（其中思考 1,120），16,798 毫秒；第 2 段提示 21,356 token（缓存命中 16,384），输出 3,206 token（其中思考 1,487），18,926 毫秒。两段都是 finish=stop、max_completion_tokens=8192；整次 35,752 毫秒，摘要 5,952 字符。压缩前估算 141,131 token，压缩后实际发出 23 条消息、估算 21,128 token。

耗时取决于模型服务的前缀缓存。同一种对话更早跑过一遍，那次「压缩中」74,456 毫秒、整轮 81,942 毫秒，摘要 5,451 字符，同样答对（`p2b-compaction-earlier.json`）。这几次的缓存状态没有单独记，所以报告只给两个实测值，不说哪次是「冷」的。

### 5. 压缩后仍答对最早信息

暗号在对话的第一条消息里，压缩时它所在的 124 条消息被摘要替换。上一节的两次桥实测和两次界面实测都答对了。再问一轮（`p2b-compaction.json`）：第 2 轮 267 毫秒，状态序列 starting → ready → answering（没有再压缩），仍答「ORCHID-7429」；对话历史共 148 条。

摘要里带着暗号的原文：其中一次落库的摘要在「## Constraints & Preferences」一节里原文是：「**Project codename: `ORCHID-7429`** — user explicitly said: "remember this for the whole conversation: our project codename is ORCHID-7429.…」（`p2b-ui-compaction-state-2.json`）

## 五、其它实测场景

- **停止**（`p2b-stop.json`）：首字出现在 1,801 毫秒，随即点停止，22 毫秒后以 done(aborted) 收口；已输出的「抱歉，」留在对话里，进程没有更换（pid 20634），下一轮照常 2,636 毫秒。
- **连杀三次**（`p2b-degraded.json`）——连杀三次、每次杀完立刻发一轮：三轮都在发出后 19 / 24 / 23 毫秒降级，直连分别 1,668 / 652 / 653 毫秒答完；每次从杀掉到新进程就绪 1,242 / 1,238 / 1,237 毫秒；第三次降级的提示末尾多了「已连续 3 次降级，请检查模型服务设置。」；结束后状态 ready、失败计数 0。
- **没检测到 sidecar**（`p2b-missing.json`，对着产物路径不存在的另一个桥实例）：sidecar 路径不存在：状态 missing（失败计数 3、pid 无）；三轮都在发出后 24 / 21 / 19 毫秒降级，直连 1,052 / 310 / 438 毫秒答完；提示是「科研助手没能回答（没有找到 sidecar 程序（/tmp/pr_smoke/p2b/no-such-dir/pi-agent）），这一轮改用直连模型。」，第三轮同样多了「已连续 3 次降级，请检查模型服务设置。」
- **固定走直连的三种情况**（`p2b-direct.json`）：显式选直连 605 毫秒，「快速回答」443 毫秒（首字 228，没有思考增量），「补充全文」953 毫秒；三轮后端都是 direct、degraded=false，「补充全文」那一轮答的是「节选提到四部分内容：引言（序列转换模型依赖循环结构）、方法（自注意力关联序列中各位置）、结果（在 WMT 2014 翻译上取得新高）以及相关工作的回顾（早期把注意力用于循环网络）。」

## 六、实测中发现并修掉的问题

第 1–4 条是单测全绿、到了真实链路才暴露的；第 6 条是单测查出来的。

**1. 带历史的第二轮整轮报错（pi-ai 的坑）。** 经桥发第二轮时 pi 报 `Cannot read properties of undefined (reading 'totalTokens')`。pi-ai 发请求前会扫历史，直接读最近一条助手消息的 `usage.totalTokens`，没有守卫；应用发来的历史是 `{role, content}`，没有这个字段。修法：sidecar 把历史换成 pi 自己的消息形态（助手消息带分块 content 和一份全零的 usage，全零不会被当成服务商口径）。回归测试 `sidecar/test/history.test.mjs` 里留着踩坑的现场。

**2. 首包看门狗永远轮不到。** 黑洞场景第一次跑，约 120 秒才降级而不是 60 秒（会话记录）。原因：`agent_start` / `turn_start` 这类记账事件把「已有首包」置了真。修法：只有模型的输出（正文、思考、工具调用、消息结束）才算首包；用来测的桩也改成「先发记账事件再挂起」。修复后的读数是「四」第 3 条的 60,018 毫秒。

**3. 压缩撞了输出上限，而且之后每一轮都降级。** 压缩场景第一次跑没有通过：每一轮都先显示「压缩中」，随后降级直连，答不出暗号；摘要没有存下来，所以下一轮重来一遍。那一轮的证据文件后来被最终一轮覆盖了，这里引用的是机制证据（`p2b-summary-cap.json`）。修复前的机制证据——一次请求带全部 124 条待摘要的消息（估算 121,494 token）：pi-ai 实际发出的请求里 max_completion_tokens=1，服务商 95 毫秒后回 finish_reason=length（提示 93,435 token，只生成了 1 个 token），官方摘要函数随即抛「Summarization failed: generation hit the token cap and the summary is incomplete」。

原因不在服务商。直接问服务商（不经 pi）同一段对话：提示 108,093 token、max_tokens 8192 时 74,010 毫秒答完，输出 3,152 token（思考 1,491），finish=stop，摘要里有暗号=true；max_tokens 32768 时 11,287 毫秒、finish=stop。直接问「暗号是什么」也答得对（49,693 / 479 毫秒）（`p2b-splash-probe.json`）。

原因在 pi-ai：它发请求前按「字符数 ÷ 3.5」估输入，估到窗口之外时把输出上限压到最低（1 个 token）。P2A 的实测里被摘要的那一段约 10.5 万 token（÷4），换成 ÷3.5 还在窗口内，所以没撞上；这次种入的对话比阈值高出约 2.6 万 token，一段摘要装不下。平时一轮只涨几千 token，不容易撞到，但一撞就是永久性的：每一轮都降级，直到用户清空会话。

修法在 `sidecar/src/compaction.mjs`，三条都有单元测试：

- **分段摘要**。要摘要的那一段超过一次请求的预算（默认窗口 131,072 时约 11.2 万 token）就在 user 消息处切开，从最早的一段起依次摘要，后一段接着前一段的摘要更新。最多 4 段；再多时留最早的一段与最近的几段，中段的丢掉并在摘要里注明。实测就是上面的「分 2 段」。
- **撞了输出上限但已经有正文**：当可用的摘要收下，截到 8,000 字符。正文不足 300 字符仍按失败。
- **做到一半失败**：已经摘要完的前几段照常生效，没摘要到的部分原样留在上下文里，下一轮接着压。

**4. 每条历史回答下面都挂着「正在生成…」。** 浏览器里打开长对话时看到 72 条历史回答全带着这一行（会话记录）。原因是 B7 重构 `toMessage` 时复用了「新消息」的构造函数，它给助手消息默认 `streaming: true`。修了一行，并给已有的用例补上 `streaming: false` 的断言；把这行改回去用例会红，改回来转绿（变异检查）。

**5. 「未检测到」时的提示文案。** 冷却期内的降级原因原来一律是「pi sidecar 已降级（连续启动失败）」，可执行文件不在时会把人引去查模型服务。现在直说「没有找到 sidecar 程序（路径）」。

**6. 监督器在启动中途退出时干等。** 这一条是单测查出来的：子进程在报 ready 之前就退出时，`ensure_started` 会等满 15 秒超时。加了旁路通知，进程一退立刻收口。

## 七、遗留与建议

1. **Tauri 真窗口没有实测。** 界面取证走的是联调桥 + 浏览器。Tauri 的 IPC 传输层（参数名的 camelCase 映射、Channel 的原生通道）没有覆盖到——按以前的记录，单测拦不住这一层的契约错误。请项目经理或 owner 在真窗口里点检一遍：问一轮、点停止、切回答方式、看状态芯片。
2. **打包版 .app 没有验证。** sidecar 产物随包、签名、启动这些在 P2A 的 A6 里验过一次；本阶段重建了产物、改了协议，没有重跑 `tauri build`。
3. **上下文窗口是写死的默认值。** 服务商配置里没有窗口和输出上限两个字段，sidecar 默认按 131,072 / 8,192 处理。本机 Splash 实际支持的窗口比这大得多。建议阶段 C 做会话模型时把这两个字段加进服务商配置；窗口配得准，压缩会晚很多才触发。
4. **黑洞端点的总等待是 180 秒。** pi 的 60 秒之后，直连还要再等 120 秒的读超时（一期定下的值）。可以讨论降级轮是否沿用更短的超时。
5. **摘要失败没有跨轮记忆。** sidecar 无状态，每轮独立判断。如果摘要因为服务商一侧的原因连续失败，每一轮都会先试一次摘要（冷缓存时要几十秒）再降级。分段摘要修掉的是「必然失败」的那一种；剩下的情况没有做退避。
6. **压缩期间只有一句「压缩中…」。** 这次实测是 25–75 秒；没有进度，也没有预计时间。
7. **回答方式切换只对本次运行有效。** 重启后回到默认的科研助手，阶段 C 随会话保存。
8. **「快速回答」靠改走直连实现。** pi 的 openai-completions 适配器关不掉默认思考的模型，所以关思考的那一轮不发给 pi。
9. **科研助手的回答常带一段「这与文献内容无关」的说明。** 这是模型对着系统提示词的行为，属于提示词调优，阶段 C 再看。
10. **云端服务商的真实 Key 没有验证。** 等 owner 确认（之前已经请示过）。

## 八、复现

工具脚本都在 `/tmp/pr_tools/`，不入仓库（带本机路径）：

1. `pnpm sidecar:build`，确认 `src-tauri/binaries/pi-agent-aarch64-apple-darwin` 是新的。
2. 起桥：`PAPER_READER_SIDECAR=<产物路径> sh /tmp/pr_tools/p2b_bridge.sh <端口> <临时库目录>`。把 `PAPER_READER_SIDECAR` 指向不存在的路径，就是「没检测到 sidecar」的形态（不设这个变量时，桥会按主应用的顺序去找同目录和 `target/` 下的产物）。
3. 铺垫：`node /tmp/pr_tools/p2b_seed_compaction.mjs <端口> <输出 json> paper` 种一篇文献；把 `paper` 换成 `long` 再种一段 72 轮的长对话（首条消息带暗号）。
4. 跑场景：`node /tmp/pr_tools/p2b_scenarios.mjs <端口> <输出目录> chat stop kill_idle kill_mid offline_refused direct degraded missing compaction`。`offline_hang` 需要先另起黑洞端点 `node /tmp/pr_tools/p2b_blackhole.mjs 18099`，并且和 `compaction` 分开跑（都要独占模型服务才量得准）。
5. 启动数字：`node /tmp/pr_tools/p2b_startup.mjs <产物路径> <桥二进制> <起始端口> <库根目录> <轮数> <输出 json>`。
6. 界面：`pnpm dev`，浏览器打开 `http://localhost:1420/smoke-bridge.html?bridge=http://127.0.0.1:<端口>`。
7. 核对本报告的数字：`node /tmp/pr_tools/p2b_report_check.mjs docs/reports/assets docs/reports/P2B-验收报告.md`（缺任何一句都返回非零）。

## 九、过程事故（如实）

1. **压缩场景是在 B8 实测时才失败的。** B4 的代码在 B0 那个提交里就写完了，单测用的是很小的窗口和注入的假摘要函数，没有覆盖「一段摘要装不下」；拖到验收才暴露。补上的 8 个用例里有一个就是按 pi-ai 的估算口径逐段核对预算。
2. **首轮失败的证据被覆盖。** 压缩场景第一次失败的 JSON 和控制台输出，被后来的最终一轮写到了同一个路径上。报告里只引用机制证据，「每轮都降级」的现象按会话记录陈述。后来的场景脚本改成输出目录和文件名按轮次区分。
3. **历史回答显示「正在生成…」是界面实测才发现的。** 479 个前端测试全绿的时候这个毛病已经在工作区里了；原因是重构时复用了一个语义不同的构造函数，而读历史那条用例只断言了后端和模型名，没有断言 `streaming`。
4. **会话开头的摘要数字和实际对不上。** 压缩摘要里写的是「store.test.ts 35 个测试、库测试 240 个」，实际是 30 个和 241 个。所以本报告的数字不靠摘要，全部由脚本从证据文件算出来再回查。
5. **heredoc 违例一次。** 这一段会话开头有一条空操作命令带了 `<<`，违反了「不用 heredoc」的约定；之后没有再犯。
6. **探针自己出过错一次。** 排查压缩时，第一版探针用了普通字符串 content 的消息，pi 的估算函数只数了用户消息（会话记录：38,336 token），看起来像「不该压缩」。换成和真实链路同形的消息后才对上。

## 十、证据文件清单（`docs/reports/assets/`）

| 文件 | 内容 |
| --- | --- |
| `p2b-verify.txt`、`p2b-cargo-test.txt`、`p2b-gate-context.txt` | 提交 `c5e213e` 时的门禁日志 |
| `p2b-sidecar-build.txt` | sidecar 构建的各步大小、selftest、产物指纹 |
| `p2b-startup.json` | 5 次全新启动的时间线与启动后第一轮 |
| `p2b-chat.json` | 场景 1：对话两轮 |
| `p2b-kill-idle.json`、`p2b-kill-mid.json` | 场景 2：空闲时杀、回答中途杀 |
| `p2b-offline-refused.json`、`p2b-offline-hang.json` | 场景 3：连接被拒、黑洞端点 |
| `p2b-compaction.json` | 场景 4 / 5：长对话触发压缩、下一轮复用摘要（含落库的摘要全文） |
| `p2b-compaction-earlier.json` | 同一场景更早的一遍（耗时更长的那次） |
| `p2b-ui-compaction.json`、`p2b-ui-compaction-state-1.json`、`p2b-ui-compaction-state-2.json` | 浏览器真实界面的两次时间线与落库状态 |
| `p2b-summary-probe.json` | 压缩模块单独跑：每一次摘要请求的提示、缓存命中、输出、耗时 |
| `p2b-summary-cap.json` | 修复前撞输出上限的机制证据（请求参数与服务商应答） |
| `p2b-splash-probe.json` | 直接问服务商的对照（不经 pi） |
| `p2b-stop.json`、`p2b-degraded.json`、`p2b-missing.json`、`p2b-direct.json` | 其它场景：停止、连杀三次、没检测到 sidecar、固定走直连 |
