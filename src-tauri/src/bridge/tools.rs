//! 八个只读工具的实现（二期 D4）。工具本体全在主应用 Rust 侧，复用现有数据层
//! （FTS 检索、目录、文献、页文本、笔记、译文）；这里只做「参数校验 → 查询 →
//! 拼给模型看的文本」。返回的文本由服务端统一截到 [`RESULT_CHAR_CAP`] 个字符。
//!
//! 与设计 5.2 的一处偏差：`read_translation` 的入参用段号（`fromSegment` / `toSegment`）
//! 而不是页码——`translations` 表只有 `segment_index`，没有页映射，按页过滤做不出来。

use rusqlite::Connection;
use serde_json::Value;

use super::UiContext;

/// 设计点名的八个只读工具（写与交互工具留给后面的阶段）。
pub const TOOL_NAMES: [&str; 8] = [
    "search_library",
    "list_collections",
    "get_paper_meta",
    "read_paper_text",
    "read_notes",
    "read_translation",
    "get_reading_status",
    "get_session_context",
];

/// 单次工具返回的上限（字符数，二期 D4 的验收口径）。
pub const RESULT_CHAR_CAP: usize = 20_000;
/// `read_paper_text` 单次最多返回的页数。
const PAGE_SPAN_CAP: i64 = 10;
/// `get_paper_meta` 单次最多问的文献数。
const META_IDS_CAP: usize = 20;
/// 给模型看的列表最多列几条。
const LIST_CAP: usize = 12;

/// 执行一个工具，返回给模型看的文本。参数不对 / 查询出错用 `Err`（会作为错误结果
/// 回给模型，并落审计）。
pub fn dispatch(
    conn: &Connection,
    ui: &UiContext,
    tool: &str,
    args: &Value,
) -> Result<String, String> {
    match tool {
        "search_library" => search_library(conn, args),
        "list_collections" => list_collections(conn),
        "get_paper_meta" => get_paper_meta(conn, args),
        "read_paper_text" => read_paper_text(conn, args),
        "read_notes" => read_notes(conn, args),
        "read_translation" => read_translation(conn, args),
        "get_reading_status" => reading_status(conn),
        "get_session_context" => session_context(conn, ui),
        other => Err(format!("未知的工具：{other}")),
    }
}

/// 超过上限的文本截断，并给模型一句「继续」的提示。返回（文本, 是否截断）。
pub fn cap_result_chars(text: &str) -> (String, bool) {
    if text.chars().count() <= RESULT_CHAR_CAP {
        return (text.to_string(), false);
    }
    let cut: String = text.chars().take(RESULT_CHAR_CAP).collect();
    (
        format!(
            "{cut}\n\n（结果超过 {RESULT_CHAR_CAP} 个字符，已截断。请缩小范围——例如只读更少的页——再调一次。）"
        ),
        true,
    )
}

fn query_arg(args: &Value) -> Result<String, String> {
    args.get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|query| !query.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "缺少 query 参数（要检索的关键词）".to_string())
}

