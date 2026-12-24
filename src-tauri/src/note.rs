//! 页内原位备注（T7.1 / T7.2）。
//!
//! 位置存的是相对页面宽高的比例（0..1），不存像素：渲染时乘回当前页面的尺寸即可，
//! 缩放、换窗口备注都钉在原文同一处。表是 M1 建好的 `notes`（见 0001_init.sql，
//! 当时注释「M6 使用；先行建表」），这里第一次给它接上读写。
//!
//! 删除文献时备注随外键级联清理；本模块的删除只针对单条备注。

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

/// 界面调色板：与前端备注框上的四个色点一一对应。
pub const PALETTE: [&str; 4] = ["#ffd54a", "#a5d6a7", "#90caf9", "#f8bbd0"];

/// 备注正文的长度上限（字符数）。
pub const MAX_CONTENT_CHARS: usize = 2000;

/// 一条已保存的备注。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteRecord {
    pub id: i64,
    pub paper_id: i64,
    /// 所在页（1 起）。
    pub page: i64,
    /// 相对页面宽度的横向位置（框的左上角），0..1。
    pub pos_x: f64,
    /// 相对页面高度的纵向位置（框的左上角），0..1。
    pub pos_y: f64,
    /// 调色板里的十六进制颜色。
    pub color: String,
    /// 正文；允许为空串（先钉个位置，回头再写）。
    pub content: String,
    pub created_at: String,
}

/// 插入一条备注时的输入。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteInput {
    pub page: i64,
    pub pos_x: f64,
    pub pos_y: f64,
    pub color: String,
    #[serde(default)]
    pub content: String,
}

/// 编辑一条备注时的输入：只改给出的字段。
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteUpdateInput {
    pub content: Option<String>,
    pub color: Option<String>,
    pub pos_x: Option<f64>,
    pub pos_y: Option<f64>,
}

const COLUMNS: &str = "id, paper_id, page, pos_x, pos_y, color, content, created_at";

fn clamp01(value: f64) -> Result<f64, String> {
    if !value.is_finite() {
        return Err("备注位置不合法。".to_string());
    }
    Ok(value.clamp(0.0, 1.0))
}

fn validate(color: &str, content: &str) -> Result<(), String> {
    if !PALETTE.contains(&color) {
        return Err(format!("不支持的颜色：{color}"));
    }
    if content.chars().count() > MAX_CONTENT_CHARS {
        return Err(format!("备注太长（最多 {MAX_CONTENT_CHARS} 个字符）。"));
    }
    Ok(())
}

fn row_to_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<NoteRecord> {
    Ok(NoteRecord {
        id: row.get(0)?,
        paper_id: row.get(1)?,
        page: row.get(2)?,
        pos_x: row.get(3)?,
        pos_y: row.get(4)?,
        color: row.get(5)?,
        content: row.get(6)?,
        created_at: row.get(7)?,
    })
}

fn fetch(conn: &Connection, note_id: i64) -> Result<NoteRecord, String> {
    conn.query_row(
        &format!("SELECT {COLUMNS} FROM notes WHERE id = ?1"),
        rusqlite::params![note_id],
        row_to_record,
    )
    .map_err(|e| match e {
        rusqlite::Error::QueryReturnedNoRows => "备注不存在，可能已被删除。".to_string(),
        other => format!("读取备注失败：{other}"),
    })
}

/// 某篇文献的全部备注（按页、创建顺序）。
pub fn list(conn: &Connection, paper_id: i64) -> Result<Vec<NoteRecord>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {COLUMNS} FROM notes WHERE paper_id = ?1 ORDER BY page, id"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(rusqlite::params![paper_id], row_to_record)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// 在某一页插入一条备注；位置会被收进 0..1。
pub fn create(conn: &Connection, paper_id: i64, input: &NoteInput) -> Result<NoteRecord, String> {
    if input.page < 1 {
        return Err("备注的页码不合法。".to_string());
    }
    if crate::paper::list::get_paper(conn, paper_id)
        .map_err(|e| format!("读取文献失败：{e}"))?
        .is_none()
    {
        return Err("文献不存在，可能已被删除。".to_string());
    }
    let x = clamp01(input.pos_x)?;
    let y = clamp01(input.pos_y)?;
    validate(&input.color, &input.content)?;
    conn.execute(
        "INSERT INTO notes(paper_id, page, pos_x, pos_y, color, content)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params![paper_id, input.page, x, y, input.color, input.content],
    )
    .map_err(|e| format!("保存备注失败：{e}"))?;
    fetch(conn, conn.last_insert_rowid())
}

/// 编辑一条备注：只改给出的字段。
pub fn update(
    conn: &Connection,
    note_id: i64,
    input: &NoteUpdateInput,
) -> Result<NoteRecord, String> {
    let current = fetch(conn, note_id)?;
    let content = input.content.as_deref().unwrap_or(&current.content);
    let color = input.color.as_deref().unwrap_or(&current.color);
    let x = clamp01(input.pos_x.unwrap_or(current.pos_x))?;
    let y = clamp01(input.pos_y.unwrap_or(current.pos_y))?;
    validate(color, content)?;
    conn.execute(
        "UPDATE notes SET pos_x = ?1, pos_y = ?2, color = ?3, content = ?4 WHERE id = ?5",
        rusqlite::params![x, y, color, content, note_id],
    )
    .map_err(|e| format!("保存备注失败：{e}"))?;
    fetch(conn, note_id)
}

