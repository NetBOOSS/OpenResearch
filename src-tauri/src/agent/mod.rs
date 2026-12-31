//! Agent 后端（设计 4）：统一事件流、pi 科研助手 + 备用通道。
//!
//! - [`backend`]：`AgentEvent` 与后端契约（[`backend::AgentBackend`]）。
//! - [`normalize`]：B2 的事件归一化（契约测试用 P2A 的实测时间线）。
//! - [`pi`]：B3，经 [`crate::sidecar`] 跑 pi（B5 的看门狗也在那）。
//! - [`direct`]：B6，包装现有 `llm` 模块（一期注入）——三期 R2 起只剩一个用途：
//!   pi 没能回答的那一轮走它兜底（「备用通道」，界面上没有直连这个选项）。
//! - [`store`]：B4，压缩状态随会话持久化。
//! - [`prompts`]：Agent 轮的最小上下文注入。
//!
//! 降级规则（设计 4.6 + B6，三期 R2 起的口径）：pi 在**没有输出任何正文 / 思考前**失败
//! （进程起不来、进程被杀、看门狗超时、模型报错）→ 该轮改走备用通道（供应商 API 直发，
//! 复用直连代码路径），消息上标「备用通道」；已经输出了部分文本才失败 → 保留已输出内容
//! 并标记「已中断」，不自动重发（避免重复回答）。降级只发生在轮次级；连续 3 次降级提示
//! 检查设置。
//!
//! （二期 C5 的可选外接 Claude CLI 在三期 R2/T1 退役；历史 Claude 消息仍按记录显示。）
//!
//! （三期 R0/F3 移除了「快速回答」「补充全文」两个开关：原来只有直连做得到的这两条
//! 单轮直连路径随之删除。整篇注入保持停用（决策 4），上下文是文献元数据 + 当前页，
//! 翻页自动上报（E8）把界面状态同步给工具。）

pub mod backend;
pub mod direct;
pub mod normalize;
pub mod pi;
pub mod prompts;
pub mod store;

use std::collections::HashSet;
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
use crate::agent::direct::DirectBackend;
use crate::agent::pi::{PiBackend, Watchdog};
use crate::chat::{self, ChatMessageRecord};
use crate::db::Db;
use crate::llm::Endpoint;
use crate::llm::context::{PaperContext, build_system_prompt, build_workspace_system_prompt};
use crate::provider::DEFAULT_CONTEXT_WINDOW;
use crate::sidecar::{HistoryWire, ProviderWire, Supervisor};

// 会话由 chat_sessions 表驱动（二期 C1，迁移 0008 把一期「一篇文献一个会话」的 default
// 历史回填成「历史会话」）；一轮发到哪个会话由 TurnInput::session_id 指定。

/// 连续降级到这个次数，提示里加一句「请检查设置里的『模型服务』」。
const DEGRADED_STREAK_HINT: u32 = 3;

/// 降级直连轮的读超时（D 的顺手项）：Agent 那边已经等过一次失败，直连兜底不再等满
/// 默认的 120 秒——黑洞端点的整轮等待从 180 秒收到 90 秒左右。
const DEGRADE_DIRECT_TIMEOUT: Duration = Duration::from_secs(30);

// ---------- 图片（三期 R5-A/A3） ----------

/// 模型拒图片时给界面的提示。后面括号里跟服务商的英文原话。
const IMAGES_UNSUPPORTED: &str = "当前模型不支持图片，已去掉图片、只按文字重新提问。";
/// 使用中的模型已经拒过图片：这次连试都不试，图片直接不发。
const IMAGES_UNSUPPORTED_KNOWN: &str = "当前模型不支持图片，这次没有发送图片，只按文字提问。";
/// 只发了图片、没有写字：给模型的用户文本用这一句（OpenAI 兼容接口的 user 消息要有一段文字才稳）。
const IMAGE_ONLY_PROMPT: &str = "（我只发了图片，没有写文字。请先说说你看到了什么。）";
/// 只发了图片，而图片没能发出去（模型不支持）：照实告诉模型它没收到图。
const IMAGE_ONLY_UNSEEN_PROMPT: &str =
    "（我只发了一张图片，没有写文字；但你没有收到这张图——当前模型不支持图片。）";
/// 历史里图片没带的那些消息，给模型留一句话（不写库，只在 wire 上）。
const IMAGE_NOTE_UNSEEN: &str = "〔这条消息里的图片没有发给模型：当前模型或通道不支持图片。〕";
const IMAGE_NOTE_OLD: &str = "〔这条消息里的图片离现在比较早，这次没有随上下文发送。〕";
/// 历史里最多带几张图、最多带在哪几条提问上：每轮都发全量历史，不设限的话一个爱贴图的
/// 会话很快就是每轮几 MB。最近 4 条带图的提问、合计不超过 8 张——够「接着上一张图问」。
const HISTORY_IMAGE_MESSAGES_CAP: usize = 4;
const HISTORY_IMAGES_CAP: usize = 8;
/// 服务商说「不支持图片」时的几种说法（没有统一错误码，只能看词面）。只在请求里带了图片、
/// 且模型一个字都没出时才拿来判，误判的代价只是多一次不带图的请求。
const IMAGE_REJECTION_MARKERS: [&str; 9] = [
    "image",
    "vision",
    "multimodal",
    "multi-modal",
    "modality",
    "视觉",
    "图片",
    "图像",
    "content type",
];

/// 这条报错像不像「这个模型不支持图片」。
fn image_rejection(message: &str) -> bool {
    let lower = message.to_lowercase();
    IMAGE_REJECTION_MARKERS
        .iter()
        .any(|marker| lower.contains(marker))
}

/// 这一轮的请求里有没有图片（本轮的，或历史里带上的）。
fn turn_has_images(turn: &BackendTurn) -> bool {
    !turn.images.is_empty()
        || turn
            .history
            .iter()
            .any(|message| !message.images.is_empty())
}

/// 去掉这一轮请求里的全部图片（本轮的 + 历史里的）。历史里原本带图的消息留一句话，
/// 模型知道那里有过图、只是没看到——不至于把它当成一条空消息。
fn drop_images(turn: &mut BackendTurn) {
    turn.images.clear();
    for message in &mut turn.history {
        if !message.images.is_empty() {
            message.images.clear();
            let mut content = message.content.trim_end().to_string();
            if !content.is_empty() {
                content.push_str("\n\n");
            }
            content.push_str(IMAGE_NOTE_UNSEEN);
            message.content = content;
        }
    }
}

