//! 四期「科研大脑」S1 spike：知识图谱抽取的最小数据层与链路验证件。
//!
//! 职责：页级文本缓存 → 分段（[`extract::segment_pages`]）→ OpenAI 兼容补全
//! （复用科研助手同一条 [`crate::llm`] 链路）→ JSON 解析与谓词归一 → 落库去重
//! （[`store_triples`]）→ 回读（[`paper_subgraph`] / [`extraction_status`]）。
//!
//! 本工位刻意不做：Tauri 命令接线、后台排队、暂停恢复、全量文献的批量抽取——
//! 那些属于 M1 产品化（见 docs/design/四期-科研大脑.md）。

pub mod extract;

use std::collections::HashMap;

use rusqlite::Connection;
use serde::Serialize;

use crate::llm::{self, ChatOptions, ChatOutcome, Endpoint};
use crate::paper::pages::PageTextRecord;
use extract::{ParsedTriple, Segment, content_fingerprint, normalize_entity, normalize_predicate};

/// 落库的一条三元组（出处已按段补齐）。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TripleInput {
    pub subject: String,
    pub predicate: String,
    pub object: String,
    pub confidence: f64,
    /// 全篇段号（1 起）。
    pub source_segment: i64,
    pub source_page: i64,
}

impl TripleInput {
    /// 从模型输出的一条三元组与它的来源段组装落库输入（谓词此时归一）。
    fn from_parsed(triple: &ParsedTriple, segment: &Segment) -> Self {
        TripleInput {
            subject: triple.subject.clone(),
            predicate: triple.predicate.clone(),
            object: triple.object.clone(),
            confidence: triple.confidence,
            source_segment: segment.no,
            source_page: segment.page,
        }
    }
}

/// 一次抽取批次的元信息（成本与增量判断都靠它）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RunMeta {
    pub fingerprint: String,
    pub provider_name: String,
    pub model: String,
    pub segments_total: usize,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
}

/// 落库结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StoreOutcome {
    /// 新写入（或合并后）的实体数、关系数。
    pub entities: usize,
    pub relations: usize,
    /// 内容指纹与上次相同，按增量规则整批跳过。
    pub skipped_same_fingerprint: bool,
}

/// 回读的一篇文献的子图。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Subgraph {
    pub paper_id: i64,
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GraphNode {
    pub id: i64,
    pub name: String,
    pub mention_count: i64,
    pub first_seen_segment: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GraphEdge {
    pub id: i64,
    pub subject_id: i64,
    pub object_id: i64,
    pub predicate: String,
    pub predicate_norm: String,
    pub confidence: f64,
    pub source_segment: i64,
    pub source_page: i64,
}

/// 全库抽取总览（一篇一行，没抽过的是 `status: None`）。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RunStatus {
    pub paper_id: i64,
    pub title: String,
    pub status: Option<String>,
    pub fingerprint: Option<String>,
    pub segments_total: i64,
    pub segments_done: i64,
    pub triples: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub finished_at: Option<String>,
}

/// 单段尝试的上限（网络/接口错误或整体解析失败时重试）。
const MAX_ATTEMPTS: usize = 3;

/// 一次抽取的完整报告（证据 JSON 的形状）。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ExtractionReport {
    pub paper_id: i64,
    pub fingerprint: String,
    pub segments_total: usize,
    pub segments_done: usize,
    pub triples: Vec<TripleInput>,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    /// 回复里被跳过的条目数（字段缺失、自环、超长等）。
    pub skipped_items: usize,
    /// 整段重试过的次数（含最终仍解析失败的段）。
    pub retries: usize,
    /// 最终也没解析出 JSON 的段数。
    pub parse_failed_segments: usize,
}

