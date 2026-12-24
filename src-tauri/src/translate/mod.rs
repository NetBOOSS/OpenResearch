//! 整篇翻译引擎（T6.4）：分段切分、逐段翻译入缓存、失败段可单独重译。
//!
//! 缓存按 `(paper_id, segment_index)` 存一行，段原文的哈希没变就直接复用译文——
//! 重开不重译、改一段只重译那一段。并发度受信号量约束（默认 2，可在设置里调），
//! 每完成一段就回调一次 [`translate_all`] 的 `on_done`，调用方据此写库、报进度。

use rusqlite::Connection;
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::llm::context::PaperContext;
use crate::llm::segment::Segment;
use crate::llm::{self, ChatMessage, ChatOptions, Endpoint, LlmError, prompts};

/// 整篇翻译的默认并发段数。本地引擎吞吐有限，太高只会互相拖慢。
pub const DEFAULT_CONCURRENCY: usize = 2;
/// 设置表里的并发度键。
pub const SETTING_CONCURRENCY: &str = "translation_concurrency";

/// 一段的缓存状态（与前端展示对应）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationSegment {
    pub paper_id: i64,
    pub segment_index: i64,
    pub source_text: String,
    pub translated_text: String,
    /// pending / running / done / failed
    pub status: String,
    pub model: String,
    pub updated_at: String,
}

fn sha256_hex(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
}

/// 读出某文献的全部段落缓存（按段序升序；还没有任何缓存时为空）。
pub fn list_segments(conn: &Connection, paper_id: i64) -> Result<Vec<TranslationSegment>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT paper_id, segment_index, source_text, translated_text, status, model, updated_at
             FROM translations WHERE paper_id = ?1 ORDER BY segment_index",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([paper_id], row_to_segment)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// 把切分结果与缓存对齐：
/// - 库里没有的段 → 插入 pending；
/// - 段序存在且原文哈希相同、状态 done → 保留译文（不重译）；
/// - 哈希变了（或译文是空的失败段）→ 重置为 pending；
/// - 库里多出来的段（全文变短了）→ 删除。
///
/// 返回需要翻译的段序。
pub fn sync_segments(
    conn: &Connection,
    paper_id: i64,
    segments: &[Segment],
) -> Result<Vec<usize>, String> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("开启事务失败：{e}"))?;
    tx.execute(
        "DELETE FROM translations WHERE paper_id = ?1 AND segment_index >= ?2",
        [paper_id, segments.len() as i64],
    )
    .map_err(|e| format!("同步段落失败：{e}"))?;

    let mut pending = Vec::new();
    for segment in segments {
        let hash = sha256_hex(&segment.text);
        let existing: Option<(String, String)> = tx
            .query_row(
                "SELECT source_hash, status FROM translations
                 WHERE paper_id = ?1 AND segment_index = ?2",
                rusqlite::params![paper_id, segment.index as i64],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map(Some)
            .unwrap_or(None);
        match existing {
            Some((stored_hash, status)) if stored_hash == hash && status == "done" => {}
            Some(_) => {
                tx.execute(
                    "UPDATE translations
                     SET source_hash = ?3, source_text = ?4, translated_text = '', status = 'pending', model = '', updated_at = datetime('now')
                     WHERE paper_id = ?1 AND segment_index = ?2",
                    rusqlite::params![paper_id, segment.index as i64, hash, segment.text],
                )
                .map_err(|e| format!("同步段落失败：{e}"))?;
                pending.push(segment.index);
            }
            None => {
                tx.execute(
                    "INSERT INTO translations(paper_id, segment_index, source_hash, source_text, status)
                     VALUES (?1, ?2, ?3, ?4, 'pending')",
                    rusqlite::params![paper_id, segment.index as i64, hash, segment.text],
                )
                .map_err(|e| format!("同步段落失败：{e}"))?;
                pending.push(segment.index);
            }
        }
    }
    tx.commit().map_err(|e| format!("同步段落失败：{e}"))?;
    Ok(pending)
}

/// 标记一段为 running（重开时把上次中断的 running 段复位由 [`reset_running`] 处理）。
pub fn set_status(
    conn: &Connection,
    paper_id: i64,
    segment_index: i64,
    status: &str,
) -> Result<(), String> {
    conn.execute(
        "UPDATE translations SET status = ?3, updated_at = datetime('now')
         WHERE paper_id = ?1 AND segment_index = ?2",
        rusqlite::params![paper_id, segment_index, status],
    )
    .map_err(|e| format!("更新段落状态失败：{e}"))?;
    Ok(())
}

