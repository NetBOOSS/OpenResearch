//! M1 图谱查询：全库合并图（跨文献同名实体并点、谓词聚合）与抽取总览。
//! 按篇子图在 [`crate::brain::paper_subgraph`]（spike 起就有，M1 沿用）。

use std::collections::HashMap;

use rusqlite::Connection;
use serde::Serialize;

use crate::brain::normalize_entity;

/// 一个合并实体在一篇文献里的出处（P5B3/E5）：所在页、首次出现的段号、该篇提及数。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityOrigin {
    pub paper_id: i64,
    /// 这篇里涉及该实体的三元组的最小 source_page（与 segment 取自同一条）；没有任何关联边时
    /// 退实体自身的 first_seen_page / first_seen_segment。
    pub page: i64,
    /// 该条三元组的出处段号（1 起）；没有边时是实体行的 first_seen_segment。
    pub segment: i64,
    /// 该实体在这篇文献里被三元组提到的次数。
    pub mentions: i64,
}

/// 一个合并实体：归一名相同的跨文献实体并为一点。`origins` 按 paper_id 升序。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedNode {
    /// 归一名（前端当节点 id 用）。
    pub key: String,
    /// 显示名：取提及数最高的那篇里的写法。
    pub name: String,
    /// 中文译名（任一篇里有就用；跨篇不一致取先到的）。
    pub name_zh: String,
    /// 实体类型（多篇里第一个非空的；抽取时给出，可为空串）。
    pub entity_type: String,
    /// 出现过该实体的文献 id（升序，旧字段保留兼容）。
    pub papers: Vec<i64>,
    /// 各文献的出处、首次段号与提及数（P5B3/E5）。
    pub origins: Vec<EntityOrigin>,
    pub mention_count: i64,
    /// 度数（合并后邻接边数；裁剪按它排）。
    pub degree: i64,
}

/// 一条合并边在一篇文献里的出处（P5B3/E5）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkOrigin {
    pub paper_id: i64,
    pub page: i64,
    pub segment: i64,
}

/// 合并图的一条边：同 (subject, 谓词归一, object) 的三元组聚成一条，带计数。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedLink {
    pub source: String,
    pub target: String,
    /// 谓词显示形式（取第一条的写法）。
    pub predicate: String,
    pub predicate_norm: String,
    /// 聚合前同键三元组出现过的次数（跨文献重复算多次）。
    pub count: i64,
    /// 这些三元组来自哪些文献。
    pub papers: Vec<i64>,
    /// 各文献里这一条关系的出处页 / 段（P5B3/E5；旧 `papers` 字段保留）。
    pub origins: Vec<LinkOrigin>,
    pub confidence: f64,
}

/// 合并图 + 裁剪读数（节点超过上限时按度数优先保留，其余省略并计数）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryGraph {
    pub nodes: Vec<MergedNode>,
    pub links: Vec<MergedLink>,
    /// 合并后的总节点数（裁剪前）。
    pub total_nodes: usize,
    pub total_links: usize,
    /// 因超上限被省略的节点数 / 因此失掉的边数。
    pub omitted_nodes: usize,
    pub omitted_links: usize,
    /// 本次生效的节点上限（裁剪没发生时等于 total_nodes）。
    pub node_cap: usize,
}

