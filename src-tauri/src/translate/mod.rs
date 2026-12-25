//! 整篇翻译引擎（T6.4）：分段切分、逐段翻译入缓存、失败段可单独重译。
//!
//! 缓存按 `(paper_id, segment_index)` 存一行，段原文的哈希没变就直接复用译文——
//! 重开不重译、改一段只重译那一段。同时在飞的请求数受并发度约束（默认 2，可在设置里调），
//! 每完成一段就回调一次 [`translate_all`] 的 `on_done`，调用方据此写库、报进度。
//! 译文可疑（顺着往下写、整段没翻译）的段会开着思考重来一次，见 [`looks_untranslated_or_runaway`]。

use std::collections::HashSet;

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
    /// 这一段的原文：译文是否可疑要拿它对照。
    pub source: String,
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
    TranslateJob {
        index,
        prompt,
        source: segment.text.clone(),
    }
}

/// 一段完成（或失败）的事件。
#[derive(Debug, Clone)]
pub struct SegmentOutcome {
    pub index: usize,
    pub translated: Result<String, LlmError>,
}

/// 整篇翻译过程中的一个事件（同步回调，按发生顺序）。
#[derive(Debug, Clone)]
pub enum SegmentEvent {
    /// 这一段刚派发出去，开始翻译。界面据此区分「正在译」和「排队中」。
    Started(usize),
    /// 这一段完成（或失败）。
    Done(SegmentOutcome),
}

/// 翻译全部待译段：最多 `concurrency` 段同时请求，每段完成就同步调用 `on_done`。
///
/// 只关心结果时用这个；要知道哪些段正在跑，用 [`translate_all_with_events`]。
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
    translate_all_with_events(endpoint, jobs, concurrency, disable_thinking, |event| {
        if let SegmentEvent::Done(outcome) = event {
            on_done(outcome);
        }
    })
    .await
}

/// 同 [`translate_all`]，但每段派发出去时也回调一次（[`SegmentEvent::Started`]）。
///
/// 单段失败不中断整体：失败段标记出来可以单独重译。回调里不要 `await`。
/// `disable_thinking`：让思考模型直接给译文（见 [`crate::llm::ChatOptions`]）。
pub async fn translate_all_with_events<F>(
    endpoint: &Endpoint,
    jobs: Vec<TranslateJob>,
    concurrency: usize,
    disable_thinking: bool,
    mut on_event: F,
) -> Result<(), LlmError>
where
    F: FnMut(SegmentEvent),
{
    let concurrency = concurrency.max(1);
    let total = jobs.len();
    if total == 0 {
        return Ok(());
    }
    let endpoint = endpoint.clone();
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
            in_flight += 1;
            next += 1;
            on_event(SegmentEvent::Started(job.index));
            tokio::spawn(async move {
                let translated = translate_text(
                    &endpoint,
                    &system,
                    &job.prompt,
                    &job.source,
                    disable_thinking,
                )
                .await;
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
                on_event(SegmentEvent::Done(outcome));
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
        read_timeout: None,
        timeout: std::time::Duration::from_secs(300),
    }
}

/// 译文要不要重来一次。
///
/// 关掉思考直译时，模型偶尔出两种错（都是真实冒烟里见过的）：
/// - **顺着往下写**：译完一行标题，接着编出一段根本不属于这篇论文的英文正文；
/// - **整段没翻译**：把一条参考文献原样吐回来。
///
/// 两种都好认：前者是连续一长串原文里没有的英文单词，后者是译文里一个汉字都没有、
/// 而原文是一整句英文。公式、表格数据行、半译的参考文献（题名留英文）都不算。
pub fn looks_untranslated_or_runaway(source: &str, translated: &str) -> bool {
    let source_words: HashSet<String> = latin_words(source)
        .map(|word| word.to_lowercase())
        .collect();
    let mut has_chinese = false;
    let mut runaway = false;
    // 当前这一串连续英文单词；遇到非 ASCII 字符（汉字、中文标点）就断开。
    let mut run: Vec<String> = Vec::new();
    let mut word = String::new();
    for c in translated.chars() {
        if c.is_ascii_alphabetic() {
            word.push(c);
            continue;
        }
        if !word.is_empty() {
            run.push(std::mem::take(&mut word));
        }
        if c.is_ascii() {
            continue; // 空格、标点、数字：不隔断这一串。
        }
        has_chinese |= is_han(c);
        runaway |= is_runaway(&run, &source_words);
        run.clear();
    }
    runaway |= is_runaway(&run, &source_words);
    runaway || (!has_chinese && source_words.len() >= 8)
}

fn is_han(c: char) -> bool {
    ('\u{4e00}'..='\u{9fff}').contains(&c)
}

/// 一串连续英文单词（≥ 10 个）里，原文中找不到的过半：模型在自己写正文。
fn is_runaway(run: &[String], source_words: &HashSet<String>) -> bool {
    run.len() >= 10
        && run
            .iter()
            .filter(|word| !source_words.contains(&word.to_lowercase()))
            .count()
            * 2
            > run.len()
}

/// 英文单词（只认 ASCII 字母；带连字符的词拆成两个）。
fn latin_words(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| !c.is_ascii_alphabetic())
        .filter(|word| !word.is_empty())
}

