//! 事件归一化（B2）：蒸馏后的 pi wire 事件 → [`AgentEvent`]，按 P2A 报告「三」的映射表。
//!
//! - `text_delta` → `TextDelta`；`thinking_delta` → `ReasoningDelta`；
//!   `text_start` → `Status("answering")`（界面从「思考中」切到「回答中」以它为准——
//!   `thinking_end` 在流结束时才发，不能当切换信号）。
//! - `message_end` / `turn_end` 带的是同一条助手消息：`Usage` 只在 `message_end` 发一次；
//!   模型名从 `message_end` 的 `model` 读，变了才发 `Model`（B3：模型名不写死）。
//! - `turn_end` 且 stopReason=stop → `Done`；`message_end` 的 stopReason=error / aborted 且带
//!   `errorMessage` → `Failed`（按文案分类：认证 / 网络 / 超时）。
//! - 工具事件带 `toolName` / `isError` / `durationMs`，`summary` / `brief` 自拼。
//! - **未知事件类型 / 未知 inner 一律忽略**（容忍清单包含 CLI 模式的 `session` /
//!   `agent_settled`）。归一化吃 `serde_json::Value`，结构不认识也不会崩。
//!
//! 与映射表的一处偏差：`Started` 不由归一化发（它需要后端名与会话标识），由后端在
//! 轮次开始时带配置的模型名发；随后 `message_end` 读到的真实模型名经 `Model` 校正。
//!
//! 应用里的收口：归一化照映射表发 `Done` / `Failed`，但 [`super::pi`] 不把它们直接转发——
//! 一轮恰好一条终止事件，以 `turn_done` 为准，由 [`super::pi`] 与 [`super::AgentService`]
//! 统一发（否则 `turn_end` 和 `turn_done` 会各发一次）。

use serde_json::Value;

use super::backend::{AgentEvent, FailureKind, StopKind};

/// 跨事件的小状态：上次读到的模型名。
#[derive(Debug, Default)]
pub struct Normalizer {
    last_model: Option<String>,
}

/// 这一条 pi 事件算不算「模型开始出东西了」。首包看门狗据此停表：`agent_start` /
/// `turn_start` 是 Agent 循环起步时的记账事件，发请求之前就发了，不算首包。
pub fn is_model_output(event: &Value) -> bool {
    matches!(
        event["type"].as_str(),
        Some(
            "message_update"
                | "message_end"
                | "turn_end"
                | "tool_execution_start"
                | "tool_execution_end"
        )
    )
}

impl Normalizer {
    pub fn new() -> Self {
        Normalizer::default()
    }