/// 对一篇文献跑完整抽取链路：分段 → 逐段调用 → 解析归一。
///
/// 每段最多重试 [`MAX_ATTEMPTS`] 次；某段最终仍失败时整篇报错（调用方决定
/// 是否重跑——同指纹整批跳过的规则在落库一侧）。段与段之间不并发，
/// 成本与速率都可控。
pub async fn extract_paper(
    endpoint: &Endpoint,
    paper_id: i64,
    paper_title: &str,
    pages: &[PageTextRecord],
    max_output_tokens: Option<u32>,
) -> Result<ExtractionReport, llm::LlmError> {
    let segments = extract::segment_pages(pages, extract::SEGMENT_TARGET_CHARS);
    let mut report = ExtractionReport {
        paper_id,
        fingerprint: content_fingerprint(pages),
        segments_total: segments.len(),
        segments_done: 0,
        triples: Vec::new(),
        prompt_tokens: 0,
        completion_tokens: 0,
        skipped_items: 0,
        retries: 0,
        parse_failed_segments: 0,
    };
    let options = ChatOptions {
        max_tokens: max_output_tokens.or(Some(4000)),
        timeout: std::time::Duration::from_secs(240),
        ..ChatOptions::default()
    };

    for segment in &segments {
        let messages = extract::build_messages(paper_title, segment);
        let mut parsed_any = false;
        let mut json_broken = false;
        for attempt in 1..=MAX_ATTEMPTS {
            if attempt > 1 {
                report.retries += 1;
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            }
            let outcome = match llm::chat_once(endpoint, &messages, &options).await {
                Ok(outcome) => outcome,
                Err(error) => {
                    if attempt == MAX_ATTEMPTS {
                        return Err(error);
                    }
                    continue;
                }
            };
            let (triples, parse) = extract::parse_triples(&outcome.content);
            accumulate_usage(&mut report, &outcome);
            if parse.parsed + parse.skipped > 0 {
                report.skipped_items += parse.skipped;
                for triple in &triples {
                    report.triples.push(TripleInput::from_parsed(triple, segment));
                }
                parsed_any = true;
                break;
            }
            // 一条条目都没有：回复像 JSON 却解析不出按失败重试；不像 JSON
            //（比如「本段没有关系」的说明文字）就接受这段为零条。
            if !reply_looks_like_json(&outcome.content) {
                break;
            }
            json_broken = true;
        }
        if !parsed_any && json_broken {
            report.parse_failed_segments += 1;
        }
        report.segments_done += 1;
    }
    Ok(report)
}

/// 累计一次调用的服务端用量（不回报就跳过）。
fn accumulate_usage(report: &mut ExtractionReport, outcome: &ChatOutcome) {
    if let Some(usage) = &outcome.usage {
        report.prompt_tokens += usage.prompt_tokens.unwrap_or(0);
        report.completion_tokens += usage.completion_tokens.unwrap_or(0);
    }
}

fn reply_looks_like_json(content: &str) -> bool {
    content.contains('{') || content.contains('[')
}

