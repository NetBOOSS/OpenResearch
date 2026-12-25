//! 八个只读工具的实现（二期 D4）。工具本体全在主应用 Rust 侧，复用现有数据层
//! （FTS 检索、目录、文献、页文本、笔记、译文）；这里只做「参数校验 → 查询 →
//! 拼给模型看的文本」。返回的文本由服务端统一截到 [`RESULT_CHAR_CAP`] 个字符。
//!
//! 与设计 5.2 的一处偏差：`read_translation` 的入参用段号（`fromSegment` / `toSegment`）
//! 而不是页码——`translations` 表只有 `segment_index`，没有页映射，按页过滤做不出来。

use rusqlite::{Connection, OptionalExtension};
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
/// 检索结果里一篇文献最多带几个正文页码（其余的只报总数）。
const PAGE_HITS_PER_PAPER: usize = 5;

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

/// 检索结果里一篇文献一行的用料。
struct PaperHit {
    id: i64,
    title: String,
    /// 出现的位置：「标题」「第 5 页笔记」「正文第 2、5 页」……同一篇的并在一起。
    places: Vec<String>,
    /// 第一条片段（只有元数据被 LIKE 扫到时没有片段，留空）。
    snippet: String,
}

/// 同一篇文献的多处命中并成一条。
fn merge_hit(papers: &mut Vec<PaperHit>, id: i64, title: &str, place: String, snippet: String) {
    match papers.iter_mut().find(|paper| paper.id == id) {
        Some(paper) => {
            if !paper.places.contains(&place) {
                paper.places.push(place);
            }
        }
        None => papers.push(PaperHit {
            id,
            title: title.trim().to_string(),
            places: vec![place],
            snippet,
        }),
    }
}

/// search_library：标题 / 作者 / 期刊 / 备注 / 笔记走全文索引（[`crate::search::search`]），
/// 正文页每次都用 LIKE 扫一遍（索引里没有正文），两边按文献并成一行、带上位置。
///
/// 只在索引没命中时才扫正文是不够的：标题里带 X 的文献会把别的文献正文里的 X 挡掉，
/// 而「库里哪些文献提到 X」多半问的正是正文。索引一条都没命中时，元数据和笔记也用
/// LIKE 再扫一遍兜底（分词切不中的词，比如单个汉字）。
fn search_library(conn: &Connection, args: &Value) -> Result<String, String> {
    let query = query_arg(args)?;
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(8)
        .clamp(1, LIST_CAP as u64) as i64;
    let needle = format!("%{}%", escape_like(&query));

    let hits = crate::search::search(conn, &query, limit).map_err(|e| format!("检索失败：{e}"))?;
    let field_names = [
        ("title", "标题"),
        ("authors", "作者"),
        ("journal", "期刊"),
        ("remarks", "备注"),
        ("note", "笔记"),
    ];
    let mut papers: Vec<PaperHit> = Vec::new();
    for hit in &hits {
        let field_label = field_names
            .iter()
            .find(|(key, _)| *key == hit.field)
            .map(|(_, label)| *label)
            .unwrap_or("元数据");
        let place = match hit.page {
            Some(page) => format!("第 {page} 页笔记"),
            None => field_label.to_string(),
        };
        merge_hit(
            &mut papers,
            hit.paper_id,
            &hit.title,
            place,
            hit.snippet.clone(),
        );
    }
    for (id, title, place, snippet) in like_over_pages(conn, &needle, &query)? {
        merge_hit(&mut papers, id, &title, place, snippet);
    }
    if hits.is_empty() {
        like_over_meta_and_notes(conn, &needle, &query, limit, &mut papers)?;
    }

    if papers.is_empty() {
        return Ok(format!(
            "检索「{query}」没有命中（元数据、笔记、已缓存的正文页里都没有）。"
        ));
    }
    let total = papers.len();
    let mut out = format!("检索「{query}」命中 {total} 篇：\n");
    for (index, paper) in papers.iter().take(LIST_CAP).enumerate() {
        out.push_str(&format!(
            "{}. 《{}》（id={}，{}）",
            index + 1,
            paper.title,
            paper.id,
            paper.places.join("；")
        ));
        if !paper.snippet.is_empty() {
            out.push_str(&format!("：{}", paper.snippet));
        }
        out.push('\n');
    }
    if total > LIST_CAP {
        out.push_str("（只列了前 12 篇；要更准请换更具体的关键词。）\n");
    }
    if hits.is_empty() {
        out.push_str("（标题和笔记的全文索引没有命中，以上是直接扫出来的。）\n");
    }
    Ok(out)
}

