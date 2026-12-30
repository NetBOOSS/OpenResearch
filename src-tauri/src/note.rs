//! 页内原位备注（T7.1 / T7.2）。
//!
//! 位置存的是相对页面宽高的比例（0..1），不存像素：渲染时乘回当前页面的尺寸即可，
//! 缩放、换窗口备注都钉在原文同一处。表是 M1 建好的 `notes`（见 0001_init.sql，
//! 当时注释「M6 使用；先行建表」），这里第一次给它接上读写。
//!
//! 五期 P5B2/D1 起记来源一侧（`side`）：译文栏里加的备注存的是原文口径的锚
//! （原文栏的角标 / 高亮照常画得出），光看锚分不出是在哪一侧加的——`translated`
//! = 在译文栏里加的，`original` = 在原文上加的。存量备注一律按原文。
//!
//! 删除文献时备注随外键级联清理；本模块的删除只针对单条备注。

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

/// 界面调色板：R4 之前建的备注带着的四种颜色（新备注默认无色，见 [`NO_COLOR`]）。
pub const PALETTE: [&str; 4] = ["#ffd54a", "#a5d6a7", "#90caf9", "#f8bbd0"];

/// 无色：三期 R4/T5 起备注输入浮层没有色板，新备注都是无色（图钉用中性底色）；
/// 调色板四色只给之前建的旧备注沿用（接口仍然接受）。
pub const NO_COLOR: &str = "";

fn color_is_allowed(color: &str) -> bool {
    color == NO_COLOR || PALETTE.contains(&color) || PRESETS.contains(&color)
}

/// v0.4.3/B 的预设色板：备注输入浮层里的六个色块，两种锚都能选。实色浅底，两套主题下
/// 图标与文字都配固定的深墨色（见前端 `--note-ink`）；取的值与旧四色、与底色
/// （正文高亮的 rgba 令牌，另一套功能）都不重合——备注与底色分家，别互相带色。
pub const PRESETS: [&str; 6] = [
    "#ffd66e", "#ffab76", "#93d982", "#6fd3c2", "#8cb8f2", "#c7a6f2",
];

/// 输入里要存的颜色：不给 / 给空串都是默认色（无色）；给了就得在两块色板里。
fn color_of(input_color: &Option<String>) -> Result<String, String> {
    let color = input_color
        .clone()
        .unwrap_or_else(|| NO_COLOR.to_string());
    if !color_is_allowed(&color) {
        return Err(format!("不支持的颜色：{color}"));
    }
    Ok(color)
}

/// 备注来源一侧的两档（与迁移 0020 的 CHECK 一致）：`original` = 在原文上加的，
/// `translated` = 在译文栏里加的。
pub const SIDES: [&str; 2] = ["original", "translated"];

/// 缺省的来源一侧：不给就是原文（位置备注只在原文上有；存量也都按原文）。
pub const DEFAULT_SIDE: &str = "original";

fn side_is_allowed(side: &str) -> bool {
    SIDES.contains(&side)
}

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
    /// 锚型：position = 位置锚（图钉 / 框），text = 文字锚（选区上的行尾角标）。
    pub anchor_type: String,
    /// 相对页面宽度的横向位置（框的左上角），0..1；文字锚为 0。
    pub pos_x: f64,
    /// 相对页面高度的纵向位置（框的左上角），0..1；文字锚为 0。
    pub pos_y: f64,
    /// 备注的颜色：预设色板或旧四色之一（空串 = 无色/默认）；两种锚都可以带色。
    pub color: String,
    /// 正文；允许为空串（先钉个位置，回头再写）。
    pub content: String,
    /// 文字锚：选区在该页文本层里的起始字符偏移。
    pub text_start: Option<i64>,
    /// 文字锚：选区结束偏移（不含）。
    pub text_end: Option<i64>,
    /// 文字锚：选区原文（偏移对不上时的兜底线索）。
    pub text_quote: String,
    /// 来源一侧：original = 在原文上加的，translated = 在译文栏里加的（锚都是原文口径）。
    pub side: String,
    pub created_at: String,
}

/// 插入一条备注时的输入。位置锚给 `posX` / `posY`；文字锚给 `textStart` / `textEnd`
/// （和可选的 `textQuote`），二者恰好给一种。`side` 不给按原文。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteInput {
    pub page: i64,
    #[serde(default)]
    pub pos_x: Option<f64>,
    #[serde(default)]
    pub pos_y: Option<f64>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub text_start: Option<i64>,
    #[serde(default)]
    pub text_end: Option<i64>,
    #[serde(default)]
    pub text_quote: String,
    /// 来源一侧（见 [`SIDES`]）；不给 = 原文。
    #[serde(default)]
    pub side: Option<String>,
}

