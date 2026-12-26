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

// ---------- 应用数据目录的一次性搬迁（三期 R3/T2）----------

/// 库文件名（lib.rs 打开的就是它）。
pub const LIBRARY_DB_FILENAME: &str = "library.db";

/// 旧 identifier（以 `.app` 结尾）时代的数据目录名。应用数据目录跟着 identifier 走，
/// 换成规范反向域名后，老数据不搬过来就等于换了一个应用。
pub const LEGACY_APP_DATA_DIRNAME: &str = "com.paperreader.app";

/// 旧目录里的运行痕迹不搬：日志与工具桥的运行时文件 / socket 属于旧实例，新实例会自己建。
fn is_runtime_artifact(name: &str) -> bool {
    name == "logs" || name == "bridge.runtime" || name.ends_with(".sock")
}

/// 库文件本体与它的日志 / WAL 旁车文件不逐字节拷：库走 SQLite 的备份接口
/// （见 [`snapshot_database`]），旁车文件属于旧实例的那份库。
fn is_database_file(name: &str) -> bool {
    name == LIBRARY_DB_FILENAME || name.starts_with("library.db-")
}

/**
 * 把旧 identifier 目录里的应用数据搬到新目录（幂等，启动时在打开数据库之前调一次）。
 *
 * 只在新目录还没有 library.db（新装的实例）、而旧目录有（owner 用过旧版本）时才搬：
 * 库、文献、译文、会话、设置都在应用数据目录里，不搬的话首次启动是一个空应用。
 * 旧目录原样留着不删（相当于留了一份备份，退回旧版本时数据还在）。搬完对新库做一次完整性
 * 快查，搬出坏库宁可删掉从零开始，也不在启动路径上炸。返回「搬了没有」；失败一律不致命
 * （返回 false，让应用照常以空库启动）。
 */
pub fn migrate_legacy_app_data(new_dir: &Path) -> bool {
    let Some(legacy_dir) = new_dir
        .parent()
        .map(|parent| parent.join(LEGACY_APP_DATA_DIRNAME))
    else {
        return false;
    };
    let legacy_db = legacy_dir.join(LIBRARY_DB_FILENAME);
    let new_db = new_dir.join(LIBRARY_DB_FILENAME);
    if !legacy_db.is_file() || new_db.exists() {
        return false;
    }
    if copy_data_dir(&legacy_dir, new_dir).is_err() {
        return false;
    }
    if snapshot_database(&legacy_db, &new_db).is_err() || !quick_check_ok(&new_db) {
        let _ = std::fs::remove_file(&new_db);
        return false;
    }
    true
}

