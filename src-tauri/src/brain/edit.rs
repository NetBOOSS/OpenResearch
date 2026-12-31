//! M2 T1 的数据层：三元组的编辑与删除（写回 M1 表）、按篇抽取状态、强制重抽。
//!
//! 编辑语义：改主/宾语 = 换挂到（必要时新建）归一后的实体行；改谓词 = 重算归一。
//! 撞上同篇已有的同键三元组时报错拒绝（不悄悄合并），前端原样展示原因。
//! 编辑过的行带人工编辑标记（`edited = 1`）：重抽按篇替换上一轮时留着，不被模型的新结果顶掉。
//! 删除 = 删 `kg_relations` 一行（实体行当时留着；下次重抽替换时，不再被任何三元组引用的
//! 实体行会被回收）。删除不留墓碑——重抽时模型又抽到的那条会回来。

use rusqlite::Connection;
use serde::Serialize;

use crate::brain::extract::{normalize_entity, normalize_predicate};

/// 编辑一条三元组的输入；三个字段都必填（前端就地编辑三格）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TripleEdit {
    pub subject: String,
    pub predicate: String,
    pub object: String,
}

/// 编辑后的回读（前端刷新列表与图用）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TripleEditOutcome {
    pub relation_id: i64,
    pub subject: String,
    pub predicate: String,
    pub predicate_norm: String,
    pub object: String,
}

/// 校验字段（非空、长度上限与抽取侧一致）。
fn validate(field: &str, what: &str) -> Result<(), String> {
    let trimmed = field.trim();
    if trimmed.is_empty() {
        return Err(format!("{what}不能为空"));
    }
    if trimmed.chars().count() > 80 {
        return Err(format!("{what}太长（超过 80 字符）"));
    }
    Ok(())
}

/// 编辑一条三元组。撞键（同篇同主宾同归一谓词的行已存在且不是自己）报错。
pub fn update_triple(
    conn: &Connection,
    relation_id: i64,
    edit: &TripleEdit,
) -> Result<TripleEditOutcome, String> {
    validate(&edit.subject, "主语")?;
    validate(&edit.predicate, "谓词")?;
    validate(&edit.object, "宾语")?;

    let paper_id: i64 = conn
        .query_row(
            "SELECT paper_id FROM kg_relations WHERE id = ?1",
            [relation_id],
            |r| r.get(0),
        )
        .map_err(|_| format!("三元组不存在：id={relation_id}"))?;

    let subject_norm = normalize_entity(&edit.subject);
    let object_norm = normalize_entity(&edit.object);
    if subject_norm.is_empty() || object_norm.is_empty() {
        return Err("主语或宾语归一后为空（只剩标点或非中英文字符）".into());
    }
    if subject_norm == object_norm {
        return Err("主语和宾语不能是同一个实体".into());
    }
    let predicate_norm = normalize_predicate(&edit.predicate);

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("开启事务失败：{e}"))?;
    // 两端实体：没有就建（手动编辑引入的新实体是正当来源）。
    let upsert = |name: &str, norm: &str| -> Result<i64, String> {
        tx.execute(
            "INSERT INTO kg_entities(paper_id, name, name_norm, mention_count, first_seen_segment)
             VALUES (?1, ?2, ?3, 1, 0)
             ON CONFLICT(paper_id, name_norm) DO UPDATE SET updated_at = datetime('now')",
            rusqlite::params![paper_id, name.trim(), norm],
        )
        .map_err(|e| format!("写入实体失败：{e}"))?;
        tx.query_row(
            "SELECT id FROM kg_entities WHERE paper_id = ?1 AND name_norm = ?2",
            rusqlite::params![paper_id, norm],
            |r| r.get(0),
        )
        .map_err(|e| format!("回查实体失败：{e}"))
    };
    let subject_id = upsert(edit.subject.trim(), &subject_norm)?;
    let object_id = upsert(edit.object.trim(), &object_norm)?;

    let clash: Option<i64> = tx
        .query_row(
            "SELECT id FROM kg_relations
             WHERE paper_id = ?1 AND subject_id = ?2 AND object_id = ?3
               AND predicate_norm = ?4 AND id != ?5",
            rusqlite::params![paper_id, subject_id, object_id, predicate_norm, relation_id],
            |r| r.get(0),
        )
        .ok();
    if clash.is_some() {
        return Err("库里已有同一条（主语·谓词·宾语都相同）的三元组".into());
    }

    tx.execute(
        "UPDATE kg_relations SET subject_id = ?2, object_id = ?3, predicate = ?4,
             predicate_norm = ?5, confidence = 1.0, edited = 1
         WHERE id = ?1",
        rusqlite::params![
            relation_id,
            subject_id,
            object_id,
            edit.predicate.trim(),
            predicate_norm
        ],
    )
    .map_err(|e| format!("更新三元组失败：{e}"))?;
    tx.commit().map_err(|e| format!("提交事务失败：{e}"))?;

    Ok(TripleEditOutcome {
        relation_id,
        subject: edit.subject.trim().to_string(),
        predicate: edit.predicate.trim().to_string(),
        predicate_norm,
        object: edit.object.trim().to_string(),
    })
}