/// 正文页的 LIKE 命中按文献归并后的样子。
struct PageGroup {
    id: i64,
    title: String,
    /// 带出来的页码（一篇最多 [`PAGE_HITS_PER_PAPER`] 个）。
    pages: Vec<i64>,
    /// 这篇一共几页命中（可能比带出来的多）。
    matches: i64,
    snippet: String,
}

/// LIKE 扫正文页：这正是「谁提到过 X」要的出处，所以页码都带上。一篇最多带
/// [`PAGE_HITS_PER_PAPER`] 个页码，免得一篇长文把整次结果占满；凑够 [`LIST_CAP`] 篇
/// 就不往下扫了。返回（文献 id，标题，位置说明，片段）。
fn like_over_pages(
    conn: &Connection,
    needle: &str,
    query: &str,
) -> Result<Vec<(i64, String, String, String)>, String> {
    let sql = "SELECT p.id, p.title, pp.page_no, pp.text
               FROM paper_pages pp JOIN papers p ON p.id = pp.paper_id
               WHERE pp.text LIKE ?1
               ORDER BY p.id, pp.page_no";
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| format!("正文检索失败：{e}"))?;
    let mut rows = stmt
        .query(rusqlite::params![needle])
        .map_err(|e| format!("正文检索失败：{e}"))?;
    let mut groups: Vec<PageGroup> = Vec::new();
    while let Some(row) = rows.next().map_err(|e| format!("正文检索失败：{e}"))? {
        let id: i64 = row.get(0).map_err(|e| format!("正文检索失败：{e}"))?;
        let page: i64 = row.get(2).map_err(|e| format!("正文检索失败：{e}"))?;
        if groups.last().is_none_or(|group| group.id != id) {
            if groups.len() == LIST_CAP {
                break;
            }
            let title: String = row.get(1).map_err(|e| format!("正文检索失败：{e}"))?;
            let text: String = row.get(3).map_err(|e| format!("正文检索失败：{e}"))?;
            groups.push(PageGroup {
                id,
                title,
                pages: vec![page],
                matches: 1,
                snippet: around(&text, query),
            });
            continue;
        }
        let group = groups.last_mut().expect("上面刚确认过最后一组是这篇");
        group.matches += 1;
        if group.pages.len() < PAGE_HITS_PER_PAPER {
            group.pages.push(page);
        }
    }
    Ok(groups
        .into_iter()
        .map(|group| {
            let listed = group
                .pages
                .iter()
                .map(|page| page.to_string())
                .collect::<Vec<_>>()
                .join("、");
            let place = if group.matches > group.pages.len() as i64 {
                format!("正文第 {listed} 页等 {} 页", group.matches)
            } else {
                format!("正文第 {listed} 页")
            };
            (group.id, group.title, place, group.snippet)
        })
        .collect())
}

