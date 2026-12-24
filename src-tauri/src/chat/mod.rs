//! 对话会话（T6.3）：按文献与 session 保存、回看、清空。
//!
//! 消息成对写入（user 先、assistant 后）；思考内容（reasoning）单独存，
//! 与正文永不混存。上下文组装见 [`crate::llm::context`]。

use rusqlite::Connection;
use serde::Serialize;

/// 一条已保存的消息。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageRecord {
    pub id: i64,
    pub paper_id: i64,
    pub session_id: String,
    /// user / assistant
    pub role: String,
    /// 正文（Markdown）。
    pub content: String,
    /// 思考过程；无则为空串。
    pub reasoning: String,
    pub created_at: String,
}

/// 历史消息（按时间升序），供组装对话上下文。
pub fn list_messages(
    conn: &Connection,
    paper_id: i64,
    session_id: &str,
) -> Result<Vec<ChatMessageRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, paper_id, session_id, role, content, reasoning, created_at
             FROM chat_messages
             WHERE paper_id = ?1 AND session_id = ?2
             ORDER BY id",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(rusqlite::params![paper_id, session_id], row_to_record)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// 追加一条消息。
pub fn append_message(
    conn: &Connection,
    paper_id: i64,
    session_id: &str,
    role: &str,
    content: &str,
    reasoning: &str,
) -> Result<ChatMessageRecord, String> {
    conn.execute(
        "INSERT INTO chat_messages(paper_id, session_id, role, content, reasoning)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![paper_id, session_id, role, content, reasoning],
    )
    .map_err(|e| format!("保存消息失败：{e}"))?;
    fetch_last(conn).ok_or_else(|| "保存后读取失败".to_string())
}

/// 清空会话（按文献 + session）。
pub fn clear_messages(conn: &Connection, paper_id: i64, session_id: &str) -> Result<(), String> {
    conn.execute(
        "DELETE FROM chat_messages WHERE paper_id = ?1 AND session_id = ?2",
        rusqlite::params![paper_id, session_id],
    )
    .map_err(|e| format!("清空会话失败：{e}"))?;
    Ok(())
}

fn fetch_last(conn: &Connection) -> Option<ChatMessageRecord> {
    conn.query_row(
        "SELECT id, paper_id, session_id, role, content, reasoning, created_at
         FROM chat_messages WHERE id = last_insert_rowid()",
        [],
        row_to_record,
    )
    .ok()
}

fn row_to_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChatMessageRecord> {
    Ok(ChatMessageRecord {
        id: row.get(0)?,
        paper_id: row.get(1)?,
        session_id: row.get(2)?,
        role: row.get(3)?,
        content: row.get(4)?,
        reasoning: row.get(5)?,
        created_at: row.get(6)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (Connection, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = Connection::open(dir.path().join("t.db")).expect("open");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        conn.execute_batch(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (1, 'p', 'papers/a.pdf', 'h', 1);",
        )
        .expect("seed");
        (conn, dir)
    }

    #[test]
    fn messages_roundtrip_in_order_and_per_session() {
        let (conn, _dir) = setup();
        append_message(&conn, 1, "default", "user", "你好", "").expect("append user");
        append_message(&conn, 1, "default", "assistant", "pong", "想了一下").expect("append ai");

        let history = list_messages(&conn, 1, "default").expect("list");
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].role, "user");
        assert_eq!(history[0].content, "你好");
        assert_eq!(history[1].reasoning, "想了一下");
        // id 升序 = 时间顺序。
        assert!(history[0].id < history[1].id);

        // 不同 session 互不干扰。
        append_message(&conn, 1, "other", "user", "x", "").expect("append");
        assert_eq!(list_messages(&conn, 1, "other").expect("list").len(), 1);
        assert_eq!(list_messages(&conn, 1, "default").expect("list").len(), 2);

        // 不存在的文献没有消息（外键保证 paper 必须存在）。
        assert!(
            list_messages(&conn, 99, "default")
                .expect("list")
                .is_empty()
        );
    }

    #[test]
    fn clear_removes_only_that_session() {
        let (conn, _dir) = setup();
        append_message(&conn, 1, "default", "user", "a", "").expect("append");
        append_message(&conn, 1, "default", "assistant", "b", "").expect("append");
        append_message(&conn, 1, "keep", "user", "c", "").expect("append");

        clear_messages(&conn, 1, "default").expect("clear");
        assert!(list_messages(&conn, 1, "default").expect("list").is_empty());
        assert_eq!(list_messages(&conn, 1, "keep").expect("list").len(), 1);
    }

    #[test]
    fn cascade_delete_with_paper() {
        let (conn, _dir) = setup();
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        append_message(&conn, 1, "default", "user", "a", "").expect("append");
        conn.execute("DELETE FROM papers WHERE id = 1", [])
            .expect("delete");
        assert!(list_messages(&conn, 1, "default").expect("list").is_empty());
    }
}
