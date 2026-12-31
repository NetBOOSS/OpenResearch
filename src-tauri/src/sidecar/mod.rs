//! pi sidecar 的启动与监督（B1）：spawn、就绪握手、指数退避重启（3 次转降级）、优雅退出。
//!
//! 平台隔离：子进程的构造集中在 [`Supervisor::spawn_child`]，Windows 留三期。
//! 环境从简（P2A 报告「五」的教训：从终端起进程会把整套终端环境带进去，会掩盖问题），
//! 只给 HOME / USER / LOGNAME / SHELL / TMPDIR 和系统 PATH。
//!
//! 事件经 tokio broadcast 分发：进行中的轮次订阅它（[`crate::agent`]），状态显示走
//! [`Supervisor::status_label`]。同一时刻只有一个子进程：每次 spawn 记一代号，
//! 广播出去的事件都带代号，旧进程的读取任务只清理属于自己的那一代。
//!
//! 降级不是终局：进入降级后有一段冷却（[`DEGRADED_COOLDOWN`]），冷却期内每轮直接走
//! 直连；过了由下一轮再拉起一次，进程被外力杀掉、机器瞬态问题都能自愈。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
#[cfg(unix)]
use tokio::process::Command;
use tokio::process::{Child, ChildStdin};
use tokio::sync::{Mutex as AsyncMutex, MutexGuard as AsyncMutexGuard, Notify, broadcast, watch};
use tokio::time::timeout;

use crate::agent::backend::AgentError;
use crate::chat::ChatImage;

/// sidecar → 主应用 的协议消息（见 sidecar/README.md）。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WireMessage {
    /// 启动完成（带各依赖版本）。
    Ready {
        pid: u32,
        versions: HashMap<String, String>,
    },
    /// 协议内的 selftest 应答。
    #[serde(rename_all = "camelCase")]
    SelftestOk { versions: HashMap<String, String> },
    /// 蒸馏后的 pi 事件（保持原始 JSON，归一化在 [`crate::agent::normalize`] 做——
    /// 那里对未知事件类型天然容忍）。
    Pi { event: serde_json::Value },
    /// 压缩开始 / 结束（看门狗停表、界面「压缩中」）。
    #[serde(rename_all = "camelCase")]
    Compacting { on: bool },
    /// 压缩一发生就上报，主应用立刻落库（B4 约束 2）。
    #[serde(rename_all = "camelCase")]
    Compaction { summary: String, covered_count: u64 },
    /// 一轮结束（权威结果）。
    #[serde(rename_all = "camelCase")]
    TurnDone {
        id: String,
        #[serde(default)]
        stop: String,
        #[serde(default)]
        content: String,
        #[serde(default)]
        reasoning: String,
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        context_tokens: Option<u64>,
        #[serde(default)]
        baseline_message_count: Option<u64>,
        #[serde(default)]
        error: Option<String>,
    },
    /// 入口级失败。
    Fatal { message: String },
}

/// 主应用 → sidecar 的协议消息。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum OutgoingMessage {
    /// 载荷字段多，装箱（内部 tag 会把结构体字段摊平，wire 形态不变）。
    Turn(Box<TurnWire>),
    Cancel {
        id: String,
    },
    Shutdown,
}

/// turn 消息的载荷。
///
/// 没有「思考开关」字段：pi-ai 的 openai-completions 只会按需带 `reasoning_effort`，
/// 关不掉「默认就思考」的模型（Splash 的 Qwen、DeepSeek 的思考档）；sidecar 一律不带
/// 推理参数，思考模型照常输出思考流。（R0/F3 之前还有一期的「快速回答」经直连关思考；
/// 现在对话一律保留思考，关思考只有翻译在做。）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnWire {
    pub id: String,
    pub provider: ProviderWire,
    pub system_prompt: String,
    pub messages: Vec<HistoryWire>,
    pub compaction: CompactionWire,
    pub text: String,
    /// 这一轮提问附的图片（三期 R5-A/A3）：pi 把它们和 text 一起放进本轮的 user 消息。
    #[serde(default)]
    pub images: Vec<ChatImage>,
    /// 会话标识（`session-<id>`）：工具调用落审计时的调用方。
    #[serde(default)]
    pub session_ref: String,
    /// 工具桥运行时文件的路径（二期 D）：sidecar 里的 AgentTool 经它连主应用；
    /// None = 这一轮不带工具。
    #[serde(default)]
    pub bridge_runtime: Option<String>,
    /// 内置科研技能包的资源根（sidecar 的 load_research_skill 只在这个根里读取）。
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skill_root: Option<String>,
}

/// 端点配置（来自 model_providers）。
///
/// 不派生 `Debug`：那会把明文 Key 打进日志。手写的实现只说有没有。
#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProviderWire {
    pub base_url: String,
    #[serde(default)]
    pub api_key: Option<String>,
    pub model: String,
    #[serde(default)]
    pub provider_type: Option<String>,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
}

impl std::fmt::Debug for ProviderWire {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProviderWire")
            .field("base_url", &self.base_url)
            .field("api_key", &self.api_key.as_deref().map(|_| "set"))
            .field("model", &self.model)
            .field("provider_type", &self.provider_type)
            .finish()
    }
}

/// 广播给订阅者的一条消息，带上它是第几代子进程发的。
///
/// 被放弃的那一轮（看门狗超时、取消后不收口）之后进程会重起，见 [`Supervisor::restart`]；
/// 旧进程残留在管道里的事件按代号丢弃，不会被下一轮当成自己的。
#[derive(Debug, Clone)]
pub struct SidecarEvent {
    pub generation: u64,
    pub message: WireMessage,
}

/// 全量历史里的一条（role = user | assistant）。`images` 只在带图的提问上有（三期 R5-A/A3；
/// 应用只带模型看到过的、最近的那几张，见 `agent::prepare`），没有就不出现在 wire 上。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryWire {
    pub role: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<ChatImage>,
}

