//! 五期 UX1/G3：实体中文译名的存量回填。
//!
//! 抽取时新提示词会顺手给 `name_zh`（见 extract.rs）；这里补存量——按 `name_zh = ''`
//! 捞实体，按归一名去重后成批送当前供应商翻译（一批一次调用，JSON 进 JSON 出），
//! 翻好的回写到**所有**同归一名的行（跨文献同实体一次搞定）。幂等：已有译名的行
//! 永不覆盖；一批失败只报错不落半截。跑法与抽取队列同一口径：开关落设置表，后台
//! worker（queue.rs 的循环）一批一批翻；暂停 = 正在翻的这批跑完，之后不再发下一批。

use rusqlite::Connection;
use serde::Serialize;

use crate::brain::extract::normalize_entity;
use crate::db::Db;
use crate::llm::{self, ChatOptions, Endpoint};

/// 一批的上限（实体名去重后）：一次请求里塞得下、也够快。
pub const BACKFILL_BATCH: usize = 40;

/// 一轮回填的结果（进度与「还要不要继续」都看它）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackfillOutcome {
    /// 这次实际翻好并落库的实体（去重后的名字数）。
    pub translated: usize,
    /// 翻译返回但为空 / 不认识的条目数（保留为空串，下轮还会再试到批上限为止）。
    pub skipped: usize,
    /// 还剩多少个没译名的实体名（去重后）。
    pub remaining: usize,
    /// 本轮 prompt / completion token 用量。
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
}

/// 还没译名的实体名（按归一名去重，稳定的顺序：先出现的高频在前）。
/// 纯中文名不算待译——它本身就是中文，没有「译名」可补。
fn pending_names(conn: &Connection) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT name, name_norm, SUM(mention_count) AS mentions
             FROM kg_entities WHERE name_zh = ''
             GROUP BY name_norm
             ORDER BY mentions DESC, name_norm",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?))
        })
        .map_err(|e| e.to_string())?;
    let mut names = Vec::new();
    for row in rows {
        let (name, _, _) = row.map_err(|e| e.to_string())?;
        if name.chars().any(|c| c.is_ascii_alphabetic()) {
            names.push(name);
        }
    }
    Ok(names)
}

