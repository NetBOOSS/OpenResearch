//! 模型调用错误的分类与面向用户的可读文案。
//!
//! 分类固定为：网络（连不上）/ 鉴权 / 超时 / 限流 / 接口错误 / 未配置。
//! 所有对外文案都会经过 [`redact`]：万一服务商把 Key 回显在错误信息里，也不会原样显示。

use std::fmt;

use serde::Serialize;

/// 错误类别（前端据此选择图标/建议文案）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorKind {
    /// 还没有设为「当前使用」的模型配置
    NotConfigured,
    /// 连不上服务：DNS 失败、连接被拒、连接中断、TLS 握手失败
    Network,
    /// 401 / 403：Key 无效、无权限或未携带 Key
    Auth,
    /// 超时
    Timeout,
    /// 429：请求过于频繁或额度受限
    RateLimited,
    /// 其它非 2xx 响应，或响应内容不是预期格式
    Api,
}

impl ErrorKind {
    /// 类别的中文名。
    pub fn label(self) -> &'static str {
        match self {
            ErrorKind::NotConfigured => "未配置",
            ErrorKind::Network => "网络错误",
            ErrorKind::Auth => "鉴权失败",
            ErrorKind::Timeout => "请求超时",
            ErrorKind::RateLimited => "请求受限",
            ErrorKind::Api => "接口错误",
        }
    }
}

/// 模型调用错误。`message` 是给用户看的完整中文句子。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmError {
    pub kind: ErrorKind,
    pub message: String,
    /// HTTP 状态码（有响应时）
    pub status: Option<u16>,
}

impl LlmError {
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        LlmError {
            kind,
            message: message.into(),
            status: None,
        }
    }

    pub fn not_configured() -> Self {
        Self::new(
            ErrorKind::NotConfigured,
            "还没有「当前使用」的模型配置，请先在设置的「模型服务」里添加一份。",
        )
    }

    pub fn api(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Api, message)
    }
}

impl fmt::Display for LlmError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}：{}", self.kind.label(), self.message)
    }
}

impl std::error::Error for LlmError {}

/// 把 reqwest 的错误归类。`secret` 用于脱敏。
pub fn from_reqwest(error: &reqwest::Error, target: &str, secret: &str) -> LlmError {
    let kind = if error.is_timeout() {
        ErrorKind::Timeout
    } else if error.is_connect() || error.is_request() || error.is_body() {
        ErrorKind::Network
    } else {
        ErrorKind::Api
    };

    let cause = root_cause(error);
    let message = match kind {
        ErrorKind::Timeout => format!(
            "请求在限定时间内没有完成（{cause}）。本地模型首次加载较慢，稍后重试或调大超时。"
        ),
        // 连接是建立过的，只是响应没传完就断了：提示语与「连不上」区分开。
        ErrorKind::Network if error.is_body() => {
            format!("连接在响应完成前中断（{cause}）。请检查网络后重试。")
        }
        ErrorKind::Network => format!(
            "无法连接到 {target}（{cause}）。请确认服务已启动、BaseURL 正确，以及网络或代理可用。"
        ),
        _ => format!("请求未能完成（{cause}）。"),
    };
    LlmError {
        kind,
        message: redact(&message, secret),
        status: None,
    }
}

/// 按 HTTP 状态码归类，并尽量带上服务商返回的错误说明。
pub fn from_status(status: u16, body: &str, secret: &str) -> LlmError {
    let detail = server_message(body)
        .map(|m| format!("服务返回：{}", truncate(&m, 200)))
        .unwrap_or_default();
    let (kind, message) = match status {
        401 | 403 => (
            ErrorKind::Auth,
            join(
                "鉴权失败，API Key 无效、无权限或与该服务商不匹配。",
                &detail,
            ),
        ),
        429 => (
            ErrorKind::RateLimited,
            join("请求过于频繁或额度已用完，请稍后重试。", &detail),
        ),
        404 => (
            ErrorKind::Api,
            join(
                "接口地址不存在，请检查 BaseURL（OpenAI 兼容地址通常以 /v1 结尾）。",
                &detail,
            ),
        ),
        408 => (
            ErrorKind::Timeout,
            join("服务商等待请求超时，请稍后重试。", &detail),
        ),
        500..=599 => (
            ErrorKind::Api,
            join("模型服务内部出错，请稍后重试。", &detail),
        ),
        _ => (
            ErrorKind::Api,
            join("请求被拒绝，请检查模型名与参数。", &detail),
        ),
    };
    LlmError {
        kind,
        message: redact(&message, secret),
        status: Some(status),
    }
}

