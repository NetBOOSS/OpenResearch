//! Schema 迁移。新增迁移时在 [`MIGRATIONS`] 末尾追加 `(版本号, SQL)`，
//! 版本号严格递增且不改动历史条目，保证已建库平滑升级。

use rusqlite::Connection;

/// 已固化的迁移列表：`(版本号, SQL 批)`。
pub const MIGRATIONS: &[(i64, &str)] = &[
    (1, include_str!("migrations/0001_init.sql")),
    (2, include_str!("migrations/0002_model_providers.sql")),
    (3, include_str!("migrations/0003_m5_ai.sql")),
];

/// 把所有未应用的迁移依次应用到数据库。重复调用是幂等的。
pub fn run_migrations(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
             version INTEGER PRIMARY KEY,
             applied_at TEXT NOT NULL DEFAULT (datetime('now'))
         );",
    )?;

    let applied: Vec<i64> = {
        let mut stmt = conn.prepare("SELECT version FROM schema_migrations")?;
        let rows = stmt.query_map([], |row| row.get(0))?;
        rows.collect::<Result<Vec<i64>, _>>()?
    };

    for &(version, sql) in MIGRATIONS {
        if applied.contains(&version) {
            continue;
        }
        // Mutex<Connection> 场景拿不到 &mut，用 unchecked_transaction（语义同事务）。
        let tx = conn.unchecked_transaction()?;
        tx.execute_batch(sql)?;
        tx.execute(
            "INSERT INTO schema_migrations(version) VALUES (?1)",
            [version],
        )?;
        tx.commit()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// 每个测试独立的临时库文件路径。
    fn temp_db() -> PathBuf {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("test.db");
        // tempdir 在闭包返回后被清理，这里保留到进程退出即可（测试文件极小）。
        std::mem::forget(dir);
        path
    }

    fn table_names(conn: &Connection) -> Vec<String> {
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            .expect("prepare");
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .expect("query");
        rows.map(|r| r.expect("row")).collect()
    }

    #[test]
    fn migrations_are_idempotent_and_create_all_tables() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");

        run_migrations(&conn).expect("first run");
        run_migrations(&conn).expect("second run must not error");

        let tables = table_names(&conn);
        for expected in [
            "collections",
            "papers",
            "notes",
            "chat_messages",
            "settings",
            "schema_migrations",
        ] {
            assert!(
                tables.iter().any(|t| t == expected),
                "missing table {expected}"
            );
        }
    }

    #[test]
    fn migrations_record_version_once() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");

        run_migrations(&conn).expect("first run");
        run_migrations(&conn).expect("second run");

        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM schema_migrations WHERE version = 1",
                [],
                |r| r.get(0),
            )
            .expect("query");
        assert_eq!(count, 1, "version 1 should be recorded exactly once");
    }

    #[test]
    fn papers_table_has_required_columns() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");
        run_migrations(&conn).expect("run");

        let mut stmt = conn.prepare("PRAGMA table_info(papers)").expect("prepare");
        let columns: Vec<String> = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .expect("query")
            .map(|r| r.expect("row"))
            .collect();

        for expected in [
            "id",
            "collection_id",
            "title",
            "authors",
            "year",
            "journal",
            "remarks",
            "file_path",
            "file_hash",
            "file_size",
            "current_page",
            "total_pages",
            "created_at",
            "updated_at",
        ] {
            assert!(
                columns.iter().any(|c| c == expected),
                "papers missing column {expected}"
            );
        }
    }

    #[test]
    fn foreign_key_cascade_on_papers_deletes_notes() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        run_migrations(&conn).expect("run");

        conn.execute_batch(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
                 VALUES (1, 't', 'papers/a.pdf', 'hash-a', 1);
             INSERT INTO notes(paper_id, page, content) VALUES (1, 1, 'note');
             DELETE FROM papers WHERE id = 1;",
        )
        .expect("seed");

        let notes_left: i64 = conn
            .query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))
            .expect("query");
        assert_eq!(
            notes_left, 0,
            "notes should cascade-delete with their paper"
        );
    }
}
