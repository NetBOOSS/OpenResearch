//! 读取库内 PDF 字节（T4.1，供前端 pdf.js 渲染）。

use std::path::Path;

use rusqlite::Connection;

/// 读取一篇文献的 PDF 全部字节。路径必须在库根目录内（防越界读取）。
pub fn read_paper_bytes(
    conn: &Connection,
    library_root: &Path,
    paper_id: i64,
) -> Result<Vec<u8>, String> {
    std::fs::read(paper_file_path(conn, library_root, paper_id)?)
        .map_err(|e| format!("读取失败：{e}"))
}

/// 读取一篇文献的 PDF 路径（供 MinerU worker 直接解析）。
pub fn paper_file_path(
    conn: &Connection,
    library_root: &Path,
    paper_id: i64,
) -> Result<std::path::PathBuf, String> {
    let relative: Option<String> = conn
        .query_row(
            "SELECT file_path FROM papers WHERE id = ?1",
            [paper_id],
            |r| r.get(0),
        )
        .ok();
    let Some(relative) = relative else {
        return Err(format!("文献不存在：id={paper_id}"));
    };

    let absolute = library_root.join(&relative);
    let canonical = absolute
        .canonicalize()
        .map_err(|e| format!("文件不存在 {}: {e}", absolute.display()))?;
    let root_canonical = library_root
        .canonicalize()
        .map_err(|e| format!("库根目录不可用：{e}"))?;
    if !canonical.starts_with(&root_canonical) {
        return Err(format!("路径越界（不在库根目录内）：{relative}"));
    }
    Ok(canonical)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (Connection, std::path::PathBuf, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let library_root = dir.path().join("library");
        std::fs::create_dir_all(crate::storage::papers_dir(&library_root)).expect("mkdir");
        let conn = Connection::open(dir.path().join("t.db")).expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        (conn, library_root, dir)
    }

    fn seed(conn: &Connection, id: i64, file_path: &str) {
        conn.execute(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (?1, 't', ?2, ?3, 1)",
            rusqlite::params![id, file_path, format!("h{id}")],
        )
        .expect("seed");
    }

    #[test]
    fn reads_bytes_for_library_file() {
        let (conn, root, _dir) = setup();
        std::fs::write(
            crate::storage::papers_dir(&root).join("a.pdf"),
            b"%PDF-bytes",
        )
        .expect("write");
        seed(&conn, 1, "papers/a.pdf");

        let bytes = read_paper_bytes(&conn, &root, 1).expect("read");
        assert_eq!(bytes, b"%PDF-bytes");
    }

    #[test]
    fn missing_paper_or_file_is_an_error() {
        let (conn, root, _dir) = setup();
        assert!(read_paper_bytes(&conn, &root, 42).is_err());

        seed(&conn, 1, "papers/ghost.pdf");
        assert!(read_paper_bytes(&conn, &root, 1).is_err());
    }

    #[test]
    fn path_escape_outside_library_root_is_rejected() {
        let (conn, root, dir) = setup();
        // 库外的真实文件（目录存在，canonicalize 能过）。
        let outside = dir.path().join("outside.pdf");
        std::fs::write(&outside, b"secret").expect("write");
        seed(&conn, 1, "../outside.pdf");

        let err = read_paper_bytes(&conn, &root, 1).unwrap_err();
        assert!(err.contains("越界"), "err = {err}");
    }
}
