//! 存储约定：库根目录 + `papers/` 子目录。
//!
//! - 库根目录默认取应用数据目录（由 Tauri 侧提供），可通过
//!   settings 表 `library_root` 键覆盖（设置页在 M4 实现）。
//! - 所有 PDF 一律存在 `<库根>/papers/` 下，数据库里只存相对路径，
//!   因此迁移库目录时不需要改任何文献记录。

use std::path::{Path, PathBuf};

use rusqlite::{Connection, OptionalExtension};

/// PDF 统一存放的子目录名。
pub const PAPERS_SUBDIR: &str = "papers";

/// settings 表中覆盖库根目录的键名。
pub const SETTING_LIBRARY_ROOT: &str = "library_root";

/// 解析当前库根目录：settings 里有 `library_root` 用之，否则用默认值。
pub fn resolve_library_root(
    conn: &Connection,
    default_root: &Path,
) -> Result<PathBuf, rusqlite::Error> {
    let override_value = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            [SETTING_LIBRARY_ROOT],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    Ok(override_value
        .map(PathBuf::from)
        .unwrap_or_else(|| default_root.to_path_buf()))
}

/// 写入库根目录覆盖值（settings upsert）。
pub fn set_library_root(conn: &Connection, root: &Path) -> Result<(), rusqlite::Error> {
    conn.execute(
        "INSERT INTO settings(key, value, updated_at)
         VALUES (?1, ?2, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        [SETTING_LIBRARY_ROOT, &root.to_string_lossy()],
    )?;
    Ok(())
}

/// 库根目录下的 PDF 子目录。
pub fn papers_dir(root: &Path) -> PathBuf {
    root.join(PAPERS_SUBDIR)
}

/// 确保库根目录与 papers/ 子目录存在，缺失则逐级自动创建。
pub fn ensure_library_dirs(root: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(papers_dir(root))
}

/// 解析库根目录并确保目录结构就绪（导入/打开库之前调用）。
pub fn prepare_library(
    conn: &Connection,
    default_root: &Path,
) -> Result<PathBuf, LibraryPathError> {
    let root = resolve_library_root(conn, default_root)?;
    ensure_library_dirs(&root)?;
    Ok(root)
}

/// 库路径相关错误：设置读写或目录创建失败。
#[derive(Debug)]
pub enum LibraryPathError {
    Db(rusqlite::Error),
    Io(std::io::Error),
}

impl From<rusqlite::Error> for LibraryPathError {
    fn from(e: rusqlite::Error) -> Self {
        Self::Db(e)
    }
}

impl From<std::io::Error> for LibraryPathError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}

impl std::fmt::Display for LibraryPathError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Db(e) => write!(f, "数据库错误：{e}"),
            Self::Io(e) => write!(f, "目录创建失败：{e}"),
        }
    }
}

impl std::error::Error for LibraryPathError {}

#[cfg(test)]
mod tests {
    use super::*;

    fn migrated_conn(dir: &Path) -> Connection {
        let conn = Connection::open(dir.join("library.db")).expect("open");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        conn
    }

    #[test]
    fn resolves_to_default_root_when_setting_absent() {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = migrated_conn(dir.path());
        let default = dir.path().join("default-library");

        let root = resolve_library_root(&conn, &default).expect("resolve");
        assert_eq!(root, default);
    }

    #[test]
    fn resolves_to_override_from_settings() {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = migrated_conn(dir.path());
        let default = dir.path().join("default-library");
        let custom = dir.path().join("custom").join("library");

        set_library_root(&conn, &custom).expect("set");
        let root = resolve_library_root(&conn, &default).expect("resolve");
        assert_eq!(root, custom);
    }

    #[test]
    fn papers_dir_is_root_plus_papers_subdir() {
        let root = Path::new("/tmp/any-root");
        assert_eq!(papers_dir(root), PathBuf::from("/tmp/any-root/papers"));
    }

    #[test]
    fn ensure_creates_missing_dirs_recursively() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("a").join("library-root");

        ensure_library_dirs(&root).expect("ensure");
        assert!(root.is_dir());
        assert!(papers_dir(&root).is_dir());

        // 幂等：再跑一遍不报错。
        ensure_library_dirs(&root).expect("ensure again");
    }

    #[test]
    fn prepare_library_resolves_and_creates() {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = migrated_conn(dir.path());
        let default = dir.path().join("deep").join("nested").join("library");

        let root = prepare_library(&conn, &default).expect("prepare");
        assert_eq!(root, default);
        assert!(papers_dir(&root).is_dir());

        // 设置覆盖后 prepare 用新根目录。
        let custom = dir.path().join("custom-library");
        set_library_root(&conn, &custom).expect("set");
        let root = prepare_library(&conn, &default).expect("prepare");
        assert_eq!(root, custom);
        assert!(papers_dir(&custom).is_dir());
    }
}
