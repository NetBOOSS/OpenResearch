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
        conn.execute(
            "INSERT INTO kg_runs(paper_id, fingerprint, provider_name, model, status)
             VALUES (?1, ?2, ?3, ?4, 'running')
             ON CONFLICT(paper_id, fingerprint) DO UPDATE SET
                 status = 'running', provider_name = excluded.provider_name,
                 model = excluded.model, error = '', started_at = datetime('now')",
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

    // ── 落库：去重合并 + 批次置 done ──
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
        crate::db::migrations::run_migrations(&conn).expect("migrate to 0018");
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
            // 清掉这篇旧批次的实体与三元组：重抽不删旧行，留着会把两轮并在一起
            // （同指纹还复用同一批次行，run_id 也分不开），读数就不纯了。隔离副本，随便删。
            conn.execute("DELETE FROM kg_relations WHERE paper_id = ?1", [paper_id])
                .expect("purge relations");
            conn.execute("DELETE FROM kg_entities WHERE paper_id = ?1", [paper_id])
                .expect("purge entities");
        }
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
}
