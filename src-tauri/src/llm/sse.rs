//! Server-Sent Events 的增量解析，以及 OpenAI 兼容流式分片的字段提取。
//!
//! 全是纯函数、没有 IO：网络层把收到的字节块原样喂给 [`SseParser::feed`]，
//! 这里负责把「任意位置被切断」的字节流还原成完整事件。分片重组因此可以脱离网络单测。

use serde_json::Value;

use super::error::{LlmError, from_status, redact, truncate};

/// 一个完整的 SSE 事件（以空行结尾）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseEvent {
    /// `event:` 字段的值；未出现为 None。
    pub event: Option<String>,
    /// 当前事件的所有 `data:` 行，用换行拼接。
    pub data: String,
}

/// 单行缓冲的上限：超过还没有换行，说明对方发的根本不是 SSE，丢弃以免内存无限增长。
const MAX_PENDING_BYTES: usize = 4 * 1024 * 1024;

/// 增量 SSE 解析器。按字节缓冲，只在拿到完整的一行时才解码成文本，
/// 所以一个中文字符的 UTF-8 编码被切在两个字节块里也不会出乱码。
#[derive(Debug, Default)]
pub struct SseParser {
    /// 还不构成完整行的字节。
    pending: Vec<u8>,
    /// 当前事件已收到的 data 行。
    data_lines: Vec<String>,
    /// 当前事件的 event 类型。
    event_type: Option<String>,
    /// 是否因为单行过长丢弃过数据。
    overflowed: bool,
}

impl SseParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// 喂入一块字节，返回其中已经完整的事件。
    pub fn feed(&mut self, chunk: &[u8]) -> Vec<SseEvent> {
        self.pending.extend_from_slice(chunk);
        if self.pending.len() > MAX_PENDING_BYTES && !self.pending.contains(&b'\n') {
            self.pending.clear();
            self.overflowed = true;
            return Vec::new();
        }
        let mut events = Vec::new();
        while let Some(newline) = self.pending.iter().position(|&byte| byte == b'\n') {
            // 取出这一行（连同作为分隔符的换行符，否则下一轮还会停在这里）。
            // 一行完整了才是合法的 UTF-8，这时才解码成文本。
            let mut line: Vec<u8> = self.pending.drain(..=newline).collect();
            line.pop();
            if let Some(event) = self.handle_line(&line) {
                events.push(event);
            }
        }
        events
    }

    /// 输入结束：有些服务最后一个事件后面没有空行，这里把残留的部分吐出来。
    pub fn finish(&mut self) -> Vec<SseEvent> {
        let mut events = Vec::new();
        if !self.pending.is_empty() {
            let line = std::mem::take(&mut self.pending);
            if let Some(event) = self.handle_line(&line) {
                events.push(event);
            }
        }
        events.extend(self.dispatch());
        events
    }

    /// 是否因单行过长丢弃过数据。
    pub fn overflowed(&self) -> bool {
        self.overflowed
    }

    /// 处理一行；遇到空行就派发当前事件。
    fn handle_line(&mut self, raw: &[u8]) -> Option<SseEvent> {
        let line = String::from_utf8_lossy(raw);
        let line = line.strip_suffix('\r').unwrap_or(&line);
        if line.is_empty() {
            return self.dispatch();
        }
        // 以冒号开头是注释，常用作心跳（": keep-alive"），忽略。
        if line.starts_with(':') {
            return None;
        }
        let (field, value) = match line.find(':') {
            Some(colon) => {
                let value = &line[colon + 1..];
                // 冒号后紧跟的一个空格不属于值。
                let value = value.strip_prefix(' ').unwrap_or(value);
                (&line[..colon], value)
            }
            None => (line, ""),
        };
        match field {
            "data" => self.data_lines.push(value.to_string()),
            "event" => self.event_type = Some(value.to_string()),
            // id / retry 以及未知字段都不影响对话。
            _ => {}
        }
        None
    }

    /// 空行：把攒下的 data 行合并成一个事件。没有 data 的事件不产生输出，event 类型照样清空。
    fn dispatch(&mut self) -> Option<SseEvent> {
        let event_type = self.event_type.take();
        if self.data_lines.is_empty() {
            return None;
        }
        let data = self.data_lines.join("\n");
        self.data_lines.clear();
        Some(SseEvent {
            event: event_type,
            data,
        })
    }
}

