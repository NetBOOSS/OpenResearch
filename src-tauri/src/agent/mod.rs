//! Agent 后端（设计 4）：统一事件流、pi 默认后端、直连兜底与降级。
//!
//! - [`backend`]：`AgentEvent` 与后端契约（[`backend::AgentBackend`]）。
//! - [`normalize`]：B2 的事件归一化（契约测试用 P2A 的实测时间线）。
//! - [`pi`]：B3，经 [`crate::sidecar`] 跑 pi（B5 的看门狗也在那）。
//! - [`claude`]：C5，可选外接的 Claude CLI（常驻进程、`--resume` 续接、发现顺序）。
//! - [`direct`]：B6，包装现有 `llm` 模块（一期注入）。
//! - [`store`]：B4，压缩状态随会话持久化。
//! - [`prompts`]：Agent 轮的最小上下文注入。
//!
//! 降级规则（设计 4.6 + B6）：Agent 一轮（pi 或 claude）在**没有输出任何正文 / 思考前**失败
//! （进程起不来、进程被杀、看门狗超时、模型报错、没检测到 Claude CLI）→ 该轮降级直连，直连轮
//! 恢复一期注入；已经输出了部分文本才失败 → 保留已输出内容并标记「已中断」，不自动重发
//! （避免重复回答）。
//! 降级只发生在轮次级，不改会话默认后端；连续 3 次降级提示检查设置。
//!
//! 两种单条消息固定走直连，因为只有直连做得到：「快速回答」（pi-ai 的 openai-completions
//! 关不掉默认就思考的模型）和「补充全文」（Agent 模式停用整篇注入，决策 4）。

pub mod backend;
pub mod claude;
pub mod direct;
pub mod normalize;
pub mod pi;
pub mod prompts;
pub mod store;

use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::agent::backend::{
    AgentBackend, AgentError, AgentEvent, BackendTurn, EventSink, FailureKind, StopKind, TurnInput,
    TurnOutcome,
};
use crate::agent::claude::{ClaudeCli, ClaudeStatus, SETTING_CLI_PATH, SETTING_SHELL_CACHE};
use crate::agent::direct::DirectBackend;
use crate::agent::pi::{PiBackend, Watchdog};
use crate::chat::ChatMessageRecord;
use crate::db::Db;
use crate::llm::Endpoint;
use crate::llm::context::{PaperContext, build_system_prompt, build_workspace_system_prompt};
use crate::provider::DEFAULT_CONTEXT_WINDOW;
use crate::sidecar::{HistoryWire, ProviderWire, Supervisor};

// 会话由 chat_sessions 表驱动（二期 C1，迁移 0008 把一期「一篇文献一个会话」的 default
// 历史回填成「历史会话」）；一轮发到哪个会话由 TurnInput::session_id 指定。

/// 连续降级到这个次数，提示里加一句「请检查模型服务设置」。
const DEGRADED_STREAK_HINT: u32 = 3;

/// 降级直连轮的读超时（D 的顺手项）：Agent 那边已经等过一次失败，直连兜底不再等满
/// 默认的 120 秒——黑洞端点的整轮等待从 180 秒收到 90 秒左右。
const DEGRADE_DIRECT_TIMEOUT: Duration = Duration::from_secs(30);

/// 会话标识（压缩状态的键）：chat_sessions 的 id 本身。
pub fn session_ref(session_id: i64) -> String {
    session_id.to_string()
}

/// 一轮的后端选择。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackendChoice {
    /// 默认：pi，失败降级直连。
    Auto,
    /// 用户明确选了 pi（失败同样降级并提示）。
    Pi,
    /// 用户选了外接的 Claude CLI（失败同样降级并提示）。
    Claude,
    /// 用户明确选了直连（一期行为 + 一期注入）。
    Direct,
}

impl BackendChoice {
    pub fn parse(value: Option<&str>) -> Self {
        match value {
            Some("pi") => BackendChoice::Pi,
            Some("claude") => BackendChoice::Claude,
            Some("direct") => BackendChoice::Direct,
            _ => BackendChoice::Auto,
        }
    }
}

/// 后端状态（前端显示：就绪 / 启动中 / 重启中 / 已降级 / 未检测到）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    /// 默认后端名。
    pub backend: &'static str,
    /// ready | starting | restarting | degraded | missing | stopped
    pub state: &'static str,
    pub failures: u32,
    /// sidecar 进程号（排障：从外面杀掉它验证降级）；没在跑是 None。
    pub pid: Option<u32>,
    /// sidecar 日志文件（排障入口）。
    pub log_path: String,
    /// 可选外接的 Claude CLI 的状态（二期 C5）。
    pub claude: ClaudeStatus,
}

/// Agent 服务：监督器 + pi / claude / 直连三个后端 + 当前轮的取消令牌 + 轮次编排。
pub struct AgentService {
    supervisor: Arc<Supervisor>,
    primary: Box<dyn AgentBackend>,
    claude: Arc<ClaudeCli>,
    fallback: Box<dyn AgentBackend>,
    current: Mutex<Option<CancellationToken>>,
    /// 同一时刻只跑一轮（sidecar 也是一次只跑一轮）。
    turn_gate: tokio::sync::Mutex<()>,
    /// 连续降级的轮数；Agent 成功一轮就清零。
    degraded_streak: AtomicU32,
    /// 工具桥运行时文件的路径（二期 D）：sidecar 的 turn 消息和 claude 的 `--mcp-config`
    /// 都要引用它。没起桥是 None（Agent 没有工具）。
    bridge_runtime: Mutex<Option<PathBuf>>,
}

impl AgentService {
    pub fn new(supervisor: Arc<Supervisor>) -> Arc<Self> {
        let workspace = supervisor
            .log_path()
            .parent()
            .map(|dir| dir.join("agent-workspace"))
            .unwrap_or_else(|| std::env::temp_dir().join("paper-reader-agent-workspace"));
        Self::build(supervisor, Watchdog::default(), workspace)
    }

    /// claude 的工作目录显式给（应用启动路径用 `<应用数据目录>/agent-workspace`）。
    pub fn with_workspace(supervisor: Arc<Supervisor>, workspace: PathBuf) -> Arc<Self> {
        Self::build(supervisor, Watchdog::default(), workspace)
    }

    /// 无 sidecar 的实例（测试用）：pi 轮永远走降级直连。
    pub fn offline() -> Arc<Self> {
        let root =
            std::env::temp_dir().join(format!("paper-reader-agent-offline-{}", std::process::id()));
        Self::with_workspace(
            Supervisor::new(root.join("pi-agent-missing"), root.join("offline.log")),
            root.join("agent-workspace"),
        )
    }

    /// 测试用：给看门狗注入短时限。
    #[cfg(test)]
    pub(super) fn with_watchdog(supervisor: Arc<Supervisor>, watchdog: Watchdog) -> Arc<Self> {
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let unique = COUNTER.fetch_add(1, Ordering::Relaxed) + 1;
        let workspace = std::env::temp_dir().join(format!(
            "paper-reader-claude-test-{}-{unique}",
            std::process::id()
        ));
        Self::build(supervisor, watchdog, workspace)
    }

    fn build(supervisor: Arc<Supervisor>, watchdog: Watchdog, workspace: PathBuf) -> Arc<Self> {
        Arc::new(AgentService {
            supervisor: Arc::clone(&supervisor),
            primary: Box::new(PiBackend::with_watchdog(Arc::clone(&supervisor), watchdog)),
            claude: ClaudeCli::new(workspace, watchdog),
            fallback: Box::new(DirectBackend),
            current: Mutex::new(None),
            turn_gate: tokio::sync::Mutex::new(()),
            degraded_streak: AtomicU32::new(0),
            bridge_runtime: Mutex::new(None),
        })
    }

    /// 记下工具桥运行时文件的路径（`lib.rs` 起好桥之后调）。传 None 表示桥不在。
    pub fn set_bridge_runtime(&self, path: Option<PathBuf>) {
        *self.bridge_runtime.lock().expect("agent bridge lock") = path;
    }