/// 应用持久化的压缩状态（agent_session_state 表），每轮随 turn 传回。
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompactionWire {
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub covered_count: u64,
    #[serde(default)]
    pub baseline_tokens: u64,
    #[serde(default)]
    pub baseline_message_count: u64,
}

/// 监督状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SupervisorState {
    Stopped,
    Starting,
    Ready,
    Backoff { retry_at: Instant },
    Degraded,
}

impl SupervisorState {
    /// 前端 / 状态命令用的文字。
    pub fn label(&self) -> &'static str {
        match self {
            SupervisorState::Stopped => "stopped",
            SupervisorState::Starting => "starting",
            SupervisorState::Ready => "ready",
            SupervisorState::Backoff { .. } => "restarting",
            SupervisorState::Degraded => "degraded",
        }
    }
}

/// 重启策略（纯逻辑，单测覆盖）：指数退避，第 3 次失败转降级。
#[derive(Debug, Clone)]
pub struct RestartPolicy {
    pub max_failures: u32,
    /// 第一次退避的基数；之后翻倍。测试用短值。
    pub base_delay: Duration,
}

impl Default for RestartPolicy {
    fn default() -> Self {
        RestartPolicy {
            max_failures: 3,
            base_delay: Duration::from_secs(1),
        }
    }
}

impl RestartPolicy {
    /// `failures` 是本次失败后的累计次数：1、2 → 退避（base、2×base）；≥3 → 降级。
    pub fn on_failure(&self, failures: u32) -> SupervisorState {
        if failures >= self.max_failures {
            SupervisorState::Degraded
        } else {
            SupervisorState::Backoff {
                retry_at: Instant::now() + self.base_delay * (1 << (failures - 1)),
            }
        }
    }
}

/// 等侧边进程报 ready 的最长等待。
const READY_TIMEOUT: Duration = Duration::from_secs(15);
/// broadcast 缓冲：一轮里的事件量足够（蒸馏后的增量一秒几十条）。
const EVENT_BUFFER: usize = 1024;
/// 降级之后的冷却：这期间不再尝试拉起（每轮直接降级直连，不拖时间），
/// 过了再给一次机会——进程被外力杀掉、机器瞬态问题都能自愈，不用重启应用。
const DEGRADED_COOLDOWN: Duration = Duration::from_secs(60);

/// 子进程的运行句柄（stdin 归 Supervisor 持有，stdout/stderr 交给读取任务）。
struct Running {
    child: Child,
    stdin: ChildStdin,
    /// 第几代子进程：旧进程的读取任务据此只清理自己那一代。
    generation: u64,
    /// 这一代进程的 stdout 关上（= 退出了）时响铃。启动阶段等 ready 的调用方据此立刻
    /// 收口——那时运行锁在调用方手里，读取任务拿不到子进程句柄，只能走这条旁路。
    exited: Arc<Notify>,
}

/// pi sidecar 监督器。用 `Arc<Supervisor>` 共享。
pub struct Supervisor {
    binary: PathBuf,
    log_path: PathBuf,
    running: AsyncMutex<Option<Running>>,
    state: Mutex<SupervisorState>,
    /// 状态变化经 watch 通知进行中的轮次（进程中途退出时立刻收口，不等看门狗）。
    state_tx: watch::Sender<SupervisorState>,
    /// 这一轮降级开始的时刻（冷却期从这里算）。
    degraded_since: Mutex<Option<Instant>>,
    failures: AtomicU32,
    generation: AtomicU64,
    shutting_down: AtomicBool,
    events: broadcast::Sender<SidecarEvent>,
    policy: RestartPolicy,
}

impl Supervisor {
    pub fn new(binary: PathBuf, log_path: PathBuf) -> Arc<Self> {
        Self::with_policy(binary, log_path, RestartPolicy::default())
    }

    /// 测试用：可注入退避参数。
    pub fn with_policy(binary: PathBuf, log_path: PathBuf, policy: RestartPolicy) -> Arc<Self> {
        let (events, _) = broadcast::channel(EVENT_BUFFER);
        let (state_tx, _) = watch::channel(SupervisorState::Stopped);
        Arc::new(Supervisor {
            binary,
            log_path,
            running: AsyncMutex::new(None),
            state: Mutex::new(SupervisorState::Stopped),
            state_tx,
            degraded_since: Mutex::new(None),
            failures: AtomicU32::new(0),
            generation: AtomicU64::new(0),
            shutting_down: AtomicBool::new(false),
            events,
            policy,
        })
    }

    /// 订阅 sidecar 事件（先订阅再 spawn，才不会漏掉 ready）。
    pub fn subscribe(&self) -> broadcast::Receiver<SidecarEvent> {
        self.events.subscribe()
    }

    /// 跟踪监督状态：变成「进程没了」（退避 / 降级 / 停止）时进行中的轮次据此立刻收口。
    pub fn watch_state(&self) -> watch::Receiver<SupervisorState> {
        self.state_tx.subscribe()
    }

    pub fn state(&self) -> SupervisorState {
        *self.state.lock().expect("supervisor state lock")
    }

