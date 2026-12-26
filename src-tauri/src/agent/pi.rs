//! PiBackend（B3）：经 [`crate::sidecar`] 跑一轮 pi 对话。
//!
//! 一轮 = 一条 `turn` 协议消息（配置 + 全量历史 + 压缩状态 + 用户文本），事件流泵成
//! [`AgentEvent`]，`turn_done` 是权威结果。sidecar 无状态：历史与压缩状态每轮由应用发过来，
//! 压缩一发生经 `Compaction` 事件交回应用落库（B4 约束 2）。
//!
//! 看门狗（B5）把三种「慢」分开判，都在这里：
//!
//! | 情形 | 判据 | 上限 |
//! | --- | --- | --- |
//! | Splash 冷唤醒、云端排队、长上下文预填 | 进程活着、模型的第一口输出没到 | 60 s |
//! | 生成中途停顿 | 进程活着、已有输出后没有新事件 | 120 s |
//! | 压缩停顿（一次摘要 8–23 s，冷缓存可到 2 分钟） | `compacting on` 期间**停表** | 单独 300 s |
//! | 进程没了 | 监督状态离开就绪 | 立刻收口，不等看门狗 |
//!
//! 「第一口输出」指模型开始出内容（思考流、正文、工具调用）；`agent_start` / `turn_start`
//! 是发请求之前就发的记账事件，不算——否则首包超时永远轮不到。
//!
//! 放弃一轮（看门狗到点、取消后 sidecar 不收口）之后调 [`Supervisor::restart`]：进程里那一轮
//! 已经管不住，杀掉重起，不给下一轮留残余事件。取消：发 `cancel`，只等 5 s 宽限，超时也按
//! 「已停止」收口并保留已输出文本。

use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::sync::broadcast::error::RecvError;
use tokio::time::{Sleep, sleep};
use tokio_util::sync::CancellationToken;

use crate::agent::backend::{
    AgentBackend, AgentError, AgentEvent, AgentKind, BackendTurn, EventSink, FailureKind, StopKind,
    TurnFuture, TurnOutcome, TurnUsage,
};
use crate::agent::normalize::{self, Normalizer};
use crate::sidecar::{
    OutgoingMessage, SidecarEvent, Supervisor, SupervisorState, TurnWire, WireMessage,
};

/// 看门狗的四个时限（默认值来自设计 4.5 与 P2A 的实测；测试注入短值）。
#[derive(Debug, Clone, Copy)]
pub struct Watchdog {
    /// 发出 turn 到模型的第一口输出。
    pub first_event: Duration,
    /// 已有输出之后，相邻事件的最大间隔。
    pub idle: Duration,
    /// 单次压缩停顿的上限（看门狗在压缩期间停表，但停表不能没有尽头）。
    pub compaction: Duration,
    /// 取消之后等 sidecar 收口的宽限。
    pub cancel_grace: Duration,
}

impl Default for Watchdog {
    fn default() -> Self {
        Watchdog {
            // Splash 冷唤醒首字约 3.8 s，余量充足。
            first_event: Duration::from_secs(60),
            idle: Duration::from_secs(120),
            // 压缩 8–23 s，冷缓存可到 2 分钟。
            compaction: Duration::from_secs(300),
            cancel_grace: Duration::from_secs(5),
        }
    }
}

impl Watchdog {
    /// 测试用：几百毫秒级。压缩的上限留得宽（桩的压缩停顿是 0.6 s），
    /// 要测「压缩卡死」的用例自己把它调短。
    pub const fn fast() -> Self {
        Watchdog {
            first_event: Duration::from_millis(400),
            idle: Duration::from_millis(400),
            compaction: Duration::from_secs(3),
            cancel_grace: Duration::from_millis(200),
        }
    }
}

/// pi 后端：一个监督器 + 一套时限。
pub struct PiBackend {
    supervisor: Arc<Supervisor>,
    watchdog: Watchdog,
}

impl PiBackend {
    pub fn new(supervisor: Arc<Supervisor>) -> Self {
        PiBackend {
            supervisor,
            watchdog: Watchdog::default(),
        }
    }

    /// 测试用：注入短时限。
    pub(super) fn with_watchdog(supervisor: Arc<Supervisor>, watchdog: Watchdog) -> Self {
        PiBackend {
            supervisor,
            watchdog,
        }
    }
}

