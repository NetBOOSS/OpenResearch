//! 文献在目录间的移动（T3.3：一篇文献同一时间只属于一个目录）。

use rusqlite::Connection;

/// 把文献移动到目标目录（None = 移出目录，变为未分组）。
pub fn move_paper_record(
    conn: &Connection,
    paper_id: i64,
    target_collection: Option<i64>,
) -> Result<(), String> {
    if let Some(target) = target_collection {
        let exists = conn
            .query_row("SELECT id FROM collections WHERE id = ?1", [target], |r| {
                r.get::<_, i64>(0)
            })
            .is_ok();
        if !exists {
            return Err(format!("目标目录不存在：id={target}"));
        }
    }
    let changed = conn
        .execute(
            "UPDATE papers SET collection_id = ?1, updated_at = datetime('now') WHERE id = ?2",
            rusqlite::params![target_collection, paper_id],
        )
        .map_err(|e| format!("移动失败：{e}"))?;
    if changed == 0 {
        return Err(format!("文献不存在：id={paper_id}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (Connection, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = Connection::open(dir.path().join("t.db")).expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        (conn, dir)
    }

    fn collection_of(conn: &Connection, paper_id: i64) -> Option<i64> {
        conn.query_row(
            "SELECT collection_id FROM papers WHERE id = ?1",
            [paper_id],
            |r| r.get(0),
        )
        .expect("query")
    }

    #[test]
    fn moves_between_collections_and_back_to_unassigned() {
        let (conn, _dir) = setup();
        conn.execute_batch(
            "INSERT INTO collections(id, name) VALUES (1, 'C1'); INSERT INTO collections(id, name) VALUES (2, 'C2');
             INSERT INTO papers(id, title, file_path, file_hash, file_size) VALUES (7, 'p', 'papers/p.pdf', 'h', 1);",
        )
        .expect("seed");

        move_paper_record(&conn, 7, Some(1)).expect("move to C1");
        assert_eq!(collection_of(&conn, 7), Some(1));

        move_paper_record(&conn, 7, Some(2)).expect("move to C2");
        assert_eq!(collection_of(&conn, 7), Some(2));

        move_paper_record(&conn, 7, None).expect("move to unassigned");
        assert_eq!(collection_of(&conn, 7), None);
    }

    #[test]
    fn missing_paper_or_target_is_an_error() {
        let (conn, _dir) = setup();
        conn.execute_batch(
            "INSERT INTO collections(id, name) VALUES (1, 'C1');
             INSERT INTO papers(id, title, file_path, file_hash, file_size) VALUES (7, 'p', 'papers/p.pdf', 'h', 1);",
        )
        .expect("seed");

        assert!(move_paper_record(&conn, 999, Some(1)).is_err());
        assert!(move_paper_record(&conn, 7, Some(404)).is_err());
        // 失败的移动不改变归属。
        assert_eq!(collection_of(&conn, 7), None);
    }
}