    /// 前端状态显示用。
    pub fn status_label(&self) -> &'static str {
        self.state().label()
    }

    /// sidecar 可执行文件在不在（「未检测到」与「起不来」要分开显示）。
    pub fn binary_exists(&self) -> bool {
        self.binary.is_file()
    }

    /// sidecar 日志文件（排障入口）。
    pub fn log_path(&self) -> &std::path::Path {
        &self.log_path
    }

    /// 子进程的 pid（排障用；测试从外面杀掉它来验证自动重起）。没在跑是 None。
    pub fn pid(&self) -> Option<u32> {
        let guard = self.running.try_lock().ok()?;
        guard.as_ref().and_then(|running| running.child.id())
    }

    /// 在跑的子进程是第几代；没在跑是 None。
    pub fn generation(&self) -> Option<u64> {
        let guard = self.running.try_lock().ok()?;
        guard.as_ref().map(|running| running.generation)
    }

    /// 累计失败次数（状态显示 / 测试）。
    pub fn failure_count(&self) -> u32 {
        self.failures.load(Ordering::Relaxed)
    }

    /// 降级之后的复位：清零失败数、回到 Stopped，允许再次拉起。
    pub fn reset(&self) {
        self.failures.store(0, Ordering::Relaxed);
        self.set_state(SupervisorState::Stopped);
    }

    fn set_state(&self, state: SupervisorState) {
        *self.state.lock().expect("supervisor state lock") = state;
        if state == SupervisorState::Degraded {
            *self
                .degraded_since
                .lock()
                .expect("supervisor degraded_since lock") = Some(Instant::now());
        }
        self.state_tx.send_replace(state);
    }

    /// 降级后的冷却是否已经过去。
    fn cooldown_over(&self) -> bool {
        self.degraded_since
            .lock()
            .expect("supervisor degraded_since lock")
            .is_none_or(|since| since.elapsed() >= DEGRADED_COOLDOWN)
    }

    /// 确保 sidecar 在跑：已在跑直接返回；退避期 / 已降级返回错误；否则拉起并等 ready。
    /// 持着运行锁做整段启动（并发的调用会排队，不会拉起两个进程）。
    pub async fn ensure_started(self: &Arc<Self>) -> Result<(), AgentError> {
        let mut guard = self.running.lock().await;
        if guard.is_some() && self.state() == SupervisorState::Ready {
            return Ok(());
        }
        match self.state() {
            SupervisorState::Degraded => {
                // 冷却期内不再尝试；过了就清零失败数，当第一次启动再来一遍。
                if !self.cooldown_over() {
                    let reason = if self.binary_exists() {
                        "pi sidecar 已降级（连续启动失败）".to_string()
                    } else {
                        self.missing_reason()
                    };
                    return Err(AgentError::sidecar(reason));
                }
                self.failures.store(0, Ordering::Relaxed);
            }
            SupervisorState::Backoff { retry_at } if Instant::now() < retry_at => {
                return Err(AgentError::sidecar("pi sidecar 正在退避重试，稍后再试"));
            }
            _ => {}
        }

        // 先订阅再 spawn：ready 才不会错过。
        let mut ready_rx = self.subscribe();
        self.set_state(SupervisorState::Starting);
        let generation = self.generation.fetch_add(1, Ordering::Relaxed) + 1;
        match self.spawn_locked(&mut guard, generation).await {
            Ok(()) => {
                // 进程在报 ready 之前就退出：读取任务会在这里响铃，不用干等 15 秒超时。
                let exited = Arc::clone(&guard.as_ref().expect("刚拉起的进程").exited);
                let wait = async {
                    loop {
                        tokio::select! {
                            event = ready_rx.recv() => match event {
                                Ok(SidecarEvent {
                                    message: WireMessage::Ready { .. },
                                    ..
                                }) => return Ok(()),
                                Ok(SidecarEvent {
                                    message: WireMessage::Fatal { message },
                                    ..
                                }) => return Err(message),
                                Ok(_) => continue,
                                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                                Err(broadcast::error::RecvError::Closed) => {
                                    return Err("sidecar 事件通道关闭".to_string());
                                }
                            },
                            _ = exited.notified() => {
                                return Err("sidecar 在启动阶段退出".to_string());
                            }
                        }
                    }
                };
                match timeout(READY_TIMEOUT, wait).await {
                    Ok(Ok(())) => {
                        self.failures.store(0, Ordering::Relaxed);
                        self.set_state(SupervisorState::Ready);
                        Ok(())
                    }
                    Ok(Err(message)) => {
                        self.fail_after(&mut guard, format!("sidecar 启动后报错：{message}"));
                        Err(AgentError::sidecar(message))
                    }
                    Err(_) => {
                        let message = "sidecar 15 秒内没有报 ready".to_string();
                        self.fail_after(&mut guard, message.clone());
                        Err(AgentError::sidecar(message))
                    }
                }
            }
            Err(message) => {
                // 可执行文件不在：重试没有意义，直接记满失败转降级（冷却后下一轮再探一次）。
                let reason = if self.binary_exists() {
                    format!("拉起 sidecar 失败：{message}")
                } else {
                    self.failures.store(
                        self.policy.max_failures.saturating_sub(1),
                        Ordering::Relaxed,
                    );
                    self.missing_reason()
                };
                self.fail_after(&mut guard, reason.clone());
                Err(AgentError::sidecar(reason))
            }
        }
    }

    /// 可执行文件不在时的说法：「没找到」比「启动失败」准确，也不会把人引去查模型服务。
    fn missing_reason(&self) -> String {
        format!("没有找到 sidecar 程序（{}）", self.binary.display())
    }

    /// 启动失败的收尾：杀掉这一代进程、记失败并按策略退避 / 降级。
    fn fail_after(
        self: &Arc<Self>,
        guard: &mut AsyncMutexGuard<'_, Option<Running>>,
        reason: String,
    ) {
        if let Some(mut running) = guard.take() {
            let _ = running.child.start_kill();
        }
        self.note_failure(reason);
    }

    /// 记一次失败：按策略退避或降级（降级后不再自动拉起）。
    fn note_failure(self: &Arc<Self>, reason: String) {
        let failures = self.failures.fetch_add(1, Ordering::Relaxed) + 1;
        let next = self.policy.on_failure(failures);
        log_sidecar(
            &self.log_path,
            &format!("失败 {failures}（{reason}）→ {}", next.label()),
        );
        self.set_state(next);
        if matches!(next, SupervisorState::Degraded) {
            // 降级：不再自动重启。冷却期（DEGRADED_COOLDOWN）过了，由下一轮的
            // ensure_started 再试一次，见那里的说明。
            if let Ok(mut guard) = self.running.try_lock()
                && let Some(mut running) = guard.take()
            {
                let _ = running.child.start_kill();
            }
            return;
        }
        // 退避：到点后后台再拉一次（没人等它，成功只是回到 Ready）。
        let supervisor = Arc::clone(self);
        if let SupervisorState::Backoff { retry_at } = next {
            let delay = retry_at.saturating_duration_since(Instant::now());
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                if !supervisor.shutting_down.load(Ordering::Relaxed) {
                    let _ = supervisor.ensure_started().await;
                }
            });
        }
    }

    async fn spawn_locked(
        self: &Arc<Self>,
        guard: &mut AsyncMutexGuard<'_, Option<Running>>,
        generation: u64,
    ) -> Result<(), String> {
        let mut running = self.spawn_child().await.map_err(|e| e.to_string())?;
        running.generation = generation;
        let stdout = running
            .child
            .stdout
            .take()
            .ok_or_else(|| "stdout 没有接管".to_string())?;
        let stderr = running
            .child
            .stderr
            .take()
            .ok_or_else(|| "stderr 没有接管".to_string())?;
        let exited = Arc::clone(&running.exited);
        **guard = Some(running);

        // stdout：逐行解析成协议消息广播出去；EOF 视为意外退出（除非正在关停或已有新一代）。
        let supervisor = Arc::clone(self);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                match serde_json::from_str::<WireMessage>(trimmed) {
                    Ok(message) => {
                        let _ = supervisor.events.send(SidecarEvent {
                            generation,
                            message,
                        });
                    }
                    Err(error) => {
                        // 按字符截：协议行里有中文，按字节切会切在字符中间。
                        let head: String = trimmed.chars().take(160).collect();
                        log_sidecar(
                            &supervisor.log_path,
                            &format!("无法解析的协议行：{error}：{head}"),
                        );
                    }
                }
            }
            // 先摇铃再等锁：锁可能在等 ready 的调用方手里，而它正等着这个信号。
            exited.notify_one();
            if supervisor.shutting_down.load(Ordering::Relaxed) {
                return;
            }
            let mut guard = supervisor.running.lock().await;
            let is_current = guard.as_ref().map(|running| running.generation) == Some(generation);
            if !is_current {
                // 已经换了新一代（或关停中清理过），这次退出不用记。
                return;
            }
            let was_ready = supervisor.state() == SupervisorState::Ready;
            let _ = guard.take();
            drop(guard);
            if was_ready {
                supervisor.note_failure("sidecar 进程退出".to_string());
            } else {
                // 启动中途退出：ensure_started 那边已经在数失败，这里不重复记。
                log_sidecar(&supervisor.log_path, "sidecar 在启动阶段退出");
            }
        });

        // stderr：落日志文件，供排障（错误文案只从这里提炼，不含 Key）。
        let log_path = self.log_path.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                log_sidecar(&log_path, &line);
            }
        });
        Ok(())
    }

    /// 平台隔离点：子进程怎么起、给什么环境，都在这里。
    #[cfg(unix)]
    async fn spawn_child(&self) -> Result<Running, std::io::Error> {
        let mut command = Command::new(&self.binary);
        command
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        // 干净环境（P2A「五」）：不继承主应用的环境变量，只给最小集合。
        command.env_clear();
        for key in ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR"] {
            if let Ok(value) = std::env::var(key) {
                command.env(key, value);
            }
        }
        command.env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
        let mut child = command.spawn()?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| std::io::Error::other("sidecar stdin 没有接管"))?;
        Ok(Running {
            child,
            stdin,
            generation: 0,
            exited: Arc::default(),
        })
    }

    #[cfg(windows)]
    async fn spawn_child(&self) -> Result<Running, std::io::Error> {
        Err(std::io::Error::other(
            "Windows 支持在三期，sidecar 只在 macOS 打包",
        ))
    }

    /// 给 sidecar 发一条消息；返回收件的子进程是第几代（调用方据此只认这一代的事件）。
    pub async fn send(&self, message: &OutgoingMessage) -> Result<u64, AgentError> {
        let mut guard = self.running.lock().await;
        let Some(running) = guard.as_mut() else {
            return Err(AgentError::sidecar("sidecar 没有在运行"));
        };
        let mut line = serde_json::to_string(message)
            .map_err(|e| AgentError::sidecar(format!("序列化协议消息失败：{e}")))?;
        line.push('\n');
        running
            .stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| AgentError::sidecar(format!("写 sidecar stdin 失败：{e}")))?;
        running
            .stdin
            .flush()
            .await
            .map_err(|e| AgentError::sidecar(format!("flush sidecar stdin 失败：{e}")))?;
        Ok(running.generation)
    }

    /// 放弃一轮之后的收尾（看门狗超时、取消后 sidecar 不收口）：进程里那一轮已经管不住了，
    /// 杀掉重起，不给下一轮留残余事件。这不是启动失败，不占退避额度；下一轮照常拉起。
    pub async fn restart(&self) {
        let mut guard = self.running.lock().await;
        if let Some(mut running) = guard.take() {
            let _ = running.child.start_kill();
            let _ = running.child.wait().await;
        }
        if !matches!(
            self.state(),
            SupervisorState::Degraded | SupervisorState::Backoff { .. }
        ) {
            self.set_state(SupervisorState::Stopped);
        }
    }

    /// 优雅退出：先发 shutdown，等 3 秒不等就杀。应用退出时调用。
    pub async fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::Relaxed);
        let _ = self.send(&OutgoingMessage::Shutdown).await;
        let mut guard = self.running.lock().await;
        if let Some(mut running) = guard.take() {
            // drop(running) 在块尾关掉 stdin，sidecar 那头读到 EOF 会自行退出。
            let wait = running.child.wait();
            if timeout(Duration::from_secs(3), wait).await.is_err() {
                let _ = running.child.start_kill();
            }
        }
        self.set_state(SupervisorState::Stopped);
    }
}

