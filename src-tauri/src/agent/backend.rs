//! 统一后端接口（设计 4.1）：前端只认一种事件流 [`AgentEvent`]，
//! pi / 直连（以及阶段 C 的 claude）都归一化到它，后端之间靠 [`AgentBackend`] 互换。

use std::future::Future;
use std::pin::Pin;

use serde::Serialize;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::llm::Endpoint;
use crate::sidecar::{CompactionWire, HistoryWire, ProviderWire};

/// 事件回调：后端只管往外推，不关心谁在收（Tauri Channel / 联调桥 / 测试）。
pub type EventSink<'a> = dyn Fn(AgentEvent) + Send + Sync + 'a;
/// 一轮的后端 future（trait 对象里装 async fn 的写法）。
pub type TurnFuture<'a> =
    Pin<Box<dyn Future<Output = Result<TurnOutcome, AgentError>> + Send + 'a>>;

/// 后端种类。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AgentKind {
    Pi,
    /// 可选外接的 Claude CLI（二期 C5）。
    Claude,
    Direct,
}

impl AgentKind {
    pub fn label(&self) -> &'static str {
        match self {
            AgentKind::Pi => "pi",
            AgentKind::Claude => "claude",
            AgentKind::Direct => "direct",
        }
    }
}

/// 一轮怎么结束的。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StopKind {
    /// 正常结束。
    Stop,
    /// 用户停止（保留已输出文本）。
    Aborted,
    /// 中途断流：已输出的文本保留，不自动重发。
    Interrupted,
    /// 出错，没有可保留的回答。
    Error,
}

impl StopKind {
    /// sidecar 的 `turn_done.stop` → 结束方式；不认识的值按出错处理。
    pub fn parse(value: &str) -> Self {
        match value {
            "stop" => StopKind::Stop,
            "aborted" => StopKind::Aborted,
            _ => StopKind::Error,
        }
    }
}

/// 失败分类（设计 4.6：认证 / 网络类错误走降级提示）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FailureKind {
    Auth,
    Network,
    Timeout,
    /// sidecar 起不来 / 崩溃 / 降级。
    Sidecar,
    Other,
}

impl FailureKind {
    pub fn label(&self) -> &'static str {
        match self {
            FailureKind::Auth => "auth",
            FailureKind::Network => "network",
            FailureKind::Timeout => "timeout",
            FailureKind::Sidecar => "sidecar",
            FailureKind::Other => "other",
        }
    }

    /// 给用户看的中文类别（降级提示里放在服务商的英文原话前面）。
    pub fn label_cn(&self) -> &'static str {
        match self {
            FailureKind::Auth => "鉴权失败",
            FailureKind::Network => "网络错误",
            FailureKind::Timeout => "超时",
            FailureKind::Sidecar => "科研助手不可用",
            FailureKind::Other => "出错",
        }
    }

    /// 从错误文案猜分类（pi / HTTP 的报错没有统一错误码，只能看词面）。
    pub fn from_message(message: &str) -> Self {
        let lower = message.to_ascii_lowercase();
        if lower.contains("401")
            || lower.contains("403")
            || lower.contains("unauthorized")
            || lower.contains("api key")
            || lower.contains("api_key")
            || lower.contains("forbidden")
            || lower.contains("鉴权")
            || lower.contains("认证")
        {
            FailureKind::Auth
        } else if lower.contains("timeout") || lower.contains("timed out") || lower.contains("超时")
        {
            FailureKind::Timeout
        } else if lower.contains("connect")
            || lower.contains("connection")
            || lower.contains("dns")
            || lower.contains("enotfound")
            || lower.contains("econnrefused")
            || lower.contains("network")
            || lower.contains("fetch failed")
            || lower.contains("网络")
        {
            FailureKind::Network
        } else {
            FailureKind::Other
        }
    }
}

/// 后端失败。
#[derive(Debug, Clone)]
pub struct AgentError {
    pub kind: FailureKind,
    pub message: String,
}