/// 抽取结果落库。同一内容指纹的完整批次已存在时整批跳过（重复抽取=按指纹增量）；
/// 实体按归一名合并计数，关系按归一谓词去重（置信度取最大）。
pub fn store_triples(
    conn: &Connection,
    paper_id: i64,
    meta: &RunMeta,
    triples: &[TripleInput],
) -> Result<StoreOutcome, String> {
    if conn
        .query_row("SELECT 1 FROM papers WHERE id = ?1", [paper_id], |_| Ok(()))
        .is_err()
    {
        return Err(format!("文献不存在：id={paper_id}"));
    }
    let done: Option<String> = conn
        .query_row(
            "SELECT status FROM kg_runs WHERE paper_id = ?1 AND fingerprint = ?2",
            rusqlite::params![paper_id, meta.fingerprint],
            |row| row.get(0),
        )
        .ok();
    if done.as_deref() == Some("done") {
        return Ok(StoreOutcome {
            entities: 0,
            relations: 0,
            skipped_same_fingerprint: true,
        });
    }

    // 批内先合并：实体归一后计数；关系按 (subject, predicate_norm, object) 去重取最大置信度。
    let mut entities: Vec<(String, String, i64, i64)> = Vec::new(); // (norm, display, mentions, first_segment)
    let mut entity_index: HashMap<String, usize> = HashMap::new();
    let mut relations: Vec<(String, String, String, String, f64, i64, i64)> = Vec::new();
    let mut relation_index: HashMap<(String, String, String), usize> = HashMap::new();
    for triple in triples {
        for raw in [&triple.subject, &triple.object] {
            let norm = normalize_entity(raw);
            if norm.is_empty() {
                continue;
            }
            let next = entities.len();
            let entry = entity_index.entry(norm.clone()).or_insert(next);
            if *entry == next {
                entities.push((norm.clone(), raw.clone(), 0, triple.source_segment));
            }
            let slot = &mut entities[*entry];
            slot.2 += 1;
            slot.3 = slot.3.min(triple.source_segment);
        }
        let subject_norm = normalize_entity(&triple.subject);
        let object_norm = normalize_entity(&triple.object);
        if subject_norm.is_empty() || object_norm.is_empty() {
            continue;
        }
        let predicate_norm = normalize_predicate(&triple.predicate);
        let key = (subject_norm, predicate_norm.clone(), object_norm);
        let next = relations.len();
        let entry = relation_index.entry(key).or_insert(next);
        if *entry == next {
            relations.push((
                triple.subject.clone(),
                triple.predicate.clone(),
                triple.object.clone(),
                predicate_norm,
                triple.confidence,
                triple.source_segment,
                triple.source_page,
            ));
        } else {
            let slot = &mut relations[*entry];
            slot.4 = slot.4.max(triple.confidence);
            if triple.source_segment < slot.5 {
                slot.5 = triple.source_segment;
                slot.6 = triple.source_page;
            }
        }
    }

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("开启事务失败：{e}"))?;
    tx.execute(
        "INSERT INTO kg_runs(paper_id, fingerprint, provider_name, model, status,
                             segments_total, segments_done, triples_found,
                             prompt_tokens, completion_tokens, finished_at)
         VALUES (?1, ?2, ?3, ?4, 'done', ?5, ?5, ?6, ?7, ?8, datetime('now'))
         ON CONFLICT(paper_id, fingerprint) DO UPDATE SET
             status = 'done', provider_name = excluded.provider_name, model = excluded.model,
             segments_total = excluded.segments_total, segments_done = excluded.segments_done,
             triples_found = excluded.triples_found,
             prompt_tokens = excluded.prompt_tokens, completion_tokens = excluded.completion_tokens,
             finished_at = datetime('now')",
        rusqlite::params![
            paper_id,
            meta.fingerprint,
            meta.provider_name,
            meta.model,
            meta.segments_total as i64,
            triples.len() as i64,
            meta.prompt_tokens as i64,
            meta.completion_tokens as i64
        ],
    )
    .map_err(|e| format!("记录抽取批次失败：{e}"))?;

    let mut entity_ids: HashMap<String, i64> = HashMap::new();
    for (norm, display, mentions, first_segment) in &entities {
        tx.execute(
            "INSERT INTO kg_entities(paper_id, name, name_norm, mention_count, first_seen_segment)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(paper_id, name_norm) DO UPDATE SET
                 mention_count = kg_entities.mention_count + excluded.mention_count,
                 updated_at = datetime('now')",
            rusqlite::params![paper_id, display, norm, mentions, first_segment],
        )
        .map_err(|e| format!("写入实体失败：{e}"))?;
        let id: i64 = tx
            .query_row(
                "SELECT id FROM kg_entities WHERE paper_id = ?1 AND name_norm = ?2",
                rusqlite::params![paper_id, norm],
                |row| row.get(0),
            )
            .map_err(|e| format!("回查实体 id 失败：{e}"))?;
        entity_ids.insert(norm.clone(), id);
    }

    for (subject, predicate, object, predicate_norm, confidence, segment, page) in &relations {
        let (subject_id, object_id) = (
            entity_ids[&normalize_entity(subject)],
            entity_ids[&normalize_entity(object)],
        );
        tx.execute(
            "INSERT INTO kg_relations(paper_id, subject_id, object_id, predicate, predicate_norm,
                                     confidence, source_segment, source_page)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(paper_id, subject_id, predicate_norm, object_id) DO UPDATE SET
                 confidence = MAX(kg_relations.confidence, excluded.confidence)",
            rusqlite::params![
                paper_id,
                subject_id,
                object_id,
                predicate,
                predicate_norm,
                confidence,
                segment,
                page
            ],
        )
        .map_err(|e| format!("写入关系失败：{e}"))?;
    }
    tx.commit().map_err(|e| format!("提交事务失败：{e}"))?;
    Ok(StoreOutcome {
        entities: entities.len(),
        relations: relations.len(),
        skipped_same_fingerprint: false,
    })
}

