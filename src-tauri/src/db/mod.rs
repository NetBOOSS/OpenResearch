//! 数据库连接与迁移执行。
//!
//! 迁移机制：`schema_migrations` 表记录已应用的版本号，
//! [`run_migrations`] 按版本号升序应用未执行的迁移，重复调用幂等。

pub mod migrations;

use std::path::Path;

use rusqlite::Connection;

/// 打开（或创建）库文件连接，并启用外键约束。
pub fn open(path: &Path) -> Result<Connection, rusqlite::Error> {
    let conn = Connection::open(path)?;
    conn.execute_batch("PRAGMA foreign_keys = ON;")?;
    Ok(conn)
}