impl AgentError {
    pub fn new(kind: FailureKind, message: impl Into<String>) -> Self {
        AgentError {
            kind,
            message: message.into(),
        }
    }

    pub fn sidecar(message: impl Into<String>) -> Self {
        AgentError::new(FailureKind::Sidecar, message)
    }

    /// 按文案归类的失败（应用自己报的错：没配置模型、数据库忙……）。
    pub fn api(message: impl Into<String>) -> Self {
        let message = message.into();
        let kind = FailureKind::from_message(&message);
        AgentError::new(kind, message)
    }

    /// 直连模块（一期 `llm`）的错误：分类对齐，文案已经是给用户看的句子。
    pub fn from_llm(error: &crate::llm::LlmError) -> Self {
        use crate::llm::ErrorKind;
        let kind = match error.kind {
            ErrorKind::Network => FailureKind::Network,
            ErrorKind::Auth => FailureKind::Auth,
            ErrorKind::Timeout => FailureKind::Timeout,
            ErrorKind::NotConfigured | ErrorKind::RateLimited | ErrorKind::Api => {
                FailureKind::Other
            }
        };
        AgentError::new(kind, error.message.clone())
    }
}

impl serde::Serialize for AgentError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut state = serializer.serialize_struct("AgentError", 2)?;
        state.serialize_field("kind", self.kind.label())?;
        state.serialize_field("message", &self.message)?;
        state.end()
    }
}

impl std::fmt::Display for AgentError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