/// 编辑一条备注时的输入：只改给出的字段（锚本身不编辑——要换锚就删了重建）。
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteUpdateInput {
    pub content: Option<String>,
    pub color: Option<String>,
    pub pos_x: Option<f64>,
    pub pos_y: Option<f64>,
}

const COLUMNS: &str = "id, paper_id, page, anchor_type, pos_x, pos_y, color, content, \
     text_start, text_end, text_quote, side, created_at";

fn clamp01(value: f64) -> Result<f64, String> {
    if !value.is_finite() {
        return Err("备注位置不合法。".to_string());
    }
    Ok(value.clamp(0.0, 1.0))
}

fn validate_content(content: &str) -> Result<(), String> {
    if content.chars().count() > MAX_CONTENT_CHARS {
        return Err(format!("备注太长（最多 {MAX_CONTENT_CHARS} 个字符）。"));
    }
    Ok(())
}

/// 文字锚的引文上限（选区原文兜底线索，超长截断）。
pub const MAX_QUOTE_CHARS: usize = 2000;

fn row_to_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<NoteRecord> {
    Ok(NoteRecord {
        id: row.get(0)?,
        paper_id: row.get(1)?,
        page: row.get(2)?,
        anchor_type: row.get(3)?,
        pos_x: row.get(4)?,
        pos_y: row.get(5)?,
        color: row.get(6)?,
        content: row.get(7)?,
        text_start: row.get(8)?,
        text_end: row.get(9)?,
        text_quote: row.get(10)?,
        side: row.get(11)?,
        created_at: row.get(12)?,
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

/// 在某一页插入一条备注。位置锚的坐标会被收进 0..1；文字锚要求
/// `text_start <= text_end` 且二者都给。两种锚都能带预设色；不给就是默认色（无色）。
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
    validate_content(&input.content)?;

    let has_position = input.pos_x.is_some() || input.pos_y.is_some();
    let has_text = input.text_start.is_some() || input.text_end.is_some();
    if has_position == has_text {
        return Err("备注的锚不明确：位置锚给 posX/posY，文字锚给 textStart/textEnd。".to_string());
    }

    let (anchor_type, x, y, color) = if has_text {
        let start = input.text_start.unwrap_or(-1);
        let end = input.text_end.unwrap_or(-1);
        if start < 0 || end < start {
            return Err("文字锚的选区偏移不合法。".to_string());
        }
        ("text", 0.0, 0.0, color_of(&input.color)?)
    } else {
        (
            "position",
            clamp01(input.pos_x.unwrap_or(0.0))?,
            clamp01(input.pos_y.unwrap_or(0.0))?,
            color_of(&input.color)?,
        )
    };

    let quote: String = input.text_quote.chars().take(MAX_QUOTE_CHARS).collect();
    // 来源一侧：不给按原文；给了就得是两档之一（库里还有 CHECK 兜底，这里先给一句人话）。
    let side = input.side.as_deref().unwrap_or(DEFAULT_SIDE);
    if !side_is_allowed(side) {
        return Err(format!("不支持的备注来源：{side}"));
    }
    conn.execute(
        "INSERT INTO notes(paper_id, page, anchor_type, pos_x, pos_y, color, content, \
         text_start, text_end, text_quote, side)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        rusqlite::params![
            paper_id,
            input.page,
            anchor_type,
            x,
            y,
            color,
            input.content,
            if has_text { input.text_start } else { None },
            if has_text { input.text_end } else { None },
            quote,
            side,
        ],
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
    validate_content(content)?;
    // v0.4.3/B：两种锚都可以换预设色；不给就保持原色。
    let color = match input.color.as_deref() {
        Some(color) => {
            if !color_is_allowed(color) {
                return Err(format!("不支持的颜色：{color}"));
            }
            color.to_string()
        }
        None => current.color.clone(),
    };
    let x = if current.anchor_type == "position" {
        clamp01(input.pos_x.unwrap_or(current.pos_x))?
    } else {
        current.pos_x
    };
    let y = if current.anchor_type == "position" {
        clamp01(input.pos_y.unwrap_or(current.pos_y))?
    } else {
        current.pos_y
    };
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
            pos_x: Some(x),
            pos_y: Some(y),
            color: Some(PALETTE[0].to_string()),
            content: "要点".to_string(),
            text_start: None,
            text_end: None,
            text_quote: String::new(),
            side: None,
        }
    }

    fn text_input(page: i64, start: i64, end: i64) -> NoteInput {
        NoteInput {
            page,
            pos_x: None,
            pos_y: None,
            color: None,
            content: "行尾角标".to_string(),
            text_start: Some(start),
            text_end: Some(end),
            text_quote: "basis decomposition".to_string(),
            side: None,
        }
    }

    /// 五期 P5B2/D1：来源一侧落库。不给（位置备注、原文侧的调用方）按原文；
    /// 给了 translated（译文栏里加的）原样存；读出来的记录带着它。
    #[test]
    fn note_side_is_stored_and_defaults_to_original() {
        let (conn, _dir) = setup();
        let on_original = create(&conn, 1, &text_input(1, 12, 40)).expect("original side");
        assert_eq!(on_original.side, "original", "不给来源 = 原文");

        let on_translated = create(
            &conn,
            1,
            &NoteInput {
                side: Some("translated".to_string()),
                ..text_input(2, 0, 30)
            },
        )
        .expect("translated side");
        assert_eq!(on_translated.side, "translated");
        // 锚仍是原文口径：来源只多记一列，别的都不变。
        assert_eq!(
            (on_translated.anchor_type.as_str(), on_translated.text_start),
            ("text", Some(0))
        );

        let explicit = create(
            &conn,
            1,
            &NoteInput {
                side: Some("original".to_string()),
                ..input(3, 0.1, 0.1)
            },
        )
        .expect("explicit original");
        assert_eq!(explicit.side, "original");

        let notes = list(&conn, 1).expect("list");
        assert_eq!(
            notes
                .iter()
                .map(|note| note.side.as_str())
                .collect::<Vec<_>>(),
            ["original", "translated", "original"]
        );
    }

    /// 五期 P5B2/D1：来源两档之外的值进不来（接口先挡一句人话；库里还有 CHECK 兜底）。
    #[test]
    fn note_side_rejects_values_outside_the_two() {
        let (conn, _dir) = setup();
        let weird = NoteInput {
            side: Some("weird".to_string()),
            ..text_input(1, 0, 30)
        };
        let error = create(&conn, 1, &weird).unwrap_err();
        assert!(error.contains("不支持的备注来源"), "{error}");
        assert!(list(&conn, 1).expect("list").is_empty(), "非法值不落库");
        // 空串也不算（缺省是「不给」，不是空串）。
        let empty = NoteInput {
            side: Some(String::new()),
            ..text_input(1, 0, 30)
        };
        assert!(create(&conn, 1, &empty).is_err());
    }

    /// 五期 P5B2/D1：IPC 契约——前端不给 `side` 字段时按原文（serde 缺省），给了就用给的。
    #[test]
    fn note_input_deserializes_with_and_without_side() {
        let without: NoteInput =
            serde_json::from_str(r#"{"page":1,"posX":0.1,"posY":0.2,"content":"旧调用方"}"#)
                .expect("deserialize without side");
        assert_eq!(without.side, None);

        let with: NoteInput = serde_json::from_str(
            r#"{"page":1,"textStart":0,"textEnd":9,"textQuote":"attention","content":"译文栏","side":"translated"}"#,
        )
        .expect("deserialize with side");
        assert_eq!(with.side.as_deref(), Some("translated"));

        let (conn, _dir) = setup();
        assert_eq!(create(&conn, 1, &without).expect("create").side, "original");
        assert_eq!(create(&conn, 1, &with).expect("create").side, "translated");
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
            color: Some("#ff00ff".to_string()),
            ..input(1, 0.1, 0.1)
        };
        assert!(create(&conn, 1, &bad_color).is_err());
        // 色板外的颜色在文字锚上同样拒收（v0.4.3/B 起文字锚也带色）。
        let bad_text_color = NoteInput {
            color: Some("#123456".to_string()),
            ..text_input(1, 3, 9)
        };
        assert!(create(&conn, 1, &bad_text_color).is_err());
        assert!(create(&conn, 1, &input(0, 0.1, 0.1)).is_err());
        let nan = NoteInput {
            pos_x: Some(f64::NAN),
            ..input(1, 0.1, 0.1)
        };
        assert!(create(&conn, 1, &nan).is_err());
        assert!(list(&conn, 1).expect("list").is_empty());
    }

    #[test]
    fn new_notes_default_to_no_color_and_accept_both_palettes() {
        let (conn, _dir) = setup();
        // R4/T5 起新备注默认无色（空串），显式给空串也一样。
        let plain = NoteInput {
            color: None,
            ..input(1, 0.1, 0.1)
        };
        assert_eq!(create(&conn, 1, &plain).expect("create").color, NO_COLOR);
        let explicit = NoteInput {
            color: Some(NO_COLOR.to_string()),
            ..input(2, 0.1, 0.1)
        };
        assert_eq!(create(&conn, 1, &explicit).expect("create").color, NO_COLOR);
        // 旧备注的四种颜色接口照旧接受（也给 update 留着）。
        for color in PALETTE {
            let legacy = NoteInput {
                color: Some(color.to_string()),
                ..input(3, 0.1, 0.1)
            };
            assert_eq!(create(&conn, 1, &legacy).expect("create").color, color);
        }
        // v0.4.3/B 的六个预设色：位置锚照常存，文字锚也存（角标跟圆点跟着色）。
        for color in PRESETS {
            let pinned = NoteInput {
                color: Some(color.to_string()),
                ..input(4, 0.1, 0.1)
            };
            assert_eq!(create(&conn, 1, &pinned).expect("create").color, color);
            let texted = NoteInput {
                color: Some(color.to_string()),
                ..text_input(4, 3, 9)
            };
            let created = create(&conn, 1, &texted).expect("create text note");
            assert_eq!(created.anchor_type, "text");
            assert_eq!(created.color, color);
        }
    }

    #[test]
    fn text_anchors_store_range_and_quote_and_ignore_position_fields() {
        let (conn, _dir) = setup();
        let note = create(&conn, 1, &text_input(2, 12, 40)).expect("create text note");
        assert_eq!(note.anchor_type, "text");
        assert_eq!(note.text_start, Some(12));
        assert_eq!(note.text_end, Some(40));
        assert_eq!(note.text_quote, "basis decomposition");
        // 文字锚不占位置：坐标归零；不带色就是无色（空串）。
        assert_eq!((note.pos_x, note.pos_y), (0.0, 0.0));
        assert_eq!(note.color, NO_COLOR);

        // v0.4.3/B：文字锚可以换预设色（角标与列表圆点跟着色）；拖坐标仍然无效，
        // 角标跟选区走，不跟位置走。
        let touched = update(
            &conn,
            note.id,
            &NoteUpdateInput {
                color: Some(PRESETS[3].to_string()),
                pos_x: Some(0.9),
                ..Default::default()
            },
        )
        .expect("update text note");
        assert_eq!(touched.color, PRESETS[3]);
        assert_eq!((touched.pos_x, touched.pos_y), (0.0, 0.0));
        let rewritten = update(
            &conn,
            note.id,
            &NoteUpdateInput {
                content: Some("改内容".to_string()),
                ..Default::default()
            },
        )
        .expect("update content");
        assert_eq!(rewritten.content, "改内容");
        assert_eq!(rewritten.text_start, Some(12));
    }

    #[test]
    fn anchor_must_be_exactly_one_kind() {
        let (conn, _dir) = setup();
        // 两种都给 / 都不给 / 偏移倒着：都拒绝。
        let both = NoteInput {
            text_start: Some(1),
            text_end: Some(2),
            ..input(1, 0.1, 0.1)
        };
        assert!(create(&conn, 1, &both).is_err());
        let neither = NoteInput {
            pos_x: None,
            pos_y: None,
            color: None,
            ..input(1, 0.1, 0.1)
        };
        assert!(create(&conn, 1, &neither).is_err());
        assert!(create(&conn, 1, &text_input(1, 9, 4)).is_err());
        assert!(list(&conn, 1).expect("list").is_empty());
    }

    #[test]
    fn quote_is_truncated_to_the_cap() {
        let (conn, _dir) = setup();
        let long = "字".repeat(MAX_QUOTE_CHARS + 50);
        let note = create(
            &conn,
            1,
            &NoteInput {
                text_quote: long,
                ..text_input(1, 0, 10)
            },
        )
        .expect("create");
        assert_eq!(note.text_quote.chars().count(), MAX_QUOTE_CHARS);
    }

    #[test]
    fn positions_are_clamped_into_the_page() {
        let (conn, _dir) = setup();
        let out_of_range = NoteInput {
            pos_x: Some(1.4),
            pos_y: Some(-0.2),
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