/// 保存一段译文。
pub fn save_translation(
    conn: &Connection,
    paper_id: i64,
    segment_index: i64,
    translated: &str,
    model: &str,
) -> Result<(), String> {
    conn.execute(
        "UPDATE translations
         SET translated_text = ?3, status = 'done', model = ?4, updated_at = datetime('now')
         WHERE paper_id = ?1 AND segment_index = ?2",
        rusqlite::params![paper_id, segment_index, translated, model],
    )
    .map_err(|e| format!("保存译文失败：{e}"))?;
    Ok(())
}

/// 进程上次中断可能留下 running 段：使用前复位为 pending。
pub fn reset_running(conn: &Connection, paper_id: i64) -> Result<usize, String> {
    conn.execute(
        "UPDATE translations SET status = 'pending' WHERE paper_id = ?1 AND status = 'running'",
        [paper_id],
    )
    .map_err(|e| format!("复位中断段落失败：{e}"))
}

/// 一段翻译任务（prompt 在派发前就绪，任务里只做网络请求）。
#[derive(Debug, Clone)]
pub struct TranslateJob {
    pub index: usize,
    pub prompt: String,
}

/// 为每段构建 user prompt（含段号与上段结尾，帮助术语衔接）。
pub fn build_job(segments: &[Segment], index: usize) -> TranslateJob {
    let segment = &segments[index];
    let prev_tail: String = if index == 0 {
        "（这是第一段）".to_string()
    } else {
        let tail: String = segments[index - 1]
            .text
            .chars()
            .rev()
            .take(60)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        format!("…{tail}")
    };
    let prompt = prompts::fill(
        prompts::translation().user("paragraph").unwrap_or_default(),
        &[
            ("index", &(index + 1).to_string()),
            ("total", &segments.len().to_string()),
            ("prev_tail", prev_tail.as_str()),
            ("source", segment.text.as_str()),
        ],
    );
    TranslateJob { index, prompt }
}

/// 一段完成（或失败）的事件。
#[derive(Debug, Clone)]
pub struct SegmentOutcome {
    pub index: usize,
    pub translated: Result<String, LlmError>,
}

/// 翻译全部待译段：最多 `concurrency` 段同时请求，每段完成就同步调用 `on_done`。
///
/// 单段失败不中断整体：失败段标记出来可以单独重译。回调里不要 `await`。
/// `disable_thinking`：让思考模型直接给译文（见 [`crate::llm::ChatOptions`]）。
pub async fn translate_all<F>(
    endpoint: &Endpoint,
    jobs: Vec<TranslateJob>,
    concurrency: usize,
    disable_thinking: bool,
    mut on_done: F,
) -> Result<(), LlmError>
where
    F: FnMut(SegmentOutcome),
{
    let concurrency = concurrency.max(1);
    let total = jobs.len();
    if total == 0 {
        return Ok(());
    }
    let endpoint = endpoint.clone();
    let options = options(disable_thinking);
    let system = prompts::translation().system.clone();

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut next = 0usize;
    let mut in_flight = 0usize;
    let mut finished = 0usize;
    while finished < total {
        while in_flight < concurrency && next < total {
            let job = jobs[next].clone();
            let tx = tx.clone();
            let endpoint = endpoint.clone();
            let system = system.clone();
            let options = options.clone();
            in_flight += 1;
            next += 1;
            tokio::spawn(async move {
                let messages = [ChatMessage::system(system), ChatMessage::user(job.prompt)];
                let outcome = llm::chat_once(&endpoint, &messages, &options).await;
                let translated = outcome.map(|o| o.content);
                let _ = tx.send(SegmentOutcome {
                    index: job.index,
                    translated,
                });
            });
        }
        match rx.recv().await {
            Some(outcome) => {
                in_flight -= 1;
                finished += 1;
                on_done(outcome);
            }
            None => break,
        }
    }
    Ok(())
}

/// 翻译请求的参数：低温度求稳。`disable_thinking` 为真时让模型直接给译文、不先思考——
/// 翻译一段用不着长篇推理：思考模型会先想再写，每段都要多等一轮，整篇几百段就攒成了分钟。
fn options(disable_thinking: bool) -> ChatOptions {
    ChatOptions {
        // 译文长度不可预估（关不掉思考的模型还会先思考）：不设 token 上限，靠读超时兜底。
        max_tokens: None,
        temperature: Some(0.1),
        disable_thinking,
        timeout: std::time::Duration::from_secs(300),
    }
}

/// 翻译单段（重译用）：同步等待结果。
pub async fn translate_one(
    endpoint: &Endpoint,
    segments: &[Segment],
    index: usize,
    disable_thinking: bool,
) -> Result<String, LlmError> {
    let job = build_job(segments, index);
    let messages = [
        ChatMessage::system(prompts::translation().system.clone()),
        ChatMessage::user(job.prompt),
    ];
    llm::chat_once(endpoint, &messages, &options(disable_thinking))
        .await
        .map(|outcome| outcome.content)
}