    fn bridge_runtime(&self) -> Option<String> {
        self.bridge_runtime
            .lock()
            .expect("agent bridge lock")
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned())
    }

    pub fn supervisor(&self) -> &Arc<Supervisor> {
        &self.supervisor
    }

    /// 可选外接的 Claude CLI 后端（状态、设置、测试用的探测位置都从这走）。
    pub fn claude(&self) -> &ClaudeCli {
        &self.claude
    }

    /// 应用启动预热（设计 4.5）：拉起 sidecar；失败不致命（状态显示 + 轮次降级）。
    /// 顺带把 Claude CLI 探测一遍（按设置）：固定目录都没有时用登录 shell 探测一次并缓存——
    /// 那一步要读完全部启动文件，慢，所以放在这个后台任务里做。
    pub async fn warm_up(&self, db: &Db) {
        let _ = self.supervisor.ensure_started().await;
        let (path, _) = claude_settings(db).unwrap_or_default();
        self.claude.configure(path.as_deref(), None);
        if !self.claude.found() {
            let found = claude::probe_login_shell().await;
            self.claude
                .configure(path.as_deref(), found.as_ref().and_then(|p| p.to_str()));
            if let Ok(conn) = db.lock() {
                // 没探到也写：空串等于「没有缓存」。
                let _ = crate::settings::set_setting(
                    &conn,
                    SETTING_SHELL_CACHE,
                    &found.map(|p| p.display().to_string()).unwrap_or_default(),
                );
            }
        }
    }

    /// 设置页的「重新探测」：不看旧缓存，从头探一遍；固定目录都没有就用登录 shell 探测一次，
    /// 结果缓存进设置。
    pub async fn redetect_claude(&self, db: &Db) -> Result<ClaudeStatus, String> {
        self.redetect_claude_with(db, claude::probe_login_shell())
            .await
    }

    /// [`Self::redetect_claude`] 的本体：登录 shell 探测那一步可以换（测试用）。
    pub async fn redetect_claude_with(
        &self,
        db: &Db,
        probe: impl Future<Output = Option<PathBuf>>,
    ) -> Result<ClaudeStatus, String> {
        let (path, _) = claude_settings(db)?;
        self.claude.configure(path.as_deref(), None);
        let mut cached = None;
        if !self.claude.found() {
            cached = probe.await;
            self.claude
                .configure(path.as_deref(), cached.as_ref().and_then(|p| p.to_str()));
        }
        {
            let conn = db
                .lock()
                .map_err(|_| "数据库正忙，请稍后重试。".to_string())?;
            crate::settings::set_setting(
                &conn,
                SETTING_SHELL_CACHE,
                &cached.map(|p| p.display().to_string()).unwrap_or_default(),
            )?;
        }
        Ok(self.claude.status())
    }

    /// 按设置同步 Claude CLI 的探测结果（状态命令来问之前调；几个 stat，很快）。
    pub fn sync_claude(&self, db: &Db) {
        if let Ok((path, cache)) = claude_settings(db) {
            self.claude.configure(path.as_deref(), cache.as_deref());
        }
    }

    pub fn status(&self) -> AgentStatus {
        let state = if !self.supervisor.binary_exists() {
            "missing"
        } else {
            self.supervisor.status_label()
        };
        AgentStatus {
            backend: "pi",
            state,
            failures: self.supervisor.failure_count(),
            pid: self.supervisor.pid(),
            log_path: self.supervisor.log_path().display().to_string(),
            claude: self.claude.status(),
        }
    }

    /// 取消当前轮（不杀常驻进程）。有轮在跑返回 true。
    pub fn cancel_current(&self) -> bool {
        match self.current.lock().expect("agent current lock").take() {
            Some(token) => {
                token.cancel();
                true
            }
            None => false,
        }
    }

    /// 应用退出：优雅停掉 sidecar 与 claude 的常驻进程。
    pub async fn shutdown(&self) {
        self.supervisor.shutdown().await;
        self.claude.shutdown().await;
    }

    /// 跑一轮（编排 + 持久化都在这里；事件经 `on_event` 推给前端）。
    ///
    /// 事件约定见 [`backend::AgentBackend`]：一轮恰好一条终止事件。命令的返回值是同一结论的
    /// 完整版——`stop == Interrupted` 表示中途断流（`content` 是已输出的部分、`error` 是原因）。
    pub async fn run_turn(
        &self,
        db: &Db,
        input: &TurnInput,
        choice: BackendChoice,
        on_event: &EventSink<'_>,
    ) -> Result<TurnOutcome, AgentError> {
        let _gate = self
            .turn_gate
            .try_lock()
            .map_err(|_| AgentError::api("上一轮还在回答，请先停止。"))?;
        let token = CancellationToken::new();
        *self.current.lock().expect("agent current lock") = Some(token.clone());
        // 轮次被中途丢弃（调用方不再等它）时也要收口：令牌作废，见 `Current`。
        let _current = Current(self);
        let result = self.turn_inner(db, input, choice, &token, on_event).await;
        *self.current.lock().expect("agent current lock") = None;
        self.finish(result, on_event)
    }

    async fn turn_inner(
        &self,
        db: &Db,
        input: &TurnInput,
        choice: BackendChoice,
        token: &CancellationToken,
        on_event: &EventSink<'_>,
    ) -> Result<TurnOutcome, AgentError> {
        let turn = prepare(db, input, self.bridge_runtime())?;
        let forced_direct = input.quick_answer || input.full_text.is_some();
        if choice == BackendChoice::Direct || forced_direct {
            let outcome = self
                .fallback
                .run_turn(&turn, &input.user_content, token, on_event)
                .await?;
            self.persist(db, input, &turn, &outcome, "");
            return Ok(outcome);
        }

        // Agent 轮：选了 Claude 走外接的 Claude CLI，其余（默认）走内置的 pi。
        // 跟踪是否已输出过正文 / 思考（降级判据）、累计文本（中断时保留）、事件里读到的模型名；
        // 压缩一发生就落库（B4 约束 2），这个事件不往前端发。
        let use_claude = choice == BackendChoice::Claude;
        // 提示文案的开头与兜底原因：按没能回答的那个 Agent 说。
        let (lead, fallback) = if use_claude {
            ("Claude 没能回答", "Claude 轮次失败")
        } else {
            ("科研助手没能回答", "科研助手轮次失败")
        };
        if use_claude {
            self.claude.configure(
                turn.claude_cli_path.as_deref(),
                turn.claude_shell_cache.as_deref(),
            );
        }
        let primary: &dyn AgentBackend = if use_claude {
            self.claude.as_ref()
        } else {
            self.primary.as_ref()
        };
        let saw_output = AtomicBool::new(false);
        let partial = Mutex::new((String::new(), String::new()));
        let seen_model = Mutex::new(String::new());
        // 这一轮的工具调用记录（二期 D5）：调用与结果配成对再落库，规则见 [`ToolLedger`]。
        let tool_calls = Mutex::new(ToolLedger::default());
        let forward = |event: AgentEvent| {
            match &event {
                AgentEvent::TextDelta { content } => {
                    saw_output.store(true, Ordering::Relaxed);
                    partial
                        .lock()
                        .expect("agent partial lock")
                        .0
                        .push_str(content);
                }
                AgentEvent::ReasoningDelta { content } => {
                    saw_output.store(true, Ordering::Relaxed);
                    partial
                        .lock()
                        .expect("agent partial lock")
                        .1
                        .push_str(content);
                }
                AgentEvent::Started { model, .. } | AgentEvent::Model { name: model } => {
                    *seen_model.lock().expect("agent model lock") = model.clone();
                }
                AgentEvent::ToolCall {
                    id, name, summary, ..
                } => {
                    tool_calls
                        .lock()
                        .expect("agent tools lock")
                        .call(id, name, summary);
                }
                AgentEvent::ToolResult {
                    id,
                    name,
                    ok,
                    brief,
                    detail,
                } => {
                    tool_calls
                        .lock()
                        .expect("agent tools lock")
                        .result(id, name, *ok, brief, detail);
                }
                AgentEvent::Compaction {
                    summary,
                    covered_count,
                } => {
                    if let Ok(conn) = db.lock() {
                        store::save_compaction(&conn, &turn.session_ref, summary, *covered_count);
                    }
                    return;
                }
                _ => {}
            }
            on_event(event);
        };
        let run = primary
            .run_turn(&turn, &input.user_content, token, &forward)
            .await;

        match run {
            // 正常结束或用户停止。
            Ok(outcome) if outcome.stop != StopKind::Error => {
                self.degraded_streak.store(0, Ordering::Relaxed);
                let tool_calls_json = tool_calls.lock().expect("agent tools lock").records_json();
                let mut outcome = outcome;
                // 一轮里「正文 → 工具 → 正文」时，结果的 content 只是最后一段（后端按
                // 最后一条助手消息回）。研究扫描这类流程里报告在前、追问在后，落库要
                // 存整轮的正文——界面流式时就是这么显示的。
                let (accumulated, _) = partial.lock().expect("agent partial lock").clone();
                if accumulated.chars().count() > outcome.content.chars().count() {
                    outcome.content = accumulated;
                }
                self.persist(db, input, &turn, &outcome, &tool_calls_json);
                Ok(outcome)
            }
            failed => {
                // 失败分类与原因：模型层的在结果的 error 里（按文案归类），
                // 进程 / 看门狗层的是 Err。
                let (kind, reason) = match &failed {
                    Ok(outcome) => (
                        outcome
                            .error
                            .as_deref()
                            .map(FailureKind::from_message)
                            .unwrap_or(FailureKind::Other),
                        outcome.error.clone(),
                    ),
                    Err(error) => (error.kind, Some(error.message.clone())),
                };
                let reason = reason.unwrap_or_else(|| fallback.to_string());
                // 报错文案来自服务商，万一回显了 Key：打码（与一期 LlmError 同样的处理）。
                let reason = crate::llm::error::redact(&reason, &turn.endpoint.api_key);
                if saw_output.load(Ordering::Relaxed) {
                    // 中途断流：保留已输出内容并标记「已中断」，不自动重发（设计 4.6）。
                    let (content, reasoning) = partial.lock().expect("agent partial lock").clone();
                    let model = seen_model.lock().expect("agent model lock").clone();
                    on_event(AgentEvent::Failed {
                        kind: kind.label().into(),
                        message: format!("回答中断，已输出的内容已保留（{reason}）。"),
                    });
                    Ok(TurnOutcome {
                        stop: StopKind::Interrupted,
                        content,
                        reasoning,
                        model,
                        backend: primary.kind().label().into(),
                        degraded: false,
                        usage: None,
                        error: Some(reason),
                        baseline_tokens: None,
                        baseline_message_count: None,
                        agent_session_id: None,
                    })
                } else {
                    let streak = self.degraded_streak.fetch_add(1, Ordering::Relaxed) + 1;
                    let notice = degrade_notice(kind, &reason, streak, lead);
                    self.degrade(db, input, &turn, &notice, token, on_event)
                        .await
                }
            }
        }
    }

    /// 该轮降级直连（B6）：提示原因 + 直连 + 一期注入。降级轮用更短的直连超时
    /// （[`DEGRADE_DIRECT_TIMEOUT`]）——这轮已经等过一次失败了。
    async fn degrade(
        &self,
        db: &Db,
        input: &TurnInput,
        turn: &BackendTurn,
        notice: &str,
        token: &CancellationToken,
        on_event: &EventSink<'_>,
    ) -> Result<TurnOutcome, AgentError> {
        on_event(AgentEvent::status("degraded", Some(notice.to_string())));
        let mut direct_turn = turn.clone();
        direct_turn.direct_read_timeout = Some(DEGRADE_DIRECT_TIMEOUT);
        let outcome = self
            .fallback
            .run_turn(&direct_turn, &input.user_content, token, on_event)
            .await?;
        let outcome = TurnOutcome {
            degraded: true,
            ..outcome
        };
        self.persist(db, input, turn, &outcome, "");
        Ok(outcome)
    }

    /// 轮次收尾的持久化：正常结束写两条消息 + pi 的 baseline；助手消息带上这一轮的
    /// 工具调用记录（`tool_calls_json`）。停止 / 中断 / 出错的轮次不入库
    /// （一期同样只在回答完成后写库；部分回答没有「是否完整」的标记，入库会被当成完整回答）。
    fn persist(
        &self,
        db: &Db,
        input: &TurnInput,
        turn: &BackendTurn,
        outcome: &TurnOutcome,
        tool_calls_json: &str,
    ) {
        let Ok(conn) = db.lock() else {
            return;
        };
        if outcome.stop == StopKind::Stop {
            let _ = crate::chat::append_message(
                &conn,
                input.session_id,
                "user",
                input.user_content.trim(),
                "",
            );
            let _ = crate::chat::append_message_with_turn(
                &conn,
                input.session_id,
                "assistant",
                &outcome.content,
                &outcome.reasoning,
                tool_calls_json,
                // 二期 E8：历史消息标出是哪个后端、哪个模型答的。
                Some(outcome.backend.as_str()),
                Some(outcome.model.as_str()),
            );
            if outcome.backend == "pi" {
                store::save_baseline(
                    &conn,
                    &turn.session_ref,
                    outcome.baseline_tokens,
                    outcome.baseline_message_count,
                );
            }
            // claude 轮：记下 claude 那边的会话号，下次 --resume 续接（停止 / 中断的轮次
            // 应用这边不入库，claude 那边也不续，两边保持一致）。
            if let Some(id) = outcome.agent_session_id.as_deref() {
                let _ = crate::chat::set_session_agent_session_id(&conn, input.session_id, id);
            }
        }
    }

    /// 命令失败时补一条终止事件 `Failed`（中途断流的那条在 `turn_inner` 里就发了——
    /// 那里才知道失败分类）。
    fn finish(
        &self,
        result: Result<TurnOutcome, AgentError>,
        on_event: &EventSink<'_>,
    ) -> Result<TurnOutcome, AgentError> {
        match result {
            Err(error) => {
                on_event(AgentEvent::Failed {
                    kind: error.kind.label().into(),
                    message: error.message.clone(),
                });
                Err(error)
            }
            other => other,
        }
    }
}

