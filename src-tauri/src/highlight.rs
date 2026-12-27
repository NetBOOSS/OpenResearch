//! 独立的文字底色（三期 R4/T2 建表、T5 接 UI）：只给选区上持久底色，与备注彻底解耦。
//!
//! 一条底色 = 该页文本层里的一段选区（`text_start` / `text_end` 字符偏移 + 引文兜底）
//! 加色板四色之一。已着色的选区可以再次右键改色或清除（本模块的 [`set_color`] /
//! [`remove`]）。删除文献时随外键级联清理。

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

/// 右键菜单「添加底色」的色板（与前端 highlight 色板一一对应；原型 01 页）。
pub const COLORS: [&str; 4] = ["yellow", "green", "blue", "pink"];

/// 引文兜底线索的长度上限（字符数），与文字锚备注同一口径。
pub const MAX_QUOTE_CHARS: usize = 2000;

/// 一条已保存的底色。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HighlightRecord {
    pub id: i64,
    pub paper_id: i64,
    /// 所在页（1 起）。
    pub page: i64,
    /// 色板四色之一。
    pub color: String,
    /// 选区在该页文本层里的起始字符偏移。
    pub text_start: i64,
    /// 选区结束偏移（不含）。
    pub text_end: i64,
    /// 选区原文（偏移对不上时的兜底线索）。
    pub text_quote: String,
    pub created_at: String,
    pub updated_at: String,
}

/// 插入一条底色时的输入。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HighlightInput {
    pub page: i64,
    pub color: String,
    pub text_start: i64,
    pub text_end: i64,
    #[serde(default)]
    pub text_quote: String,
}

const COLUMNS: &str =
    "id, paper_id, page, color, text_start, text_end, text_quote, created_at, updated_at";

fn row_to_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<HighlightRecord> {
    Ok(HighlightRecord {
        id: row.get(0)?,
        paper_id: row.get(1)?,
        page: row.get(2)?,
        color: row.get(3)?,
        text_start: row.get(4)?,
        text_end: row.get(5)?,
        text_quote: row.get(6)?,
        created_at: row.get(7)?,
        updated_at: row.get(8)?,
    })
}

fn fetch(conn: &Connection, id: i64) -> Result<HighlightRecord, String> {
    conn.query_row(
        &format!("SELECT {COLUMNS} FROM highlights WHERE id = ?1"),
        rusqlite::params![id],
        row_to_record,
    )
    .map_err(|e| match e {
        rusqlite::Error::QueryReturnedNoRows => "底色不存在，可能已被清除。".to_string(),
        other => format!("读取底色失败：{other}"),
    })
}

fn validate(page: i64, color: &str, start: i64, end: i64) -> Result<(), String> {
    if page < 1 {
        return Err("底色的页码不合法。".to_string());
    }
    if !COLORS.contains(&color) {
        return Err(format!("不支持的底色：{color}"));
    }
    if start < 0 || end < start {
        return Err("底色的选区偏移不合法。".to_string());
    }
    Ok(())
}

/// 某篇文献的全部底色（按页、选区顺序）。
pub fn list(conn: &Connection, paper_id: i64) -> Result<Vec<HighlightRecord>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {COLUMNS} FROM highlights WHERE paper_id = ?1 ORDER BY page, text_start, id"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(rusqlite::params![paper_id], row_to_record)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// 给一段选区上底色。
pub fn create(
    conn: &Connection,
    paper_id: i64,
    input: &HighlightInput,
) -> Result<HighlightRecord, String> {
    validate(input.page, &input.color, input.text_start, input.text_end)?;
    if crate::paper::list::get_paper(conn, paper_id)
        .map_err(|e| format!("读取文献失败：{e}"))?
        .is_none()
    {
        return Err("文献不存在，可能已被删除。".to_string());
    }
    let quote: String = input.text_quote.chars().take(MAX_QUOTE_CHARS).collect();
    conn.execute(
        "INSERT INTO highlights(paper_id, page, color, text_start, text_end, text_quote)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params![
            paper_id,
            input.page,
            input.color,
            input.text_start,
            input.text_end,
            quote
        ],
    )
    .map_err(|e| format!("保存底色失败：{e}"))?;
    fetch(conn, conn.last_insert_rowid())
}