/// 一段的译文：先按给定方式直译；结果可疑、而且换得了方式时，开着思考重来一次。
///
/// 重来这一下值得花：思考模式下模型先想清楚「这只是一行标题 / 这是一条参考文献」，
/// 实测两种错都能改对。重来之后仍然可疑，就留短的那个——错的内容少一些。
async fn translate_text(
    endpoint: &Endpoint,
    system: &str,
    prompt: &str,
    source: &str,
    disable_thinking: bool,
) -> Result<String, LlmError> {
    let messages = [ChatMessage::system(system), ChatMessage::user(prompt)];
    let first = llm::chat_once(endpoint, &messages, &options(disable_thinking))
        .await?
        .content;
    if !disable_thinking || !looks_untranslated_or_runaway(source, &first) {
        return Ok(first);
    }
    let second = llm::chat_once(endpoint, &messages, &options(false))
        .await?
        .content;
    let still_wrong = looks_untranslated_or_runaway(source, &second);
    Ok(
        if still_wrong && second.chars().count() > first.chars().count() {
            first
        } else {
            second
        },
    )
}

/// 翻译单段（重译用）：同步等待结果。
pub async fn translate_one(
    endpoint: &Endpoint,
    segments: &[Segment],
    index: usize,
    disable_thinking: bool,
) -> Result<String, LlmError> {
    let job = build_job(segments, index);
    translate_text(
        endpoint,
        &prompts::translation().system,
        &job.prompt,
        &job.source,
        disable_thinking,
    )
    .await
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
    use crate::llm::mock::{MockServer, RecordedRequest, Scripted};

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
    async fn segments_report_when_they_start_and_when_they_finish() {
        // 每个请求都要等一会儿：并发 2 时，第 3 段要等前两段里有一段完成才会派发。
        let server = MockServer::start(move |_| {
            let mut scripted = answer("译文");
            scripted.delay_before = std::time::Duration::from_millis(60);
            scripted
        });
        let endpoint = endpoint_of(&server);
        let jobs = (0..3)
            .map(|i| build_job(&segments_from("一段。\n\n二段。\n\n三段。"), i))
            .collect::<Vec<_>>();
        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = std::sync::Arc::clone(&events);

        translate_all_with_events(&endpoint, jobs, 2, true, |event| {
            let label = match &event {
                SegmentEvent::Started(index) => format!("start {index}"),
                SegmentEvent::Done(outcome) => format!("done {}", outcome.index),
            };
            sink.lock().expect("events lock").push(label);
        })
        .await
        .expect("translate");

        let events = events.lock().expect("events lock").clone();
        assert_eq!(events.len(), 6, "{events:?}");
        // 先派发并发度允许的两段；之后每完成一段，才派发下一段。
        assert_eq!(&events[..2], &["start 0", "start 1"], "{events:?}");
        assert!(events[2].starts_with("done "), "{events:?}");
        assert_eq!(events[3], "start 2", "{events:?}");
        assert!(
            events[4..].iter().all(|event| event.starts_with("done ")),
            "{events:?}"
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
        let segments = segments_from("一段。\n\n二段。");
        let jobs = (0..2).map(|i| build_job(&segments, i)).collect::<Vec<_>>();

        translate_all(&endpoint_of(&server), jobs, 2, true, |_| {})
            .await
            .expect("translate");
        translate_one(&endpoint_of(&server), &segments, 0, true)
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

    /// mock 的正常应答，正文换成 `content`。
    fn answer(content: &'static str) -> Scripted {
        Scripted::json(
            200,
            &serde_json::json!({
                "choices": [{
                    "message": { "role": "assistant", "content": content },
                    "finish_reason": "stop"
                }]
            })
            .to_string(),
        )
    }

    /// 按 Splash 的写法关思考的端点（`chat_template_kwargs`）。
    fn endpoint_of(server: &MockServer) -> Endpoint {
        Endpoint::new(format!("{}/v1", server.base_url), "", "test-model")
            .with_thinking_style(crate::llm::ThinkingStyle::ChatTemplateKwargs)
    }

    /// 这条请求带没带「不思考」。
    fn is_thinking_off(request: &RecordedRequest) -> bool {
        request.json().get("chat_template_kwargs").is_some()
    }

    const HEADING: &str = "3. METHODOLOGY";
    /// 模型顺着标题往下写：编出一段原文里没有的英文正文（真实冒烟里出现过）。
    const RUNAWAY: &str = "3. 方法\n\nThe proposed model is named as the \"Deep Complex-valued Neural Network\" (DeepCVNN). The architecture of the DeepCVNN is shown in Fig. 2. The DeepCVNN consists of an input layer, several complex-valued hidden layers and an output layer.";
    /// 一条参考文献，原样吐回来就是没翻译。
    const REFERENCE: &str = "[5] Wenhan Xiong, Mo Yu, Shiyu Chang, Xiaoxiao Guo, and William Yang Wang, “One-shot relational learning for knowledge graphs,” arXiv preprint arXiv:1808.09040, 2018.";
    const REFERENCE_TRANSLATED: &str = "[5] Wenhan Xiong、Mo Yu、Shiyu Chang、Xiaoxiao Guo 与 William Yang Wang，「知识图谱的单次关系学习（One-shot relational learning for knowledge graphs）」，arXiv 预印本 arXiv:1808.09040，2018。";

    #[test]
    fn runaway_continuation_and_untranslated_prose_look_wrong() {
        assert!(looks_untranslated_or_runaway(HEADING, RUNAWAY));
        assert!(looks_untranslated_or_runaway(REFERENCE, REFERENCE));
    }

    #[test]
    fn formulas_tables_and_partly_translated_entries_look_fine() {
        for (source, translated) in [
            (
                "NELL MRR Hits@10 Hits@5 Hits@1",
                "NELL MRR Hits@10 Hits@5 Hits@1",
            ),
            (
                "GMatching [5] 0.176 0.294 0.233 0.113",
                "GMatching [5] 0.176 0.294 0.233 0.113",
            ),
            (
                "score = TransE( hq , r, tc)",
                "$$\\text{score} = \\text{TransE}(h_q, r, t_c)$$",
            ),
            (
                "3.2. Diffusion Processor",
                "3.2. 扩散处理器（Diffusion Processor）",
            ),
            (REFERENCE, REFERENCE_TRANSLATED),
            (
                "Knowledge Graphs have become fundamental infrastructure.",
                "知识图谱已成为基础性基础设施",
            ),
        ] {
            assert!(
                !looks_untranslated_or_runaway(source, translated),
                "{translated}"
            );
        }
    }

    #[tokio::test]
    async fn runaway_translation_is_retried_with_thinking() {
        let server = MockServer::start(move |request| {
            if is_thinking_off(request) {
                answer(RUNAWAY)
            } else {
                answer("3. 方法")
            }
        });
        let endpoint = endpoint_of(&server);
        let segments = segments_from("Introduction text.\n\n3. METHODOLOGY");
        assert_eq!(segments.len(), 2, "{segments:?}");

        let translated = translate_one(&endpoint, &segments, 1, true)
            .await
            .expect("translate one");

        assert_eq!(translated, "3. 方法");
        let requests = server.requests();
        assert_eq!(requests.len(), 2, "可疑的译文要重来一次");
        assert!(
            !is_thinking_off(&requests[1]),
            "重来时开着思考：模型想过一轮才不会顺着往下写"
        );
    }

    #[tokio::test]
    async fn untranslated_prose_is_retried_with_thinking() {
        let server = MockServer::start(move |request| {
            if is_thinking_off(request) {
                answer(REFERENCE)
            } else {
                answer(REFERENCE_TRANSLATED)
            }
        });
        let endpoint = endpoint_of(&server);
        let segments = segments_from(&format!("Introduction text.\n\n{REFERENCE}"));

        let translated = translate_one(&endpoint, &segments, 1, true)
            .await
            .expect("translate one");

        assert_eq!(translated, REFERENCE_TRANSLATED);
        assert_eq!(server.requests().len(), 2);
    }

    #[tokio::test]
    async fn clean_translation_is_asked_once() {
        let server = MockServer::start(move |_| answer("译文"));
        let endpoint = endpoint_of(&server);
        let segments = segments_from("First paragraph.\n\nSecond paragraph.");
        let jobs = (0..2).map(|i| build_job(&segments, i)).collect::<Vec<_>>();

        translate_all(&endpoint, jobs, 2, true, |_| {})
            .await
            .expect("translate");
        translate_one(&endpoint, &segments, 0, true)
            .await
            .expect("translate one");

        assert_eq!(server.requests().len(), 3, "正常的译文不该重来");
    }

    #[tokio::test]
    async fn no_retry_when_thinking_was_not_disabled() {
        let server = MockServer::start(move |_| answer(RUNAWAY));
        let endpoint = endpoint_of(&server);
        let segments = segments_from("Introduction text.\n\n3. METHODOLOGY");

        let translated = translate_one(&endpoint, &segments, 1, false)
            .await
            .expect("translate one");

        assert_eq!(translated, RUNAWAY);
        assert_eq!(
            server.requests().len(),
            1,
            "这次本来就是开着思考译的，无从重来"
        );
    }

    #[tokio::test]
    async fn whole_paper_retries_suspicious_segments_too() {
        let server = MockServer::start(move |request| {
            let body = request.json();
            let is_heading = body["messages"][1]["content"]
                .as_str()
                .is_some_and(|text| text.contains("第 2 段"));
            match (is_heading, is_thinking_off(request)) {
                (true, true) => answer(RUNAWAY),
                (true, false) => answer("3. 方法"),
                (false, _) => answer("译文"),
            }
        });
        let endpoint = endpoint_of(&server);
        let segments = segments_from("Introduction text.\n\n3. METHODOLOGY");
        let jobs = (0..2).map(|i| build_job(&segments, i)).collect::<Vec<_>>();

        let mut outcomes = Vec::new();
        translate_all(&endpoint, jobs, 2, true, |outcome| outcomes.push(outcome))
            .await
            .expect("translate");

        outcomes.sort_by_key(|outcome| outcome.index);
        let translated = outcomes
            .iter()
            .map(|outcome| outcome.translated.clone().expect("ok"))
            .collect::<Vec<_>>();
        assert_eq!(translated, ["译文", "3. 方法"]);
        // 标题那一段问了两次。
        assert_eq!(server.requests().len(), 3);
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
