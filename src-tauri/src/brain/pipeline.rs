//! M1 抽取执行器：一篇文献从「拿得到页缓存」到「三元组落库」的完整过程。
//!
//! 与 spike 版（P4S 的 `extract_paper`）的差别：批次行先建（running）并逐段留痕
//! （进度 + 已耗 token，中途退出也能看到抽到哪）；段失败**重试一次**，仍失败整篇
//! 报 Err（队列层标 failed 可手动重抽）；同内容指纹的完整批次直接跳过（不调模型）。
//! 全程只在读写库的瞬间拿锁，等模型响应时不持库锁。

use std::time::Duration;

use serde::Serialize;

use crate::brain::extract;
use crate::brain::{RunMeta, StoreOutcome, TripleInput};
use crate::db::Db;
use crate::llm::{self, ChatOptions, ChatOutcome, Endpoint};

/// 每段的最大尝试次数：初次 + 失败后重试一次（工单口径「失败分批重试一次」）。
const MAX_ATTEMPTS: usize = 2;

/// 非流式请求的总超时：单段回复（紧凑 JSON，≤12 条）用不了 spike 时的余量。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(180);

/// 一次抽取的结果摘要（证据 JSON 与队列状态的数据源）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractionOutcome {
    pub paper_id: i64,
    pub fingerprint: String,
    pub segments_total: usize,
    pub triples: usize,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    /// 被引用噪声规则拦下的条目数（prompt 侧拦掉的不在此列）。
    pub noise_filtered: usize,
    /// 解析不出 JSON 的段数（计为空段，不算失败）。
    pub parse_failed_segments: usize,
    /// 内容指纹与已有完整批次相同，整篇没调模型。
    pub skipped_same_fingerprint: bool,
    /// 落库的去重读数。
    pub stored: StoreOutcome,
}