impl AgentBackend for PiBackend {
    fn kind(&self) -> AgentKind {
        AgentKind::Pi
    }

    fn run_turn<'a>(
        &'a self,
        turn: &'a BackendTurn,
        text: &'a str,
        cancel: &'a CancellationToken,
        on_event: &'a EventSink<'a>,
    ) -> TurnFuture<'a> {
        Box::pin(run(
            Arc::clone(&self.supervisor),
            self.watchdog,
            turn,
            text,
            cancel,
            on_event,
        ))
    }
}

/// 这一轮怎么结束的（循环之后的收尾按它分）。
enum Ending {
    /// sidecar 回了 `turn_done`（权威结果，含出错）。
    Reported(TurnOutcome),
    /// sidecar 入口报错。
    Failed(String),
    /// 进程中途没了。
    Gone,
    /// 看门狗到点：进程还在，这一轮却不动了。值 = 中断前是否有过输出。
    Stalled(bool),
    /// 一个工具执行到工具看门狗还没回来（二期 E：等读者确认 / 下载 PDF 的兜底）。
    ToolStalled,
    /// 用户取消了，宽限期内 sidecar 没收口。
    Abandoned,
}

/// 一条协议消息处理完之后循环该怎么办。
// `End` 装着完整的 TurnOutcome（两百来个字节），另两支是空的。一轮里它只在栈上过一遍，
// 为这点差距装箱不值得。
#[allow(clippy::large_enum_variant)]
enum Control {
    Keep,
    /// 压缩结束：看门狗重新起算。
    Resumed,
    End(Ending),
}

/// 这一轮累计的状态。
#[derive(Default)]
struct Progress {
    content: String,
    reasoning: String,
    /// 最近一次读到的模型名（先是配置里的，再由 `message.model` 校正）。
    model: Option<String>,
    usage: Option<TurnUsage>,
    /// 归一化在 `message_end(stopReason=error)` 上给出的报错文案。
    failure: Option<String>,
    /// 收到过模型的第一口输出（首包看门狗据此停表）。
    seen_event: bool,
    /// 正在压缩（看门狗停表）。
    paused: bool,
    /// 有一个工具正在执行（空闲 / 首包看门狗停表，工具看门狗接管；二期 E）。
    in_tool: bool,
    cancelled: bool,
}

static TURN_COUNTER: AtomicU64 = AtomicU64::new(0);

/// 工具看门狗：一个工具从开始执行到回来最多等这么久（二期 E）。桥那一头要读者确认的
/// 工具上限 170 秒，比它短；到点说明真的挂了（通道死锁、下载端不回话之类）。
const TOOL_WATCHDOG: Duration = Duration::from_secs(190);

/// 轮次 id：毫秒时间 + 进程内序号，sidecar 在 `turn_done` 里原样回带。
fn new_turn_id() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let count = TURN_COUNTER.fetch_add(1, Ordering::Relaxed) + 1;
    format!("t{millis}-{count}")
}

fn rearm(timer: &mut Pin<Box<Sleep>>, after: Duration) {
    timer.as_mut().reset(tokio::time::Instant::now() + after);
}

/// 我们说话的那一代进程还在不在：状态是就绪 / 启动中，且代号没换。
fn process_alive(
    supervisor: &Supervisor,
    state: &mut tokio::sync::watch::Receiver<SupervisorState>,
    generation: u64,
) -> bool {
    let current = *state.borrow_and_update();
    matches!(current, SupervisorState::Ready | SupervisorState::Starting)
        && supervisor.generation() == Some(generation)
}