/** 递归搬目录（跳过运行痕迹与库文件；库由 [`snapshot_database`] 单独搬）。 */
fn copy_data_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_string();
        if is_runtime_artifact(&name) || is_database_file(&name) {
            continue;
        }
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_data_dir(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/**
 * 给旧库拍一份一致的快照，写到新位置。走 SQLite 自己的备份接口而不是逐字节拷文件：
 * 旧实例还开着（甚至在写）的时候，拷文件可能拍到半个事务，备份接口拿到的是某一刻的完整库。
 *
 * 源库先按读写打开：旧实例崩溃时会留下没回滚的日志文件，只读连接读不了这样的库；
 * 旧目录本身不可写时退回只读。旧实例正开着写事务时，拍快照会等它提交
 * （rusqlite 打开连接时默认带 5 秒的 busy timeout）。
 */
fn snapshot_database(from: &Path, to: &Path) -> rusqlite::Result<()> {
    let flags = rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let source =
        Connection::open_with_flags(from, flags | rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)
            .or_else(|_| {
                Connection::open_with_flags(
                    from,
                    flags | rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
                )
            })?;
    source.backup(
        rusqlite::MAIN_DB,
        to,
        Option::<fn(rusqlite::backup::Progress)>::None,
    )
}

/** 搬完的库能打开、能过 `PRAGMA quick_check`。 */
fn quick_check_ok(path: &Path) -> bool {
    let connection = Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    );
    let Ok(connection) = connection else {
        return false;
    };
    connection
        .query_row("PRAGMA quick_check", [], |row| row.get::<_, String>(0))
        .map(|result| result == "ok")
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 旧目录的名字在这里写死：搬迁认的就是这个名字（旧 identifier），不跟着生产代码的常量走。
    const LEGACY_DIR: &str = "com.paperreader.app";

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

    // ---------- 应用数据目录搬迁（三期 R3/T2） ----------

    fn write_legacy_dir(dir: &Path, with_db: bool) -> Connection {
        let legacy = dir.join(LEGACY_DIR);
        std::fs::create_dir_all(legacy.join("library").join("papers")).expect("legacy dirs");
        std::fs::create_dir_all(legacy.join("logs")).expect("logs");
        std::fs::write(legacy.join("bridge.sock"), b"socket").expect("sock");
        std::fs::write(
            legacy.join("library").join("papers").join("a.pdf"),
            b"%PDF-1.4 test",
        )
        .expect("pdf");
        let conn = Connection::open(legacy.join("library.db")).expect("open legacy db");
        if with_db {
            crate::db::migrations::run_migrations(&conn).expect("migrate");
            conn.execute(
                "INSERT INTO settings(key, value, updated_at) VALUES ('library_root', '/old/root', datetime('now'))",
                [],
            )
            .expect("seed setting");
        }
        conn
    }

    #[test]
    fn moves_legacy_data_when_new_dir_is_empty() {
        let dir = tempfile::tempdir().expect("tempdir");
        {
            let _conn = write_legacy_dir(dir.path(), true);
        } // 连接先关掉，模拟旧实例已退出。
        let new_dir = dir.path().join("com.netboss.paper-reader");
        std::fs::create_dir_all(&new_dir).expect("new dir");

        assert!(migrate_legacy_app_data(&new_dir));

        // 库搬过来了（设置行还在），PDF 也在；日志与 socket 是运行痕迹，没搬。
        let conn = Connection::open(new_dir.join("library.db")).expect("open moved db");
        let root: String = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'library_root'",
                [],
                |row| row.get(0),
            )
            .expect("read setting");
        assert_eq!(root, "/old/root");
        drop(conn);
        assert!(
            new_dir
                .join("library")
                .join("papers")
                .join("a.pdf")
                .is_file()
        );
        assert!(!new_dir.join("logs").exists());
        assert!(!new_dir.join("bridge.sock").exists());

        // 幂等：新目录有库了，再跑一遍不动。
        assert!(!migrate_legacy_app_data(&new_dir));
    }

    #[test]
    fn skips_when_new_dir_already_has_a_library() {
        let dir = tempfile::tempdir().expect("tempdir");
        {
            let _conn = write_legacy_dir(dir.path(), true);
        }
        let new_dir = dir.path().join("com.netboss.paper-reader");
        std::fs::create_dir_all(&new_dir).expect("new dir");
        std::fs::write(new_dir.join("library.db"), []).expect("existing empty db is a file");

        assert!(!migrate_legacy_app_data(&new_dir));
        // 旧目录原样留着。
        assert!(dir.path().join(LEGACY_DIR).join("library.db").is_file());
    }

    #[test]
    fn skips_when_there_is_no_legacy_dir() {
        let dir = tempfile::tempdir().expect("tempdir");
        let new_dir = dir.path().join("com.netboss.paper-reader");
        std::fs::create_dir_all(&new_dir).expect("new dir");
        assert!(!migrate_legacy_app_data(&new_dir));
        assert!(!new_dir.join("library.db").exists());
    }

    #[test]
    fn removes_a_broken_copied_library_instead_of_starting_with_it() {
        let dir = tempfile::tempdir().expect("tempdir");
        // 旧目录里放一个不是 SQLite 的 library.db：搬出来也过不了快查。
        write_legacy_dir(dir.path(), false);
        std::fs::write(
            dir.path().join(LEGACY_DIR).join("library.db"),
            b"definitely not a sqlite database, just garbage bytes ......",
        )
        .expect("garbage db");
        let new_dir = dir.path().join("com.netboss.paper-reader");
        std::fs::create_dir_all(&new_dir).expect("new dir");

        assert!(!migrate_legacy_app_data(&new_dir));
        assert!(!new_dir.join("library.db").exists());
        // PDF 之类的非库文件搬不回退（它们无害），库文件没了，应用从空库开始。
        assert!(
            new_dir
                .join("library")
                .join("papers")
                .join("a.pdf")
                .is_file()
        );
    }

    #[test]
    fn removes_a_library_that_is_corrupt_inside_even_though_it_snapshots() {
        let dir = tempfile::tempdir().expect("tempdir");
        let legacy_db = dir.path().join(LEGACY_DIR).join("library.db");
        {
            let _conn = write_legacy_dir(dir.path(), true);
        }
        // 库头是好的、中间一页坏了：备份接口照样把坏页原样搬过来，靠快查兜住。
        let mut bytes = std::fs::read(&legacy_db).expect("read db");
        let page_size = u16::from_be_bytes([bytes[16], bytes[17]]) as usize;
        let page_size = if page_size == 1 { 65_536 } else { page_size };
        assert!(
            bytes.len() >= 2 * page_size,
            "库至少要有两页才谈得上改坏中间一页"
        );
        bytes[page_size..2 * page_size].fill(0xff);
        std::fs::write(&legacy_db, &bytes).expect("corrupt page 2");
        let new_dir = dir.path().join("com.netboss.paper-reader");
        std::fs::create_dir_all(&new_dir).expect("new dir");

        assert!(!migrate_legacy_app_data(&new_dir));
        assert!(!new_dir.join("library.db").exists());
    }

    #[test]
    fn does_not_touch_the_new_dir_when_the_old_one_has_no_library() {
        let dir = tempfile::tempdir().expect("tempdir");
        {
            let _conn = write_legacy_dir(dir.path(), false);
        }
        // write_legacy_dir 顺手建了个空库文件；这里要的是「旧目录里根本没有库」。
        std::fs::remove_file(dir.path().join(LEGACY_DIR).join("library.db")).expect("remove db");
        let new_dir = dir.path().join("com.netboss.paper-reader");
        std::fs::create_dir_all(&new_dir).expect("new dir");

        assert!(!migrate_legacy_app_data(&new_dir));
        // 旧目录里没有库就不算「owner 用过旧版本」：别的文件也不搬过去。
        assert!(!new_dir.join("library").exists());
    }

    #[test]
    fn gives_up_without_a_database_when_other_files_cannot_be_copied() {
        let dir = tempfile::tempdir().expect("tempdir");
        {
            let _conn = write_legacy_dir(dir.path(), true);
        }
        let new_dir = dir.path().join("com.netboss.paper-reader");
        std::fs::create_dir_all(&new_dir).expect("new dir");
        // 新目录里「library」被一个普通文件占着，PDF 目录建不出来。
        std::fs::write(new_dir.join("library"), b"not a directory").expect("blocker");

        assert!(!migrate_legacy_app_data(&new_dir));
        assert!(!new_dir.join("library.db").exists());
    }

    #[test]
    fn file_copy_step_takes_pdfs_but_not_the_library_its_sidecars_or_runtime_traces() {
        let dir = tempfile::tempdir().expect("tempdir");
        let legacy = dir.path().join(LEGACY_DIR);
        {
            let _conn = write_legacy_dir(dir.path(), true);
        }
        // 库的旁车文件（旧实例崩溃 / 还开着时留下的）与工具桥的运行时文件。
        for name in [
            "library.db-journal",
            "library.db-wal",
            "library.db-shm",
            "bridge.runtime",
        ] {
            std::fs::write(legacy.join(name), b"stale").expect("sidecar");
        }
        std::fs::create_dir_all(legacy.join("library").join("notes")).expect("nested dir");
        std::fs::write(legacy.join("library").join("notes").join("n.json"), b"{}")
            .expect("nested file");
        let copied = dir.path().join("copied");

        copy_data_dir(&legacy, &copied).expect("copy");

        // PDF 与更深一层的文件都搬；库本体、它的旁车文件、日志与运行痕迹都不搬。
        assert!(
            copied
                .join("library")
                .join("papers")
                .join("a.pdf")
                .is_file()
        );
        assert!(
            copied
                .join("library")
                .join("notes")
                .join("n.json")
                .is_file()
        );
        let mut names: Vec<String> = std::fs::read_dir(&copied)
            .expect("list copied")
            .map(|entry| {
                entry
                    .expect("entry")
                    .file_name()
                    .to_string_lossy()
                    .to_string()
            })
            .collect();
        names.sort();
        assert_eq!(names, ["library"]);
    }

    #[test]
    fn waits_for_the_old_instance_to_finish_writing_before_snapshotting() {
        let dir = tempfile::tempdir().expect("tempdir");
        let legacy_db = dir.path().join(LEGACY_DIR).join("library.db");
        {
            let conn = write_legacy_dir(dir.path(), false);
            conn.execute_batch(
                "CREATE TABLE probe(x TEXT); INSERT INTO probe VALUES('committed');",
            )
            .expect("seed probe");
        }
        let new_dir = dir.path().join("com.netboss.paper-reader");
        std::fs::create_dir_all(&new_dir).expect("new dir");

        // 旧实例正开着一个写事务（独占锁）：拍快照要等它提交，而不是拍到一半或者放弃。
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let writer_db = legacy_db.clone();
        let writer = std::thread::spawn(move || {
            let conn = Connection::open(&writer_db).expect("open writer");
            conn.execute_batch(
                "BEGIN EXCLUSIVE; INSERT INTO probe VALUES ('committed while moving');",
            )
            .expect("take the write lock");
            ready_tx.send(()).expect("signal");
            std::thread::sleep(std::time::Duration::from_millis(700));
            conn.execute_batch("COMMIT;").expect("commit");
        });
        ready_rx.recv().expect("writer ready");

        let started = std::time::Instant::now();
        assert!(migrate_legacy_app_data(&new_dir));
        assert!(
            started.elapsed() >= std::time::Duration::from_millis(400),
            "没有等写锁放开就拍了"
        );
        writer.join().expect("writer thread");

        assert_eq!(
            probe_rows(&new_dir.join("library.db")),
            ["committed", "committed while moving"]
        );
    }

    #[test]
    fn recovers_a_journal_left_by_a_crashed_old_instance() {
        let dir = tempfile::tempdir().expect("tempdir");
        let legacy = dir.path().join(LEGACY_DIR);
        std::fs::create_dir_all(&legacy).expect("legacy dir");
        let legacy_db = legacy.join("library.db");
        let (torn, hot_journal) = crashed_library();
        std::fs::write(&legacy_db, torn).expect("db with uncommitted pages on disk");
        std::fs::write(legacy.join("library.db-journal"), hot_journal).expect("hot journal");

        // 前提：这样的库只读连接读不了（得先回滚日志），所以快照要先按读写打开源库。
        let readonly = Connection::open_with_flags(
            &legacy_db,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .expect("open readonly")
        .backup(
            rusqlite::MAIN_DB,
            dir.path().join("readonly-copy.db"),
            Option::<fn(rusqlite::backup::Progress)>::None,
        );
        assert!(readonly.is_err(), "只读连接不应该能读到带热日志的库");

        let new_dir = dir.path().join("com.netboss.paper-reader");
        std::fs::create_dir_all(&new_dir).expect("new dir");

        assert!(migrate_legacy_app_data(&new_dir));

        // 没提交的那批行回滚掉了，搬过来的只有提交过的内容。
        assert_eq!(probe_rows(&new_dir.join("library.db")), ["committed"]);
        assert!(!new_dir.join("library.db-journal").exists());
    }

    /** `probe` 表按行序的全部取值。 */
    fn probe_rows(db: &Path) -> Vec<String> {
        let conn = crate::db::open(db).expect("open db");
        let mut statement = conn
            .prepare("SELECT x FROM probe ORDER BY rowid")
            .expect("prepare");
        statement
            .query_map([], |row| row.get::<_, String>(0))
            .expect("query")
            .map(|row| row.expect("row"))
            .collect()
    }

    /**
     * 制造「写到一半崩溃」留下的库：先提交一行，再开一个写事务塞够多的行，让没提交的页
     * 落到库文件里（回滚日志这时已经建好），趁事务还开着把库文件和日志都读出来。
     * 返回（带着没提交的页的库文件，回滚日志）。
     */
    fn crashed_library() -> (Vec<u8>, Vec<u8>) {
        let scratch = tempfile::tempdir().expect("scratch dir");
        let db = scratch.path().join("library.db");
        {
            let conn = Connection::open(&db).expect("open");
            conn.execute_batch(
                "CREATE TABLE probe(x TEXT); INSERT INTO probe VALUES('committed');",
            )
            .expect("seed");
        }
        let committed = std::fs::read(&db).expect("read committed db");

        let writer = Connection::open(&db).expect("open writer");
        writer
            .execute_batch("PRAGMA cache_size = 10; BEGIN IMMEDIATE;")
            .expect("begin");
        for index in 0..3000 {
            writer
                .execute(
                    "INSERT INTO probe VALUES (?1)",
                    [format!(
                        "uncommitted row number {index} with some padding text"
                    )],
                )
                .expect("insert");
        }
        let journal = scratch.path().join("library.db-journal");
        assert!(journal.is_file(), "事务开着的时候回滚日志应该在");
        let torn = std::fs::read(&db).expect("read torn db");
        assert_ne!(torn, committed, "没提交的页应该已经落到库文件里了");
        let hot_journal = std::fs::read(&journal).expect("read hot journal");
        writer.execute_batch("ROLLBACK;").expect("rollback");
        (torn, hot_journal)
    }
}