/// 往 sidecar 日志里追加一行（创建失败就丢弃——日志不是关键路径）。
fn log_sidecar(path: &std::path::Path, line: &str) {
    use std::io::Write;
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = writeln!(file, "{line}");
    }
}

/// 解析 sidecar 的版本表（状态显示用）。
pub fn versions_of(message: &WireMessage) -> Option<&HashMap<String, String>> {
    match message {
        WireMessage::Ready { versions, .. } | WireMessage::SelftestOk { versions } => {
            Some(versions)
        }
        _ => None,
    }
}

/// 测试用的 sidecar 桩：`/bin/sh` 脚本按行协议应答，不依赖 100 MB 的真产物。
#[cfg(all(test, unix))]
pub(crate) mod test_support {
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::Duration;

    use super::{RestartPolicy, Supervisor};

    /// 桩的应答方式。
    #[derive(Debug, Clone, Copy)]
    pub enum Stub {
        /// 正常一轮：思考增量 → text_start → 正文增量 → message_end → turn_end → turn_done。
        Answer,
        /// 只发起步的记账事件（agent_start / turn_start），然后一个事件都不发——像一条卡死的连接。
        Silent,
        /// 发半句正文后等取消，收到 cancel 才回 turn_done(aborted)。
        Cancellable,
        /// 发半句正文后进程直接退出（运行中被杀）。
        Dying,
        /// 发半句正文后无视取消（取消也收不了口）。
        Stubborn,
        /// 先压缩（停顿 0.6 s）再回答。
        Compacting,
        /// 先调一次工具（tool_execution_start / end）再回答（二期 D5 的卡片与落库）。
        Tooling,
        /// 工具开始后停 0.9 秒才回（比测试里的空闲看门狗长）：验证工具执行期间
        /// 空闲看门狗停表（二期 E：ask_user / import 都可能慢）。
        SlowTool,
        /// pi 报错：message_end(stopReason=error) → turn_done(stop=error)。
        Failing,
        /// 像一个不支持图片的模型（三期 R5-A/A3）：turn 消息里带了图片（本轮的或历史里的）
        /// 就报「image … not supported」，不带图照常回答——验证「去掉图再问一次」。
        ImageBlind,
    }