/// 一个流式分片里我们关心的字段。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ChatChunk {
    /// 正文增量（`delta.content`）。
    pub content: Option<String>,
    /// 思考过程增量（`delta.reasoning_content`，个别服务是 `delta.reasoning`）。不进对话正文。
    pub reasoning: Option<String>,
    /// 结束原因；只有最后一个分片带。
    pub finish_reason: Option<String>,
}

/// 一条 SSE 事件对应的流式内容。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChatStreamItem {
    /// `data: [DONE]`
    Done,
    /// 一个分片；可能三个字段都没有（例如只带 usage 的帧）。
    Chunk(ChatChunk),
}

/// 解析一条 SSE 事件的 `data`。返回 None 表示这一条可以忽略（空内容或非 JSON 的杂音）；
/// 分片里带 `error` 对象时返回已脱敏的错误。
pub fn parse_chat_data(data: &str, secret: &str) -> Result<Option<ChatStreamItem>, LlmError> {
    if data.trim() == "[DONE]" {
        return Ok(Some(ChatStreamItem::Done));
    }
    let Ok(value) = serde_json::from_str::<Value>(data) else {
        return Ok(None);
    };
    if let Some(error) = value.get("error").filter(|error| !error.is_null()) {
        return Err(stream_error(error, data, secret));
    }

    let mut chunk = ChatChunk::default();
    if let Some(choice) = value
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
    {
        if let Some(delta) = choice.get("delta") {
            chunk.content = text(delta, &["content"]);
            chunk.reasoning = text(delta, &["reasoning_content", "reasoning"]);
        }
        chunk.finish_reason = choice
            .get("finish_reason")
            .and_then(Value::as_str)
            .map(str::to_string);
    }
    Ok(Some(ChatStreamItem::Chunk(chunk)))
}

/// 取字符串字段；空串当作「没有内容」，避免产生空的增量事件。
fn text(delta: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| match delta.get(*key) {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    })
}

