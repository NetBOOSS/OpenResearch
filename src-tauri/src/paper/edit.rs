//! 文献元数据编辑（T2.5 编辑表单的后端逻辑）。

use rusqlite::Connection;

/// 更新文献元数据。标题不允许为空（前置拦截），文献必须存在。
pub fn update_paper_record(
    conn: &Connection,
    id: i64,
    title: &str,
    authors: &str,
    year: Option<i64>,
    journal: &str,
    remarks: &str,
) -> Result<(), String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("标题不能为空".to_string());
    }
    let changed = conn
        .execute(
            "UPDATE papers
             SET title = ?1, authors = ?2, year = ?3, journal = ?4, remarks = ?5,
                 updated_at = datetime('now')
             WHERE id = ?6",
            rusqlite::params![
                title,
                authors.trim(),
                year,
                journal.trim(),
                remarks.trim(),
                id
            ],
        )
        .map_err(|e| format!("更新失败：{e}"))?;
    if changed == 0 {
        return Err(format!("文献不存在：id={id}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn migrated_conn() -> (Connection, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = Connection::open(dir.path().join("t.db")).expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        conn.execute(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size) VALUES (1, '旧标题', 'papers/a.pdf', 'h1', 1)",
            [],
        )
        .expect("seed");
        (conn, dir)
    }

    #[test]
    fn empty_title_is_rejected() {
        let (conn, _dir) = migrated_conn();
        let err = update_paper_record(&conn, 1, "   ", "", None, "", "").unwrap_err();
        assert!(err.contains("标题不能为空"));

        let title: String = conn
            .query_row("SELECT title FROM papers WHERE id = 1", [], |r| r.get(0))
            .expect("query");
        assert_eq!(title, "旧标题", "rejected edit must not touch the record");
    }

    #[test]
    fn update_writes_all_fields_and_trims() {
        let (conn, _dir) = migrated_conn();
        update_paper_record(
            &conn,
            1,
            "  新标题  ",
            " A ",
            Some(2024),
            " Nature ",
            " 重要文献 ",
        )
        .expect("update");

        let (title, authors, year, journal, remarks): (
            String,
            String,
            Option<i64>,
            String,
            String,
        ) = conn
            .query_row(
                "SELECT title, authors, year, journal, remarks FROM papers WHERE id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .expect("query");
        assert_eq!(title, "新标题");
        assert_eq!(authors, "A");
        assert_eq!(year, Some(2024));
        assert_eq!(journal, "Nature");
        assert_eq!(remarks, "重要文献");
    }

    #[test]
    fn unknown_paper_is_an_error() {
        let (conn, _dir) = migrated_conn();
        let err = update_paper_record(&conn, 999, "x", "", None, "", "").unwrap_err();
        assert!(err.contains("文献不存在"));
    }
}