/// 全库合并图。`node_cap` 是节点上限（0 = 不裁剪）；边只保留两端都在保留集里的。
/// 节点按（度数, 提及数, key）排序取前 cap 个——高度数节点优先，度数并列时
/// 提及多的优先。
pub fn library_graph(conn: &Connection, node_cap: usize) -> Result<LibraryGraph, String> {
    // 1) 收实体：norm → (显示名, 显示名的单篇提及数, 总提及数)。显示名取单篇
    //    提及数最高的写法（并列先到先得）。
    struct Acc {
        display: String,
        display_mentions: i64,
        mentions: i64,
        zh: String,
        entity_type: String,
    }
    let mut names: HashMap<String, Acc> = HashMap::new();
    let mut papers: HashMap<String, Vec<i64>> = HashMap::new();
    // 每篇实体的出处：先按实体行的 first_seen 兜底；这篇里有关联边的，以边里最早的那条三元组为准
    // （见下面扫边后的覆盖）。
    let mut origins: HashMap<(String, i64), EntityOrigin> = HashMap::new();
    // 每篇实体涉及的三元组里 (source_page, source_segment) 最小的一条。
    let mut earliest: HashMap<(String, i64), (i64, i64)> = HashMap::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT name, name_norm, paper_id, mention_count, name_zh, entity_type,
                        first_seen_page, first_seen_segment
                 FROM kg_entities",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, i64>(7)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (name, norm, paper_id, mentions, zh, entity_type, first_page, first_segment) =
                row.map_err(|e| e.to_string())?;
            let slot = names.entry(norm.clone()).or_insert(Acc {
                display: name.clone(),
                display_mentions: 0,
                mentions: 0,
                zh: String::new(),
                entity_type: String::new(),
            });
            slot.mentions += mentions;
            if mentions > slot.display_mentions {
                slot.display = name;
                slot.display_mentions = mentions;
            }
            if slot.zh.is_empty() && !zh.is_empty() {
                slot.zh = zh;
            }
            if slot.entity_type.is_empty() && !entity_type.is_empty() {
                slot.entity_type = entity_type;
            }
            let list = papers.entry(norm.clone()).or_default();
            if !list.contains(&paper_id) {
                list.push(paper_id);
            }
            origins.entry((norm, paper_id)).or_insert(EntityOrigin {
                paper_id,
                page: first_page,
                segment: first_segment,
                mentions,
            });
        }
    }

    // 2) 收边：直接在 SQL 里把两端归一名算好（name_norm 都在实体行上）。
    let mut links: Vec<MergedLink> = Vec::new();
    let mut index: HashMap<(String, String, String), usize> = HashMap::new();
    let mut degree: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT s.name_norm, r.predicate, r.predicate_norm, o.name_norm,
                        r.paper_id, r.confidence, r.source_segment, r.source_page
                 FROM kg_relations r
                 JOIN kg_entities s ON s.id = r.subject_id
                 JOIN kg_entities o ON o.id = r.object_id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, f64>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, i64>(7)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (
                subject,
                predicate,
                predicate_norm,
                object,
                paper_id,
                confidence,
                source_segment,
                source_page,
            ) = row.map_err(|e| e.to_string())?;
            // 节点出处：记下该实体在这篇里涉及的三元组的最小 (source_page, source_segment)。
            // 页与段取同一条三元组，落点才不会错页。
            for endpoint in [&subject, &object] {
                let slot = earliest
                    .entry((endpoint.clone(), paper_id))
                    .or_insert((source_page, source_segment));
                if (source_page, source_segment) < *slot {
                    *slot = (source_page, source_segment);
                }
            }
            let key = (subject.clone(), predicate_norm.clone(), object.clone());
            let next = links.len();
            let entry = index.entry(key).or_insert(next);
            if *entry == next {
                links.push(MergedLink {
                    source: subject,
                    target: object,
                    predicate,
                    predicate_norm,
                    count: 1,
                    papers: vec![paper_id],
                    origins: vec![LinkOrigin {
                        paper_id,
                        page: source_page,
                        segment: source_segment,
                    }],
                    confidence,
                });
                // 度数按合并后的边计：新键才加分。
                *degree.entry(links[*entry].source.clone()).or_insert(0) += 1;
                *degree.entry(links[*entry].target.clone()).or_insert(0) += 1;
            } else {
                let slot = &mut links[*entry];
                slot.count += 1;
                slot.confidence = slot.confidence.max(confidence);
                if !slot.papers.contains(&paper_id) {
                    slot.papers.push(paper_id);
                }
                match slot.origins.iter_mut().find(|origin| origin.paper_id == paper_id) {
                    Some(origin) => {
                        if (source_page, source_segment) < (origin.page, origin.segment) {
                            origin.page = source_page;
                            origin.segment = source_segment;
                        }
                    }
                    None => slot.origins.push(LinkOrigin {
                        paper_id,
                        page: source_page,
                        segment: source_segment,
                    }),
                }
            }
        }
    }
    for link in &mut links {
        link.origins.sort_by_key(|origin| origin.paper_id);
    }
    // 有关联边的实体：出处以边里最早的那条三元组为准（页、段取自同一条）；没有边的留着实体行上的。
    // 不拿实体行与边逐项取小：存量里实体行的 first_seen_segment 可能已经没有对应的三元组，
    // 逐项取小会拼出「页来自边、段来自实体行」的对。
    for ((norm, paper_id), (page, segment)) in earliest {
        if let Some(origin) = origins.get_mut(&(norm, paper_id)) {
            origin.page = page;
            origin.segment = segment;
        }
    }
    let mut node_origins: HashMap<String, Vec<EntityOrigin>> = HashMap::new();
    for ((norm, _), origin) in origins {
        node_origins.entry(norm).or_default().push(origin);
    }
    for list in node_origins.values_mut() {
        list.sort_by_key(|origin| origin.paper_id);
    }
    let total_nodes = names.len();
    let total_links = links.len();

    // 3) 裁剪：按（度数, 提及数, key）排序取前 cap。
    let mut keys: Vec<(String, i64, i64)> = names
        .iter()
        .map(|(norm, acc)| (norm.clone(), *degree.get(norm).unwrap_or(&0), acc.mentions))
        .collect();
    keys.sort_by(|a, b| b.1.cmp(&a.1).then(b.2.cmp(&a.2)).then(a.0.cmp(&b.0)));
    let keep: std::collections::HashSet<String> = if node_cap > 0 && keys.len() > node_cap {
        keys.iter().take(node_cap).map(|(k, _, _)| k.clone()).collect()
    } else {
        keys.iter().map(|(k, _, _)| k.clone()).collect()
    };

    let mut nodes: Vec<MergedNode> = names
        .iter()
        .filter(|(norm, _)| keep.contains(*norm))
        .map(|(norm, acc)| {
            let mut list = papers.get(norm).cloned().unwrap_or_default();
            list.sort_unstable();
            MergedNode {
                key: norm.clone(),
                name: acc.display.clone(),
                name_zh: acc.zh.clone(),
                entity_type: acc.entity_type.clone(),
                papers: list,
                origins: node_origins.get(norm).cloned().unwrap_or_default(),
                mention_count: acc.mentions,
                degree: *degree.get(norm).unwrap_or(&0),
            }
        })
        .collect();
    nodes.sort_by(|a, b| b.degree.cmp(&a.degree).then(b.mention_count.cmp(&a.mention_count)).then(a.key.cmp(&b.key)));

    let before = links.len();
    links.retain(|link| keep.contains(&link.source) && keep.contains(&link.target));
    let kept_links = links.len();
    let kept_nodes = keep.len();

    Ok(LibraryGraph {
        nodes,
        links,
        total_nodes,
        total_links,
        omitted_nodes: total_nodes.saturating_sub(kept_nodes),
        omitted_links: before - kept_links,
        node_cap: if node_cap == 0 { total_nodes } else { node_cap },
    })
}

