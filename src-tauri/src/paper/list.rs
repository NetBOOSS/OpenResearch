//! 按范围查询文献列表（T3.2）与删除文献（连同文件与备注）。

use std::path::Path;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

/// 文献列表范围：全部 / 某目录（不含子目录）/ 未分组。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind")]
pub enum PaperScope {
    #[serde(rename = "all")]
    All,
    #[serde(rename = "collection")]
    Collection { id: i64 },
    #[serde(rename = "unassigned")]
    Unassigned,
}

/// 文献列表行（前端展示用，含阅读进度百分比）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperRecord {
    pub id: i64,
    pub collection_id: Option<i64>,
    pub title: String,
    pub authors: String,
    pub year: Option<i64>,
    pub journal: String,
    pub remarks: String,
    pub file_path: String,
    pub current_page: i64,
    pub total_pages: Option<i64>,
    /// 阅读进度百分比（无页数信息时为 None）
    pub progress_percent: Option<i64>,
    pub created_at: String,
}

/// 按 id 取一份文献（不存在返回 None）。
pub fn get_paper(conn: &Connection, id: i64) -> Result<Option<PaperRecord>, String> {
    conn.query_row(
        "SELECT id, collection_id, title, authors, year, journal, remarks, file_path,
                current_page, total_pages, created_at
         FROM papers WHERE id = ?1",
        [id],
        |row: &rusqlite::Row<'_>| {
            let current_page: i64 = row.get(8)?;
            let total_pages: Option<i64> = row.get(9)?;
            Ok(PaperRecord {
                id: row.get(0)?,
                collection_id: row.get(1)?,
                title: row.get(2)?,
                authors: row.get(3)?,
                year: row.get(4)?,
                journal: row.get(5)?,
                remarks: row.get(6)?,
                file_path: row.get(7)?,
                current_page,
                total_pages,
                progress_percent: total_pages
                    .filter(|total| *total > 0)
                    .map(|total| (current_page as f64 / total as f64 * 100.0) as i64),
                created_at: row.get(10)?,
            })
        },
    )
    .map(Some)
    .or_else(|e| match e {
        rusqlite::Error::QueryReturnedNoRows => Ok(None),
        other => Err(other.to_string()),
    })
    .map_err(|e| format!("查询文献失败：{e}"))
}

/// 按范围列出文献（按添加时间倒序，id 倒序兜底）。
pub fn list_papers_by_scope(
    conn: &Connection,
    scope: &PaperScope,
) -> Result<Vec<PaperRecord>, String> {
    let (where_clause, param): (&str, Option<i64>) = match scope {
        PaperScope::All => ("", None),
        PaperScope::Collection { id } => ("WHERE collection_id = ?1", Some(*id)),
        PaperScope::Unassigned => ("WHERE collection_id IS NULL", None),
    };
    let mut stmt = conn
        .prepare(&format!(
            "SELECT id, collection_id, title, authors, year, journal, remarks, file_path,
                    current_page, total_pages, created_at
             FROM papers {where_clause}
             ORDER BY created_at DESC, id DESC"
        ))
        .map_err(|e| e.to_string())?;
    let mapper = |row: &rusqlite::Row<'_>| -> rusqlite::Result<PaperRecord> {
        let current_page: i64 = row.get(8)?;
        let total_pages: Option<i64> = row.get(9)?;
        Ok(PaperRecord {
            id: row.get(0)?,
            collection_id: row.get(1)?,
            title: row.get(2)?,
            authors: row.get(3)?,
            year: row.get(4)?,
            journal: row.get(5)?,
            remarks: row.get(6)?,
            file_path: row.get(7)?,
            current_page,
            total_pages,
            progress_percent: progress_percent(current_page, total_pages),
            created_at: row.get(10)?,
        })
    };
    let rows = match param {
        Some(id) => stmt.query_map([id], mapper).map_err(|e| e.to_string())?,
        None => stmt.query_map([], mapper).map_err(|e| e.to_string())?,
    };
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// 阅读进度百分比（0-100，向上取整；无页数或异常值为 None）。
fn progress_percent(current_page: i64, total_pages: Option<i64>) -> Option<i64> {
    let total = total_pages?;
    if total <= 0 {
        return None;
    }
    let current = current_page.clamp(1, total);
    // 向上取整：(a + b - 1) / b
    Some((current * 100 + total - 1) / total)
}