/// 回读一篇文献的子图（节点按提及数降序，边按 id 升序）。
pub fn paper_subgraph(conn: &Connection, paper_id: i64) -> Result<Subgraph, String> {
    let mut nodes = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT id, name, mention_count, first_seen_segment FROM kg_entities
                 WHERE paper_id = ?1 ORDER BY mention_count DESC, id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([paper_id], |row| {
                Ok(GraphNode {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    mention_count: row.get(2)?,
                    first_seen_segment: row.get(3)?,
                })
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            nodes.push(row.map_err(|e| e.to_string())?);
        }
    }
    let mut edges = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT id, subject_id, object_id, predicate, predicate_norm, confidence,
                        source_segment, source_page
                 FROM kg_relations WHERE paper_id = ?1 ORDER BY id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([paper_id], |row| {
                Ok(GraphEdge {
                    id: row.get(0)?,
                    subject_id: row.get(1)?,
                    object_id: row.get(2)?,
                    predicate: row.get(3)?,
                    predicate_norm: row.get(4)?,
                    confidence: row.get(5)?,
                    source_segment: row.get(6)?,
                    source_page: row.get(7)?,
                })
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            edges.push(row.map_err(|e| e.to_string())?);
        }
    }
    Ok(Subgraph {
        paper_id,
        nodes,
        edges,
    })
}