/// 流里出现的 error 对象。有些网关会在 `code` 里给 HTTP 状态码，据此归类；其余一律算接口错误。
pub(super) fn stream_error(error: &Value, raw: &str, secret: &str) -> LlmError {
    let http_status = error
        .get("code")
        .and_then(|code| match code {
            Value::Number(number) => number.as_u64(),
            Value::String(text) => text.parse::<u64>().ok(),
            _ => None,
        })
        .filter(|code| matches!(code, 401 | 403 | 429))
        .map(|code| code as u16);

    if let Some(status) = http_status {
        let mut classified = from_status(status, raw, secret);
        classified.message = format!("模型服务在响应中途返回错误：{}", classified.message);
        return classified;
    }

    let detail = error
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| error.as_str())
        .map(|message| truncate(message, 200))
        .unwrap_or_else(|| truncate(raw, 200));
    LlmError::api(redact(
        &format!("模型服务在响应中途返回错误：{detail}。"),
        secret,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::error::ErrorKind;

    const SAMPLE: &str = "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\n\n\
         : keep-alive\n\n\
         data: {\"choices\":[{\"delta\":{\"content\":\"，世界\"},\"finish_reason\":null}]}\r\n\r\n\
         data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n\
         data: [DONE]\n\n";

    fn event(data: &str) -> SseEvent {
        SseEvent {
            event: None,
            data: data.to_string(),
        }
    }

    fn expected() -> Vec<SseEvent> {
        vec![
            event("{\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}"),
            event("{\"choices\":[{\"delta\":{\"content\":\"，世界\"},\"finish_reason\":null}]}"),
            event("{\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}"),
            event("[DONE]"),
        ]
    }

    #[test]
    fn parses_a_whole_stream_at_once() {
        let mut parser = SseParser::new();
        assert_eq!(parser.feed(SAMPLE.as_bytes()), expected());
        assert!(parser.finish().is_empty());
        assert!(!parser.overflowed());
    }

    #[test]
    fn reassembles_events_split_at_every_single_byte() {
        let mut parser = SseParser::new();
        let mut got = Vec::new();
        for byte in SAMPLE.as_bytes() {
            got.extend(parser.feed(&[*byte]));
        }
        got.extend(parser.finish());
        assert_eq!(got, expected());
    }

    #[test]
    fn reassembles_events_split_at_every_possible_boundary() {
        // 在任意位置切成两块，结果都必须与一次性解析一致（覆盖行内、空行中间、UTF-8 中间）。
        let bytes = SAMPLE.as_bytes();
        for split in 0..=bytes.len() {
            let mut parser = SseParser::new();
            let mut got = parser.feed(&bytes[..split]);
            got.extend(parser.feed(&bytes[split..]));
            got.extend(parser.finish());
            assert_eq!(got, expected(), "split at byte {split}");
        }
    }

    #[test]
    fn random_chunking_yields_the_same_events() {
        // 确定性的伪随机切块，避免测试不稳定。
        let bytes = SAMPLE.as_bytes();
        let mut seed = 0x9E37_79B9_u64;
        let mut next = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed % 7 + 1) as usize
        };
        let mut parser = SseParser::new();
        let mut got = Vec::new();
        let mut rest = bytes;
        while !rest.is_empty() {
            let n = next().min(rest.len());
            got.extend(parser.feed(&rest[..n]));
            rest = &rest[n..];
        }
        got.extend(parser.finish());
        assert_eq!(got, expected());
    }

    #[test]
    fn multibyte_character_split_across_chunks_is_not_corrupted() {
        let text = "data: {\"choices\":[{\"delta\":{\"content\":\"文献阅读器\"}}]}\n\n";
        let bytes = text.as_bytes();
        // 在「阅」的 UTF-8 三字节中间切开：这里必须按字节切，str 的切法不允许切在字符内部。
        let cut = text.find("阅").unwrap() + 1;
        assert!(!text.is_char_boundary(cut));
        let mut parser = SseParser::new();
        assert!(parser.feed(&bytes[..cut]).is_empty());
        let events = parser.feed(&bytes[cut..]);
        assert_eq!(
            events[0].data,
            "{\"choices\":[{\"delta\":{\"content\":\"文献阅读器\"}}]}"
        );
    }

    #[test]
    fn empty_chunks_and_crlf_are_handled() {
        let mut parser = SseParser::new();
        assert!(parser.feed(&[]).is_empty());
        assert_eq!(
            parser.feed(b"data: a\r\ndata: b\r\n\r\ndata: [DONE]\r\n\r\n"),
            vec![
                SseEvent {
                    event: None,
                    data: "a\nb".to_string(),
                },
                event("[DONE]"),
            ]
        );
    }

    #[test]
    fn event_type_and_comments_are_handled() {
        let mut parser = SseParser::new();
        let events = parser.feed(
            b": OPENROUTER PROCESSING\nevent: error\ndata: {\"x\":1}\n\nid: 7\nretry: 100\n\n",
        );
        assert_eq!(
            events,
            vec![SseEvent {
                event: Some("error".to_string()),
                data: "{\"x\":1}".to_string(),
            }]
        );
        // 没有 data 的事件不产生输出，event 类型也不会留给下一个事件。
        assert_eq!(
            parser.feed(b"event: ping\n\ndata: later\n\n"),
            vec![SseEvent {
                event: None,
                data: "later".to_string(),
            }]
        );
    }

    #[test]
    fn finish_flushes_a_trailing_event_without_blank_line() {
        let mut parser = SseParser::new();
        assert!(parser.feed(b"data: one\ndata: two").is_empty());
        assert_eq!(parser.finish(), vec![event("one\ntwo")]);
        assert!(parser.finish().is_empty());

        // 只剩半行时也照常解析。
        parser.feed(b"data: [DONE]");
        assert_eq!(parser.finish(), vec![event("[DONE]")]);
    }

    #[test]
    fn non_sse_body_produces_no_events() {
        let mut parser = SseParser::new();
        let html = b"<!doctype html><html><body>502 Bad Gateway</body></html>";
        assert!(parser.feed(html).is_empty());
        // 没有 data 前缀的文本不会伪装成事件。
        assert!(parser.finish().is_empty());
    }

    #[test]
    fn oversized_line_without_newline_is_dropped() {
        let mut parser = SseParser::new();
        let junk = vec![b'x'; MAX_PENDING_BYTES + 10];
        assert!(parser.feed(&junk).is_empty());
        assert!(parser.overflowed());
        // 丢弃后可以继续正常工作。
        assert_eq!(parser.feed(b"data: ok\n\n"), vec![event("ok")]);
    }

    #[test]
    fn chat_chunk_fields_are_extracted() {
        let chunk = |data: &str| parse_chat_data(data, "").unwrap().unwrap();

        assert_eq!(
            chunk(r#"{"choices":[{"delta":{"content":"你好"},"finish_reason":null}]}"#),
            ChatStreamItem::Chunk(ChatChunk {
                content: Some("你好".to_string()),
                reasoning: None,
                finish_reason: None,
            })
        );
        // 思考内容单独走 reasoning，不混进正文。
        assert_eq!(
            chunk(r#"{"choices":[{"delta":{"reasoning_content":"We must"}}]}"#),
            ChatStreamItem::Chunk(ChatChunk {
                content: None,
                reasoning: Some("We must".to_string()),
                finish_reason: None,
            })
        );
        // 个别服务用 delta.reasoning。
        assert_eq!(
            chunk(r#"{"choices":[{"delta":{"reasoning":"think"}}]}"#),
            ChatStreamItem::Chunk(ChatChunk {
                content: None,
                reasoning: Some("think".to_string()),
                finish_reason: None,
            })
        );
        // 首帧的空 content 不算内容。
        assert_eq!(
            chunk(r#"{"choices":[{"delta":{"role":"assistant","content":""}}]}"#),
            ChatStreamItem::Chunk(ChatChunk::default())
        );
        assert_eq!(
            chunk(r#"{"choices":[{"delta":{},"finish_reason":"stop"}]}"#),
            ChatStreamItem::Chunk(ChatChunk {
                finish_reason: Some("stop".to_string()),
                ..ChatChunk::default()
            })
        );
        // 只带 usage 的帧（choices 为空）。
        assert_eq!(
            chunk(r#"{"choices":[],"usage":{"completion_tokens":3}}"#),
            ChatStreamItem::Chunk(ChatChunk::default())
        );
        assert_eq!(chunk("[DONE]"), ChatStreamItem::Done);
    }

    #[test]
    fn noise_is_ignored_not_fatal() {
        assert_eq!(parse_chat_data("", "").unwrap(), None);
        assert_eq!(
            parse_chat_data("   [DONE]   ", "").unwrap(),
            Some(ChatStreamItem::Done)
        );
        assert_eq!(parse_chat_data("not json", "").unwrap(), None);
        // error 为 null 的正常帧不算错误。
        assert!(
            parse_chat_data(r#"{"error":null,"choices":[]}"#, "")
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn error_in_stream_is_classified_and_redacted() {
        let secret = "sk-live-1234567890abcdef";

        let plain = parse_chat_data(
            &format!(r#"{{"error":{{"message":"bad key {secret}"}}}}"#),
            secret,
        )
        .unwrap_err();
        assert_eq!(plain.kind, ErrorKind::Api);
        assert!(plain.message.contains("响应中途"), "{}", plain.message);
        assert!(!plain.message.contains(secret), "{}", plain.message);
        assert!(plain.message.contains("sk-l****cdef"), "{}", plain.message);

        let limited =
            parse_chat_data(r#"{"error":{"code":429,"message":"slow down"}}"#, "").unwrap_err();
        assert_eq!(limited.kind, ErrorKind::RateLimited);
        assert_eq!(limited.status, Some(429));
        assert!(limited.message.contains("slow down"), "{}", limited.message);

        let denied =
            parse_chat_data(r#"{"error":{"code":"401","message":"nope"}}"#, "").unwrap_err();
        assert_eq!(denied.kind, ErrorKind::Auth);
        assert_eq!(denied.status, Some(401));

        // 字符串形式的 error。
        let overloaded = parse_chat_data(r#"{"error":"overloaded"}"#, "").unwrap_err();
        assert_eq!(overloaded.kind, ErrorKind::Api);
        assert!(
            overloaded.message.contains("overloaded"),
            "{}",
            overloaded.message
        );

        // 非状态码的 code 不影响归类。
        let weird =
            parse_chat_data(r#"{"error":{"code":"1302","message":"quota"}}"#, "").unwrap_err();
        assert_eq!(weird.kind, ErrorKind::Api);
        assert!(weird.message.contains("quota"));
    }
}