async fn run(
    supervisor: Arc<Supervisor>,
    watchdog: Watchdog,
    turn: &BackendTurn,
    text: &str,
    cancel: &CancellationToken,
    on_event: &EventSink<'_>,
) -> Result<TurnOutcome, AgentError> {
    on_event(AgentEvent::status("starting", None));
    supervisor.ensure_started().await?;
    on_event(AgentEvent::status("ready", None));

    // 先订阅再发 turn：这一轮的事件一条都不会漏。
    let mut events = supervisor.subscribe();
    let mut state = supervisor.watch_state();
    let turn_id = new_turn_id();
    on_event(AgentEvent::Started {
        backend: AgentKind::Pi.label().into(),
        session_ref: turn.session_ref.clone(),
        model: turn.provider.model.clone(),
    });
    let generation = supervisor
        .send(&OutgoingMessage::Turn(Box::new(TurnWire {
            id: turn_id.clone(),
            provider: turn.provider.clone(),
            system_prompt: turn.agent_system_prompt.clone(),
            messages: turn.history.clone(),
            compaction: turn.compaction.clone(),
            text: text.to_string(),
            session_ref: turn.session_ref.clone(),
            bridge_runtime: turn.bridge_runtime.clone(),
        })))
        .await?;

    let mut normalizer = Normalizer::new();
    let mut progress = Progress {
        model: Some(turn.provider.model.clone()),
        ..Progress::default()
    };
    let mut first_event = Box::pin(sleep(watchdog.first_event));
    let mut idle = Box::pin(sleep(watchdog.idle));
    let mut compaction = Box::pin(sleep(watchdog.compaction));
    // 工具看门狗（二期 E）：ask_user 等读者点头、import_papers 下载 PDF 期间，空闲看门狗
    // 停表，由它兜底——比空闲看门狗长，够桥那一头的上限（170 秒）先收口。
    let mut tool_watchdog = Box::pin(sleep(TOOL_WATCHDOG));

    let mut ending = Ending::Gone;
    'turn: loop {
        tokio::select! {
            event = events.recv() => match event {
                Ok(SidecarEvent { generation: from, message }) if from == generation => {
                    match on_message(message, &turn_id, &mut progress, &mut normalizer, on_event) {
                        Control::Keep => {
                            // 有输出之后，空闲看门狗从最后一个事件重新起算。
                            if progress.seen_event && !progress.paused {
                                rearm(&mut idle, watchdog.idle);
                            }
                            if progress.in_tool {
                                rearm(&mut tool_watchdog, TOOL_WATCHDOG);
                            }
                        }
                        Control::Resumed => {
                            if progress.seen_event {
                                rearm(&mut idle, watchdog.idle);
                            } else {
                                rearm(&mut first_event, watchdog.first_event);
                            }
                        }
                        Control::End(found) => {
                            ending = found;
                            break 'turn;
                        }
                    }
                }
                // 别的代号：被放弃的那一轮留下的残余，不是这一轮的。
                Ok(_) => {}
                // 跟不上只可能丢中间的增量；turn_done 排在最后，丢不了。
                Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => break 'turn,
            },
            _ = state.changed() => {
                if !process_alive(&supervisor, &mut state, generation) {
                    // 进程没了。先把已经读到的事件排空——turn_done 可能刚好先到。
                    ending = drain(&mut events, generation, &turn_id, &mut progress, &mut normalizer, on_event)
                        .unwrap_or(Ending::Gone);
                    break 'turn;
                }
            }
            _ = &mut first_event, if !progress.seen_event && !progress.paused && !progress.in_tool => {
                ending = if progress.cancelled { Ending::Abandoned } else { Ending::Stalled(false) };
                break 'turn;
            }
            _ = &mut idle, if progress.seen_event && !progress.paused && !progress.in_tool => {
                ending = if progress.cancelled { Ending::Abandoned } else { Ending::Stalled(true) };
                break 'turn;
            }
            _ = &mut compaction, if progress.paused => {
                ending = if progress.cancelled { Ending::Abandoned } else { Ending::Stalled(progress.seen_event) };
                break 'turn;
            }
            _ = &mut tool_watchdog, if progress.in_tool => {
                ending = Ending::ToolStalled;
                break 'turn;
            }
            _ = cancel.cancelled(), if !progress.cancelled => {
                progress.cancelled = true;
                let _ = supervisor
                    .send(&OutgoingMessage::Cancel { id: turn_id.clone() })
                    .await;
                on_event(AgentEvent::status("stopping", None));
                rearm(&mut first_event, watchdog.cancel_grace);
                rearm(&mut idle, watchdog.cancel_grace);
                rearm(&mut compaction, watchdog.cancel_grace);
                rearm(&mut tool_watchdog, watchdog.cancel_grace);
            }
        }
    }

    match ending {
        Ending::Reported(outcome) => Ok(outcome),
        Ending::Failed(message) => Err(AgentError::new(
            FailureKind::from_message(&message),
            message,
        )),
        // 进程已经没了：退避与重起由监督器负责，这里只收口。
        Ending::Gone => Err(AgentError::sidecar("pi sidecar 进程已退出")),
        Ending::Stalled(after_output) => {
            let what = if after_output {
                "这一轮 120 秒没有新事件"
            } else {
                "60 秒内模型没有返回任何内容"
            };
            supervisor.restart().await;
            Err(AgentError::new(
                FailureKind::Timeout,
                format!("pi {what}（进程还在，可能卡住了）"),
            ))
        }
        Ending::ToolStalled => {
            supervisor.restart().await;
            Err(AgentError::new(
                FailureKind::Timeout,
                format!(
                    "pi 一次工具调用 {} 秒没有回来（进程还在，可能卡住了）",
                    TOOL_WATCHDOG.as_secs()
                ),
            ))
        }
        Ending::Abandoned => {
            supervisor.restart().await;
            on_event(AgentEvent::Done {
                stop: StopKind::Aborted,
            });
            Ok(outcome_of(&progress, StopKind::Aborted, None))
        }
    }
}