/// 降级提示：原因（模型层的报错多半是服务商的英文原话，前面补一个中文类别才看得懂），
/// 连续降级到 [`DEGRADED_STREAK_HINT`] 次起再加一句检查设置的建议（设计 4.6）。
/// `lead` 是提示的开头（「科研助手没能回答」或「Claude 没能回答」）。
fn degrade_notice(kind: FailureKind, reason: &str, streak: u32, lead: &str) -> String {
    let category = match kind {
        FailureKind::Sidecar => String::new(),
        other => format!("{}：", other.label_cn()),
    };
    let mut notice = format!("{lead}（{category}{reason}），这一轮改用直连模型。");
    if streak >= DEGRADED_STREAK_HINT {
        notice.push_str(&format!(" 已连续 {streak} 次降级，请检查模型服务设置。"));
    }
    notice
}

/// 一轮里的工具调用账本（二期 D5）：界面上一张卡片 = 一次调用 + 它的结果，所以结果
/// 事件要配回各自的调用，整轮结束再落库。
#[derive(Default)]
struct ToolLedger(Vec<Value>);

impl ToolLedger {
    fn call(&mut self, id: &str, name: &str, summary: &str) {
        self.0.push(json!({
            "id": id,
            "name": name,
            "summary": summary,
            "ok": Value::Null,
            "brief": "",
            "detail": "",
        }));
    }

    /// 结果配回调用。两边都有 id 就按 id——claude 一条消息里可以并行调两次同名工具，
    /// 按名字配会串；没有 id（老 sidecar）配最早一个还没结果的同名调用（pi 串行执行）。
    fn result(&mut self, id: &str, name: &str, ok: bool, brief: &str, detail: &str) {
        let unresolved = |entry: &Value| entry["ok"].is_null();
        let index = if id.is_empty() {
            None
        } else {
            self.0
                .iter()
                .position(|entry| unresolved(entry) && entry["id"] == id)
        };
        let index = index.or_else(|| {
            self.0
                .iter()
                .position(|entry| unresolved(entry) && entry["name"] == name)
        });
        if let Some(entry) = index.and_then(|index| self.0.get_mut(index)) {
            entry["ok"] = json!(ok);
            entry["brief"] = json!(brief);
            entry["detail"] = json!(detail);
        }
    }

    /// 落库的 JSON 文本（空账本落空串，历史里读出来好判）。只带界面要的五个字段
    /// （配对用的 id 不落库）。`detail` 是结果开头的一段：卡片展开后看的摘要，
    /// 重新打开会话时也从这里还原。
    fn records_json(&self) -> String {
        if self.0.is_empty() {
            return String::new();
        }
        let records: Vec<Value> = self
            .0
            .iter()
            .map(|entry| {
                json!({
                    "name": entry["name"],
                    "summary": entry["summary"],
                    "ok": entry["ok"],
                    "brief": entry["brief"],
                    "detail": entry["detail"],
                })
            })
            .collect();
        Value::Array(records).to_string()
    }
}

/// Claude CLI 的两项设置（手填路径、登录 shell 探测的缓存）；没设过是 None。
pub fn claude_settings(db: &Db) -> Result<(Option<String>, Option<String>), String> {
    let conn = db
        .lock()
        .map_err(|_| "数据库正忙，请稍后重试。".to_string())?;
    let read = |key: &str| {
        crate::settings::get_setting(&conn, key)
            .map(|value| value.filter(|value| !value.trim().is_empty()))
    };
    let path = read(SETTING_CLI_PATH)?;
    let cache = read(SETTING_SHELL_CACHE)?;
    Ok((path, cache))
}

/// 轮次进行中的标记：正常收尾时 `current` 已被置空；轮次被中途丢弃时这里兜底——
/// 作废令牌，并把 sidecar 重起（那一轮在进程里还跑着，不杀会串进下一轮）。
struct Current<'a>(&'a AgentService);

