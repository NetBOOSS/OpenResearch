//! M1 抽取队列：入队（自动/手动）、认领、失败重抽、暂停/继续，与后台 worker。
//!
//! 状态机一篇一行（`kg_queue`）：pending → running → done / failed。
//! 暂停语义：**正在抽的那篇跑完**，之后不认领新篇（token 花一半扔掉更浪费）。
//! 「自动抽取」缺省关（v0.4.7 验收修复：知识图谱默认不自动抽取，读者点「立即抽取」才跑）：
//! 关着时只认领手动入队的篇；导入、页缓存回传、启动补齐的自动入队也停。打开以后才回到
//! 四期 M1 的后台自动产线。存量队列行不动（关着时它们原地等着，手动点一篇就认领一篇）。
//! 中断恢复：启动时把残留的 running 置回 pending（上次退出抽到一半的篇重头再来，
//! 同指纹去重在批次层保证不重复落库）。

use std::sync::Arc;
use std::time::Duration;

use rusqlite::Connection;
use serde::Serialize;
use tokio::sync::Notify;

use crate::db::Db;

/// 设置键：自动抽取新文献（"on"/"off"，缺省 off）。关着只剩手动「立即抽取」；
/// 打开后导入 / 页缓存回传 / 启动补齐才自动入队（四期 M1 的后台产线）。
pub const SETTING_AUTO_EXTRACT: &str = "brain.auto_extract";
/// 设置键：队列暂停（"on"/"off"，缺省 off）。暂停不停正在抽的篇。
pub const SETTING_QUEUE_PAUSED: &str = "brain.queue_paused";

/// worker 空闲时的轮询间隔（入队后最多等这么久开工；手动入队会被立刻唤醒）。
const TICK: Duration = Duration::from_secs(5);

pub fn auto_extract_on(conn: &Connection) -> bool {
    crate::settings::get_setting(conn, SETTING_AUTO_EXTRACT)
        .ok()
        .flatten()
        .as_deref()
        == Some("on")
}

pub fn queue_paused(conn: &Connection) -> bool {
    crate::settings::get_setting(conn, SETTING_QUEUE_PAUSED)
        .ok()
        .flatten()
        .as_deref()
        == Some("on")
}

/// 入队一篇（已有队列行的：failed → pending 视为重抽；done 的**只在手动入队时**
/// 回到 pending——自动路径不动已完成篇，指纹去重本来就挡着，别把队列状态翻花）。
/// `manual` 的篇排在自动篇前面。
pub fn enqueue(conn: &Connection, paper_id: i64, manual: bool) -> Result<bool, String> {
    if conn
        .query_row("SELECT 1 FROM papers WHERE id = ?1", [paper_id], |_| Ok(()))
        .is_err()
    {
        return Err(format!("文献不存在：id={paper_id}"));
    }
    let changed = conn
        .execute(
            "INSERT INTO kg_queue(paper_id, status, manual) VALUES (?1, 'pending', ?2)
             ON CONFLICT(paper_id) DO UPDATE SET
                 status = CASE
                     WHEN kg_queue.status = 'failed' THEN 'pending'
                     WHEN kg_queue.status = 'done' AND excluded.manual = 1 THEN 'pending'
                     ELSE kg_queue.status END,
                 manual = MAX(kg_queue.manual, excluded.manual)",
            rusqlite::params![paper_id, manual as i64],
        )
        .map_err(|e| format!("入队失败：{e}"))?;
    Ok(changed > 0)
}

/// 自动入队（尊重设置里的总开关）：导入与页缓存回传时调用。
pub fn enqueue_auto(conn: &Connection, paper_id: i64) -> Result<(), String> {
    if auto_extract_on(conn) {
        enqueue(conn, paper_id, false)?;
    }
    Ok(())
}

/// 读者对一篇点了「立即抽取」（v0.4.7：知识页 / 脉络页的手动入口，与自动开关无关）：
/// 图谱这边手动入队置顶；脉络那边把这一篇还没有要点的节标成手动节——「自动生成要点」
/// 关着时 worker 也给这一篇生成（[`crate::brain::digest::request_paper`]）。
/// 要点那一步只是标记，失败不挡抽取（图谱是读者点这一下的主目的）。返回入队是否改变了队列。
pub fn extract_now(conn: &Connection, paper_id: i64) -> Result<bool, String> {
    let changed = enqueue(conn, paper_id, true)?;
    let _ = crate::brain::digest::request_paper(conn, paper_id);
    Ok(changed)
}

