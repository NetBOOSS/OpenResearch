//! 键值设置（T5.1 设置页的基础设施；当前用于标题修正等开关）。

use rusqlite::Connection;

pub const SETTING_REFINE_TITLE: &str = "refine_title_with_font_size";

/// 读取设置；未设置返回 None（调用方给默认值）。
pub fn get_setting(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| {
        r.get(0)
    })
    .map(Some)
    .or_else(|e| match e {
        rusqlite::Error::QueryReturnedNoRows => Ok(None),
        other => Err(format!("读取设置失败：{other}")),
    })
}

/// 写入设置（upsert）。key 非空。
pub fn set_setting(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    if key.trim().is_empty() {
        return Err("设置键不能为空".to_string());
    }
    conn.execute(
        "INSERT INTO settings(key, value, updated_at)
         VALUES (?1, ?2, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        [key, value],
    )
    .map_err(|e| format!("写入设置失败：{e}"))?;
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

    #[test]
    fn get_missing_returns_none_and_set_roundtrips() {
        let (conn, _dir) = setup();
        assert_eq!(get_setting(&conn, "nope").expect("get"), None);

        set_setting(&conn, SETTING_REFINE_TITLE, "on").expect("set");
        assert_eq!(
            get_setting(&conn, SETTING_REFINE_TITLE).expect("get"),
            Some("on".to_string())
        );

        // upsert 覆盖。
        set_setting(&conn, SETTING_REFINE_TITLE, "off").expect("set");
        assert_eq!(
            get_setting(&conn, SETTING_REFINE_TITLE).expect("get"),
            Some("off".to_string())
        );
    }

    #[test]
    fn empty_key_rejected() {
        let (conn, _dir) = setup();
        assert!(set_setting(&conn, "  ", "x").is_err());
    }
}
