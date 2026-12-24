//! 阅读进度保存（T4.4：前端防抖后调用，重开恢复位置）。

use rusqlite::Connection;

/// 更新当前阅读页。钳制到 [1, total_pages]（无页数信息时仅保证 >= 1）。
pub fn update_reading_progress(
    conn: &Connection,
    paper_id: i64,
    current_page: i64,
) -> Result<(), String> {
    let total: Option<i64> = conn
        .query_row(
            "SELECT total_pages FROM papers WHERE id = ?1",
            [paper_id],
            |r| r.get(0),
        )
        .map_err(|_| format!("文献不存在：id={paper_id}"))?;
    let clamped = match total {
        Some(total) if total > 0 => current_page.clamp(1, total),
        _ => current_page.max(1),
    };
    let changed = conn
        .execute(
            "UPDATE papers SET current_page = ?1, updated_at = datetime('now') WHERE id = ?2",
            rusqlite::params![clamped, paper_id],
        )
        .map_err(|e| format!("保存进度失败：{e}"))?;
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
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        (conn, dir)
    }

    fn seed(conn: &Connection, id: i64, total_pages: Option<i64>) {
        conn.execute(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size, total_pages)
             VALUES (?1, 't', 'papers/a.pdf', ?2, 1, ?3)",
            rusqlite::params![id, format!("h{id}"), total_pages],
        )
        .expect("seed");
    }

    #[test]
    fn saves_and_clamps_page() {
        let (conn, _dir) = setup();
        seed(&conn, 1, Some(10));

        update_reading_progress(&conn, 1, 5).expect("save");
        let page: i64 = conn
            .query_row("SELECT current_page FROM papers WHERE id = 1", [], |r| {
                r.get(0)
            })
            .expect("q");
        assert_eq!(page, 5);

        update_reading_progress(&conn, 1, 99).expect("clamp high");
        let page: i64 = conn
            .query_row("SELECT current_page FROM papers WHERE id = 1", [], |r| {
                r.get(0)
            })
            .expect("q");
        assert_eq!(page, 10);

        update_reading_progress(&conn, 1, -3).expect("clamp low");
        let page: i64 = conn
            .query_row("SELECT current_page FROM papers WHERE id = 1", [], |r| {
                r.get(0)
            })
            .expect("q");
        assert_eq!(page, 1);
    }

    #[test]
    fn without_total_pages_only_enforces_minimum() {
        let (conn, _dir) = setup();
        seed(&conn, 1, None);
        update_reading_progress(&conn, 1, 42).expect("save");
        let page: i64 = conn
            .query_row("SELECT current_page FROM papers WHERE id = 1", [], |r| {
                r.get(0)
            })
            .expect("q");
        assert_eq!(page, 42);
    }

    #[test]
    fn missing_paper_is_an_error() {
        let (conn, _dir) = setup();
        assert!(update_reading_progress(&conn, 404, 1).is_err());
    }
}