/// 已着色的选区改色（右键菜单再选一色）。
pub fn set_color(conn: &Connection, id: i64, color: &str) -> Result<HighlightRecord, String> {
    if !COLORS.contains(&color) {
        return Err(format!("不支持的底色：{color}"));
    }
    let changed = conn
        .execute(
            "UPDATE highlights SET color = ?1, updated_at = datetime('now') WHERE id = ?2",
            rusqlite::params![color, id],
        )
        .map_err(|e| format!("改底色失败：{e}"))?;
    if changed == 0 {
        return Err("底色不存在，可能已被清除。".to_string());
    }
    fetch(conn, id)
}

/// 清除一条底色；id 不存在也按清成处理（界面重复点不报错）。
pub fn remove(conn: &Connection, id: i64) -> Result<(), String> {
    conn.execute(
        "DELETE FROM highlights WHERE id = ?1",
        rusqlite::params![id],
    )
    .map_err(|e| format!("清除底色失败：{e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (Connection, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = Connection::open(dir.path().join("t.db")).expect("open");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        conn.execute_batch(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (1, 'p', 'papers/a.pdf', 'h', 1);",
        )
        .expect("seed");
        (conn, dir)
    }

    fn input(color: &str) -> HighlightInput {
        HighlightInput {
            page: 2,
            color: color.to_string(),
            text_start: 10,
            text_end: 44,
            text_quote: "basis decomposition".to_string(),
        }
    }

    #[test]
    fn create_list_recolor_and_remove() {
        let (conn, _dir) = setup();
        let hl = create(&conn, 1, &input("yellow")).expect("create");
        assert_eq!(hl.color, "yellow");
        create(
            &conn,
            1,
            &HighlightInput {
                text_start: 0,
                text_end: 5,
                ..input("green")
            },
        )
        .expect("create earlier range");

        let all = list(&conn, 1).expect("list");
        assert_eq!(all.len(), 2);
        // 同页按选区起点排序。
        assert_eq!(all[0].text_start, 0);
        assert_eq!(all[1].text_quote, "basis decomposition");

        let recolored = set_color(&conn, hl.id, "blue").expect("recolor");
        assert_eq!(recolored.color, "blue");
        assert_eq!(recolored.text_start, 10);

        remove(&conn, hl.id).expect("remove");
        remove(&conn, hl.id).expect("remove again is fine");
        assert_eq!(list(&conn, 1).expect("list").len(), 1);
        assert_eq!(
            set_color(&conn, hl.id, "pink").unwrap_err(),
            "底色不存在，可能已被清除。"
        );
    }

    #[test]
    fn rejects_bad_color_page_and_range() {
        let (conn, _dir) = setup();
        assert!(create(&conn, 1, &input("magenta")).is_err());
        assert!(create(&conn, 1, &input("yellow")).is_ok());
        let bad_page = HighlightInput {
            page: 0,
            ..input("green")
        };
        assert!(create(&conn, 1, &bad_page).is_err());
        let reversed = HighlightInput {
            text_end: 3,
            text_start: 9,
            ..input("green")
        };
        assert!(create(&conn, 1, &reversed).is_err());
        assert!(create(&conn, 99, &input("green")).is_err());
        assert_eq!(list(&conn, 1).expect("list").len(), 1);
    }

    #[test]
    fn quote_is_truncated_and_cascade_delete_with_paper() {
        let (conn, _dir) = setup();
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        let long = "字".repeat(MAX_QUOTE_CHARS + 9);
        let hl = create(
            &conn,
            1,
            &HighlightInput {
                text_quote: long,
                ..input("pink")
            },
        )
        .expect("create");
        assert_eq!(hl.text_quote.chars().count(), MAX_QUOTE_CHARS);

        conn.execute("DELETE FROM papers WHERE id = 1", [])
            .expect("delete paper");
        assert!(list(&conn, 1).expect("list").is_empty());
    }
}
