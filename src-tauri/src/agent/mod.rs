//! Agent 后端（设计 4）：统一事件流、pi 默认后端、直连兜底与降级。
//!
//! - [`backend`]：`AgentEvent` 与后端契约（[`backend::AgentBackend`]）。
//! - [`normalize`]：B2 的事件归一化（契约测试用 P2A 的实测时间线）。
//! - [`pi`]：B3，经 [`crate::sidecar`] 跑 pi（B5 的看门狗也在那）。
//! - [`direct`]：B6，包装现有 `llm` 模块（一期注入）。
//! - [`store`]：B4，压缩状态随会话持久化。
//! - [`prompts`]：Agent 轮的最小上下文注入。
//!
//! 降级规则（设计 4.6 + B6）：pi 一轮在**没有输出任何正文 / 思考前**失败（sidecar
//! 起不来、进程被杀、看门狗超时、模型报错）→ 该轮降级直连，直连轮恢复一期注入；已经输出了
//! 部分文本才失败 → 保留已输出内容并标记「已中断」，不自动重发（避免重复回答）。
//! 降级只发生在轮次级，不改会话默认后端；连续 3 次降级提示检查设置。
//!
//! 两种单条消息固定走直连，因为只有直连做得到：「快速回答」（pi-ai 的 openai-completions
//! 关不掉默认就思考的模型）和「补充全文」（Agent 模式停用整篇注入，决策 4）。

pub mod backend;
pub mod direct;
pub mod normalize;
pub mod pi;
pub mod prompts;
pub mod store;

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tokio_util::sync::CancellationToken;

use crate::agent::backend::{
    AgentBackend, AgentError, AgentEvent, AgentKind, BackendTurn, EventSink, FailureKind, StopKind,
    TurnInput, TurnOutcome,
};
use crate::agent::direct::DirectBackend;
use crate::agent::pi::{PiBackend, Watchdog};
use crate::chat::ChatMessageRecord;
use crate::db::Db;
use crate::llm::Endpoint;
use crate::llm::context::{PaperContext, build_system_prompt, build_workspace_system_prompt};
use crate::sidecar::{HistoryWire, ProviderWire, Supervisor};

// 会话由 chat_sessions 表驱动（二期 C1，迁移 0008 把一期「一篇文献一个会话」的 default
// 历史回填成「历史会话」）；一轮发到哪个会话由 TurnInput::session_id 指定。

/// 连续降级到这个次数，提示里加一句「请检查模型服务设置」。
const DEGRADED_STREAK_HINT: u32 = 3;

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
    /// 用户明确选了直连（一期行为 + 一期注入）。
    Direct,
}

