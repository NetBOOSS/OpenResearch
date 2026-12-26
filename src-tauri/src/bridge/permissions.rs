//! 工具的用户确认通道（二期 E2/E3/E5，设计 5.1 的 `PermissionRequest`）。
//!
//! `ask_user` / `append_note` / `import_papers` 这些要读者点头的工具，执行时在这里
//! 挂一个请求并阻塞等回答；前端轮询 [`PermissionHub::pending`] 弹确认框，用
//! [`PermissionHub::answer`] 把读者的选择送回来。请求带超时：读者没理，就按
//! 「没有回应」拒绝，工具拿到一个明确的答复而不是永远挂着。
//!
//! 回答只有「同意（可附一句话）」和「拒绝（带原因）」两种；不在这个层面区分
//! 各工具的语义，那是 [`super::tools`] 里各个工具自己的事。

use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

/// 一条等确认的请求（前端弹框的素材）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRequest {
    pub id: i64,
    /// `ask_user` / `append_note` / `import_papers`。
    pub kind: String,
    /// 框的标题（一句话说清这是什么请求）。
    pub title: String,
    /// 正文（问题全文 / 笔记内容预览 / 要入库的清单）。
    pub body: String,
    /// `ask_user` 的备选回答；别的 kind 是空表。
    pub options: Vec<String>,
    /// 工具的原样参数（排障用；界面一般不看）。
    pub args: Value,
}

/// 读者的回答。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PermissionAnswer {
    /// 同意；`text` 是补充的一句话（ask_user 的回答 / 别的 kind 一般为空）。
    Granted { text: String },
    /// 拒绝；`reason` 给模型看（「读者取消了这次提问」这类）。
    Denied { reason: String },
}

struct Waiting {
    request: PermissionRequest,
    sender: Sender<PermissionAnswer>,
}

#[derive(Default)]
struct HubState {
    next_id: i64,
    waiting: HashMap<i64, Waiting>,
}

/// 确认通道的持有者：`AppState` 与工具桥共用同一个实例。
#[derive(Default)]
pub struct PermissionHub {
    state: Mutex<HubState>,
}

impl PermissionHub {
    pub fn new() -> Self {
        PermissionHub::default()
    }

    /// 提出请求并阻塞等回答。在工具的阻塞线程里调（桥把工具放进 `spawn_blocking`）；
    /// 超时按「读者没有回应」拒绝。注册即挂进 [`PermissionHub::pending`]，无论走哪条
    /// 路收尾（回答 / 超时）都会摘掉。
    pub fn ask(
        &self,
        kind: &str,
        title: &str,
        body: &str,
        options: Vec<String>,
        args: Value,
        timeout: Duration,
    ) -> PermissionAnswer {
        let (request, receiver) = self.register(kind, title, body, options, args);
        let answer = match receiver.recv_timeout(timeout) {
            Ok(answer) => answer,
            Err(_) => PermissionAnswer::Denied {
                reason: format!("读者 {} 秒内没有回应", timeout.as_secs()),
            },
        };
        self.settle(request.id);
        answer
    }

    fn register(
        &self,
        kind: &str,
        title: &str,
        body: &str,
        options: Vec<String>,
        args: Value,
    ) -> (PermissionRequest, Receiver<PermissionAnswer>) {
        let (sender, receiver) = channel();
        let mut state = self.state.lock().expect("permission hub lock");
        state.next_id += 1;
        let request = PermissionRequest {
            id: state.next_id,
            kind: kind.to_string(),
            title: title.to_string(),
            body: body.to_string(),
            options,
            args,
        };
        state.waiting.insert(
            request.id,
            Waiting {
                request: request.clone(),
                sender,
            },
        );
        (request, receiver)
    }

    /// 收尾：把请求从待确认列表里摘掉（已回答 / 已超时都走这里）。
    fn settle(&self, id: i64) {
        self.state
            .lock()
            .expect("permission hub lock")
            .waiting
            .remove(&id);
    }