fn row_to_segment(row: &rusqlite::Row<'_>) -> rusqlite::Result<TranslationSegment> {
    Ok(TranslationSegment {
        paper_id: row.get(0)?,
        segment_index: row.get(1)?,
        source_text: row.get(2)?,
        translated_text: row.get(3)?,
        status: row.get(4)?,
        model: row.get(5)?,
        updated_at: row.get(6)?,
    })
}

/// 从设置读并发度（缺省或非法时用默认值）。
pub fn concurrency_from_setting(value: Option<&str>) -> usize {
    value
        .and_then(|v| v.trim().parse::<usize>().ok())
        .filter(|n| (1..=8).contains(n))
        .unwrap_or(DEFAULT_CONCURRENCY)
}

/// 文献上下文（供报告/展示用，引擎本身不依赖它）。
pub fn paper_context_of(paper: &crate::paper::list::PaperRecord) -> PaperContext {
    PaperContext {
        title: paper.title.clone(),
        authors: paper.authors.clone(),
        year: paper.year,
        journal: paper.journal.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::mock::{MockServer, Scripted};

    fn setup() -> (Connection, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = Connection::open(dir.path().join("t.db")).expect("open");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        conn.execute_batch(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (1, 'p', 'papers/a.pdf', 'h', 1);",
        )
        .expect("seed");
        (conn, dir)
    }

    fn segments_from(text: &str) -> Vec<Segment> {
        crate::llm::segment::split_into_segments(text)
    }

    fn status_of(conn: &Connection, index: i64) -> (String, String) {
        conn.query_row(
            "SELECT status, translated_text FROM translations WHERE paper_id = 1 AND segment_index = ?1",
            [index],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("row")
    }

    #[test]
    fn sync_inserts_pending_and_keeps_done_segments() {
        let (conn, _dir) = setup();
        let segments = segments_from("第一段。\n\n第二段。");
        let pending = sync_segments(&conn, 1, &segments).expect("sync");
        assert_eq!(pending, vec![0, 1]);
        assert_eq!(status_of(&conn, 0).0, "pending");

        save_translation(&conn, 1, 0, "译好的第一段", "m").expect("save");
        save_translation(&conn, 1, 1, "译好的第二段", "m").expect("save");

        // 同样的全文再同步：两段都复用，不需要重译。
        let pending = sync_segments(&conn, 1, &segments).expect("sync");
        assert!(pending.is_empty(), "{pending:?}");
        assert_eq!(status_of(&conn, 0).1, "译好的第一段");

        // 改了第二段的原文：只有它变回 pending。
        let changed = segments_from("第一段。\n\n第二段（改动后）。");
        let pending = sync_segments(&conn, 1, &changed).expect("sync");
        assert_eq!(pending, vec![1]);
        assert_eq!(status_of(&conn, 0).1, "译好的第一段");
        assert_eq!(status_of(&conn, 1).0, "pending");
    }

    #[test]
    fn sync_removes_trailing_segments_when_text_shrinks() {
        let (conn, _dir) = setup();
        let long = segments_from("一。\n\n二。\n\n三。");
        sync_segments(&conn, 1, &long).expect("sync");
        assert_eq!(list_segments(&conn, 1).expect("list").len(), 3);

        let short = segments_from("一。\n\n二。");
        sync_segments(&conn, 1, &short).expect("sync");
        let stored = list_segments(&conn, 1).expect("list");
        assert_eq!(stored.len(), 2);
        assert_eq!(stored[1].source_text, "二。");
    }

    #[test]
    fn failed_segments_are_retried_on_sync() {
        let (conn, _dir) = setup();
        let segments = segments_from("一。\n\n二。");
        sync_segments(&conn, 1, &segments).expect("sync");
        save_translation(&conn, 1, 0, "译文一", "m").expect("save");
        save_translation(&conn, 1, 1, "译文二", "m").expect("save");
        set_status(&conn, 1, 0, "failed").expect("fail");
        // 与已完成的段混在一起时：只有失败的那段重新排队。
        let pending = sync_segments(&conn, 1, &segments).expect("sync");
        assert_eq!(pending, vec![0]);
        // 从未翻译过的段（pending）照常排队。
        set_status(&conn, 1, 1, "pending").expect("reset");
        let pending = sync_segments(&conn, 1, &segments).expect("sync");
        assert_eq!(pending, vec![0, 1]);
    }

    #[test]
    fn interrupted_running_segments_reset_to_pending() {
        let (conn, _dir) = setup();
        let segments = segments_from("一。\n\n二。");
        sync_segments(&conn, 1, &segments).expect("sync");
        set_status(&conn, 1, 0, "running").expect("running");
        assert_eq!(reset_running(&conn, 1).expect("reset"), 1);
        assert_eq!(status_of(&conn, 0).0, "pending");
    }

    #[test]
    fn build_job_references_previous_segment_tail() {
        let segments = segments_from("First paragraph content here.\n\nSecond paragraph content.");
        let job = build_job(&segments, 1);
        assert!(job.prompt.contains("第 2 段 / 共 2 段"), "{}", job.prompt);
        assert!(
            job.prompt.contains("First paragraph content here."),
            "{}",
            job.prompt
        );
        assert!(job.prompt.contains("Second paragraph content."));
        let first = build_job(&segments, 0);
        assert!(first.prompt.contains("这是第一段"), "{}", first.prompt);
    }

    #[tokio::test]
    async fn translate_all_respects_the_concurrency_limit_and_reports_each_segment() {
        let server = MockServer::start(move |_| Scripted {
            // 每个响应都慢一点，让并发窗口可观测。
            delay_before: std::time::Duration::from_millis(120),
            ..Scripted::json(
                200,
                r#"{"choices":[{"message":{"role":"assistant","content":"译文"},"finish_reason":"stop"}]}"#,
            )
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "", "test-model");
        let jobs = (0..5)
            .map(|i| {
                build_job(
                    &segments_from("一段。\n\n二段。\n\n三段。\n\n四段。\n\n五段。"),
                    i,
                )
            })
            .collect::<Vec<_>>();

        let mut reported = Vec::new();
        translate_all(&endpoint, jobs, 2, false, |outcome| {
            reported.push((outcome.index, outcome.translated.is_ok()));
        })
        .await
        .expect("translate");

        assert_eq!(reported.len(), 5);
        assert!(reported.iter().all(|(_, ok)| *ok), "{reported:?}");
        // 并发被压在 2：峰值不能超过限制。
        assert!(
            server.peak_concurrency() <= 2,
            "peak = {}",
            server.peak_concurrency()
        );
        assert!(
            server.peak_concurrency() >= 2,
            "限制为 2 时应真正并发（peak = {}）",
            server.peak_concurrency()
        );
        // 5 段全部完成。
        assert_eq!(server.requests().len(), 5);
    }

    #[tokio::test]
    async fn translate_all_failure_does_not_stop_other_segments() {
        let server = MockServer::start(move |request| {
            let body = request.json();
            let is_second = body["messages"][1]["content"]
                .as_str()
                .is_some_and(|text| text.contains("第 2 段"));
            if is_second {
                Scripted::json(500, r#"{"error":{"message":"boom"}}"#)
            } else {
                Scripted::json(
                    200,
                    r#"{"choices":[{"message":{"role":"assistant","content":"译文"},"finish_reason":"stop"}]}"#,
                )
            }
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "", "test-model");
        let jobs = (0..3)
            .map(|i| build_job(&segments_from("一段。\n\n二段。\n\n三段。"), i))
            .collect::<Vec<_>>();

        let mut outcomes = Vec::new();
        translate_all(&endpoint, jobs, 3, false, |outcome| outcomes.push(outcome))
            .await
            .expect("translate");

        assert_eq!(outcomes.len(), 3);
        let failed = outcomes
            .iter()
            .filter(|o| o.translated.is_err())
            .map(|o| o.index)
            .collect::<Vec<_>>();
        assert_eq!(failed, vec![1], "只有第 2 段失败");
        assert!(
            outcomes
                .iter()
                .filter(|o| o.index != 1)
                .all(|o| o.translated.is_ok())
        );
    }

    #[tokio::test]
    async fn translation_requests_can_skip_thinking() {
        let server = MockServer::start(move |_| {
            Scripted::json(
                200,
                r#"{"choices":[{"message":{"role":"assistant","content":"译文"},"finish_reason":"stop"}]}"#,
            )
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "", "test-model");
        let segments = segments_from("一段。\n\n二段。");
        let jobs = (0..2).map(|i| build_job(&segments, i)).collect::<Vec<_>>();

        translate_all(&endpoint, jobs, 2, true, |_| {})
            .await
            .expect("translate");
        translate_one(&endpoint, &segments, 0, true)
            .await
            .expect("translate one");

        // 整篇与单段重译的请求都带上「不思考」。
        assert_eq!(server.requests().len(), 3);
        for request in server.requests() {
            assert_eq!(
                request.json()["chat_template_kwargs"],
                serde_json::json!({ "enable_thinking": false })
            );
        }
    }

    #[test]
    fn concurrency_setting_is_clamped() {
        assert_eq!(concurrency_from_setting(None), DEFAULT_CONCURRENCY);
        assert_eq!(concurrency_from_setting(Some("3")), 3);
        assert_eq!(concurrency_from_setting(Some("0")), DEFAULT_CONCURRENCY);
        assert_eq!(concurrency_from_setting(Some("99")), DEFAULT_CONCURRENCY);
        assert_eq!(concurrency_from_setting(Some("abc")), DEFAULT_CONCURRENCY);
        assert_eq!(concurrency_from_setting(Some(" 2 ")), 2);
    }
}