/// 从错误响应体里取服务商给的说明。兼容 `{"error":{"message":..}}`、
/// `{"error":".."}`、`{"message":..}`、`{"detail":..}`；都不是 JSON 时返回截断后的原文。
pub(crate) fn server_message(body: &str) -> Option<String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) {
        let pick = |key: &str| -> Option<String> {
            match value.get(key) {
                Some(serde_json::Value::String(s)) => Some(s.clone()),
                Some(serde_json::Value::Object(map)) => map
                    .get("message")
                    .or_else(|| map.get("msg"))
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                _ => None,
            }
        };
        if let Some(found) = pick("error")
            .or_else(|| pick("message"))
            .or_else(|| pick("detail"))
        {
            return Some(found);
        }
        // 是 JSON 但没有可读字段：原样给出一小段，方便排查。
        return Some(truncate(trimmed, 200));
    }
    Some(truncate(trimmed, 200))
}

/// 错误链最里层的原因（如 "Connection refused"），比 reqwest 顶层文案更具体。
fn root_cause(error: &dyn std::error::Error) -> String {
    let mut current = error;
    let mut last = error.to_string();
    while let Some(source) = current.source() {
        last = source.to_string();
        current = source;
    }
    truncate(&last, 160)
}

/// 把 `secret` 在文本里的所有出现替换成打码形式。Key 很短（不足 6 位）时不处理，避免误伤。
pub fn redact(text: &str, secret: &str) -> String {
    if secret.chars().count() < 6 || !text.contains(secret) {
        return text.to_string();
    }
    text.replace(secret, &crate::provider::mask_key(secret))
}

fn join(head: &str, detail: &str) -> String {
    if detail.is_empty() {
        head.to_string()
    } else {
        format!("{head}（{detail}）")
    }
}

/// 按字符截断，超出部分用省略号代替。
pub fn truncate(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut cut: String = text.chars().take(max_chars).collect();
    cut.push('…');
    cut
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_codes_map_to_kinds() {
        let auth = from_status(401, r#"{"error":{"message":"Authentication Fails"}}"#, "");
        assert_eq!(auth.kind, ErrorKind::Auth);
        assert_eq!(auth.status, Some(401));
        assert!(
            auth.message.contains("Authentication Fails"),
            "{}",
            auth.message
        );

        let forbidden = from_status(403, "", "");
        assert_eq!(forbidden.kind, ErrorKind::Auth);
        assert!(!forbidden.message.contains("（）"), "{}", forbidden.message);

        let limited = from_status(429, r#"{"error":{"code":"1302","message":"并发超限"}}"#, "");
        assert_eq!(limited.kind, ErrorKind::RateLimited);
        assert!(limited.message.contains("并发超限"));

        let not_found = from_status(404, r#"{"detail":"Not Found"}"#, "");
        assert_eq!(not_found.kind, ErrorKind::Api);
        assert!(not_found.message.contains("/v1"), "{}", not_found.message);

        let server = from_status(503, "<html>busy</html>", "");
        assert_eq!(server.kind, ErrorKind::Api);
        assert!(server.message.contains("busy"));

        assert_eq!(from_status(400, "", "").kind, ErrorKind::Api);
        assert_eq!(from_status(408, "", "").kind, ErrorKind::Timeout);
    }

    #[test]
    fn server_message_shapes_are_understood() {
        let cases = [
            (r#"{"error":{"message":"a"}}"#, "a"),
            (r#"{"error":"b"}"#, "b"),
            (r#"{"message":"c"}"#, "c"),
            (r#"{"detail":"d"}"#, "d"),
            (r#"{"error":{"msg":"e"}}"#, "e"),
            (r#"{"detail":[{"msg":"f"}]}"#, r#"[{"msg":"f"}]"#),
        ];
        for (body, expected) in cases {
            let got = server_message(body).unwrap_or_default();
            assert!(got.contains(expected), "{body} → {got}");
        }
        assert_eq!(server_message("   "), None);
        assert!(server_message("plain text").unwrap().contains("plain text"));
    }

    #[test]
    fn long_server_messages_are_truncated() {
        let long = "x".repeat(500);
        let error = from_status(500, &format!(r#"{{"error":{{"message":"{long}"}}}}"#), "");
        assert!(error.message.chars().count() < 260, "{}", error.message);
        assert!(error.message.ends_with('…') || error.message.ends_with('）'));
    }

    #[test]
    fn redact_masks_the_key_wherever_it_appears() {
        let secret = "sk-live-1234567890abcdef";
        let text = format!("bad key {secret} used twice: {secret}");
        let out = redact(&text, secret);
        assert!(!out.contains(secret), "{out}");
        assert_eq!(out.matches("sk-l****cdef").count(), 2);

        // 太短的「密钥」不处理，避免把普通词替换掉。
        assert_eq!(redact("a a a", "a"), "a a a");
        assert_eq!(redact("nothing here", secret), "nothing here");
    }

    #[test]
    fn display_uses_label_and_message() {
        let error = LlmError::not_configured();
        assert!(error.to_string().starts_with("未配置："));
        // R2 起界面上没有「启用」这个动作了，统一说「当前使用」；入口是独立设置页里的「模型服务」分区。
        assert!(error.message.contains("当前使用"));
        assert!(error.message.contains("模型服务"));
        assert!(!error.message.contains("启用"));
    }
}