    /// 把一条 wire 的 pi 事件归一化，追加到 `out`。
    pub fn push(&mut self, event: &Value, out: &mut Vec<AgentEvent>) {
        let Some(kind) = event["type"].as_str() else {
            return;
        };
        match kind {
            "message_update" => {
                let inner = event["inner"].as_str().unwrap_or_default();
                match inner {
                    "text_delta" => {
                        if let Some(delta) = event["delta"].as_str() {
                            out.push(AgentEvent::TextDelta {
                                content: delta.to_string(),
                            });
                        }
                    }
                    "thinking_delta" => {
                        if let Some(delta) = event["delta"].as_str() {
                            out.push(AgentEvent::ReasoningDelta {
                                content: delta.to_string(),
                            });
                        }
                    }
                    "text_start" => out.push(AgentEvent::status("answering", None)),
                    _ => {}
                }
            }
            "message_end" => {
                if let Some(usage) = event.get("usage").filter(|u| !u.is_null()) {
                    let (input, output) = (
                        usage["input"].as_u64().unwrap_or(0),
                        usage["output"].as_u64().unwrap_or(0),
                    );
                    out.push(AgentEvent::Usage { input, output });
                }
                if let Some(model) = event["model"].as_str()
                    && self.last_model.as_deref() != Some(model)
                    && !model.is_empty()
                {
                    self.last_model = Some(model.to_string());
                    out.push(AgentEvent::Model {
                        name: model.to_string(),
                    });
                }
                // stopReason=error / aborted 且带 errorMessage：按文案分类（认证 / 网络 / 超时）。
                // 单纯的 aborted（用户停止）没有 errorMessage，不算失败。
                if matches!(
                    event["stopReason"].as_str(),
                    Some("error") | Some("aborted")
                ) && let Some(message) = event["errorMessage"].as_str().filter(|m| !m.is_empty())
                {
                    out.push(AgentEvent::Failed {
                        kind: FailureKind::from_message(message).label().into(),
                        message: message.to_string(),
                    });
                }
            }
            "turn_end" => {
                if let Some("stop") = event["stopReason"].as_str() {
                    out.push(AgentEvent::Done {
                        stop: StopKind::Stop,
                    });
                }
                // aborted / toolUse / error 的结束由后端的 turn_done / 重试逻辑收口。
            }
            "tool_execution_start" => {
                let name = event["toolName"].as_str().unwrap_or_default().to_string();
                let summary = summarize_args(&event["args"]);
                out.push(AgentEvent::ToolCall {
                    id: event["toolCallId"].as_str().unwrap_or_default().to_string(),
                    name,
                    summary,
                    args: event.get("args").cloned().unwrap_or(Value::Null),
                });
            }
            "tool_execution_end" => {
                let name = event["toolName"].as_str().unwrap_or_default().to_string();
                let ok = !event["isError"].as_bool().unwrap_or(false);
                // 一句话结果：sidecar 给了结果首行就用它（界面的卡片标题），
                // 没给退回「工具名 · 耗时」。
                let brief = event["headline"]
                    .as_str()
                    .filter(|headline| !headline.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| match event["durationMs"].as_u64() {
                        Some(ms) => format!("{name} · {ms} ms"),
                        None => name.clone(),
                    });
                out.push(AgentEvent::ToolResult {
                    id: event["toolCallId"].as_str().unwrap_or_default().to_string(),
                    // 摘要再截一道（sidecar 已经截过；防它哪天不截了）。claude 退役前用的
                    // 是它自己那份同实现的 truncate_chars，现在用本文件里的 truncate。
                    detail: truncate(
                        event["excerpt"].as_str().unwrap_or_default(),
                        crate::agent::backend::TOOL_DETAIL_CHARS,
                    ),
                    name,
                    ok,
                    brief,
                });
            }
            // agent_start / turn_start / agent_end / message_start / session /
            // agent_settled / …… 未知与用不到的都容忍。
            _ => {}
        }
    }
}

/// 工具参数的短摘要（供界面「正在检索文献库…」这类文案）。
pub(crate) fn summarize_args(args: &Value) -> String {
    match args {
        Value::Null => String::new(),
        Value::Object(map) if !map.is_empty() => {
            let head: Vec<String> = map
                .iter()
                .take(3)
                .map(|(key, value)| {
                    let text = value
                        .as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| value.to_string());
                    format!("{key}={}", truncate(&text, 40))
                })
                .collect();
            truncate(&head.join(" "), 120)
        }
        other => truncate(&other.to_string(), 120),
    }
}

fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        let cut: String = text.chars().take(max).collect();
        format!("{cut}…")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push_all(normalizer: &mut Normalizer, events: &[Value]) -> Vec<AgentEvent> {
        let mut out = Vec::new();
        for event in events {
            normalizer.push(event, &mut out);
        }
        out
    }

    /// B2 契约测试：样本就是 P2A 实测时间线 `docs/reports/assets/p2a-a.json`，
    /// 不自造事件。把证据里的每一行还原成 wire 事件的形态喂给归一化，
    /// 断言输出符合映射表。
    #[test]
    fn contract_with_p2a_timeline() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../docs/reports/assets/p2a-a.json"
        );
        let raw = std::fs::read_to_string(path).expect("读 P2A 证据文件");
        let evidence: Value = serde_json::from_str(&raw).expect("解析 P2A 证据文件");
        let timeline = evidence["phases"]["tool"]["timeline"]
            .as_array()
            .expect("工具一轮的时间线");

        // 证据行 → wire 事件（字段名与 sidecar 蒸馏后的形态一致，值取实录）。
        let wire: Vec<Value> = timeline
            .iter()
            .map(|row| {
                let mut event = serde_json::json!({ "type": row["type"] });
                if let Some(inner) = row["inner"].as_str() {
                    event["inner"] = Value::String(inner.to_string());
                    if inner.ends_with("_delta") {
                        // 证据只留了增量的前 24 字（deltaHead）；映射断言不依赖全文。
                        event["delta"] = row["deltaHead"].clone();
                    }
                }
                if let Some(tool) = row["toolCall"].as_object() {
                    if row["type"] == "tool_execution_start" {
                        event["toolName"] = tool["name"].clone();
                        event["args"] = tool["args"].clone();
                    }
                    if row["type"] == "tool_execution_end" {
                        event["toolName"] = tool["name"].clone();
                        event["isError"] = tool["isError"].clone();
                        if let Some(ms) = tool.get("durationMs") {
                            event["durationMs"] = ms.clone();
                        }
                    }
                }
                if let Some(stop) = row["stopReason"].as_str() {
                    event["stopReason"] = Value::String(stop.to_string());
                }
                if let Some(usage) = row.get("usage").filter(|u| !u.is_null()) {
                    event["usage"] = usage.clone();
                }
                if let Some(model) = row["model"].as_str() {
                    event["model"] = Value::String(model.to_string());
                }
                event
            })
            .collect();

        let count = |rows: &Vec<Value>, r#type: &str, inner: Option<&str>| {
            rows.iter()
                .filter(|row| {
                    row["type"] == r#type && inner.map(|i| row["inner"] == i).unwrap_or(true)
                })
                .count()
        };

        let mut normalizer = Normalizer::new();
        let out = push_all(&mut normalizer, &wire);

        // 增量映射：条数一致。
        let text_deltas = out
            .iter()
            .filter(|e| matches!(e, AgentEvent::TextDelta { .. }))
            .count();
        assert_eq!(
            text_deltas,
            count(&wire, "message_update", Some("text_delta"))
        );
        let reasoning_deltas = out
            .iter()
            .filter(|e| matches!(e, AgentEvent::ReasoningDelta { .. }))
            .count();
        assert_eq!(
            reasoning_deltas,
            count(&wire, "message_update", Some("thinking_delta"))
        );

        // Usage 只在 message_end 发：条数 = 带 usage 的 message_end 数（3），
        // turn_end 的重复不发。
        let usage_count = out
            .iter()
            .filter(|e| matches!(e, AgentEvent::Usage { .. }))
            .count();
        let message_ends_with_usage = wire
            .iter()
            .filter(|row| {
                row["type"] == "message_end"
                    && row.get("usage").map(|u| !u.is_null()).unwrap_or(false)
            })
            .count();
        assert_eq!(message_ends_with_usage, 3);
        assert_eq!(usage_count, 3);

        // 模型名只在变化时发一次。
        let models: Vec<&String> = out
            .iter()
            .filter_map(|e| match e {
                AgentEvent::Model { name } => Some(name),
                _ => None,
            })
            .collect();
        assert_eq!(models.len(), 1);

        // 工具事件：search_library 成功、read_paper_text 被拦（ok=false）。
        let tool_results: Vec<&AgentEvent> = out
            .iter()
            .filter(|e| matches!(e, AgentEvent::ToolResult { .. }))
            .collect();
        assert_eq!(tool_results.len(), 2);
        assert!(matches!(
            tool_results[0],
            AgentEvent::ToolResult { ok: true, .. }
        ));
        assert!(matches!(
            tool_results[1],
            AgentEvent::ToolResult { ok: false, .. }
        ));
        let tool_calls: Vec<&AgentEvent> = out
            .iter()
            .filter(|e| matches!(e, AgentEvent::ToolCall { .. }))
            .collect();
        assert_eq!(tool_calls.len(), 2);

        // text_start → Status("answering")，一次。
        let answering = out
            .iter()
            .filter(|e| matches!(e, AgentEvent::Status { status, .. } if status == "answering"))
            .count();
        assert_eq!(
            answering,
            count(&wire, "message_update", Some("text_start"))
        );

        // Done 只在 stopReason=stop 的 turn_end 发（一次）；toolUse 的 turn_end 不发。
        let done = out
            .iter()
            .filter(|e| matches!(e, AgentEvent::Done { stop } if *stop == StopKind::Stop))
            .count();
        assert_eq!(done, 1);

        // 未知事件容忍：CLI 模式的 session / agent_settled，以及没见过的类型。
        let unknown: Vec<Value> = [
            r#"{ "type": "session", "version": 3 }"#,
            r#"{ "type": "agent_settled", "aborted": false }"#,
            r#"{ "type": "message_start" }"#,
            r#"{ "type": "brand_new_event" }"#,
        ]
        .iter()
        .map(|text| serde_json::from_str(text).expect("解析未知事件"))
        .collect();
        let before = out.len();
        let more = push_all(&mut normalizer, &unknown);
        assert!(more.is_empty(), "未知事件不该产生任何 AgentEvent");
        assert_eq!(out.len(), before);
    }

    #[test]
    fn model_event_only_on_change() {
        let mut normalizer = Normalizer::new();
        let events: Vec<Value> = [
            r#"{ "type": "message_end", "stopReason": "stop", "model": "m-a", "usage": { "input": 1, "output": 2 } }"#,
            r#"{ "type": "turn_end", "stopReason": "stop", "model": "m-a" }"#,
            r#"{ "type": "message_end", "stopReason": "stop", "model": "m-b", "usage": { "input": 3, "output": 4 } }"#,
        ]
        .iter()
        .map(|text| serde_json::from_str(text).expect("解析"))
        .collect();
        let out = push_all(&mut normalizer, &events);
        let models: Vec<&String> = out
            .iter()
            .filter_map(|e| match e {
                AgentEvent::Model { name } => Some(name),
                _ => None,
            })
            .collect();
        assert_eq!(models, [&"m-a".to_string(), &"m-b".to_string()]);
        // Usage 两条（两个 message_end），turn_end 不重复发。
        assert_eq!(
            out.iter()
                .filter(|e| matches!(e, AgentEvent::Usage { .. }))
                .count(),
            2
        );
    }

    #[test]
    fn error_message_end_maps_to_failed_with_a_classified_kind() {
        let mut normalizer = Normalizer::new();
        let push = |normalizer: &mut Normalizer, text: &str| {
            let event: Value = serde_json::from_str(text).expect("解析");
            push_all(normalizer, &[event])
        };
        // 停止不带 errorMessage：不是失败。
        let out = push(
            &mut normalizer,
            r#"{ "type": "message_end", "stopReason": "aborted" }"#,
        );
        assert!(out.is_empty());
        let out = push(
            &mut normalizer,
            r#"{ "type": "message_end", "stopReason": "error", "errorMessage": "401 Unauthorized" }"#,
        );
        assert!(matches!(
            out.as_slice(),
            [AgentEvent::Failed { kind, message }] if kind == "auth" && message == "401 Unauthorized"
        ));
        let out = push(
            &mut normalizer,
            r#"{ "type": "message_end", "stopReason": "error", "errorMessage": "fetch failed" }"#,
        );
        assert!(matches!(
            out.as_slice(),
            [AgentEvent::Failed { kind, .. }] if kind == "network"
        ));
    }

    #[test]
    fn only_model_output_counts_as_the_first_packet() {
        let event = |text: &str| serde_json::from_str::<Value>(text).expect("解析");
        // 记账事件不算首包。
        assert!(!is_model_output(&event(r#"{ "type": "agent_start" }"#)));
        assert!(!is_model_output(&event(r#"{ "type": "turn_start" }"#)));
        assert!(!is_model_output(&event(r#"{ "type": "brand_new_event" }"#)));
        // 模型的第一口输出算：思考流、正文、工具调用、整条消息的收尾。
        assert!(is_model_output(&event(
            r#"{ "type": "message_update", "inner": "thinking_start" }"#
        )));
        assert!(is_model_output(&event(
            r#"{ "type": "message_update", "inner": "text_delta", "delta": "你" }"#
        )));
        assert!(is_model_output(&event(r#"{ "type": "message_end" }"#)));
        assert!(is_model_output(&event(
            r#"{ "type": "tool_execution_start" }"#
        )));
    }

    /// 结果事件：id、结果首行（卡片标题）、结果开头一段（卡片展开后的摘要）都带出来；
    /// 老 sidecar 不给 headline / excerpt / id 时退回「工具名 · 耗时」，摘要为空。
    #[test]
    fn tool_result_carries_id_headline_and_excerpt() {
        let mut normalizer = Normalizer::new();
        let end = serde_json::json!({
            "type": "tool_execution_end",
            "toolCallId": "tc_7",
            "toolName": "read_paper_text",
            "isError": false,
            "durationMs": 12,
            "headline": "《Attention Is All You Need》（id=1）第 5–7 页的原文：",
            "excerpt": "《Attention Is All You Need》（id=1）第 5–7 页的原文：\n\n【第 5 页】\nThe dominant…",
        });
        let out = push_all(&mut normalizer, &[end]);
        match out.as_slice() {
            [
                AgentEvent::ToolResult {
                    id,
                    name,
                    ok,
                    brief,
                    detail,
                },
            ] => {
                assert_eq!(id, "tc_7");
                assert_eq!(name, "read_paper_text");
                assert!(ok);
                assert_eq!(
                    brief,
                    "《Attention Is All You Need》（id=1）第 5–7 页的原文："
                );
                assert!(detail.contains("【第 5 页】"), "{detail}");
            }
            other => panic!("应是一条 ToolResult，得到 {other:?}"),
        }

        // 摘要超长：截到上限。
        let long = serde_json::json!({
            "type": "tool_execution_end",
            "toolName": "read_paper_text",
            "excerpt": "长".repeat(5_000),
        });
        let out = push_all(&mut normalizer, &[long]);
        match out.as_slice() {
            [AgentEvent::ToolResult { detail, brief, .. }] => {
                assert_eq!(
                    detail.chars().count(),
                    crate::agent::backend::TOOL_DETAIL_CHARS + 1
                );
                assert!(detail.ends_with('…'));
                assert_eq!(
                    brief, "read_paper_text",
                    "没有 headline、没有耗时：只剩工具名"
                );
            }
            other => panic!("应是一条 ToolResult，得到 {other:?}"),
        }

        // 老 sidecar：没有 id、headline、excerpt。
        let plain = serde_json::json!({
            "type": "tool_execution_end",
            "toolName": "search_library",
            "isError": true,
            "durationMs": 40,
        });
        let out = push_all(&mut normalizer, &[plain]);
        match out.as_slice() {
            [
                AgentEvent::ToolResult {
                    id,
                    ok,
                    brief,
                    detail,
                    ..
                },
            ] => {
                assert_eq!(id, "");
                assert!(!ok);
                assert_eq!(brief, "search_library · 40 ms");
                assert_eq!(detail, "");
            }
            other => panic!("应是一条 ToolResult，得到 {other:?}"),
        }
    }

    #[test]
    fn tool_summary_from_args() {
        let mut normalizer = Normalizer::new();
        let event: Value = serde_json::from_str(
            r#"{ "type": "tool_execution_start", "toolName": "search_library", "args": { "query": "Deep Residual Learning for Image Recognition" } }"#,
        )
        .expect("解析");
        let out = push_all(&mut normalizer, &[event]);
        match out.as_slice() {
            [AgentEvent::ToolCall { name, summary, .. }] => {
                assert_eq!(name, "search_library");
                assert!(summary.starts_with("query="));
                assert!(summary.contains("Deep Residual"));
            }
            other => panic!("应是一条 ToolCall，得到 {other:?}"),
        }
    }
}