/// 抽取产线总览（设置页「科研大脑」区与 M3 全库视图的数据源）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrainStatus {
    /// 队列里各状态的篇数。
    pub pending: usize,
    pub running: usize,
    pub done: usize,
    pub failed: usize,
    /// 没进过队列的文献数（还没自动入队，通常是还没有页缓存）。
    pub not_enqueued: usize,
    /// 正在抽取的篇（title 从 papers 查；段进度从 kg_runs 查）。
    pub current: Option<CurrentExtraction>,
    /// 失败篇与原因（重抽全部按钮的依据）。
    pub failed_papers: Vec<FailedPaper>,
    /// 全库累计读数（kg_runs 里 done 批次的合计）。
    pub total_triples: i64,
    pub total_prompt_tokens: i64,
    pub total_completion_tokens: i64,
    /// 译名回填（五期 UX1/G3）：开关开着吗、还剩多少个名字没译、上一次停下的话。
    pub zh_running: bool,
    pub zh_pending: usize,
    pub zh_note: String,
    /// 译名回填这一轮的进度（五期 B1/B2）：总数、已完成数、批数（一批 40 个）、已经开翻到第几批。
    pub zh_total: usize,
    pub zh_done: usize,
    pub zh_batches: usize,
    pub zh_batch: usize,
    /// 「自动生成要点」开关开着吗（五期 E-2/F6；v0.4.7 起缺省关）：设置页上那个勾选框读它。
    pub auto_digest: bool,
    /// 「自动抽取新文献」开关开着吗（四期 M1；v0.4.7 起缺省关）：设置页上那个勾选框读它
    /// （以前没有这一项，勾选框只记自己这一趟的状态，关掉再打开设置页还显示勾着）。
    pub auto_extract: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentExtraction {
    pub paper_id: i64,
    pub title: String,
    pub segments_done: i64,
    pub segments_total: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedPaper {
    pub paper_id: i64,
    pub title: String,
    pub error: String,
}

pub fn brain_status(conn: &Connection) -> Result<BrainStatus, String> {
    let count = |status: &str| -> Result<usize, String> {
        Ok(conn
            .query_row(
                "SELECT COUNT(*) FROM kg_queue WHERE status = ?1",
                [status],
                |r| r.get::<_, i64>(0),
            )
            .map_err(|e| e.to_string())? as usize)
    };
    let not_enqueued = conn
        .query_row(
            "SELECT COUNT(*) FROM papers p WHERE NOT EXISTS (SELECT 1 FROM kg_queue q WHERE q.paper_id = p.id)",
            [],
            |r| r.get::<_, i64>(0),
        )
        .map_err(|e| e.to_string())? as usize;

    let current = conn
        .query_row(
            "SELECT q.paper_id, p.title, r.segments_done, r.segments_total
             FROM kg_queue q
             JOIN papers p ON p.id = q.paper_id
             LEFT JOIN kg_runs r ON r.paper_id = q.paper_id
                  AND r.fingerprint = q.last_fingerprint
             WHERE q.status = 'running'
             ORDER BY q.id DESC LIMIT 1",
            [],
            |row| {
                Ok(CurrentExtraction {
                    paper_id: row.get(0)?,
                    title: row.get(1)?,
                    segments_done: row.get(2).unwrap_or(0),
                    segments_total: row.get(3).unwrap_or(0),
                })
            },
        )
        .ok();

    let mut failed_papers = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT q.paper_id, p.title, q.last_error FROM kg_queue q
                 JOIN papers p ON p.id = q.paper_id
                 WHERE q.status = 'failed' ORDER BY q.paper_id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok(FailedPaper {
                    paper_id: row.get(0)?,
                    title: row.get(1)?,
                    error: row.get(2)?,
                })
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            failed_papers.push(row.map_err(|e| e.to_string())?);
        }
    }

    let (total_triples, total_prompt, total_completion) = conn
        .query_row(
            "SELECT COALESCE(SUM(triples_found), 0), COALESCE(SUM(prompt_tokens), 0),
                    COALESCE(SUM(completion_tokens), 0)
             FROM kg_runs WHERE status = 'done'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|e| e.to_string())?;

    let backfill = crate::brain::zh::backfill_status(conn)?;

    Ok(BrainStatus {
        pending: count("pending")?,
        running: count("running")?,
        done: count("done")?,
        failed: count("failed")?,
        not_enqueued,
        current,
        failed_papers,
        total_triples,
        total_prompt_tokens: total_prompt,
        total_completion_tokens: total_completion,
        zh_running: backfill.running,
        zh_pending: backfill.pending,
        zh_note: backfill.note,
        zh_total: backfill.total,
        zh_done: backfill.done,
        zh_batches: backfill.batches,
        zh_batch: backfill.batch,
        auto_digest: crate::brain::digest::auto_digest_on(conn),
        auto_extract: crate::brain::queue::auto_extract_on(conn),
    })
}

