//! DirectApiBackend（B6）：把现有 `llm` 模块包装成统一事件流。
//!
//! 直连轮（用户选定 **或降级**，以及「快速回答」「补充全文」的单条消息）按一期注入：
//! 当前页全文，「补充全文」开着就带全文节选——system prompt 由调用方用
//! [`crate::llm::context`] 组装好随 [`BackendTurn`] 传进来（设计 7.3：拼装按后端走）。
//! 取消：把 `chat_stream` 的 future 丢掉，连接随之断开，已输出文本保留。

use tokio_util::sync::CancellationToken;

use crate::agent::backend::{
    AgentBackend, AgentError, AgentEvent, AgentKind, BackendTurn, EventSink, StopKind, TurnFuture,
    TurnOutcome,
};
use crate::llm::{self, ChatMessage, ChatOptions, StreamEvent};

/// 直连轮的历史条数（与一期 `send_chat_message` 一致）。
const HISTORY_LIMIT: usize = 12;

/// 直连后端没有状态：每次请求自带最近 12 条历史。
pub struct DirectBackend;

impl AgentBackend for DirectBackend {
    fn kind(&self) -> AgentKind {
        AgentKind::Direct
    }

    fn run_turn<'a>(
        &'a self,
        turn: &'a BackendTurn,
        text: &'a str,
        cancel: &'a CancellationToken,
        on_event: &'a EventSink<'a>,
    ) -> TurnFuture<'a> {
        Box::pin(run(turn, text, cancel, on_event))
    }
}