impl Drop for Current<'_> {
    fn drop(&mut self) {
        let token = self.0.current.lock().expect("agent current lock").take();
        if let Some(token) = token {
            token.cancel();
            let supervisor = Arc::clone(self.0.supervisor());
            tokio::spawn(async move {
                supervisor.restart().await;
            });
        }
    }
}

/// 锁内读齐一轮要用的材料（不跨 await）。文献上下文从会话里取：工作台会话没有文献。
fn prepare(
    db: &Db,
    input: &TurnInput,
    bridge_runtime: Option<String>,
) -> Result<BackendTurn, AgentError> {
    let conn = db
        .lock()
        .map_err(|_| AgentError::api("数据库正忙，请稍后重试。"))?;
    let session = crate::chat::get_session(&conn, input.session_id)
        .ok_or_else(|| AgentError::api("会话不存在，可能已被删除。"))?;
    let paper_context = match session.paper_id {
        Some(paper_id) => {
            let paper = crate::paper::list::get_paper(&conn, paper_id)
                .map_err(AgentError::api)?
                .ok_or_else(|| AgentError::api("文献不存在，可能已被删除。"))?;
            Some(PaperContext {
                title: paper.title,
                authors: paper.authors,
                year: paper.year,
                journal: paper.journal,
            })
        }
        None => None,
    };
    let session_ref = session_ref(input.session_id);
    let history: Vec<ChatMessageRecord> =
        crate::chat::list_messages(&conn, input.session_id).map_err(AgentError::api)?;
    let provider = active_provider(&conn)?;
    let setting = |key: &str| {
        crate::settings::get_setting(&conn, key)
            .map(|value| value.filter(|value| !value.trim().is_empty()))
            .map_err(AgentError::api)
    };
    Ok(BackendTurn {
        session_id: input.session_id,
        agent_session_id: (!session.agent_session_id.is_empty())
            .then(|| session.agent_session_id.clone()),
        agent_system_prompt: prompts::agent_system_prompt(
            paper_context.as_ref(),
            input.page_number,
            &input.page_text,
        ),
        direct_system_prompt: match &paper_context {
            Some(context) => build_system_prompt(
                context,
                input.page_number,
                &input.page_text,
                input
                    .full_text
                    .as_deref()
                    .map(|text| (input.user_content.as_str(), text)),
            ),
            None => build_workspace_system_prompt(),
        },
        history: history
            .into_iter()
            .map(|record| HistoryWire {
                role: record.role,
                content: record.content,
            })
            .collect(),
        compaction: store::load_compaction(&conn, &session_ref),
        provider: provider_wire(&provider),
        endpoint: Endpoint::from(&provider),
        max_output_tokens: provider.max_output_tokens.map(|value| value as u32),
        quick_answer: input.quick_answer,
        claude_cli_path: setting(SETTING_CLI_PATH)?,
        claude_shell_cache: setting(SETTING_SHELL_CACHE)?,
        session_ref,
        bridge_runtime,
        direct_read_timeout: None,
    })
}

/// 使用中的模型配置（直连与 pi 轮的降级兜底都走它）。
fn active_provider(
    conn: &rusqlite::Connection,
) -> Result<crate::provider::ModelProvider, AgentError> {
    crate::provider::get_active_provider(conn)
        .map_err(AgentError::api)?
        .ok_or_else(|| {
            AgentError::api("尚未启用任何模型服务，请先在「模型服务设置」里添加并启用一份。")
        })
}