/// 给模型的用户文本：写了字就照发；只发了图片用一句替身（图片这次没发出去时换一句）。
fn model_text(content: &str, image_sent: bool) -> &str {
    if !content.trim().is_empty() {
        content
    } else if image_sent {
        IMAGE_ONLY_PROMPT
    } else {
        IMAGE_ONLY_UNSEEN_PROMPT
    }
}

/// 拒过图片的模型按「端点 + 模型名」记（同一个名字可以配在别的服务商那里，能力不一定一样）。
fn model_key(turn: &BackendTurn) -> String {
    format!("{}|{}", turn.provider.base_url, turn.provider.model)
}

/// 这一轮降级到备用通道、而提问附了图片时，接在降级提示后面的一句。
const IMAGES_NOT_SENT_BY_FALLBACK: &str = " 附的图片没有发出（备用通道不支持图片）。";

/// 失败原因（模型层的在结果里，进程 / 看门狗层的是 Err）；成功是 None。
fn failure_text(run: &Result<TurnOutcome, AgentError>) -> Option<String> {
    match run {
        Ok(outcome) => outcome.error.clone(),
        Err(error) => Some(error.message.clone()),
    }
}

fn rejects_images(run: &Result<TurnOutcome, AgentError>) -> bool {
    failure_text(run).is_some_and(|message| image_rejection(&message))
}

/// 「不支持图片」提示括号里跟的那句服务商原话：sidecar 转来的报错形如「400: {"message":..}」，
/// 状态码和 JSON 外壳对读者没有用，只留里面那句；Key 打码、长度截断。
fn rejection_reason(message: &str, secret: &str) -> String {
    let trimmed = message.trim();
    let body = match trimmed.split_once(": ") {
        Some((status, rest))
            if status.len() == 3 && status.bytes().all(|byte| byte.is_ascii_digit()) =>
        {
            rest
        }
        _ => trimmed,
    };
    let said = crate::llm::error::server_message(body).unwrap_or_default();
    // 响应体里没有可读的说明（取出来的还是一段 JSON：{}、{"error":{}}、null）：当作没说。
    if serde_json::from_str::<serde_json::Value>(&said).is_ok() {
        return String::new();
    }
    crate::llm::error::truncate(&crate::llm::error::redact(&said, secret), 120)
}

/// 「不支持图片」的整句提示：服务商说了原因就跟在括号里，没说就只有前面那一句。
fn unsupported_notice(reason: &str) -> String {
    if reason.is_empty() {
        IMAGES_UNSUPPORTED.to_string()
    } else {
        format!("{IMAGES_UNSUPPORTED}（{reason}）")
    }
}

/// 历史消息 → wire。图片只带模型看到过的、最近的那几张（上限见 [`HISTORY_IMAGE_MESSAGES_CAP`]）；
/// 没带上的与当初模型就没看到的，在正文后面留一句话。
fn history_wires(records: &[ChatMessageRecord]) -> Vec<HistoryWire> {
    let mut keep: HashSet<usize> = HashSet::new();
    let mut messages_left = HISTORY_IMAGE_MESSAGES_CAP;
    let mut images_left = HISTORY_IMAGES_CAP;
    for (index, record) in records.iter().enumerate().rev() {
        if record.role != "user" || !record.images_seen {
            continue;
        }
        let count = chat::images_of(&record.images).len();
        if count == 0 {
            continue;
        }
        if messages_left == 0 || count > images_left {
            break;
        }
        keep.insert(index);
        messages_left -= 1;
        images_left -= count;
    }
    records
        .iter()
        .enumerate()
        .map(|(index, record)| {
            let images = chat::images_of(&record.images);
            let mut content = record.content.clone();
            let images = if images.is_empty() || keep.contains(&index) {
                images
            } else {
                let note = if record.images_seen {
                    IMAGE_NOTE_OLD
                } else {
                    IMAGE_NOTE_UNSEEN
                };
                content = format!("{}\n\n{note}", content.trim_end())
                    .trim_start()
                    .to_string();
                Vec::new()
            };
            HistoryWire {
                role: record.role.clone(),
                content,
                images,
            }
        })
        .collect()
}

/// 会话标识（压缩状态的键）：chat_sessions 的 id 本身。
pub fn session_ref(session_id: i64) -> String {
    session_id.to_string()
}

/// 一轮的后端选择。三期 R2 起界面上没有后端切换，只剩默认（pi，失败走备用通道）；
/// `parse` 把历史会话里存过的 `claude` / `direct` 也归到默认，发送时不再有第二个选项。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackendChoice {
    /// 默认：pi，失败该轮走备用通道。
    Auto,
    /// 显式 pi（与 [`BackendChoice::Auto`] 行为一致，留作显式语义）。
    Pi,
}