    /// 还在等确认的请求（新的在前）。
    pub fn pending(&self) -> Vec<PermissionRequest> {
        let state = self.state.lock().expect("permission hub lock");
        let mut requests: Vec<PermissionRequest> = state
            .waiting
            .values()
            .map(|waiting| waiting.request.clone())
            .collect();
        requests.sort_by_key(|request| std::cmp::Reverse(request.id));
        requests
    }

    /// 送回答案。返回 false 表示这条已经不在了（已回答过或已超时），前端据此把框收掉。
    pub fn answer(&self, id: i64, answer: PermissionAnswer) -> bool {
        let waiting = self
            .state
            .lock()
            .expect("permission hub lock")
            .waiting
            .remove(&id);
        let Some(waiting) = waiting else {
            return false;
        };
        waiting.sender.send(answer).is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn ask_in_thread(
        hub: &PermissionHub,
    ) -> (PermissionRequest, std::thread::JoinHandle<PermissionAnswer>) {
        let (request, receiver) = hub.register(
            "ask_user",
            "问一句",
            "要不要继续？",
            vec!["要".into(), "不要".into()],
            serde_json::json!({ "question": "要不要继续？" }),
        );
        let handle =
            std::thread::spawn(
                move || match receiver.recv_timeout(Duration::from_secs(5)) {
                    Ok(answer) => answer,
                    Err(_) => PermissionAnswer::Denied {
                        reason: "等不到".into(),
                    },
                },
            );
        (request, handle)
    }

    #[test]
    fn answer_reaches_the_waiting_tool() {
        let hub = PermissionHub::new();
        assert!(hub.pending().is_empty());

        let (request, handle) = ask_in_thread(&hub);
        let pending = hub.pending();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].id, request.id);
        assert_eq!(
            pending[0].options,
            vec!["要".to_string(), "不要".to_string()]
        );

        assert!(hub.answer(request.id, PermissionAnswer::Granted { text: "要".into() }));
        assert_eq!(
            handle.join().expect("join"),
            PermissionAnswer::Granted { text: "要".into() }
        );
        assert!(hub.pending().is_empty());
    }

    #[test]
    fn answering_a_settled_request_returns_false() {
        let hub = PermissionHub::new();
        let (request, handle) = ask_in_thread(&hub);
        assert!(hub.answer(
            request.id,
            PermissionAnswer::Denied {
                reason: "取消".into()
            }
        ));
        handle.join().expect("join");
        // 第二次答（界面上重复点）不再生效。
        assert!(!hub.answer(request.id, PermissionAnswer::Granted { text: "要".into() }));
    }

    #[test]
    fn ask_times_out_as_a_denial_when_nobody_answers() {
        let hub = PermissionHub::new();
        let answer = hub.ask(
            "ask_user",
            "问一句",
            "没人理的问题",
            vec![],
            serde_json::json!({}),
            Duration::from_millis(20),
        );
        let PermissionAnswer::Denied { reason } = answer else {
            panic!("超时要按拒绝收口");
        };
        assert!(reason.contains("没有回应"), "reason: {reason}");
        assert!(hub.pending().is_empty(), "超时的请求要摘掉，别留在界面上");
    }

    #[test]
    fn ask_returns_the_answer_from_the_frontend() {
        let hub = std::sync::Arc::new(PermissionHub::new());
        let feeder = {
            let hub = std::sync::Arc::clone(&hub);
            std::thread::spawn(move || {
                // 等请求挂上来再答。
                for _ in 0..500 {
                    let pending = hub.pending();
                    if let Some(first) = pending.first() {
                        let _ = hub.answer(
                            first.id,
                            PermissionAnswer::Granted {
                                text: "继续".into(),
                            },
                        );
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(2));
                }
            })
        };
        let answer = hub.ask(
            "append_note",
            "写笔记",
            "内容预览",
            vec![],
            serde_json::json!({}),
            Duration::from_secs(5),
        );
        assert_eq!(
            answer,
            PermissionAnswer::Granted {
                text: "继续".into()
            }
        );
        feeder.join().expect("feeder");
    }
}