    /// 脚本里的一行：把一条协议消息原样打到 stdout。
    fn emit(json: &str) -> String {
        format!("printf '%s\\n' '{json}'\n")
    }

    /// turn 消息里的 id（serde 按字段顺序输出，id 紧跟在 type 后面）。
    const TAKE_ID: &str =
        r#"id=$(printf '%s' "$line" | sed -E 's/^[{]"type":"[a-z]+","id":"([^"]+)".*$/\1/')"#;

    /// turn_done：回显 id，正文「半句」。
    fn done(stop: &str) -> String {
        format!(
            "printf '{{\"type\":\"turn_done\",\"id\":\"%s\",\"stop\":\"{stop}\",\
             \"content\":\"半句\",\"contextTokens\":12,\"baselineMessageCount\":2}}\\n' \"$id\"\n"
        )
    }

    const DELTA: &str =
        r#"{"type":"pi","event":{"type":"message_update","inner":"text_delta","delta":"半句"}}"#;

    /// 真 sidecar 在发请求之前就会发的记账事件（蒸馏后的 agent_start / turn_start）。
    const BOOKKEEPING: &str = concat!(
        r#"printf '%s\n' '{"type":"pi","event":{"type":"agent_start"}}'"#,
        "\n",
        r#"printf '%s\n' '{"type":"pi","event":{"type":"turn_start"}}'"#,
        "\n",
    );