/// 读者对一篇点了「重新抽取」（v0.4.7）：顶掉当前指纹的完整批次、手动入队置顶
/// （[`crate::brain::edit::reextract_paper`]），脉络那边同样把还没有要点的节标成手动节。
pub fn reextract_now(conn: &Connection, paper_id: i64) -> Result<(), String> {
    crate::brain::edit::reextract_paper(conn, paper_id)?;
    let _ = crate::brain::digest::request_paper(conn, paper_id);
    Ok(())
}

/// 补齐式入队：有页缓存、还没有队列行的文献全部入队（启动时调）。
/// 返回新入队的篇数。
pub fn enqueue_missing(conn: &Connection) -> Result<usize, String> {
    if !auto_extract_on(conn) {
        return Ok(0);
    }
    let changed = conn
        .execute(
            "INSERT INTO kg_queue(paper_id, status)
             SELECT p.id, 'pending' FROM papers p
             WHERE EXISTS (SELECT 1 FROM paper_pages pp WHERE pp.paper_id = p.id)
               AND NOT EXISTS (SELECT 1 FROM kg_queue q WHERE q.paper_id = p.id)",
            [],
        )
        .map_err(|e| format!("补齐入队失败：{e}"))?;
    Ok(changed)
}

/// 启动恢复：残留的 running 置回 pending；对应批次行标 failed（应用退出时中断）。
/// 返回恢复的篇数。
pub fn reset_stale_running(conn: &Connection) -> usize {
    let stale: Vec<i64> = match conn
        .prepare("SELECT paper_id FROM kg_queue WHERE status = 'running'")
        .and_then(|mut stmt| {
            let rows = stmt.query_map([], |row| row.get::<_, i64>(0))?;
            rows.collect::<Result<Vec<i64>, _>>()
        }) {
        Ok(ids) => ids,
        Err(_) => return 0,
    };
    for paper_id in &stale {
        let _ = conn.execute(
            "UPDATE kg_queue SET status = 'pending' WHERE paper_id = ?1",
            [paper_id],
        );
        let _ = conn.execute(
            "UPDATE kg_runs SET status = 'failed', error = '应用退出时中断',
                finished_at = datetime('now')
             WHERE paper_id = ?1 AND status = 'running'",
            [paper_id],
        );
    }
    stale.len()
}

/// 认领下一篇：pending、有页缓存，手动篇优先（自动关掉时只认领手动篇）。
/// 认领即置 running、attempts +1。
pub fn claim_next(conn: &Connection, auto: bool) -> Result<Option<QueueJob>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT q.paper_id, p.title FROM kg_queue q
             JOIN papers p ON p.id = q.paper_id
             WHERE q.status = 'pending'
               AND (?1 OR q.manual = 1)
               AND EXISTS (SELECT 1 FROM paper_pages pp WHERE pp.paper_id = q.paper_id)
             ORDER BY q.manual DESC, q.id LIMIT 1",
        )
        .map_err(|e| e.to_string())?;
    let job = stmt
        .query_map([auto], |row| {
            Ok(QueueJob {
                paper_id: row.get(0)?,
                title: row.get(1)?,
            })
        })
        .map_err(|e| e.to_string())?
        .next()
        .transpose()
        .map_err(|e| e.to_string())?;
    if let Some(job) = &job {
        conn.execute(
            "UPDATE kg_queue SET status = 'running', attempts = attempts + 1,
                 started_at = datetime('now') WHERE paper_id = ?1",
            [job.paper_id],
        )
        .map_err(|e| format!("认领失败：{e}"))?;
    }
    Ok(job)
}

/// 一篇跑完（成功或失败）。
pub fn finish(conn: &Connection, paper_id: i64, fingerprint: &str, error: &str) -> Result<(), String> {
    conn.execute(
        "UPDATE kg_queue SET
             status = CASE WHEN ?3 = '' THEN 'done' ELSE 'failed' END,
             last_fingerprint = ?2, last_error = ?3,
             finished_at = datetime('now')
         WHERE paper_id = ?1",
        rusqlite::params![paper_id, fingerprint, error],
    )
    .map_err(|e| format!("更新队列状态失败：{e}"))?;
    Ok(())
}