/// 对一篇文献执行完整抽取。段级失败重试一次仍失败 → 批次标 failed 并返回 Err
/// （错误文案给队列的 `last_error`）。
pub async fn extract_paper(
    db: &Db,
    endpoint: &Endpoint,
    provider_name: &str,
    paper_id: i64,
) -> Result<ExtractionOutcome, String> {
    // ── 准备：读篇名与页缓存、算指纹、按指纹增量短路、建批次行 ──
    let (title, pages, fingerprint, run_id) = {
        let conn = db.lock().map_err(|e| e.to_string())?;
        let title: String = conn
            .query_row("SELECT title FROM papers WHERE id = ?1", [paper_id], |r| r.get(0))
            .map_err(|_| format!("文献不存在：id={paper_id}"))?;
        let pages = crate::paper::pages::page_texts_in_range(&conn, paper_id, 1, 1_000_000)?;
        if pages.is_empty() {
            return Err(format!("文献《{title}》还没有页文本缓存，等打开或补齐后再抽"));
        }
        let fingerprint = extract::content_fingerprint(&pages);
        let done_same: Option<i64> = conn
            .query_row(
                "SELECT id FROM kg_runs WHERE paper_id = ?1 AND fingerprint = ?2 AND status = 'done'",
                rusqlite::params![paper_id, fingerprint],
                |r| r.get(0),
            )
            .ok();
        if done_same.is_some() {
            return Ok(ExtractionOutcome {
                paper_id,
                fingerprint,
                segments_total: 0,
                triples: 0,
                prompt_tokens: 0,
                completion_tokens: 0,
                noise_filtered: 0,
                parse_failed_segments: 0,
                skipped_same_fingerprint: true,
                stored: StoreOutcome {
                    entities: 0,
                    relations: 0,
                    skipped_same_fingerprint: true,
                },
            });
        }
        // 重抽同一个指纹时这一行是上一轮留下的（被「重新抽取」顶成 failed）：进度从头算，
        // 不然第一段做完之前状态行先亮出上一轮的「x/x」（五期 E-2 取证时抓到「抽取中 41/41」）。
        // 用量、三元组数不动：抽没成的时候上一轮的读数还留在行里。
        conn.execute(
            "INSERT INTO kg_runs(paper_id, fingerprint, provider_name, model, status)
             VALUES (?1, ?2, ?3, ?4, 'running')
             ON CONFLICT(paper_id, fingerprint) DO UPDATE SET
                 status = 'running', provider_name = excluded.provider_name,
                 model = excluded.model, error = '', started_at = datetime('now'),
                 segments_done = 0",
            rusqlite::params![paper_id, fingerprint, provider_name, endpoint.model],
        )
        .map_err(|e| format!("记录抽取批次失败：{e}"))?;
        let run_id: i64 = conn
            .query_row(
                "SELECT id FROM kg_runs WHERE paper_id = ?1 AND fingerprint = ?2",
                rusqlite::params![paper_id, fingerprint],
                |r| r.get(0),
            )
            .map_err(|e| format!("回查批次失败：{e}"))?;
        (title, pages, fingerprint, run_id)
    };

    let segments = extract::segment_pages(&pages, extract::SEGMENT_TARGET_CHARS);
    {
        let conn = db.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE kg_runs SET segments_total = ?2 WHERE id = ?1",
            rusqlite::params![run_id, segments.len() as i64],
        )
        .map_err(|e| format!("更新分段总数失败：{e}"))?;
    }

    // ── 逐段抽取：等模型时不持锁；每段落一次进度 ──
    let options = ChatOptions {
        max_tokens: Some(4000),
        disable_thinking: true,
        timeout: REQUEST_TIMEOUT,
        ..ChatOptions::default()
    };
    let mut triples: Vec<TripleInput> = Vec::new();
    let mut prompt_tokens = 0u64;
    let mut completion_tokens = 0u64;
    let mut noise_filtered = 0usize;
    let mut parse_failed_segments = 0usize;

    for (index, segment) in segments.iter().enumerate() {
        let messages = extract::build_messages(&title, segment);
        let mut parsed_any = false;
        let mut json_broken = false;
        for attempt in 1..=MAX_ATTEMPTS {
            if attempt > 1 {
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
            let outcome = match llm::chat_once(endpoint, &messages, &options).await {
                Ok(outcome) => outcome,
                Err(error) => {
                    if attempt == MAX_ATTEMPTS {
                        let message = format!("段 {} 两次调用都失败：{error}", segment.no);
                        mark_run_failed(db, run_id, &message)?;
                        return Err(message);
                    }
                    continue;
                }
            };
            accumulate_usage(&mut prompt_tokens, &mut completion_tokens, &outcome);
            let (parsed, report) = extract::parse_triples(&outcome.content);
            if parsed.len() + report.skipped > 0 {
                noise_filtered += report.noise;
                triples.extend(parsed.iter().map(|t| TripleInput::from_parsed(t, segment)));
                parsed_any = true;
                break;
            }
            // 一条条目都没有：不像 JSON（如「本段没有关系」的说明）就接受为零条段；
            // 像 JSON 却解析不出按失败重试。
            if !looks_like_json(&outcome.content) {
                break;
            }
            json_broken = true;
        }
        if !parsed_any && json_broken {
            parse_failed_segments += 1;
        }
        let conn = db.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE kg_runs SET segments_done = ?2, prompt_tokens = ?3, completion_tokens = ?4
             WHERE id = ?1",
            rusqlite::params![run_id, (index + 1) as i64, prompt_tokens as i64, completion_tokens as i64],
        )
        .map_err(|e| format!("更新进度失败：{e}"))?;
    }

    // 重抽一轮下来一条都没抽到：不清上一轮。落库是按篇替换（见 store_triples），
    // 照常落库会把好端端的图谱清空，所以按失败处理——上一轮的结果原样留着，
    // 状态条上能看到原因，读者可以再试。这篇本来就没有三元组（第一次抽）时照常落空批次。
    if triples.is_empty() {
        let had_some = {
            let conn = db.lock().map_err(|e| e.to_string())?;
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM kg_relations WHERE paper_id = ?1)",
                [paper_id],
                |r| r.get::<_, bool>(0),
            )
            .map_err(|e| e.to_string())?
        };
        if had_some {
            let message = "这一轮一条三元组都没抽到，上一轮的结果保留；可稍后重抽".to_string();
            mark_run_failed(db, run_id, &message)?;
            return Err(message);
        }
    }

    // ── 落库：清旧轮 + 写新批次 + 批次置 done ──
    let meta = RunMeta {
        fingerprint: fingerprint.clone(),
        provider_name: provider_name.to_string(),
        model: endpoint.model.clone(),
        segments_total: segments.len(),
        prompt_tokens,
        completion_tokens,
    };
    let stored = {
        let conn = db.lock().map_err(|e| e.to_string())?;
        crate::brain::store_triples(&conn, paper_id, &meta, &triples, Some(run_id))?
    };
    Ok(ExtractionOutcome {
        paper_id,
        fingerprint,
        segments_total: segments.len(),
        triples: triples.len(),
        prompt_tokens,
        completion_tokens,
        noise_filtered,
        parse_failed_segments,
        skipped_same_fingerprint: false,
        stored,
    })
}

