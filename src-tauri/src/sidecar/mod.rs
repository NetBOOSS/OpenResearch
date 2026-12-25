//! pi sidecar 的启动与监督（B1）：spawn、就绪握手、指数退避重启（3 次转降级）、优雅退出。
//!
//! 平台隔离：子进程的构造集中在 [`Supervisor::spawn_child`]，Windows 留三期。
//! 环境从简（P2A 报告「五」的教训：从终端起进程会把整套终端环境带进去，会掩盖问题），
//! 只给 HOME / USER / LOGNAME / SHELL / TMPDIR 和系统 PATH。
//!
//! 事件经 tokio broadcast 分发：进行中的轮次订阅它（[`crate::agent`]），状态显示走
//! [`Supervisor::status_label`]。同一时刻只有一个子进程：每次 spawn 记一代号，
//! 旧进程的读取任务只清理属于自己的那一代。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex as AsyncMutex, MutexGuard as AsyncMutexGuard, broadcast};
use tokio::time::timeout;

use crate::agent::backend::AgentError;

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
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnWire {
    pub id: String,
    pub provider: ProviderWire,
    pub system_prompt: String,
    pub messages: Vec<HistoryWire>,
    pub compaction: CompactionWire,
    pub text: String,
    /// "on" | "off"（关思考 = 一期的「快速回答」）。
    pub thinking: String,
}

/// 端点配置（来自 model_providers）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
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

/// 全量历史里的一条（role = user | assistant）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryWire {
    pub role: String,
    pub content: String,
}

/// 应用持久化的压缩状态（agent_session_state 表），每轮随 turn 传回。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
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
#[derive(Debug, Clone, PartialEq)]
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

/// 子进程的运行句柄（stdin 归 Supervisor 持有，stdout/stderr 交给读取任务）。
struct Running {
    child: Child,
    stdin: ChildStdin,
    /// 第几代子进程：旧进程的读取任务据此只清理自己那一代。
    generation: u64,
}

/// pi sidecar 监督器。用 `Arc<Supervisor>` 共享。
pub struct Supervisor {
    binary: PathBuf,
    log_path: PathBuf,
    running: AsyncMutex<Option<Running>>,
    state: Mutex<SupervisorState>,
    failures: AtomicU32,
    generation: AtomicU64,
    shutting_down: AtomicBool,
    events: broadcast::Sender<WireMessage>,
    policy: RestartPolicy,
}

impl Supervisor {
    pub fn new(binary: PathBuf, log_path: PathBuf) -> Arc<Self> {
        Self::with_policy(binary, log_path, RestartPolicy::default())
    }

    /// 测试用：可注入退避参数。
    pub fn with_policy(binary: PathBuf, log_path: PathBuf, policy: RestartPolicy) -> Arc<Self> {
        let (events, _) = broadcast::channel(EVENT_BUFFER);
        Arc::new(Supervisor {
            binary,
            log_path,
            running: AsyncMutex::new(None),
            state: Mutex::new(SupervisorState::Stopped),
            failures: AtomicU32::new(0),
            generation: AtomicU64::new(0),
            shutting_down: AtomicBool::new(false),
            events,
            policy,
        })
    }

    /// 订阅 sidecar 事件（先订阅再 spawn，才不会漏掉 ready）。
    pub fn subscribe(&self) -> broadcast::Receiver<WireMessage> {
        self.events.subscribe()
    }

    pub fn state(&self) -> SupervisorState {
        self.state.lock().expect("supervisor state lock").clone()
    }