/// model_providers → sidecar 的端点配置。
fn provider_wire(provider: &crate::provider::ModelProvider) -> ProviderWire {
    ProviderWire {
        base_url: provider.base_url.clone(),
        api_key: (!provider.api_key.is_empty()).then(|| provider.api_key.clone()),
        model: provider.model.clone(),
        provider_type: Some(provider.provider_type.clone()),
        // 窗口随每轮传给 sidecar（没填按缺省），压缩阈值不再靠 sidecar 里写死的数；
        // 最大输出没填时不传：sidecar 按 8192 兜底（二期 C6 之前的现状）。
        context_window: Some(provider.context_window.unwrap_or(DEFAULT_CONTEXT_WINDOW) as u64),
        max_tokens: provider.max_output_tokens.map(|value| value as u32),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::mock::{MockServer, Scripted};
    use crate::sidecar::CompactionWire;
    use crate::sidecar::test_support::wait_for;
    use crate::sidecar::test_support::{Stub, stub, supervisor};
    use std::sync::Mutex as StdMutex;
    use std::time::Duration;

    /// SSE 事件之间要用空行隔开（每个 `data:` 后跟空行才算一帧）。
    fn sse_answer() -> Vec<String> {
        vec![
            "data: {\"choices\":[{\"delta\":{\"content\":\"直连的回答\"}}]}\n\n".into(),
            "data: {\"choices\":[{\"finish_reason\":\"stop\",\"delta\":{}}]}\n\n".into(),
            "data: [DONE]\n\n".into(),
        ]
    }

    fn input(text: &str) -> TurnInput {
        // fixture 的库里 paper 1 的第一个会话，id 恒为 1（全新内存库）。
        TurnInput {
            session_id: 1,
            user_content: text.into(),
            page_number: 3,
            page_text: "第 3 页的原文".into(),
            full_text: None,
            quick_answer: false,
        }
    }

    /// 工作台会话的输入（fixture 里建的第 2 个会话）。
    fn workspace_input(text: &str) -> TurnInput {
        TurnInput {
            session_id: 2,
            user_content: text.into(),
            page_number: 1,
            page_text: String::new(),
            full_text: None,
            quick_answer: false,
        }
    }

    /// 临时库（一篇文献 + 指向 mock 服务的模型配置）+ 桩 sidecar + AgentService。
    struct Fixture {
        dir: tempfile::TempDir,
        db: Db,
        supervisor: Arc<Supervisor>,
        agent: Arc<AgentService>,
        server: MockServer,
    }

    async fn fixture(kind: Option<Stub>, watchdog: Watchdog) -> Fixture {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = rusqlite::Connection::open_in_memory().expect("内存库");
        crate::db::migrations::run_migrations(&conn).expect("迁移");
        conn.execute_batch(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size, authors)
             VALUES (1, 'Attention Is All You Need', 'papers/a.pdf', 'h', 1, 'Vaswani');",
        )
        .expect("seed");
        // 文献会话（id 1）+ 工作台会话（id 2）：全新内存库里 id 是确定的。
        crate::chat::create_session(&conn, "paper", Some(1), "文献会话").expect("会话");
        crate::chat::create_session(&conn, "workspace", None, "工作台").expect("会话");
        let server = MockServer::start(|_| Scripted::sse(200, sse_answer()));
        let saved = crate::provider::save_provider(
            &conn,
            None,
            &crate::provider::ProviderInput {
                name: "mock".into(),
                provider_type: "custom".into(),
                base_url: server.base_url.clone(),
                api_key: Some("sk-secret-1234567890".into()),
                model: "test-model".into(),
                context_window: None,
                max_output_tokens: None,
            },
        )
        .expect("模型配置");
        crate::provider::set_active_provider(&conn, saved.id).expect("启用");
        let binary = match kind {
            Some(kind) => stub(dir.path(), kind),
            None => dir.path().join("missing-pi-agent"),
        };
        let supervisor = supervisor(binary, dir.path());
        let agent = AgentService::with_watchdog(Arc::clone(&supervisor), watchdog);
        // 本机可能真装了 claude：测试里探测的位置钉死成「哪儿都不看」，只认设置里手填的路径。
        agent.claude().pin_roots(claude::SearchRoots::default());
        Fixture {
            dir,
            db: Db::new(conn),
            supervisor,
            agent,
            server,
        }
    }

    fn sink() -> (
        Arc<StdMutex<Vec<AgentEvent>>>,
        impl Fn(AgentEvent) + Send + Sync,
    ) {
        let log = Arc::new(StdMutex::new(Vec::new()));
        let copy = Arc::clone(&log);
        let forward = move |event: AgentEvent| copy.lock().expect("events lock").push(event);
        (log, forward)
    }

    fn statuses(events: &[AgentEvent]) -> Vec<String> {
        events
            .iter()
            .filter_map(|event| match event {
                AgentEvent::Status { status, .. } => Some(status.clone()),
                _ => None,
            })
            .collect()
    }

    fn terminal(events: &[AgentEvent]) -> Vec<String> {
        events
            .iter()
            .filter_map(|event| match event {
                AgentEvent::Done { stop } => Some(format!("done:{stop:?}")),
                AgentEvent::Failed { kind, .. } => Some(format!("failed:{kind}")),
                _ => None,
            })
            .collect()
    }

    fn messages(db: &Db) -> Vec<ChatMessageRecord> {
        let conn = db.lock().expect("db");
        crate::chat::list_messages(&conn, 1).expect("messages")
    }

    fn state(db: &Db) -> CompactionWire {
        let conn = db.lock().expect("db");
        store::load_compaction(&conn, "1")
    }

    /// 起真进程（假的 claude CLI）的用例用这一档：首包、空闲都放宽到 10 秒——起进程的
    /// 快慢不该决定用例的成败（门禁里出过一次：同一轮里几个起进程的用例一起没等到首包）。
    fn claude_watchdog() -> Watchdog {
        Watchdog {
            first_event: std::time::Duration::from_secs(10),
            idle: std::time::Duration::from_secs(10),
            ..Watchdog::fast()
        }
    }

    /// C6：上下文窗口随每轮传给 sidecar——配置里没填按缺省 131072，填了用填的；
    /// 最大输出没填不传（sidecar 按 8192 兜底，现状），填了照传。
    #[test]
    fn provider_wire_carries_the_configured_limits() {
        let base = crate::provider::ModelProvider {
            id: 1,
            name: "p".into(),
            provider_type: "custom".into(),
            base_url: "http://127.0.0.1:9/v1".into(),
            api_key: String::new(),
            model: "m".into(),
            is_active: true,
            context_window: None,
            max_output_tokens: None,
        };
        let unset = provider_wire(&base);
        assert_eq!(
            (unset.context_window, unset.max_tokens),
            (Some(131_072), None)
        );
        let set = crate::provider::ModelProvider {
            context_window: Some(262_144),
            max_output_tokens: Some(4_096),
            ..base
        };
        let wire = provider_wire(&set);
        assert_eq!(
            (wire.context_window, wire.max_tokens),
            (Some(262_144), Some(4_096))
        );
    }

    /// C6：配置里填了「最大输出」，直连轮的请求就带 max_tokens；没填不带（现状）。
    #[tokio::test]
    async fn direct_turns_send_the_configured_max_output() {
        let f = fixture(None, Watchdog::fast()).await;
        let (_log, forward) = sink();
        f.agent
            .run_turn(&f.db, &input("问"), BackendChoice::Direct, &forward)
            .await
            .expect("直连轮应成功");
        let body = f.server.requests()[0].json();
        assert!(body.get("max_tokens").is_none(), "没填时不该带：{body}");

        {
            let conn = f.db.lock().expect("db");
            let current = crate::provider::get_active_provider(&conn)
                .expect("active")
                .expect("配置");
            crate::provider::save_provider(
                &conn,
                Some(current.id),
                &crate::provider::ProviderInput {
                    name: current.name,
                    provider_type: current.provider_type,
                    base_url: current.base_url,
                    api_key: None,
                    model: current.model,
                    context_window: Some(8_192),
                    max_output_tokens: Some(64),
                },
            )
            .expect("save");
        }
        f.agent
            .run_turn(&f.db, &input("再问"), BackendChoice::Direct, &forward)
            .await
            .expect("直连轮应成功");
        assert_eq!(f.server.requests()[1].json()["max_tokens"], 64);
    }

    /// 工具轮（二期 D5）：事件流里有 ToolCall / ToolResult 卡片，助手消息的 tool_calls
    /// 落库成 JSON（名称、参数摘要、结果首行、结果摘要），用户消息不带。
    #[tokio::test]
    async fn a_tool_turn_persists_the_call_records() {
        let f = fixture(Some(Stub::Tooling), Watchdog::fast()).await;
        let (log, forward) = sink();
        let outcome = f
            .agent
            .run_turn(
                &f.db,
                &input("库里哪些文献提到注意力"),
                BackendChoice::Auto,
                &forward,
            )
            .await
            .expect("一轮应成功");
        assert_eq!(outcome.backend, "pi");
        assert_eq!(outcome.content, "半句");

        // 事件流：一条 ToolCall（带参数摘要）+ 一条 ToolResult。
        let events = log.lock().expect("events lock").clone();
        let call = events
            .iter()
            .find_map(|event| match event {
                AgentEvent::ToolCall { name, summary, .. } => Some((name.clone(), summary.clone())),
                _ => None,
            })
            .expect("应有 ToolCall 事件");
        assert_eq!(call.0, "search_library");
        assert!(call.1.contains("query=注意力"), "{}", call.1);
        // 结果卡片的标题是工具返回文本的首行，展开后看的摘要是结果的开头一段；
        // 调用与结果带的是同一个 id。
        let tool_events: Vec<&AgentEvent> = events
            .iter()
            .filter(|event| {
                matches!(
                    event,
                    AgentEvent::ToolCall { .. } | AgentEvent::ToolResult { .. }
                )
            })
            .collect();
        assert_eq!(tool_events.len(), 2, "{tool_events:?}");
        match (&tool_events[0], &tool_events[1]) {
            (
                AgentEvent::ToolCall {
                    id, name, summary, ..
                },
                AgentEvent::ToolResult {
                    id: result_id,
                    name: result_name,
                    ok,
                    brief,
                    detail,
                },
            ) => {
                assert_eq!((id.as_str(), name.as_str()), ("tc_1", "search_library"));
                assert!(summary.contains("query=注意力"), "{summary}");
                assert_eq!(result_id, "tc_1");
                assert_eq!(result_name, "search_library");
                assert!(ok);
                assert_eq!(brief, "检索「注意力」命中 1 篇：");
                assert!(detail.contains("第 5 页笔记"), "{detail}");
            }
            other => panic!("该是先调用后结果：{other:?}"),
        }

        // 落库：助手消息的 tool_calls 是配好对的 JSON。
        let stored = messages(&f.db);
        assert_eq!(stored.len(), 2);
        assert_eq!(stored[0].tool_calls, "", "用户消息不带工具记录");
        let records: Vec<serde_json::Value> =
            serde_json::from_str(&stored[1].tool_calls).expect("tool_calls 是 JSON");
        assert_eq!(records.len(), 1);
        assert_eq!(records[0]["name"], "search_library");
        assert_eq!(records[0]["ok"], serde_json::json!(true));
        assert!(
            records[0]["summary"]
                .as_str()
                .expect("summary")
                .contains("注意力")
        );
        assert_eq!(records[0]["brief"], "检索「注意力」命中 1 篇：");
        assert!(
            records[0]["detail"]
                .as_str()
                .expect("detail")
                .contains("第 5 页笔记")
        );
        // 落库的只有界面要的五个字段（配对用的 id 不落库）。
        assert_eq!(records[0].as_object().expect("object").len(), 5);
    }

    /// 配对规则：两边都有 id 按 id（claude 一条消息里并行的同名调用），没有 id 配最早一个
    /// 还没结果的同名调用（老 sidecar / pi 串行执行）。
    #[test]
    fn tool_records_pair_by_id_then_by_name() {
        let mut ledger = ToolLedger::default();
        assert_eq!(ledger.records_json(), "", "空账本落空串");
        ledger.call("a", "search_library", "query=注意力");
        ledger.call("b", "search_library", "query=attention");
        // 结果按调用顺序回来：按 id 各回各家，按名字倒着配就会串。
        ledger.result(
            "a",
            "search_library",
            true,
            "检索「注意力」命中 1 篇：",
            "摘要甲",
        );
        ledger.result("b", "search_library", false, "令牌不符，已拒绝。", "");
        // 没有 id 的：按名字配最早一个没结果的。
        ledger.call("", "read_notes", "paper_id=2");
        ledger.call("", "read_notes", "paper_id=9");
        ledger.result("", "read_notes", true, "《甲》的笔记：", "");
        ledger.result("", "read_notes", false, "文献不存在：id=9", "");
        // 结果先到、调用后到，或者名字对不上：不新建记录。
        ledger.result("zzz", "read_paper_text", true, "先到的结果", "先到的摘要");
        ledger.call("", "read_paper_text", "paper_id=1");
        let records: Vec<Value> =
            serde_json::from_str(&ledger.records_json()).expect("tool_calls 是 JSON");
        assert_eq!(records.len(), 5);
        let briefs: Vec<&str> = records
            .iter()
            .map(|record| record["brief"].as_str().expect("brief"))
            .collect();
        assert_eq!(
            briefs,
            [
                "检索「注意力」命中 1 篇：",
                "令牌不符，已拒绝。",
                "《甲》的笔记：",
                "文献不存在：id=9",
                "",
            ]
        );
        assert_eq!(records[0]["detail"], "摘要甲");
        assert_eq!(records[1]["detail"], "");
        assert_eq!(records[0]["ok"], serde_json::json!(true));
        assert_eq!(records[1]["ok"], serde_json::json!(false));
        // 没配上对的调用：ok 仍是 null（界面上显示进行中），摘要为空。
        assert_eq!(records[4]["ok"], Value::Null);
        assert_eq!(records[4]["detail"], "");
        // 落库的字段只有界面要的五个。
        assert_eq!(records[0].as_object().expect("object").len(), 5);
    }

    /// pi 正常一轮：走的是 pi，消息入库，baseline 落库；直连一次都没被调用。
    #[tokio::test]
    async fn pi_turn_persists_messages_and_baseline() {
        let f = fixture(Some(Stub::Answer), Watchdog::fast()).await;
        let (log, forward) = sink();
        let outcome = f
            .agent
            .run_turn(&f.db, &input("问"), BackendChoice::Auto, &forward)
            .await
            .expect("一轮应成功");
        assert_eq!(outcome.stop, StopKind::Stop);
        assert_eq!(outcome.backend, "pi");
        assert!(!outcome.degraded);
        assert_eq!(outcome.model, "stub-model");
        assert!(f.server.requests().is_empty(), "pi 成功时不该碰直连");

        let stored = messages(&f.db);
        assert_eq!(
            stored
                .iter()
                .map(|m| (m.role.as_str(), m.content.as_str()))
                .collect::<Vec<_>>(),
            [("user", "问"), ("assistant", "半句")]
        );
        assert_eq!(stored[1].reasoning, "想一想", "思考过程单独存");
        let saved = state(&f.db);
        assert_eq!(saved.baseline_tokens, 12);
        assert_eq!(saved.baseline_message_count, 2);

        let events = log.lock().expect("events lock").clone();
        assert_eq!(statuses(&events), ["starting", "ready", "answering"]);
        assert_eq!(terminal(&events), ["done:Stop"]);
        f.supervisor.shutdown().await;
    }

    /// 工作台会话（C4）：没有文献上下文，pi 照常答、照常入库；降级轮的直连提示词
    /// 也是工作台版（不带「当前文献」）。
    #[tokio::test]
    async fn workspace_session_turns_without_paper_context() {
        let f = fixture(Some(Stub::Answer), Watchdog::fast()).await;
        let (_log, forward) = sink();
        let outcome = f
            .agent
            .run_turn(
                &f.db,
                &workspace_input("帮我规划"),
                BackendChoice::Auto,
                &forward,
            )
            .await
            .expect("一轮应成功");
        assert_eq!(
            (outcome.stop, outcome.backend.as_str()),
            (StopKind::Stop, "pi")
        );
        {
            let conn = f.db.lock().expect("db");
            let stored = crate::chat::list_messages(&conn, 2).expect("messages");
            assert_eq!(stored.len(), 2);
            assert_eq!(stored[0].paper_id, None, "工作台会话的消息没有文献");
        }
        f.supervisor.shutdown().await;

        let f2 = fixture(Some(Stub::Failing), Watchdog::fast()).await;
        let (_log2, forward2) = sink();
        let outcome = f2
            .agent
            .run_turn(
                &f2.db,
                &workspace_input("再问"),
                BackendChoice::Auto,
                &forward2,
            )
            .await
            .expect("降级轮应成功");
        assert!(outcome.degraded);
        let requests = f2.server.requests();
        let body = requests[0].json();
        let system = body["messages"][0]["content"].as_str().expect("system");
        assert!(system.contains("工作台会话"), "{system}");
        assert!(!system.contains("当前文献"), "{system}");
        f2.supervisor.shutdown().await;
    }

    /// pi 没输出就报错：该轮降级直连，直连轮带一期注入，界面收到降级原因。
    #[tokio::test]
    async fn pi_failure_without_output_degrades_to_direct_with_phase_one_injection() {
        let f = fixture(Some(Stub::Failing), Watchdog::fast()).await;
        let (log, forward) = sink();
        let outcome = f
            .agent
            .run_turn(&f.db, &input("这篇讲了什么"), BackendChoice::Auto, &forward)
            .await
            .expect("降级轮应成功");
        assert_eq!(outcome.stop, StopKind::Stop);
        assert_eq!(outcome.backend, "direct");
        assert!(outcome.degraded);
        assert_eq!(outcome.content, "直连的回答");

        let requests = f.server.requests();
        assert_eq!(requests.len(), 1);
        let body = requests[0].json();
        let system = body["messages"][0]["content"].as_str().expect("system");
        assert!(
            system.contains("第 3 页的原文"),
            "降级轮带一期注入：{system}"
        );
        assert!(system.contains("Attention Is All You Need"));
        assert!(system.contains("第 3 页"));
        assert!(body["messages"][1]["content"].as_str() == Some("这篇讲了什么"));

        let events = log.lock().expect("events lock").clone();
        let degraded = events.iter().find_map(|event| match event {
            AgentEvent::Status { status, reason } if status == "degraded" => reason.clone(),
            _ => None,
        });
        let reason = degraded.expect("应有降级提示");
        assert!(reason.contains("401 Unauthorized"), "{reason}");
        assert!(reason.contains("改用直连模型"), "{reason}");
        assert!(events.iter().any(
            |event| matches!(event, AgentEvent::Started { backend, .. } if backend == "direct")
        ));
        assert_eq!(terminal(&events), ["done:Stop"]);
        // 降级轮是完整的问答，照常入库。
        assert_eq!(messages(&f.db).len(), 2);
        f.supervisor.shutdown().await;
    }

    /// 已经输出了一半才断：保留已输出内容、标记中断，不自动重发（直连一次都不调）。
    #[tokio::test]
    async fn output_then_failure_is_interrupted_not_resent() {
        let f = fixture(Some(Stub::Dying), Watchdog::default()).await;
        let (log, forward) = sink();
        let outcome = f
            .agent
            .run_turn(&f.db, &input("问"), BackendChoice::Auto, &forward)
            .await
            .expect("中断不是命令失败");
        assert_eq!(outcome.stop, StopKind::Interrupted);
        assert_eq!(outcome.content, "半句");
        assert!(!outcome.degraded);
        assert_eq!(outcome.backend, "pi");
        assert!(
            outcome
                .error
                .as_deref()
                .is_some_and(|e| e.contains("进程已退出")),
            "{:?}",
            outcome.error
        );
        assert!(f.server.requests().is_empty(), "不该自动重发");
        assert!(messages(&f.db).is_empty(), "中断的轮次不入库");
        let events = log.lock().expect("events lock").clone();
        assert!(events.contains(&AgentEvent::TextDelta {
            content: "半句".into()
        }));
        assert_eq!(terminal(&events), ["failed:sidecar"]);
        assert!(!statuses(&events).contains(&"degraded".to_string()));
        f.supervisor.shutdown().await;
    }

    /// sidecar 不在：每轮都降级；连续 3 次在提示里加一句「请检查设置」。
    #[tokio::test]
    async fn repeated_degrades_add_a_hint_on_the_third() {
        let f = fixture(None, Watchdog::fast()).await;
        let (log, forward) = sink();
        let mut notices = Vec::new();
        for _ in 0..3 {
            f.agent
                .run_turn(&f.db, &input("问"), BackendChoice::Auto, &forward)
                .await
                .expect("降级轮应成功");
            let events = log.lock().expect("events lock").clone();
            let reason = events
                .iter()
                .rev()
                .find_map(|event| match event {
                    AgentEvent::Status { status, reason } if status == "degraded" => reason.clone(),
                    _ => None,
                })
                .expect("降级提示");
            notices.push(reason);
        }
        // 前两次只说明原因；第三次起提示里带「连续 N 次降级」。
        assert!(!notices[0].contains("次降级"), "{}", notices[0]);
        assert!(!notices[1].contains("次降级"), "{}", notices[1]);
        assert!(notices[2].contains("已连续 3 次降级"), "{}", notices[2]);
        assert_eq!(f.agent.status().state, "missing");
        f.supervisor.shutdown().await;
    }

    /// 「快速回答」「补充全文」只有直连做得到：开着时这一轮固定走直连，pi 不被调用。
    #[tokio::test]
    async fn quick_answer_and_full_text_force_the_direct_backend() {
        let f = fixture(Some(Stub::Answer), Watchdog::fast()).await;
        let (log, forward) = sink();
        let mut quick = input("快问");
        quick.quick_answer = true;
        let outcome = f
            .agent
            .run_turn(&f.db, &quick, BackendChoice::Pi, &forward)
            .await
            .expect("应成功");
        assert_eq!(outcome.backend, "direct");
        assert!(!outcome.degraded, "这是按规则选的直连，不是降级");
        // 关思考的参数确实带上了（custom 类型用 OpenAI 的写法）。
        let body = f.server.requests()[0].json();
        assert_eq!(body["reasoning_effort"], "none");

        let mut full = input("全文里有什么");
        full.full_text = Some("Introduction talks about apples.".into());
        let outcome = f
            .agent
            .run_turn(&f.db, &full, BackendChoice::Auto, &forward)
            .await
            .expect("应成功");
        assert_eq!(outcome.backend, "direct");
        let body = f.server.requests()[1].json();
        assert!(
            body["messages"][0]["content"]
                .as_str()
                .unwrap_or_default()
                .contains("全文节选"),
            "补充全文的一轮带全文节选"
        );
        let events = log.lock().expect("events lock").clone();
        assert!(!statuses(&events).contains(&"degraded".to_string()));
        assert!(
            !events.iter().any(
                |event| matches!(event, AgentEvent::Started { backend, .. } if backend == "pi")
            ),
            "pi 不该被调用"
        );
        assert_eq!(messages(&f.db).len(), 4);
        f.supervisor.shutdown().await;
    }

    /// 直连也失败（两家都连不上）：命令报错，终止事件恰好一条 Failed。
    #[tokio::test]
    async fn direct_failure_ends_with_one_failed_event() {
        let f = fixture(None, Watchdog::fast()).await;
        // 把模型配置指到一个没人听的端口。
        {
            let conn = f.db.lock().expect("db");
            conn.execute(
                "UPDATE model_providers SET base_url = 'http://127.0.0.1:9/v1'",
                [],
            )
            .expect("改配置");
        }
        let (log, forward) = sink();
        let error = f
            .agent
            .run_turn(&f.db, &input("问"), BackendChoice::Direct, &forward)
            .await
            .expect_err("连不上应失败");
        assert_eq!(error.kind, FailureKind::Network);
        let events = log.lock().expect("events lock").clone();
        assert_eq!(terminal(&events), ["failed:network"]);
        assert!(messages(&f.db).is_empty());
        f.supervisor.shutdown().await;
    }

    /// 同一时刻只跑一轮：上一轮还在时再发，直接拒绝，不起第二轮。
    #[tokio::test]
    async fn a_second_turn_is_rejected_while_one_is_running() {
        let f = fixture(
            Some(Stub::Silent),
            Watchdog {
                first_event: Duration::from_millis(300),
                ..Watchdog::fast()
            },
        )
        .await;
        let (log, forward) = sink();
        let watcher = Arc::clone(&log);
        let first_input = input("第一问");
        let second_input = input("第二问");
        let (first, second) = tokio::join!(
            f.agent
                .run_turn(&f.db, &first_input, BackendChoice::Auto, &forward),
            async {
                // 等第一轮真的开始（收到了状态事件）再发第二轮。
                wait_for("第一轮开始", || {
                    !watcher.lock().expect("events lock").is_empty()
                })
                .await;
                f.agent
                    .run_turn(&f.db, &second_input, BackendChoice::Auto, &forward)
                    .await
            }
        );
        // 第一轮：桩不应答 → 首事件超时 → 降级直连，照常拿到回答。
        let first = first.expect("第一轮降级后应成功");
        assert!(first.degraded);
        assert_eq!(first.content, "直连的回答");
        // 第二轮：被拒绝，没有起第二轮。
        let second = second.expect_err("上一轮还在时应拒绝");
        assert!(
            second.message.contains("上一轮还在回答"),
            "{}",
            second.message
        );
        assert_eq!(
            f.server.requests().len(),
            1,
            "直连只该被第一轮的降级调用一次"
        );
        assert_eq!(messages(&f.db).len(), 2);
        // 轮次结束后没有可取消的东西了。
        assert!(!f.agent.cancel_current());
        f.supervisor.shutdown().await;
    }

    /// 用户停止：`cancel_current` 让进行中的一轮以「已停止」收口，已输出文本保留，不入库。
    #[tokio::test]
    async fn cancel_current_stops_the_running_turn_and_keeps_partial_text() {
        let f = fixture(Some(Stub::Cancellable), Watchdog::fast()).await;
        let (log, forward) = sink();
        let watcher = Arc::clone(&log);
        let agent = Arc::clone(&f.agent);
        let question = input("问");
        let (outcome, ()) = tokio::join!(
            f.agent
                .run_turn(&f.db, &question, BackendChoice::Auto, &forward),
            async {
                wait_for("半句正文", || {
                    watcher
                        .lock()
                        .expect("events lock")
                        .iter()
                        .any(|event| matches!(event, AgentEvent::TextDelta { .. }))
                })
                .await;
                assert!(agent.cancel_current(), "有轮在跑应返回 true");
            }
        );
        let outcome = outcome.expect("停止不算失败");
        assert_eq!(outcome.stop, StopKind::Aborted);
        assert_eq!(outcome.content, "半句");
        assert!(!outcome.degraded);
        let events = log.lock().expect("events lock").clone();
        assert!(statuses(&events).contains(&"stopping".to_string()));
        assert_eq!(terminal(&events), ["done:Aborted"]);
        assert!(messages(&f.db).is_empty(), "停止的轮次不入库");
        f.supervisor.shutdown().await;
    }

    /// 压缩一发生就落库（B4 约束 2）；这个事件不往前端发，前端看到的是「压缩中」状态。
    #[tokio::test]
    async fn compaction_is_persisted_as_soon_as_it_happens() {
        let f = fixture(Some(Stub::Compacting), Watchdog::fast()).await;
        let (log, forward) = sink();
        let outcome = f
            .agent
            .run_turn(&f.db, &input("问"), BackendChoice::Auto, &forward)
            .await
            .expect("应成功");
        assert_eq!(outcome.stop, StopKind::Stop);
        let saved = state(&f.db);
        assert_eq!(saved.summary.as_deref(), Some("机器摘要"));
        assert_eq!(saved.covered_count, 2);
        // 摘要落库不影响 baseline：这一轮结束时 baseline 照常写入。
        assert_eq!(saved.baseline_tokens, 12);
        assert_eq!(saved.baseline_message_count, 2);
        let events = log.lock().expect("events lock").clone();
        assert!(statuses(&events).contains(&"compacting".to_string()));
        assert!(
            !events
                .iter()
                .any(|event| matches!(event, AgentEvent::Compaction { .. })),
            "落库事件不往前端发"
        );
        f.supervisor.shutdown().await;
    }

    /// pi 的报错文案里万一回显了 Key：给界面的原因打码（与一期 LlmError 同样的处理）。
    #[tokio::test]
    async fn the_api_key_is_masked_in_degrade_notices() {
        let f = fixture(None, Watchdog::fast()).await;
        // 换成一个会把 Key 回显在报错里的桩。
        let leaky = crate::sidecar::test_support::failing_with(
            f.dir.path(),
            "Incorrect API key provided: sk-secret-1234567890",
        );
        let supervisor2 = supervisor(leaky, f.dir.path());
        let agent = AgentService::with_watchdog(Arc::clone(&supervisor2), Watchdog::fast());
        let (log, forward) = sink();
        agent
            .run_turn(&f.db, &input("问"), BackendChoice::Auto, &forward)
            .await
            .expect("降级轮应成功");
        let events = log.lock().expect("events lock").clone();
        let text = format!("{events:?}");
        assert!(!text.contains("sk-secret-1234567890"), "降级提示泄露了 Key");
        assert!(text.contains("sk-s****7890"), "应为打码形态：{text}");
        supervisor2.shutdown().await;
        f.supervisor.shutdown().await;
    }

    #[test]
    fn backend_choice_and_session_ref() {
        assert_eq!(BackendChoice::parse(None), BackendChoice::Auto);
        assert_eq!(BackendChoice::parse(Some("pi")), BackendChoice::Pi);
        assert_eq!(BackendChoice::parse(Some("claude")), BackendChoice::Claude);
        assert_eq!(BackendChoice::parse(Some("direct")), BackendChoice::Direct);
        assert_eq!(BackendChoice::parse(Some("别的")), BackendChoice::Auto);
        // 压缩状态的键是会话 id 的十进制文本（与 0008 的回填一致）。
        assert_eq!(session_ref(12), "12");
        assert_eq!(session_ref(0), "0");
    }

    // ---------- 可选外接的 Claude CLI（二期 C5） ----------

    /// 把假的 claude CLI 写进 fixture 的目录，并在设置里「手填」它的路径。
    fn arm_claude_stub(f: &Fixture) -> std::path::PathBuf {
        let stub = claude::test_support::stub_in(f.dir.path());
        set_claude_path(f, stub.to_str().expect("utf-8 path"));
        stub
    }

    fn set_claude_path(f: &Fixture, path: &str) {
        let conn = f.db.lock().expect("db");
        crate::settings::set_setting(&conn, SETTING_CLI_PATH, path).expect("setting");
    }

    fn degraded_reason(events: &[AgentEvent]) -> Option<String> {
        events.iter().find_map(|event| match event {
            AgentEvent::Status { status, reason } if status == "degraded" => reason.clone(),
            _ => None,
        })
    }

    /// 会话里先由别的后端答过，再切到 claude：claude 新起会话的这一轮把此前的对话带过去
    /// （claude 的会话记忆从这一轮才开始）；应用这边存的仍是用户原话。
    #[tokio::test]
    async fn a_claude_turn_hands_over_what_was_said_before() {
        let f = fixture(None, claude_watchdog()).await;
        let stub = arm_claude_stub(&f);
        {
            let conn = f.db.lock().expect("db");
            crate::chat::append_message(&conn, 1, "user", "核心贡献是什么？", "").expect("seed");
            crate::chat::append_message(&conn, 1, "assistant", "一个新的检索框架。", "")
                .expect("seed");
        }
        let (_log, forward) = sink();
        f.agent
            .run_turn(
                &f.db,
                &input("那它的局限呢？"),
                BackendChoice::Claude,
                &forward,
            )
            .await
            .expect("claude 轮应成功");

        let sent = claude::test_support::user_texts(&stub);
        assert_eq!(sent.len(), 1);
        assert!(sent[0].contains("用户：核心贡献是什么？"), "{sent:?}");
        assert!(sent[0].contains("助手：一个新的检索框架。"), "{sent:?}");
        assert!(
            sent[0].ends_with("</prior_conversation>\n\n那它的局限呢？"),
            "{sent:?}"
        );
        let stored: Vec<String> = messages(&f.db)
            .into_iter()
            .map(|message| message.content)
            .collect();
        assert_eq!(
            stored,
            [
                "核心贡献是什么？",
                "一个新的检索框架。",
                "那它的局限呢？",
                "claude 的回答",
            ]
        );
    }

    /// 选了 Claude：走外接的 Claude CLI，pi 的 sidecar 根本不用起；消息入库，claude 那边的
    /// 会话号记到会话上（下一轮 `--resume`）。
    #[tokio::test]
    async fn claude_turn_runs_on_the_cli_and_remembers_its_session() {
        let f = fixture(None, claude_watchdog()).await;
        arm_claude_stub(&f);
        let (log, forward) = sink();
        let outcome = f
            .agent
            .run_turn(&f.db, &input("问"), BackendChoice::Claude, &forward)
            .await
            .expect("claude 轮应成功");

        assert_eq!(outcome.stop, StopKind::Stop);
        assert_eq!(outcome.backend, "claude");
        assert_eq!(outcome.content, "claude 的回答");
        assert_eq!(outcome.model, "stub-claude");
        assert!(!outcome.degraded);
        assert!(
            f.agent.supervisor().pid().is_none(),
            "走 Claude 时不该起 pi 的 sidecar"
        );
        assert!(f.server.requests().is_empty(), "claude 成功时不该碰直连");

        let stored = messages(&f.db);
        assert_eq!(
            stored
                .iter()
                .map(|m| (m.role.as_str(), m.content.as_str()))
                .collect::<Vec<_>>(),
            [("user", "问"), ("assistant", "claude 的回答")]
        );
        {
            let conn = f.db.lock().expect("db");
            let session = crate::chat::get_session(&conn, 1).expect("session");
            assert_eq!(session.agent_session_id, "stub-session-1");
            assert_eq!(session.backend, "auto", "选后端不改会话上保存的回答方式");
        }
        let events = log.lock().expect("events lock").clone();
        assert_eq!(statuses(&events), ["starting", "ready"]);
        assert_eq!(terminal(&events), ["done:Stop"]);
        assert_eq!(f.agent.status().claude.state, "ready");
        f.agent.shutdown().await;
        assert_eq!(f.agent.status().claude.state, "stopped");
    }

    /// 没检测到 Claude CLI：这一轮降级直连；降级提示说「Claude」并带原因。
    #[tokio::test]
    async fn missing_claude_cli_degrades_to_direct_and_says_why() {
        let f = fixture(None, Watchdog::fast()).await;
        set_claude_path(&f, "/nope/claude");
        let (log, forward) = sink();
        let outcome = f
            .agent
            .run_turn(
                &f.db,
                &input("这篇讲了什么"),
                BackendChoice::Claude,
                &forward,
            )
            .await
            .expect("降级轮应成功");

        assert!(outcome.degraded);
        assert_eq!(outcome.backend, "direct");
        assert_eq!(outcome.content, "直连的回答");
        let events = log.lock().expect("events lock").clone();
        let notice = degraded_reason(&events).expect("degraded notice");
        assert!(
            notice.starts_with("Claude 没能回答（未检测到 Claude CLI"),
            "{notice}"
        );
        assert_eq!(f.server.requests().len(), 1);
        // pi 那边也不该被惊动：没检测到 Claude 不阻塞默认路线，但这一轮选的确实不是 pi。
        assert!(f.agent.supervisor().pid().is_none());
        f.agent.shutdown().await;
    }

    /// claude 自己报错、一个字没输出：降级直连，提示里带中文类别和服务商原话。
    #[tokio::test]
    async fn claude_error_without_output_degrades_to_direct() {
        let f = fixture(None, claude_watchdog()).await;
        arm_claude_stub(&f);
        let (log, forward) = sink();
        let outcome = f
            .agent
            .run_turn(&f.db, &input("STUB_ERROR"), BackendChoice::Claude, &forward)
            .await
            .expect("降级轮应成功");

        assert!(outcome.degraded);
        assert_eq!(outcome.backend, "direct");
        let events = log.lock().expect("events lock").clone();
        let notice = degraded_reason(&events).expect("degraded notice");
        assert!(
            notice.contains("鉴权失败：Invalid API key provided"),
            "{notice}"
        );
        assert_eq!(terminal(&events), ["done:Stop"]);
        f.agent.shutdown().await;
    }

    /// claude 输出了一半进程没了：保留已输出内容、标「已中断」，不自动重发（免得重复回答），
    /// 也不入库。
    #[tokio::test]
    async fn claude_death_after_output_is_interrupted_not_degraded() {
        let f = fixture(None, claude_watchdog()).await;
        arm_claude_stub(&f);
        let (log, forward) = sink();
        let outcome = f
            .agent
            .run_turn(&f.db, &input("STUB_DIE"), BackendChoice::Claude, &forward)
            .await
            .expect("中断轮以结果交回，不报错");

        assert_eq!(outcome.stop, StopKind::Interrupted);
        assert_eq!(outcome.backend, "claude");
        assert_eq!(outcome.content, "半句");
        assert_eq!(outcome.model, "stub-claude");
        assert!(!outcome.degraded);
        assert!(outcome.error.as_deref().unwrap().contains("退出"));
        assert!(f.server.requests().is_empty(), "已有输出就不改走直连");
        assert!(messages(&f.db).is_empty(), "中断的轮次不入库");
        let events = log.lock().expect("events lock").clone();
        assert_eq!(terminal(&events), vec!["failed:sidecar"]);
        // 没走完的轮次不记 claude 的会话号：下次从头起，和应用这边没入库保持一致。
        let conn = f.db.lock().expect("db");
        assert_eq!(
            crate::chat::get_session(&conn, 1)
                .expect("session")
                .agent_session_id,
            ""
        );
        drop(conn);
        f.agent.shutdown().await;
    }

    /// 重新探测：固定目录都没有时用登录 shell 探测一次，结果缓存进设置。
    #[tokio::test]
    async fn redetect_caches_the_login_shell_probe() {
        let f = fixture(None, Watchdog::fast()).await;
        let stub = claude::test_support::stub_in(f.dir.path());

        // 假的登录 shell 探测结果：找到了就把路径缓存进设置，之后按设置重探也走这一路。
        let found = stub.clone();
        let status = f
            .agent
            .redetect_claude_with(&f.db, async move { Some(found) })
            .await
            .expect("redetect");
        assert_eq!((status.state, status.source), ("stopped", "shell"));
        assert_eq!(status.path, stub.display().to_string());
        let (path, cache) = claude_settings(&f.db).expect("settings");
        assert_eq!(path, None, "探测不写进「手填路径」");
        assert_eq!(cache.as_deref(), stub.to_str());
        f.agent.sync_claude(&f.db);
        assert_eq!(f.agent.status().claude.source, "shell");

        // 再探一次没探到：缓存清掉，状态回到「未检测到」。
        let status = f
            .agent
            .redetect_claude_with(&f.db, async { None })
            .await
            .expect("redetect");
        assert_eq!(status.state, "missing");
        assert_eq!(claude_settings(&f.db).expect("settings").1, None);
        f.agent.shutdown().await;
    }
}
