//! 压缩状态随会话持久化（B4 约束 2：应用持有，sidecar 无状态）。
//!
//! 表 `agent_session_state`（迁移 0007）：摘要、覆盖到的消息条数、跨轮 baseline。
//! 压缩一发生就落库（pi 轮次里回调 [`crate::agent::pi`] 的 on_compaction）；
//! 轮次结束时再补写 baseline（服务商口径的上下文 token 与当时的消息条数）。

use rusqlite::Connection;

use crate::sidecar::CompactionWire;

const UPSERT: &str = "INSERT INTO agent_session_state
    (session_id, summary, covered_count, baseline_tokens, baseline_message_count, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT(session_id) DO UPDATE SET
      summary = excluded.summary,
      covered_count = excluded.covered_count,
      baseline_tokens = excluded.baseline_tokens,
      baseline_message_count = excluded.baseline_message_count,
      updated_at = excluded.updated_at";

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// 读一个会话的压缩状态（没有记录就是空状态）。
pub fn load_compaction(conn: &Connection, session_id: &str) -> CompactionWire {
    let mut stmt = match conn.prepare(
        "SELECT summary, covered_count, baseline_tokens, baseline_message_count
         FROM agent_session_state WHERE session_id = ?1",
    ) {
        Ok(stmt) => stmt,
        Err(_) => return CompactionWire::default(),
    };
    let row = stmt.query_row([session_id], |row| {
        Ok(CompactionWire {
            summary: row.get::<_, Option<String>>(0)?.filter(|s| !s.is_empty()),
            covered_count: row.get::<_, i64>(1)?.max(0) as u64,
            baseline_tokens: row.get::<_, i64>(2)?.max(0) as u64,
            baseline_message_count: row.get::<_, i64>(3)?.max(0) as u64,
        })
    });
    row.unwrap_or_default()
}

/// 压缩一发生就落库（summary + coveredCount；baseline 保持原值）。
pub fn save_compaction(conn: &Connection, session_id: &str, summary: &str, covered_count: u64) {
    let mut previous = load_compaction(conn, session_id);
    previous.summary = (!summary.is_empty()).then(|| summary.to_string());
    previous.covered_count = covered_count;
    let _ = conn.execute(
        UPSERT,
        rusqlite::params![
            session_id,
            previous.summary.clone().unwrap_or_default(),
            previous.covered_count as i64,
            previous.baseline_tokens as i64,
            previous.baseline_message_count as i64,
            now_secs()
        ],
    );
}

/// 轮次结束：补写 baseline（None 的字段保持原值）。
pub fn save_baseline(
    conn: &Connection,
    session_id: &str,
    baseline_tokens: Option<u64>,
    baseline_message_count: Option<u64>,
) {
    let mut previous = load_compaction(conn, session_id);
    if let Some(tokens) = baseline_tokens {
        previous.baseline_tokens = tokens;
    }
    if let Some(count) = baseline_message_count {
        previous.baseline_message_count = count;
    }
    let _ = conn.execute(
        UPSERT,
        rusqlite::params![
            session_id,
            previous.summary.clone().unwrap_or_default(),
            previous.covered_count as i64,
            previous.baseline_tokens as i64,
            previous.baseline_message_count as i64,
            now_secs()
        ],
    );
}

/// 清空会话时一并清掉压缩状态（历史清了，摘要与条数必然对不上）。
pub fn clear_compaction(conn: &Connection, session_id: &str) {
    let _ = conn.execute(
        "DELETE FROM agent_session_state WHERE session_id = ?1",
        [session_id],
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db() -> Connection {
        let conn = Connection::open_in_memory().expect("内存库");
        crate::db::migrations::run_migrations(&conn).expect("迁移");
        conn
    }

    #[test]
    fn load_missing_returns_default() {
        let conn = temp_db();
        assert_eq!(load_compaction(&conn, "paper-1"), CompactionWire::default());
    }

    #[test]
    fn compaction_then_baseline_roundtrip() {
        let conn = temp_db();
        save_compaction(&conn, "paper-1", "第一份摘要", 6);
        // 压缩时 baseline 保持原值（还没写）。
        assert_eq!(load_compaction(&conn, "paper-1").covered_count, 6);
        assert_eq!(load_compaction(&conn, "paper-1").baseline_tokens, 0);

        save_baseline(&conn, "paper-1", Some(4200), Some(9));
        let state = load_compaction(&conn, "paper-1");
        assert_eq!(state.summary.as_deref(), Some("第一份摘要"));
        assert_eq!(state.covered_count, 6);
        assert_eq!(state.baseline_tokens, 4200);
        assert_eq!(state.baseline_message_count, 9);

        // 下一次压缩只覆盖 summary/coveredCount。
        save_compaction(&conn, "paper-1", "第二份摘要", 9);
        let state = load_compaction(&conn, "paper-1");
        assert_eq!(state.summary.as_deref(), Some("第二份摘要"));
        assert_eq!(state.covered_count, 9);
        assert_eq!(state.baseline_tokens, 4200, "baseline 不该被压缩覆盖");

        // 会话之间互不干扰。
        assert_eq!(load_compaction(&conn, "paper-2"), CompactionWire::default());

        clear_compaction(&conn, "paper-1");
        assert_eq!(load_compaction(&conn, "paper-1"), CompactionWire::default());
    }
}