fn outcome_of(progress: &Progress, stop: StopKind, error: Option<String>) -> TurnOutcome {
    TurnOutcome {
        stop,
        content: progress.content.clone(),
        reasoning: progress.reasoning.clone(),
        model: progress.model.clone().unwrap_or_default(),
        backend: AgentKind::Pi.label().into(),
        degraded: false,
        usage: progress.usage.clone(),
        error,
        baseline_tokens: None,
        baseline_message_count: None,
        agent_session_id: None,
    }
}

/// 进程没了之后把队列里的事件排空，找这一轮的 `turn_done`。
fn drain(
    events: &mut tokio::sync::broadcast::Receiver<SidecarEvent>,
    generation: u64,
    turn_id: &str,
    progress: &mut Progress,
    normalizer: &mut Normalizer,
    on_event: &EventSink<'_>,
) -> Option<Ending> {
    while let Ok(SidecarEvent {
        generation: from,
        message,
    }) = events.try_recv()
    {
        if from != generation {
            continue;
        }
        if let Control::End(ending) = on_message(message, turn_id, progress, normalizer, on_event) {
            return Some(ending);
        }
    }
    None
}

/// 一条（本代进程的）协议消息。
fn on_message(
    message: WireMessage,
    turn_id: &str,
    progress: &mut Progress,
    normalizer: &mut Normalizer,
    on_event: &EventSink<'_>,
) -> Control {
    match message {
        WireMessage::Pi { event } => {
            // 首包看门狗看的是模型的第一口输出。agent_start / turn_start 是发请求之前就发的
            // 记账事件，不算（B8 黑洞实测：算进去的话首包超时永远轮不到，卡死的连接要等满
            // 120 s 的空闲超时）。
            if normalize::is_model_output(&event) {
                progress.seen_event = true;
            }
            let mut mapped = Vec::new();
            normalizer.push(&event, &mut mapped);
            for item in mapped {
                match item {
                    AgentEvent::TextDelta { content } => {
                        progress.content.push_str(&content);
                        on_event(AgentEvent::TextDelta { content });
                    }
                    AgentEvent::ReasoningDelta { content } => {
                        progress.reasoning.push_str(&content);
                        on_event(AgentEvent::ReasoningDelta { content });
                    }
                    AgentEvent::Usage { input, output } => {
                        progress.usage = Some(TurnUsage { input, output });
                        on_event(AgentEvent::Usage { input, output });
                    }
                    AgentEvent::Model { name } => {
                        progress.model = Some(name.clone());
                        on_event(AgentEvent::Model { name });
                    }
                    // 终止类事件不在这里发：一轮恰好一条，以 turn_done 为准（见模块说明）。
                    // 归一化给的报错文案先记下，turn_done 没带 error 时用它。
                    AgentEvent::Done { .. } => {}
                    AgentEvent::Failed { message, .. } => progress.failure = Some(message),
                    // 工具执行期间空闲看门狗停表（二期 E）：ask_user 要等读者点头、
                    // import_papers 要下载 PDF，都可能超过 120 秒，不是卡死。另有专门的
                    // 工具看门狗兜底（TOOL_WATCHDOG），真挂了也能收口。
                    AgentEvent::ToolCall { .. } => {
                        progress.in_tool = true;
                        on_event(item);
                    }
                    AgentEvent::ToolResult { .. } => {
                        progress.in_tool = false;
                        on_event(item);
                    }
                    other => on_event(other),
                }
            }
            Control::Keep
        }
        WireMessage::Compacting { on } => {
            progress.paused = on;
            on_event(AgentEvent::status(
                if on { "compacting" } else { "ready" },
                None,
            ));
            if on { Control::Keep } else { Control::Resumed }
        }
        WireMessage::Compaction {
            summary,
            covered_count,
        } => {
            on_event(AgentEvent::Compaction {
                summary,
                covered_count,
            });
            Control::Keep
        }
        WireMessage::TurnDone {
            id,
            stop,
            content,
            reasoning,
            model,
            context_tokens,
            baseline_message_count,
            error,
        } if id == turn_id => {
            let stop = StopKind::parse(&stop);
            let error = error.or(progress.failure.take());
            let mut outcome = TurnOutcome {
                stop,
                content,
                reasoning,
                model: model
                    .filter(|name| !name.is_empty())
                    .or(progress.model.clone())
                    .unwrap_or_default(),
                backend: AgentKind::Pi.label().into(),
                degraded: false,
                usage: progress.usage.clone(),
                error: if stop == StopKind::Error { error } else { None },
                baseline_tokens: context_tokens,
                baseline_message_count,
                agent_session_id: None,
            };
            // 流中途断掉时 turn_done 的正文可能是空的：用累计的补上。
            if outcome.content.is_empty() {
                outcome.content = std::mem::take(&mut progress.content);
            }
            if outcome.reasoning.is_empty() {
                outcome.reasoning = std::mem::take(&mut progress.reasoning);
            }
            if matches!(stop, StopKind::Stop | StopKind::Aborted) {
                on_event(AgentEvent::Done { stop });
            }
            Control::End(Ending::Reported(outcome))
        }
        // 不是这一轮的收尾（被放弃的那一轮留下的），忽略。
        WireMessage::TurnDone { .. } => Control::Keep,
        WireMessage::Ready { .. } | WireMessage::SelftestOk { .. } => Control::Keep,
        WireMessage::Fatal { message } => Control::End(Ending::Failed(message)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::Endpoint;
    use crate::sidecar::test_support::{Stub, stub, supervisor, wait_for};
    use crate::sidecar::{CompactionWire, HistoryWire, ProviderWire};
    use std::sync::Mutex;

    fn turn() -> BackendTurn {
        BackendTurn {
            session_id: 1,
            session_ref: "paper-1".into(),
            agent_session_id: None,
            agent_system_prompt: "sys".into(),
            direct_system_prompt: "sys".into(),
            history: vec![HistoryWire {
                role: "user".into(),
                content: "旧问题".into(),
            }],
            compaction: CompactionWire::default(),
            provider: ProviderWire {
                base_url: "http://127.0.0.1:9/v1".into(),
                api_key: None,
                model: "configured-model".into(),
                ..ProviderWire::default()
            },
            endpoint: Endpoint::new("http://127.0.0.1:9/v1", "", "m"),
            quick_answer: false,
            claude_cli_path: None,
            claude_shell_cache: None,
            max_output_tokens: None,
            bridge_runtime: None,
            direct_read_timeout: None,
        }
    }

    /// 记录事件的回调。
    fn sink() -> (
        Arc<Mutex<Vec<AgentEvent>>>,
        impl Fn(AgentEvent) + Send + Sync,
    ) {
        let log = Arc::new(Mutex::new(Vec::new()));
        let copy = Arc::clone(&log);
        let forward = move |event: AgentEvent| copy.lock().expect("events lock").push(event);
        (log, forward)
    }

    fn take(log: &Arc<Mutex<Vec<AgentEvent>>>) -> Vec<AgentEvent> {
        log.lock().expect("events lock").clone()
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

    fn setup(kind: Stub, watchdog: Watchdog) -> (tempfile::TempDir, Arc<Supervisor>, PiBackend) {
        let dir = tempfile::tempdir().expect("tempdir");
        let supervisor = supervisor(stub(dir.path(), kind), dir.path());
        let backend = PiBackend::with_watchdog(Arc::clone(&supervisor), watchdog);
        (dir, supervisor, backend)
    }

    /// 正常一轮：事件按顺序转发，模型名从事件读，turn_done 是权威结果，终止事件只有一条。
    #[tokio::test]
    async fn happy_path_forwards_events_and_reports_turn_done() {
        let (_dir, supervisor, backend) = setup(Stub::Answer, Watchdog::fast());
        let (log, forward) = sink();
        let outcome = backend
            .run_turn(&turn(), "问", &CancellationToken::new(), &forward)
            .await
            .expect("一轮应成功");

        assert_eq!(outcome.stop, StopKind::Stop);
        assert_eq!(outcome.content, "半句");
        assert_eq!(outcome.reasoning, "想一想");
        assert_eq!(
            outcome.model, "stub-model",
            "模型名从 message.model 读，不是配置里的"
        );
        assert_eq!(outcome.backend, "pi");
        assert_eq!(
            outcome.usage,
            Some(TurnUsage {
                input: 10,
                output: 2
            })
        );
        assert_eq!(outcome.baseline_tokens, Some(12));
        assert_eq!(outcome.baseline_message_count, Some(2));
        assert_eq!(outcome.error, None);

        let events = take(&log);
        let statuses: Vec<&str> = events
            .iter()
            .filter_map(|event| match event {
                AgentEvent::Status { status, .. } => Some(status.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(statuses, ["starting", "ready", "answering"]);
        assert!(matches!(
            &events[2],
            AgentEvent::Started { backend, model, .. } if backend == "pi" && model == "configured-model"
        ));
        assert!(matches!(
            &events[3],
            AgentEvent::ReasoningDelta { content } if content == "想一想"
        ));
        assert!(matches!(
            &events[5],
            AgentEvent::TextDelta { content } if content == "半句"
        ));
        assert!(events.contains(&AgentEvent::Model {
            name: "stub-model".into()
        }));
        // 归一化在 turn_end 上照映射表也发一条 Done；应用里只留 turn_done 收口的那条。
        assert_eq!(terminal(&events), ["done:Stop"]);
        assert_eq!(supervisor.state(), SupervisorState::Ready, "正常轮不动进程");
    }

    /// 首事件看门狗：进程在、一个事件都不发 → 超时，进程重起（不计失败）。
    #[tokio::test]
    async fn first_event_watchdog_times_out_and_restarts() {
        let (_dir, supervisor, backend) = setup(
            Stub::Silent,
            Watchdog {
                first_event: Duration::from_millis(200),
                ..Watchdog::fast()
            },
        );
        let (log, forward) = sink();
        let error = backend
            .run_turn(&turn(), "问", &CancellationToken::new(), &forward)
            .await
            .expect_err("卡死应超时");
        assert_eq!(error.kind, FailureKind::Timeout);
        assert!(error.message.contains("60 秒"), "{}", error.message);
        // 没有终止事件：降级还是报错由 AgentService 定。
        assert!(terminal(&take(&log)).is_empty());
        assert_eq!(
            supervisor.state(),
            SupervisorState::Stopped,
            "卡住的进程已被杀掉"
        );
        assert_eq!(supervisor.failure_count(), 0, "看门狗不算启动失败");
        // 下一轮照常拉起新的一代。
        supervisor.ensure_started().await.expect("重起");
        assert_eq!(supervisor.generation(), Some(2));
        supervisor.shutdown().await;
    }

    /// 已有输出之后停住：空闲看门狗到点，同样超时 + 重起；已输出的增量已经转发。
    #[tokio::test]
    async fn idle_watchdog_after_output() {
        let (_dir, supervisor, backend) = setup(
            Stub::Stubborn,
            Watchdog {
                idle: Duration::from_millis(200),
                ..Watchdog::fast()
            },
        );
        let (log, forward) = sink();
        let error = backend
            .run_turn(&turn(), "问", &CancellationToken::new(), &forward)
            .await
            .expect_err("停住应超时");
        assert_eq!(error.kind, FailureKind::Timeout);
        assert!(error.message.contains("120 秒"), "{}", error.message);
        let events = take(&log);
        assert!(events.contains(&AgentEvent::TextDelta {
            content: "半句".into()
        }));
        assert!(terminal(&events).is_empty());
        assert_eq!(supervisor.state(), SupervisorState::Stopped);
        supervisor.shutdown().await;
    }

    /// 取消：sidecar 收口 → 以 turn_done(aborted) 为准，已输出文本保留，进程不动。
    #[tokio::test]
    async fn cancel_keeps_partial_text_and_leaves_the_process_running() {
        let (_dir, supervisor, backend) = setup(Stub::Cancellable, Watchdog::fast());
        let (log, forward) = sink();
        let cancel = CancellationToken::new();
        let trigger = cancel.clone();
        let watcher = Arc::clone(&log);
        let turn = turn();
        let (outcome, ()) = tokio::join!(
            backend.run_turn(&turn, "问", &cancel, &forward),
            async move {
                wait_for("半句正文", || {
                    watcher
                        .lock()
                        .expect("events lock")
                        .iter()
                        .any(|event| matches!(event, AgentEvent::TextDelta { .. }))
                })
                .await;
                trigger.cancel();
            }
        );
        let outcome = outcome.expect("取消不算失败");
        assert_eq!(outcome.stop, StopKind::Aborted);
        assert_eq!(outcome.content, "半句");
        let events = take(&log);
        assert!(events.contains(&AgentEvent::status("stopping", None)));
        assert_eq!(terminal(&events), ["done:Aborted"]);
        assert_eq!(
            supervisor.state(),
            SupervisorState::Ready,
            "正常收口的取消不重起进程"
        );
        assert_eq!(supervisor.generation(), Some(1));
        supervisor.shutdown().await;
    }

    /// 取消后 sidecar 不收口：宽限期到也按「已停止」收口、保留文本，并把进程重起。
    #[tokio::test]
    async fn cancel_grace_expiry_still_stops_and_restarts() {
        let (_dir, supervisor, backend) = setup(
            Stub::Stubborn,
            Watchdog {
                cancel_grace: Duration::from_millis(150),
                ..Watchdog::fast()
            },
        );
        let (log, forward) = sink();
        let cancel = CancellationToken::new();
        let trigger = cancel.clone();
        let watcher = Arc::clone(&log);
        let started = std::time::Instant::now();
        let turn = turn();
        let (outcome, ()) = tokio::join!(
            backend.run_turn(&turn, "问", &cancel, &forward),
            async move {
                wait_for("半句正文", || {
                    watcher
                        .lock()
                        .expect("events lock")
                        .iter()
                        .any(|event| matches!(event, AgentEvent::TextDelta { .. }))
                })
                .await;
                trigger.cancel();
            }
        );
        let outcome = outcome.expect("取消不算失败");
        assert_eq!(outcome.stop, StopKind::Aborted);
        assert_eq!(outcome.content, "半句");
        assert_eq!(terminal(&take(&log)), ["done:Aborted"]);
        // 要排除的是「等到正式配置的看门狗时限」；不写死几秒：整套测试并行跑、机器上还有
        // 别的活（阶段 E 验收时开着联调桥和浏览器）时，停掉并重起 node 会被拖过 3 秒。
        assert!(
            started.elapsed() < Watchdog::default().first_event,
            "不该等到看门狗"
        );
        assert_eq!(
            supervisor.state(),
            SupervisorState::Stopped,
            "收不了口的进程被重起"
        );
        assert_eq!(supervisor.failure_count(), 0);
        supervisor.shutdown().await;
    }

    /// 进程中途被杀：立刻以「进程退出」收口（不是看门狗超时），已输出增量保留在事件里。
    #[tokio::test]
    async fn process_death_ends_the_turn_right_away() {
        let (_dir, supervisor, backend) = setup(Stub::Dying, Watchdog::default());
        let (log, forward) = sink();
        let started = std::time::Instant::now();
        let error = backend
            .run_turn(&turn(), "问", &CancellationToken::new(), &forward)
            .await
            .expect_err("进程没了应失败");
        assert_eq!(error.kind, FailureKind::Sidecar);
        // 看门狗超时归 Timeout 类；这里既要是 Sidecar 类，也要确实早于看门狗时限收口。
        // 时限拿看门狗自己的首事件时限比，不写死几秒：整套测试并行跑时起 node 会被拖慢。
        assert!(
            started.elapsed() < Watchdog::default().first_event,
            "不该等看门狗超时"
        );
        let events = take(&log);
        assert!(events.contains(&AgentEvent::TextDelta {
            content: "半句".into()
        }));
        assert!(terminal(&events).is_empty());
        supervisor.shutdown().await;
    }

    /// 工具执行期间空闲看门狗停表（二期 E）：工具停 0.9 秒（比这里的空闲看门狗长），
    /// 轮次要照常完成——ask_user 等读者点头、import 下载 PDF 都比 120 秒的空闲线慢。
    #[tokio::test]
    async fn a_slow_tool_does_not_trip_the_idle_watchdog() {
        let (_dir, supervisor, backend) = setup(
            Stub::SlowTool,
            Watchdog {
                first_event: Duration::from_millis(200),
                idle: Duration::from_millis(200),
                ..Watchdog::fast()
            },
        );
        let (log, forward) = sink();
        let outcome = backend
            .run_turn(&turn(), "问", &CancellationToken::new(), &forward)
            .await
            .expect("工具慢不是卡死");
        assert_eq!(outcome.stop, StopKind::Stop);
        let events = take(&log);
        assert!(events.contains(&AgentEvent::ToolCall {
            id: "tc_slow".into(),
            name: "ask_user".into(),
            summary: "question=检索方向用哪个？".into(),
            args: serde_json::json!({ "question": "检索方向用哪个？" }),
        }));
        assert_eq!(terminal(&events), ["done:Stop"]);
        supervisor.shutdown().await;
    }

    /// 压缩停顿不算卡死：停顿比首事件时限长得多也照常完成；「压缩中」状态与落库事件都发了。
    #[tokio::test]
    async fn compaction_pauses_the_watchdog() {
        let (_dir, supervisor, backend) = setup(
            Stub::Compacting,
            Watchdog {
                first_event: Duration::from_millis(200),
                idle: Duration::from_millis(200),
                ..Watchdog::fast()
            },
        );
        let (log, forward) = sink();
        let outcome = backend
            .run_turn(&turn(), "问", &CancellationToken::new(), &forward)
            .await
            .expect("压缩不是卡死");
        assert_eq!(outcome.stop, StopKind::Stop);
        let events = take(&log);
        let statuses: Vec<&str> = events
            .iter()
            .filter_map(|event| match event {
                AgentEvent::Status { status, .. } => Some(status.as_str()),
                _ => None,
            })
            .collect();
        // 这个桩压缩后直接出正文（没有 text_start），所以没有 answering。
        assert_eq!(statuses, ["starting", "ready", "compacting", "ready"]);
        assert!(events.contains(&AgentEvent::Compaction {
            summary: "机器摘要".into(),
            covered_count: 2
        }));
        assert_eq!(terminal(&events), ["done:Stop"]);
        supervisor.shutdown().await;
    }

    /// 停表有尽头：压缩停顿超过自己的上限也判卡死。
    #[tokio::test]
    async fn compaction_has_its_own_bound() {
        let (_dir, supervisor, backend) = setup(
            Stub::Compacting,
            Watchdog {
                compaction: Duration::from_millis(200),
                ..Watchdog::fast()
            },
        );
        let (_log, forward) = sink();
        let error = backend
            .run_turn(&turn(), "问", &CancellationToken::new(), &forward)
            .await
            .expect_err("压缩卡住应超时");
        assert_eq!(error.kind, FailureKind::Timeout);
        assert_eq!(supervisor.state(), SupervisorState::Stopped);
        supervisor.shutdown().await;
    }

    /// pi 报错（模型层）：结果带 stop=error 与原因，后端自己不发终止事件。
    #[tokio::test]
    async fn model_error_is_reported_without_a_terminal_event() {
        let (_dir, supervisor, backend) = setup(Stub::Failing, Watchdog::fast());
        let (log, forward) = sink();
        let outcome = backend
            .run_turn(&turn(), "问", &CancellationToken::new(), &forward)
            .await
            .expect("模型层的失败不是后端错误");
        assert_eq!(outcome.stop, StopKind::Error);
        assert_eq!(outcome.error.as_deref(), Some("401 Unauthorized"));
        assert!(terminal(&take(&log)).is_empty());
        supervisor.shutdown().await;
    }

    #[test]
    fn turn_ids_are_unique() {
        assert_ne!(new_turn_id(), new_turn_id());
    }
}