/// 删除一条三元组。
pub fn delete_triple(conn: &Connection, relation_id: i64) -> Result<(), String> {
    let changed = conn
        .execute("DELETE FROM kg_relations WHERE id = ?1", [relation_id])
        .map_err(|e| format!("删除失败：{e}"))?;
    if changed == 0 {
        return Err(format!("三元组不存在：id={relation_id}"));
    }
    Ok(())
}

/// 一篇文献的抽取状态（「知识」标签页的状态条数据源）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperExtraction {
    pub paper_id: i64,
    /// 队列状态：pending / running / done / failed；None = 还没进过队列。
    pub status: Option<String>,
    pub segments_done: i64,
    pub segments_total: i64,
    pub triples: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub model: String,
    pub provider_name: String,
    pub finished_at: Option<String>,
    pub last_error: String,
    /// 这一篇是读者手动入的队（「立即抽取」「重新抽取」「失败重抽全部」）吗：自动抽取关着时
    /// 只有这些篇会被认领（v0.4.7）。没进过队列按 false。
    pub manual: bool,
    /// 「自动抽取新文献」开关开着吗（v0.4.7 起缺省关）：状态条据此把「排队中」说清楚。
    pub auto_extract: bool,
}

pub fn paper_extraction(conn: &Connection, paper_id: i64) -> Result<PaperExtraction, String> {
    // 逐段进度跟着队列当前 running 的批次；摘要跟这篇最近一次的 done/failed 批次。
    let running: Option<(i64, i64)> = conn
        .query_row(
            "SELECT r.segments_done, r.segments_total
             FROM kg_queue q
             JOIN kg_runs r ON r.paper_id = q.paper_id AND r.status = 'running'
             WHERE q.paper_id = ?1 AND q.status = 'running'",
            [paper_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok();
    conn.query_row(
        "SELECT q.status,
                COALESCE((SELECT r.segments_total FROM kg_runs r
                          WHERE r.paper_id = q.paper_id AND r.status IN ('done','failed')
                          ORDER BY r.finished_at DESC, r.id DESC LIMIT 1), 0),
                COALESCE((SELECT r.triples_found FROM kg_runs r
                          WHERE r.paper_id = q.paper_id AND r.status IN ('done','failed')
                          ORDER BY r.finished_at DESC, r.id DESC LIMIT 1), 0),
                COALESCE((SELECT r.prompt_tokens FROM kg_runs r
                          WHERE r.paper_id = q.paper_id AND r.status IN ('done','failed')
                          ORDER BY r.finished_at DESC, r.id DESC LIMIT 1), 0),
                COALESCE((SELECT r.completion_tokens FROM kg_runs r
                          WHERE r.paper_id = q.paper_id AND r.status IN ('done','failed')
                          ORDER BY r.finished_at DESC, r.id DESC LIMIT 1), 0),
                COALESCE((SELECT r.model FROM kg_runs r
                          WHERE r.paper_id = q.paper_id AND r.status IN ('done','failed')
                          ORDER BY r.finished_at DESC, r.id DESC LIMIT 1), ''),
                COALESCE((SELECT r.provider_name FROM kg_runs r
                          WHERE r.paper_id = q.paper_id AND r.status IN ('done','failed')
                          ORDER BY r.finished_at DESC, r.id DESC LIMIT 1), ''),
                (SELECT r.finished_at FROM kg_runs r
                 WHERE r.paper_id = q.paper_id AND r.status IN ('done','failed')
                 ORDER BY r.finished_at DESC, r.id DESC LIMIT 1),
                q.last_error,
                q.manual
         FROM kg_queue q WHERE q.paper_id = ?1",
        [paper_id],
        |row| {
            Ok(PaperExtraction {
                paper_id,
                status: row.get(0)?,
                segments_done: running.map(|(done, _)| done).unwrap_or(0),
                segments_total: running.map(|(_, total)| total).unwrap_or(row.get(1)?),
                triples: row.get(2)?,
                prompt_tokens: row.get(3)?,
                completion_tokens: row.get(4)?,
                model: row.get(5)?,
                provider_name: row.get(6)?,
                finished_at: row.get(7)?,
                last_error: row.get(8)?,
                manual: row.get::<_, i64>(9)? != 0,
                auto_extract: crate::brain::queue::auto_extract_on(conn),
            })
        },
    )
    .or_else(|e| match e {
        // 没进过队列：如实报空态（而不是错误）。
        rusqlite::Error::QueryReturnedNoRows => Ok(PaperExtraction {
            paper_id,
            status: None,
            segments_done: 0,
            segments_total: 0,
            triples: 0,
            prompt_tokens: 0,
            completion_tokens: 0,
            model: String::new(),
            provider_name: String::new(),
            finished_at: None,
            last_error: String::new(),
            manual: false,
            auto_extract: crate::brain::queue::auto_extract_on(conn),
        }),
        other => Err(format!("查询抽取状态失败：{other}")),
    })
}

/// 强制重抽一篇：把当前内容指纹对应的完整批次顶掉（状态改 failed、错误注明
/// 「已顶替」——指纹去重只认 done，下一次抽取就会真跑），再手动入队置顶。
/// 历史批次的成本读数留在行里；重抽完成后同一行被新结果覆盖。
/// 这篇上一轮的三元组在新批次落库的同一个事务里被替换掉（人工编辑过的保留），
/// 见 [`crate::brain::store_triples`]；抽取没跑成时上一轮原样留着。
pub fn reextract_paper(conn: &Connection, paper_id: i64) -> Result<(), String> {
    let pages = crate::paper::pages::page_texts_in_range(conn, paper_id, 1, 1_000_000)?;
    if pages.is_empty() {
        return Err("这篇还没有页文本缓存，等打开或补齐后再抽".into());
    }
    let fingerprint = crate::brain::extract::content_fingerprint(&pages);
    conn.execute(
        "UPDATE kg_runs SET status = 'failed', error = '已顶替：等待重抽',
             finished_at = datetime('now')
         WHERE paper_id = ?1 AND fingerprint = ?2 AND status = 'done'",
        rusqlite::params![paper_id, fingerprint],
    )
    .map_err(|e| format!("标记旧批次失败：{e}"))?;
    crate::brain::queue::enqueue(conn, paper_id, true)?;
    Ok(())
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

    fn seed(conn: &Connection, paper_id: i64, triples: &[(&str, &str, &str)]) {
        conn.execute(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (?1, 't', ?2, ?3, 1)",
            rusqlite::params![paper_id, format!("p{paper_id}.pdf"), format!("h{paper_id}")],
        )
        .expect("paper");
        let inputs: Vec<crate::brain::TripleInput> = triples
            .iter()
            .map(|(s, p, o)| crate::brain::TripleInput {
                subject: (*s).into(),
                predicate: (*p).into(),
                object: (*o).into(),
                confidence: 0.8,
                subject_zh: String::new(),
                object_zh: String::new(),
                source_segment: 1,
                source_page: 1,
            })
            .collect();
        crate::brain::store_triples(
            conn,
            paper_id,
            &crate::brain::RunMeta {
                fingerprint: format!("fp{paper_id}"),
                provider_name: "t".into(),
                model: "m".into(),
                segments_total: 1,
                prompt_tokens: 0,
                completion_tokens: 0,
            },
            &inputs,
            None,
        )
        .expect("store");
    }

    #[test]
    fn edit_relinks_entities_renormalizes_predicate_and_reads_back() {
        let conn = setup();
        seed(&conn, 1, &[("R-GCN", "采用", "message passing"), ("R-GCN", "评估于", "FB15k-237")]);

        let id: i64 = conn
            .query_row(
                "SELECT r.id FROM kg_relations r
                 JOIN kg_entities o ON o.id = r.object_id
                 WHERE o.name_norm = 'messagepassing'",
                [],
                |r| r.get(0),
            )
            .expect("id");
        let outcome = update_triple(
            &conn,
            id,
            &TripleEdit {
                subject: "R-GCN".into(),
                predicate: "使用".into(),
                object: "FB15k-237".into(),
            },
        )
        .expect("edit");
        assert_eq!(outcome.predicate_norm, "使用");

        // 列表读回：谓词换了，主宾挂到 FB15k-237 实体上。
        let graph = crate::brain::paper_subgraph(&conn, 1).expect("subgraph");
        assert_eq!(graph.edges.len(), 2, "还是两条（撞键的是别的键）");
        let edited = graph.edges.iter().find(|e| e.id == id).expect("edited");
        assert_eq!(edited.predicate, "使用");
        assert!(edited.edited, "编辑过的行带人工编辑标记");
        let untouched: i64 = conn
            .query_row(
                "SELECT edited FROM kg_relations WHERE paper_id = 1 AND id != ?1",
                [id],
                |r| r.get(0),
            )
            .expect("untouched");
        assert_eq!(untouched, 0, "没碰过的行不带标记");
        let fb_id: i64 = conn
            .query_row(
                "SELECT id FROM kg_entities WHERE paper_id = 1 AND name_norm = 'fb15k237'",
                [],
                |r| r.get(0),
            )
            .expect("fb");
        assert_eq!(edited.object_id, fb_id);
        assert!(graph.nodes.iter().any(|n| n.id != fb_id && n.name.contains("message")));

        // 旧对象实体行还在（提及计数不回收），只是不再有边挂着它。
        let old_object: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM kg_entities WHERE paper_id = 1 AND name_norm = 'messagepassing'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(old_object, 1);
    }

    #[test]
    fn edit_rejects_clash_empty_and_self_loop() {
        let conn = setup();
        seed(&conn, 1, &[("A", "使用", "B"), ("A", "属于", "C")]);
        let ids: Vec<i64> = conn
            .prepare("SELECT id FROM kg_relations ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        let err = update_triple(
            &conn,
            ids[1],
            &TripleEdit {
                subject: "A".into(),
                predicate: "使用".into(),
                object: "B".into(),
            },
        )
        .unwrap_err();
        assert!(err.contains("已有同一条"), "{err}");
        let err = update_triple(
            &conn,
            ids[0],
            &TripleEdit {
                subject: "A".into(),
                predicate: "使用".into(),
                object: "A".into(),
            },
        )
        .unwrap_err();
        assert!(err.contains("同一个实体"), "{err}");
        let err = update_triple(
            &conn,
            ids[0],
            &TripleEdit {
                subject: "  ".into(),
                predicate: "使用".into(),
                object: "B".into(),
            },
        )
        .unwrap_err();
        assert!(err.contains("主语"), "{err}");
        let _ = update_triple(&conn, 999, &TripleEdit {
            subject: "A".into(),
            predicate: "使用".into(),
            object: "B".into(),
        })
        .map(|_: TripleEditOutcome| ())
        .unwrap_err();
    }

    #[test]
    fn delete_removes_the_row_and_reports_missing() {
        let conn = setup();
        seed(&conn, 1, &[("A", "使用", "B")]);
        let id: i64 = conn.query_row("SELECT id FROM kg_relations", [], |r| r.get(0)).unwrap();
        delete_triple(&conn, id).expect("delete");
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM kg_relations", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 0);
        assert!(delete_triple(&conn, id).is_err());
    }

    #[test]
    fn paper_extraction_reports_none_pending_and_running() {
        let conn = setup();
        seed(&conn, 1, &[("A", "使用", "B")]);
        conn.execute_batch(
            "INSERT INTO kg_queue(paper_id, status) VALUES (1, 'pending');",
        )
        .expect("queue");
        let state = paper_extraction(&conn, 1).expect("state");
        assert_eq!(state.status.as_deref(), Some("pending"));
        assert_eq!(state.triples, 1);
        assert_eq!(state.model, "m");

        // 抽取中：进度跟 running 批次。
        conn.execute_batch(
            "UPDATE kg_queue SET status = 'running' WHERE paper_id = 1;
             INSERT INTO kg_runs(paper_id, fingerprint, status, segments_total, segments_done)
             VALUES (1, 'fp-running', 'running', 37, 12);",
        )
        .expect("running");
        let state = paper_extraction(&conn, 1).expect("state");
        assert_eq!(state.status.as_deref(), Some("running"));
        assert_eq!((state.segments_done, state.segments_total), (12, 37));

        // 没进过队列的篇：None 而不是错误。
        conn.execute(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (2, 't2', 'p2.pdf', 'h2', 1)",
            [],
        )
        .expect("paper2");
        let state = paper_extraction(&conn, 2).expect("state");
        assert_eq!(state.status, None);
    }

    #[test]
    fn reextract_supersedes_current_fingerprint_and_enqueues_manual() {
        let conn = setup();
        seed(&conn, 1, &[("A", "使用", "B")]);
        let page_text = "A 使用 B。";
        conn.execute_batch(&format!(
            "INSERT INTO kg_queue(paper_id, status) VALUES (1, 'done');
             INSERT INTO paper_pages(paper_id, page_no, text, text_hash) VALUES (1, 1, '{page_text}', 'th');"
        ))
        .expect("seed");
        // 把种子批次的指纹换成页缓存的真实指纹（重抽只顶当前内容对应的 done 批次）。
        let real_fp = crate::brain::extract::content_fingerprint(&[
            crate::paper::pages::PageTextRecord {
                page_no: 1,
                text: page_text.into(),
            },
        ]);
        conn.execute(
            "UPDATE kg_runs SET fingerprint = ?1 WHERE paper_id = 1 AND fingerprint = 'fp1'",
            [&real_fp],
        )
        .expect("fix fingerprint");
        // 另一个指纹的旧批次不动。
        conn.execute(
            "INSERT INTO kg_runs(paper_id, fingerprint, status) VALUES (1, 'other-fp', 'done')",
            [],
        )
        .expect("other run");

        reextract_paper(&conn, 1).expect("reextract");
        let statuses: Vec<(String, String)> = conn
            .prepare("SELECT fingerprint, status FROM kg_runs WHERE paper_id = 1 ORDER BY fingerprint")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            statuses,
            vec![
                (real_fp.clone(), "failed".to_string()),
                ("other-fp".to_string(), "done".to_string())
            ],
            "只有当前指纹的 done 批次被顶掉（error 注明已顶替）"
        );
        let queue: (String, i64) = conn
            .query_row("SELECT status, manual FROM kg_queue WHERE paper_id = 1", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(queue, ("pending".to_string(), 1), "手动入队置顶");
    }
}