/// 归一化后的事件流（设计 4.1，加三条 B4 / B7 要用的：`Status` / `Model` / `Compaction`）。
///
/// 一轮**恰好一条**终止事件：`Done`（正常结束或用户停止）或 `Failed`（出错 / 中途断流）。
/// `Started` 由后端在轮次开始时发（带配置的模型名）；随后从 pi 的 `message.model` 读到的
/// 真实模型名经 `Model` 校正（B3：模型名不写死）。
/// 工具结果摘要（卡片展开后看的那段）最多多长。sidecar 已经截过一次，这里再兜一道。
pub(crate) const TOOL_DETAIL_CHARS: usize = 600;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AgentEvent {
    /// 一轮开始。
    Started {
        backend: String,
        session_ref: String,
        model: String,
    },
    /// 轮次状态：`starting`（拉起进程）/ `ready`（进程就绪，等首字）/ `answering`（首段正文，
    /// 以 text_start 为准）/ `compacting`（上下文压缩中）/ `stopping`（已请求停止）/
    /// `degraded`（pi 没能回答，这一轮改走直连；`reason` 说明原因）。
    Status {
        status: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// 正文增量。
    TextDelta {
        content: String,
    },
    /// 思考增量。
    ReasoningDelta {
        content: String,
    },
    ToolCall {
        id: String,
        name: String,
        summary: String,
        /// 工具的参数（E1/E2：前端拿 open_paper 的参数做跳转；展示与落库不用它）。
        #[serde(default)]
        args: Value,
    },
    ToolResult {
        id: String,
        name: String,
        ok: bool,
        /// 一句话结果（结果文本的首行）；没有时退回「工具名 · 耗时」。
        brief: String,
        /// 结果开头的一段（卡片展开后看的摘要，最多 [`TOOL_DETAIL_CHARS`] 个字符）；没有就空。
        detail: String,
    },
    /// 写工具的确认（阶段 E 起用）。
    PermissionRequest {
        id: String,
        tool: String,
        summary: String,
    },
    /// 用量（只在 message_end 发一次）。
    Usage {
        input: u64,
        output: u64,
    },
    /// 事件里读到的模型名。
    Model {
        name: String,
    },
    /// 上下文压缩发生了（B4 约束 2）：应用收到就落库，不往前端发。
    Compaction {
        summary: String,
        covered_count: u64,
    },
    Done {
        stop: StopKind,
    },
    Failed {
        kind: String,
        message: String,
    },
}

impl AgentEvent {
    pub fn status(status: &str, reason: Option<String>) -> Self {
        AgentEvent::Status {
            status: status.to_string(),
            reason,
        }
    }
}

/// 一轮的输入（应用侧组装；上下文拼装按后端走，见 [`crate::agent`]）。
#[derive(Debug, Clone)]
pub struct TurnInput {
    /// 会话（chat_sessions.id）；文献上下文从会话里取，工作台会话没有文献。
    pub session_id: i64,
    pub user_content: String,
    pub page_number: i64,
    pub page_text: String,
    /// 「补充全文」开着时的全文（直连轮注入用）。
    pub full_text: Option<String>,
    /// 「快速回答」：关思考。
    pub quick_answer: bool,
}

/// 一轮开始前应用备齐的材料（设计 7.3：拼装按后端走），各后端各取所需。
///
/// 不派生 `Debug`：两个端点字段里有明文 Key（降级轮要改直连超时，所以 `Clone`）。
#[derive(Clone)]
pub struct BackendTurn {
    /// 会话（chat_sessions.id）。
    pub session_id: i64,
    pub session_ref: String,
    /// 会话在 claude 那边的号（chat_sessions.agent_session_id）；没用过是 None。
    pub agent_session_id: Option<String>,
    /// Agent 后端的最小注入：文献元数据 + 当前页原文。
    pub agent_system_prompt: String,
    /// 直连轮的一期注入：当前页全文 + 「补充全文」节选。
    pub direct_system_prompt: String,
    /// 全量历史（pi 带全量、自己做压缩；直连只取最近 12 条；claude 只在新起会话的那一轮
    /// 带上最近 12 条，其余靠它自己的会话记忆）。
    pub history: Vec<HistoryWire>,
    /// 应用持久化的压缩状态（pi 用）。
    pub compaction: CompactionWire,
    /// 模型端点（pi 用）。
    pub provider: ProviderWire,
    /// 模型端点（直连用）。
    pub endpoint: Endpoint,
    /// 「快速回答」：关思考。只有直连做得到，见 [`crate::agent::AgentService::turn_inner`]。
    pub quick_answer: bool,
    /// 设置页手填的 Claude CLI 路径、登录 shell 探测的缓存（claude 用，见 [`crate::agent::claude`]）。
    pub claude_cli_path: Option<String>,
    pub claude_shell_cache: Option<String>,
    /// 模型配置里填的「最大输出」（token 数）：直连轮的 max_tokens。没填是 None——
    /// 请求里不带，用服务端默认值（二期 C6 之前的现状）。
    pub max_output_tokens: Option<u32>,
    /// 工具桥运行时文件的路径（二期 D）：pi 的 turn 消息带着它，claude 的 `--mcp-config`
    /// 引用它。没起桥是 None（那一轮没有工具）。
    pub bridge_runtime: Option<String>,
    /// 降级直连轮的读超时（D 的顺手项）：Agent 已经等过一次失败（pi 首包看门狗 60 秒），
    /// 直连兜底再按默认 120 秒等下去，黑洞端点的整轮要 180 秒；降级路径上收紧到 30 秒
    /// （只收紧「等下一块」的间隔，正常流式回答不受总时长限制）。
    /// None = 正常直连轮，用默认读超时。
    pub direct_read_timeout: Option<std::time::Duration>,
}

/// 一轮的权威结果（事件流之外，命令返回值里再给一份完整的）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TurnOutcome {
    pub stop: StopKind,
    pub content: String,
    pub reasoning: String,
    pub model: String,
    pub backend: String,
    /// 该轮是否从 Agent（pi / claude）降级到了直连。
    pub degraded: bool,
    pub usage: Option<TurnUsage>,
    /// 失败（出错 / 中途断流）时的原因。
    pub error: Option<String>,
    /// pi 轮结束时的服务商口径上下文 token（下一轮 baseline；直连为 None）。
    pub baseline_tokens: Option<u64>,
    /// baseline 对应的消息条数。
    pub baseline_message_count: Option<u64>,
    /// claude 轮读到的会话号（下次 `--resume` 用）；别的后端是 None。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TurnUsage {
    pub input: u64,
    pub output: u64,
}

