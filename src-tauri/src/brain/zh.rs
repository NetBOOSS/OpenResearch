//! 五期 UX1/G3：实体中文译名的存量回填。
//!
//! 抽取时新提示词会顺手给 `name_zh`（见 extract.rs）；这里补存量——按 `name_zh = ''`
//! 捞实体，按归一名去重后成批送当前供应商翻译（一批一次调用，JSON 进 JSON 出），
//! 翻好的回写到**所有**同归一名的行（跨文献同实体一次搞定）。幂等：已有译名的行
//! 永不覆盖；一批失败只报错不落半截。跑法与抽取队列同一口径：开关落设置表，后台
//! worker（queue.rs 的循环）一批一批翻；暂停 = 正在翻的这批跑完，之后不再发下一批。

use rusqlite::Connection;
use serde::Serialize;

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

/// 还没译名的实体名（按归一名去重，稳定的顺序：先出现的高频在前）：(名字, 库里存的归一名)。
/// 纯中文名不算待译——它本身就是中文，没有「译名」可补。
///
/// 归一名要带着库里存的走，不能现算（五期 B1/B2 实测）：存量行的 `name_norm` 有一批不是
/// 现在的 `normalize_entity` 算的——owner 库里卡死的 14 个名字全是这样（「LSTMs」存的是
/// `lstm`，「R-GCNs」存的是 `rgcn`，「Meta-learning」存的是 `metalearning方法`）。拿现算的
/// 归一名去 UPDATE 永远对不上这些行，模型翻了什么都被记成「没翻出」，它们就永远卡在那儿。
fn pending_names(conn: &Connection) -> Result<Vec<(String, String)>, String> {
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
        let (name, name_norm, _) = row.map_err(|e| e.to_string())?;
        if name.chars().any(|c| c.is_ascii_alphabetic()) {
            names.push((name, name_norm));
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
    let batch_names: Vec<(String, String)> = names.into_iter().take(batch).collect();

    // 一次调用：名单进去，{名: 译名} 出来。学术名词按通行译法；没有通行译名的音译。
    let numbered = batch_names
        .iter()
        .enumerate()
        .map(|(index, (name, _))| format!("{}. {}", index + 1, name))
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
    for (index, (_, name_norm)) in batch_names.iter().enumerate() {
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
        // 按库里存的归一名写（见 pending_names）。
        let changed = conn
            .execute(
                "UPDATE kg_entities SET name_zh = ?1
                 WHERE name_zh = '' AND name_norm = ?2",
                rusqlite::params![zh, name_norm],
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
/// 设置键：这一轮回填的进度底数（五期 B1/B2，owner 反馈 8）——开关打开那一刻的待译名数。
/// 已完成数另存一份：中途新导入文献只会让「还剩 N」变大，比例不会往回跳。
pub const SETTING_BACKFILL_TOTAL: &str = "brain.zh_backfill_total";
pub const SETTING_BACKFILL_DONE: &str = "brain.zh_backfill_done";
/// 设置键：这一轮里没有通行译名、保留原文的名字数（收尾的话里报给读者）。
pub const SETTING_BACKFILL_KEPT: &str = "brain.zh_backfill_kept";
/// 设置键：这一轮已经开翻到第几批（每取一批加一；重试同一批也算再开一步）。
/// 界面上的「正在翻第 k / n 批」报的是它——不拿已完成数折算：前一批有名字没翻出来时已完成数不足
/// 40，折算会落后一拍（P5B1/B2 真窗口实测：第二批已经在翻，界面还写第 1 / 3 批）。
pub const SETTING_BACKFILL_BATCH: &str = "brain.zh_backfill_batch";
/// 设置键：连续零产出的那一批（名字清单 + 次数）。同一批两次零产出就保留原文。
pub const SETTING_BACKFILL_STALLED_BATCH: &str = "brain.zh_backfill_stalled_batch";
pub const SETTING_BACKFILL_STALLED_COUNT: &str = "brain.zh_backfill_stalled_count";

pub fn backfill_on(conn: &Connection) -> bool {
    crate::settings::get_setting(conn, SETTING_BACKFILL_ON)
        .ok()
        .flatten()
        .as_deref()
        == Some("on")
}

fn setting_usize(conn: &Connection, key: &str) -> usize {
    crate::settings::get_setting(conn, key)
        .ok()
        .flatten()
        .and_then(|value| value.trim().parse::<usize>().ok())
        .unwrap_or(0)
}

/// 这一轮的进度底数：(总数, 已完成)。
fn progress_of(conn: &Connection) -> (usize, usize) {
    (
        setting_usize(conn, SETTING_BACKFILL_TOTAL),
        setting_usize(conn, SETTING_BACKFILL_DONE),
    )
}

/// 开 / 关回填。两种方向都清掉上一轮留下的话：那是上一轮的结果，不是这一轮的。
/// 打开时把这一轮的进度底数定下来（见 `begin_round`）。
pub fn set_backfill_on(conn: &Connection, on: bool) -> Result<(), String> {
    crate::settings::set_setting(conn, SETTING_BACKFILL_ON, if on { "on" } else { "off" })?;
    crate::settings::set_setting(conn, SETTING_BACKFILL_NOTE, "")?;
    if on {
        begin_round(conn)?;
    }
    Ok(())
}

/// 开关打开时把这一轮的底数定下来：
/// - 没有待译名：没活干；上一轮要是记着没跑完（名字被别的路径补掉了），记成跑完。
/// - 上一轮没跑完（暂停 / 出错 / 零产出停下）：续用同一份底数，比例不回退。
/// - 否则（头一回，或上一轮已跑完又来了新名字）：开新一轮，总数 = 此刻的待译名数。
fn begin_round(conn: &Connection) -> Result<(), String> {
    let pending = pending_names(conn)?.len();
    let (total, done) = progress_of(conn);
    if pending == 0 {
        if total > 0 && done < total {
            crate::settings::set_setting(conn, SETTING_BACKFILL_DONE, &total.to_string())?;
        }
        return Ok(());
    }
    if total > 0 && done < total {
        return Ok(());
    }
    crate::settings::set_setting(conn, SETTING_BACKFILL_TOTAL, &pending.to_string())?;
    crate::settings::set_setting(conn, SETTING_BACKFILL_DONE, "0")?;
    crate::settings::set_setting(conn, SETTING_BACKFILL_KEPT, "0")?;
    crate::settings::set_setting(conn, SETTING_BACKFILL_BATCH, "0")?;
    Ok(())
}

/// 回填自己停下（跑完 / 没活干了 / 出错 / 没有模型配置）：开关关掉，写下原因。
pub fn stop_backfill(conn: &Connection, note: &str) {
    let _ = crate::settings::set_setting(conn, SETTING_BACKFILL_ON, "off");
    let _ = crate::settings::set_setting(conn, SETTING_BACKFILL_NOTE, note);
}

/// 回填的进度（设置页展示）：开着吗、还剩多少个名字没译、上一次停下的话，以及
/// 这一轮的总数 / 已完成数 / 批数（一批 40 个）/ 正在翻第几批。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackfillStatus {
    pub running: bool,
    pub pending: usize,
    pub note: String,
    /// 这一轮的总数（开关打开那一刻的待译名数）；没跑过是 0。
    pub total: usize,
    /// 这一轮已完成的名字数（翻好的 + 保留原文的），不超过总数。
    pub done: usize,
    /// 按一批 40 个折算的批数。
    pub batches: usize,
    /// 已经开翻到第几批（重试那一批会再往后数，所以报出来时不超过批数）；没底数是 0。
    pub batch: usize,
}

pub fn backfill_status(conn: &Connection) -> Result<BackfillStatus, String> {
    let (total, done) = progress_of(conn);
    let batches = total.div_ceil(BACKFILL_BATCH);
    Ok(BackfillStatus {
        running: backfill_on(conn),
        pending: pending_names(conn)?.len(),
        note: crate::settings::get_setting(conn, SETTING_BACKFILL_NOTE)
            .ok()
            .flatten()
            .unwrap_or_default(),
        total,
        // 中途新导入又翻掉的名字会让已完成数超过底数：报出来时不超过总数。
        done: done.min(total),
        batches,
        // 还没开翻第一批（刚打开开关）时报第 1 批；底数为 0 时没有批次，报 0。
        batch: if batches == 0 {
            0
        } else {
            setting_usize(conn, SETTING_BACKFILL_BATCH).clamp(1, batches)
        },
    })
}

/// 记一次零产出：同一批（名字清单相同）累计次数，换了一批就从头数。返回累计次数。
/// 只在「一个名字都没离开待译队」那一支里调：待译队空的话上一个分支就收尾了，所以这一批必然非空。
fn bump_stall(conn: &Connection, batch: &[(String, String)]) -> usize {
    let fingerprint = batch.iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>().join("\n");
    let stored = crate::settings::get_setting(conn, SETTING_BACKFILL_STALLED_BATCH)
        .ok()
        .flatten()
        .unwrap_or_default();
    let count = if stored == fingerprint {
        setting_usize(conn, SETTING_BACKFILL_STALLED_COUNT) + 1
    } else {
        1
    };
    let _ = crate::settings::set_setting(conn, SETTING_BACKFILL_STALLED_BATCH, &fingerprint);
    let _ = crate::settings::set_setting(conn, SETTING_BACKFILL_STALLED_COUNT, &count.to_string());
    count
}

/// 把一批名字的 `name_zh` 写成原名本身（只动还是空串的行；界面「译名等于原名只显英文」）。
/// 返回处理了几个名字。
fn keep_original(conn: &Connection, batch: &[(String, String)]) -> usize {
    let mut kept = 0usize;
    for (_, name_norm) in batch {
        let changed = conn
            .execute(
                "UPDATE kg_entities SET name_zh = name WHERE name_zh = '' AND name_norm = ?1",
                rusqlite::params![name_norm],
            )
            .map(|rows| rows > 0)
            .unwrap_or(false);
        if changed {
            kept += 1;
        }
    }
    kept
}

/// 进度加上这一步离开待译队的名字数。
fn add_done(conn: &Connection, left: usize) {
    if left == 0 {
        return;
    }
    let done = setting_usize(conn, SETTING_BACKFILL_DONE) + left;
    let _ = crate::settings::set_setting(conn, SETTING_BACKFILL_DONE, &done.to_string());
}

/// 收尾：已完成数记满，写下这一轮的话（有保留原名的就报数）。
fn finish(conn: &Connection) -> String {
    let (total, _) = progress_of(conn);
    let _ = crate::settings::set_setting(conn, SETTING_BACKFILL_DONE, &total.to_string());
    let kept = setting_usize(conn, SETTING_BACKFILL_KEPT);
    if kept == 0 {
        "译名已补齐".to_string()
    } else {
        format!("译名已补齐；{kept} 个名字没有通行译名，保留原文")
    }
}

/// 跑一步（后台 worker 调）：开关关着返回 false、不调模型；开着翻一批。
/// 跑完、出错——都把开关关掉并写下原因，等读者再点（幂等，已有译名不覆盖，随时可续）。
///
/// 一批零产出（五期 B1/B2，owner 反馈 8）：第一次停下留话「再点一次重试」；读者再点、
/// **同一批**还是零产出，就把这批名字的 `name_zh` 写成原名本身并在话里写明
/// 「N 个名字没有通行译名，保留原文」，然后接着翻后面的——翻不出的名字不会再把进度
/// 永远钉在「剩 N」。
pub async fn backfill_step(db: &Db, endpoint: &Endpoint) -> bool {
    let on = db.lock().map(|conn| backfill_on(&conn)).unwrap_or(false);
    if !on {
        return false;
    }
    // 这一步之前的待译名单（与 backfill_entity_zh 同一顺序）：批 = 前 40 个，零产出时认「同一批」。
    // 取到名字就算开翻了一批：批次序号先记下，这一批还在翻的时候界面就能报「第 k 批」。
    let names = match db.lock() {
        Ok(conn) => {
            let names = pending_names(&conn).unwrap_or_default();
            if !names.is_empty() {
                let started = setting_usize(&conn, SETTING_BACKFILL_BATCH) + 1;
                let _ = crate::settings::set_setting(&conn, SETTING_BACKFILL_BATCH, &started.to_string());
            }
            names
        }
        Err(_) => return true,
    };
    let pending_before = names.len();
    let batch: Vec<(String, String)> = names.into_iter().take(BACKFILL_BATCH).collect();
    let outcome = backfill_entity_zh(db, endpoint, BACKFILL_BATCH).await;
    let Ok(conn) = db.lock() else {
        return true;
    };
    match outcome {
        Ok(result) if result.remaining == 0 => {
            let note = finish(&conn);
            stop_backfill(&conn, &note);
        }
        Ok(result) if result.translated == 0 && result.remaining == pending_before => {
            // 这一步一个名字都没离开待译队。
            if bump_stall(&conn, &batch) >= 2 {
                let kept_now = keep_original(&conn, &batch);
                let kept_total = setting_usize(&conn, SETTING_BACKFILL_KEPT) + kept_now;
                let _ = crate::settings::set_setting(
                    &conn,
                    SETTING_BACKFILL_KEPT,
                    &kept_total.to_string(),
                );
                add_done(&conn, kept_now);
                // 这一批处理完了，零产出记录归零：以后万一又有完全相同的一批，重新按「先停下留话」走。
                let _ = crate::settings::set_setting(&conn, SETTING_BACKFILL_STALLED_COUNT, "0");
                if pending_names(&conn).map(|left| left.is_empty()).unwrap_or(true) {
                    let note = finish(&conn);
                    stop_backfill(&conn, &note);
                } else {
                    // 接着翻后面的；话先写上，读者知道有名字是保留原文的。
                    let _ = crate::settings::set_setting(
                        &conn,
                        SETTING_BACKFILL_NOTE,
                        &format!("{kept_total} 个名字没有通行译名，保留原文"),
                    );
                }
            } else {
                stop_backfill(
                    &conn,
                    &format!(
                        "剩下 {} 个名字这一批没翻出译名，已停下；再点一次重试，还翻不出就保留原文",
                        result.remaining
                    ),
                );
            }
        }
        Ok(result) => {
            // 有进展：进度加上离开待译队的名字数（含别的路径顺手补上的）。零产出计数不用清——
            // 有名字离队，下一批的清单必然不同，bump_stall 自然从头数。
            add_done(&conn, pending_before.saturating_sub(result.remaining));
        }
        Err(message) => stop_backfill(&conn, &format!("补译名出错，已停下：{message}")),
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
            let status = backfill_status(&conn).expect("status");
            assert_eq!(status.pending, 2, "开之前剩 2 个名字");
            assert_eq!(
                (status.total, status.done, status.batches),
                (2, 0, 1),
                "开关打开那一刻记下这一轮的底数"
            );
            assert_eq!(status.batch, 1, "还没开翻：报第 1 批");
        }
        assert!(backfill_step(&db, &endpoint).await);
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1);
        let conn = db.lock().expect("lock");
        assert_eq!(
            backfill_status(&conn).expect("status"),
            BackfillStatus {
                running: false,
                pending: 0,
                note: "译名已补齐".to_string(),
                total: 2,
                done: 2,
                batches: 1,
                batch: 1,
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
            assert_eq!((status.total, status.done, status.batches), (47, 40, 2), "进度：47 个里翻好 40 个");
            assert_eq!(status.batch, 1, "翻完第一批：第 1 批");
        }

        // 读者点暂停：开关关掉，之后一步都不跑、不再调模型。
        {
            let conn = db.lock().expect("lock");
            set_backfill_on(&conn, false).expect("off");
        }
        assert!(!backfill_step(&db, &endpoint).await);
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1, "暂停后不再发下一批");

        // 再点一次 = 续跑：续用同一份底数，已完成数不归零（比例不回退，不是从 7 个重新算）。
        {
            let conn = db.lock().expect("lock");
            set_backfill_on(&conn, true).expect("on again");
            let status = backfill_status(&conn).expect("status");
            assert!(status.running);
            assert_eq!((status.pending, status.total, status.done, status.batch), (7, 47, 40, 1));
        }
    }

    /// 「正在翻第 k / n 批」的 k 是后端记的批次序号（每开翻一批加一），不是拿已完成数 ÷ 40 折算的：
    /// 头一批有名字没翻出来时已完成数不足一批，折算会落后一拍（P5B1/B2 真窗口实测：第二批已经在翻，
    /// 界面还写第 1 / 3 批）。第二批在翻的当口读一次状态来验。
    #[tokio::test]
    async fn the_batch_ordinal_counts_batches_started_not_done_divided_by_forty() {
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
            let status = backfill_status(&conn).expect("status");
            assert_eq!((status.total, status.batches, status.batch), (47, 2, 1));
        }
        let table = |from: usize, to: usize| -> serde_json::Value {
            let map: serde_json::Map<String, serde_json::Value> = (from..=to)
                .map(|index| (index.to_string(), serde_json::Value::String(format!("译名{index}"))))
                .collect();
            serde_json::json!({ "z": map })
        };
        let first = table(1, 38);
        let second = table(1, 9);
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
        let (go_tx, go_rx) = tokio::sync::oneshot::channel::<()>();
        let started_tx = std::sync::Mutex::new(Some(started_tx));
        let go_rx = std::sync::Mutex::new(Some(go_rx));
        let server = MockServer::start(move |_| {
            if calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                return reply(&first);
            }
            if calls.load(std::sync::atomic::Ordering::SeqCst) == 2 {
                // 第二次请求：通知测试「第二批已经在翻」，然后卡住等放行。
                if let Some(sender) = started_tx.lock().expect("started lock").take() {
                    let _ = sender.send(());
                }
                if let Some(receiver) = go_rx.lock().expect("go lock").take() {
                    let _ = receiver.blocking_recv();
                }
            }
            reply(&second)
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "k", "m");

        // 第一批：40 个里只翻出 38 个——有产出，接着开。
        assert!(backfill_step(&db, &endpoint).await);
        {
            let conn = db.lock().expect("lock");
            let status = backfill_status(&conn).expect("status");
            assert!(status.running);
            assert_eq!((status.pending, status.done, status.batches, status.batch), (9, 38, 2, 1));
        }

        // 第二批在翻的当口：已完成还是 38（折算会得出第 1 批），批次序号已经是 2。
        let mut step = Box::pin(backfill_step(&db, &endpoint));
        tokio::select! {
            _ = &mut step => panic!("第二批不该在放行之前跑完"),
            started = tokio::time::timeout(std::time::Duration::from_secs(10), started_rx) => {
                started.expect("等到第二批的请求").expect("oneshot");
            }
        }
        {
            let conn = db.lock().expect("lock");
            let status = backfill_status(&conn).expect("status");
            assert!(status.running);
            assert_eq!((status.done, status.batches), (38, 2));
            assert_eq!(status.batch, 2, "第二批已经在翻：报第 2 批，不是 38 ÷ 40 折算的 1");
        }
        go_tx.send(()).expect("放行");
        assert!(step.await);
        let conn = db.lock().expect("lock");
        let status = backfill_status(&conn).expect("status");
        assert!(!status.running);
        assert_eq!((status.pending, status.done), (0, 47));
        assert_eq!(status.note, "译名已补齐");
    }

    /// 卡死的第一层原因（P5B1/B2 真窗口实测）：存量行的归一名不是现算的。模型明明给了译名，
    /// 按现算的归一名写回却是 0 行、被记成「没翻出」——得按库里存的归一名写。
    #[tokio::test]
    async fn a_legacy_norm_row_gets_the_translation_the_model_did_return() {
        let db = setup();
        {
            let conn = db.lock().expect("lock");
            // owner 库里的原样：名字「R-GCNs」，存的归一名是 rgcn（现算是 rgcns）。
            conn.execute_batch(
                "INSERT INTO papers(id, title, file_path, file_hash, file_size)
                 VALUES (1, 't', 'p1.pdf', 'h1', 1), (2, 't2', 'p2.pdf', 'h2', 1);
                 INSERT INTO kg_entities(paper_id, name, name_norm, mention_count, name_zh) VALUES
                     (1, 'R-GCNs', 'rgcn', 90, ''),
                     (2, 'R-GCN', 'rgcn', 3, '');",
            )
            .expect("seed");
            set_backfill_on(&conn, true).expect("on");
        }
        let (server, _) = counting_server(serde_json::json!({ "z": { "1": "关系图卷积网络" } }));
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "k", "m");
        assert!(backfill_step(&db, &endpoint).await);
        let conn = db.lock().expect("lock");
        let filled: Vec<String> = conn
            .prepare("SELECT name_zh FROM kg_entities WHERE name_norm = 'rgcn' ORDER BY paper_id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            filled,
            vec!["关系图卷积网络".to_string(); 2],
            "模型给了译名就落库：同（库里存的）归一名的行一起补"
        );
        let status = backfill_status(&conn).expect("status");
        assert_eq!(
            (status.pending, status.done, status.total, status.running),
            (0, 1, 1, false)
        );
        assert_eq!(status.note, "译名已补齐");
    }

    /// owner 库里的真事（反馈 8）：14 个带拉丁字母的名字每批都翻不出译名，再点还是同一批，
    /// 进度永远停在「剩 14」。同一批两次零产出后自填原名，必须能走完：待译到 0、进度 100%。
    ///
    /// 这 14 行在 owner 库里存的归一名不是现在的 `normalize_entity` 算的（原样抄来）：
    /// 卡死的第一层原因就在这儿——按现算的归一名写回，永远对不上这些行。
    #[tokio::test]
    async fn the_fourteen_stuck_names_walk_through_to_zero() {
        let db = setup();
        let stuck: [(&str, &str); 14] = [
            ("R-GCNs", "rgcn"),
            ("stack LSTMs", "stacklstm"),
            ("Meta-learning", "metalearning方法"),
            ("LSTMs", "lstm"),
            ("observed state", "observedstater"),
            ("support regions", "supportregion"),
            ("word representations", "wordrepresentation"),
            ("datasets", "dataset"),
            ("evidence energy", "evidenceenergyer"),
            ("belief functions", "belieffunction"),
            ("KG-enhanced LLM", "kgenhancedllm系统"),
            ("Proposition 3", "proposition13"),
            ("Proposition 4", "proposition14"),
            ("Proposition 5", "proposition15"),
        ];
        // 先确认夹具确实是「存的归一名 ≠ 现算的」，不然这条用例量不到那一层。
        for (name, stored) in stuck {
            assert_ne!(
                &crate::brain::extract::normalize_entity(name),
                stored,
                "夹具 {name} 的归一名应当与现算的不同"
            );
        }
        {
            let conn = db.lock().expect("lock");
            conn.execute(
                "INSERT INTO papers(id, title, file_path, file_hash, file_size) VALUES (1, 't', 'p1.pdf', 'h1', 1)",
                [],
            )
            .expect("paper");
            for (name, stored) in stuck {
                conn.execute(
                    "INSERT INTO kg_entities(paper_id, name, name_norm, mention_count, name_zh)
                     VALUES (1, ?1, ?2, 1, '')",
                    rusqlite::params![name, stored],
                )
                .expect("seed");
            }
            set_backfill_on(&conn, true).expect("on");
            let status = backfill_status(&conn).expect("status");
            assert_eq!((status.total, status.done, status.batches), (14, 0, 1));
        }
        // 模型对这 14 个名字都给空串。
        let (server, requests) = counting_server(serde_json::json!({ "z": {} }));
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "k", "m");

        // 第一次：零产出，停下留话；库没动，进度 0。
        assert!(backfill_step(&db, &endpoint).await);
        {
            let conn = db.lock().expect("lock");
            let status = backfill_status(&conn).expect("status");
            assert!(!status.running, "零产出之后自己关掉");
            assert_eq!((status.pending, status.done, status.total), (14, 0, 14));
            assert!(
                status.note.contains("再点一次") && status.note.contains("保留原文"),
                "话里交代下一步：{}",
                status.note
            );
            let untouched: i64 = conn
                .query_row("SELECT COUNT(*) FROM kg_entities WHERE name_zh = ''", [], |r| r.get(0))
                .unwrap();
            assert_eq!(untouched, 14, "第一次零产出不动库");
        }

        // 再点一次：同一批、又一次零产出 → 保留原文，走完。
        {
            let conn = db.lock().expect("lock");
            set_backfill_on(&conn, true).expect("on again");
            let status = backfill_status(&conn).expect("status");
            assert_eq!((status.total, status.done), (14, 0), "续用同一份底数");
        }
        assert!(backfill_step(&db, &endpoint).await);
        {
            let conn = db.lock().expect("lock");
            let status = backfill_status(&conn).expect("status");
            assert!(!status.running, "走完了");
            assert_eq!(status.pending, 0, "14 个卡死名字走完，zhPending 到 0");
            assert_eq!((status.done, status.total), (14, 14), "进度 100%");
            assert!(
                status.note.contains("译名已补齐") && status.note.contains("14 个名字没有通行译名，保留原文"),
                "话里写明：{}",
                status.note
            );
            // 界面「译名等于原名只显英文」：每个名字的 name_zh 就是它自己。
            let kept: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM kg_entities WHERE name_zh = name AND name_zh != ''",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(kept, 14);
            assert!(pending_names(&conn).expect("pending").is_empty(), "待译查询不再算它们");
            assert_eq!(read_setting(&conn, SETTING_BACKFILL_STALLED_COUNT), "0", "处理完的批次零产出记录归零");
            // 重试那一批在后台记成第 2 步，但报出来的批次序号不超过批数（不会出现「第 2 / 1 批」）。
            assert_eq!(read_setting(&conn, SETTING_BACKFILL_BATCH), "2");
            assert_eq!(status.batch, 1);
        }
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 2, "两批，不多打");
        // 已经关了：再叫也不跑。
        assert!(!backfill_step(&db, &endpoint).await);
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    /// 零产出停下后重试有了产出：接着开着往下翻；之后别的批次零产出只算第一次（不自填）。
    #[tokio::test]
    async fn a_retry_that_translates_keeps_going_and_a_new_batch_counts_anew() {
        let db = setup();
        seed(&db);
        {
            let conn = db.lock().expect("lock");
            set_backfill_on(&conn, true).expect("on");
        }
        // 第一次：全空 → 停下。
        let (empty, _) = counting_server(serde_json::json!({ "z": {} }));
        let endpoint = Endpoint::new(format!("{}/v1", empty.base_url), "k", "m");
        assert!(backfill_step(&db, &endpoint).await);
        // 重试：翻出了头一个（Graph-RAG），PubHealth 还空着——有产出就接着开着。
        let (partial, _) = counting_server(serde_json::json!({ "z": { "1": "图检索增强生成" } }));
        let endpoint = Endpoint::new(format!("{}/v1", partial.base_url), "k", "m");
        {
            let conn = db.lock().expect("lock");
            set_backfill_on(&conn, true).expect("on again");
        }
        assert!(backfill_step(&db, &endpoint).await);
        {
            let conn = db.lock().expect("lock");
            let status = backfill_status(&conn).expect("status");
            assert!(status.running, "有产出就接着开");
            assert_eq!((status.pending, status.done), (1, 1));
        }
        // 剩下这一批又是空：只算第一次零产出 → 停下留话，不自填。
        let (empty_again, _) = counting_server(serde_json::json!({ "z": {} }));
        let endpoint = Endpoint::new(format!("{}/v1", empty_again.base_url), "k", "m");
        assert!(backfill_step(&db, &endpoint).await);
        let conn = db.lock().expect("lock");
        let status = backfill_status(&conn).expect("status");
        assert!(!status.running);
        assert_eq!(status.pending, 1);
        assert!(status.note.contains("再点一次"), "{}", status.note);
        let pubhealth: String = conn
            .query_row("SELECT name_zh FROM kg_entities WHERE name_norm = 'pubhealth'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(pubhealth, "", "才一次零产出，不自填");
    }

    /// 中途新导入文献：待译数变大，但这一轮的底数不动（比例不往回跳），跑完记满。
    #[tokio::test]
    async fn names_imported_mid_run_do_not_move_the_ratio() {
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
        let (server, _) = counting_server(serde_json::json!({ "z": table }));
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "k", "m");

        // 第一批：47 个里翻好 40 个。
        assert!(backfill_step(&db, &endpoint).await);
        {
            let conn = db.lock().expect("lock");
            let status = backfill_status(&conn).expect("status");
            assert_eq!((status.pending, status.total, status.done), (7, 47, 40));
        }
        // 中途又导入 60 篇的名字：待译 7 → 67，底数与已完成数都不变。
        {
            let conn = db.lock().expect("lock");
            for index in 45..105 {
                conn.execute(
                    "INSERT INTO kg_entities(paper_id, name, name_norm, mention_count)
                     VALUES (1, ?1, ?2, 1)",
                    rusqlite::params![format!("Entity-{index}"), format!("entity{index}")],
                )
                .expect("import");
            }
            let status = backfill_status(&conn).expect("status");
            assert_eq!((status.pending, status.total, status.done), (67, 47, 40), "比例不回退");
        }
        // 接着翻：又翻掉 40 个，累计 80 已经超过底数——报出来最多 100%，不冒头。
        assert!(backfill_step(&db, &endpoint).await);
        {
            let conn = db.lock().expect("lock");
            let status = backfill_status(&conn).expect("status");
            assert!(status.running, "还有活接着翻");
            assert_eq!((status.pending, status.total, status.done), (27, 47, 47), "已完成数不超过总数");
        }
        // 翻完：待译 0、记满。
        assert!(backfill_step(&db, &endpoint).await);
        let conn = db.lock().expect("lock");
        let status = backfill_status(&conn).expect("status");
        assert_eq!((status.pending, status.total, status.done), (0, 47, 47));
        assert!(!status.running);
        assert_eq!(status.note, "译名已补齐");
    }

    /// 上一轮跑完、又来了新名字：开新一轮，批次序号从第 1 批重新数
    /// （不清的话会接着上一轮的步数报「第 2 / 2 批」）。
    #[tokio::test]
    async fn a_new_round_counts_batches_from_one_again() {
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
        let (server, _) = counting_server(serde_json::json!({ "z": table }));
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "k", "m");

        // 上一轮：47 个名字翻两批跑完，批次序号走到 2。
        assert!(backfill_step(&db, &endpoint).await);
        assert!(backfill_step(&db, &endpoint).await);
        {
            let conn = db.lock().expect("lock");
            let status = backfill_status(&conn).expect("status");
            assert!(!status.running, "上一轮跑完");
            assert_eq!((status.total, status.done, status.batches, status.batch), (47, 47, 2, 2));
        }

        // 又导入 45 个名字，再点：新一轮（2 批），批次序号从 1 数起。
        {
            let conn = db.lock().expect("lock");
            for index in 45..90 {
                conn.execute(
                    "INSERT INTO kg_entities(paper_id, name, name_norm, mention_count)
                     VALUES (1, ?1, ?2, 1)",
                    rusqlite::params![format!("Entity-{index}"), format!("entity{index}")],
                )
                .expect("import");
            }
            set_backfill_on(&conn, true).expect("on again");
            let status = backfill_status(&conn).expect("status");
            assert_eq!((status.pending, status.total, status.done, status.batches), (45, 45, 0, 2));
            assert_eq!(status.batch, 1, "新一轮从第 1 批数起");
        }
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
        assert_eq!((status.total, status.done), (2, 0), "第一次零产出进度不动");
        assert_eq!(
            status.note,
            "剩下 2 个名字这一批没翻出译名，已停下；再点一次重试，还翻不出就保留原文"
        );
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