/// 删除一篇文献：先删库内 PDF 文件（不存在则跳过），再删记录
/// （notes / chat_messages 随外键级联清理）。
pub fn delete_paper_record(conn: &Connection, id: i64, library_root: &Path) -> Result<(), String> {
    let file_path: Option<String> = conn
        .query_row("SELECT file_path FROM papers WHERE id = ?1", [id], |r| {
            r.get(0)
        })
        .ok();
    let Some(file_path) = file_path else {
        return Err(format!("文献不存在：id={id}"));
    };

    let abs = library_root.join(&file_path);
    if abs.exists() {
        std::fs::remove_file(&abs).map_err(|e| format!("删除文件失败 {}: {e}", abs.display()))?;
    }

    let changed = conn
        .execute("DELETE FROM papers WHERE id = ?1", [id])
        .map_err(|e| format!("删除记录失败：{e}"))?;
    if changed == 0 {
        return Err(format!("文献不存在：id={id}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (Connection, std::path::PathBuf, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let library_root = dir.path().join("library");
        let conn = Connection::open(dir.path().join("t.db")).expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        (conn, library_root, dir)
    }

    fn seed(
        conn: &Connection,
        id: i64,
        title: &str,
        collection: Option<i64>,
        current_page: i64,
        total_pages: Option<i64>,
        created_at: &str,
    ) {
        conn.execute(
            "INSERT INTO papers(id, title, collection_id, file_path, file_hash, file_size,
                                current_page, total_pages, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?8)",
            rusqlite::params![
                id,
                title,
                collection,
                format!("papers/p{id}.pdf"),
                format!("h{id}"),
                current_page,
                total_pages,
                created_at
            ],
        )
        .expect("seed");
    }

    #[test]
    fn scope_filters_all_collection_and_unassigned() {
        let (conn, _root, _dir) = setup();
        conn.execute_batch(
            "INSERT INTO collections(id, name) VALUES (1, 'C1'); INSERT INTO collections(id, name) VALUES (2, 'C2');",
        )
        .expect("collections");
        seed(&conn, 1, "a", Some(1), 1, None, "2026-01-01 10:00:00");
        seed(&conn, 2, "b", Some(2), 3, Some(10), "2026-01-02 10:00:00");
        seed(&conn, 3, "c", None, 5, Some(10), "2026-01-03 10:00:00");

        let all = list_papers_by_scope(&conn, &PaperScope::All).expect("all");
        assert_eq!(
            all.iter().map(|p| p.title.as_str()).collect::<Vec<_>>(),
            ["c", "b", "a"]
        );

        let c1 = list_papers_by_scope(&conn, &PaperScope::Collection { id: 1 }).expect("c1");
        assert_eq!(
            c1.iter().map(|p| p.title.as_str()).collect::<Vec<_>>(),
            ["a"]
        );

        let unassigned = list_papers_by_scope(&conn, &PaperScope::Unassigned).expect("unassigned");
        assert_eq!(
            unassigned
                .iter()
                .map(|p| p.title.as_str())
                .collect::<Vec<_>>(),
            ["c"]
        );
    }

    #[test]
    fn progress_percent_computed_and_clamped() {
        let (conn, _root, _dir) = setup();
        seed(&conn, 1, "a", None, 3, Some(10), "2026-01-01 10:00:00"); // 30%
        seed(&conn, 2, "b", None, 99, Some(10), "2026-01-02 10:00:00"); // clamp -> 100%
        seed(&conn, 3, "c", None, 1, None, "2026-01-03 10:00:00"); // 无页数
        seed(&conn, 4, "d", None, 1, Some(3), "2026-01-04 10:00:00"); // div_ceil -> 34%

        let papers = list_papers_by_scope(&conn, &PaperScope::All).expect("list");
        let by_title = |t: &str| papers.iter().find(|p| p.title == t).cloned().unwrap();
        assert_eq!(by_title("a").progress_percent, Some(30));
        assert_eq!(by_title("b").progress_percent, Some(100));
        assert_eq!(by_title("c").progress_percent, None);
        assert_eq!(by_title("d").progress_percent, Some(34));
    }

    #[test]
    fn delete_paper_removes_file_records_and_notes() {
        let (conn, root, _dir) = setup();
        let papers_dir = crate::storage::papers_dir(&root);
        std::fs::create_dir_all(&papers_dir).expect("mkdir");
        seed(&conn, 1, "a", None, 1, None, "2026-01-01 10:00:00");
        seed(&conn, 2, "keep", None, 1, None, "2026-01-02 10:00:00");
        std::fs::write(papers_dir.join("p1.pdf"), b"%PDF-1").expect("write");
        std::fs::write(papers_dir.join("p2.pdf"), b"%PDF-2").expect("write");
        conn.execute(
            "INSERT INTO notes(paper_id, page, content) VALUES (1, 1, 'note')",
            [],
        )
        .expect("note");

        delete_paper_record(&conn, 1, &root).expect("delete");

        let left: Vec<String> = conn
            .prepare("SELECT title FROM papers")
            .expect("p")
            .query_map([], |r| r.get(0))
            .expect("q")
            .map(|r| r.expect("r"))
            .collect();
        assert_eq!(left, vec!["keep"]);
        let notes: i64 = conn
            .query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))
            .expect("n");
        assert_eq!(notes, 0);
        let files: Vec<String> = std::fs::read_dir(&papers_dir)
            .expect("read")
            .map(|e| e.expect("e").file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(files, vec!["p2.pdf"]);
    }

    #[test]
    fn delete_missing_paper_errors_and_missing_file_is_tolerated() {
        let (conn, root, _dir) = setup();
        assert!(delete_paper_record(&conn, 42, &root).is_err());

        // 记录在但文件已丢失：仍然删掉记录，不因缺文件报错。
        seed(&conn, 1, "a", None, 1, None, "2026-01-01 10:00:00");
        delete_paper_record(&conn, 1, &root).expect("delete without file");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM papers", [], |r| r.get(0))
            .expect("c");
        assert_eq!(count, 0);
    }
}