/// 跑一批回填：`endpoint` 走当前供应商；没有待译的返回 translated=0。
/// 翻好的名字按归一名回写到所有行（包括别的文献里的同名实体）。
pub async fn backfill_entity_zh(
    db: &Db,
    endpoint: &Endpoint,
    batch: usize,
) -> Result<BackfillOutcome, String> {
    let batch = batch.clamp(1, BACKFILL_BATCH);
    let names = {
        let conn = db.lock().map_err(|e| e.to_string())?;
        pending_names(&conn)?
    };
    let total_pending = names.len();
    if total_pending == 0 {
        return Ok(BackfillOutcome {
            translated: 0,
            skipped: 0,
            remaining: 0,
            prompt_tokens: 0,
            completion_tokens: 0,
        });
    }
    let batch_names: Vec<String> = names.into_iter().take(batch).collect();

    // 一次调用：名单进去，{名: 译名} 出来。学术名词按通行译法；没有通行译名的音译。
    let numbered = batch_names
        .iter()
        .enumerate()
        .map(|(index, name)| format!("{}. {}", index + 1, name))
        .collect::<Vec<_>>()
        .join("\n");
    let messages = vec![
        llm::ChatMessage::system(concat!(
            "把编号名单里的英文实体名翻译成中文（学术名词按通行译法，没有通行译名的音译，",
            "人名保留原文只加中文注释也可以）。只输出紧凑 JSON：",
            "{\"z\":{\"1\":\"译名\",\"2\":\"译名\"}}，键是原编号；",
            "实体本身是中文或实在无法翻译的给空串。不要输出别的任何内容。"
        )),
        llm::ChatMessage::user(numbered),
    ];
    let options = ChatOptions {
        max_tokens: Some(4000),
        disable_thinking: true,
        timeout: std::time::Duration::from_secs(180),
        ..ChatOptions::default()
    };
    let outcome = llm::chat_once(endpoint, &messages, &options)
        .await
        .map_err(|e| format!("译名批次调用失败：{e}"))?;
    let (prompt_tokens, completion_tokens) = outcome
        .usage
        .as_ref()
        .map(|usage| {
            (
                usage.prompt_tokens.unwrap_or(0),
                usage.completion_tokens.unwrap_or(0),
            )
        })
        .unwrap_or((0, 0));

    // 挖 JSON（容忍围栏与前后解释，与三元组解析同一套退路）。
    let text = outcome.content.trim();
    let unfenced = text
        .find("```")
        .map(|start| {
            let after = &text[start + 3..];
            let body = after.find('\n').map(|n| &after[n + 1..]).unwrap_or(after);
            body.rfind("```").map(|end| &body[..end]).unwrap_or(body).trim()
        })
        .unwrap_or(text);
    let candidate = unfenced
        .find('{')
        .zip(unfenced.rfind('}'))
        .and_then(|(start, end)| (end > start).then(|| unfenced[start..=end].to_string()))
        .ok_or_else(|| "译名批次返回的不是 JSON".to_string())?;
    let parsed: serde_json::Value =
        serde_json::from_str(&candidate).map_err(|e| format!("译名批次 JSON 不合法：{e}"))?;
    let table = parsed
        .get("z")
        .and_then(|value| value.as_object())
        .ok_or_else(|| "译名批次 JSON 里没有 z 表".to_string())?;

    let conn = db.lock().map_err(|e| e.to_string())?;
    let mut translated = 0usize;
    let mut skipped = 0usize;
    for (index, name) in batch_names.iter().enumerate() {
        let zh = table
            .get(&(index + 1).to_string())
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .unwrap_or("");
        if zh.is_empty() {
            skipped += 1;
            continue;
        }
        // 同归一名的所有行（跨文献）一起补；已有的（并发竞态里另一批刚写上）不覆盖。
        let changed = conn
            .execute(
                "UPDATE kg_entities SET name_zh = ?1
                 WHERE name_zh = '' AND name_norm = ?2",
                rusqlite::params![zh, normalize_entity(name)],
            )
            .map_err(|e| format!("回写译名失败：{e}"))?;
        if changed > 0 {
            translated += 1;
        } else {
            skipped += 1;
        }
    }
    let remaining = pending_names(&conn)?.len();
    Ok(BackfillOutcome {
        translated,
        skipped,
        remaining,
        prompt_tokens,
        completion_tokens,
    })
}

/// 设置键：译名回填开着（"on"/"off"，缺省 off）。开着时后台 worker 一批一批翻；
/// 关掉 = 暂停（正在翻的这批跑完才停）。开关落库，应用重启后循环自己接上。
/// 进度与暂停都走抽取队列那一套：worker 常驻 Rust 侧，设置页只读状态、发命令。
pub const SETTING_BACKFILL_ON: &str = "brain.zh_backfill";
/// 设置键：回填写下的话（跑完 / 停下的原因），设置页原样展示。
pub const SETTING_BACKFILL_NOTE: &str = "brain.zh_backfill_note";

pub fn backfill_on(conn: &Connection) -> bool {
    crate::settings::get_setting(conn, SETTING_BACKFILL_ON)
        .ok()
        .flatten()
        .as_deref()
        == Some("on")
}

/// 开 / 关回填。两种方向都清掉上一轮留下的话：那是上一轮的结果，不是这一轮的。
pub fn set_backfill_on(conn: &Connection, on: bool) -> Result<(), String> {
    crate::settings::set_setting(conn, SETTING_BACKFILL_ON, if on { "on" } else { "off" })?;
    crate::settings::set_setting(conn, SETTING_BACKFILL_NOTE, "")
}

/// 回填自己停下（跑完 / 没活干了 / 出错 / 没有模型配置）：开关关掉，写下原因。
pub fn stop_backfill(conn: &Connection, note: &str) {
    let _ = crate::settings::set_setting(conn, SETTING_BACKFILL_ON, "off");
    let _ = crate::settings::set_setting(conn, SETTING_BACKFILL_NOTE, note);
}

/// 回填的进度（设置页展示）：开着吗、还剩多少个名字没译、上一次停下的话。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackfillStatus {
    pub running: bool,
    pub pending: usize,
    pub note: String,
}