/// 全库抽取总览：每篇文献一行（含没抽过的，status 为 None）。
pub fn extraction_status(conn: &Connection) -> Result<Vec<RunStatus>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT p.id, p.title, r.status, r.fingerprint, r.segments_total, r.segments_done,
                    r.triples_found, r.prompt_tokens, r.completion_tokens, r.finished_at
             FROM papers p
             LEFT JOIN kg_runs r ON r.paper_id = p.id
                  AND r.id = (SELECT MAX(id) FROM kg_runs WHERE paper_id = p.id)
             ORDER BY p.id",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(RunStatus {
                paper_id: row.get(0)?,
                title: row.get(1)?,
                status: row.get(2)?,
                fingerprint: row.get(3)?,
                segments_total: row.get(4).unwrap_or(0),
                segments_done: row.get(5).unwrap_or(0),
                triples: row.get(6).unwrap_or(0),
                prompt_tokens: row.get(7).unwrap_or(0),
                completion_tokens: row.get(8).unwrap_or(0),
                finished_at: row.get(9)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.map(|r| r.map_err(|e| e.to_string())).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::mock::{MockServer, Scripted};

    fn setup() -> Connection {
        let conn = Connection::open_in_memory().expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        conn
    }

    fn seed_paper(conn: &Connection, id: i64, title: &str) {
        conn.execute(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (?1, ?2, ?3, ?4, 1)",
            rusqlite::params![id, title, format!("papers/{id}.pdf"), format!("h{id}")],
        )
        .expect("seed");
    }

    fn triple(subject: &str, predicate: &str, object: &str, segment: i64) -> TripleInput {
        TripleInput {
            subject: subject.into(),
            predicate: predicate.into(),
            object: object.into(),
            confidence: 0.9,
            source_segment: segment,
            source_page: segment.min(1),
        }
    }

    fn meta(fingerprint: &str) -> RunMeta {
        RunMeta {
            fingerprint: fingerprint.into(),
            provider_name: "测试供应商".into(),
            model: "test-model".into(),
            segments_total: 3,
            prompt_tokens: 100,
            completion_tokens: 50,
        }
    }

    #[test]
    fn store_merges_entities_and_synonym_predicates_across_batches() {
        let conn = setup();
        seed_paper(&conn, 1, "论文一");

        let first = store_triples(
            &conn,
            1,
            &meta("fp-a"),
            &[
                triple("R-GCN", "采用", "message passing", 1),
                triple("R-GCN", "评估于", "FB15k-237", 2),
            ],
        )
        .expect("store");
        assert_eq!(
            first,
            StoreOutcome {
                entities: 3,
                relations: 2,
                skipped_same_fingerprint: false
            }
        );

        // 第二批（内容变了）：同实体不同大小写、同义谓词，都该并进既有行。
        let second = store_triples(
            &conn,
            1,
            &meta("fp-b"),
            &[
                triple("RGCN", "使用", "Message Passing", 3),
                triple("R-GCN", "outperforms", "TransE", 4),
            ],
        )
        .expect("store");
        assert_eq!(second.entities, 3, "本批涉及 3 个实体，其中 2 个并入既有行");
        assert_eq!(second.relations, 2, "采用/使用 合成一条，outperforms 归一为优于");

        let graph = paper_subgraph(&conn, 1).expect("subgraph");
        assert_eq!(graph.nodes.len(), 4);
        let rgcn = graph.nodes.iter().find(|n| n.name == "R-GCN").expect("R-GCN");
        assert_eq!(rgcn.mention_count, 4, "两批共提到 4 次");
        assert_eq!(rgcn.first_seen_segment, 1);
        // 谓词显示保留第一次的写法，归一键合并。
        let merged = graph
            .edges
            .iter()
            .find(|e| e.predicate_norm == "使用")
            .expect("合并后的使用边");
        assert_eq!(merged.predicate, "采用");
        assert_eq!(merged.subject_id, rgcn.id);
        let outperforms = graph
            .edges
            .iter()
            .find(|e| e.predicate_norm == "优于")
            .expect("英文谓词也归一");
        assert_eq!(outperforms.source_segment, 4);
    }

    #[test]
    fn same_fingerprint_is_skipped_but_different_one_merges() {
        let conn = setup();
        seed_paper(&conn, 1, "论文一");
        store_triples(&conn, 1, &meta("fp-a"), &[triple("A", "使用", "B", 1)])
            .expect("store");
        let again = store_triples(
            &conn,
            1,
            &meta("fp-a"),
            &[triple("A", "使用", "B", 1), triple("C", "使用", "D", 2)],
        )
        .expect("store");
        assert!(again.skipped_same_fingerprint, "同指纹整批跳过");
        let graph = paper_subgraph(&conn, 1).expect("subgraph");
        assert_eq!(graph.nodes.len(), 2, "第二批没有生效");
        let runs: i64 = conn
            .query_row("SELECT COUNT(*) FROM kg_runs", [], |r| r.get(0))
            .expect("count");
        assert_eq!(runs, 1);
    }

    #[test]
    fn readback_matches_store_and_deletion_cascades() {
        let conn = setup();
        seed_paper(&conn, 1, "论文一");
        seed_paper(&conn, 2, "论文二");
        store_triples(
            &conn,
            1,
            &meta("fp-1"),
            &[triple("A", "使用", "B", 1), triple("A", "属于", "C", 2)],
        )
        .expect("store");

        let status = extraction_status(&conn).expect("status");
        assert_eq!(status.len(), 2);
        assert_eq!(status[0].status.as_deref(), Some("done"));
        assert_eq!(status[0].triples, 2);
        assert_eq!(status[0].prompt_tokens, 100);
        assert!(status[0].finished_at.is_some());
        assert_eq!(status[1].status, None, "没抽过的文献也在总览里");

        conn.execute("DELETE FROM papers WHERE id = 1", [])
            .expect("delete");
        for table in ["kg_entities", "kg_relations", "kg_runs"] {
            let left: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table} WHERE paper_id = 1"), [], |r| {
                    r.get(0)
                })
                .expect("count");
            assert_eq!(left, 0, "{table} 应级联清空");
        }

        let missing = store_triples(&conn, 42, &meta("fp-x"), &[]);
        assert!(missing.is_err());
    }

    #[test]
    fn duplicate_triples_in_one_batch_keep_max_confidence() {
        let conn = setup();
        seed_paper(&conn, 1, "论文一");
        let mut high = triple("A", "使用", "B", 1);
        high.confidence = 0.95;
        let mut low = triple("A", "采用", "B", 5);
        low.confidence = 0.4;
        store_triples(&conn, 1, &meta("fp-a"), &[low, high]).expect("store");
        let graph = paper_subgraph(&conn, 1).expect("subgraph");
        assert_eq!(graph.edges.len(), 1);
        assert_eq!(graph.edges[0].confidence, 0.95);
        assert_eq!(graph.edges[0].source_segment, 1, "保留高置信度那条的出处");
        let a = graph.nodes.iter().find(|n| n.name == "A").expect("A");
        assert_eq!(a.mention_count, 2, "批内两次提到都计数");
    }

    /// 链路端到端（mock 服务）：分段 → chat_once → 解析 → usage 计入报告。
    #[tokio::test]
    async fn extract_paper_runs_the_whole_chain_against_a_mock_service() {
        let server = MockServer::start(move |_| {
            Scripted::json(
                200,
                r#"{"choices":[{"message":{"role":"assistant","content":"{\"triples\":[{\"subject\":\"R-GCN\",\"predicate\":\"采用\",\"object\":\"message passing\",\"confidence\":0.9}]}"}}],"usage":{"prompt_tokens":1500,"completion_tokens":300}}"#,
            )
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "test-key", "test-model");
        let pages = vec![PageTextRecord {
            page_no: 1,
            text: "第一段内容。\n\n第二段内容。".into(),
        }];
        let report = extract_paper(&endpoint, 1, "测试论文", &pages, None)
            .await
            .expect("extract");
        assert_eq!(report.segments_total, 1);
        assert_eq!(report.triples.len(), 1);
        assert_eq!(report.triples[0].source_segment, 1);
        assert_eq!(report.triples[0].source_page, 1);
        assert_eq!(report.prompt_tokens, 1500);
        assert_eq!(report.completion_tokens, 300);
        assert_eq!(report.retries, 0);

        // 落库后谓词已归一、能回读。
        let conn = setup();
        seed_paper(&conn, 1, "测试论文");
        let outcome = store_triples(
            &conn,
            1,
            &RunMeta {
                fingerprint: report.fingerprint,
                provider_name: "mock".into(),
                model: "test-model".into(),
                segments_total: report.segments_total,
                prompt_tokens: report.prompt_tokens,
                completion_tokens: report.completion_tokens,
            },
            &report.triples,
        )
        .expect("store");
        assert_eq!(outcome.relations, 1);
        let graph = paper_subgraph(&conn, 1).expect("subgraph");
        assert_eq!(graph.edges[0].predicate_norm, "使用");
    }

    /// 真实供应商调用（会计费）：owner 库「测试」目录两篇 Grounding/Evidential 论文。
    ///
    /// 运行方式（Key 走库里的供应商配置，绝不打印）：
    /// ```sh
    /// sqlite3 -readonly "$HOME/Library/Application Support/com.netboss.paper-reader/library.db" \
    ///   ".backup /tmp/p4s/library.db"
    /// P4S_DB=/tmp/p4s/library.db cargo test --manifest-path src-tauri/Cargo.toml \
    ///   real_extraction -- --ignored --nocapture
    /// ```
    /// 证据 JSON 落到 `P4S_OUT`（缺省仓库的 docs/reports/assets）。
    #[tokio::test]
    #[ignore = "真实供应商调用（计费）：需先备好库副本并设 P4S_DB"]
    async fn real_extraction_on_owner_test_papers() {
        let db_path =
            std::env::var("P4S_DB").unwrap_or_else(|_| "/tmp/p4s/library.db".to_string());
        let out_dir = std::path::PathBuf::from(std::env::var("P4S_OUT").unwrap_or_else(|_| {
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../docs/reports/assets")
                .to_string_lossy()
                .into_owned()
        }));
        std::fs::create_dir_all(&out_dir).expect("create out dir");

        let conn = crate::db::open(std::path::Path::new(&db_path)).expect("open db copy");
        crate::db::migrations::run_migrations(&conn).expect("migrate db copy");
        let provider = crate::provider::get_active_provider(&conn)
            .expect("query providers")
            .expect("没有启用中的供应商配置");
        // 只说名字、模型与地址；Key 永不出现在输出里。
        println!(
            "供应商：{}　模型：{}　地址：{}",
            provider.name, provider.model, provider.base_url
        );
        let endpoint = Endpoint::from(&provider);

        let mut cost: Vec<serde_json::Value> = Vec::new();
        for paper_id in [8i64, 9] {
            let (title,): (String,) = conn
                .query_row(
                    "SELECT title FROM papers WHERE id = ?1",
                    [paper_id],
                    |row| Ok((row.get(0)?,)),
                )
                .expect("paper");
            let pages = crate::paper::pages::page_texts_in_range(&conn, paper_id, 1, 100_000)
                .expect("pages");
            println!("paper {paper_id}《{title}》：{} 页缓存", pages.len());

            let report = extract_paper(&endpoint, paper_id, &title, &pages, provider.max_output_tokens.map(|v| v as u32))
                .await
                .expect("extract");
            println!(
                "paper {paper_id}：{} 段，{} 条三元组，重试 {} 次，解析失败 {} 段，prompt {} tokens，completion {} tokens",
                report.segments_total,
                report.triples.len(),
                report.retries,
                report.parse_failed_segments,
                report.prompt_tokens,
                report.completion_tokens
            );

            let outcome = store_triples(
                &conn,
                paper_id,
                &RunMeta {
                    fingerprint: report.fingerprint.clone(),
                    provider_name: provider.name.clone(),
                    model: provider.model.clone(),
                    segments_total: report.segments_total,
                    prompt_tokens: report.prompt_tokens,
                    completion_tokens: report.completion_tokens,
                },
                &report.triples,
            )
            .expect("store");
            println!(
                "paper {paper_id} 落库：实体 {}，关系 {}，同指纹跳过={}",
                outcome.entities, outcome.relations, outcome.skipped_same_fingerprint
            );

            // 回读与证据落盘。
            let graph = paper_subgraph(&conn, paper_id).expect("subgraph");
            assert!(
                graph.nodes.len() >= 5 && graph.edges.len() >= 5,
                "paper {paper_id} 回读太少：{} 节点 {} 边",
                graph.nodes.len(),
                graph.edges.len()
            );
            write_json(
                &out_dir.join(format!("p4s-triples-{paper_id}.json")),
                &serde_json::json!({
                    "paperId": paper_id,
                    "title": title,
                    "provider": provider.name,
                    "model": provider.model,
                    "fingerprint": report.fingerprint,
                    "segmentsTotal": report.segments_total,
                    "promptTokens": report.prompt_tokens,
                    "completionTokens": report.completion_tokens,
                    "retries": report.retries,
                    "parseFailedSegments": report.parse_failed_segments,
                    "skippedItems": report.skipped_items,
                    "triples": report.triples,
                }),
            );
            write_json(
                &out_dir.join(format!("p4s-graph-{paper_id}.json")),
                &graph,
            );
            cost.push(serde_json::json!({
                "paperId": paper_id,
                "title": title,
                "model": provider.model,
                "segments": report.segments_total,
                "calls": report.segments_total + report.retries,
                "triples": report.triples.len(),
                "entities": outcome.entities,
                "relations": outcome.relations,
                "promptTokens": report.prompt_tokens,
                "completionTokens": report.completion_tokens,
                "totalTokens": report.prompt_tokens + report.completion_tokens,
            }));
        }

        // 全库总览 + 合并两篇的「软件级」小图（跨文献同名实体合并）。
        let status = extraction_status(&conn).expect("status");
        write_json(&out_dir.join("p4s-db-state.json"), &status);
        write_json(&out_dir.join("p4s-cost.json"), &cost);
        let merged = merged_library_graph(&conn, &[8, 9]).expect("merge");
        write_json(&out_dir.join("p4s-graph-both.json"), &merged);
        println!(
            "合并子图：{} 节点 / {} 边；证据已写入 {}",
            merged.nodes.len(),
            merged.links.len(),
            out_dir.display()
        );
    }

    fn write_json(path: &std::path::Path, value: &impl serde::Serialize) {
        let pretty = serde_json::to_string_pretty(value).expect("serialize");
        std::fs::write(path, pretty).expect("write evidence");
    }

    /// 跨文献合并子图：归一名相同的实体并为一个节点（软件级视图的最小形状）。
    #[derive(Debug, Clone, PartialEq, Serialize)]
    struct LibraryGraph {
        nodes: Vec<LibraryNode>,
        links: Vec<LibraryLink>,
    }

    #[derive(Debug, Clone, PartialEq, Serialize)]
    struct LibraryNode {
        key: String,
        name: String,
        papers: Vec<i64>,
        mention_count: i64,
        first_seen_segment: i64,
    }

    #[derive(Debug, Clone, PartialEq, Serialize)]
    struct LibraryLink {
        source: String,
        target: String,
        predicate: String,
        predicate_norm: String,
        confidence: f64,
        paper_id: i64,
        source_segment: i64,
        source_page: i64,
    }

    fn merged_library_graph(conn: &Connection, paper_ids: &[i64]) -> Result<LibraryGraph, String> {
        let mut nodes: Vec<LibraryNode> = Vec::new();
        let mut index: HashMap<String, usize> = HashMap::new();
        let mut links = Vec::new();
        for &paper_id in paper_ids {
            let graph = paper_subgraph(conn, paper_id)?;
            let names: HashMap<i64, (String, String)> = graph
                .nodes
                .iter()
                .map(|node| (node.id, (normalize_entity(&node.name), node.name.clone())))
                .collect();
            for node in &graph.nodes {
                let (norm, name) = &names[&node.id];
                let next = nodes.len();
                let entry = index.entry(norm.clone()).or_insert(next);
                if *entry == next && nodes.len() == next {
                    nodes.push(LibraryNode {
                        key: norm.clone(),
                        name: name.clone(),
                        papers: vec![paper_id],
                        mention_count: 0,
                        first_seen_segment: node.first_seen_segment,
                    });
                }
                let slot = &mut nodes[*entry];
                slot.mention_count += node.mention_count;
                if !slot.papers.contains(&paper_id) {
                    slot.papers.push(paper_id);
                }
                slot.first_seen_segment = slot.first_seen_segment.min(node.first_seen_segment);
            }
            for edge in &graph.edges {
                let source = &names[&edge.subject_id].0;
                let target = &names[&edge.object_id].0;
                links.push(LibraryLink {
                    source: source.clone(),
                    target: target.clone(),
                    predicate: edge.predicate.clone(),
                    predicate_norm: edge.predicate_norm.clone(),
                    confidence: edge.confidence,
                    paper_id,
                    source_segment: edge.source_segment,
                    source_page: edge.source_page,
                });
            }
        }
        nodes.sort_by(|a, b| b.mention_count.cmp(&a.mention_count).then(a.key.cmp(&b.key)));
        Ok(LibraryGraph { nodes, links })
    }
}