fn mark_run_failed(db: &Db, run_id: i64, message: &str) -> Result<(), String> {
    let conn = db.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE kg_runs SET status = 'failed', error = ?2, finished_at = datetime('now')
         WHERE id = ?1",
        rusqlite::params![run_id, message],
    )
    .map_err(|e| format!("标记批次失败时出错：{e}"))?;
    Ok(())
}

/// 累计一次调用的服务端用量（不回报就跳过）。
fn accumulate_usage(prompt: &mut u64, completion: &mut u64, outcome: &ChatOutcome) {
    if let Some(usage) = &outcome.usage {
        *prompt += usage.prompt_tokens.unwrap_or(0);
        *completion += usage.completion_tokens.unwrap_or(0);
    }
}

fn looks_like_json(content: &str) -> bool {
    content.contains('{') || content.contains('[')
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brain::{extraction_status, paper_subgraph};
    use crate::llm::mock::{MockServer, Scripted};
    use rusqlite::Connection;

    fn setup_db() -> Db {
        let conn = Connection::open_in_memory().expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        Db::new(conn)
    }

    fn seed_paper_with_cache(db: &Db, id: i64, title: &str, page_text: &str) {
        let conn = db.lock().expect("lock");
        conn.execute(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (?1, ?2, ?3, ?4, 1)",
            rusqlite::params![id, title, format!("papers/{id}.pdf"), format!("h{id}")],
        )
        .expect("seed paper");
        crate::paper::pages::save_page_texts(
            &conn,
            id,
            &[crate::paper::pages::PageTextInput {
                page_no: 1,
                text: page_text.into(),
            }],
        )
        .expect("seed cache");
    }

    /// mock 回复（M1 的短键格式 + usage）。
    fn reply(body: &str) -> Scripted {
        Scripted::json(
            200,
            &format!(
                r#"{{"choices":[{{"message":{{"role":"assistant","content":{}}}}}],"usage":{{"prompt_tokens":1500,"completion_tokens":300}}}}"#,
                serde_json::to_string(body).expect("quote")
            ),
        )
    }

    #[tokio::test]
    async fn extracts_stores_and_records_cost_against_a_mock_service() {
        let db = setup_db();
        seed_paper_with_cache(&db, 1, "测试论文", "R-GCN 采用 message passing。");
        let server = MockServer::start(move |_| {
            reply(r#"{"t":[{"s":"R-GCN","p":"采用","o":"message passing","c":0.9}]}"#)
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "test-key", "test-model");

        let outcome = extract_paper(&db, &endpoint, "mock", 1).await.expect("extract");
        assert!(!outcome.skipped_same_fingerprint);
        assert_eq!(outcome.segments_total, 1);
        assert_eq!(outcome.triples, 1);
        assert_eq!(outcome.prompt_tokens, 1500);
        assert_eq!(outcome.completion_tokens, 300);
        assert_eq!(outcome.stored.relations, 1);

        // 批次行 done、三元组指向批次；谓词已归一。
        let conn = db.lock().expect("lock");
        let run: (String, i64, i64) = conn
            .query_row(
                "SELECT status, segments_done, triples_found FROM kg_runs WHERE paper_id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .expect("run");
        assert_eq!(run, ("done".to_string(), 1, 1));
        let graph = paper_subgraph(&conn, 1).expect("subgraph");
        assert_eq!(graph.edges[0].predicate_norm, "使用");
        let run_id: i64 = conn
            .query_row("SELECT run_id FROM kg_relations", [], |r| r.get(0))
            .expect("run_id 指向批次");
        assert!(run_id > 0);
        let status = extraction_status(&conn).expect("status");
        assert_eq!(status[0].status.as_deref(), Some("done"));
        assert_eq!(status[0].prompt_tokens, 1500);
    }

    #[tokio::test]
    async fn same_fingerprint_short_circuits_without_calling_the_model() {
        let db = setup_db();
        seed_paper_with_cache(&db, 1, "测试论文", "内容不变。");
        // 第一次：正常抽（mock 永远回同样的回复；调没调由请求计数证明）。
        let requests = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = std::sync::Arc::clone(&requests);
        let server = MockServer::start(move |_| {
            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            reply(r#"{"t":[{"s":"A","p":"使用","o":"B","c":0.9}]}"#)
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "test-key", "test-model");
        extract_paper(&db, &endpoint, "mock", 1).await.expect("first");
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1);

        // 第二次：同内容 → 短路，不再调模型。
        let second = extract_paper(&db, &endpoint, "mock", 1).await.expect("second");
        assert!(second.skipped_same_fingerprint);
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1, "不该再调模型");
    }

    /// 强制重抽（旧批次被顶成 failed）再跑同一个指纹：批次行的进度在跑起来那一刻就归零，
    /// 不等第一段做完——不然状态行会先亮出上一轮的「x/x」（五期 E-2 取证时抓到「抽取中 41/41」）。
    #[tokio::test]
    async fn a_rerun_of_the_same_fingerprint_starts_its_progress_from_zero() {
        let db = std::sync::Arc::new(setup_db());
        seed_paper_with_cache(&db, 1, "测试论文", "内容不变。");
        let seen = std::sync::Arc::new(std::sync::Mutex::new(None::<i64>));
        let seen_in_server = std::sync::Arc::clone(&seen);
        let db_in_server = std::sync::Arc::clone(&db);
        let server = MockServer::start(move |_| {
            // 模型正被等着的时候看一眼批次行：进度是 0，不是上一轮做完时的 1。
            let conn = db_in_server.lock().expect("lock");
            let done: i64 = conn
                .query_row(
                    "SELECT segments_done FROM kg_runs WHERE paper_id = 1",
                    [],
                    |r| r.get(0),
                )
                .expect("run");
            *seen_in_server.lock().expect("seen") = Some(done);
            reply(r#"{"t":[{"s":"R-GCN","p":"采用","o":"message passing","c":0.9}]}"#)
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "test-key", "test-model");
        extract_paper(&db, &endpoint, "mock", 1).await.expect("first");
        {
            // 读者点了「重新抽取」：旧批次顶掉、重新入队。
            let conn = db.lock().expect("lock");
            crate::brain::edit::reextract_paper(&conn, 1).expect("reextract");
        }
        extract_paper(&db, &endpoint, "mock", 1).await.expect("second");
        assert_eq!(*seen.lock().expect("seen"), Some(0));
        let conn = db.lock().expect("lock");
        let run: (String, i64, i64) = conn
            .query_row(
                "SELECT status, segments_done, triples_found FROM kg_runs WHERE paper_id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .expect("run");
        // 跑完以后读数是这一轮的：一段做完、一条三元组。
        assert_eq!(run, ("done".to_string(), 1, 1));
    }

    /// 强制重抽后这一轮一条都没抽到：不清上一轮（按失败处理，原因写进批次行）；
    /// 这篇本来就没有三元组时，空结果照常落一个空批次。
    #[tokio::test]
    async fn a_round_that_extracts_nothing_keeps_the_previous_round() {
        let db = setup_db();
        seed_paper_with_cache(&db, 1, "有图谱的论文", "一点正文。");
        seed_paper_with_cache(&db, 2, "本来就没抽到的论文", "另一点正文。");
        // 实体名用多字母的：单字母会被引用噪声规则（裸单字母）拦掉，第一轮就成空的了。
        let something = MockServer::start(move |_| {
            reply(r#"{"t":[{"s":"Graph-RAG","p":"使用","o":"Beam search","c":0.9}]}"#)
        });
        let endpoint = Endpoint::new(format!("{}/v1", something.base_url), "test-key", "test-model");
        extract_paper(&db, &endpoint, "mock", 1).await.expect("first");

        let nothing = MockServer::start(move |_| reply(r#"{"t":[]}"#));
        let nothing = Endpoint::new(format!("{}/v1", nothing.base_url), "test-key", "test-model");
        // 第一次抽就抽到空：不算失败，照常落一个空批次。
        let empty = extract_paper(&db, &nothing, "mock", 2).await.expect("empty first");
        assert_eq!(empty.triples, 0);

        // 读者点了「重抽」：这一轮模型每段都回空结果。（空数组回复在管线里按「像 JSON 却
        // 解析不出」处理——重试一次、计一次解析失败段，这是 M1 的既有口径；这里只看最终
        // 一条都没抽到时的落库行为。）
        {
            let conn = db.lock().expect("lock");
            crate::brain::edit::reextract_paper(&conn, 1).expect("reextract");
        }
        let error = extract_paper(&db, &nothing, "mock", 1)
            .await
            .expect_err("空的一轮不该替换上一轮");
        assert!(error.contains("上一轮的结果保留"), "{error}");

        let conn = db.lock().expect("lock");
        let graph = paper_subgraph(&conn, 1).expect("subgraph");
        assert_eq!(graph.edges.len(), 1, "上一轮的那条还在");
        let run: (String, String) = conn
            .query_row(
                "SELECT status, error FROM kg_runs WHERE paper_id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .expect("run");
        assert_eq!(run.0, "failed");
        assert!(run.1.contains("上一轮的结果保留"), "{}", run.1);
        let empty_run: String = conn
            .query_row("SELECT status FROM kg_runs WHERE paper_id = 2", [], |r| r.get(0))
            .expect("empty run");
        assert_eq!(empty_run, "done", "本来就没有三元组的篇抽到空结果不算失败");
    }

    #[tokio::test]
    async fn a_segment_failing_twice_fails_the_paper_with_reason_recorded() {
        let db = setup_db();
        seed_paper_with_cache(&db, 1, "测试论文", "一点正文。");
        let server = MockServer::start(move |_| Scripted::json(500, r#"{"error":"boom"}"#));
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "test-key", "test-model");

        let error = extract_paper(&db, &endpoint, "mock", 1)
            .await
            .expect_err("两次都 500 应当失败");
        assert!(error.contains("段 1"), "{error}");
        let conn = db.lock().expect("lock");
        let run: (String, String) = conn
            .query_row("SELECT status, error FROM kg_runs WHERE paper_id = 1", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .expect("run");
        assert_eq!(run.0, "failed");
        assert!(run.1.contains("两次调用都失败"), "{}", run.1);
    }

    #[tokio::test]
    async fn a_paper_without_page_cache_is_rejected_without_a_batch_row() {
        let db = setup_db();
        {
            let conn = db.lock().expect("lock");
            conn.execute(
                "INSERT INTO papers(id, title, file_path, file_hash, file_size)
                 VALUES (1, '没缓存的论文', 'papers/1.pdf', 'h1', 1)",
                [],
            )
            .expect("seed");
        }
        let server = MockServer::start(move |_| reply(r#"{"t":[]}"#));
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "test-key", "test-model");
        let error = extract_paper(&db, &endpoint, "mock", 1)
            .await
            .expect_err("没有页缓存");
        assert!(error.contains("页文本缓存"), "{error}");
        let conn = db.lock().expect("lock");
        let runs: i64 = conn
            .query_row("SELECT COUNT(*) FROM kg_runs", [], |r| r.get(0))
            .expect("count");
        assert_eq!(runs, 0, "不该留下批次行");
    }

    /// 真实库隔离副本上用带中文译名的提示词（五期 UX1/G3，输出多 zs/zo 两个键）重抽一篇
    /// （会计费），与库里这篇上一次的完整批次比成本，读数落 p5ux1-extract.json：
    ///
    /// ```sh
    /// cp /tmp/p4m1/p5-lib.db /tmp/p4m1/p5-lib-extract.db
    /// P5UX1_DB=/tmp/p4m1/p5-lib-extract.db cargo test --manifest-path src-tauri/Cargo.toml \
    ///   real_extract_with_chinese_names -- --ignored --nocapture
    /// ```
    #[tokio::test]
    #[ignore = "真实供应商调用（计费）：需先备好库副本并设 P5UX1_DB"]
    async fn real_extract_with_chinese_names_on_library_copy() {
        let db_path =
            std::env::var("P5UX1_DB").unwrap_or_else(|_| "/tmp/p4m1/p5-lib-extract.db".to_string());
        let paper_id: i64 = std::env::var("P5UX1_PAPER")
            .ok()
            .and_then(|raw| raw.parse().ok())
            .unwrap_or(8);
        let conn = crate::db::open(std::path::Path::new(&db_path)).expect("open copy");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        let db = std::sync::Arc::new(Db::new(conn));
        let (provider, baseline) = {
            let conn = db.lock().expect("lock");
            crate::settings::set_setting(&conn, "brain.auto_extract", "off").expect("auto off");
            // 基线 = 这篇在库里上一次的完整批次（重抽之前先读走）。
            let baseline: serde_json::Value = conn
                .query_row(
                    "SELECT segments_total, triples_found, prompt_tokens, completion_tokens, model, finished_at
                     FROM kg_runs WHERE paper_id = ?1 AND status = 'done' ORDER BY id DESC LIMIT 1",
                    [paper_id],
                    |row| {
                        Ok(serde_json::json!({
                            "segmentsTotal": row.get::<_, i64>(0)?,
                            "triples": row.get::<_, i64>(1)?,
                            "promptTokens": row.get::<_, i64>(2)?,
                            "completionTokens": row.get::<_, i64>(3)?,
                            "model": row.get::<_, String>(4)?,
                            "finishedAt": row.get::<_, String>(5)?,
                        }))
                    },
                )
                .expect("baseline run");
            let provider = crate::provider::get_active_provider(&conn)
                .expect("providers")
                .expect("没有启用中的模型配置");
            (provider, baseline)
        };
        println!("供应商：{}　模型：{}（Key 不打印）", provider.name, provider.model);
        println!("基线（库里上一次完整批次）：{baseline}");
        {
            let conn = db.lock().expect("lock");
            crate::brain::edit::reextract_paper(&conn, paper_id).expect("顶掉旧批次");
        }
        // 落库按篇替换上一轮（0019 起），读数天然只反映新批次，不用手动清。
        let endpoint = Endpoint::from(&provider);
        let outcome = extract_paper(&db, &endpoint, &provider.name, paper_id)
            .await
            .expect("extract");
        assert!(!outcome.skipped_same_fingerprint, "必须真调模型");
        println!(
            "重抽：{} 段 / {} 条 / prompt {} / completion {} / 噪声拦截 {} / 解析失败段 {} / 落库 {} 实体 {} 关系",
            outcome.segments_total,
            outcome.triples,
            outcome.prompt_tokens,
            outcome.completion_tokens,
            outcome.noise_filtered,
            outcome.parse_failed_segments,
            outcome.stored.entities,
            outcome.stored.relations,
        );

        let conn = db.lock().expect("lock");
        let count = |sql: &str| -> i64 { conn.query_row(sql, [], |r| r.get(0)).expect("count") };
        let paper = format!("paper_id = {paper_id}");
        let entities = count(&format!("SELECT COUNT(*) FROM kg_entities WHERE {paper}"));
        let with_zh = count(&format!(
            "SELECT COUNT(*) FROM kg_entities WHERE {paper} AND name_zh != '' AND name_zh != name"
        ));
        let identity = count(&format!(
            "SELECT COUNT(*) FROM kg_entities WHERE {paper} AND name_zh != '' AND name_zh = name"
        ));
        let english = count(&format!(
            "SELECT COUNT(*) FROM kg_entities WHERE {paper} AND name GLOB '*[A-Za-z]*'"
        ));
        let relations = count(&format!("SELECT COUNT(*) FROM kg_relations WHERE {paper}"));
        let both_zh = count(&format!(
            "SELECT COUNT(*) FROM kg_relations r
             JOIN kg_entities s ON s.id = r.subject_id JOIN kg_entities o ON o.id = r.object_id
             WHERE r.paper_id = {paper_id}
               AND s.name_zh != '' AND s.name_zh != s.name
               AND o.name_zh != '' AND o.name_zh != o.name"
        ));
        let any_zh = count(&format!(
            "SELECT COUNT(*) FROM kg_relations r
             JOIN kg_entities s ON s.id = r.subject_id JOIN kg_entities o ON o.id = r.object_id
             WHERE r.paper_id = {paper_id}
               AND ((s.name_zh != '' AND s.name_zh != s.name) OR (o.name_zh != '' AND o.name_zh != o.name))"
        ));
        let mut samples = Vec::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT name, name_zh, mention_count FROM kg_entities
                     WHERE paper_id = ?1 AND name_zh != '' AND name_zh != name
                     ORDER BY mention_count DESC LIMIT 10",
                )
                .expect("prepare");
            let rows = stmt
                .query_map([paper_id], |row| {
                    Ok(serde_json::json!({
                        "name": row.get::<_, String>(0)?,
                        "zh": row.get::<_, String>(1)?,
                        "mentions": row.get::<_, i64>(2)?,
                    }))
                })
                .expect("rows");
            for row in rows {
                samples.push(row.expect("row"));
            }
        }
        for item in &samples {
            println!("  {} → {}（{} 次）", item["name"], item["zh"], item["mentions"]);
        }
        let out = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../docs/reports/assets/p5ux1-extract.json");
        std::fs::write(
            &out,
            serde_json::to_string_pretty(&serde_json::json!({
                "provider": provider.name,
                "model": provider.model,
                "paperId": paper_id,
                "baseline": baseline,
                "now": {
                    "segmentsTotal": outcome.segments_total,
                    "triples": outcome.triples,
                    "promptTokens": outcome.prompt_tokens,
                    "completionTokens": outcome.completion_tokens,
                    "noiseFiltered": outcome.noise_filtered,
                    "parseFailedSegments": outcome.parse_failed_segments,
                    "storedEntities": outcome.stored.entities,
                    "storedRelations": outcome.stored.relations,
                },
                "entities": {"total": entities, "englishNamed": english, "withZh": with_zh, "identityZh": identity},
                "relations": {"total": relations, "bothEndsZh": both_zh, "anyEndZh": any_zh},
                "sample": samples,
            }))
            .expect("serialize"),
        )
        .expect("write evidence");
        println!("证据已写入 {}", out.display());
    }

    /// 五期返修的真实复测（会计费）：真实库隔离副本上走一遍「强制重抽」，量重抽前后这篇的
    /// 图谱是不是只剩新一轮（不再并集），以及人工编辑过的那一条有没有留着。读数落
    /// p5r1-reextract.json：
    ///
    /// ```sh
    /// sqlite3 -readonly "$HOME/Library/Application Support/com.netboss.paper-reader/library.db" \
    ///   ".backup /tmp/p5r1/lib.db"
    /// P5R1_DB=/tmp/p5r1/lib.db cargo test --manifest-path src-tauri/Cargo.toml \
    ///   real_reextract_replaces -- --ignored --nocapture
    /// ```
    #[tokio::test]
    #[ignore = "真实供应商调用（计费）：需先备好库副本并设 P5R1_DB"]
    async fn real_reextract_replaces_the_previous_round() {
        let db_path =
            std::env::var("P5R1_DB").unwrap_or_else(|_| "/tmp/p5r1/lib.db".to_string());
        let paper_id: i64 = std::env::var("P5R1_PAPER")
            .ok()
            .and_then(|raw| raw.parse().ok())
            .unwrap_or(8);
        let conn = crate::db::open(std::path::Path::new(&db_path)).expect("open copy");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        let db = std::sync::Arc::new(Db::new(conn));

        // 一篇图谱的读数：三元组、实体、其中人工编辑过的、不在指定批次里的机器行、提及数合计。
        let count = |conn: &Connection, sql: &str| -> i64 {
            conn.query_row(sql, [paper_id], |r| r.get(0)).expect("count")
        };
        let snapshot = |conn: &Connection, run: i64| -> serde_json::Value {
            let in_run: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM kg_relations WHERE paper_id = ?1 AND run_id = ?2",
                    rusqlite::params![paper_id, run],
                    |r| r.get(0),
                )
                .expect("in run");
            let stale: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM kg_relations
                     WHERE paper_id = ?1 AND edited = 0 AND (run_id IS NULL OR run_id != ?2)",
                    rusqlite::params![paper_id, run],
                    |r| r.get(0),
                )
                .expect("stale");
            serde_json::json!({
                "relations": count(conn, "SELECT COUNT(*) FROM kg_relations WHERE paper_id = ?1"),
                "entities": count(conn, "SELECT COUNT(*) FROM kg_entities WHERE paper_id = ?1"),
                "editedRelations": count(
                    conn,
                    "SELECT COUNT(*) FROM kg_relations WHERE paper_id = ?1 AND edited = 1"
                ),
                "relationsInRun": in_run,
                "staleMachineRows": stale,
                "mentionSum": count(
                    conn,
                    "SELECT COALESCE(SUM(mention_count), 0) FROM kg_entities WHERE paper_id = ?1"
                ),
            })
        };

        let (provider, run_id) = {
            let conn = db.lock().expect("lock");
            crate::settings::set_setting(&conn, "brain.auto_extract", "off").expect("auto off");
            let provider = crate::provider::get_active_provider(&conn)
                .expect("providers")
                .expect("没有启用中的模型配置");
            // 同指纹重抽复用同一批次行：run_id 重抽前后是同一个。
            let pages = crate::paper::pages::page_texts_in_range(&conn, paper_id, 1, 1_000_000)
                .expect("pages");
            assert!(!pages.is_empty(), "这篇没有页缓存");
            let fingerprint = extract::content_fingerprint(&pages);
            let run_id: i64 = conn
                .query_row(
                    "SELECT id FROM kg_runs WHERE paper_id = ?1 AND fingerprint = ?2",
                    rusqlite::params![paper_id, fingerprint],
                    |r| r.get(0),
                )
                .expect("这篇在库里还没有抽过");
            (provider, run_id)
        };
        println!("供应商：{}　模型：{}（Key 不打印）", provider.name, provider.model);

        // 重抽之前替读者改一条三元组：谓词改成它的归一形式——归一键不变，所以还是「同一条」；
        // 新一轮很可能又抽到同一条，正好验「不顶掉读者的改法」。优先挑显示写法与归一形式不同的。
        let edit = {
            let conn = db.lock().expect("lock");
            let (relation_id, subject, predicate, norm, object): (i64, String, String, String, String) = conn
                .query_row(
                    "SELECT r.id, s.name, r.predicate, r.predicate_norm, o.name
                     FROM kg_relations r
                     JOIN kg_entities s ON s.id = r.subject_id
                     JOIN kg_entities o ON o.id = r.object_id
                     WHERE r.paper_id = ?1 ORDER BY (r.predicate = r.predicate_norm), r.id LIMIT 1",
                    [paper_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                )
                .expect("这篇还没有三元组");
            crate::brain::edit::update_triple(
                &conn,
                relation_id,
                &crate::brain::edit::TripleEdit {
                    subject: subject.clone(),
                    predicate: norm.clone(),
                    object: object.clone(),
                },
            )
            .expect("edit");
            let key: String = conn
                .query_row(
                    "SELECT predicate_norm FROM kg_relations WHERE id = ?1",
                    [relation_id],
                    |r| r.get(0),
                )
                .expect("key");
            assert_eq!(key, norm, "编辑后归一键必须不变（否则就不是同一条）");
            println!("人工编辑：#{relation_id} {subject} —{predicate}→ {object}，谓词改成「{norm}」");
            serde_json::json!({
                "relationId": relation_id,
                "subject": subject,
                "predicateBefore": predicate,
                "predicateAfter": norm,
                "object": object,
            })
        };
        let before = {
            let conn = db.lock().expect("lock");
            let before = snapshot(&conn, run_id);
            println!("重抽前：{before}");
            assert_eq!(before["editedRelations"].as_i64(), Some(1), "改了一条就该有一条带标记");
            before
        };

        {
            let conn = db.lock().expect("lock");
            crate::brain::edit::reextract_paper(&conn, paper_id).expect("顶掉旧批次");
        }
        let endpoint = Endpoint::from(&provider);
        let outcome = extract_paper(&db, &endpoint, &provider.name, paper_id)
            .await
            .expect("reextract");
        assert!(!outcome.skipped_same_fingerprint, "必须真调模型");
        assert!(outcome.stored.relations > 0);
        println!(
            "重抽：{} 段 / {} 条 / prompt {} / completion {} / 落库 {} 实体 {} 关系",
            outcome.segments_total,
            outcome.triples,
            outcome.prompt_tokens,
            outcome.completion_tokens,
            outcome.stored.entities,
            outcome.stored.relations,
        );

        let (after, kept) = {
            let conn = db.lock().expect("lock");
            let after = snapshot(&conn, run_id);
            let kept: Option<(String, f64, i64)> = conn
                .query_row(
                    "SELECT predicate, confidence, edited FROM kg_relations WHERE id = ?1",
                    [edit["relationId"].as_i64().unwrap_or(0)],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .ok();
            (after, kept)
        };
        println!("重抽后：{after}");
        // 不再并集：上一轮的机器行一条不剩；留下的只有这一轮的 + 人工编辑过的那一条。
        assert_eq!(
            after["staleMachineRows"].as_i64(),
            Some(0),
            "上一轮的机器行还在：{after}"
        );
        let relations = after["relations"].as_i64().unwrap_or(0);
        let edited = after["editedRelations"].as_i64().unwrap_or(0);
        let stored = outcome.stored.relations as i64;
        assert!(
            relations >= stored && relations <= stored + edited,
            "relations={relations} 这一轮落库={stored} 人工编辑={edited}"
        );
        let (predicate, confidence, flag) = kept.expect("人工编辑过的三元组被删了");
        assert_eq!(flag, 1, "人工编辑标记丢了");
        assert_eq!(predicate, edit["predicateAfter"].as_str().unwrap_or(""), "读者的写法被顶掉了");
        assert_eq!(confidence, 1.0);

        let out = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../docs/reports/assets/p5r1-reextract.json");
        std::fs::write(
            &out,
            serde_json::to_string_pretty(&serde_json::json!({
                "provider": provider.name,
                "model": provider.model,
                "paperId": paper_id,
                "before": before,
                "edit": edit,
                "round": {
                    "segmentsTotal": outcome.segments_total,
                    "triples": outcome.triples,
                    "promptTokens": outcome.prompt_tokens,
                    "completionTokens": outcome.completion_tokens,
                    "noiseFiltered": outcome.noise_filtered,
                    "parseFailedSegments": outcome.parse_failed_segments,
                    "storedEntities": outcome.stored.entities,
                    "storedRelations": outcome.stored.relations,
                },
                "after": after,
                "editedRowKept": {"predicate": predicate, "confidence": confidence, "edited": flag == 1},
            }))
            .expect("serialize"),
        )
        .expect("write evidence");
        println!("证据已写入 {}", out.display());
    }
}