/// 后端的统一接口：一轮 = 一次 `run_turn`。
///
/// 约定：正常结束、用户停止由后端发 `Done`；**失败不发终止事件**，以 `Err`（进程 / 看门狗 /
/// 协议层）或 `stop == Error` 的结果（模型层）交回。降级还是报错由
/// [`crate::agent::AgentService`] 定——它才知道这一轮有没有输出过、要不要改走直连。
pub trait AgentBackend: Send + Sync {
    fn kind(&self) -> AgentKind;

    fn run_turn<'a>(
        &'a self,
        turn: &'a BackendTurn,
        text: &'a str,
        cancel: &'a CancellationToken,
        on_event: &'a EventSink<'a>,
    ) -> TurnFuture<'a>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failure_kind_from_message() {
        assert_eq!(
            FailureKind::from_message("401 Unauthorized"),
            FailureKind::Auth
        );
        assert_eq!(
            FailureKind::from_message("Incorrect API key provided"),
            FailureKind::Auth
        );
        assert_eq!(
            FailureKind::from_message("connect ECONNREFUSED 127.0.0.1"),
            FailureKind::Network
        );
        assert_eq!(
            FailureKind::from_message("getaddrinfo ENOTFOUND api.x.com"),
            FailureKind::Network
        );
        assert_eq!(
            FailureKind::from_message("fetch failed"),
            FailureKind::Network
        );
        assert_eq!(
            FailureKind::from_message("request timed out"),
            FailureKind::Timeout
        );
        assert_eq!(
            FailureKind::from_message("上下文长度超限"),
            FailureKind::Other
        );
    }

    #[test]
    fn stop_kind_parses() {
        assert_eq!(StopKind::parse("stop"), StopKind::Stop);
        assert_eq!(StopKind::parse("aborted"), StopKind::Aborted);
        assert_eq!(StopKind::parse("error"), StopKind::Error);
        assert_eq!(StopKind::parse("length"), StopKind::Error);
        assert_eq!(StopKind::parse(""), StopKind::Error);
    }

    /// 事件是前端的契约：`type` 打头，字段 camelCase，没有的 `reason` 不出现。
    #[test]
    fn events_serialize_with_type_tag_and_camel_case() {
        let json = |event: &AgentEvent| serde_json::to_value(event).expect("序列化");
        assert_eq!(
            json(&AgentEvent::TextDelta {
                content: "你".into()
            }),
            serde_json::json!({ "type": "textDelta", "content": "你" })
        );
        assert_eq!(
            json(&AgentEvent::Status {
                status: "compacting".into(),
                reason: None
            }),
            serde_json::json!({ "type": "status", "status": "compacting" })
        );
        assert_eq!(
            json(&AgentEvent::Compaction {
                summary: "摘要".into(),
                covered_count: 4
            }),
            serde_json::json!({ "type": "compaction", "summary": "摘要", "coveredCount": 4 })
        );
        assert_eq!(
            json(&AgentEvent::Done {
                stop: StopKind::Aborted
            }),
            serde_json::json!({ "type": "done", "stop": "aborted" })
        );
        assert_eq!(
            json(&AgentEvent::Started {
                backend: "pi".into(),
                session_ref: "paper-1".into(),
                model: "m".into(),
            }),
            serde_json::json!({
                "type": "started", "backend": "pi", "sessionRef": "paper-1", "model": "m"
            })
        );
        assert_eq!(
            json(&AgentEvent::Usage {
                input: 10,
                output: 2
            }),
            serde_json::json!({ "type": "usage", "input": 10, "output": 2 })
        );
    }

    /// 命令失败时前端拿到 `{kind, message}`（与一期 LlmError 同形）。
    #[test]
    fn error_serializes_kind_and_message() {
        let error = AgentError::sidecar("pi sidecar 已降级");
        assert_eq!(
            serde_json::to_value(&error).expect("序列化"),
            serde_json::json!({ "kind": "sidecar", "message": "pi sidecar 已降级" })
        );
    }
}