/// search_library：先走 FTS5（标题 / 作者 / 期刊 / 备注 / 笔记），没有命中再用 LIKE
/// 兜底扫正文页（paper_pages）——FTS 索引里没有正文，而「库里哪些文献提到 X」多半问的是正文。
fn search_library(conn: &Connection, args: &Value) -> Result<String, String> {
    let query = query_arg(args)?;
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(8)
        .clamp(1, LIST_CAP as u64) as i64;

    let hits = crate::search::search(conn, &query, limit).map_err(|e| format!("检索失败：{e}"))?;
    if !hits.is_empty() {
        let field_names = [
            ("title", "标题"),
            ("authors", "作者"),
            ("journal", "期刊"),
            ("remarks", "备注"),
            ("note", "笔记"),
        ];
        let mut out = format!("检索「{query}」命中 {} 条：\n", hits.len());
        for (index, hit) in hits.iter().take(LIST_CAP).enumerate() {
            let field_label = field_names
                .iter()
                .find(|(key, _)| *key == hit.field)
                .map(|(_, label)| *label)
                .unwrap_or("元数据");
            let where_ = match hit.page {
                Some(page) => format!("第 {page} 页笔记"),
                None => field_label.to_string(),
            };
            out.push_str(&format!(
                "{}. 《{}》（id={}，{}）：{}\n",
                index + 1,
                hit.title,
                hit.paper_id,
                where_,
                hit.snippet
            ));
        }
        if hits.len() > LIST_CAP {
            out.push_str("（只列了前 12 条；要更准请换更具体的关键词。）\n");
        }
        return Ok(out);
    }

    // LIKE 兜底：元数据 + 笔记 + 正文页。
    let needle = format!("%{}%", escape_like(&query));
    let mut lines: Vec<String> = Vec::new();
    let mut stmt = conn
        .prepare(
            "SELECT p.id, p.title,
                    (p.title LIKE ?1) + (p.authors LIKE ?1) + (p.journal LIKE ?1) + (p.remarks LIKE ?1)
             FROM papers p
             WHERE p.title LIKE ?1 OR p.authors LIKE ?1 OR p.journal LIKE ?1 OR p.remarks LIKE ?1
             ORDER BY p.updated_at DESC LIMIT ?2",
        )
        .map_err(|e| format!("兜底检索失败：{e}"))?;
    let rows = stmt
        .query_map(rusqlite::params![needle, limit], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| format!("兜底检索失败：{e}"))?;
    for row in rows {
        let (id, title) = row.map_err(|e| format!("兜底检索失败：{e}"))?;
        lines.push(format!("《{}》（id={}，元数据里出现）", title, id));
    }
    let mut stmt = conn
        .prepare(
            "SELECT p.id, p.title, n.page, n.content
             FROM notes n JOIN papers p ON p.id = n.paper_id
             WHERE n.content LIKE ?1 ORDER BY n.page LIMIT ?2",
        )
        .map_err(|e| format!("兜底检索失败：{e}"))?;
    let rows = stmt
        .query_map(rusqlite::params![needle, limit], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .map_err(|e| format!("兜底检索失败：{e}"))?;
    for row in rows {
        let (paper_id, title, page, content) = row.map_err(|e| format!("兜底检索失败：{e}"))?;
        lines.push(format!(
            "《{}》（id={}，第 {page} 页笔记）：{}",
            title,
            paper_id,
            around(&content, &query)
        ));
    }
    // 正文页：一篇可能多页命中，按篇聚合，页码都带上（这正是「谁提到过 X」要的出处）。
    let mut stmt = conn
        .prepare(
            "SELECT p.id, p.title, pp.page_no, pp.text
             FROM paper_pages pp JOIN papers p ON p.id = pp.paper_id
             WHERE pp.text LIKE ?1
             ORDER BY p.id, pp.page_no LIMIT ?2",
        )
        .map_err(|e| format!("兜底检索失败：{e}"))?;
    let rows = stmt
        .query_map(rusqlite::params![needle, LIST_CAP as i64 * 4], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .map_err(|e| format!("兜底检索失败：{e}"))?;
    /// （文献 id，标题，[(页码, 片段)]）
    type PaperHits = Vec<(i64, String, Vec<(i64, String)>)>;
    let mut pages_by_paper: PaperHits = Vec::new();
    for row in rows {
        let (paper_id, title, page, text) = row.map_err(|e| format!("兜底检索失败：{e}"))?;
        let snippet = around(&text, &query);
        match pages_by_paper.last_mut() {
            Some(entry) if entry.0 == paper_id => entry.2.push((page, snippet)),
            _ => pages_by_paper.push((paper_id, title, vec![(page, snippet)])),
        }
    }
    for (paper_id, title, pages) in pages_by_paper.iter().take(LIST_CAP) {
        let page_list: Vec<String> = pages.iter().map(|(page, _)| page.to_string()).collect();
        let (_, snippet) = &pages[0];
        lines.push(format!(
            "《{}》（id={}，第 {} 页）：{}",
            title,
            paper_id,
            page_list.join("、"),
            snippet
        ));
    }
    if lines.is_empty() {
        return Ok(format!(
            "检索「{query}」没有命中（元数据、笔记、已缓存的正文页里都没有）。"
        ));
    }
    let mut out = format!(
        "检索「{query}」FTS 没有命中，LIKE 兜底命中 {} 条：\n",
        lines.len()
    );
    for (index, line) in lines.iter().take(LIST_CAP).enumerate() {
        out.push_str(&format!("{}. {line}\n", index + 1));
    }
    if lines.len() > LIST_CAP {
        out.push_str("（只列了前 12 条。）\n");
    }
    Ok(out)
}

fn escape_like(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

/// LIKE 命中的上下文片段：围住第一个出现位置，前后各留 40 个字符。
fn around(text: &str, needle: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let needle: Vec<char> = needle.chars().collect();
    if needle.is_empty() || chars.len() < needle.len() {
        return chars.into_iter().take(80).collect();
    }
    let max_start = chars.len() - needle.len();
    let position = (0..=max_start)
        .find(|start| (0..needle.len()).all(|k| chars[start + k].eq_ignore_ascii_case(&needle[k])))
        .unwrap_or(0);
    let start = position.saturating_sub(40);
    let end = (position + needle.len() + 40).min(chars.len());
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.extend(&chars[start..end]);
    if end < chars.len() {
        out.push('…');
    }
    out
}

/// list_collections：目录树 + 各夹文献数（未分组的单独一行）。
fn list_collections(conn: &Connection) -> Result<String, String> {
    let collections = crate::collection::list_collections(conn)?;
    let counts: Vec<(Option<i64>, i64)> = {
        let mut stmt = conn
            .prepare("SELECT collection_id, COUNT(*) FROM papers GROUP BY collection_id")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };
    let count_of = |id: Option<i64>| -> i64 {
        counts
            .iter()
            .find(|(key, _)| *key == id)
            .map(|(_, count)| *count)
            .unwrap_or(0)
    };
    let mut out = String::from("文献目录：\n");
    out.push_str(&format!("- 未分组（{} 篇）\n", count_of(None)));
    // 树形输出：按 parent 建层，名字用「父 / 子」拼，深度不设上限（目录一般不深）。
    fn walk(
        out: &mut String,
        parent: Option<i64>,
        depth: usize,
        all: &[crate::collection::Collection],
        count_of: &dyn Fn(Option<i64>) -> i64,
    ) {
        for entry in all.iter().filter(|c| c.parent_id == parent) {
            out.push_str(&format!(
                "{}- {}（{} 篇）\n",
                "  ".repeat(depth),
                entry.name,
                count_of(Some(entry.id))
            ));
            walk(out, Some(entry.id), depth + 1, all, count_of);
        }
    }
    walk(&mut out, None, 1, &collections, &count_of);
    let total: i64 = counts.iter().map(|(_, count)| count).sum();
    out.push_str(&format!("（库里共 {total} 篇文献。）\n"));
    Ok(out)
}

fn paper_ids_arg(args: &Value) -> Result<Vec<i64>, String> {
    let ids = args
        .get("paper_ids")
        .or_else(|| args.get("paperIds"))
        .and_then(Value::as_array)
        .ok_or_else(|| "缺少 paper_ids 参数（文献 id 的数组）".to_string())?;
    let mut parsed: Vec<i64> = ids
        .iter()
        .filter_map(Value::as_i64)
        .filter(|id| *id > 0)
        .collect();
    parsed.truncate(META_IDS_CAP);
    if parsed.is_empty() {
        return Err("paper_ids 要至少给一个有效的文献 id".to_string());
    }
    Ok(parsed)
}

/// get_paper_meta：元数据 + 阅读进度。
fn get_paper_meta(conn: &Connection, args: &Value) -> Result<String, String> {
    let ids = paper_ids_arg(args)?;
    let placeholders = vec!["?"; ids.len()].join(",");
    let sql = format!(
        "SELECT id, title, authors, year, journal, remarks, current_page, total_pages
         FROM papers WHERE id IN ({placeholders})"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(ids.iter().copied()), |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<i64>>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, i64>(6)?,
                row.get::<_, Option<i64>>(7)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let found = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    let mut out = String::new();
    for (id, title, authors, year, journal, remarks, current, total) in &found {
        out.push_str(&format!(
            "《{title}》（id={id}）\n作者：{authors}\n年份：{}\n期刊：{journal}\n备注：{}\n阅读进度：第 {current} 页 / 共 {} 页\n\n",
            year.map(|y| y.to_string()).unwrap_or_else(|| "未知".into()),
            if remarks.trim().is_empty() { "（无）" } else { remarks.trim() },
            total.map(|t| t.to_string()).unwrap_or_else(|| "未知".into()),
        ));
    }
    let missing: Vec<String> = ids
        .iter()
        .filter(|id| !found.iter().any(|(found_id, ..)| found_id == *id))
        .map(|id| id.to_string())
        .collect();
    if !missing.is_empty() {
        out.push_str(&format!(
            "（这些 id 在库里找不到：{}。）\n",
            missing.join("、")
        ));
    }
    Ok(out)
}

fn page_span_arg(args: &Value) -> Result<(i64, i64), String> {
    let from = args
        .get("from_page")
        .or_else(|| args.get("fromPage"))
        .and_then(Value::as_i64)
        .unwrap_or(1)
        .max(1);
    let to = args
        .get("to_page")
        .or_else(|| args.get("toPage"))
        .and_then(Value::as_i64)
        .unwrap_or(from + PAGE_SPAN_CAP - 1)
        .max(from);
    Ok((from, to))
}

/// read_paper_text：页文本缓存的范围读。单次最多 [`PAGE_SPAN_CAP`] 页，多要的部分提示续读。
fn read_paper_text(conn: &Connection, args: &Value) -> Result<String, String> {
    let paper_id = args
        .get("paper_id")
        .or_else(|| args.get("paperId"))
        .and_then(Value::as_i64)
        .filter(|id| *id > 0)
        .ok_or_else(|| "缺少 paper_id 参数".to_string())?;
    let (from, to) = page_span_arg(args)?;
    let total_pages: Option<i64> = conn
        .query_row(
            "SELECT total_pages FROM papers WHERE id = ?1",
            [paper_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if total_pages.is_none() {
        return Err(format!("文献不存在：id={paper_id}"));
    }
    let capped_to = (from + PAGE_SPAN_CAP - 1).min(to);
    let pages = crate::paper::pages::page_texts_in_range(conn, paper_id, from, capped_to)?;
    let mut out = String::new();
    if pages.is_empty() {
        out.push_str(&format!(
            "《id={paper_id}》第 {from}–{capped_to} 页还没有文本缓存。文献要在阅读器里打开过一次才会有页文本。"
        ));
        return Ok(out);
    }
    let have: Vec<i64> = pages.iter().map(|page| page.page_no).collect();
    out.push_str(&format!(
        "《id={paper_id}》第 {from}–{capped_to} 页（缓存到第 {} 页，共 {} 页）的原文：\n\n",
        have.last().unwrap_or(&from),
        total_pages
            .map(|t| t.to_string())
            .unwrap_or_else(|| "未知".into()),
    ));
    for page in &pages {
        out.push_str(&format!(
            "【第 {} 页】\n{}\n\n",
            page.page_no,
            page.text.trim()
        ));
    }
    let missing: Vec<String> = (from..=capped_to)
        .filter(|page| !have.contains(page))
        .map(|page| page.to_string())
        .collect();
    if !missing.is_empty() {
        out.push_str(&format!(
            "（这几页还没有文本缓存，内容缺失：第 {} 页。）\n",
            missing.join("、")
        ));
    }
    if to > capped_to {
        out.push_str(&format!(
            "（一次最多读 {PAGE_SPAN_CAP} 页：这里给到第 {capped_to} 页，后面还有，请从第 {} 页继续调。）\n",
            capped_to + 1
        ));
    }
    Ok(out)
}

/// read_notes：一篇（或其中一页）的全部笔记。
fn read_notes(conn: &Connection, args: &Value) -> Result<String, String> {
    let paper_id = args
        .get("paper_id")
        .or_else(|| args.get("paperId"))
        .and_then(Value::as_i64)
        .filter(|id| *id > 0)
        .ok_or_else(|| "缺少 paper_id 参数".to_string())?;
    let page = args
        .get("page")
        .and_then(Value::as_i64)
        .filter(|page| *page > 0);
    let notes = crate::note::list(conn, paper_id)?;
    let picked: Vec<_> = notes
        .iter()
        .filter(|note| page.is_none_or(|page| note.page == page))
        .collect();
    if picked.is_empty() {
        return Ok(match page {
            Some(page) => format!("《id={paper_id}》第 {page} 页还没有笔记。"),
            None => format!("《id={paper_id}》还没有笔记。"),
        });
    }
    let mut out = String::from("笔记：\n");
    for note in picked.iter().take(LIST_CAP * 2) {
        out.push_str(&format!(
            "第 {} 页（{}）：{}\n",
            note.page,
            note.created_at,
            note.content.replace('\n', " ")
        ));
    }
    if picked.len() > LIST_CAP * 2 {
        out.push_str("（只列了前 24 条。）\n");
    }
    Ok(out)
}

/// read_translation：已有译文按段读（未翻译的段如实说）。
fn read_translation(conn: &Connection, args: &Value) -> Result<String, String> {
    let paper_id = args
        .get("paper_id")
        .or_else(|| args.get("paperId"))
        .and_then(Value::as_i64)
        .filter(|id| *id > 0)
        .ok_or_else(|| "缺少 paper_id 参数".to_string())?;
    let from = args
        .get("from_segment")
        .or_else(|| args.get("fromSegment"))
        .and_then(Value::as_i64)
        .unwrap_or(0)
        .max(0);
    let to = args
        .get("to_segment")
        .or_else(|| args.get("toSegment"))
        .and_then(Value::as_i64)
        .unwrap_or(i64::MAX)
        .max(from);
    let segments = crate::translate::list_segments(conn, paper_id)?;
    if segments.is_empty() {
        return Ok(format!("《id={paper_id}》还没有整篇翻译的记录。"));
    }
    let picked: Vec<_> = segments
        .iter()
        .filter(|segment| (from..=to).contains(&segment.segment_index))
        .collect();
    if picked.is_empty() {
        return Ok(format!(
            "《id={paper_id}》段 {from}–{to} 之间没有译文段（全文共 {} 段，段号从 0 开始）。",
            segments.len()
        ));
    }
    let done: usize = picked
        .iter()
        .filter(|segment| segment.status == "done" && !segment.translated_text.is_empty())
        .count();
    if done == 0 {
        return Ok(format!(
            "《id={paper_id}》段 {from}–{to} 范围内还没有完成翻译的段（共 {} 段，状态都在 {}）。",
            picked.len(),
            picked
                .first()
                .map(|segment| segment.status.as_str())
                .unwrap_or("pending")
        ));
    }
    let mut out = format!(
        "《id={paper_id}》的译文（段 {from} 起，范围里 {done}/{} 段已完成）：\n",
        picked.len()
    );
    for segment in picked.iter().take(LIST_CAP) {
        let body = if segment.status == "done" && !segment.translated_text.is_empty() {
            segment.translated_text.replace('\n', " ")
        } else {
            format!("（{}，还没有译文）", segment.status)
        };
        out.push_str(&format!("段 {}：{}\n", segment.segment_index, body));
    }
    if picked.len() > LIST_CAP {
        out.push_str(&format!(
            "（只列了前 {} 段，共 {} 段；后面的接着调。）\n",
            LIST_CAP,
            picked.len()
        ));
    }
    Ok(out)
}

/// get_reading_status：最近在读 / 在读 / 未读。
fn reading_status(conn: &Connection) -> Result<String, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, title, current_page, total_pages, updated_at
             FROM papers ORDER BY updated_at DESC, id DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, Option<i64>>(3)?,
                row.get::<_, String>(4)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let papers = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    if papers.is_empty() {
        return Ok("库里还没有文献。".to_string());
    }
    let line = |(id, title, current, total, updated): &(i64, String, i64, Option<i64>, String)| {
        format!(
            "《{title}》（id={id}，第 {current}/{} 页，最近变动 {updated}）",
            total
                .map(|t| t.to_string())
                .unwrap_or_else(|| "未知".into()),
        )
    };
    let recent: Vec<String> = papers.iter().take(5).map(line).collect();
    let reading: Vec<String> = papers
        .iter()
        .filter(|(_, _, current, ..)| *current > 1)
        .take(LIST_CAP)
        .map(line)
        .collect();
    let untouched: Vec<String> = papers
        .iter()
        .filter(|(_, _, current, ..)| *current <= 1)
        .take(LIST_CAP)
        .map(line)
        .collect();
    let mut out = String::new();
    out.push_str(&format!(
        "最近变动：\n{}\n",
        recent
            .iter()
            .map(|x| format!("- {x}"))
            .collect::<Vec<_>>()
            .join("\n")
    ));
    if reading.is_empty() {
        out.push_str("\n在读：还没有翻过页的文献。\n");
    } else {
        out.push_str(&format!(
            "\n在读（{}）：\n{}\n",
            reading.len(),
            reading
                .iter()
                .map(|x| format!("- {x}"))
                .collect::<Vec<_>>()
                .join("\n")
        ));
    }
    if untouched.is_empty() {
        out.push_str("\n未读：没有。\n");
    } else {
        out.push_str(&format!(
            "\n未读（{}，还停在第 1 页）：\n{}\n",
            untouched.len(),
            untouched
                .iter()
                .map(|x| format!("- {x}"))
                .collect::<Vec<_>>()
                .join("\n")
        ));
    }
    Ok(out)
}

/// get_session_context：界面此刻的状态（打开的文献、页码、划选）。
fn session_context(conn: &Connection, ui: &UiContext) -> Result<String, String> {
    let snapshot = ui.snapshot();
    let Some(paper_id) = snapshot.paper_id else {
        return Ok("现在没有打开任何文献（工作台状态）。".to_string());
    };
    let paper: Option<(String, i64, Option<i64>)> = match conn.query_row(
        "SELECT title, current_page, total_pages FROM papers WHERE id = ?1",
        [paper_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ) {
        Ok(paper) => Some(paper),
        Err(rusqlite::Error::QueryReturnedNoRows) => None,
        Err(error) => return Err(error.to_string()),
    };
    let Some((title, db_page, total)) = paper else {
        return Ok(format!(
            "界面上还记着文献 id={paper_id}，但它已经不在库里了。"
        ));
    };
    let mut out = format!(
        "当前打开：《{title}》（id={paper_id}），第 {} 页（库里记的进度：第 {db_page} 页 / 共 {} 页）。",
        snapshot.page,
        total
            .map(|t| t.to_string())
            .unwrap_or_else(|| "未知".into()),
    );
    if snapshot.selection.is_empty() {
        out.push_str(" 当前没有划选的文字。");
    } else {
        out.push_str(&format!("\n用户划选的文字：\n> {}", snapshot.selection));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn migrated() -> (Connection, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = Connection::open(dir.path().join("t.db")).expect("open");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        (conn, dir)
    }

    fn seed(conn: &Connection) {
        conn.execute_batch(
            "INSERT INTO collections(id, name, parent_id) VALUES (1, '综述', NULL), (2, '经典', 1);
             INSERT INTO papers(id, collection_id, title, authors, year, journal, remarks,
                                file_path, file_hash, file_size, current_page, total_pages)
             VALUES (1, 1, '基于深度学习的文本检索', '张三', 2020, '计算机学报', '一篇综述',
                     'papers/a.pdf', 'h1', 1, 1, 10),
                    (2, NULL, 'Attention Is All You Need', 'Vaswani 等', 2017, 'NeurIPS', '',
                     'papers/b.pdf', 'h2', 1, 7, 15);
             INSERT INTO notes(paper_id, page, content) VALUES (1, 2, '注意力的笔记：自注意力');
             INSERT INTO paper_pages(paper_id, page_no, text, text_hash) VALUES
                 (2, 5, 'The dominant sequence transduction models use self-attention.', 'x1'),
                 (2, 6, 'We propose the Transformer architecture.', 'x2'),
                 (2, 7, 'More self-attention details here.', 'x3');
             INSERT INTO translations(paper_id, segment_index, source_hash, source_text, translated_text, status)
             VALUES (1, 0, 's0', 'Deep learning based retrieval.', '基于深度学习的检索。', 'done'),
                    (1, 1, 's1', 'Self-attention.', '', 'pending');",
        )
        .expect("seed");
    }

    fn call(conn: &Connection, ui: &UiContext, tool: &str, args: Value) -> Result<String, String> {
        dispatch(conn, ui, tool, &args)
    }

    #[test]
    fn search_hits_fts_first_then_like_over_pages() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let ui = UiContext::new();

        // FTS 命中（标题）：走 fts_search 的路径。
        let text =
            call(&conn, &ui, "search_library", json!({ "query": "文本检索" })).expect("call");
        assert!(text.contains("基于深度学习的文本检索"), "{text}");
        assert!(text.contains("id=1"), "{text}");

        // FTS 没有命中的部分词（正文里的英文片段）：LIKE 兜底扫 paper_pages，带页码。
        let text = call(
            &conn,
            &ui,
            "search_library",
            json!({ "query": "transduction" }),
        )
        .expect("call");
        assert!(text.contains("LIKE 兜底"), "{text}");
        assert!(text.contains("Attention Is All You Need"), "{text}");
        assert!(text.contains("第 5 页"), "{text}");
        assert!(
            text.contains("sequence transduction models"),
            "片段要带上下文：{text}"
        );

        // 中文词在正文页里（FTS 索引不含正文）：也走兜底。
        conn.execute(
            "INSERT INTO paper_pages(paper_id, page_no, text, text_hash) VALUES (1, 4, '这一页讲深度学习的落地。', 'x9')",
            [],
        )
        .expect("page");
        let text = call(&conn, &ui, "search_library", json!({ "query": "落地" })).expect("call");
        assert!(text.contains("第 4 页"), "{text}");

        // 什么都没有：明说。
        let text =
            call(&conn, &ui, "search_library", json!({ "query": "量子纠缠" })).expect("call");
        assert!(text.contains("没有命中"), "{text}");

        // 参数缺失：报错。
        assert!(call(&conn, &ui, "search_library", json!({})).is_err());
    }

    #[test]
    fn collections_tree_with_counts() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let text = call(&conn, &UiContext::new(), "list_collections", json!({})).expect("call");
        assert!(text.contains("未分组（1 篇）"), "{text}");
        assert!(text.contains("综述（1 篇）"), "{text}");
        assert!(text.contains("经典（0 篇）"), "{text}");
        assert!(text.contains("共 2 篇"), "{text}");
        // 子目录缩进在父目录后面。
        let overview = text.find("综述").expect("综述");
        let classic = text.find("经典").expect("经典");
        assert!(classic > overview);
    }

    #[test]
    fn paper_meta_lists_fields_and_missing_ids() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let text = call(
            &conn,
            &UiContext::new(),
            "get_paper_meta",
            json!({ "paper_ids": [2, 99] }),
        )
        .expect("call");
        assert!(text.contains("Attention Is All You Need"), "{text}");
        assert!(text.contains("第 7 页 / 共 15 页"), "{text}");
        assert!(text.contains("在库里找不到：99"), "{text}");
        assert!(
            call(
                &conn,
                &UiContext::new(),
                "get_paper_meta",
                json!({ "paper_ids": [] })
            )
            .is_err()
        );
    }

    #[test]
    fn read_pages_caps_at_ten_and_reports_gaps_and_continuation() {
        let (conn, _dir) = migrated();
        seed(&conn);
        // 只缓存了 5–7 页；要 5–14 页：一次只给 10 页（这里到 14 反而被 10 页上限截到 14？5..=14 是 10 页，正好）。
        let text = call(
            &conn,
            &UiContext::new(),
            "read_paper_text",
            json!({ "paper_id": 2, "from_page": 5, "to_page": 15 }),
        )
        .expect("call");
        assert!(text.contains("【第 5 页】"), "{text}");
        assert!(text.contains("【第 7 页】"), "{text}");
        assert!(!text.contains("【第 8 页】"), "{text}");
        assert!(text.contains("第 8、9、10"), "缺页要列出来：{text}");
        assert!(
            text.contains("从第 15 页继续"),
            "超过 10 页要提示续读：{text}"
        );
        // 再要 40 页：同样只给 10 页。
        let text = call(
            &conn,
            &UiContext::new(),
            "read_paper_text",
            json!({ "paper_id": 2, "from_page": 1, "to_page": 40 }),
        )
        .expect("call");
        assert!(text.contains("从第 11 页继续"), "{text}");
        assert!(text.contains("第 1、2、3、4、8"), "{text}");
        // 不存在的文献。
        assert!(
            call(
                &conn,
                &UiContext::new(),
                "read_paper_text",
                json!({ "paper_id": 9 })
            )
            .is_err()
        );
        // 全没缓存的文献。
        let text = call(
            &conn,
            &UiContext::new(),
            "read_paper_text",
            json!({ "paper_id": 1, "from_page": 1, "to_page": 3 }),
        )
        .expect("call");
        assert!(text.contains("还没有文本缓存"), "{text}");
    }

    #[test]
    fn notes_filter_by_page_and_report_empty() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let text = call(
            &conn,
            &UiContext::new(),
            "read_notes",
            json!({ "paper_id": 1 }),
        )
        .expect("call");
        assert!(text.contains("第 2 页"), "{text}");
        assert!(text.contains("自注意力"), "{text}");
        let text = call(
            &conn,
            &UiContext::new(),
            "read_notes",
            json!({ "paper_id": 1, "page": 9 }),
        )
        .expect("call");
        assert!(text.contains("第 9 页还没有笔记"), "{text}");
        let text = call(
            &conn,
            &UiContext::new(),
            "read_notes",
            json!({ "paper_id": 2 }),
        )
        .expect("call");
        assert!(text.contains("还没有笔记"), "{text}");
    }

    #[test]
    fn translations_report_done_and_pending_segments() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let text = call(
            &conn,
            &UiContext::new(),
            "read_translation",
            json!({ "paper_id": 1 }),
        )
        .expect("call");
        assert!(text.contains("1/2 段已完成"), "{text}");
        assert!(text.contains("段 0：基于深度学习的检索。"), "{text}");
        assert!(text.contains("段 1：（pending，还没有译文）"), "{text}");
        let text = call(
            &conn,
            &UiContext::new(),
            "read_translation",
            json!({ "paper_id": 2 }),
        )
        .expect("call");
        assert!(text.contains("还没有整篇翻译的记录"), "{text}");
    }

    #[test]
    fn reading_status_classifies_papers() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let text = call(&conn, &UiContext::new(), "get_reading_status", json!({})).expect("call");
        assert!(text.contains("在读（1）"), "{text}");
        assert!(text.contains("基于深度学习的文本检索"), "{text}");
        assert!(text.contains("未读（1"), "{text}");
        assert!(text.contains("Attention Is All You Need"), "{text}");
        assert!(text.contains("最近变动"), "{text}");
    }

    #[test]
    fn session_context_reads_the_ui_snapshot() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let ui = UiContext::new();
        let text = call(&conn, &ui, "get_session_context", json!({})).expect("call");
        assert!(text.contains("没有打开任何文献"), "{text}");
        ui.update(Some(2), 6, "  self-attention  ");
        let text = call(&conn, &ui, "get_session_context", json!({})).expect("call");
        assert!(text.contains("《Attention Is All You Need》"), "{text}");
        assert!(text.contains("第 6 页"), "{text}");
        assert!(text.contains("> self-attention"), "{text}");
        // 划选清掉后不再出现。
        ui.update(Some(2), 6, "");
        let text = call(&conn, &ui, "get_session_context", json!({})).expect("call");
        assert!(text.contains("当前没有划选的文字"), "{text}");
    }

    #[test]
    fn results_are_capped_at_twenty_thousand_chars_with_a_hint() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let long = "长".repeat(40_000);
        conn.execute(
            "INSERT INTO paper_pages(paper_id, page_no, text, text_hash) VALUES (1, 1, ?1, 'big')",
            [&long],
        )
        .expect("page");
        let text = call(
            &conn,
            &UiContext::new(),
            "read_paper_text",
            json!({ "paper_id": 1, "from_page": 1, "to_page": 1 }),
        )
        .expect("call");
        let (capped, truncated) = cap_result_chars(&text);
        assert!(truncated);
        assert!(capped.chars().count() < text.chars().count());
        assert!(capped.contains("已截断"), "{capped}");
        assert!(capped.chars().count() > RESULT_CHAR_CAP.saturating_sub(100));
        // 短文本原样。
        let (same, truncated) = cap_result_chars("短文本");
        assert_eq!((same.as_str(), truncated), ("短文本", false));
    }
}