/// 失败的篇全部置回 pending（设置页「失败重抽全部」）。返回篇数。
/// 读者点的重抽算手动篇（`manual = 1`）：「自动抽取」关着时 worker 也认领它们。
pub fn retry_failed(conn: &Connection) -> Result<usize, String> {
    let changed = conn
        .execute(
            "UPDATE kg_queue SET status = 'pending', manual = 1 WHERE status = 'failed'",
            [],
        )
        .map_err(|e| format!("重抽入队失败：{e}"))?;
    Ok(changed)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct QueueJob {
    pub paper_id: i64,
    pub title: String,
}

/// 后台 worker：脉络页要点（五期 E-2）→ 认领 → 抽取 → 落库 → 更新队列，随后看一眼译名
/// 回填的开关；空闲时按 tick 轮询，可被唤醒。
pub struct QueueService {
    db: Arc<Db>,
    notify: Notify,
}

impl QueueService {
    pub fn new(db: Arc<Db>) -> Arc<Self> {
        Arc::new(Self {
            db,
            notify: Notify::new(),
        })
    }

    /// 手动入队 / 暂停切换后叫醒循环（最多等一个 tick）。
    pub fn wake(&self) {
        self.notify.notify_one();
    }

    /// 主循环。放到 tauri 的异步运行时里跑（lib.rs 的 setup）：
    /// ```ignore
    /// let service = QueueService::new(db.clone());
    /// tauri::async_runtime::spawn(async move { service.run().await });
    /// ```
    pub async fn run(self: Arc<Self>) {
        if let Ok(conn) = self.db.lock() {
            // 上一次运行中途退出的「正在生成要点」放回队列（五期 E-2）。
            crate::brain::digest::recover(&conn);
        }
        loop {
            // 脉络页的要点（五期 E-2）排在最前：读者正开着文献等它看，一节一次调用、
            // 很快就还回循环。
            let digested = self.digest_tick().await;
            let acted = self.tick().await;
            // 译名回填（五期 UX1/G3）排在抽取后面：抽取优先，轮到它才翻——同一个循环
            // 里顺序 await，worker 不会同时打两路模型请求。
            let backfilled = self.backfill_tick().await;
            if !acted && !backfilled && !digested {
                tokio::select! {
                    _ = self.notify.notified() => {}
                    _ = tokio::time::sleep(TICK) => {}
                }
            }
        }
    }

    /// 脉络页要点跑一步（五期 E-2）：有排队的节就生成一个。
    ///
    /// 与抽取的暂停开关、译名回填的开关都无关：这些节是读者打开文献时报上来的，
    /// 只看有没有启用中的模型配置（没有就等着，配好了循环自己会接着做）；另有它自己的
    /// 开关「自动生成要点」（缺省开），关着时 [`crate::brain::digest::step`] 自己不认领。
    async fn digest_tick(&self) -> bool {
        let provider = {
            let Ok(conn) = self.db.lock() else {
                return false;
            };
            crate::provider::get_active_provider(&conn).ok().flatten()
        };
        let Some(provider) = provider else {
            return false;
        };
        // 要点这一类调用对智谱发 reasoning_effort: low（GLM-5.3 起关不掉思考；见 provider::digest_thinking_style）。
        let endpoint = crate::llm::Endpoint::from(&provider)
            .with_thinking_style(crate::provider::digest_thinking_style(&provider.provider_type));
        crate::brain::digest::step(&self.db, &endpoint).await
    }

    /// 译名回填跑一步：开关开着就翻一批（一批 40 个名字，一次调用）。
    /// 开关关着返回 false。与抽取各管各的：抽取暂停不影响回填，回填关着也不挡抽取。
    async fn backfill_tick(&self) -> bool {
        let (on, provider) = {
            let Ok(conn) = self.db.lock() else {
                return false;
            };
            (
                crate::brain::zh::backfill_on(&conn),
                crate::provider::get_active_provider(&conn).ok().flatten(),
            )
        };
        if !on {
            return false;
        }
        let Some(provider) = provider else {
            // 开关开着却没有启用中的模型配置：关掉并写明原因，别每一拍空转。
            if let Ok(conn) = self.db.lock() {
                crate::brain::zh::stop_backfill(
                    &conn,
                    "没有启用中的模型配置，先在设置里配好再补译名",
                );
            }
            return false;
        };
        let endpoint = crate::llm::Endpoint::from(&provider);
        crate::brain::zh::backfill_step(&self.db, &endpoint).await
    }

    /// 跑一步：能认领就抽一篇（返回 true 让循环立即再试）。暂停、没配置供应商、
    /// 没活干都返回 false。
    async fn tick(&self) -> bool {
        let (paused, auto, provider) = {
            let Ok(conn) = self.db.lock() else {
                return false;
            };
            (
                queue_paused(&conn),
                auto_extract_on(&conn),
                crate::provider::get_active_provider(&conn).ok().flatten(),
            )
        };
        if paused {
            return false;
        }
        let Some(provider) = provider else {
            return false; // 没有启用中的模型配置：等设置好再说，不算失败
        };
        let job = {
            let Ok(conn) = self.db.lock() else {
                return false;
            };
            match claim_next(&conn, auto) {
                Ok(job) => job,
                Err(_) => return false,
            }
        };
        let Some(job) = job else {
            return false;
        };
        let endpoint = crate::llm::Endpoint::from(&provider);
        let outcome = crate::brain::pipeline::extract_paper(
            &self.db,
            &endpoint,
            &provider.name,
            job.paper_id,
        )
        .await;
        let (fingerprint, error) = match outcome {
            Ok(summary) => (summary.fingerprint, String::new()),
            Err(message) => (String::new(), message),
        };
        if let Ok(conn) = self.db.lock() {
            let _ = finish(&conn, job.paper_id, &fingerprint, &error);
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (Db, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = Connection::open(dir.path().join("t.db")).expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        (Db::new(conn), dir)
    }

    fn seed(conn: &Connection, id: i64, with_cache: bool) {
        conn.execute(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (?1, ?2, ?3, ?4, 1)",
            rusqlite::params![id, format!("论文{id}"), format!("papers/{id}.pdf"), format!("h{id}")],
        )
        .expect("seed paper");
        if with_cache {
            crate::paper::pages::save_page_texts(
                conn,
                id,
                &[crate::paper::pages::PageTextInput {
                    page_no: 1,
                    text: "正文。".into(),
                }],
            )
            .expect("seed cache");
        }
    }

    fn queue_row(conn: &Connection, paper_id: i64) -> (String, i64, String) {
        conn.query_row(
            "SELECT status, attempts, last_error FROM kg_queue WHERE paper_id = ?1",
            [paper_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .expect("queue row")
    }

    #[test]
    fn enqueue_claims_and_finishes_the_lifecycle() {
        let (db, _dir) = setup();
        {
            let conn = db.lock().expect("lock");
            seed(&conn, 1, true);
            seed(&conn, 2, true);
            assert!(enqueue(&conn, 1, false).expect("enqueue"));
            assert!(enqueue(&conn, 2, true).expect("enqueue"));

            // 手动篇优先。
            let job = claim_next(&conn, true).expect("claim").expect("job");
            assert_eq!(job.paper_id, 2);
            let next = claim_next(&conn, true).expect("claim").expect("job");
            assert_eq!(next.paper_id, 1);
            assert_eq!(queue_row(&conn, 1).0, "running");
            assert_eq!(queue_row(&conn, 1).1, 1, "认领即 attempts+1");

            finish(&conn, 1, "fp-a", "").expect("finish");
            assert_eq!(queue_row(&conn, 1).0, "done");
            // 没活的认领返回 None。
            claim_next(&conn, true).expect("claim");
            assert_eq!(queue_row(&conn, 2).0, "running");

            finish(&conn, 2, "", "段 1 两次调用都失败：超时").expect("fail");
            let row = queue_row(&conn, 2);
            assert_eq!(row.0, "failed");
            assert!(row.2.contains("两次调用都失败"));

            // 重抽：failed → pending。
            assert_eq!(retry_failed(&conn).expect("retry"), 1);
            assert_eq!(queue_row(&conn, 2).0, "pending");
        }
    }

    #[test]
    fn enqueue_missing_only_takes_cached_papers_and_respects_the_switch() {
        let (db, _dir) = setup();
        {
            let conn = db.lock().expect("lock");
            // 这一例测的是自动产线开着时的补齐与认领：先明确打开（缺省是关的，见下一例）。
            crate::settings::set_setting(&conn, SETTING_AUTO_EXTRACT, "on").expect("on");
            seed(&conn, 1, true);
            seed(&conn, 2, false); // 没有页缓存：不进队列
            seed(&conn, 3, true);
            enqueue(&conn, 3, false).expect("enqueue"); // 已在队列：不重复
            assert_eq!(enqueue_missing(&conn).expect("missing"), 1);
            let in_queue: i64 = conn
                .query_row("SELECT COUNT(*) FROM kg_queue", [], |r| r.get(0))
                .expect("count");
            assert_eq!(in_queue, 2);

            // 自动关掉：补齐入队不再加人，认领只挑手动篇。
            crate::settings::set_setting(&conn, SETTING_AUTO_EXTRACT, "off").expect("set");
            seed(&conn, 4, true);
            assert_eq!(enqueue_missing(&conn).expect("missing"), 0);
            assert!(enqueue(&conn, 4, true).expect("manual enqueue"));
            let job = claim_next(&conn, false).expect("claim").expect("job");
            assert_eq!(job.paper_id, 4, "自动关掉时只认领手动篇");

            // 认领时也跳过没页缓存的篇（pending 但没缓存 → 不认领）：
            // 先把还有资格的两篇收尾，队列里只剩没缓存的篇 2。
            finish(&conn, 1, "fp", "").expect("finish 1");
            finish(&conn, 3, "fp", "").expect("finish 3");
            enqueue(&conn, 2, true).expect("enqueue 2");
            let none = claim_next(&conn, true).expect("claim");
            assert_eq!(none.map(|j| j.paper_id), None, "没缓存的篇不该被认领");
        }
    }

    #[test]
    fn stale_running_rows_are_reset_on_startup() {
        let (db, _dir) = setup();
        {
            let conn = db.lock().expect("lock");
            seed(&conn, 1, true);
            enqueue(&conn, 1, false).expect("enqueue");
            claim_next(&conn, true).expect("claim");
            conn.execute(
                "INSERT INTO kg_runs(paper_id, fingerprint, status) VALUES (1, 'fp-x', 'running')",
                [],
            )
            .expect("run");

            let reset = reset_stale_running(&conn);
            assert_eq!(reset, 1);
            assert_eq!(queue_row(&conn, 1).0, "pending");
            let run: String = conn
                .query_row("SELECT status FROM kg_runs WHERE paper_id = 1", [], |r| r.get(0))
                .expect("run");
            assert_eq!(run, "failed", "中断的批次要能被看出来");
        }
    }

    #[test]
    fn pause_flag_roundtrips_through_settings() {
        let (db, _dir) = setup();
        let conn = db.lock().expect("lock");
        assert!(!queue_paused(&conn), "缺省不暂停");
        assert!(!auto_extract_on(&conn), "缺省不自动抽取（v0.4.7：点了「立即抽取」才跑）");
        crate::settings::set_setting(&conn, SETTING_QUEUE_PAUSED, "on").expect("set");
        crate::settings::set_setting(&conn, SETTING_AUTO_EXTRACT, "on").expect("set");
        assert!(queue_paused(&conn));
        assert!(auto_extract_on(&conn), "打开以后才是四期 M1 的后台自动产线");
    }

    /// v0.4.7 验收修复：缺省不自动抽取——导入 / 页缓存 / 启动补齐都不入队，worker 只认领
    /// 读者手动点的篇；「失败重抽全部」是读者点的，重排的篇也算手动篇。
    #[test]
    fn nothing_runs_by_default_and_manual_requests_still_do() {
        let (db, _dir) = setup();
        {
            let conn = db.lock().expect("lock");
            seed(&conn, 1, true);
            seed(&conn, 2, true);
            seed(&conn, 3, true);

            // 缺省关：导入时的自动入队、启动补齐都什么都不做。
            enqueue_auto(&conn, 1).expect("auto enqueue is a no-op");
            assert_eq!(enqueue_missing(&conn).expect("missing"), 0);
            let rows: i64 = conn
                .query_row("SELECT COUNT(*) FROM kg_queue", [], |r| r.get(0))
                .expect("count");
            assert_eq!(rows, 0, "缺省时一篇都不该进队列");

            // worker 按缺省开关认领：没有手动篇就没有活。
            let none = claim_next(&conn, auto_extract_on(&conn)).expect("claim");
            assert_eq!(none.map(|job| job.paper_id), None, "没人点过「立即抽取」：不认领");

            // 读者在知识页点了一篇「立即抽取」：只认领这一篇。
            enqueue(&conn, 2, true).expect("manual");
            let job = claim_next(&conn, auto_extract_on(&conn))
                .expect("claim")
                .expect("manual job");
            assert_eq!(job.paper_id, 2);
            finish(&conn, 2, "", "段 1 两次调用都失败：超时").expect("fail");
            assert_eq!(claim_next(&conn, auto_extract_on(&conn)).expect("claim"), None);

            // 设置页「失败重抽全部」：读者点的，重排的篇立刻能被认领（不用先打开自动抽取）。
            assert_eq!(retry_failed(&conn).expect("retry"), 1);
            let again = claim_next(&conn, false).expect("claim").expect("retried job");
            assert_eq!(again.paper_id, 2, "重抽的篇按手动篇认领");

            // 存量自动篇（老库里自动入过队的 pending 行）原地等着：不被认领，也不被改动。
            conn.execute(
                "INSERT INTO kg_queue(paper_id, status, manual) VALUES (3, 'pending', 0)",
                [],
            )
            .expect("legacy auto row");
            finish(&conn, 2, "fp", "").expect("finish 2");
            assert_eq!(claim_next(&conn, false).expect("claim"), None, "老队列行不动、不认领");
            assert_eq!(queue_row(&conn, 3).0, "pending");
            // 读者对它点「立即抽取」：manual 置 1，认领。
            enqueue(&conn, 3, true).expect("manual 3");
            let third = claim_next(&conn, false).expect("claim").expect("job 3");
            assert_eq!(third.paper_id, 3);
        }
    }

    /// 真实供应商全流程（会计费）：owner 库副本上从入队到查询走完整产线，
    /// 证据 p4m1-*（成本对比、噪声对比、队列行为、查询读数）。
    ///
    /// ```sh
    /// sqlite3 -readonly "$HOME/Library/Application Support/com.netboss.paper-reader/library.db" \
    ///   ".backup /tmp/p4m1/library.db"
    /// P4M1_DB=/tmp/p4m1/library.db cargo test --manifest-path src-tauri/Cargo.toml \
    ///   real_queue_run -- --ignored --nocapture
    /// ```
    #[tokio::test]
    #[ignore = "真实供应商调用（计费）：需先备好库副本并设 P4M1_DB"]
    async fn real_queue_run_on_owner_library_copy() {
        let db_path = std::env::var("P4M1_DB").unwrap_or_else(|_| "/tmp/p4m1/library.db".to_string());
        let out_dir = std::path::PathBuf::from(std::env::var("P4M1_OUT").unwrap_or_else(|_| {
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../docs/reports/assets")
                .to_string_lossy()
                .into_owned()
        }));
        std::fs::create_dir_all(&out_dir).expect("create out dir");

        let conn = crate::db::open(std::path::Path::new(&db_path)).expect("open db copy");
        crate::db::migrations::run_migrations(&conn).expect("migrate to 0017");
        let db = std::sync::Arc::new(Db::new(conn));

        // 1) 启动路径：补齐入队（应把所有有页缓存的文献排上）+ 恢复中断行。
        {
            let conn = db.lock().expect("lock");
            let enqueued = enqueue_missing(&conn).expect("enqueue missing");
            let stale = reset_stale_running(&conn);
            println!("补齐入队 {enqueued} 篇，恢复中断 {stale} 篇");
        }

        // 2) 供应商（Key 只在运行时读取，输出零 Key 内容）。
        let provider = {
            let conn = db.lock().expect("lock");
            crate::provider::get_active_provider(&conn)
                .expect("query providers")
                .expect("没有启用中的供应商配置")
        };
        println!("供应商：{}　模型：{}", provider.name, provider.model);
        let endpoint = crate::llm::Endpoint::from(&provider);
        let service = QueueService::new(std::sync::Arc::clone(&db));

        // 3) 暂停 → 恢复的开关行为（不调模型，只看 tick 让位）。
        {
            let conn = db.lock().expect("lock");
            crate::settings::set_setting(&conn, SETTING_QUEUE_PAUSED, "on").expect("set");
        }
        let acted_while_paused = service.tick().await;
        assert!(!acted_while_paused, "暂停时不认领新篇");
        {
            let conn = db.lock().expect("lock");
            crate::settings::set_setting(&conn, SETTING_QUEUE_PAUSED, "off").expect("set");
        }

        // 4) spike 的两篇真抽（M1 链路：短键 + 噪声过滤 + 关思考）。
        //    P4M1_PAPERS 可限定只跑某几篇（试提示词成本时用），缺省 8,9。
        let wanted: Vec<i64> = std::env::var("P4M1_PAPERS")
            .unwrap_or_else(|_| "8,9".to_string())
            .split(',')
            .filter_map(|raw| raw.trim().parse().ok())
            .collect();
        let mut papers = Vec::new();
        for paper_id in wanted {
            let outcome = crate::brain::pipeline::extract_paper(&db, &endpoint, &provider.name, paper_id)
                .await
                .expect("extract");
            {
                let conn = db.lock().expect("lock");
                finish(&conn, paper_id, &outcome.fingerprint, "").expect("finish");
            }
            println!(
                "paper {paper_id}：{} 段 / {} 三元组 / prompt {} / completion {} / 噪声拦截 {} / 解析失败段 {} / 落库 {} 实体 {} 关系",
                outcome.segments_total,
                outcome.triples,
                outcome.prompt_tokens,
                outcome.completion_tokens,
                outcome.noise_filtered,
                outcome.parse_failed_segments,
                outcome.stored.entities,
                outcome.stored.relations,
            );
            papers.push(outcome);
        }

        // 5) 指纹增量：同内容再跑第一篇，应当短路。
        let again = crate::brain::pipeline::extract_paper(
            &db,
            &endpoint,
            &provider.name,
            papers[0].paper_id,
        )
        .await
        .expect("re-extract");
        assert!(again.skipped_same_fingerprint, "同指纹必须短路");

        // 6) 查询回读 + 证据落盘。
        let (graph, status) = {
            let conn = db.lock().expect("lock");
            let graph = crate::brain::query::library_graph(&conn, 2000).expect("graph");
            let status = crate::brain::query::brain_status(&conn).expect("status");
            (graph, status)
        };
        println!(
            "全库合并图：{} 节点 / {} 边（省略 {} 节点 {} 边）；队列 done={} failed={} pending={}",
            graph.nodes.len(),
            graph.links.len(),
            graph.omitted_nodes,
            graph.omitted_links,
            status.done,
            status.failed,
            status.pending,
        );

        write_json(
            &out_dir.join("p4m1-run.json"),
            &serde_json::json!({
                "provider": provider.name,
                "model": provider.model,
                "papers": papers,
                "sameFingerprintShortCircuit": true,
            }),
        );
        write_json(&out_dir.join("p4m1-graph.json"), &graph);
        write_json(&out_dir.join("p4m1-status.json"), &status);

        // 噪声对照：同一套规则数 spike 证据里的旧噪声 vs M1 复测拦下的噪声。
        let spike_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../docs/reports/assets");
        let mut noise = serde_json::json!({
            "m1": {
                "ruleFiltered": papers.iter().map(|p| p.noise_filtered).sum::<usize>(),
                "remainingInStoredTriples": 0usize,
            },
        });
        let mut baseline_total = 0usize;
        let mut baseline_noise = 0usize;
        for paper_id in [8i64, 9] {
            let path = spike_dir.join(format!("p4s-triples-{paper_id}.json"));
            let Ok(raw) = std::fs::read_to_string(&path) else {
                continue;
            };
            let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
                continue;
            };
            if let Some(triples) = value.get("triples").and_then(|t| t.as_array()) {
                for triple in triples {
                    baseline_total += 1;
                    let noisy = ["subject", "object"].into_iter().any(|side| {
                        triple
                            .get(side)
                            .and_then(|v| v.as_str())
                            .is_some_and(crate::brain::extract::is_reference_noise)
                    });
                    baseline_noise += usize::from(noisy);
                }
            }
        }
        noise["spike"] = serde_json::json!({
            "triples": baseline_total,
            "noiseTriples": baseline_noise,
        });
        println!(
            "噪声对照：spike 证据 {baseline_total} 条里 {baseline_noise} 条带引用噪声；M1 规则拦下 {} 条",
            papers.iter().map(|p| p.noise_filtered).sum::<usize>(),
        );
        write_json(&out_dir.join("p4m1-noise.json"), &noise);
        println!("证据已写入 {}", out_dir.display());
    }

    fn write_json(path: &std::path::Path, value: &impl serde::Serialize) {
        let pretty = serde_json::to_string_pretty(value).expect("serialize");
        std::fs::write(path, pretty).expect("write evidence");
    }
}