/// 全文索引一条都没命中时的兜底：元数据和笔记也用 LIKE 扫一遍，并进 `papers`。
fn like_over_meta_and_notes(
    conn: &Connection,
    needle: &str,
    query: &str,
    limit: i64,
    papers: &mut Vec<PaperHit>,
) -> Result<(), String> {
    let mut stmt = conn
        .prepare(
            "SELECT p.id, p.title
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
        merge_hit(
            papers,
            id,
            &title,
            "元数据里出现".to_string(),
            String::new(),
        );
    }
    let mut stmt = conn
        .prepare(
            "SELECT n.paper_id, p.title, n.page, n.content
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
        merge_hit(
            papers,
            paper_id,
            &title,
            format!("第 {page} 页笔记"),
            around(&content, query),
        );
    }
    Ok(())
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
    // 树形输出：按 parent 建层，深度不设上限（目录一般不深）。顶层目录和「未分组」
    // 对齐（深度 0），子目录缩进在父目录下面。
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
    walk(&mut out, None, 0, &collections, &count_of);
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

/// 这篇文献在不在库里，顺便取它在工具输出里的叫法：《标题》（id=N）。
///
/// 只写 id 的话模型没法把「读了第 5–7 页」对到文献名上，给出处会缺一半。
fn require_paper(conn: &Connection, paper_id: i64) -> Result<String, String> {
    let title: String = conn
        .query_row(
            "SELECT title FROM papers WHERE id = ?1",
            [paper_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("文献不存在：id={paper_id}"))?;
    Ok(format!("《{}》（id={paper_id}）", title.trim()))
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
    let label = require_paper(conn, paper_id)?;
    // 总页数可能还不知道（没在阅读器里打开过）：不知道就说未知，不能当成「文献不存在」。
    let total_pages: Option<i64> = conn
        .query_row(
            "SELECT total_pages FROM papers WHERE id = ?1",
            [paper_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let capped_to = (from + PAGE_SPAN_CAP - 1).min(to);
    let pages = crate::paper::pages::page_texts_in_range(conn, paper_id, from, capped_to)?;
    let mut out = String::new();
    if pages.is_empty() {
        out.push_str(&format!(
            "{label}第 {from}–{capped_to} 页还没有文本缓存。文献要在阅读器里打开过一次才会有页文本。"
        ));
        return Ok(out);
    }
    let have: Vec<i64> = pages.iter().map(|page| page.page_no).collect();
    out.push_str(&format!(
        "{label}第 {from}–{capped_to} 页（缓存到第 {} 页，共 {} 页）的原文：\n\n",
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
    let label = require_paper(conn, paper_id)?;
    let notes = crate::note::list(conn, paper_id)?;
    let picked: Vec<_> = notes
        .iter()
        .filter(|note| page.is_none_or(|page| note.page == page))
        .collect();
    if picked.is_empty() {
        return Ok(match page {
            Some(page) => format!("{label}第 {page} 页还没有笔记。"),
            None => format!("{label}还没有笔记。"),
        });
    }
    let mut out = format!("{label}的笔记：\n");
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
    let label = require_paper(conn, paper_id)?;
    let segments = crate::translate::list_segments(conn, paper_id)?;
    if segments.is_empty() {
        return Ok(format!("{label}还没有整篇翻译的记录。"));
    }
    let picked: Vec<_> = segments
        .iter()
        .filter(|segment| (from..=to).contains(&segment.segment_index))
        .collect();
    if picked.is_empty() {
        return Ok(format!(
            "{label}段 {from}–{to} 之间没有译文段（全文共 {} 段，段号从 0 开始）。",
            segments.len()
        ));
    }
    let done: usize = picked
        .iter()
        .filter(|segment| segment.status == "done" && !segment.translated_text.is_empty())
        .count();
    if done == 0 {
        return Ok(format!(
            "{label}段 {from}–{to} 范围内还没有完成翻译的段（共 {} 段，状态都在 {}）。",
            picked.len(),
            picked
                .first()
                .map(|segment| segment.status.as_str())
                .unwrap_or("pending")
        ));
    }
    let mut out = format!(
        "{label}的译文（段 {from} 起，范围里 {done}/{} 段已完成）：\n",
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
    fn search_takes_title_and_note_hits_from_the_index() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let ui = UiContext::new();

        // 标题：全文索引。
        let text =
            call(&conn, &ui, "search_library", json!({ "query": "文本检索" })).expect("call");
        assert!(text.contains("命中 1 篇"), "{text}");
        assert!(
            text.contains("《基于深度学习的文本检索》（id=1，标题）"),
            "{text}"
        );

        // 笔记：带页码。
        let text =
            call(&conn, &ui, "search_library", json!({ "query": "自注意力" })).expect("call");
        assert!(text.contains("（id=1，第 2 页笔记）"), "{text}");

        // 什么都没有：明说。
        let text =
            call(&conn, &ui, "search_library", json!({ "query": "量子纠缠" })).expect("call");
        assert!(text.contains("没有命中"), "{text}");

        // 参数缺失：报错。
        assert!(call(&conn, &ui, "search_library", json!({})).is_err());
    }

    #[test]
    fn body_pages_are_always_scanned_and_merged_per_paper() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let ui = UiContext::new();

        // 索引没命中的英文片段：正文页扫出来，带页码和上下文片段。
        let text = call(
            &conn,
            &ui,
            "search_library",
            json!({ "query": "transduction" }),
        )
        .expect("call");
        assert!(
            text.contains("《Attention Is All You Need》（id=2，正文第 5 页）"),
            "{text}"
        );
        assert!(
            text.contains("sequence transduction models"),
            "片段要带上下文：{text}"
        );
        assert!(text.contains("全文索引没有命中"), "{text}");

        // 一篇多处命中：页码都带上。
        let text = call(
            &conn,
            &ui,
            "search_library",
            json!({ "query": "self-attention" }),
        )
        .expect("call");
        assert!(text.contains("正文第 5、7 页"), "{text}");

        // 标题里带关键词的是甲，正文里带的还有乙：只报甲就把乙漏了，两边都要报。
        conn.execute(
            "INSERT INTO paper_pages(paper_id, page_no, text, text_hash)
             VALUES (2, 9, '早期文本检索的综述。', 'x8')",
            [],
        )
        .expect("page");
        let text =
            call(&conn, &ui, "search_library", json!({ "query": "文本检索" })).expect("call");
        assert!(text.contains("命中 2 篇"), "{text}");
        assert!(
            text.contains("《基于深度学习的文本检索》（id=1，标题）"),
            "{text}"
        );
        assert!(
            text.contains("《Attention Is All You Need》（id=2，正文第 9 页）"),
            "{text}"
        );
        assert!(!text.contains("全文索引没有命中"), "{text}");

        // 同一篇既在标题里、又在正文里：并成一行，两个位置都报。
        conn.execute(
            "INSERT INTO paper_pages(paper_id, page_no, text, text_hash)
             VALUES (1, 4, '本文综述了文本检索的经典方法。', 'x9')",
            [],
        )
        .expect("page");
        let text =
            call(&conn, &ui, "search_library", json!({ "query": "文本检索" })).expect("call");
        assert!(text.contains("（id=1，标题；正文第 4 页）"), "{text}");
    }

    #[test]
    fn body_hits_cap_the_pages_listed_per_paper() {
        let (conn, _dir) = migrated();
        seed(&conn);
        for page in 1..=8 {
            conn.execute(
                "INSERT INTO paper_pages(paper_id, page_no, text, text_hash)
                 VALUES (1, ?1, 'zzq-marker appears here.', ?2)",
                rusqlite::params![page, format!("m{page}")],
            )
            .expect("page");
        }
        let text = call(
            &conn,
            &UiContext::new(),
            "search_library",
            json!({ "query": "zzq-marker" }),
        )
        .expect("call");
        assert!(text.contains("正文第 1、2、3、4、5 页等 8 页"), "{text}");
    }

    #[test]
    fn metadata_falls_back_to_like_when_the_index_has_no_hit() {
        let (conn, _dir) = migrated();
        seed(&conn);
        // 单个汉字切不出 bigram，索引查不到：元数据用 LIKE 兜底也要能查到。
        let text = call(
            &conn,
            &UiContext::new(),
            "search_library",
            json!({ "query": "检" }),
        )
        .expect("call");
        assert!(
            text.contains("《基于深度学习的文本检索》（id=1，元数据里出现）"),
            "{text}"
        );
        assert!(text.contains("全文索引没有命中"), "{text}");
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
        // 顶层目录和「未分组」对齐，不被缩进成它的子目录；子目录才缩进。
        assert!(text.contains("\n- 综述（1 篇）"), "{text}");
        assert!(text.contains("\n  - 经典（0 篇）"), "{text}");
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
        // 只缓存了 5–7 页；要 5–15 页：一次只给 10 页（到第 14 页），缺的页列出来，并提示从第 15 页续读。
        let text = call(
            &conn,
            &UiContext::new(),
            "read_paper_text",
            json!({ "paper_id": 2, "from_page": 5, "to_page": 15 }),
        )
        .expect("call");
        assert!(text.contains("【第 5 页】"), "{text}");
        assert!(text.contains("【第 7 页】"), "{text}");
        // 指代文献用《标题》（id=N），不只写 id：模型要靠它给出处。
        assert!(
            text.contains("《Attention Is All You Need》（id=2）"),
            "{text}"
        );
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
        assert!(
            text.contains("《基于深度学习的文本检索》（id=1）"),
            "{text}"
        );
        let text = call(
            &conn,
            &UiContext::new(),
            "read_notes",
            json!({ "paper_id": 2 }),
        )
        .expect("call");
        assert!(
            text.contains("《Attention Is All You Need》（id=2）还没有笔记"),
            "{text}"
        );
        // 库里没有的文献如实报错，不说「还没有笔记」。
        assert!(
            call(
                &conn,
                &UiContext::new(),
                "read_notes",
                json!({ "paper_id": 9 })
            )
            .is_err()
        );
    }

    #[test]
    fn papers_with_an_unknown_page_count_are_still_readable() {
        let (conn, _dir) = migrated();
        seed(&conn);
        // 联调库里的真实形状：导入过、没在阅读器里打开过，总页数还不知道。
        conn.execute("UPDATE papers SET total_pages = NULL WHERE id = 2", [])
            .expect("clear total pages");
        let text = call(
            &conn,
            &UiContext::new(),
            "read_paper_text",
            json!({ "paper_id": 2, "from_page": 5, "to_page": 7 }),
        )
        .expect("总页数未知也要能读");
        assert!(text.contains("共 未知 页"), "{text}");
        assert!(text.contains("【第 5 页】"), "{text}");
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
        assert!(
            text.contains("《基于深度学习的文本检索》（id=1）的译文"),
            "{text}"
        );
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
        assert!(
            text.contains("《Attention Is All You Need》（id=2）"),
            "{text}"
        );
        assert!(
            call(
                &conn,
                &UiContext::new(),
                "read_translation",
                json!({ "paper_id": 9 })
            )
            .is_err()
        );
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