/// 删除一条备注；id 不存在也按删成处理（界面重复点不报错）。
pub fn remove(conn: &Connection, note_id: i64) -> Result<(), String> {
    conn.execute(
        "DELETE FROM notes WHERE id = ?1",
        rusqlite::params![note_id],
    )
    .map_err(|e| format!("删除备注失败：{e}"))?;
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

    fn input(page: i64, x: f64, y: f64) -> NoteInput {
        NoteInput {
            page,
            pos_x: x,
            pos_y: y,
            color: PALETTE[0].to_string(),
            content: "要点".to_string(),
        }
    }

    #[test]
    fn create_and_list_in_page_then_creation_order() {
        let (conn, _dir) = setup();
        create(&conn, 1, &input(3, 0.5, 0.5)).expect("create page 3");
        create(&conn, 1, &input(1, 0.1, 0.2)).expect("create page 1");
        let second_on_page_3 = NoteInput {
            content: String::new(),
            ..input(3, 0.7, 0.8)
        };
        create(&conn, 1, &second_on_page_3).expect("create page 3 again");

        let notes = list(&conn, 1).expect("list");
        assert_eq!(notes.len(), 3);
        // 页升序；同页按创建顺序。
        assert_eq!(
            notes
                .iter()
                .map(|n| (n.page, n.content.as_str()))
                .collect::<Vec<_>>(),
            [(1, "要点"), (3, "要点"), (3, "")],
        );
        assert_eq!(notes[0].pos_x, 0.1);
        assert_eq!(notes[0].color, PALETTE[0]);
    }

    #[test]
    fn create_rejects_bad_color_page_and_position() {
        let (conn, _dir) = setup();
        let bad_color = NoteInput {
            color: "#ff00ff".to_string(),
            ..input(1, 0.1, 0.1)
        };
        assert!(create(&conn, 1, &bad_color).is_err());
        assert!(create(&conn, 1, &input(0, 0.1, 0.1)).is_err());
        let nan = NoteInput {
            pos_x: f64::NAN,
            ..input(1, 0.1, 0.1)
        };
        assert!(create(&conn, 1, &nan).is_err());
        assert!(list(&conn, 1).expect("list").is_empty());
    }

    #[test]
    fn positions_are_clamped_into_the_page() {
        let (conn, _dir) = setup();
        let out_of_range = NoteInput {
            pos_x: 1.4,
            pos_y: -0.2,
            ..input(1, 0.0, 0.0)
        };
        let note = create(&conn, 1, &out_of_range).expect("create");
        assert_eq!((note.pos_x, note.pos_y), (1.0, 0.0));

        let moved = update(
            &conn,
            note.id,
            &NoteUpdateInput {
                pos_x: Some(-3.0),
                pos_y: Some(2.0),
                ..Default::default()
            },
        )
        .expect("update");
        assert_eq!((moved.pos_x, moved.pos_y), (0.0, 1.0));
    }

    #[test]
    fn update_changes_only_given_fields() {
        let (conn, _dir) = setup();
        let note = create(&conn, 1, &input(1, 0.2, 0.3)).expect("create");

        let recolored = update(
            &conn,
            note.id,
            &NoteUpdateInput {
                color: Some(PALETTE[2].to_string()),
                ..Default::default()
            },
        )
        .expect("update color");
        assert_eq!(recolored.color, PALETTE[2]);
        assert_eq!(
            (recolored.pos_x, recolored.pos_y, recolored.content.as_str()),
            (0.2, 0.3, "要点")
        );

        let rewritten = update(
            &conn,
            note.id,
            &NoteUpdateInput {
                content: Some("改成这样".to_string()),
                pos_x: Some(0.9),
                ..Default::default()
            },
        )
        .expect("update text");
        assert_eq!(rewritten.content, "改成这样");
        assert_eq!(rewritten.pos_x, 0.9);
        assert_eq!(rewritten.color, PALETTE[2]);

        assert_eq!(
            update(&conn, 999, &NoteUpdateInput::default()).unwrap_err(),
            "备注不存在，可能已被删除。"
        );
    }

    #[test]
    fn remove_is_ok_even_when_missing() {
        let (conn, _dir) = setup();
        let note = create(&conn, 1, &input(1, 0.1, 0.1)).expect("create");
        remove(&conn, note.id).expect("remove");
        remove(&conn, note.id).expect("remove again is fine");
        assert!(list(&conn, 1).expect("list").is_empty());
    }

    #[test]
    fn content_has_a_length_limit() {
        let (conn, _dir) = setup();
        let long = "字".repeat(MAX_CONTENT_CHARS + 1);
        let too_long = NoteInput {
            content: long.clone(),
            ..input(1, 0.1, 0.1)
        };
        assert!(create(&conn, 1, &too_long).is_err());
        let note = create(&conn, 1, &input(1, 0.1, 0.1)).expect("create");
        let update_input = NoteUpdateInput {
            content: Some(long),
            ..Default::default()
        };
        assert!(update(&conn, note.id, &update_input).is_err());
    }

    #[test]
    fn cascade_delete_with_paper() {
        let (conn, _dir) = setup();
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        create(&conn, 1, &input(1, 0.1, 0.1)).expect("create");
        conn.execute("DELETE FROM papers WHERE id = 1", [])
            .expect("delete paper");
        assert!(list(&conn, 1).expect("list").is_empty());
    }

    #[test]
    fn notes_of_other_papers_are_not_touched() {
        let (conn, _dir) = setup();
        create(&conn, 1, &input(1, 0.1, 0.1)).expect("create");
        assert!(list(&conn, 99).expect("list").is_empty());
        assert_eq!(list(&conn, 1).expect("list").len(), 1);
    }
}