impl BackendChoice {
    pub fn parse(value: Option<&str>) -> Self {
        match value {
            Some("pi") => BackendChoice::Pi,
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
}

/// Agent 服务：监督器 + 两个后端 + 当前轮的取消令牌 + 轮次编排。
pub struct AgentService {
    supervisor: Arc<Supervisor>,
    primary: Box<dyn AgentBackend>,
    fallback: Box<dyn AgentBackend>,
    current: Mutex<Option<CancellationToken>>,
    /// 同一时刻只跑一轮（sidecar 也是一次只跑一轮）。
    turn_gate: tokio::sync::Mutex<()>,
    /// 连续降级的轮数；pi 成功一轮就清零。
    degraded_streak: AtomicU32,
}

impl AgentService {
    pub fn new(supervisor: Arc<Supervisor>) -> Arc<Self> {
        Self::with_watchdog(supervisor, Watchdog::default())
    }

    /// 无 sidecar 的实例（测试、联调桥默认）：pi 轮永远走降级直连。
    pub fn offline() -> Arc<Self> {
        let log = std::env::temp_dir().join("paper-reader-agent-offline.log");
        Self::new(Supervisor::new(
            std::env::temp_dir().join("paper-reader-pi-agent-missing"),
            log,
        ))
    }

    /// 测试用：给 pi 的看门狗注入短时限。
    pub(super) fn with_watchdog(supervisor: Arc<Supervisor>, watchdog: Watchdog) -> Arc<Self> {
        Arc::new(AgentService {
            supervisor: Arc::clone(&supervisor),
            primary: Box::new(PiBackend::with_watchdog(supervisor, watchdog)),
            fallback: Box::new(DirectBackend),
            current: Mutex::new(None),
            turn_gate: tokio::sync::Mutex::new(()),
            degraded_streak: AtomicU32::new(0),
        })
    }

    pub fn supervisor(&self) -> &Arc<Supervisor> {
        &self.supervisor
    }

    /// 应用启动预热（设计 4.5）：拉起 sidecar；失败不致命（状态显示 + 轮次降级）。
    pub async fn warm_up(&self) {
        let _ = self.supervisor.ensure_started().await;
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

    /// 应用退出：优雅停掉 sidecar。
    pub async fn shutdown(&self) {
        self.supervisor.shutdown().await;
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
        let turn = prepare(db, input)?;
        let forced_direct = input.quick_answer || input.full_text.is_some();
        if choice == BackendChoice::Direct || forced_direct {
            let outcome = self
                .fallback
                .run_turn(&turn, &input.user_content, token, on_event)
                .await?;
            self.persist(db, input, &turn, &outcome);
            return Ok(outcome);
        }

        // pi 轮。跟踪是否已输出过正文 / 思考（降级判据）、累计文本（中断时保留）；
        // 压缩一发生就落库（B4 约束 2），这个事件不往前端发。
        let saw_output = AtomicBool::new(false);
        let partial = Mutex::new((String::new(), String::new()));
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
        let primary = self
            .primary
            .run_turn(&turn, &input.user_content, token, &forward)
            .await;

        match primary {
            // 正常结束或用户停止。
            Ok(outcome) if outcome.stop != StopKind::Error => {
                self.degraded_streak.store(0, Ordering::Relaxed);
                self.persist(db, input, &turn, &outcome);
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
                let reason = reason.unwrap_or_else(|| "pi 轮次失败".to_string());
                // pi 的报错文案来自服务商，万一回显了 Key：打码（与一期 LlmError 同样的处理）。
                let reason = crate::llm::error::redact(&reason, &turn.endpoint.api_key);
                if saw_output.load(Ordering::Relaxed) {
                    // 中途断流：保留已输出内容并标记「已中断」，不自动重发（设计 4.6）。
                    let (content, reasoning) = partial.lock().expect("agent partial lock").clone();
                    on_event(AgentEvent::Failed {
                        kind: kind.label().into(),
                        message: format!("回答中断，已输出的内容已保留（{reason}）。"),
                    });
                    Ok(TurnOutcome {
                        stop: StopKind::Interrupted,
                        content,
                        reasoning,
                        model: turn.provider.model.clone(),
                        backend: AgentKind::Pi.label().into(),
                        degraded: false,
                        usage: None,
                        error: Some(reason),
                        baseline_tokens: None,
                        baseline_message_count: None,
                    })
                } else {
                    let streak = self.degraded_streak.fetch_add(1, Ordering::Relaxed) + 1;
                    let notice = degrade_notice(kind, &reason, streak);
                    self.degrade(db, input, &turn, &notice, token, on_event)
                        .await
                }
            }
        }
    }

    /// 该轮降级直连（B6）：提示原因 + 直连 + 一期注入。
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
        let outcome = self
            .fallback
            .run_turn(turn, &input.user_content, token, on_event)
            .await?;
        let outcome = TurnOutcome {
            degraded: true,
            ..outcome
        };
        self.persist(db, input, turn, &outcome);
        Ok(outcome)
    }

    /// 轮次收尾的持久化：正常结束写两条消息 + pi 的 baseline。停止 / 中断 / 出错的轮次不入库
    /// （一期同样只在回答完成后写库；部分回答没有「是否完整」的标记，入库会被当成完整回答）。
    fn persist(&self, db: &Db, input: &TurnInput, turn: &BackendTurn, outcome: &TurnOutcome) {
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
            let _ = crate::chat::append_message(
                &conn,
                input.session_id,
                "assistant",
                &outcome.content,
                &outcome.reasoning,
            );
            if outcome.backend == "pi" {
                store::save_baseline(
                    &conn,
                    &turn.session_ref,
                    outcome.baseline_tokens,
                    outcome.baseline_message_count,
                );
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
fn degrade_notice(kind: FailureKind, reason: &str, streak: u32) -> String {
    let category = match kind {
        FailureKind::Sidecar => String::new(),
        other => format!("{}：", other.label_cn()),
    };
    let mut notice = format!("科研助手没能回答（{category}{reason}），这一轮改用直连模型。");
    if streak >= DEGRADED_STREAK_HINT {
        notice.push_str(&format!(" 已连续 {streak} 次降级，请检查模型服务设置。"));
    }
    notice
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
fn prepare(db: &Db, input: &TurnInput) -> Result<BackendTurn, AgentError> {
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
    Ok(BackendTurn {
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
        session_ref,
        quick_answer: input.quick_answer,
    })
}

/// 使用中的模型配置（与一期 `send_chat_message` 同源）。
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
        context_window: None,
        max_tokens: None,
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
            .run_turn(&f.db, &workspace_input("帮我规划"), BackendChoice::Auto, &forward)
            .await
            .expect("一轮应成功");
        assert_eq!((outcome.stop, outcome.backend.as_str()), (StopKind::Stop, "pi"));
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
            .run_turn(&f2.db, &workspace_input("再问"), BackendChoice::Auto, &forward2)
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
        assert_eq!(BackendChoice::parse(Some("direct")), BackendChoice::Direct);
        assert_eq!(BackendChoice::parse(Some("别的")), BackendChoice::Auto);
        // 压缩状态的键是会话 id 的十进制文本（与 0008 的回填一致）。
        assert_eq!(session_ref(12), "12");
        assert_eq!(session_ref(0), "0");
    }
}