pub fn backfill_status(conn: &Connection) -> Result<BackfillStatus, String> {
    Ok(BackfillStatus {
        running: backfill_on(conn),
        pending: pending_names(conn)?.len(),
        note: crate::settings::get_setting(conn, SETTING_BACKFILL_NOTE)
            .ok()
            .flatten()
            .unwrap_or_default(),
    })
}

/// 跑一步（后台 worker 调）：开关关着返回 false、不调模型；开着翻一批。
/// 翻完、这一批一个没翻出来、出错——都把开关关掉并写下原因，等读者再点
/// （幂等，已有译名不覆盖，随时可续）。
pub async fn backfill_step(db: &Db, endpoint: &Endpoint) -> bool {
    let on = db.lock().map(|conn| backfill_on(&conn)).unwrap_or(false);
    if !on {
        return false;
    }
    let outcome = backfill_entity_zh(db, endpoint, BACKFILL_BATCH).await;
    let note = match &outcome {
        Ok(result) if result.remaining == 0 => "译名已补齐".to_string(),
        Ok(result) if result.translated == 0 => {
            format!("剩下 {} 个名字这一批没翻出译名，已停下；再点一次可重试", result.remaining)
        }
        Ok(_) => String::new(),
        Err(message) => format!("补译名出错，已停下：{message}"),
    };
    if !note.is_empty()
        && let Ok(conn) = db.lock()
    {
        stop_backfill(&conn, &note);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::mock::{MockServer, Scripted};

    fn setup() -> Db {
        let conn = Connection::open_in_memory().expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        Db::new(conn)
    }

    fn seed(db: &Db) {
        let conn = db.lock().expect("lock");
        conn.execute_batch(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (1, 't', 'p1.pdf', 'h1', 1), (2, 't2', 'p2.pdf', 'h2', 1);
             INSERT INTO kg_entities(paper_id, name, name_norm, mention_count, name_zh) VALUES
                 (1, 'Graph-RAG', 'graphrag', 9, ''),
                 (1, 'PubHealth', 'pubhealth', 5, ''),
                 (2, 'GRAPH-RAG', 'graphrag', 3, ''),
                 (2, '已中文', '已中文', 2, '');",
        )
        .expect("seed");
    }

    fn reply(zh: &serde_json::Value) -> Scripted {
        let body = serde_json::json!({
            "choices": [{"message": {"role": "assistant", "content": zh.to_string()}}],
            "usage": {"prompt_tokens": 300, "completion_tokens": 40},
        });
        Scripted::json(200, &body.to_string())
    }

    #[tokio::test]
    async fn translates_a_batch_and_fills_all_rows_sharing_the_norm() {
        let db = setup();
        seed(&db);
        let server = MockServer::start(move |_| {
            reply(&serde_json::json!({"z": {"1": "图检索增强生成", "2": "公共健康数据集"}}))
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "k", "m");

        let outcome = backfill_entity_zh(&db, &endpoint, BACKFILL_BATCH)
            .await
            .expect("backfill");
        assert_eq!(outcome.translated, 2, "两个名字翻好");
        assert_eq!(outcome.remaining, 0);
        assert_eq!((outcome.prompt_tokens, outcome.completion_tokens), (300, 40));

        let conn = db.lock().expect("lock");
        let both: Vec<String> = conn
            .prepare("SELECT name_zh FROM kg_entities WHERE name_norm = 'graphrag' ORDER BY paper_id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(both, vec!["图检索增强生成".to_string(); 2], "跨文献同归一名一起补");
        let pubhealth: String = conn
            .query_row("SELECT name_zh FROM kg_entities WHERE name_norm = 'pubhealth'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(pubhealth, "公共健康数据集");
    }

    /// 幂等：已有译名的行不覆盖（模型给了另一个译法也以库里为准）；没名字可翻是空轮。
    #[tokio::test]
    async fn existing_translations_are_never_overwritten_and_empty_round_is_clean() {
        let db = setup();
        seed(&db);
        {
            let conn = db.lock().expect("lock");
            // 只预设 paper 1 那行：paper 2 的 GRAPH-RAG 还在待译队里，
            // 这一批翻完它——paper 1 的已有译名必须原样（不覆盖）。
            conn.execute(
                "UPDATE kg_entities SET name_zh = '图检索增强' WHERE paper_id = 1 AND name_norm = 'graphrag'",
                [],
            )
            .expect("preset");
        }
        let server = MockServer::start(move |_| {
            reply(&serde_json::json!({"z": {"1": "错误译法", "2": "公共健康"}}))
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "k", "m");
        let outcome = backfill_entity_zh(&db, &endpoint, BACKFILL_BATCH)
            .await
            .expect("backfill");
        assert_eq!(outcome.translated, 2, "PubHealth 与 paper 2 的 GRAPH-RAG 都落库");
        let conn = db.lock().expect("lock");
        // paper 1 的已有译名原样（UPDATE 的 WHERE name_zh = '' 挡住覆盖）。
        let kept: String = conn
            .query_row("SELECT name_zh FROM kg_entities WHERE name_norm = 'graphrag' AND paper_id = 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(kept, "图检索增强", "已有译名的行不覆盖");
        let fresh: String = conn
            .query_row("SELECT name_zh FROM kg_entities WHERE name_norm = 'graphrag' AND paper_id = 2", [], |r| r.get(0))
            .unwrap();
        assert_eq!(fresh, "公共健康", "空行补上本批的译名");

        // 全都翻完了（「已中文」是纯中文名，不算待译）：空轮不调模型（请求计数为证）。
        conn.execute("UPDATE kg_entities SET name_zh = '已有' WHERE name_zh = ''", [])
            .expect("fill all");
        drop(conn);
        let requests = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = std::sync::Arc::clone(&requests);
        let server = MockServer::start(move |_| {
            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            reply(&serde_json::json!({"z": {}}))
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "k", "m");
        let outcome = backfill_entity_zh(&db, &endpoint, BACKFILL_BATCH)
            .await
            .expect("empty round");
        assert_eq!((outcome.translated, outcome.remaining), (0, 0));
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 0, "没名字可翻就不调模型");
    }

    /// 真实库隔离副本的回填实测（会计费）：跑两批（20 + 5），证据 p5ux1-backfill.json。
    #[tokio::test]
    #[ignore = "真实供应商调用（计费）：需先备好库副本并设 P5UX1_DB"]
    async fn real_backfill_on_library_copy() {
        let db_path = std::env::var("P5UX1_DB")
            .unwrap_or_else(|_| "/tmp/p4m1/p5-lib.db".to_string());
        let conn = crate::db::open(std::path::Path::new(&db_path)).expect("open copy");
        crate::db::migrations::run_migrations(&conn).expect("migrate to 0018");
        let db = std::sync::Arc::new(Db::new(conn));
        {
            let guard = db.lock().expect("lock");
            crate::settings::set_setting(&guard, "brain.auto_extract", "off").expect("auto off");
        }
        let provider = {
            let guard = db.lock().expect("lock");
            crate::provider::get_active_provider(&guard)
                .expect("providers")
                .expect("没有启用中的模型配置")
        };
        println!("供应商：{}　模型：{}（Key 不打印）", provider.name, provider.model);
        let endpoint = Endpoint::from(&provider);

        let before = {
            let guard = db.lock().expect("lock");
            pending_names(&guard).expect("pending").len()
        };
        println!("待译名（去重）：{before}");
        let first = backfill_entity_zh(&db, &endpoint, 20).await.expect("batch 1");
        println!(
            "批1：翻好 {}/20（{}+{} tokens），剩 {}",
            first.translated, first.prompt_tokens, first.completion_tokens, first.remaining
        );
        let second = backfill_entity_zh(&db, &endpoint, 5).await.expect("batch 2");
        println!(
            "批2：翻好 {}/5（{}+{} tokens），剩 {}",
            second.translated, second.prompt_tokens, second.completion_tokens, second.remaining
        );

        let sample: Vec<serde_json::Value> = {
            let guard = db.lock().expect("lock");
            let mut stmt = guard
                .prepare(
                    "SELECT name, name_zh, SUM(mention_count) AS m FROM kg_entities \
                     WHERE name_zh != '' GROUP BY name_norm ORDER BY m DESC LIMIT 12",
                )
                .expect("prepare");
            let rows = stmt
                .query_map([], |row| {
                    Ok(serde_json::json!({
                        "name": row.get::<_, String>(0)?,
                        "zh": row.get::<_, String>(1)?,
                        "mentions": row.get::<_, i64>(2)?,
                    }))
                })
                .expect("query");
            rows.collect::<Result<Vec<_>, _>>().expect("rows")
        };
        for item in &sample {
            println!("  {} → {}（{} 次）", item["name"], item["zh"], item["mentions"]);
        }
        let out = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../docs/reports/assets/p5ux1-backfill.json");
        std::fs::write(
            &out,
            serde_json::to_string_pretty(&serde_json::json!({
                "provider": provider.name,
                "model": provider.model,
                "pendingBefore": before,
                "batch1": {"batch": 20, "filled": first.translated, "promptTokens": first.prompt_tokens, "completionTokens": first.completion_tokens},
                "batch2": {"batch": 5, "filled": second.translated, "promptTokens": second.prompt_tokens, "completionTokens": second.completion_tokens},
                "pendingAfter": second.remaining,
                "sample": sample,
            }))
            .expect("serialize"),
        )
        .expect("write evidence");
        println!("证据已写入 {}", out.display());
    }

    /// 批上限：一次只翻前 N 个名字，remaining 报剩下的。
    #[tokio::test]
    async fn batch_limit_leaves_remaining_for_the_next_round() {
        let db = setup();
        seed(&db);
        {
            let conn = db.lock().expect("lock");
            for i in 0..6 {
                conn.execute(
                    "INSERT INTO kg_entities(paper_id, name, name_norm, mention_count)
                     VALUES (1, ?1, ?2, 1)",
                    rusqlite::params![format!("Entity-{i}"), format!("entity{i}")],
                )
                .expect("seed");
            }
        }
        let server = MockServer::start(move |_| {
            reply(&serde_json::json!({"z": {"1": "实体一", "2": "实体二"}}))
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "k", "m");
        let outcome = backfill_entity_zh(&db, &endpoint, 2).await.expect("batch");
        assert_eq!(outcome.translated, 2);
        // 底子（graphrag + pubhealth；「已中文」是纯中文名不算待译）+ 6 个 Entity − 翻好的 2。
        assert_eq!(outcome.remaining, 2 + 6 - 2);
    }

    fn counting_server(
        body: serde_json::Value,
    ) -> (MockServer, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        let requests = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = std::sync::Arc::clone(&requests);
        let server = MockServer::start(move |_| {
            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            reply(&body)
        });
        (server, requests)
    }

    fn read_setting(conn: &Connection, key: &str) -> String {
        crate::settings::get_setting(conn, key).expect("setting").unwrap_or_default()
    }

    /// 开关驱动 worker（与抽取队列同一口径）：缺省关着不调模型；开着翻一批；翻完自己关掉、写明。
    #[tokio::test]
    async fn the_switch_drives_the_worker_and_turns_itself_off_when_done() {
        let db = setup();
        seed(&db);
        let (server, requests) = counting_server(serde_json::json!({
            "z": {"1": "图检索增强生成", "2": "公共健康数据集"}
        }));
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "k", "m");

        // 缺省关着：不调模型。
        assert!(!backfill_step(&db, &endpoint).await, "关着就不跑");
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 0);

        // 开：这一批把两个名字都翻完——开关自己关掉，写下「译名已补齐」。
        {
            let conn = db.lock().expect("lock");
            set_backfill_on(&conn, true).expect("on");
            assert!(backfill_on(&conn));
            assert_eq!(backfill_status(&conn).expect("status").pending, 2, "开之前剩 2 个名字");
        }
        assert!(backfill_step(&db, &endpoint).await);
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1);
        let conn = db.lock().expect("lock");
        assert_eq!(
            backfill_status(&conn).expect("status"),
            BackfillStatus {
                running: false,
                pending: 0,
                note: "译名已补齐".to_string()
            }
        );
        // 已经关了：再叫也不跑、不调模型。
        drop(conn);
        assert!(!backfill_step(&db, &endpoint).await);
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    /// 暂停：正在翻的这批跑完（一批 40 个），之后不再发下一批；开关是读者关的，不留下「结果」。
    #[tokio::test]
    async fn pausing_finishes_the_batch_in_flight_then_sends_no_more() {
        let db = setup();
        seed(&db);
        {
            let conn = db.lock().expect("lock");
            for index in 0..45 {
                conn.execute(
                    "INSERT INTO kg_entities(paper_id, name, name_norm, mention_count)
                     VALUES (1, ?1, ?2, 1)",
                    rusqlite::params![format!("Entity-{index}"), format!("entity{index}")],
                )
                .expect("seed");
            }
            set_backfill_on(&conn, true).expect("on");
        }
        let table: serde_json::Map<String, serde_json::Value> = (1..=40)
            .map(|index| (index.to_string(), serde_json::Value::String(format!("译名{index}"))))
            .collect();
        let (server, requests) = counting_server(serde_json::json!({ "z": table }));
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "k", "m");

        // 还开着：一批翻 40 个，没翻完，开关保持开着、没留下话。
        assert!(backfill_step(&db, &endpoint).await);
        {
            let conn = db.lock().expect("lock");
            let status = backfill_status(&conn).expect("status");
            assert!(status.running, "还有活就接着开");
            assert_eq!((status.pending, status.note.as_str()), (7, ""), "2 + 45 − 40 = 7 个没译");
        }

        // 读者点暂停：开关关掉，之后一步都不跑、不再调模型。
        {
            let conn = db.lock().expect("lock");
            set_backfill_on(&conn, false).expect("off");
        }
        assert!(!backfill_step(&db, &endpoint).await);
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1, "暂停后不再发下一批");
    }

    /// 模型对这一批一个译名都没给：自己停下，写明还剩多少（不然每一拍都白问）。
    #[tokio::test]
    async fn a_batch_that_translates_nothing_stops_with_a_note() {
        let db = setup();
        seed(&db);
        {
            let conn = db.lock().expect("lock");
            set_backfill_on(&conn, true).expect("on");
        }
        let (server, _) = counting_server(serde_json::json!({ "z": {} }));
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "k", "m");
        assert!(backfill_step(&db, &endpoint).await);
        let conn = db.lock().expect("lock");
        let status = backfill_status(&conn).expect("status");
        assert!(!status.running, "空批之后自己关掉");
        assert_eq!(status.pending, 2, "译名一个都没落库");
        assert_eq!(status.note, "剩下 2 个名字这一批没翻出译名，已停下；再点一次可重试");
    }

    /// 出错：停下并写明原因；开关关掉（读者修好配置后再点）。
    #[tokio::test]
    async fn an_error_stops_the_backfill_and_reports_it() {
        let db = setup();
        seed(&db);
        {
            let conn = db.lock().expect("lock");
            set_backfill_on(&conn, true).expect("on");
        }
        let server = MockServer::start(move |_| Scripted::json(500, "boom"));
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "k", "m");
        assert!(backfill_step(&db, &endpoint).await);
        let conn = db.lock().expect("lock");
        let status = backfill_status(&conn).expect("status");
        assert!(!status.running);
        assert!(status.note.starts_with("补译名出错，已停下："), "{}", status.note);
        assert_eq!(read_setting(&conn, SETTING_BACKFILL_ON), "off");
        assert_eq!(status.pending, 2, "出错不落半截");
    }

    /// 没有模型配置时 worker 替读者把开关关掉（queue.rs 的 backfill_tick），这里只验写下的那一半。
    #[test]
    fn stopping_writes_the_note_and_closes_the_switch() {
        let db = setup();
        let conn = db.lock().expect("lock");
        assert!(!backfill_on(&conn), "缺省关着");
        set_backfill_on(&conn, true).expect("on");
        stop_backfill(&conn, "没有启用中的模型配置，先在设置里配好再补译名");
        assert!(!backfill_on(&conn));
        assert_eq!(read_setting(&conn, SETTING_BACKFILL_NOTE), "没有启用中的模型配置，先在设置里配好再补译名");
        // 再开一次：上一轮的话清掉。
        set_backfill_on(&conn, true).expect("on again");
        assert_eq!(read_setting(&conn, SETTING_BACKFILL_NOTE), "");
    }
}