/// 实体归一名（查询侧暴露给 M2/M3 的工具用）。
pub fn entity_key(name: &str) -> String {
    normalize_entity(name)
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

    fn seed_paper(conn: &Connection, id: i64) {
        conn.execute(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (?1, ?2, ?3, ?4, 1)",
            rusqlite::params![id, format!("论文{id}"), format!("papers/{id}.pdf"), format!("h{id}")],
        )
        .expect("seed");
    }

    /// 造一篇的图谱数据：实体按 (name, norm) 落，边按实体 id 连。
    fn seed_graph(conn: &Connection, paper_id: i64, edges: &[(&str, &str, &str, &str, f64)]) {
        for (subject, predicate, object, predicate_norm, confidence) in edges {
            for (name, norm) in [(subject, &normalize_entity(subject)), (object, &normalize_entity(object))] {
                conn.execute(
                    "INSERT INTO kg_entities(paper_id, name, name_norm, mention_count)
                     VALUES (?1, ?2, ?3, 1)
                     ON CONFLICT(paper_id, name_norm) DO UPDATE SET
                         mention_count = kg_entities.mention_count + 1",
                    rusqlite::params![paper_id, name, norm],
                )
                .expect("entity");
            }
            let ids: (i64, i64) = conn
                .query_row(
                    "SELECT (SELECT id FROM kg_entities WHERE paper_id=?1 AND name_norm=?2),
                            (SELECT id FROM kg_entities WHERE paper_id=?1 AND name_norm=?3)",
                    rusqlite::params![paper_id, normalize_entity(subject), normalize_entity(object)],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .expect("ids");
            conn.execute(
                "INSERT INTO kg_relations(paper_id, subject_id, object_id, predicate, predicate_norm,
                                         confidence, source_segment, source_page)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, 1)",
                rusqlite::params![paper_id, ids.0, ids.1, predicate, predicate_norm, confidence],
            )
            .expect("edge");
        }
    }

    #[test]
    fn merges_same_entities_across_papers_and_aggregates_predicates() {
        let conn = setup();
        seed_paper(&conn, 1);
        seed_paper(&conn, 2);
        seed_graph(
            &conn,
            1,
            &[("R-GCN", "采用", "message passing", "使用", 0.8)],
        );
        seed_graph(
            &conn,
            2,
            &[
                ("RGCN", "使用", "Message Passing", "使用", 0.9),
                ("RGCN", "评估于", "FB15k-237", "评估于", 0.7),
            ],
        );

        let graph = library_graph(&conn, 0).expect("graph");
        assert_eq!(graph.total_nodes, 3, "rgcn / messagepassing / fb15k237");
        assert_eq!(graph.total_links, 2);
        assert_eq!(graph.omitted_nodes, 0);
        let rgcn = graph.nodes.iter().find(|n| n.key == "rgcn").expect("rgcn");
        assert_eq!(rgcn.papers, vec![1, 2]);
        assert_eq!(rgcn.mention_count, 3, "两篇共提到 3 次");
        assert_eq!(rgcn.degree, 2);
        let usage = graph
            .links
            .iter()
            .find(|l| l.predicate_norm == "使用")
            .expect("合并的使用边");
        assert_eq!(usage.count, 2, "跨文献同谓词聚合计数");
        assert_eq!(usage.papers, vec![1, 2]);
        assert_eq!(usage.confidence, 0.9, "置信度取最大");
    }

    fn seed_entity(
        conn: &Connection,
        paper_id: i64,
        name: &str,
        mentions: i64,
        first_segment: i64,
        first_page: i64,
    ) -> i64 {
        conn.execute(
            "INSERT INTO kg_entities(paper_id, name, name_norm, mention_count,
                                    first_seen_segment, first_seen_page)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![
                paper_id,
                name,
                normalize_entity(name),
                mentions,
                first_segment,
                first_page
            ],
        )
        .expect("entity");
        entity_id(conn, paper_id, name)
    }

    fn seed_relation(
        conn: &Connection,
        paper_id: i64,
        subject_id: i64,
        predicate: &str,
        object_id: i64,
        segment: i64,
        page: i64,
    ) {
        conn.execute(
            "INSERT INTO kg_relations(paper_id, subject_id, object_id, predicate, predicate_norm,
                                     confidence, source_segment, source_page)
             VALUES (?1, ?2, ?3, ?4, ?4, 0.8, ?5, ?6)",
            rusqlite::params![paper_id, subject_id, object_id, predicate, segment, page],
        )
        .expect("relation");
    }

    /// P5B3/E5：节点 origins 按文献给出涉及该实体的三元组的最小 (page, segment)，
    /// 每篇一条且带该篇提及数；MergedLink.origins 带各文献的出处页；没有关联边的
    /// 实体退实体自身的 first_seen_page。origins 按 paperId 升序。
    #[test]
    fn origins_report_min_triple_page_per_paper_sorted_and_deduped() {
        let conn = setup();
        seed_paper(&conn, 1);
        seed_paper(&conn, 2);
        seed_paper(&conn, 3);
        // 第 1 篇：R-GCN 行上写的是较晚的 (seg 9, page 2)，但有一条更早的 (seg 4, page 1)。
        let rgcn1 = seed_entity(&conn, 1, "R-GCN", 3, 9, 2);
        let mp1 = seed_entity(&conn, 1, "message passing", 1, 9, 2);
        let fb1 = seed_entity(&conn, 1, "FB15k-237", 1, 4, 1);
        seed_relation(&conn, 1, rgcn1, "使用", mp1, 9, 2);
        seed_relation(&conn, 1, rgcn1, "评估于", fb1, 4, 1);
        // 第 2 篇：同键三元组并入合并边；实体是另一种写法。
        let rgcn2 = seed_entity(&conn, 2, "RGCN", 2, 2, 1);
        let mp2 = seed_entity(&conn, 2, "Message Passing", 1, 2, 1);
        seed_relation(&conn, 2, rgcn2, "使用", mp2, 2, 1);
        // 第 3 篇：只有实体行、没有关联边；外加一个实体行的 first_seen 已对不上现存三元组的
        // （旧轮遗留）——出处以边里最早的那条为准，页与段取自同一条，不拼「页来自边、段来自实体行」。
        seed_entity(&conn, 3, "Solo", 1, 7, 3);
        let stale = seed_entity(&conn, 3, "Stale", 1, 15, 19);
        let partner = seed_entity(&conn, 3, "Partner", 1, 26, 19);
        seed_relation(&conn, 3, stale, "基于", partner, 26, 19);

        let graph = library_graph(&conn, 0).expect("graph");
        let rgcn = graph.nodes.iter().find(|n| n.key == "rgcn").expect("rgcn");
        assert_eq!(rgcn.papers, vec![1, 2]);
        assert_eq!(
            rgcn.origins,
            vec![
                EntityOrigin { paper_id: 1, page: 1, segment: 4, mentions: 3 },
                EntityOrigin { paper_id: 2, page: 1, segment: 2, mentions: 2 },
            ],
            "每篇取涉及实体的最小 (page, segment)，带该篇提及数，按篇升序"
        );
        assert_eq!(rgcn.mention_count, 5, "提及数仍是两篇之和");

        let mp = graph.nodes.iter().find(|n| n.key == "messagepassing").expect("mp");
        assert_eq!(
            mp.origins,
            vec![
                EntityOrigin { paper_id: 1, page: 2, segment: 9, mentions: 1 },
                EntityOrigin { paper_id: 2, page: 1, segment: 2, mentions: 1 },
            ]
        );

        let solo = graph.nodes.iter().find(|n| n.key == "solo").expect("solo");
        assert_eq!(
            solo.origins,
            vec![EntityOrigin { paper_id: 3, page: 3, segment: 7, mentions: 1 }],
            "没有关联边的实体退实体自身的 first_seen_page"
        );

        let stale = graph.nodes.iter().find(|n| n.key == "stale").expect("stale");
        assert_eq!(
            stale.origins,
            vec![EntityOrigin { paper_id: 3, page: 19, segment: 26, mentions: 1 }],
            "实体行的 first_seen 对不上现存三元组时，出处取边里最早那条（页、段同源）"
        );
        let partner = graph.nodes.iter().find(|n| n.key == "partner").expect("partner");
        assert_eq!(
            partner.origins,
            vec![EntityOrigin { paper_id: 3, page: 19, segment: 26, mentions: 1 }]
        );

        let usage = graph
            .links
            .iter()
            .find(|l| l.predicate_norm == "使用")
            .expect("合并的使用边");
        assert_eq!(usage.count, 2);
        assert_eq!(usage.papers, vec![1, 2], "同一篇多条不重复计篇");
        assert_eq!(
            usage.origins,
            vec![
                LinkOrigin { paper_id: 1, page: 2, segment: 9 },
                LinkOrigin { paper_id: 2, page: 1, segment: 2 },
            ],
            "合并边带各文献的出处页 / 段，按篇升序"
        );
    }

    #[test]
    fn caps_nodes_by_degree_and_reports_omissions() {
        let conn = setup();
        seed_paper(&conn, 1);
        // 一条链 A-B-C-D-E：A、B 度数最高；cap=3 时留 A、B、C。
        seed_graph(
            &conn,
            1,
            &[
                ("A", "包含", "B", "包含", 0.9),
                ("B", "包含", "C", "包含", 0.9),
                ("C", "包含", "D", "包含", 0.9),
                ("D", "包含", "E", "包含", 0.9),
            ],
        );
        let graph = library_graph(&conn, 3).expect("graph");
        assert_eq!(graph.nodes.len(), 3);
        assert_eq!(graph.total_nodes, 5);
        assert_eq!(graph.omitted_nodes, 2);
        let keys: Vec<&str> = graph.nodes.iter().map(|n| n.key.as_str()).collect();
        assert_eq!(keys, vec!["b", "c", "d"], "度数优先：B/C/D 都是 2 度，A/E 是 1 度");
        // B-C、C-D 两端都在保留集；A-B、D-E 各失一条。
        assert_eq!(graph.links.len(), 2);
        assert_eq!(graph.omitted_links, 2);
        assert_eq!(graph.node_cap, 3);
    }

    #[test]
    fn brain_status_reports_queue_counts_failures_and_totals() {
        let conn = setup();
        seed_paper(&conn, 1);
        seed_paper(&conn, 2);
        seed_paper(&conn, 3); // 没入队
        conn.execute_batch(
            "INSERT INTO kg_queue(paper_id, status) VALUES (1, 'done'), (2, 'failed');
             UPDATE kg_queue SET last_error = '段 3 两次调用都失败：超时' WHERE paper_id = 2;
             INSERT INTO kg_runs(paper_id, fingerprint, status, triples_found, prompt_tokens, completion_tokens)
             VALUES (1, 'fp', 'done', 12, 100, 50);",
        )
        .expect("seed queue");

        let status = brain_status(&conn).expect("status");
        assert_eq!((status.done, status.failed, status.pending, status.running), (1, 1, 0, 0));
        assert_eq!(status.not_enqueued, 1);
        assert_eq!(status.current, None);
        assert_eq!(status.failed_papers.len(), 1);
        assert_eq!(status.failed_papers[0].paper_id, 2);
        assert!(status.failed_papers[0].error.contains("两次调用都失败"));
        assert_eq!(status.total_triples, 12);
        assert_eq!(status.total_prompt_tokens, 100);
        assert_eq!(status.total_completion_tokens, 50);
    }

    /// 读性能读数（报告用）：合成一个 20 篇 × 400 实体 × 300 边的库（8000 实体、6000 边），
    /// 全量合并 + cap=2000 裁剪要在秒级内完成。断言放宽到 5 秒防偶发，真实读数看 --nocapture 输出。
    #[test]
    fn merging_a_synthetic_large_library_stays_fast() {
        let conn = setup();
        for paper in 1..=20i64 {
            seed_paper(&conn, paper);
            let mut entities = Vec::new();
            for i in 0..400 {
                // 每 50 个实体跨篇共享一个名字，制造合并键。
                let name = if i % 50 == 0 {
                    format!("Shared-{i}")
                } else {
                    format!("P{paper}-E{i}")
                };
                entities.push(name);
            }
            for name in &entities {
                conn.execute(
                    "INSERT INTO kg_entities(paper_id, name, name_norm, mention_count)
                     VALUES (?1, ?2, ?3, 1)
                     ON CONFLICT(paper_id, name_norm) DO UPDATE SET
                         mention_count = kg_entities.mention_count + 1",
                    rusqlite::params![paper, name, normalize_entity(name)],
                )
                .expect("entity");
            }
            for i in 0..300 {
                let subject = entity_id(&conn, paper, &entities[i % 400]);
                let object = entity_id(&conn, paper, &entities[(i * 7 + 1) % 400]);
                conn.execute(
                    "INSERT INTO kg_relations(paper_id, subject_id, object_id, predicate, predicate_norm,
                                             confidence, source_segment, source_page)
                     VALUES (?1, ?2, ?3, '使用', '使用', 0.8, 1, 1)",
                    rusqlite::params![paper, subject, object],
                )
                .expect("edge");
            }
        }
        let started = std::time::Instant::now();
        let graph = library_graph(&conn, 2000).expect("graph");
        let elapsed = started.elapsed();
        println!("合成大库合并读数：{} 实体 → 保留 {} 节点 / {} 边，用时 {elapsed:?}", graph.total_nodes, graph.nodes.len(), graph.links.len());
        assert!(graph.nodes.len() <= 2000);
        assert!(graph.total_nodes > 7000, "合成库要有规模：{}", graph.total_nodes);
        assert!(
            elapsed < std::time::Duration::from_secs(5),
            "合并应当在秒级内完成：{elapsed:?}"
        );
    }

    fn entity_id(conn: &Connection, paper_id: i64, name: &str) -> i64 {
        conn.query_row(
            "SELECT id FROM kg_entities WHERE paper_id = ?1 AND name_norm = ?2",
            rusqlite::params![paper_id, normalize_entity(name)],
            |r| r.get(0),
        )
        .expect("entity id")
    }
}