    /// 前端状态显示用。
    pub fn status_label(&self) -> &'static str {
        self.state().label()
    }

    /// 累计失败次数（状态显示 / 测试）。
    pub fn failure_count(&self) -> u32 {
        self.failures.load(Ordering::Relaxed)
    }

    /// 降级之后的复位：清零失败数、回到 Stopped，允许再次拉起。
    pub fn reset(&self) {
        self.failures.store(0, Ordering::Relaxed);
        *self.state.lock().expect("supervisor state lock") = SupervisorState::Stopped;
    }

    fn set_state(&self, state: SupervisorState) {
        *self.state.lock().expect("supervisor state lock") = state;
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
                return Err(AgentError::sidecar("pi sidecar 已降级（连续启动失败）"));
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
                let wait = async {
                    loop {
                        match ready_rx.recv().await {
                            Ok(WireMessage::Ready { .. }) => return Ok(()),
                            Ok(WireMessage::Fatal { message }) => return Err(message),
                            Ok(_) => continue,
                            Err(broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(broadcast::error::RecvError::Closed) => {
                                return Err("sidecar 事件通道关闭".to_string());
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
                self.fail_after(&mut guard, format!("拉起 sidecar 失败：{message}"));
                Err(AgentError::sidecar(format!("拉起 sidecar 失败：{message}")))
            }
        }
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
        self.set_state(next.clone());
        if matches!(next, SupervisorState::Degraded) {
            // 降级：不再自动重启，等 reset() 或应用重启。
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
                        let _ = supervisor.events.send(message);
                    }
                    Err(error) => {
                        let head = &trimmed[..trimmed.len().min(160)];
                        log_sidecar(
                            &supervisor.log_path,
                            &format!("无法解析的协议行：{error}：{head}"),
                        );
                    }
                }
            }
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
        })
    }

    #[cfg(windows)]
    async fn spawn_child(&self) -> Result<Running, std::io::Error> {
        Err(std::io::Error::other(
            "Windows 支持在三期，sidecar 只在 macOS 打包",
        ))
    }

    /// 给 sidecar 发一条消息。
    pub async fn send(&self, message: &OutgoingMessage) -> Result<(), AgentError> {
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
            .map_err(|e| AgentError::sidecar(format!("flush sidecar stdin 失败：{e}")))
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::backend::FailureKind;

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

    fn temp_supervisor() -> Arc<Supervisor> {
        let dir = tempfile::tempdir().expect("tempdir");
        let dir = dir.keep();
        Supervisor::with_policy(
            dir.join("missing-pi-agent"),
            dir.join("sidecar.log"),
            RestartPolicy {
                max_failures: 3,
                base_delay: Duration::from_millis(20),
            },
        )
    }

    #[tokio::test]
    async fn missing_binary_counts_failures_until_degraded() {
        let supervisor = temp_supervisor();
        // 第一次失败立即发生；之后每过退避期（20ms、40ms）由后台重试再失败。
        assert!(supervisor.ensure_started().await.is_err(), "第 1 次应失败");
        let deadline = Instant::now() + Duration::from_secs(5);
        while supervisor.state() != SupervisorState::Degraded && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(supervisor.state(), SupervisorState::Degraded);
        assert!(supervisor.failure_count() >= 3);
        // 降级后立即报错，不再尝试。
        let error = supervisor
            .ensure_started()
            .await
            .expect_err("降级后应直接报错");
        assert_eq!(error.kind, FailureKind::Sidecar);
        // 复位后可以再试（再失败会重新计，后台重试还会继续累加，只看下限）。
        supervisor.reset();
        assert_eq!(supervisor.state(), SupervisorState::Stopped);
        assert!(supervisor.ensure_started().await.is_err());
        assert!(supervisor.failure_count() >= 1);
    }

    /// 用一个 shell 桩当 sidecar：报 ready，然后对每条输入回一个 pi 事件 + turn_done。
    #[tokio::test]
    async fn stub_sidecar_ready_send_receive() {
        let dir = tempfile::tempdir().expect("tempdir");
        let stub = dir.path().join("pi-agent-stub");
        std::fs::write(
            &stub,
            concat!(
                "#!/bin/sh\n",
                "printf '%s\\n' '{\"type\":\"ready\",\"pid\":1,\"versions\":{\"node\":\"stub\"}}'\n",
                "while IFS= read -r line; do\n",
                "  printf '%s\\n' '{\"type\":\"pi\",\"event\":{\"type\":\"message_update\",\"inner\":\"text_delta\",\"delta\":\"你好\"}}'\n",
                "  printf '%s\\n' '{\"type\":\"turn_done\",\"id\":\"t1\",\"stop\":\"stop\",\"content\":\"你好\",\"contextTokens\":10,\"baselineMessageCount\":2}'\n",
                "done\n",
            ),
        )
        .expect("写桩脚本");
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).expect("执行位");

        let supervisor = Supervisor::new(stub, dir.path().join("sidecar.log"));
        let mut rx = supervisor.subscribe();
        supervisor.ensure_started().await.expect("桩应该能起来");
        assert_eq!(supervisor.status_label(), "ready");
        // 订阅早于启动：先收到 ready，再是轮次事件。
        assert!(matches!(
            rx.recv().await.expect("ready"),
            WireMessage::Ready { .. }
        ));

        supervisor
            .send(&OutgoingMessage::Turn(Box::new(TurnWire {
                id: "t1".into(),
                provider: ProviderWire {
                    base_url: "http://127.0.0.1:9/v1".into(),
                    api_key: None,
                    model: "m".into(),
                    provider_type: None,
                    context_window: None,
                    max_tokens: None,
                },
                system_prompt: "s".into(),
                messages: vec![],
                compaction: CompactionWire::default(),
                text: "你好".into(),
                thinking: "on".into(),
            })))
            .await
            .expect("发送");

        assert!(matches!(
            rx.recv().await.expect("pi 事件"),
            WireMessage::Pi { .. }
        ));
        match rx.recv().await.expect("turn_done") {
            WireMessage::TurnDone {
                stop,
                content,
                context_tokens,
                ..
            } => {
                assert_eq!(stop, "stop");
                assert_eq!(content, "你好");
                assert_eq!(context_tokens, Some(10));
            }
            other => panic!("应是 turn_done，得到 {other:?}"),
        }

        supervisor.shutdown().await;
        assert_eq!(supervisor.status_label(), "stopped");
    }

    /// 协议消息与 sidecar 侧的字段名要对上（camelCase）。
    #[test]
    fn outgoing_message_field_names() {
        let message = OutgoingMessage::Turn(Box::new(TurnWire {
            id: "t9".into(),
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
            }],
            compaction: CompactionWire {
                summary: Some("s".into()),
                covered_count: 3,
                baseline_tokens: 100,
                baseline_message_count: 5,
            },
            text: "问".into(),
            thinking: "off".into(),
        }));
        let json = serde_json::to_value(&message).expect("序列化");
        assert_eq!(json["type"], "turn");
        assert_eq!(json["provider"]["baseUrl"], "http://x/v1");
        assert_eq!(json["provider"]["contextWindow"], 131072);
        assert_eq!(json["systemPrompt"], "sys");
        assert_eq!(json["messages"][0]["role"], "user");
        assert_eq!(json["compaction"]["coveredCount"], 3);
        assert_eq!(json["compaction"]["baselineMessageCount"], 5);
        assert_eq!(json["thinking"], "off");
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
