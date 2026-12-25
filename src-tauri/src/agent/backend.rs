//! 统一后端接口（设计 4.1）：前端只认一种事件流 [`AgentEvent`]，
//! pi / 直连（以及后续 claude）都归一化到它。

use serde::Serialize;

/// 后端种类。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AgentKind {
    Pi,
    Direct,
}

impl AgentKind {
    pub fn label(&self) -> &'static str {
        match self {
            AgentKind::Pi => "pi",
            AgentKind::Direct => "direct",
        }
    }
}

/// 一轮的结束方式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StopKind {
    /// 正常结束。
    Stop,
    /// 用户停止（保留已输出文本）。
    Aborted,
    /// 中途断流（保留已输出文本，不自动重发）。
    Interrupted,
    /// 出错。
    Error,
    /// 该轮已降级直连（由 [`crate::agent`] 另起一轮直连，本条只是状态标记）。
    Degraded,
}

impl StopKind {
    pub fn label(&self) -> &'static str {
        match self {
            StopKind::Stop => "stop",
            StopKind::Aborted => "aborted",
            StopKind::Interrupted => "interrupted",
            StopKind::Error => "error",
            StopKind::Degraded => "degraded",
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

    /// 从错误文案猜分类（pi / HTTP 的报错没有统一错误码，只能看词面）。
    pub fn from_message(message: &str) -> Self {
        let lower = message.to_ascii_lowercase();
        if lower.contains("401")
            || lower.contains("unauthorized")
            || lower.contains("api key")
            || lower.contains("鉴权")
            || lower.contains("认证")
        {
            FailureKind::Auth
        } else if lower.contains("timeout") || lower.contains("超时") {
            FailureKind::Timeout
        } else if lower.contains("connect")
            || lower.contains("connection")
            || lower.contains("dns")
            || lower.contains("network")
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

    pub fn api(message: impl Into<String>) -> Self {
        let message = message.into();
        let kind = FailureKind::from_message(&message);
        AgentError::new(kind, message)
    }
}

impl std::fmt::Display for AgentError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

/// 归一化后的事件流（设计 4.1，加两条 B7 要用的状态：`Status` / `Model`）。
///
/// `Started` 由后端在轮次开始时发（带配置的模型名）；`Model` 在事件里读到与上次
/// 不同的模型名时发（pi 的 `message.model`，B3：模型名不写死）。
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
    /// 状态：`starting` / `ready` / `answering`（首段正文，以 text_start 为准）/
    /// `compacting` / `degraded`。
    Status {
        status: String,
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
    },
    ToolResult {
        id: String,
        ok: bool,
        brief: String,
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
    /// 事件里读到的模型名变了。
    Model {
        name: String,
    },
    Done {
        stop: String,
    },
    Failed {
        kind: String,
        message: String,
    },
}

/// 一轮的输入（应用侧组装；上下文拼装按后端走，见 [`crate::agent`]）。
#[derive(Debug, Clone)]
pub struct TurnInput {
    /// 会话标识（B 阶段 = `paper-<id>`；持久化压缩状态用）。
    pub session_ref: String,
    pub paper_id: i64,
    pub user_content: String,
    pub page_number: i64,
    pub page_text: String,
    /// 「补充全文」开着时的全文（直连轮注入用）。
    pub full_text: Option<String>,
    /// 「快速回答」：关思考。
    pub quick_answer: bool,
}

/// 一轮的权威结果（事件流之外，命令返回值里再给一份完整的）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnOutcome {
    pub stop: String,
    pub content: String,
    pub reasoning: String,
    pub model: String,
    pub backend: String,
    /// 该轮是否从 pi 降级到了直连。
    pub degraded: bool,
    pub usage: Option<TurnUsage>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TurnUsage {
    pub input: u64,
    pub output: u64,
}