impl BackendChoice {
    pub fn parse(value: Option<&str>) -> Self {
        match value {
            Some("pi") => BackendChoice::Pi,
            // 旧会话里存过的 claude / direct 都按默认走（R2/T1：这两个后端不再可选）。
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

/// Agent 服务：监督器 + pi 后端 + 备用通道（直连代码路径）+ 当前轮的取消令牌 + 轮次编排。
pub struct AgentService {
    supervisor: Arc<Supervisor>,
    primary: Box<dyn AgentBackend>,
    fallback: Box<dyn AgentBackend>,
    current: Mutex<Option<CancellationToken>>,
    /// 同一时刻只跑一轮（sidecar 也是一次只跑一轮）。
    turn_gate: tokio::sync::Mutex<()>,
    /// 连续降级的轮数；Agent 成功一轮就清零。
    degraded_streak: AtomicU32,
    /// 工具桥运行时文件的路径（二期 D）：sidecar 的 turn 消息要引用它。没起桥是 None
    ///（Agent 没有工具）。
    bridge_runtime: Mutex<Option<PathBuf>>,
    /// 内置科研技能包的资源根（路径随 Tauri bundle）；None 时 Agent 不提供技能工具。
    skill_root: Mutex<Option<PathBuf>>,
    /// 拒过图片的模型（三期 R5-A/A3，键见 [`model_key`]）：记下之后这次运行里不再给这个模型
    /// 发图片——不然同一个会话每轮都要先失败一次再去掉图重问。只在内存里，重启应用就忘。
    image_blind_models: Mutex<HashSet<String>>,
}

impl AgentService {
    pub fn new(supervisor: Arc<Supervisor>) -> Arc<Self> {
        Self::build(supervisor, Watchdog::default())
    }

    /// 无 sidecar 的实例（测试用）：pi 轮永远走备用通道。
    pub fn offline() -> Arc<Self> {
        let root =
            std::env::temp_dir().join(format!("paper-reader-agent-offline-{}", std::process::id()));
        Self::build(
            Supervisor::new(root.join("pi-agent-missing"), root.join("offline.log")),
            Watchdog::default(),
        )
    }

    /// 测试用：给看门狗注入短时限。
    #[cfg(test)]
    pub(super) fn with_watchdog(supervisor: Arc<Supervisor>, watchdog: Watchdog) -> Arc<Self> {
        Self::build(supervisor, watchdog)
    }

    fn build(supervisor: Arc<Supervisor>, watchdog: Watchdog) -> Arc<Self> {
        Arc::new(AgentService {
            supervisor: Arc::clone(&supervisor),
            primary: Box::new(PiBackend::with_watchdog(Arc::clone(&supervisor), watchdog)),
            fallback: Box::new(DirectBackend),
            current: Mutex::new(None),
            turn_gate: tokio::sync::Mutex::new(()),
            degraded_streak: AtomicU32::new(0),
            bridge_runtime: Mutex::new(None),
            skill_root: Mutex::new(None),
            image_blind_models: Mutex::new(HashSet::new()),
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

    pub fn set_skill_root(&self, path: Option<PathBuf>) {
        *self.skill_root.lock().expect("agent skill root lock") = path;
    }

    fn skill_root(&self) -> Option<String> {
        self.skill_root
            .lock()
            .expect("agent skill root lock")
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned())
    }

    pub fn supervisor(&self) -> &Arc<Supervisor> {
        &self.supervisor
    }

    /// 应用启动预热（设计 4.5）：拉起 sidecar；失败不致命（状态显示 + 轮次走备用通道）。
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
        let mut turn = prepare(db, input, self.bridge_runtime(), self.skill_root())?;
        // Agent 轮（默认，走内置的 pi）。跟踪是否已输出过正文 / 思考（降级判据）、累计文本
        //（中断时保留）、事件里读到的模型名；压缩一发生就落库（B4 约束 2），这个事件不往前端发。
        let _ = choice; // Auto 与 Pi 行为一致（R2/T1 起没有第二条路线）
        // 提示文案的开头与兜底原因。
        let (lead, fallback) = ("科研助手没能回答", "科研助手轮次失败");
        let primary: &dyn AgentBackend = self.primary.as_ref();
        let saw_output = AtomicBool::new(false);
        let partial = Mutex::new((String::new(), String::new()));
        let seen_model = Mutex::new(String::new());
        // 这一轮的工具调用记录（二期 D5）：调用与结果配成对再落库，规则见 [`ToolLedger`]。
        let tool_calls = Mutex::new(ToolLedger::default());
        // 闭包只拿会话标识的副本：下面的图片逻辑还要改 `turn`（去掉图片）。
        let compaction_session_ref = turn.session_ref.clone();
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
                        store::save_compaction(
                            &conn,
                            &compaction_session_ref,
                            summary,
                            *covered_count,
                        );
                    }
                    return;
                }
                _ => {}
            }
            on_event(event);
        };

        // 图片（三期 R5-A/A3）。这一轮的请求里带图时：
        //  - 使用中的模型已经拒过图片 → 这次不带，记「模型没看到」，不再白失败一次；
        //  - 带了图、模型报「不支持图片」一类的错、且一个字都没出 → 记下这个模型，去掉图再问一次。
        // 备用通道本来就不发图（见 `degrade`）。只有本次提问自己带了图才算「模型没看到」、
        // 才发 imagesDropped；光是历史里的图被去掉，界面不用再说什么（那几条早就标过了）。
        let key = model_key(&turn);
        let mut images_seen = true;
        if turn_has_images(&turn)
            && self
                .image_blind_models
                .lock()
                .expect("image blind models lock")
                .contains(&key)
        {
            drop_images(&mut turn);
            if !input.images.is_empty() {
                images_seen = false;
                on_event(AgentEvent::status(
                    "imagesDropped",
                    Some(IMAGES_UNSUPPORTED_KNOWN.to_string()),
                ));
            }
        }
        let mut run = primary
            .run_turn(
                &turn,
                model_text(&input.user_content, images_seen && !turn.images.is_empty()),
                token,
                &forward,
            )
            .await;
        if !saw_output.load(Ordering::Relaxed) && turn_has_images(&turn) && rejects_images(&run) {
            self.image_blind_models
                .lock()
                .expect("image blind models lock")
                .insert(key);
            let reason = failure_text(&run)
                .map(|message| rejection_reason(&message, &turn.endpoint.api_key))
                .unwrap_or_default();
            drop_images(&mut turn);
            // 第一次尝试没出字，但工具账本里可能已经有东西：重问的这一遍从空账本开始。
            tool_calls.lock().expect("agent tools lock").0.clear();
            if !input.images.is_empty() {
                images_seen = false;
                on_event(AgentEvent::status(
                    "imagesDropped",
                    Some(unsupported_notice(&reason)),
                ));
            }
            run = primary
                .run_turn(
                    &turn,
                    model_text(&input.user_content, images_seen && !turn.images.is_empty()),
                    token,
                    &forward,
                )
                .await;
        }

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
                self.persist(db, input, &turn, &outcome, &tool_calls_json, images_seen);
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
                    })
                } else {
                    let streak = self.degraded_streak.fetch_add(1, Ordering::Relaxed) + 1;
                    let mut notice = degrade_notice(kind, &reason, streak, lead);
                    // 备用通道只发文字：这条提问附的图片没发出去，提示里说一声。
                    if !input.images.is_empty() {
                        notice.push_str(IMAGES_NOT_SENT_BY_FALLBACK);
                    }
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
        // 备用通道只发文字（图片留在 turn 里给它也用不上）。只发了图片没写字时用替身那一句。
        let outcome = self
            .fallback
            .run_turn(
                &direct_turn,
                model_text(&input.user_content, false),
                token,
                on_event,
            )
            .await?;
        let outcome = TurnOutcome {
            degraded: true,
            ..outcome
        };
        // 模型没看到这条提问里的图片（备用通道不发图）。
        self.persist(db, input, turn, &outcome, "", input.images.is_empty());
        Ok(outcome)
    }

    /// 轮次收尾的持久化：正常结束写两条消息 + pi 的 baseline；助手消息带上这一轮的
    /// 工具调用记录（`tool_calls_json`）。提问附的图片随提问入库，`images_seen` 记模型有没有
    /// 看到它们（三期 R5-A/A3）。停止 / 中断 / 出错的轮次不入库
    /// （一期同样只在回答完成后写库；部分回答没有「是否完整」的标记，入库会被当成完整回答）。
    fn persist(
        &self,
        db: &Db,
        input: &TurnInput,
        turn: &BackendTurn,
        outcome: &TurnOutcome,
        tool_calls_json: &str,
        images_seen: bool,
    ) {
        let Ok(conn) = db.lock() else {
            return;
        };
        if outcome.stop == StopKind::Stop {
            let _ = crate::chat::append_user_message(
                &conn,
                input.session_id,
                input.user_content.trim(),
                &chat::images_json(&input.images),
                images_seen,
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
/// `lead` 是提示的开头（「科研助手没能回答」）。R2/T1 起界面上没有「直连模型」这个概念，
/// 兜底那轮叫「备用通道」。
fn degrade_notice(kind: FailureKind, reason: &str, streak: u32, lead: &str) -> String {
    let category = match kind {
        FailureKind::Sidecar => String::new(),
        other => format!("{}：", other.label_cn()),
    };
    let mut notice = format!("{lead}（{category}{reason}），这一轮改走备用通道。");
    if streak >= DEGRADED_STREAK_HINT {
        notice.push_str(&format!(
            " 已连续 {streak} 次降级，请检查设置里的「模型服务」。"
        ));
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

    /// 结果配回调用。两边都有 id 就按 id（并行的同名调用按名字配会串）；
    /// 没有 id（老 sidecar）配最早一个还没结果的同名调用（pi 串行执行）。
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
    skill_root: Option<String>,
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
    Ok(BackendTurn {
        session_id: input.session_id,
        agent_system_prompt: prompts::agent_system_prompt(
            paper_context.as_ref(),
            input.page_number,
            &input.page_text,
            &scope_note(&conn, &session)?,
            &permission_note(&conn, &session),
            &crate::research_skills::catalog_for_prompt(),
            input.skill_id.as_deref(),
        ),
        direct_system_prompt: match &paper_context {
            Some(context) => build_system_prompt(context, input.page_number, &input.page_text),
            None => build_workspace_system_prompt(),
        },
        history: history_wires(&history),
        compaction: store::load_compaction(&conn, &session_ref),
        provider: provider_wire(&provider),
        endpoint: Endpoint::from(&provider),
        max_output_tokens: provider.max_output_tokens.map(|value| value as u32),
        session_ref,
        bridge_runtime,
        skill_root,
        direct_read_timeout: None,
        images: input.images.clone(),
    })
}

/// 按会话作用域组装系统提示里的一段说明（R4/T4）。工具那头有硬边界，这里让模型
/// 知道边界在哪、别去撞：目录级附上目录内文献清单（按需 read_paper_text 深入）。
fn scope_note(
    conn: &rusqlite::Connection,
    session: &crate::chat::ChatSessionRecord,
) -> Result<String, AgentError> {
    const SCOPE_LIST_CAP: usize = 30;
    const AUDIT_TAIL: &str = "工具会强制拒绝作用域之外的文献（越权会被拒绝并记录审计）。";
    Ok(match session.scope.as_str() {
        "document" => format!(
            "本轮会话的作用域是「文档级 · 本文件」：检索与读取仅限当前这篇文献，{AUDIT_TAIL}\
             可以用 get_knowledge_graph 查这篇文献的知识图谱（实体关系三元组，带出处页码）。"
        ),
        "directory" => {
            let Some(collection_id) = session.collection_id else {
                return Ok(String::new());
            };
            let name: String = conn
                .query_row(
                    "SELECT name FROM collections WHERE id = ?1",
                    [collection_id],
                    |row| row.get(0),
                )
                .unwrap_or_else(|_| "本目录".to_string());
            let mut stmt = conn
                .prepare(
                    "WITH RECURSIVE subtree(id) AS (
                         SELECT ?1
                         UNION ALL
                         SELECT c.id FROM collections c JOIN subtree s ON c.parent_id = s.id
                     )
                     SELECT p.id, p.title FROM papers p
                     WHERE p.collection_id IN (SELECT id FROM subtree)
                     ORDER BY p.id",
                )
                .map_err(|e| AgentError::api(e.to_string()))?;
            let papers: Vec<(i64, String)> = stmt
                .query_map([collection_id], |row| Ok((row.get(0)?, row.get(1)?)))
                .map_err(|e| AgentError::api(e.to_string()))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| AgentError::api(e.to_string()))?;
            let mut note = format!(
                "本轮会话的作用域是「目录级 · {name}」：可检索 / 读取的文献限于该目录\
                 （含子目录）内的 {total} 篇，{AUDIT_TAIL}\
                 往这个目录里入库（import_papers）时 collection_id 传 {collection_id}\
                 或它的子目录 id（list_collections 列得出来）；放进别的目录或未分组的文献\
                 不在作用域里，之后读它、open_paper 打开它都会被拒绝。目录内文献：",
                total = papers.len()
            );
            for (id, title) in papers.iter().take(SCOPE_LIST_CAP) {
                note.push_str(&format!("\n- id={id}《{}》", title.trim()));
            }
            if papers.len() > SCOPE_LIST_CAP {
                note.push_str(&format!(
                    "\n（只列前 {SCOPE_LIST_CAP} 篇，其余可用 search_library 找。）"
                ));
            }
            note.push_str(
                "\n可以用 get_knowledge_graph 查这个目录内文献的知识图谱（实体关系三元组，带出处页码）。",
            );
            note
        }
        _ => "本轮会话的作用域是「软件级 · 全部文献」：可检索整个文献库与全部笔记，\
             可以用 get_knowledge_graph 查全库的知识图谱（摘要或按实体查关系）。"
            .to_string(),
    })
}

/// 系统提示里【权限】一段的正文（三期 R5-A/A4）：这一会话生效的权限档。把关在工具桥
/// （每次调用都按会话读档，不靠提示词），这里只是让模型知道哪些动作会被拦下来问读者、
/// 哪些直接做——自动通过的在工具结果里也会注明「读者没有逐条确认」。
fn permission_note(
    conn: &rusqlite::Connection,
    session: &crate::chat::ChatSessionRecord,
) -> String {
    let level = chat::effective_permission(conn, Some(session.id));
    format!(
        "本会话的权限档是「{}」：{}没让你做的事不要因为不用确认就多做；向读者提问（ask_user）照常。",
        level.label(),
        level.rule()
    )
}

/// 使用中的模型配置（pi 轮与备用通道都走它）。
fn active_provider(
    conn: &rusqlite::Connection,
) -> Result<crate::provider::ModelProvider, AgentError> {
    crate::provider::get_active_provider(conn)
        .map_err(AgentError::api)?
        .ok_or_else(|| {
            AgentError::api("还没有「当前使用」的模型服务，请先在设置的「模型服务」里添加一份。")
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

#[cfg(all(test, unix))]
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
            skill_id: None,
            images: Vec::new(),
        }
    }

    /// 工作台会话的输入（fixture 里建的第 2 个会话）。
    fn workspace_input(text: &str) -> TurnInput {
        TurnInput {
            session_id: 2,
            user_content: text.into(),
            page_number: 1,
            page_text: String::new(),
            skill_id: None,
            images: Vec::new(),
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
        crate::chat::create_session(&conn, "paper", Some(1), "文献会话", None, None).expect("会话");
        crate::chat::create_session(&conn, "workspace", None, "工作台", None, None).expect("会话");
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

    /// 模型拒图片时界面收到的提示（status = imagesDropped 的 reason）。
    fn dropped_notices(events: &[AgentEvent]) -> Vec<String> {
        events
            .iter()
            .filter_map(|event| match event {
                AgentEvent::Status { status, reason } if status == "imagesDropped" => {
                    Some(reason.clone().unwrap_or_default())
                }
                _ => None,
            })
            .collect()
    }

    fn image(data: &str) -> chat::ChatImage {
        chat::ChatImage {
            mime_type: "image/png".into(),
            data: data.into(),
        }
    }

    fn input_with_images(text: &str, count: usize) -> TurnInput {
        let mut input = input(text);
        input.images = vec![image("QUJD"); count];
        input
    }

    /// 三期 R5-A/A3：模型不支持图片（带图的请求报「image … not supported」、一个字没出）——
    /// 去掉图再问一次，轮次照常完成；界面收到 imagesDropped；提问带着图入库、记「模型没看到」。
    #[tokio::test]
    async fn images_rejected_by_the_model_are_dropped_and_the_turn_is_retried() {
        let f = fixture(Some(Stub::ImageBlind), Watchdog::fast()).await;
        let (log, forward) = sink();
        let outcome = f
            .agent
            .run_turn(
                &f.db,
                &input_with_images("这张图说明了什么", 2),
                BackendChoice::Auto,
                &forward,
            )
            .await
            .expect("去掉图重问后应成功");
        assert_eq!(outcome.backend, "pi");
        assert_eq!(outcome.stop, StopKind::Stop);
        assert_eq!(outcome.content, "半句");

        let events = log.lock().expect("events lock").clone();
        let dropped = dropped_notices(&events);
        assert_eq!(dropped.len(), 1, "提示只发一次：{dropped:?}");
        // 第一次是试过才知道：提示后面跟着服务商的原话（桩报的就是这一句，没有 JSON 外壳）。
        assert_eq!(
            dropped[0],
            format!("{IMAGES_UNSUPPORTED}（image content is not supported by this model）")
        );
        // 恰好一条终止事件，这一轮没有降级。
        assert_eq!(terminal(&events), ["done:Stop"]);
        assert!(!statuses(&events).contains(&"degraded".to_string()));

        // 落库：提问带着两张图，images_seen = false（模型没看到）。
        let saved = messages(&f.db);
        assert_eq!(saved.len(), 2);
        assert_eq!(saved[0].content, "这张图说明了什么");
        assert_eq!(chat::images_of(&saved[0].images).len(), 2);
        assert!(!saved[0].images_seen);
        assert_eq!(saved[1].content, "半句");
    }

    /// 拒过一次就记住：之后给这个模型的请求不再带图（不用每轮先白失败一次），历史里
    /// 那条「模型没看到」的提问也不再带图；不带图的轮次照常、没有多余提示。
    #[tokio::test]
    async fn a_model_that_rejected_images_once_is_not_sent_images_again() {
        let f = fixture(Some(Stub::ImageBlind), Watchdog::fast()).await;
        let (log, forward) = sink();
        f.agent
            .run_turn(
                &f.db,
                &input_with_images("第一问", 1),
                BackendChoice::Auto,
                &forward,
            )
            .await
            .expect("第一轮");
        assert_eq!(dropped_notices(&log.lock().expect("events lock")).len(), 1);

        // 第二轮又带图：桩遇到图会报错，能答出来说明这次没带；提示用的是「记住了」那一句。
        let (log, forward) = sink();
        f.agent
            .run_turn(
                &f.db,
                &input_with_images("第二问", 1),
                BackendChoice::Auto,
                &forward,
            )
            .await
            .expect("第二轮");
        let events = log.lock().expect("events lock").clone();
        assert_eq!(
            dropped_notices(&events),
            [IMAGES_UNSUPPORTED_KNOWN.to_string()]
        );
        assert_eq!(terminal(&events), ["done:Stop"]);

        // 第三轮不带图：历史里那两条带图的提问（模型没看到）也不随请求发出——没有提示，照常回答。
        let (log, forward) = sink();
        let outcome = f
            .agent
            .run_turn(&f.db, &input("第三问"), BackendChoice::Auto, &forward)
            .await
            .expect("第三轮");
        let events = log.lock().expect("events lock").clone();
        assert_eq!(outcome.backend, "pi");
        assert!(dropped_notices(&events).is_empty());
        assert_eq!(terminal(&events), ["done:Stop"]);
        assert_eq!(messages(&f.db).len(), 6);
        // 三条提问的图都还在库里（界面照常显示），都记「模型没看到」。
        let users: Vec<bool> = messages(&f.db)
            .iter()
            .filter(|message| message.role == "user")
            .map(|message| message.images_seen)
            .collect();
        assert_eq!(users, [false, false, true]);
    }

    /// 模型已经拒过图片，而历史里还留着它当初看过的图（比如中途把使用中的配置换成了不支持
    /// 图片的模型）：历史里的图悄悄去掉（桩遇到图会报错，能答出来说明没带），这一轮不带图的
    /// 提问不提示、照常记「模型看得到」。
    #[tokio::test]
    async fn history_images_are_dropped_silently_for_a_model_known_to_reject_them() {
        let f = fixture(Some(Stub::ImageBlind), Watchdog::fast()).await;
        let (log, forward) = sink();
        f.agent
            .run_turn(
                &f.db,
                &input_with_images("先让它拒一次", 1),
                BackendChoice::Auto,
                &forward,
            )
            .await
            .expect("第一轮");
        assert_eq!(dropped_notices(&log.lock().expect("events lock")).len(), 1);
        // 历史里放一条「模型看到过」的带图提问（直接写库，模拟换配置之前的旧消息）。
        {
            let conn = f.db.lock().expect("db");
            crate::chat::append_user_message(
                &conn,
                1,
                "换配置之前的带图提问",
                &chat::images_json(&[image("QQ==")]),
                true,
            )
            .expect("seed");
        }

        let (log, forward) = sink();
        let outcome = f
            .agent
            .run_turn(&f.db, &input("这次不带图"), BackendChoice::Auto, &forward)
            .await
            .expect("历史里的图去掉后应能答");
        let events = log.lock().expect("events lock").clone();
        assert_eq!(outcome.backend, "pi");
        assert_eq!(outcome.content, "半句");
        assert!(dropped_notices(&events).is_empty(), "不带图的提问不提示");
        assert!(!statuses(&events).contains(&"degraded".to_string()));
        let saved = messages(&f.db);
        // 第一轮两条 + 写进去的那一条 + 这一轮两条。
        assert_eq!(saved.len(), 5);
        assert_eq!(saved[3].content, "这次不带图");
        assert!(saved[3].images_seen, "这条提问自己没有图");
        // 历史里那条带图的提问原样还在（图还在库里，界面照常显示）。
        assert_eq!(saved[2].content, "换配置之前的带图提问");
        assert_eq!(chat::images_of(&saved[2].images).len(), 1);
        assert!(saved[2].images_seen);
    }

    /// 跟图片无关的失败（这里是 pi 起不来）照旧降级：备用通道只发文字，降级提示里说明
    /// 图片没发出；提问带着图入库、记「模型没看到」。只发图片不写字时，给模型的那句是替身。
    #[tokio::test]
    async fn images_are_not_sent_down_the_fallback_and_the_notice_says_so() {
        let f = fixture(None, Watchdog::fast()).await;
        let (log, forward) = sink();
        let outcome = f
            .agent
            .run_turn(
                &f.db,
                &input_with_images("看图", 1),
                BackendChoice::Auto,
                &forward,
            )
            .await
            .expect("备用通道轮应成功");
        assert!(outcome.degraded);
        assert_eq!(outcome.backend, "direct");
        let events = log.lock().expect("events lock").clone();
        let degraded: Vec<String> = events
            .iter()
            .filter_map(|event| match event {
                AgentEvent::Status { status, reason } if status == "degraded" => {
                    Some(reason.clone().unwrap_or_default())
                }
                _ => None,
            })
            .collect();
        assert_eq!(degraded.len(), 1);
        assert!(
            degraded[0].ends_with(IMAGES_NOT_SENT_BY_FALLBACK),
            "{}",
            degraded[0]
        );
        // 不带图的轮次，降级提示里没有这一句（下面第二问之后对照）。
        assert!(
            dropped_notices(&events).is_empty(),
            "降级不算 imagesDropped"
        );

        // 备用通道的请求里只有文字：图片的 base64 不在请求体里。
        let body = serde_json::to_string(&f.server.requests()[0].json()).expect("序列化");
        assert!(!body.contains("QUJD"), "备用通道不该发图片：{body}");
        let saved = messages(&f.db);
        assert_eq!(chat::images_of(&saved[0].images).len(), 1);
        assert!(!saved[0].images_seen);

        // 只发图片不写字：给模型的是「你没收到这张图」那一句，入库的提问正文是空的。
        f.agent
            .run_turn(
                &f.db,
                &input_with_images("   ", 1),
                BackendChoice::Auto,
                &forward,
            )
            .await
            .expect("只发图片也应成功");
        let sent = f.server.requests()[1].json()["messages"]
            .as_array()
            .expect("messages")
            .clone();
        assert_eq!(
            sent.last().expect("最后一条")["content"],
            IMAGE_ONLY_UNSEEN_PROMPT
        );
        let saved = messages(&f.db);
        assert_eq!(saved[2].content, "");
        assert_eq!(chat::images_of(&saved[2].images).len(), 1);
        assert!(!saved[2].images_seen);
    }

    /// 只发图片、模型收得到：给模型的用户文本是替身那一句（入库的正文仍是空的）。
    #[test]
    fn image_only_turns_use_a_stand_in_text_for_the_model() {
        assert_eq!(model_text("看这张图", true), "看这张图");
        assert_eq!(model_text("看这张图", false), "看这张图");
        assert_eq!(model_text("  \n", true), IMAGE_ONLY_PROMPT);
        assert_eq!(model_text("", false), IMAGE_ONLY_UNSEEN_PROMPT);
    }

    /// 报错像不像「不支持图片」：只在带了图的请求上用，看词面。
    #[test]
    fn image_rejection_is_judged_by_wording() {
        for message in [
            "400 Bad Request: image content is not supported by this model",
            "Invalid value: 'image_url'. Supported values are: 'text'",
            "this model does not support vision input",
            "当前模型不支持该输入内容类型（图片）",
            "multimodal input is not enabled",
        ] {
            assert!(image_rejection(message), "该认成不支持图片：{message}");
        }
        for message in [
            "401 Unauthorized",
            "connect ECONNREFUSED 127.0.0.1:9",
            "上下文长度超限",
            "request timed out",
        ] {
            assert!(!image_rejection(message), "不该认成不支持图片：{message}");
        }
    }

    /// 提示括号里只留服务商那句原话：去掉「400:」和 JSON 外壳，兼容几种错误体；Key 打码、过长截断；
    /// 不是 JSON 的报错原样给。
    #[test]
    fn image_rejection_reason_keeps_only_what_the_provider_said() {
        assert_eq!(
            rejection_reason(
                r#"400: {"message":"image content is not supported by this model"}"#,
                ""
            ),
            "image content is not supported by this model"
        );
        assert_eq!(
            rejection_reason(
                r#"400: {"error":{"message":"Invalid content type","code":9}}"#,
                ""
            ),
            "Invalid content type"
        );
        assert_eq!(
            rejection_reason(
                "400 Bad Request: this model does not support vision input",
                ""
            ),
            "400 Bad Request: this model does not support vision input"
        );
        assert_eq!(
            rejection_reason(
                r#"401: {"error":"bad key sk-abcdef123456"}"#,
                "sk-abcdef123456"
            ),
            "bad key sk-a****3456"
        );
        assert_eq!(rejection_reason("", ""), "");
        assert_eq!(rejection_reason("400: {}", ""), "");
        assert_eq!(rejection_reason(r#"400: {"error":{}}"#, ""), "");
        // 服务商没说原因：提示只有前面那一句，不留一对空括号。
        assert_eq!(unsupported_notice(""), IMAGES_UNSUPPORTED);
        assert_eq!(
            unsupported_notice("Invalid content type"),
            format!("{IMAGES_UNSUPPORTED}（Invalid content type）")
        );
        let long = format!("400: {{\"message\":\"{}\"}}", "图".repeat(200));
        let cut = rejection_reason(&long, "");
        assert_eq!(cut.chars().count(), 121);
        assert!(cut.ends_with('…'));
    }

    /// 历史里的图片：只带模型看到过的、最近 4 条带图提问里的、合计不超过 8 张；没带上的与
    /// 当初模型就没看到的，正文后面各留一句话（不写库）。助手消息原样。
    #[test]
    fn history_keeps_only_recent_images_the_model_saw() {
        let record = |role: &str, content: &str, images: Vec<chat::ChatImage>, seen: bool| {
            ChatMessageRecord {
                id: 0,
                session_id: 1,
                paper_id: None,
                role: role.into(),
                content: content.into(),
                reasoning: String::new(),
                tool_calls: String::new(),
                backend: None,
                model: None,
                images: chat::images_json(&images),
                images_seen: seen,
                created_at: String::new(),
            }
        };
        let two = || vec![image("QQ=="), image("Qg==")];
        let records = vec![
            record("user", "太早的一问", vec![image("QQ==")], true),
            record("assistant", "答", vec![], true),
            record("user", "模型没看到的一问", vec![image("QQ==")], false),
            record("assistant", "答", vec![], true),
            record("user", "第四近", two(), true),
            record("user", "第三近", two(), true),
            record("user", "第二近", two(), true),
            record("user", "最近", two(), true),
            record("user", "没有图的追问", vec![], true),
        ];
        let wires = history_wires(&records);
        assert_eq!(wires.len(), records.len());
        // 太早的那条与模型没看到的那条：不带图，各留一句话。
        assert_eq!(count_of(&wires, 0), 0);
        assert_eq!(wires[0].content, format!("太早的一问\n\n{IMAGE_NOTE_OLD}"));
        assert_eq!(count_of(&wires, 2), 0);
        assert_eq!(
            wires[2].content,
            format!("模型没看到的一问\n\n{IMAGE_NOTE_UNSEEN}")
        );
        // 最近 4 条带图的提问、正好 8 张，全带上；助手消息与不带图的提问原样。
        assert_eq!(
            (4..=8)
                .map(|index| count_of(&wires, index))
                .collect::<Vec<_>>(),
            [2, 2, 2, 2, 0]
        );
        assert_eq!(wires[4].content, "第四近");
        assert_eq!(wires[8].content, "没有图的追问");

        // 再多一条带图的提问：最远的那条（第四近）让出来，留一句话。
        let mut more = records.clone();
        more.push(record("user", "又一条带图", two(), true));
        let wires = history_wires(&more);
        assert_eq!(count_of(&wires, 4), 0, "第四近让出图");
        assert!(wires[4].content.ends_with(IMAGE_NOTE_OLD));
        assert_eq!(count_of(&wires, 5), 2);
        assert_eq!(count_of(&wires, 9), 2);

        // 一条里的图太多、剩下额度装不下：从那条起更早的都不带（下标小的在前）。
        let wide = vec![
            record("user", "最早的三图", vec![image("QQ=="); 3], true),
            record("user", "六图", vec![image("QQ=="); 6], true),
            record("user", "两图", two(), true),
            record("user", "最近的三图", vec![image("QQ=="); 3], true),
        ];
        let wires = history_wires(&wide);
        // 从最新往回：3 张、2 张（用了 5）；六图那条超额度（6 > 3）就停，最早的三图也不再考虑。
        assert_eq!(
            (0..4)
                .map(|index| count_of(&wires, index))
                .collect::<Vec<_>>(),
            [0, 0, 2, 3]
        );
        assert!(wires[1].content.ends_with(IMAGE_NOTE_OLD));
        assert_eq!(wires[2].content, "两图");
    }

    fn count_of(wires: &[HistoryWire], index: usize) -> usize {
        wires[index].images.len()
    }

    /// `drop_images`：本轮的图清掉；历史里带图的消息留一句话（原本没字的就只剩这一句）；
    /// 本来没图的消息不动。
    #[test]
    fn dropping_images_leaves_a_note_on_history_messages() {
        let mut turn = BackendTurn {
            session_id: 1,
            session_ref: "1".into(),
            agent_system_prompt: String::new(),
            direct_system_prompt: String::new(),
            history: vec![
                HistoryWire {
                    role: "user".into(),
                    content: "".into(),
                    images: vec![image("QQ==")],
                },
                HistoryWire {
                    role: "assistant".into(),
                    content: "答".into(),
                    images: vec![],
                },
                HistoryWire {
                    role: "user".into(),
                    content: "只发了图片\n".into(),
                    images: vec![image("QQ=="), image("Qg==")],
                },
            ],
            compaction: CompactionWire::default(),
            provider: ProviderWire::default(),
            endpoint: crate::llm::Endpoint::new("http://127.0.0.1:9/v1", "", "m"),
            max_output_tokens: None,
            bridge_runtime: None,
            skill_root: None,
            direct_read_timeout: None,
            images: vec![image("QQ==")],
        };
        assert!(turn_has_images(&turn));
        drop_images(&mut turn);
        assert!(!turn_has_images(&turn));
        assert!(turn.images.is_empty());
        assert_eq!(turn.history[0].content, IMAGE_NOTE_UNSEEN);
        assert_eq!(turn.history[1].content, "答");
        assert_eq!(
            turn.history[2].content,
            format!("只发了图片\n\n{IMAGE_NOTE_UNSEEN}")
        );
        // 再去掉一次也不变（幂等）。
        drop_images(&mut turn);
        assert_eq!(
            turn.history[2].content,
            format!("只发了图片\n\n{IMAGE_NOTE_UNSEEN}")
        );

        // 只有历史带图时也算「这一轮请求里有图」。
        let mut history_only = turn.clone();
        history_only.history[0].images = vec![image("QQ==")];
        assert!(turn_has_images(&history_only));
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

    /// C6：配置里填了「最大输出」，备用通道轮的请求就带 max_tokens；没填不带（现状）。
    ///（fixture 的 pi 是缺失的二进制，每一轮都降级到备用通道——正好覆盖这条路径。）
    #[tokio::test]
    async fn direct_turns_send_the_configured_max_output() {
        let f = fixture(None, Watchdog::fast()).await;
        let (_log, forward) = sink();
        f.agent
            .run_turn(&f.db, &input("问"), BackendChoice::Auto, &forward)
            .await
            .expect("备用通道轮应成功");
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
            .run_turn(&f.db, &input("再问"), BackendChoice::Auto, &forward)
            .await
            .expect("备用通道轮应成功");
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
        // R2/T1：界面上没有「直连模型」这个概念，兜底轮叫「备用通道」。
        assert!(reason.contains("改走备用通道"), "{reason}");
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

    /// 备用通道也失败（pi 与供应商都连不上）：命令报错，终止事件恰好一条 Failed。
    ///（pi 是缺失的二进制，先降级；备用通道打的又是没人听的端口。）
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
            .run_turn(&f.db, &input("问"), BackendChoice::Auto, &forward)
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
        // R2/T1：旧会话里存过的 claude / direct 都归到默认（pi + 备用通道）。
        assert_eq!(BackendChoice::parse(Some("claude")), BackendChoice::Auto);
        assert_eq!(BackendChoice::parse(Some("direct")), BackendChoice::Auto);
        assert_eq!(BackendChoice::parse(Some("别的")), BackendChoice::Auto);
        // 压缩状态的键是会话 id 的十进制文本（与 0008 的回填一致）。
        assert_eq!(session_ref(12), "12");
        assert_eq!(session_ref(0), "0");
    }

    #[test]
    fn scope_note_follows_the_session_scope() {
        let conn = rusqlite::Connection::open_in_memory().expect("内存库");
        crate::db::migrations::run_migrations(&conn).expect("迁移");
        conn.execute_batch(
            "INSERT INTO collections(id, name, parent_id) VALUES (1, '图神经网络', NULL), (2, '综述', 1);
             INSERT INTO papers(id, title, file_path, file_hash, file_size, collection_id) VALUES
                 (1, 'GCN 原文', 'p/1.pdf', 'h1', 1, 1),
                 (2, '图神经网络综述', 'p/2.pdf', 'h2', 1, 2),
                 (3, '别处的文献', 'p/3.pdf', 'h3', 1, NULL);
             INSERT INTO chat_sessions(id, kind, paper_id, title, scope, collection_id) VALUES
                 (1, 'paper', 1, '文献会话', 'document', NULL),
                 (2, 'workspace', NULL, '目录会话', 'directory', 1),
                 (3, 'workspace', NULL, '头脑风暴', 'software', NULL);",
        )
        .expect("seed");

        let document =
            scope_note(&conn, &crate::chat::get_session(&conn, 1).expect("会话 1")).expect("note");
        assert!(document.contains("「文档级 · 本文件」"), "{document}");
        assert!(document.contains("记录审计"), "{document}");

        // 目录级：目录名、子树内的篇数（含子目录）、清单（子目录里的也算）、入库指引。
        let directory =
            scope_note(&conn, &crate::chat::get_session(&conn, 2).expect("会话 2")).expect("note");
        assert!(directory.contains("「目录级 · 图神经网络」"), "{directory}");
        assert!(directory.contains("（含子目录）内的 2 篇"), "{directory}");
        assert!(directory.contains("- id=1《GCN 原文》"), "{directory}");
        assert!(
            directory.contains("- id=2《图神经网络综述》"),
            "{directory}"
        );
        assert!(
            !directory.contains("id=3"),
            "子树之外的文献不该出现在清单里：{directory}"
        );
        assert!(directory.contains("collection_id 传 1"), "{directory}");

        let software =
            scope_note(&conn, &crate::chat::get_session(&conn, 3).expect("会话 3")).expect("note");
        assert!(software.contains("「软件级 · 全部文献」"), "{software}");
    }

    /// 【权限】一段跟着会话生效的权限档（R5-A/A4）：没单独选过的跟设置里的默认档，选了的
    /// 用自己那一档；文字里写明档名和这一档的规矩。
    #[test]
    fn permission_note_follows_the_session_permission() {
        let conn = rusqlite::Connection::open_in_memory().expect("内存库");
        crate::db::migrations::run_migrations(&conn).expect("迁移");
        conn.execute_batch(
            "INSERT INTO chat_sessions(id, kind, paper_id, title, scope, permission) VALUES
                 (1, 'workspace', NULL, '跟默认档', 'software', NULL),
                 (2, 'workspace', NULL, '替我批准', 'software', 'approve_for_me');",
        )
        .expect("seed");

        // 设置里没存 = 请求批准。
        let default = permission_note(&conn, &crate::chat::get_session(&conn, 1).expect("会话 1"));
        assert!(default.contains("「请求批准」"), "{default}");
        assert!(default.contains("每一步都会先弹确认框"), "{default}");
        assert!(default.contains("ask_user"), "{default}");

        // 选了「替我批准」的会话：写操作不用确认，联网检索仍要问。
        let chosen = permission_note(&conn, &crate::chat::get_session(&conn, 2).expect("会话 2"));
        assert!(chosen.contains("「替我批准」"), "{chosen}");
        assert!(chosen.contains("存笔记、入库都不用确认"), "{chosen}");
        assert!(chosen.contains("联网检索会先弹确认框"), "{chosen}");

        // 默认档改成「完全访问」：没单独选过的会话跟着变，选了的不变。
        crate::settings::set_setting(&conn, chat::PERMISSION_SETTING_KEY, "full_access")
            .expect("setting");
        let default = permission_note(&conn, &crate::chat::get_session(&conn, 1).expect("会话 1"));
        assert!(
            default.contains("「完全访问」") && default.contains("都不用确认"),
            "{default}"
        );
        let chosen = permission_note(&conn, &crate::chat::get_session(&conn, 2).expect("会话 2"));
        assert!(chosen.contains("「替我批准」"), "{chosen}");
    }
}
