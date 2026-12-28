//! 四期「科研大脑」：知识图谱的数据层与抽取产线（spike 于 P4S 验证，M1 产品化）。
//!
//! 分层：
//! - [`extract`]：纯函数（分段、提示词、解析、归一、引用噪声过滤、内容指纹）。
//! - [`pipeline`]：一篇文献从队列取走到落库的完整抽取（进度留痕、段级重试一次）。
//! - [`queue`]：抽取队列（自动/手动入队、认领、失败重抽、后台 worker）。
//! - [`query`]：图谱查询（全库合并图 + 裁剪、抽取总览）。
//! - 本文件：共享类型与落库去重（[`store_triples`]）、按篇子图回读。

pub mod extract;
pub mod pipeline;
pub mod query;
pub mod queue;

use std::collections::HashMap;

use rusqlite::Connection;
use serde::Serialize;

use extract::{ParsedTriple, Segment, normalize_entity, normalize_predicate};

/// 落库的一条三元组（出处已按段补齐）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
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
    pub(crate) fn from_parsed(triple: &ParsedTriple, segment: &Segment) -> Self {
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
#[serde(rename_all = "camelCase")]
pub struct Subgraph {
    pub paper_id: i64,
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphNode {
    pub id: i64,
    pub name: String,
    pub mention_count: i64,
    pub first_seen_segment: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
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
#[serde(rename_all = "camelCase")]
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

/// 抽取结果落库。同一内容指纹的完整批次已存在时整批跳过（重复抽取=按指纹增量）；
/// 实体按归一名合并计数，关系按归一谓词去重（置信度取最大）。
/// `run_id` 把三元组指回它的抽取批次（M1 起记录；spike 时期的旧行是 NULL）。
pub fn store_triples(
    conn: &Connection,
    paper_id: i64,
    meta: &RunMeta,
    triples: &[TripleInput],
    run_id: Option<i64>,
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
                                     confidence, source_segment, source_page, run_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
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
                page,
                run_id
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

    /// 测试里的便捷包装：不关心批次指向时 run_id 一律 None。
    fn store(
        conn: &Connection,
        paper_id: i64,
        meta: &RunMeta,
        triples: &[TripleInput],
    ) -> Result<StoreOutcome, String> {
        store_triples(conn, paper_id, meta, triples, None)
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

        let first = store(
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
        let second = store(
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
        store(&conn, 1, &meta("fp-a"), &[triple("A", "使用", "B", 1)])
            .expect("store");
        let again = store(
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
        store(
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

        let missing = store(&conn, 42, &meta("fp-x"), &[]);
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
        store(&conn, 1, &meta("fp-a"), &[low, high]).expect("store");
        let graph = paper_subgraph(&conn, 1).expect("subgraph");
        assert_eq!(graph.edges.len(), 1);
        assert_eq!(graph.edges[0].confidence, 0.95);
        assert_eq!(graph.edges[0].source_segment, 1, "保留高置信度那条的出处");
        let a = graph.nodes.iter().find(|n| n.name == "A").expect("A");
        assert_eq!(a.mention_count, 2, "批内两次提到都计数");
    }

}