    /// 正常一轮的事件（记账事件之后到 turn_done）。
    fn answer_events() -> String {
        [
            emit(r#"{"type":"pi","event":{"type":"message_update","inner":"thinking_delta","delta":"想一想"}}"#),
            emit(r#"{"type":"pi","event":{"type":"message_update","inner":"text_start"}}"#),
            emit(DELTA),
            emit(r#"{"type":"pi","event":{"type":"message_end","stopReason":"stop","model":"stub-model","usage":{"input":10,"output":2}}}"#),
            emit(r#"{"type":"pi","event":{"type":"turn_end","stopReason":"stop","model":"stub-model"}}"#),
            done("stop"),
        ]
        .concat()
    }

    /// 模型层报错的一轮：message_end(stopReason=error) → turn_done(stop=error)。
    fn failure_events(error_json: &str) -> String {
        [
            emit(&format!(
                r#"{{"type":"pi","event":{{"type":"message_end","stopReason":"error","errorMessage":{error_json}}}}}"#
            )),
            format!(
                "printf '%s\\n' '{{\"type\":\"turn_done\",\"id\":\"'$id'\",\"stop\":\"error\",\"error\":{error_json}}}'\n"
            ),
        ]
        .concat()
    }

    /// 把桩写成可执行文件，返回路径。
    pub fn stub(dir: &Path, kind: Stub) -> PathBuf {
        write_stub(dir, kind, "401 Unauthorized")
    }

    /// 报错的桩，报错文案自定（验证 Key 打码之类）。
    pub fn failing_with(dir: &Path, error: &str) -> PathBuf {
        write_stub(dir, Stub::Failing, error)
    }

    fn write_stub(dir: &Path, kind: Stub, error: &str) -> PathBuf {
        let error_json = serde_json::to_string(error).expect("报错文案序列化");
        let body = match kind {
            Stub::Answer => format!("{TAKE_ID}\n{BOOKKEEPING}{}", answer_events()),
            Stub::Silent => format!("{TAKE_ID}\n{BOOKKEEPING}sleep 60\n"),
            Stub::Cancellable => format!("{TAKE_ID}\n{}\nIFS= read -r cancel\n{}", emit(DELTA), done("aborted")),
            Stub::Dying => format!("{TAKE_ID}\n{}\nexit 0\n", emit(DELTA)),
            Stub::Stubborn => format!("{TAKE_ID}\n{}\nsleep 60\n", emit(DELTA)),
            Stub::Compacting => [
                format!("{TAKE_ID}\n"),
                emit(r#"{"type":"compacting","on":true}"#),
                "sleep 0.6\n".to_string(),
                emit(r#"{"type":"compacting","on":false}"#),
                emit(r#"{"type":"compaction","summary":"机器摘要","coveredCount":2}"#),
                emit(DELTA),
                done("stop"),
            ]
            .concat(),
            Stub::Tooling => [
                format!("{TAKE_ID}\n{BOOKKEEPING}"),
                emit(r#"{"type":"pi","event":{"type":"tool_execution_start","toolCallId":"tc_1","toolName":"search_library","args":{"query":"注意力","limit":5}}}"#),
                emit(r#"{"type":"pi","event":{"type":"tool_execution_end","toolCallId":"tc_1","toolName":"search_library","isError":false,"durationMs":40,"headline":"检索「注意力」命中 1 篇：","excerpt":"检索「注意力」命中 1 篇：\n1. 《Deep Residual Learning for Image Recognition》（id=2，第 5 页笔记）：残差连接和「注意力」的对比"}}"#),
                emit(r#"{"type":"pi","event":{"type":"message_update","inner":"text_start"}}"#),
                emit(DELTA),
                emit(r#"{"type":"pi","event":{"type":"message_end","stopReason":"stop","model":"stub-model","usage":{"input":10,"output":2}}}"#),
                emit(r#"{"type":"pi","event":{"type":"turn_end","stopReason":"stop","model":"stub-model"}}"#),
                done("stop"),
            ]
            .concat(),
            Stub::SlowTool => [
                format!("{TAKE_ID}\n{BOOKKEEPING}"),
                emit(r#"{"type":"pi","event":{"type":"tool_execution_start","toolCallId":"tc_slow","toolName":"ask_user","args":{"question":"检索方向用哪个？"}}}"#),
                "sleep 0.9\n".to_string(),
                emit(r#"{"type":"pi","event":{"type":"tool_execution_end","toolCallId":"tc_slow","toolName":"ask_user","isError":false,"durationMs":910,"headline":"读者的回答：用 Transformer","excerpt":"读者的回答：用 Transformer"}}"#),
                emit(r#"{"type":"pi","event":{"type":"message_update","inner":"text_start"}}"#),
                emit(DELTA),
                emit(r#"{"type":"pi","event":{"type":"message_end","stopReason":"stop","model":"stub-model","usage":{"input":10,"output":2}}}"#),
                emit(r#"{"type":"pi","event":{"type":"turn_end","stopReason":"stop","model":"stub-model"}}"#),
                done("stop"),
            ]
            .concat(),
            Stub::Failing => format!("{TAKE_ID}\n{}", failure_events(&error_json)),
            // turn 消息里出现非空的 images（本轮的或历史里的）就报不支持图片；没有照常回答。
            Stub::ImageBlind => format!(
                "{TAKE_ID}\ncase \"$line\" in\n  *'\"images\":[{{\"'*) {}\n  ;;\n  *) {BOOKKEEPING}{}\n  ;;\nesac\n",
                failure_events(r#""image content is not supported by this model""#),
                answer_events(),
            ),
        };
        let script = format!(
            "#!/bin/sh\n{}\nwhile IFS= read -r line; do\n  case \"$line\" in *'\"shutdown\"'*) exit 0;; esac\n{}done\n",
            emit(r#"{"type":"ready","pid":1,"versions":{"node":"stub"}}"#),
            body,
        );
        let path = dir.join(format!("pi-agent-stub-{:?}-{}", kind, error.len()));
        std::fs::write(&path, script).expect("写桩脚本");
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("执行位");
        path
    }

    /// 退避期很短的监督器（20 ms 起），测试不用等真实的 1 s / 2 s。
    pub fn supervisor(binary: PathBuf, dir: &Path) -> Arc<Supervisor> {
        Supervisor::with_policy(
            binary,
            dir.join("sidecar.log"),
            RestartPolicy {
                max_failures: 3,
                base_delay: Duration::from_millis(20),
            },
        )
    }

    /// 轮询到条件成立为止（上限 5 s），不成立就 panic 并带上说明。
    pub async fn wait_for(what: &str, mut condition: impl FnMut() -> bool) {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !condition() {
            assert!(std::time::Instant::now() < deadline, "等不到：{what}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::test_support::{Stub, stub, supervisor, wait_for};
    use super::*;
    use crate::agent::backend::FailureKind;

    fn tempdir() -> tempfile::TempDir {
        tempfile::tempdir().expect("tempdir")
    }

    #[test]
    fn restart_policy_exponential_then_degraded() {
        let policy = RestartPolicy::default();
        assert!(matches!(
            policy.on_failure(1),
            SupervisorState::Backoff { .. }
        ));
        assert!(matches!(
            policy.on_failure(2),
            SupervisorState::Backoff { .. }
        ));
        assert_eq!(policy.on_failure(3), SupervisorState::Degraded);
        assert_eq!(policy.on_failure(9), SupervisorState::Degraded);
    }

    /// 可执行文件不在：重试没有意义，一次就转降级。
    #[tokio::test]
    async fn missing_binary_goes_straight_to_degraded() {
        let dir = tempdir();
        let supervisor = supervisor(dir.path().join("missing-pi-agent"), dir.path());
        assert!(!supervisor.binary_exists());
        let error = supervisor
            .ensure_started()
            .await
            .expect_err("没有可执行文件应失败");
        assert_eq!(error.kind, FailureKind::Sidecar);
        assert!(error.message.contains("没有找到 sidecar 程序"), "{error:?}");
        assert_eq!(supervisor.state(), SupervisorState::Degraded);
        assert_eq!(supervisor.failure_count(), 3);
        // 降级后的冷却期内直接报错，不再尝试。
        let error = supervisor
            .ensure_started()
            .await
            .expect_err("冷却期内应直接报错");
        assert_eq!(error.kind, FailureKind::Sidecar);
        // 文件不在就说文件不在，不说是「连续启动失败」。
        assert!(error.message.contains("没有找到 sidecar 程序"), "{error:?}");
        assert_eq!(supervisor.failure_count(), 3);
        // 复位后可以再试（再失败会重新记满）。
        supervisor.reset();
        assert_eq!(supervisor.state(), SupervisorState::Stopped);
        assert!(supervisor.ensure_started().await.is_err());
        assert_eq!(supervisor.failure_count(), 3);
    }

    /// 进程反复起不来（起来就退）：按指数退避重试，第 3 次失败转降级。
    #[tokio::test]
    async fn crashing_process_backs_off_then_degrades() {
        let dir = tempdir();
        let path = dir.path().join("crasher");
        std::fs::write(&path, "#!/bin/sh\nexit 1\n").expect("写桩");
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("执行位");
        let supervisor = supervisor(path, dir.path());
        assert!(supervisor.ensure_started().await.is_err());
        assert_eq!(supervisor.failure_count(), 1);
        wait_for("连续失败后降级", || {
            supervisor.state() == SupervisorState::Degraded
        })
        .await;
        assert!(supervisor.failure_count() >= 3);
    }

    /// 状态机的主路径：桩报 ready → 发 turn → 收到事件与 turn_done → 优雅退出。
    #[tokio::test]
    async fn stub_sidecar_ready_send_receive() {
        let dir = tempdir();
        let supervisor = supervisor(stub(dir.path(), Stub::Answer), dir.path());
        let mut state = supervisor.watch_state();
        let mut rx = supervisor.subscribe();
        supervisor.ensure_started().await.expect("桩应该能起来");
        assert_eq!(supervisor.status_label(), "ready");
        assert!(supervisor.binary_exists());
        // 订阅早于启动：先收到 ready，再是轮次事件；事件带代号。
        assert!(matches!(
            rx.recv().await.expect("ready"),
            SidecarEvent {
                generation: 1,
                message: WireMessage::Ready { .. }
            }
        ));
        assert!(matches!(state.changed().await, Ok(())));
        assert_eq!(*state.borrow(), SupervisorState::Ready);

        let generation = supervisor
            .send(&OutgoingMessage::Turn(Box::new(turn_wire("t1"))))
            .await
            .expect("发送");
        assert_eq!(generation, 1);

        assert!(matches!(
            rx.recv().await.expect("pi 事件"),
            SidecarEvent {
                generation: 1,
                message: WireMessage::Pi { .. }
            }
        ));
        loop {
            match rx.recv().await.expect("turn_done") {
                SidecarEvent {
                    message:
                        WireMessage::TurnDone {
                            stop,
                            content,
                            context_tokens,
                            ..
                        },
                    ..
                } => {
                    assert_eq!(stop, "stop");
                    assert_eq!(content, "半句");
                    assert_eq!(context_tokens, Some(12));
                    break;
                }
                SidecarEvent {
                    message: WireMessage::Pi { .. },
                    ..
                } => {}
                other => panic!("不该有别的消息，得到 {other:?}"),
            }
        }

        supervisor.shutdown().await;
        assert_eq!(supervisor.status_label(), "stopped");
        assert_eq!(*state.borrow_and_update(), SupervisorState::Stopped);
    }

    /// 运行中被外力杀掉（kill -9）：记一次失败、进退避，后台自动重起一代新的。
    #[tokio::test]
    async fn killed_process_is_restarted_with_a_new_generation() {
        let dir = tempdir();
        let supervisor = supervisor(stub(dir.path(), Stub::Answer), dir.path());
        let mut rx = supervisor.subscribe();
        supervisor.ensure_started().await.expect("起桩");
        assert!(matches!(
            rx.recv().await.expect("ready"),
            SidecarEvent {
                generation: 1,
                message: WireMessage::Ready { .. }
            }
        ));
        let pid = supervisor.pid().expect("pid");
        let status = std::process::Command::new("/bin/kill")
            .args(["-9", &pid.to_string()])
            .status()
            .expect("kill");
        assert!(status.success());

        wait_for("自动重起", || {
            supervisor.state() == SupervisorState::Ready && supervisor.pid() != Some(pid)
        })
        .await;
        // 新一代的 ready 带新代号：事件不会串代。
        assert!(matches!(
            rx.recv().await.expect("新一代的 ready"),
            SidecarEvent {
                generation: 2,
                message: WireMessage::Ready { .. }
            }
        ));
        assert_eq!(supervisor.failure_count(), 0, "重起成功后失败数清零");
        assert_eq!(
            supervisor
                .send(&OutgoingMessage::Shutdown)
                .await
                .expect("发给新的一代"),
            2
        );
        supervisor.shutdown().await;
    }

    /// 放弃一轮后的重起：进程被杀、失败数不变、下一轮照常拉起新的一代。
    #[tokio::test]
    async fn restart_replaces_the_process_without_counting_a_failure() {
        let dir = tempdir();
        let supervisor = supervisor(stub(dir.path(), Stub::Answer), dir.path());
        let mut rx = supervisor.subscribe();
        supervisor.ensure_started().await.expect("起桩");
        rx.recv().await.expect("ready");

        supervisor.restart().await;
        assert_eq!(supervisor.state(), SupervisorState::Stopped);
        assert_eq!(supervisor.failure_count(), 0);
        // 旧进程确实没了：再发会报「没有在运行」。
        assert!(supervisor.send(&OutgoingMessage::Shutdown).await.is_err());

        supervisor.ensure_started().await.expect("重起");
        assert_eq!(supervisor.failure_count(), 0);
        assert!(matches!(
            rx.recv().await.expect("新一代的 ready"),
            SidecarEvent {
                generation: 2,
                message: WireMessage::Ready { .. }
            }
        ));
        assert_eq!(
            supervisor
                .send(&OutgoingMessage::Shutdown)
                .await
                .expect("发送"),
            2
        );
        supervisor.shutdown().await;
    }

    /// 进程中途退出：状态 watch 通知得到，退避后自动重起，下一条消息发给新的一代。
    #[tokio::test]
    async fn unexpected_exit_is_published_on_the_state_watch() {
        let dir = tempdir();
        let supervisor = supervisor(stub(dir.path(), Stub::Dying), dir.path());
        let mut state = supervisor.watch_state();
        supervisor.ensure_started().await.expect("起桩");
        assert_eq!(*state.borrow_and_update(), SupervisorState::Ready);
        assert_eq!(
            supervisor
                .send(&OutgoingMessage::Turn(Box::new(turn_wire("t1"))))
                .await
                .expect("发送"),
            1
        );
        // 桩发完半句就退出 → 记一次失败进退避 → 到点自动重起。
        state.changed().await.expect("状态变化");
        assert_eq!(supervisor.failure_count(), 1);
        wait_for("自动重起", || {
            supervisor.state() == SupervisorState::Ready
        })
        .await;
        assert_eq!(supervisor.failure_count(), 0);
        assert_eq!(
            supervisor
                .send(&OutgoingMessage::Shutdown)
                .await
                .expect("发给新的一代"),
            2
        );
        supervisor.shutdown().await;
    }

    fn turn_wire(id: &str) -> TurnWire {
        TurnWire {
            id: id.into(),
            provider: ProviderWire {
                base_url: "http://x/v1".into(),
                api_key: Some("k".into()),
                model: "m".into(),
                provider_type: Some("splash".into()),
                context_window: Some(131072),
                max_tokens: Some(8192),
            },
            system_prompt: "sys".into(),
            messages: vec![HistoryWire {
                role: "user".into(),
                content: "hi".into(),
                images: Vec::new(),
            }],
            compaction: CompactionWire {
                summary: Some("s".into()),
                covered_count: 3,
                baseline_tokens: 100,
                baseline_message_count: 5,
            },
            text: "问".into(),
            images: Vec::new(),
            session_ref: String::new(),
            bridge_runtime: None,
            skill_root: None,
        }
    }

    /// 协议消息与 sidecar 侧的字段名要对上（camelCase）；Debug 不泄露 Key。
    #[test]
    fn outgoing_message_field_names() {
        let message = OutgoingMessage::Turn(Box::new(turn_wire("t9")));
        let json = serde_json::to_value(&message).expect("序列化");
        assert_eq!(json["type"], "turn");
        assert_eq!(json["id"], "t9");
        assert_eq!(json["provider"]["baseUrl"], "http://x/v1");
        assert_eq!(json["provider"]["contextWindow"], 131072);
        assert_eq!(json["systemPrompt"], "sys");
        assert_eq!(json["messages"][0]["role"], "user");
        assert_eq!(json["compaction"]["coveredCount"], 3);
        assert_eq!(json["compaction"]["baselineMessageCount"], 5);
        assert_eq!(json["text"], "问");
        assert!(json.get("skillRoot").is_none());
        // wire 上没有思考开关（见 TurnWire 的说明）。
        assert!(json.get("thinking").is_none());

        let debug = format!("{:?}", turn_wire("t9").provider);
        assert!(debug.contains("api_key: Some(\"set\")"), "{debug}");
        assert!(!debug.contains("\"k\""), "Debug 泄露了 Key：{debug}");
    }

    /// 三期 R5-A/A3：图片随 turn（本轮）与历史消息走 wire，字段 camelCase（mimeType / data，
    /// 与 sidecar 的 pi-agent.mjs 对上）；没有图片的历史消息不带 images 字段；Debug 不带 base64。
    #[test]
    fn images_travel_on_the_wire_in_camel_case() {
        let image = ChatImage {
            mime_type: "image/png".into(),
            data: "QUJD".into(),
        };
        let mut wire = turn_wire("t10");
        wire.images = vec![image.clone()];
        wire.messages.push(HistoryWire {
            role: "user".into(),
            content: "看图".into(),
            images: vec![image.clone()],
        });
        let json = serde_json::to_value(OutgoingMessage::Turn(Box::new(wire))).expect("序列化");
        assert_eq!(
            json["images"],
            serde_json::json!([{ "mimeType": "image/png", "data": "QUJD" }])
        );
        assert_eq!(
            json["messages"][1],
            serde_json::json!({
                "role": "user",
                "content": "看图",
                "images": [{ "mimeType": "image/png", "data": "QUJD" }]
            })
        );
        // 没有图片的消息：wire 上没有 images 这个键（sidecar 那边按缺省值读）。
        assert!(json["messages"][0].get("images").is_none());
        // 不带图片的 turn：images 是空数组（sidecar 的 turn.images ?? []）。
        let plain = serde_json::to_value(OutgoingMessage::Turn(Box::new(turn_wire("t11"))))
            .expect("序列化");
        assert_eq!(plain["images"], serde_json::json!([]));

        let debug = format!("{image:?}");
        assert!(
            debug.contains("image/png") && debug.contains("data_chars: 4"),
            "{debug}"
        );
        assert!(!debug.contains("QUJD"), "Debug 带出了 base64：{debug}");
    }

    /// 入站消息解析（sidecar 发来的形态）。
    #[test]
    fn incoming_message_parsing() {
        let ready: WireMessage =
            serde_json::from_str(r#"{"type":"ready","pid":42,"versions":{"node":"v26"}}"#)
                .expect("ready");
        assert_eq!(
            ready,
            WireMessage::Ready {
                pid: 42,
                versions: HashMap::from([("node".to_string(), "v26".to_string())]),
            }
        );
        let compaction: WireMessage =
            serde_json::from_str(r#"{"type":"compaction","summary":"摘要","coveredCount":6}"#)
                .expect("compaction");
        assert!(
            matches!(compaction, WireMessage::Compaction { ref summary, covered_count } if summary == "摘要" && covered_count == 6)
        );
        let turn_done: WireMessage = serde_json::from_str(
            r#"{"type":"turn_done","id":"t1","stop":"stop","content":"答","reasoning":"","model":"m","contextTokens":297,"baselineMessageCount":2}"#,
        )
        .expect("turn_done");
        assert!(
            matches!(turn_done, WireMessage::TurnDone { ref id, stop, .. } if id == "t1" && stop == "stop")
        );
    }
}
