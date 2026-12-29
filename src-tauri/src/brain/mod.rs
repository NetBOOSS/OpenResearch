//! 四期「科研大脑」：知识图谱的数据层与抽取产线（spike 于 P4S 验证，M1 产品化）。
//!
//! 分层：
//! - [`extract`]：纯函数（分段、提示词、解析、归一、引用噪声过滤、内容指纹）。
//! - [`pipeline`]：一篇文献从队列取走到落库的完整抽取（进度留痕、段级重试一次）。
//! - [`queue`]：抽取队列（自动/手动入队、认领、失败重抽、后台 worker）。
//! - [`digest`]：脉络页每一节的小结与要点（五期 E-2：缓存表、防编造校验、后台一步）。
//! - [`query`]：图谱查询（全库合并图 + 裁剪、抽取总览）。
//! - 本文件：共享类型与落库去重（[`store_triples`]）、按篇子图回读。

pub mod digest;
pub mod edit;
pub mod extract;
pub mod pipeline;
pub mod query;
pub mod queue;
pub mod zh;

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
    /// 主语实体的中文译名（没有为空串；已有译名的行不覆盖）。
    pub subject_zh: String,
    /// 宾语实体的中文译名。
    pub object_zh: String,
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
            subject_zh: triple.subject_zh.clone(),
            object_zh: triple.object_zh.clone(),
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
    /// 中文译名（五期 UX1/G3；没有为空串）。
    pub name_zh: String,
    /// 实体类型（抽取时给的 method / dataset / metric / concept / task / other，可为空串）。
    pub entity_type: String,
    pub mention_count: i64,
    /// 首次出现的全篇段号（1 起）。
    pub first_seen_segment: i64,
    /// 首次出现的页码（1 起；P5B3/E5，从抽取段映射而来）。
    pub first_seen_page: i64,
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
    /// 人工编辑过（五期返修）：重抽替换上一轮时保留，界面标「已编辑」。
    pub edited: bool,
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
/// 批内实体按归一名合并计数，关系按归一谓词去重（置信度取最大）。
/// `run_id` 把三元组指回它的抽取批次（M1 起记录；spike 时期的旧行是 NULL）。
///
/// **一篇的图谱以最新一轮为准**（五期返修）：新批次落库时，这篇上一轮的三元组被替换掉，
/// 不再并集——以前旧行从不删，重抽一次知识页就多出一轮的内容，实体的提及数也跟着
/// 一轮轮累加、同键关系的出处停在最早那一轮。带人工编辑标记的三元组（`edited = 1`）
/// 例外：留着，新批次即使抽到同一条也不顶掉读者的改法。清旧行与写新批次在同一个
/// 事务里，落库失败时上一轮原样留着。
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
    // 归一之前先算这一批的轻量归并表（单复数 / 抄写缺字，M2 T2）——两条规则都
    // 不改语义，护栏（存在性 / 最短长度）保证不误伤。
    let raw_norms: Vec<String> = triples
        .iter()
        .flat_map(|triple| [normalize_entity(&triple.subject), normalize_entity(&triple.object)])
        .filter(|norm| !norm.is_empty())
        .collect();
    let folds = extract::entity_fold_map(&raw_norms);
    let norm_of = |raw: &str| -> String {
        let norm = normalize_entity(raw);
        folds.get(&norm).cloned().unwrap_or(norm)
    };
    let mut entities: Vec<(String, String, String, i64, i64, i64)> =
        Vec::new(); // (norm, display, zh, mentions, first_segment, first_page)
    let mut entity_index: HashMap<String, usize> = HashMap::new();
    let mut relations: Vec<(String, String, String, String, f64, i64, i64)> = Vec::new();
    let mut relation_index: HashMap<(String, String, String), usize> = HashMap::new();
    for triple in triples {
        for (raw, zh) in [
            (&triple.subject, &triple.subject_zh),
            (&triple.object, &triple.object_zh),
        ] {
            let norm = norm_of(raw);
            if norm.is_empty() {
                continue;
            }
            let next = entities.len();
            let entry = entity_index.entry(norm.clone()).or_insert(next);
            if *entry == next {
                entities.push((
                    norm.clone(),
                    (*raw).clone(),
                    (*zh).clone(),
                    0,
                    triple.source_segment,
                    triple.source_page,
                ));
            }
            let slot = &mut entities[*entry];
            slot.3 += 1;
            if triple.source_segment < slot.4 {
                // 节录不跨页（extract::segment_pages），页码随该条最早段一并写入。
                slot.4 = triple.source_segment;
                slot.5 = triple.source_page;
            }
        }
        let subject_norm = norm_of(&triple.subject);
        let object_norm = norm_of(&triple.object);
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

    // 清旧轮：没有人工编辑标记的旧三元组删掉（人工编辑过的留着）。
    tx.execute(
        "DELETE FROM kg_relations WHERE paper_id = ?1 AND edited = 0",
        [paper_id],
    )
    .map_err(|e| format!("清理上一轮三元组失败：{e}"))?;
    // 这篇实体的提及计数归零：上一轮的关系已经删了，计数不带进新一轮，随后由新批次重新累加。
    tx.execute(
        "UPDATE kg_entities SET mention_count = 0 WHERE paper_id = ?1",
        [paper_id],
    )
    .map_err(|e| format!("清零提及计数失败：{e}"))?;

    let mut entity_ids: HashMap<String, i64> = HashMap::new();
    for (norm, display, zh, mentions, first_segment, first_page) in &entities {
        tx.execute(
            "INSERT INTO kg_entities(paper_id, name, name_norm, name_zh, mention_count,
                                    first_seen_segment, first_seen_page)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(paper_id, name_norm) DO UPDATE SET
                 mention_count = kg_entities.mention_count + excluded.mention_count,
                 first_seen_segment = excluded.first_seen_segment,
                 first_seen_page = excluded.first_seen_page,
                 name_zh = CASE WHEN kg_entities.name_zh = '' THEN excluded.name_zh
                               ELSE kg_entities.name_zh END,
                 updated_at = datetime('now')",
            rusqlite::params![paper_id, display, norm, zh, mentions, first_segment, first_page],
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
        let (subject_id, object_id) = (entity_ids[&norm_of(subject)], entity_ids[&norm_of(object)]);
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
    // 只被人工编辑三元组引用的实体：新批次没提到它，计数记 1（与手动编辑引入实体时同一口径）。
    tx.execute(
        "UPDATE kg_entities SET mention_count = 1
         WHERE paper_id = ?1 AND mention_count = 0
           AND (EXISTS (SELECT 1 FROM kg_relations r WHERE r.subject_id = kg_entities.id)
             OR EXISTS (SELECT 1 FROM kg_relations r WHERE r.object_id = kg_entities.id))",
        [paper_id],
    )
    .map_err(|e| format!("修正提及计数失败：{e}"))?;
    // 回收孤儿实体：上一轮有、这一轮没有，也没有任何三元组在引用（译名随行一起走）。
    tx.execute(
        "DELETE FROM kg_entities WHERE paper_id = ?1
           AND NOT EXISTS (SELECT 1 FROM kg_relations r WHERE r.subject_id = kg_entities.id)
           AND NOT EXISTS (SELECT 1 FROM kg_relations r WHERE r.object_id = kg_entities.id)",
        [paper_id],
    )
    .map_err(|e| format!("回收孤儿实体失败：{e}"))?;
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
                "SELECT id, name, name_zh, entity_type, mention_count, first_seen_segment, first_seen_page
                 FROM kg_entities
                 WHERE paper_id = ?1 ORDER BY mention_count DESC, id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([paper_id], |row| {
                Ok(GraphNode {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    name_zh: row.get(2)?,
                    entity_type: row.get(3)?,
                    mention_count: row.get(4)?,
                    first_seen_segment: row.get(5)?,
                    first_seen_page: row.get(6)?,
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
                        source_segment, source_page, edited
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
                    edited: row.get::<_, i64>(8)? != 0,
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
            subject_zh: String::new(),
            object_zh: String::new(),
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

    /// 一篇的图谱以最新一轮为准（五期返修）：新批次落库时上一轮被替换掉，不再并集。
    /// 批内的折并 / 归一照旧；上一轮独有的三元组与实体不留下；实体行复用时译名留住。
    #[test]
    fn a_new_batch_replaces_the_previous_round() {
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
        // 上一轮留下的译名（回填或当时的抽取给的）：实体还被新一轮提到时要留住。
        conn.execute(
            "UPDATE kg_entities SET name_zh = '图卷积网络' WHERE paper_id = 1 AND name_norm = 'rgcn'",
            [],
        )
        .expect("zh");

        // 下一轮（内容变了）：同实体不同写法折并进既有行、同义谓词归一、英文谓词也归一。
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
        assert_eq!(second.relations, 2, "采用/使用 是同一条，outperforms 归一为优于");

        let graph = paper_subgraph(&conn, 1).expect("subgraph");
        let mut names: Vec<&str> = graph.nodes.iter().map(|n| n.name.as_str()).collect();
        names.sort_unstable();
        assert_eq!(names, ["R-GCN", "TransE", "message passing"], "上一轮独有的 FB15k-237 回收");
        let rgcn = graph.nodes.iter().find(|n| n.name == "R-GCN").expect("R-GCN");
        assert_eq!(rgcn.mention_count, 2, "只算这一轮提到的次数，不跨轮累加");
        assert_eq!(rgcn.first_seen_segment, 3, "首次出现跟着这一轮走");
        assert_eq!(rgcn.name_zh, "图卷积网络", "实体行复用，已有译名不丢");
        assert_eq!(graph.edges.len(), 2, "上一轮的「评估于」不在了");
        let merged = graph
            .edges
            .iter()
            .find(|e| e.predicate_norm == "使用")
            .expect("归一后的使用边");
        assert_eq!(merged.predicate, "使用", "谓词写法跟这一轮");
        assert_eq!(merged.source_segment, 3, "出处跟这一轮");
        assert_eq!(merged.subject_id, rgcn.id);
        assert!(!merged.edited);
        let outperforms = graph
            .edges
            .iter()
            .find(|e| e.predicate_norm == "优于")
            .expect("英文谓词也归一");
        assert_eq!(outperforms.source_segment, 4);
        let runs: i64 = conn
            .query_row("SELECT COUNT(*) FROM kg_runs", [], |r| r.get(0))
            .expect("count");
        assert_eq!(runs, 2, "两轮的批次行都留着（成本读数）");
    }

    /// 同一条三元组这一轮又抽到了：行是新一轮的（出处、批次指向都跟这一轮），不是旧行改个置信度。
    #[test]
    fn a_repeated_triple_takes_this_rounds_provenance() {
        let conn = setup();
        seed_paper(&conn, 1, "论文一");
        let first_id = next_run_id(&conn);
        store_triples(&conn, 1, &meta("fp-a"), &[triple("A", "使用", "B", 1)], Some(first_id))
            .expect("store");
        let second_id = first_id + 1;
        store_triples(&conn, 1, &meta("fp-b"), &[triple("A", "使用", "B", 9)], Some(second_id))
            .expect("store");
        let (segment, run, edited): (i64, i64, i64) = conn
            .query_row(
                "SELECT source_segment, run_id, edited FROM kg_relations WHERE paper_id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .expect("row");
        assert_eq!((segment, run, edited), (9, second_id, 0));
        let total: i64 = conn
            .query_row("SELECT COUNT(*) FROM kg_relations WHERE paper_id = 1", [], |r| r.get(0))
            .expect("count");
        assert_eq!(total, 1, "同一条还是一行");
    }

    fn triple_on(subject: &str, predicate: &str, object: &str, segment: i64, page: i64) -> TripleInput {
        TripleInput {
            source_segment: segment,
            source_page: page,
            ..triple(subject, predicate, object, segment)
        }
    }

    /// P5B3/E5：实体的首次出现页（first_seen_page）跟着最早的段一起落库，
    /// 回读子图时带出来。
    #[test]
    fn first_seen_page_is_stored_with_the_earliest_segment() {
        let conn = setup();
        seed_paper(&conn, 1, "论文一");
        store(
            &conn,
            1,
            &meta("fp-a"),
            &[
                triple_on("R-GCN", "评估于", "FB15k-237", 8, 3),
                triple_on("R-GCN", "使用", "message passing", 3, 1),
                triple_on("R-GCN", "基于", "GraphSAGE", 5, 2),
            ],
        )
        .expect("store");
        let graph = paper_subgraph(&conn, 1).expect("subgraph");
        let seen = |name: &str| {
            let node = graph.nodes.iter().find(|n| n.name == name).expect("node");
            (node.first_seen_segment, node.first_seen_page)
        };
        assert_eq!(seen("R-GCN"), (3, 1), "取最早的段及其所在页，不按插入顺序");
        assert_eq!(seen("FB15k-237"), (8, 3));
        assert_eq!(seen("GraphSAGE"), (5, 2));
    }

    fn next_run_id(conn: &Connection) -> i64 {
        conn.query_row("SELECT COALESCE(MAX(id), 0) + 1 FROM kg_runs", [], |r| r.get(0))
            .expect("next id")
    }

    /// 人工编辑过的三元组在下一轮替换时留着：新批次抽到同一条也不顶掉读者的改法；
    /// 只被它们引用的实体也留着（计数记 1）。没编辑过的照常被替换。
    #[test]
    fn manually_edited_triples_survive_the_next_round() {
        let conn = setup();
        seed_paper(&conn, 1, "论文一");
        store(
            &conn,
            1,
            &meta("fp-a"),
            &[
                triple("R-GCN", "采用", "message passing", 1),
                triple("R-GCN", "评估于", "FB15k-237", 2),
            ],
        )
        .expect("store");
        // 读者改了两条：一条只换了谓词的写法（归一键不变），一条把宾语换成手动输入的实体。
        let graph = paper_subgraph(&conn, 1).expect("subgraph");
        let adopted = graph
            .edges
            .iter()
            .find(|e| e.predicate_norm == "使用")
            .expect("采用边");
        let evaluated = graph
            .edges
            .iter()
            .find(|e| e.predicate_norm == "评估于")
            .expect("评估边");
        crate::brain::edit::update_triple(
            &conn,
            adopted.id,
            &crate::brain::edit::TripleEdit {
                subject: "R-GCN".into(),
                predicate: "使用".into(),
                object: "message passing".into(),
            },
        )
        .expect("edit 1");
        crate::brain::edit::update_triple(
            &conn,
            evaluated.id,
            &crate::brain::edit::TripleEdit {
                subject: "R-GCN".into(),
                predicate: "评估于".into(),
                object: "Cora".into(),
            },
        )
        .expect("edit 2");

        // 下一轮：抽到了与第一条同键的三元组（出处不同），另带一条新的；没抽到第二条。
        store(
            &conn,
            1,
            &meta("fp-b"),
            &[
                triple("R-GCN", "使用", "message passing", 7),
                triple("R-GCN", "基于", "GraphSAGE", 8),
            ],
        )
        .expect("store");

        let graph = paper_subgraph(&conn, 1).expect("subgraph");
        assert_eq!(graph.edges.len(), 3, "两条编辑过的 + 一条新的");
        let kept = graph.edges.iter().find(|e| e.id == adopted.id).expect("编辑过的第一条还在");
        assert!(kept.edited);
        assert_eq!((kept.predicate.as_str(), kept.confidence), ("使用", 1.0));
        assert_eq!(kept.source_segment, 1, "读者的版本原样，不被新批次的出处顶掉");
        let repositioned = graph
            .edges
            .iter()
            .find(|e| e.id == evaluated.id)
            .expect("编辑过的第二条还在");
        assert!(repositioned.edited);
        let cora = graph
            .nodes
            .iter()
            .find(|n| n.name == "Cora")
            .expect("只被编辑过的三元组引用的实体留着");
        assert_eq!(cora.mention_count, 1, "新批次没提到它，计数记 1");
        assert_eq!(repositioned.object_id, cora.id);
        let fresh = graph
            .edges
            .iter()
            .find(|e| e.predicate_norm == "基于")
            .expect("新的一条");
        assert!(!fresh.edited);
        assert_eq!(fresh.source_segment, 8);
        assert!(
            graph.nodes.iter().all(|n| n.name != "FB15k-237"),
            "宾语被换掉后没人引用的旧实体回收"
        );
        let rgcn = graph.nodes.iter().find(|n| n.name == "R-GCN").expect("R-GCN");
        assert_eq!(rgcn.mention_count, 2, "这一轮提到 2 次");
    }

    /// 清旧轮与写新批次在同一个事务里：写新批次失败时，上一轮一条不少。
    #[test]
    fn a_failed_store_leaves_the_previous_round_untouched() {
        let conn = setup();
        seed_paper(&conn, 1, "论文一");
        store(
            &conn,
            1,
            &meta("fp-a"),
            &[triple("A", "使用", "B", 1), triple("A", "属于", "C", 2)],
        )
        .expect("store");
        // 批次指向一个不存在的批次行：写关系时外键失败，事务整体回滚。
        let error = store_triples(&conn, 1, &meta("fp-b"), &[triple("A", "基于", "D", 3)], Some(9999))
            .expect_err("应当失败");
        assert!(error.contains("写入关系失败"), "{error}");
        let graph = paper_subgraph(&conn, 1).expect("subgraph");
        assert_eq!(graph.edges.len(), 2, "上一轮的两条都在");
        assert_eq!(graph.nodes.len(), 3, "实体也都在");
        let done: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM kg_runs WHERE paper_id = 1 AND status = 'done'",
                [],
                |r| r.get(0),
            )
            .expect("count");
        assert_eq!(done, 1, "没写成的新批次不留 done 行");
    }

    #[test]
    fn same_fingerprint_round_is_skipped_entirely() {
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

    /// M2 T2 回放：把 M1 已抽取的两篇关系行按新归一重放进干净库，
    /// 量实体数下降并列出全部归并对（人工抽检 20 条用）。不计费（只读副本）。
    ///
    /// ```sh
    /// P4M2_DB=/tmp/p4m1/library.db cargo test --manifest-path src-tauri/Cargo.toml \
    ///   replay_m1 -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "读 M1 库副本：设 P4M2_DB 指向副本（缺省 /tmp/p4m1/library.db）"]
    fn replay_m1_extraction_with_m2_normalization() {
        let db_path =
            std::env::var("P4M2_DB").unwrap_or_else(|_| "/tmp/p4m1/library.db".to_string());
        let source = Connection::open(&db_path).expect("open copy");
        let target = Connection::open_in_memory().expect("open target");
        target
            .execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        crate::db::migrations::run_migrations(&target).expect("migrate");

        let mut evidence: Vec<serde_json::Value> = Vec::new();
        for paper_id in [8i64, 9] {
            let (old_count,): (i64,) = source
                .query_row(
                    "SELECT COUNT(*) FROM kg_entities WHERE paper_id = ?1",
                    [paper_id],
                    |r| Ok((r.get(0)?,)),
                )
                .expect("old count");
            // 对照口径：老归一（无折并）在这同一批关系行上会得到多少个实体。
            // 直接比 kg_entities 行数不公平——那里面还有只出现在「另一端归一为空」
            // 的关系里的实体，回放输入（去重后的关系行）天然不含它们。
            let display_of: HashMap<String, String> = {
                let mut stmt = source
                    .prepare(
                        "SELECT name_norm, name FROM kg_entities WHERE paper_id = ?1
                         ORDER BY mention_count DESC",
                    )
                    .expect("prepare");
                let rows = stmt
                    .query_map([paper_id], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                    })
                    .expect("query");
                let mut map = HashMap::new();
                for row in rows {
                    let (norm, name) = row.expect("row");
                    map.entry(norm).or_insert(name);
                }
                map
            };
            let mut triples = Vec::new();
            {
                let mut stmt = source
                    .prepare(
                        "SELECT s.name, r.predicate, o.name, r.confidence, r.source_segment, r.source_page
                         FROM kg_relations r
                         JOIN kg_entities s ON s.id = r.subject_id
                         JOIN kg_entities o ON o.id = r.object_id
                         WHERE r.paper_id = ?1 ORDER BY r.id",
                    )
                    .expect("prepare");
                let rows = stmt
                    .query_map([paper_id], |row| {
                        Ok(TripleInput {
                            subject: row.get(0)?,
                            predicate: row.get(1)?,
                            object: row.get(2)?,
                            confidence: row.get(3)?,
                            subject_zh: String::new(),
                            object_zh: String::new(),
                            source_segment: row.get(4)?,
                            source_page: row.get(5)?,
                        })
                    })
                    .expect("query");
                for row in rows {
                    triples.push(row.expect("row"));
                }
            }
            // 这一批的归并对（证据用：短名 → 长名，都带显示名）。
            let norms: Vec<String> = triples
                .iter()
                .flat_map(|t| {
                    [
                        extract::normalize_entity(&t.subject),
                        extract::normalize_entity(&t.object),
                    ]
                })
                .filter(|n| !n.is_empty())
                .collect();
            let folds = extract::entity_fold_map(&norms);
            let comparable_before = norms
                .iter()
                .collect::<std::collections::HashSet<_>>()
                .len();
            let pairs: Vec<serde_json::Value> = folds
                .iter()
                .map(|(from, to)| {
                    serde_json::json!({
                        "from": display_of.get(from).cloned().unwrap_or_else(|| from.clone()),
                        "to": display_of.get(to).cloned().unwrap_or_else(|| to.clone()),
                    })
                })
                .collect();

            target
                .execute(
                    "INSERT INTO papers(id, title, file_path, file_hash, file_size)
                     VALUES (?1, ?2, ?3, ?4, 1)",
                    rusqlite::params![
                        paper_id,
                        format!("论文{paper_id}"),
                        format!("x{paper_id}.pdf"),
                        format!("h{paper_id}")
                    ],
                )
                .expect("seed");
            let outcome = store_triples(
                &target,
                paper_id,
                &RunMeta {
                    fingerprint: format!("replay-{paper_id}"),
                    provider_name: "replay".into(),
                    model: "replay".into(),
                    segments_total: 0,
                    prompt_tokens: 0,
                    completion_tokens: 0,
                },
                &triples,
                None,
            )
            .expect("replay store");
            println!(
                "paper {paper_id}：同批实体 {comparable_before} → {}（归并 {} 对，kg_entities 全表 {old_count} 行）；关系 {} → {}",
                outcome.entities,
                pairs.len(),
                triples.len(),
                outcome.relations
            );
            for pair in &pairs {
                println!("  {}  ⊂  {}", pair["from"], pair["to"]);
            }
            evidence.push(serde_json::json!({
                "paperId": paper_id,
                "entitiesBefore": comparable_before,
                "entitiesAfter": outcome.entities,
                "kgEntitiesRows": old_count,
                "relationsReplayed": triples.len(),
                "relationsStored": outcome.relations,
                "mergedPairs": pairs,
            }));
        }
        let out = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../docs/reports/assets/p4m2-normalize.json");
        std::fs::write(
            &out,
            serde_json::to_string_pretty(&serde_json::json!({ "papers": evidence }))
                .expect("serialize"),
        )
        .expect("write evidence");
        println!("证据已写入 {}", out.display());
    }
}