async fn run(
    turn: &BackendTurn,
    text: &str,
    cancel: &CancellationToken,
    on_event: &EventSink<'_>,
) -> Result<TurnOutcome, AgentError> {
    on_event(AgentEvent::Started {
        backend: AgentKind::Direct.label().into(),
        session_ref: turn.session_ref.clone(),
        model: turn.endpoint.model.clone(),
    });

    let mut messages = Vec::with_capacity(2 + HISTORY_LIMIT);
    messages.push(ChatMessage::system(&turn.direct_system_prompt));
    for record in turn.history.iter().rev().take(HISTORY_LIMIT).rev() {
        messages.push(ChatMessage::new(&record.role, &record.content));
    }
    messages.push(ChatMessage::user(text.to_string()));
    let options = ChatOptions {
        // 配置里填了「最大输出」才带 max_tokens（二期 C6）；没填不带，用服务端默认值。
        max_tokens: turn.max_output_tokens,
        temperature: None,
        disable_thinking: turn.quick_answer,
        // 降级轮给更短的读超时（D 的顺手项：Agent 已经等过一次失败，别再等满 120 秒）。
        read_timeout: turn.direct_read_timeout,
        timeout: crate::llm::DEFAULT_TIMEOUT,
    };

    // 局部累计：取消时保留已输出文本（B5）。
    let mut partial = (String::new(), String::new());
    let call = llm::chat_stream(&turn.endpoint, &messages, &options, |event| match event {
        StreamEvent::Delta { content } => {
            partial.0.push_str(&content);
            on_event(AgentEvent::TextDelta { content });
        }
        StreamEvent::Reasoning { content } => {
            partial.1.push_str(&content);
            on_event(AgentEvent::ReasoningDelta { content });
        }
        StreamEvent::Done { .. } => {}
    });
    tokio::select! {
        result = call => {
            let outcome = result.map_err(|error| AgentError::from_llm(&error))?;
            on_event(AgentEvent::Done { stop: StopKind::Stop });
            Ok(TurnOutcome {
                stop: StopKind::Stop,
                content: outcome.content,
                reasoning: outcome.reasoning,
                model: turn.endpoint.model.clone(),
                backend: AgentKind::Direct.label().into(),
                degraded: false,
                usage: None,
                error: None,
                baseline_tokens: None,
                baseline_message_count: None,
                agent_session_id: None,
            })
        }
        _ = cancel.cancelled() => {
            // 丢掉 chat_stream 的 future：连接断开，模型侧停止生成。
            on_event(AgentEvent::Done { stop: StopKind::Aborted });
            Ok(TurnOutcome {
                stop: StopKind::Aborted,
                content: partial.0,
                reasoning: partial.1,
                model: turn.endpoint.model.clone(),
                backend: AgentKind::Direct.label().into(),
                degraded: false,
                usage: None,
                error: None,
                baseline_tokens: None,
                baseline_message_count: None,
                agent_session_id: None,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::mock::{MockServer, Scripted};
    use crate::sidecar::{HistoryWire, ProviderWire};
    use std::sync::Arc;

    fn turn(base_url: &str) -> BackendTurn {
        BackendTurn {
            session_id: 1,
            session_ref: "paper-1".into(),
            agent_session_id: None,
            agent_system_prompt: "不该被直连用到".into(),
            direct_system_prompt: "一期注入".into(),
            history: vec![HistoryWire {
                role: "user".into(),
                content: "上一问".into(),
            }],
            compaction: Default::default(),
            provider: ProviderWire::default(),
            endpoint: crate::llm::Endpoint::new(base_url, "k", "test-model"),
            quick_answer: false,
            claude_cli_path: None,
            claude_shell_cache: None,
            max_output_tokens: None,
            bridge_runtime: None,
            direct_read_timeout: None,
        }
    }

    /// SSE 事件之间要用空行隔开（每个 `data:` 后跟空行才算一帧）。
    fn sse_deltas() -> Vec<String> {
        vec![
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"想一想\"}}]}\n\n".into(),
            "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\n\n".into(),
            "data: {\"choices\":[{\"delta\":{\"content\":\"！\"}}]}\n\n".into(),
            "data: {\"choices\":[{\"finish_reason\":\"stop\",\"delta\":{}}]}\n\n".into(),
            "data: [DONE]\n\n".into(),
        ]
    }

    #[tokio::test]
    async fn maps_stream_events_to_agent_events_with_phase_one_injection() {
        let server = MockServer::start(|_| Scripted::sse(200, sse_deltas()));
        let backend = DirectBackend;
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = events.clone();
        let forward = move |event: AgentEvent| sink.lock().expect("events lock").push(event);
        let outcome = backend
            .run_turn(
                &turn(&server.base_url),
                "问",
                &CancellationToken::new(),
                &forward,
            )
            .await
            .expect("直连轮应成功");

        assert_eq!(outcome.stop, StopKind::Stop);
        assert_eq!(outcome.content, "你好！");
        assert_eq!(outcome.reasoning, "想一想");
        assert_eq!(outcome.backend, "direct");
        assert!(!outcome.degraded);
        let events = events.lock().expect("events lock").clone();
        assert!(matches!(
            &events[0],
            AgentEvent::Started { backend, model, .. } if backend == "direct" && model == "test-model"
        ));
        assert!(
            matches!(&events[1], AgentEvent::ReasoningDelta { content } if content == "想一想")
        );
        assert!(matches!(&events[2], AgentEvent::TextDelta { content } if content == "你好"));
        assert!(matches!(&events[3], AgentEvent::TextDelta { content } if content == "！"));
        assert!(matches!(
            &events[4],
            AgentEvent::Done {
                stop: StopKind::Stop
            }
        ));

        // 一期注入：system 是调用方组装的那一份，历史与当前问题照一期的样子排。
        let request = &server.requests()[0];
        let body = request.json();
        let messages = body["messages"].as_array().expect("messages");
        assert_eq!(messages[0]["role"], "system");
        assert_eq!(messages[0]["content"], "一期注入");
        assert_eq!(messages[1]["role"], "user");
        assert_eq!(messages[1]["content"], "上一问");
        assert_eq!(messages[2]["content"], "问");
        // 没填「最大输出」：请求里不带 max_tokens（二期 C6 之前的现状）。
        assert!(body.get("max_tokens").is_none(), "{body}");
    }

    #[tokio::test]
    async fn cancel_keeps_partial_text() {
        // 挂住不回应：唯一能结束的路径是取消。
        let server = MockServer::start(|_| Scripted::hanging());
        let backend = DirectBackend;
        let cancel = CancellationToken::new();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = seen.clone();
        let forward = move |event: AgentEvent| sink.lock().expect("events lock").push(event);
        let trigger = cancel.clone();
        // 同一任务里并发跑：100ms 后取消，唯一能结束的路径就是取消。
        let turn = turn(&server.base_url);
        let (outcome, ()) = tokio::join!(
            backend.run_turn(&turn, "问", &cancel, &forward),
            async move {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                trigger.cancel();
            }
        );
        let outcome = outcome.expect("取消不算失败");
        assert_eq!(outcome.stop, StopKind::Aborted);
        let seen = seen.lock().expect("events lock").clone();
        assert!(matches!(
            &seen[seen.len() - 1],
            AgentEvent::Done {
                stop: StopKind::Aborted
            }
        ));
    }

    #[tokio::test]
    async fn failures_keep_the_llm_error_class_and_message() {
        // 连不上的地址：分类是网络，文案是一期给用户看的那一句。
        let backend = DirectBackend;
        let forward = |_event: AgentEvent| {};
        let error = backend
            .run_turn(
                &turn("http://127.0.0.1:9/v1"),
                "问",
                &CancellationToken::new(),
                &forward,
            )
            .await
            .expect_err("连不上应失败");
        assert_eq!(error.kind, crate::agent::backend::FailureKind::Network);
        assert!(error.message.contains("无法连接"), "{}", error.message);
    }

    #[tokio::test]
    async fn the_configured_max_output_becomes_max_tokens() {
        let server = MockServer::start(|_| Scripted::sse(200, sse_deltas()));
        let backend = DirectBackend;
        let forward = |_event: AgentEvent| {};
        let mut turn = turn(&server.base_url);
        turn.max_output_tokens = Some(4_096);
        backend
            .run_turn(&turn, "问", &CancellationToken::new(), &forward)
            .await
            .expect("直连轮应成功");
        assert_eq!(server.requests()[0].json()["max_tokens"], 4_096);
    }

    /// D 的顺手项：降级轮给直连的读超时收紧（黑洞端点不再等满 120 秒）。
    #[tokio::test]
    async fn a_short_direct_timeout_fails_fast_on_a_hanging_endpoint() {
        let server = MockServer::start(|_| Scripted::hanging());
        let backend = DirectBackend;
        let forward = |_event: AgentEvent| {};
        let mut turn = turn(&server.base_url);
        turn.direct_read_timeout = Some(std::time::Duration::from_millis(300));
        let started = std::time::Instant::now();
        let error = backend
            .run_turn(&turn, "问", &CancellationToken::new(), &forward)
            .await
            .expect_err("挂住的端点该按超时收口");
        assert_eq!(error.kind.label(), "timeout");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "300 毫秒的超时不该等到 5 秒：{:?}",
            started.elapsed()
        );
    }
}
