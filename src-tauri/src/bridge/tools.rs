//! 工具本体的实现（二期 D4 八个只读；E1–E5 加引用标记与四个联动 / 写工具）。
//! 工具本体全在主应用 Rust 侧，复用现有数据层（FTS 检索、目录、文献、页文本、笔记、
//! 译文、导入）；这里只做「参数校验 → 查询 / 写入 → 拼给模型看的文本」。返回的文本由
//! 服务端统一截到 [`RESULT_CHAR_CAP`] 个字符。
//!
//! 与设计 5.2 的两处偏差（PM 已批）：`read_translation` 的入参用段号（`translations`
//! 表没有页映射）；`search_library` 的正文页每次都 LIKE 扫并与索引结果按文献合并。
//!
//! 引用标记（设计 7.2）：凡是带页码的原文 / 笔记段落都附 `ref:<paper_id>#p<页码>`
//! （标题这类没有页的附 `ref:<paper_id>`）。系统提示要求模型在结论后转述这些标记，
//! 前端把它们渲染成可点击的芯片。
//!
//! 写与交互工具（`ask_user` / `append_note` / `import_papers`）经 [`ToolContext::perms`]
//! 弹确认框等读者点头；`open_paper` 的跳转由前端拿工具调用参数自己做（同一份事件流
//! 里就有参数），桥这边只负责校验与回话。
//!
//! 权限档（三期 R5-A/A4）：要不要弹确认框由会话的权限档决定，矩阵只有一个地方——
//! [`needs_confirmation`]。「接受编辑」起写笔记自动通过，「替我批准」起入库也自动通过，
//! 「完全访问」连联网检索也放行。外部检索（`search_academic`）的 HTTP 在 sidecar 里，
//! 所以 sidecar 执行它之前先调桥的内部闸 [`EXTERNAL_SEARCH_GATE`]。

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;

use super::UiContext;
use super::permissions::{PermissionAnswer, PermissionHub};
use crate::chat::PermissionLevel;

/// 设计点名的八个只读工具：不要读者确认，执行上限也短。二期外部 Agent 经 `mcp-serve`
/// 只拿得到这八个（mcp-serve 已在三期 R2/T1 退役，「只读」的口径照旧保留）。
pub const READ_ONLY_TOOL_NAMES: [&str; 9] = [
    "search_library",
    "list_collections",
    "get_paper_meta",
    "read_paper_text",
    "read_notes",
    "read_translation",
    "get_reading_status",
    "get_session_context",
    "get_knowledge_graph",
];

/// 联动与写工具（二期 E2/E3/E5）：要读者确认，外部接入曾不给（外部接入已退役）。
/// 三期 R5-A/A4 起确认与否跟着会话的权限档走（见 [`needs_confirmation`]）。
pub const INTERACTIVE_TOOL_NAMES: [&str; 4] =
    ["open_paper", "ask_user", "append_note", "import_papers"];

/// 外部检索的闸（三期 R5-A/A4）。不是给模型调的：模型的白名单（sidecar 的 AGENT_TOOLS）
/// 里没有它，sidecar 在执行 `search_academic` 之前先调它一次，桥按会话的权限档决定
/// 「直接放行」还是「先问读者」，应答里用 `granted` 明说。
pub const EXTERNAL_SEARCH_GATE: &str = "external_search";

/// 桥认识的所有工具（13 个给模型的 + 内部闸）。
pub const TOOL_NAMES: [&str; 14] = [
    READ_ONLY_TOOL_NAMES[0],
    READ_ONLY_TOOL_NAMES[1],
    READ_ONLY_TOOL_NAMES[2],
    READ_ONLY_TOOL_NAMES[3],
    READ_ONLY_TOOL_NAMES[4],
    READ_ONLY_TOOL_NAMES[5],
    READ_ONLY_TOOL_NAMES[6],
    READ_ONLY_TOOL_NAMES[7],
    READ_ONLY_TOOL_NAMES[8],
    INTERACTIVE_TOOL_NAMES[0],
    INTERACTIVE_TOOL_NAMES[1],
    INTERACTIVE_TOOL_NAMES[2],
    INTERACTIVE_TOOL_NAMES[3],
    EXTERNAL_SEARCH_GATE,
];

/// 这个桥认不认这个工具。
pub fn is_known_tool(tool: &str) -> bool {
    TOOL_NAMES.contains(&tool)
}

/// 单个工具的执行上限：只读工具很快（15 秒顶天）；要读者确认的工具得把「等点头 +
/// 干活」都算上（import 还要下载 PDF）；外部检索的闸也可能等读者点头。
pub fn tool_timeout(tool: &str) -> Duration {
    if INTERACTIVE_TOOL_NAMES.contains(&tool) || tool == EXTERNAL_SEARCH_GATE {
        super::INTERACTIVE_TOOL_TIMEOUT
    } else {
        super::TOOL_TIMEOUT
    }
}

/// 权限矩阵（三期 R5-A/A4，owner 验收意见 18）：这一档下这个工具执行前要不要先问读者。
/// 要改口径只动这一个函数；四档 × 四个工具的对照在下面的测试里钉着。
///
/// | 工具                      | 请求批准 | 接受编辑 | 替我批准 | 完全访问 |
/// | ------------------------- | -------- | -------- | -------- | -------- |
/// | ask_user（向读者提问）     | 问       | 问       | 问       | 问       |
/// | append_note（写笔记）      | 问       | 自动     | 自动     | 自动     |
/// | import_papers（入库）      | 问       | 问       | 自动     | 自动     |
/// | external_search（联网检索） | 问       | 问       | 问       | 自动     |
///
/// ask_user 哪一档都问：它本身就是向读者提问，不是替读者把关。四档各自有别靠的是最后
/// 两行——「替我批准」之后唯一还被拦的是联网检索，到「完全访问」才全放开。只读工具
/// 不在这一栏里（从不设防）。
pub fn needs_confirmation(permission: PermissionLevel, tool: &str) -> bool {
    // 到哪一档（1–4）才不用问。
    let auto_from: u8 = match tool {
        "append_note" => 2,
        "import_papers" => 3,
        EXTERNAL_SEARCH_GATE => 4,
        // 向读者提问永远要问；只读工具与不认识的名字不用问。
        "ask_user" => 5,
        _ => 1,
    };
    (permission as u8) + 1 < auto_from
}

/// 工具执行时要用的旁路状态。数据库以 [`Db`] 传入：工具自己决定什么时候拿锁——
/// 要读者确认的工具必须**先放锁再等确认**（等确认的几十秒里不能堵住全应用的命令），
/// 确认完为写库再拿一次。
pub struct ToolContext<'a> {
    pub db: &'a crate::db::Db,
    pub ui: &'a UiContext,
    pub perms: &'a PermissionHub,
    /// 库根目录（import_papers 复用一期导入要用）。
    pub library_root: &'a Path,
    /// 这一轮会话的作用域（三期 R4/T4 的安全边界，见 []）。
    pub scope: SessionScope,
    /// 这一轮会话的权限档（三期 R5-A/A4）：写工具与联网检索要不要先问读者。
    pub permission: PermissionLevel,
}

/// 会话的作用域（三期 R4/T4）：工具能读哪些文献由它决定，不靠提示词约定。
/// 老调用方没带 session_id（None）按软件级放行——能连上桥的只有 sidecar（令牌把着）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionScope {
    /// 软件级：全部文献。
    Software,
    /// 文档级：只有当前这篇。
    Document(i64),
    /// 目录级：该目录（含子目录）里的文献。
    Directory(i64),
}

impl SessionScope {
    fn describe(&self) -> String {
        match self {
            SessionScope::Software => "软件级（全部文献）".to_string(),
            SessionScope::Document(id) => format!("文档级（本文件 id={id}）"),
            SessionScope::Directory(id) => format!("目录级（本目录 id={id} 及其子目录）"),
        }
    }
}

/// 会话 id → 作用域。会话查不到（已删 / 没带）按软件级：口径与 R4 之前一致。
pub fn resolve_scope(conn: &Connection, session_id: Option<i64>) -> SessionScope {
    let Some(id) = session_id else {
        return SessionScope::Software;
    };
    conn.query_row(
        "SELECT scope, paper_id, collection_id FROM chat_sessions WHERE id = ?1",
        [id],
        |row| {
            let scope: String = row.get(0)?;
            Ok(match scope.as_str() {
                "document" => row
                    .get::<_, Option<i64>>(1)?
                    .map(SessionScope::Document)
                    .unwrap_or(SessionScope::Software),
                "directory" => row
                    .get::<_, Option<i64>>(2)?
                    .map(SessionScope::Directory)
                    .unwrap_or(SessionScope::Software),
                _ => SessionScope::Software,
            })
        },
    )
    .unwrap_or(SessionScope::Software)
}

/// 作用域允许的文献 id 集合；None = 不限（软件级）。
fn allowed_paper_ids(conn: &Connection, scope: &SessionScope) -> Result<Option<Vec<i64>>, String> {
    match scope {
        SessionScope::Software => Ok(None),
        SessionScope::Document(paper_id) => Ok(Some(vec![*paper_id])),
        SessionScope::Directory(collection_id) => {
            let mut stmt = conn
                .prepare(
                    "WITH RECURSIVE subtree(id) AS (
                         SELECT ?1
                         UNION ALL
                         SELECT c.id FROM collections c JOIN subtree s ON c.parent_id = s.id
                     )
                     SELECT p.id FROM papers p
                     WHERE p.collection_id IN (SELECT id FROM subtree)",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([collection_id], |row| row.get::<_, i64>(0))
                .map_err(|e| e.to_string())?;
            Ok(Some(
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())?,
            ))
        }
    }
}

/// 单个文献在不在作用域里；不在就 Err（调用方原样返回给模型，桥那头记审计）。
fn ensure_paper_allowed(
    conn: &Connection,
    scope: &SessionScope,
    paper_id: i64,
) -> Result<(), String> {
    match allowed_paper_ids(conn, scope)? {
        None => Ok(()),
        Some(ids) if ids.contains(&paper_id) => Ok(()),
        Some(_) => Err(format!(
            "越权：当前会话的作用域是 {}，文献 id={paper_id} 不在其中。已拒绝并记录审计。",
            scope.describe()
        )),
    }
}

/// 一组文献 id 都要在作用域里（get_paper_meta 这种批量入口）；有越权的整单拒绝。
fn ensure_papers_allowed(
    conn: &Connection,
    scope: &SessionScope,
    ids: &[i64],
) -> Result<(), String> {
    for id in ids {
        ensure_paper_allowed(conn, scope, *id)?;
    }
    Ok(())
}

/// 拿一下数据库连接做一段活（拿不到就报「数据库正忙」）。
fn with_conn<T>(
    db: &crate::db::Db,
    work: impl FnOnce(&Connection) -> Result<T, String>,
) -> Result<T, String> {
    let conn = db
        .lock()
        .map_err(|_| "数据库正忙，请稍后重试。".to_string())?;
    work(&conn)
}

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
/// `ask_user` / `append_note` 等读者点头的上限。
const PERMISSION_WAIT: Duration = Duration::from_secs(90);
/// `import_papers` 等读者点头的上限（后面还有下载的工夫）。
const IMPORT_PERMISSION_WAIT: Duration = Duration::from_secs(60);
/// `import_papers` 单次最多入库几篇（多了让模型分几次调）。
const IMPORT_ITEMS_CAP: usize = 4;
/// 单篇 PDF 的下载上限（从连接到读完正文）。实测这个网络到 arXiv 和会议站点只有几十
/// KB/s，25 秒下不完 1 MB 出头的论文，放宽到 60 秒。
const IMPORT_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(60);
/// 卡住判定：这么久没收到任何数据就放弃。比干等总上限快，也不误伤慢但在走的下载。
const IMPORT_STALL_TIMEOUT: Duration = Duration::from_secs(12);
/// 整次 `import_papers` 调用花在下载上的预算，从调起就算（含等读者确认）：桥这头交互
/// 工具 170 秒、sidecar 客户端 165 秒，要留出导入本身的时间。
const IMPORT_BUDGET: Duration = Duration::from_secs(100);
/// 下载下来的文件多大就不要了（正常论文 PDF 远小于这个数）。
const IMPORT_MAX_BYTES: u64 = 200 * 1024 * 1024;

/// 执行一个工具，返回给模型看的文本。参数不对 / 查询出错用 `Err`（会作为错误结果
/// 回给模型，并落审计）。「读者拒绝」不是错误：照样 `Ok`，让模型看到拒绝的说明。
pub fn dispatch(context: &ToolContext<'_>, tool: &str, args: &Value) -> Result<String, String> {
    // 只读工具全程快：统一在这里拿一次锁就够。
    let reads = [
        "search_library",
        "list_collections",
        "get_paper_meta",
        "read_paper_text",
        "read_notes",
        "read_translation",
        "get_reading_status",
        "get_session_context",
        "get_knowledge_graph",
        "open_paper",
    ];
    if reads.contains(&tool) {
        return with_conn(context.db, |conn| match tool {
            "search_library" => search_library(conn, args, &context.scope),
            "list_collections" => list_collections(conn, &context.scope),
            "get_paper_meta" => get_paper_meta(conn, args, &context.scope),
            "read_paper_text" => read_paper_text(conn, args, &context.scope),
            "read_notes" => read_notes(conn, args, &context.scope),
            "read_translation" => read_translation(conn, args, &context.scope),
            "get_reading_status" => reading_status(conn),
            "get_session_context" => session_context(conn, context.ui),
            "get_knowledge_graph" => knowledge_graph(conn, args, &context.scope, context.ui),
            "open_paper" => open_paper(conn, args, &context.scope),
            other => Err(format!("未知的工具：{other}")),
        });
    }
    match tool {
        // ask_user 一点库都不碰：问题与备选都在参数里。
        "ask_user" => ask_user(context.perms, args),
        // append_note / import_papers：先拿锁校验，放锁等确认，确认后再拿锁干活。
        "append_note" => append_note(context, args),
        "import_papers" => import_papers(context, args),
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
fn search_library(conn: &Connection, args: &Value, scope: &SessionScope) -> Result<String, String> {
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
            Some(page) => format!("第 {page} 页笔记（ref:{}#p{page}）", hit.paper_id),
            None => format!("{field_label}（ref:{}）", hit.paper_id),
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
    // 作用域（R4/T4）：命中里不属于这个会话能读的文献直接滤掉，模型看不到它们存在。
    if let Some(allowed) = allowed_paper_ids(conn, scope)? {
        papers.retain(|paper| allowed.contains(&paper.id));
    }

    let hint = other_language_hint(&query);
    if papers.is_empty() {
        return Ok(match hint {
            Some(hint) => {
                format!("检索「{query}」没有命中（元数据、笔记、已缓存的正文页里都没有）。{hint}")
            }
            None => "检索「{query}」没有命中（元数据、笔记、已缓存的正文页里都没有）。".to_string(),
        });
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
    if let Some(hint) = hint {
        out.push_str(hint);
    }
    Ok(out)
}

/// 关键词里有没有汉字。
fn has_han(query: &str) -> bool {
    query
        .chars()
        .any(|c| ('\u{3400}'..='\u{9FFF}').contains(&c) || ('\u{F900}'..='\u{FAFF}').contains(&c))
}

/// 检索结果末尾的提醒：关键词按原文匹配，一次只查得到一种语言写的内容（E8 的双语
/// 检索）。实测只靠系统提示时 claude 后端 8 轮里有 2 轮只查了英文，漏掉只有中文笔记
/// 命中的那篇——所以在结果里把「另一种语言也要查」直接说出来。两种文字都有的关键词
/// 不提醒。
fn other_language_hint(query: &str) -> Option<&'static str> {
    match (
        has_han(query),
        query.chars().any(|c| c.is_ascii_alphabetic()),
    ) {
        (true, false) => Some(
            "（关键词按原文匹配：中文关键词查不到用英文写的标题和正文。\
             同义的英文关键词也检索一次，两边的结果合起来再回答。）\n",
        ),
        (false, true) => Some(
            "（关键词按原文匹配：英文关键词查不到用中文写的笔记和备注。\
             同义的中文关键词也检索一次，两边的结果合起来再回答。）\n",
        ),
        _ => None,
    }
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
            let refs = group
                .pages
                .iter()
                .map(|page| format!("ref:{}#p{page}", group.id))
                .collect::<Vec<_>>()
                .join("、");
            let place = if group.matches > group.pages.len() as i64 {
                format!("正文第 {listed} 页等 {} 页（{refs}）", group.matches)
            } else {
                format!("正文第 {listed} 页（{refs}）")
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
            format!("元数据里出现（ref:{id}）"),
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
            format!("第 {page} 页笔记（ref:{paper_id}#p{page}）"),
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
fn list_collections(conn: &Connection, scope: &SessionScope) -> Result<String, String> {
    // 作用域（R4/T4）：目录级只看绑定的目录子树；文档级只看当前文献所在的那棵子树。
    let visible: Option<Vec<i64>> = match scope {
        SessionScope::Software => None,
        SessionScope::Directory(collection_id) => {
            let mut stmt = conn
                .prepare(
                    "WITH RECURSIVE subtree(id) AS (
                         SELECT ?1
                         UNION ALL
                         SELECT c.id FROM collections c JOIN subtree s ON c.parent_id = s.id
                     )
                     SELECT id FROM subtree",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([collection_id], |row| row.get::<_, i64>(0))
                .map_err(|e| e.to_string())?;
            Some(
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())?,
            )
        }
        SessionScope::Document(paper_id) => {
            let collection = conn
                .query_row(
                    "SELECT collection_id FROM papers WHERE id = ?1",
                    [paper_id],
                    |row| row.get::<_, Option<i64>>(0),
                )
                .optional()
                .map_err(|e| e.to_string())?
                .flatten();
            Some(collection.into_iter().collect())
        }
    };
    let is_visible = |id: i64| {
        visible
            .as_ref()
            .map(|ids| ids.contains(&id))
            .unwrap_or(true)
    };
    let collections = crate::collection::list_collections(conn)?
        .into_iter()
        .filter(|entry| is_visible(entry.id))
        .collect::<Vec<_>>();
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
    // 未分组只有在不限作用域（软件级）时才看得到；目录 / 文档级都只看各自的子树。
    let unassigned_visible = visible.is_none();
    let mut out = String::from("文献目录：\n");
    if unassigned_visible {
        out.push_str(&format!("- 未分组（{} 篇）\n", count_of(None)));
    }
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
    let total: i64 = counts
        .iter()
        .filter(|(key, _)| match key {
            Some(id) => is_visible(*id),
            None => unassigned_visible,
        })
        .map(|(_, count)| count)
        .sum();
    out.push_str(&format!("（此作用域里共 {total} 篇文献。）\n"));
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
fn get_paper_meta(conn: &Connection, args: &Value, scope: &SessionScope) -> Result<String, String> {
    let ids = paper_ids_arg(args)?;
    ensure_papers_allowed(conn, scope, &ids)?;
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
fn read_paper_text(
    conn: &Connection,
    args: &Value,
    scope: &SessionScope,
) -> Result<String, String> {
    let paper_id = args
        .get("paper_id")
        .or_else(|| args.get("paperId"))
        .and_then(Value::as_i64)
        .filter(|id| *id > 0)
        .ok_or_else(|| "缺少 paper_id 参数".to_string())?;
    ensure_paper_allowed(conn, scope, paper_id)?;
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
            "【第 {} 页｜ref:{paper_id}#p{}】\n{}\n\n",
            page.page_no,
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
fn read_notes(conn: &Connection, args: &Value, scope: &SessionScope) -> Result<String, String> {
    let paper_id = args
        .get("paper_id")
        .or_else(|| args.get("paperId"))
        .and_then(Value::as_i64)
        .filter(|id| *id > 0)
        .ok_or_else(|| "缺少 paper_id 参数".to_string())?;
    ensure_paper_allowed(conn, scope, paper_id)?;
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
            "第 {} 页（ref:{paper_id}#p{}，{}）：{}\n",
            note.page,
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
fn read_translation(
    conn: &Connection,
    args: &Value,
    scope: &SessionScope,
) -> Result<String, String> {
    let paper_id = args
        .get("paper_id")
        .or_else(|| args.get("paperId"))
        .and_then(Value::as_i64)
        .filter(|id| *id > 0)
        .ok_or_else(|| "缺少 paper_id 参数".to_string())?;
    ensure_paper_allowed(conn, scope, paper_id)?;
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

/// get_knowledge_graph（四期 M4）：按作用域读科研大脑的知识图谱。
///
/// 参数：`scope` 可省（默认会话作用域；document 取会话绑定的文献，软件级会话退到
/// 阅读器正开着的那篇）；`query` 给了就查实体（名子串命中 + 相邻三元组带出处），
/// 空则给摘要（篇数 / 实体数 / 关系数 / 高频实体 top10）；`limit` 是三元组条数上限
/// （默认 30，封顶 100）。**作用域在桥层强制**：请求的作用域必须 ⊆ 会话作用域，
/// 越权的整单拒绝（Err 落审计，与 R4 口径一致）。
fn knowledge_graph(
    conn: &Connection,
    args: &Value,
    scope: &SessionScope,
    ui: &UiContext,
) -> Result<String, String> {
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .filter(|limit| *limit > 0)
        .unwrap_or(30)
        .min(100) as usize;
    let requested = args.get("scope").and_then(Value::as_str);

    // 解析请求的作用域；越权（请求面比会话大）在这里拒绝。
    let effective: SessionScope = match requested {
        None => scope.clone(),
        Some("document") => match scope {
            SessionScope::Document(paper_id) => SessionScope::Document(*paper_id),
            _ => {
                // 软件级 / 目录级会话没绑定单篇：退到阅读器正开着的那篇（要在会话作用域里）。
                let paper_id = ui.snapshot().paper_id.ok_or_else(|| {
                    "文档级图谱需要文档级会话，或先打开一篇文献（当前两者都没有）。".to_string()
                })?;
                ensure_paper_allowed(conn, scope, paper_id)?;
                SessionScope::Document(paper_id)
            }
        },
        Some("directory") => match scope {
            SessionScope::Directory(collection_id) => SessionScope::Directory(*collection_id),
            _ => {
                return Err(format!(
                    "越权：目录级图谱只在目录级会话里可用，当前会话的作用域是 {}。已拒绝并记录审计。",
                    scope.describe()
                ))
            }
        },
        Some("software") => match scope {
            SessionScope::Software => SessionScope::Software,
            _ => {
                return Err(format!(
                    "越权：当前会话的作用域是 {}，看不到全库图谱。已拒绝并记录审计。",
                    scope.describe()
                ))
            }
        },
        Some(other) => {
            return Err(format!(
                "scope 参数只认 document / directory / software，收到「{other}」。"
            ))
        }
    };

    let paper_ids = allowed_paper_ids(conn, &effective)?;
    let scope_label = match &effective {
        SessionScope::Software => "全库".to_string(),
        SessionScope::Document(paper_id) => format!("《{}》", paper_title(conn, *paper_id)?),
        SessionScope::Directory(collection_id) => {
            format!("目录 id={collection_id}")
        }
    };

    if query.is_empty() {
        knowledge_graph_summary(conn, &paper_ids, &scope_label)
    } else {
        knowledge_graph_query(conn, &paper_ids, &scope_label, &query, limit)
    }
}

/** 一篇文献的标题（引用标记用）。 */
fn paper_title(conn: &Connection, paper_id: i64) -> Result<String, String> {
    conn.query_row("SELECT title FROM papers WHERE id = ?1", [paper_id], |row| {
        row.get::<_, String>(0)
    })
    .map(|title| title.trim().to_string())
    .map_err(|_| format!("文献 id={paper_id} 不在库里了"))
}

/** 作用域内的文献 id 列表（None = 全库，换成显式列表好拼 SQL）。 */
fn scope_paper_ids(conn: &Connection, ids: &Option<Vec<i64>>) -> Result<Vec<i64>, String> {
    match ids {
        Some(list) => Ok(list.clone()),
        None => {
            let mut stmt = conn
                .prepare("SELECT id FROM papers ORDER BY id")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |row| row.get::<_, i64>(0))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
        }
    }
}

/** 空查询：图谱摘要（首行是卡片标题）。 */
fn knowledge_graph_summary(
    conn: &Connection,
    ids: &Option<Vec<i64>>,
    scope_label: &str,
) -> Result<String, String> {
    let papers = scope_paper_ids(conn, ids)?;
    if papers.is_empty() {
        return Ok(format!(
            "知识图谱摘要 · {scope_label}：作用域里还没有文献，没有图谱。"
        ));
    }
    let placeholders = vec!["?"; papers.len()].join(",");

    // 逐篇的抽取覆盖（哪篇有图谱、哪篇还没抽）。
    let mut per_paper: Vec<(i64, String, i64, i64)> = Vec::new(); // (id, title, entities, relations)
    {
        let sql = format!(
            "SELECT p.id, p.title,
                    (SELECT COUNT(*) FROM kg_entities e WHERE e.paper_id = p.id),
                    (SELECT COUNT(*) FROM kg_relations r WHERE r.paper_id = p.id)
             FROM papers p WHERE p.id IN ({placeholders}) ORDER BY p.id"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(papers.iter().copied()), |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            per_paper.push(row.map_err(|e| e.to_string())?);
        }
    }
    let extracted: Vec<&(i64, String, i64, i64)> =
        per_paper.iter().filter(|(_, _, e, r)| e + r > 0).collect();
    let missing: Vec<&(i64, String, i64, i64)> =
        per_paper.iter().filter(|(_, _, e, r)| e + r == 0).collect();

    let mut out = format!(
        "知识图谱摘要 · {scope_label}：{} 篇文献，已抽取图谱 {} 篇、{} 个实体、{} 条关系。",
        per_paper.len(),
        extracted.len(),
        extracted.iter().map(|(_, _, e, _)| e).sum::<i64>(),
        extracted.iter().map(|(_, _, _, r)| r).sum::<i64>()
    );
    out.push_str("\n已抽取的文献：");
    for (id, title, entities, relations) in extracted.iter().take(10) {
        out.push_str(&format!(
            "\n- ref:{id}《{}》：{entities} 个实体 · {relations} 条关系",
            title.trim()
        ));
    }
    if !missing.is_empty() {
        out.push_str(&format!(
            "\n还没抽取图谱的 {} 篇：{}（可让读者在「知识」标签页里点「立即抽取」。）",
            missing.len(),
            missing
                .iter()
                .take(5)
                .map(|(id, title, _, _)| format!("id={id}《{}》", title.trim()))
                .collect::<Vec<_>>()
                .join("、")
        ));
    }

    // 高频实体 top10（归一名合并，提及数求和；名称取提及最多的写法）。
    let mut stmt = conn
        .prepare(&format!(
            "SELECT e.name, e.name_norm, SUM(e.mention_count) AS mentions,
                    COUNT(DISTINCT e.paper_id) AS papers
             FROM kg_entities e WHERE e.paper_id IN ({placeholders})
             GROUP BY e.name_norm
             ORDER BY mentions DESC, e.name_norm LIMIT 10"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(papers.iter().copied()), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut top: Vec<(String, String, i64, i64)> = Vec::new();
    for row in rows {
        top.push(row.map_err(|e| e.to_string())?);
    }
    if !top.is_empty() {
        out.push_str("\n高频实体（top 10）：");
        for (index, (name, _, mentions, papers)) in top.iter().enumerate() {
            out.push_str(&format!(
                "\n{}. {}（提及 {mentions} 次{}）",
                index + 1,
                name,
                if *papers > 1 {
                    format!("，{papers} 篇共有")
                } else {
                    String::new()
                }
            ));
        }
        out.push_str("\n（要看某个实体的关系用 query 参数查，例如 query=\"Graph-RAG\"。）");
    }
    Ok(out)
}

/** 带查询：命中实体 + 相邻三元组（带出处 ref）。 */
fn knowledge_graph_query(
    conn: &Connection,
    ids: &Option<Vec<i64>>,
    scope_label: &str,
    query: &str,
    limit: usize,
) -> Result<String, String> {
    let papers = scope_paper_ids(conn, ids)?;
    let placeholders = vec!["?"; papers.len()].join(",");
    let pattern = format!("%{}%", escape_like(query));

    // 命中实体：名字子串（LIKE，ASCII 不分大小写）或归一名精确等值（大小写 / 标点变体）。
    let mut stmt = conn
        .prepare(&format!(
            "SELECT e.id, e.paper_id, e.name, e.name_norm, e.mention_count
             FROM kg_entities e
             WHERE e.paper_id IN ({placeholders})
               AND (e.name LIKE ? COLLATE NOCASE OR e.name_norm = ? COLLATE NOCASE)
             ORDER BY e.mention_count DESC LIMIT 5"
        ))
        .map_err(|e| e.to_string())?;
    let needle = crate::brain::extract::normalize_entity(query);
    // 占位参数：先 papers（i64），再 LIKE 模式与归一名（String）——混型经 rusqlite 的 Value 传。
    let bind: Vec<rusqlite::types::Value> = papers
        .iter()
        .copied()
        .map(rusqlite::types::Value::from)
        .chain([
            rusqlite::types::Value::from(pattern.clone()),
            rusqlite::types::Value::from(needle),
        ])
        .collect();
    let rows = stmt
        .query_map(rusqlite::params_from_iter(bind), |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(4)?,
                ))
            },
        )
        .map_err(|e| e.to_string())?;
    let mut hits: Vec<(i64, i64, String, i64)> = Vec::new();
    for row in rows {
        hits.push(row.map_err(|e| e.to_string())?);
    }
    if hits.is_empty() {
        return Ok(format!(
            "知识图谱查询 · {scope_label}：没有名字包含「{query}」的实体。（换个写法试试，或省略 query 看摘要。）"
        ));
    }

    let mut out = format!(
        "知识图谱查询 · {scope_label}：命中 {} 个实体，相邻三元组如下（上限 {limit} 条）。",
        hits.len()
    );
    let mut used = 0usize;
    for (entity_id, paper_id, name, mentions) in &hits {
        if used >= limit {
            break;
        }
        let title = paper_title(conn, *paper_id)?;
        out.push_str(&format!(
            "\n【{name}】（提及 {mentions} 次；ref:{paper_id}《{}》）",
            title
        ));
        // 相邻三元组：作为主语与作为宾语各查一遍（避免混用编号 / 裸占位符）。
        for as_subject in [true, false] {
            if used >= limit {
                break;
            }
            let (join, filter) = if as_subject {
                ("JOIN kg_entities o ON o.id = r.object_id", "r.subject_id = ?")
            } else {
                ("JOIN kg_entities o ON o.id = r.subject_id", "r.object_id = ?")
            };
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT r.predicate, o.name, r.source_page, r.source_segment, r.paper_id
                     FROM kg_relations r {join}
                     WHERE {filter} AND r.paper_id IN ({placeholders})
                     LIMIT ?"
                ))
                .map_err(|e| e.to_string())?;
            let bind: Vec<rusqlite::types::Value> =
                std::iter::once(rusqlite::types::Value::from(*entity_id))
                    .chain(papers.iter().copied().map(rusqlite::types::Value::from))
                    .chain(std::iter::once(rusqlite::types::Value::from(
                        (limit - used) as i64,
                    )))
                    .collect();
            let rows = stmt
                .query_map(rusqlite::params_from_iter(bind), |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, i64>(4)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            for row in rows {
                let (predicate, other, page, segment, row_paper) = row.map_err(|e| e.to_string())?;
            if used >= limit {
                break;
            }
            let row_title = if row_paper == *paper_id {
                String::new()
            } else {
                format!(" · 《{}》", paper_title(conn, row_paper)?)
            };
                out.push_str(&format!(
                    "\n- {name} —{predicate}→ {other}（ref:{row_paper}#p{page} 段{segment}{row_title}）"
                ));
                used += 1;
                if used >= limit {
                    break;
                }
            }
        }
    }
    if used >= limit {
        out.push_str("\n（达到 limit 上限，只列了这些；调大 limit 或换更具体的 query。）");
    }
    Ok(out)
}

/// open_paper（E2）：请界面跳到某篇某页。跳转本身由前端拿工具调用的参数执行
/// （事件流里就有），桥这里校验文献在不在、页码合不合理，给模型一句回话。
fn open_paper(conn: &Connection, args: &Value, scope: &SessionScope) -> Result<String, String> {
    let paper_id = paper_id_arg(args)?;
    ensure_paper_allowed(conn, scope, paper_id)?;
    let page = args.get("page").and_then(Value::as_i64).unwrap_or(1).max(1);
    let label = require_paper(conn, paper_id)?;
    Ok(format!(
        "已请阅读器打开{label}第 {page} 页。如果读者此刻在看别的文献，界面会切过去。"
    ))
}

/// ask_user（E2）：向读者提一个问题，弹确认框并阻塞等回答（设计 5.1 的 PermissionRequest）。
fn ask_user(perms: &PermissionHub, args: &Value) -> Result<String, String> {
    let question = args
        .get("question")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|question| !question.is_empty())
        .ok_or_else(|| "缺少 question 参数（要问读者的问题）".to_string())?;
    let options: Vec<String> = args
        .get("options")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let answer = perms.ask(
        "ask_user",
        "科研助手想问你",
        question,
        options,
        args.clone(),
        PERMISSION_WAIT,
    );
    match answer {
        PermissionAnswer::Granted { text } if text.trim().is_empty() => {
            Ok("读者点了确认，但没有给文字回答。可以按「读者没有特别意见」继续。".to_string())
        }
        PermissionAnswer::Granted { text } => Ok(format!("读者的回答：{text}")),
        PermissionAnswer::Denied { reason } => Ok(format!(
            "读者没有回答这次提问（{reason}）。请不再追问，按你已有的信息继续或换个做法。"
        )),
    }
}

/// 权限档放行了、没弹确认框时，接在工具结果后面的一句：让模型知道读者没有逐条看过，
/// 别说成「你已经同意了」。
fn auto_granted_note(permission: PermissionLevel) -> &'static str {
    match permission {
        PermissionLevel::Ask => "",
        PermissionLevel::AcceptEdits => {
            "（本会话是「接受编辑」档：这次没有弹确认框，读者没有逐条确认。）"
        }
        PermissionLevel::ApproveForMe => {
            "（本会话是「替我批准」档：这次没有弹确认框，读者没有逐条确认。）"
        }
        PermissionLevel::FullAccess => {
            "（本会话是「完全访问」档：这次没有弹确认框，读者没有逐条确认。）"
        }
    }
}

/// 桥执行一个工具的结果：`text` 给模型看；`granted` 只有外部检索的闸有（放行与否，
/// sidecar 据此决定要不要真的去检索），别的工具是 None。
#[derive(Debug)]
pub struct Executed {
    pub text: String,
    pub granted: Option<bool>,
}

/// 桥对一条请求的执行入口（审计在 `handle_request` 里）：12 个给模型的工具走
/// [`dispatch`]，外部检索的闸走 [`external_search`]。
pub fn run(context: &ToolContext<'_>, tool: &str, args: &Value) -> Result<Executed, String> {
    if tool == EXTERNAL_SEARCH_GATE {
        return external_search(context, args).map(|gate| Executed {
            text: gate.text,
            granted: Some(gate.granted),
        });
    }
    dispatch(context, tool, args).map(|text| Executed {
        text,
        granted: None,
    })
}

/// 外部检索的闸的结论：`text` 给模型看，`granted` 给 sidecar 看。
struct GateOutcome {
    granted: bool,
    text: String,
}

/// 学术检索的三个源（sidecar 的 search_academic 认的那三个）：键与确认框里的名字。
const ACADEMIC_SOURCES: [(&str, &str); 3] = [
    ("arxiv", "arXiv"),
    ("semanticscholar", "Semantic Scholar"),
    ("openalex", "OpenAlex"),
];

/// 外部检索的闸（三期 R5-A/A4）。按会话的权限档：要问就弹确认框等读者，不问直接放行。
/// 参数先验一遍（源认不认得、关键词有没有），别让读者为一个必然失败的检索点头。
/// 「读者拒绝」不是错误：`granted = false` 加一句给模型的话，桥那头照常记审计。
fn external_search(context: &ToolContext<'_>, args: &Value) -> Result<GateOutcome, String> {
    let source = args
        .get("source")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let Some(source_name) = ACADEMIC_SOURCES
        .iter()
        .find(|(key, _)| *key == source)
        .map(|(_, name)| *name)
    else {
        return Err(format!(
            "不认识的检索源：{source}（arxiv / semanticscholar / openalex）"
        ));
    };
    let query = query_arg(args)?;
    if !needs_confirmation(context.permission, EXTERNAL_SEARCH_GATE) {
        return Ok(GateOutcome {
            granted: true,
            text: format!(
                "已放行：本会话是「{}」档，联网检索不用逐次确认（{source_name}，关键词：{query}）。",
                context.permission.label()
            ),
        });
    }
    let answer = context.perms.ask(
        "external_search",
        "要联网检索学术源",
        &format!(
            "{source_name}，关键词：{query}\n\n会把这个词发给公开的学术检索服务（本机出网）。"
        ),
        Vec::new(),
        args.clone(),
        PERMISSION_WAIT,
    );
    Ok(match answer {
        PermissionAnswer::Granted { .. } => GateOutcome {
            granted: true,
            text: format!("读者同意了这次联网检索（{source_name}，关键词：{query}）。"),
        },
        PermissionAnswer::Denied { reason } => GateOutcome {
            granted: false,
            text: format!(
                "读者没有同意这次联网检索（{reason}）。不要再试联网检索：用文献库里已有的内容\
                 回答，或告诉读者想联网的话可以在权限菜单里换一档。"
            ),
        },
    })
}

/// append_note（E3）：把对话结论写成一篇文献某一页的笔记（一期的 notes 表，
/// 阅读器的备注列表直接能看到）。只追加，不改不删。要不要读者确认看会话的权限档：
/// 「接受编辑」起直接写。
fn append_note(context: &ToolContext<'_>, args: &Value) -> Result<String, String> {
    let perms = context.perms;
    let paper_id = paper_id_arg(args)?;
    // 作用域（R4/T4）：越权的文献连确认框都不弹，直接拒绝。
    {
        let conn = context
            .db
            .lock()
            .map_err(|_| "数据库正忙，请稍后重试。".to_string())?;
        ensure_paper_allowed(&conn, &context.scope, paper_id)?;
    }
    let page = args.get("page").and_then(Value::as_i64).unwrap_or(1).max(1);
    let content = args
        .get("content")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|content| !content.is_empty())
        .ok_or_else(|| "缺少 content 参数（笔记内容）".to_string())?;
    if content.chars().count() > crate::note::MAX_CONTENT_CHARS {
        return Err(format!(
            "笔记太长（最多 {} 个字符）。请只存结论要点，或分几条写。",
            crate::note::MAX_CONTENT_CHARS
        ));
    }
    // 先拿锁校验（文献在不在、叫什么），拿完就放：等确认不占锁。
    let label = with_conn(context.db, |conn| require_paper(conn, paper_id))?;
    let preview = if content.chars().count() > 500 {
        format!("{}…", content.chars().take(500).collect::<String>())
    } else {
        content.to_string()
    };
    // 要不要问读者看会话的权限档（矩阵见 needs_confirmation）：不问就是权限档替读者点了头。
    let ask = needs_confirmation(context.permission, "append_note");
    let answer = if ask {
        perms.ask(
            "append_note",
            "把结论存为笔记",
            &format!("写进{label}第 {page} 页：\n\n{preview}"),
            Vec::new(),
            args.clone(),
            PERMISSION_WAIT,
        )
    } else {
        PermissionAnswer::Granted {
            text: String::new(),
        }
    };
    let auto_note = if ask {
        ""
    } else {
        auto_granted_note(context.permission)
    };
    match answer {
        PermissionAnswer::Granted { .. } => {
            let input = crate::note::NoteInput {
                page,
                // 放在页面顶部居中：对话结论不是页内某个位置的批注，位置只影响显示。
                pos_x: Some(0.5),
                pos_y: Some(0.08),
                color: Some(crate::note::PALETTE[2].to_string()),
                content: content.to_string(),
                text_start: None,
                text_end: None,
                text_quote: String::new(),
                // 助手写的是页面上的位置备注：来源按原文（不给即缺省）。
                side: None,
            };
            let note = with_conn(context.db, |conn| {
                crate::note::create(conn, paper_id, &input)
            })?;
            Ok(format!(
                "已把笔记写进{label}第 {page} 页（笔记 id={}）{auto_note}读者在阅读器的备注列表里能看到它。",
                note.id
            ))
        }
        PermissionAnswer::Denied { reason } => Ok(format!(
            "读者没有同意写这条笔记（{reason}）。除非读者明确要求，不要再尝试写入。"
        )),
    }
}

/// import_papers（E5）的一个条目（search_academic 的结果由模型转述过来）。
struct ImportItem {
    title: String,
    authors: Option<String>,
    year: Option<i64>,
    source: Option<String>,
    pdf_url: Option<String>,
    link: Option<String>,
}

impl ImportItem {
    fn from_value(value: &Value) -> Result<Self, String> {
        let title = value
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .ok_or_else(|| "清单里有条目缺 title".to_string())?
            .to_string();
        let text_field = |name: &str| {
            value
                .get(name)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_string)
        };
        Ok(ImportItem {
            title,
            authors: text_field("authors"),
            year: value.get("year").and_then(Value::as_i64),
            source: text_field("source"),
            pdf_url: text_field("pdf_url").or_else(|| text_field("pdfUrl")),
            link: text_field("link"),
        })
    }

    /// 确认框与结果里的一行。
    fn describe(&self) -> String {
        let source = self.source.as_deref().unwrap_or("未知来源");
        match self.year {
            Some(year) => format!("《{}》（{}，{}）", self.title, source, year),
            None => format!("《{}》（{}）", self.title, source),
        }
    }
}

/// import_papers（E5）：研究扫描清单一键入库。要读者确认；对每个条目下载开放获取的
/// PDF 后走一期导入（内容哈希查重、复制进 papers/、提取元数据），检索结果里带的
/// 元数据覆盖到新记录上；只新增，不改既有记录。
fn import_papers(context: &ToolContext<'_>, args: &Value) -> Result<String, String> {
    let started = Instant::now();
    let items_value = args
        .get("items")
        .and_then(Value::as_array)
        .filter(|items| !items.is_empty())
        .ok_or_else(|| "缺少 items 参数（要入库的论文清单）".to_string())?;
    if items_value.len() > IMPORT_ITEMS_CAP {
        return Err(format!(
            "一次最多入库 {IMPORT_ITEMS_CAP} 篇（这次给了 {} 篇）。请分几次调。",
            items_value.len()
        ));
    }
    let mut items = Vec::new();
    for value in items_value {
        items.push(ImportItem::from_value(value).map_err(|message| {
            format!("{message}；每条要 title，最好带 source、year、pdf_url（开放获取的 PDF 链接）")
        })?);
    }
    // 目录 id 从 1 起，0 不可能是真目录：模型常拿 0 表示「未分组」，按没给处理。
    let target_collection = args
        .get("collection_id")
        .or_else(|| args.get("collectionId"))
        .and_then(Value::as_i64)
        .filter(|id| *id != 0);
    if let Some(id) = target_collection {
        // 弹框和下载之前先验目录：目录不对就不让读者白点一次头、也不白等一次下载。
        let exists = with_conn(context.db, |conn| {
            Ok(conn
                .query_row("SELECT id FROM collections WHERE id = ?1", [id], |row| {
                    row.get::<_, i64>(0)
                })
                .optional()
                .unwrap_or(None))
        })?;
        if exists.is_none() {
            return Err(format!(
                "目录 id={id} 不存在。有哪些目录请先调 list_collections 看；要放进「未分组」\
                 就不要给 collection_id（或给 0）。"
            ));
        }
    }
    let listing = items
        .iter()
        .map(|item| format!("• {}", item.describe()))
        .collect::<Vec<_>>()
        .join("\n");
    // 要不要问读者看会话的权限档：「替我批准」起直接入库（矩阵见 needs_confirmation）。
    let ask = needs_confirmation(context.permission, "import_papers");
    let answer = if ask {
        context.perms.ask(
            "import_papers",
            "把检索到的论文入库",
            &format!(
                "以下 {} 篇会下载 PDF 并导入文献库（已有的会跳过）：\n\n{listing}",
                items.len()
            ),
            Vec::new(),
            args.clone(),
            IMPORT_PERMISSION_WAIT,
        )
    } else {
        PermissionAnswer::Granted {
            text: String::new(),
        }
    };
    // 下载预算从调起就算：等读者确认的时间也算在内，整次调用不会越过桥两头的上限。
    let deadline = started + IMPORT_BUDGET;
    match answer {
        PermissionAnswer::Granted { .. } => {}
        PermissionAnswer::Denied { reason } => {
            return Ok(format!(
                "读者没有同意入库（{reason}）。除非读者明确要求，不要再尝试。"
            ));
        }
    }

    // 下载与导入都不占着确认期的锁：这里起为每一段活各自拿锁。
    let root = with_conn(context.db, |conn| {
        crate::storage::prepare_library(conn, context.library_root)
            .map_err(|e| format!("准备库目录失败：{e}"))
    })?;
    let mut out = String::from("入库结果：\n");
    let mut added = 0;
    let mut duplicates = 0;
    let mut first_added = None;
    for item in &items {
        let Some(url) = item.pdf_url.as_deref() else {
            out.push_str(&format!(
                "• {}：没有开放获取的 PDF 链接，未入库（链接：{}）。可以请读者手动下载后导入。\n",
                item.describe(),
                item.link.as_deref().unwrap_or("无")
            ));
            continue;
        };
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            out.push_str(&format!(
                "• {}：这一轮的时间不够了，未下载。请再调一次接着入。\n",
                item.describe()
            ));
            continue;
        }
        let download_started = Instant::now();
        let downloaded =
            match download_pdf_within(url, left.min(IMPORT_DOWNLOAD_TIMEOUT), IMPORT_STALL_TIMEOUT)
            {
                Ok(path) => path,
                Err(reason) => {
                    out.push_str(&format!(
                        "• {}：下载失败（用时 {:.1} 秒：{reason}），未入库。链接：{url}\n",
                        item.describe(),
                        download_started.elapsed().as_secs_f32()
                    ));
                    continue;
                }
            };
        let outcome = with_conn(context.db, |conn| {
            Ok(crate::paper::import::import_pdf(
                conn,
                &root,
                &downloaded,
                target_collection,
            ))
        });
        let _ = std::fs::remove_file(&downloaded);
        match outcome {
            Ok(crate::paper::import::ImportOutcome::Added { paper_id, .. }) => {
                added += 1;
                if first_added.is_none() {
                    first_added = Some(paper_id);
                }
                let _ = with_conn(context.db, |conn| {
                    apply_search_metadata(conn, paper_id, item);
                    Ok(())
                });
                out.push_str(&format!(
                    "• {}：已入库（id={paper_id}）。\n",
                    item.describe()
                ));
            }
            Ok(crate::paper::import::ImportOutcome::Duplicate { existing_id, .. }) => {
                duplicates += 1;
                out.push_str(&format!(
                    "• {}：库里已有同一份文件（id={existing_id}），跳过。\n",
                    item.describe()
                ));
            }
            Ok(crate::paper::import::ImportOutcome::Failed { message }) => {
                out.push_str(&format!("• {}：导入失败（{message}）。\n", item.describe()));
            }
            Err(message) => {
                out.push_str(&format!("• {}：导入失败（{message}）。\n", item.describe()));
            }
        }
    }
    out.push_str(&format!(
        "（共 {added} 篇入库、{duplicates} 篇跳过、{} 篇没成。）",
        items.len() - added - duplicates
    ));
    if !ask {
        out.push_str(auto_granted_note(context.permission));
    }
    // 设计 7.4 的「入库后跳精读」：跳转靠模型调 open_paper，这里把下一步直接交代清楚
    // （实测只说「可以用 open_paper」时，模型会反过来问读者要不要打开）。
    if let Some(paper_id) = first_added {
        out.push_str(&format!(
            "\n入库完成。现在就调用 open_paper（paper_id={paper_id}）打开入库的第一篇，\
             带读者去精读（读者说了先不开除外）。"
        ));
    }
    Ok(out)
}

/// 检索结果里的元数据（标题 / 作者 / 年份）覆盖到刚导入的记录上——PDF 里抽出来的
/// 标题常有截断或乱码，学术源给的更可靠。只碰这一次刚新建的记录，不改动既有文献；
/// 检索结果没给的字段保持 PDF 抽出来的原值。
fn apply_search_metadata(conn: &Connection, paper_id: i64, item: &ImportItem) {
    if item.authors.is_none() && item.year.is_none() {
        return;
    }
    let Ok((_, authors, year, journal, remarks)) = conn
        .query_row(
            "SELECT title, authors, year, journal, remarks FROM papers WHERE id = ?1",
            [paper_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            },
        )
        .map_err(|e| e.to_string())
    else {
        return;
    };
    let _ = crate::paper::edit::update_paper_record(
        conn,
        paper_id,
        &item.title,
        item.authors.as_deref().unwrap_or(&authors),
        item.year.or(year),
        &journal,
        &remarks,
    );
}

/// 临时下载文件的序号。文件名里虽然有纳秒时间，系统时钟却不一定真有纳秒分辨率
/// （macOS 实测是微秒）：同一微秒里的两次下载会撞名、互相覆盖。序号保证进程内不重名，
/// 进程之间靠 pid。两个入库用例并行跑时撞过（第二次入库没被查重拦住）。
static IMPORT_TEMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 错误连同它的成因链。reqwest 的错误只显示最外面一层（「error decoding response
/// body」），真正的原因（超时、连接被重置）在 source 里；不给出来的话，模型和读者都
/// 分不清是网络慢还是链接坏了。已经包含在前面文字里的成因不重复写。
fn error_chain(error: &dyn std::error::Error) -> String {
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        let cause_text = cause.to_string();
        if !cause_text.is_empty() && !text.contains(&cause_text) {
            text.push_str(" ← ");
            text.push_str(&cause_text);
        }
        source = cause.source();
    }
    text
}

/// 下载一个 PDF 到临时文件（校验状态码、大小和 %PDF 魔数）。调用方负责删掉它。
/// `total` 是这一个文件的上限，`stall` 是「多久没收到数据就算卡住」。
///
/// 用异步客户端配一个一次性运行时：阻塞客户端没有按次读的超时，做不到「卡住就早放弃」；
/// 边收边看大小，超限的文件不用下完就能拒。
fn download_pdf_within(url: &str, total: Duration, stall: Duration) -> Result<PathBuf, String> {
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("只支持 http(s) 链接".to_string());
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("起下载运行时失败：{e}"))?;
    let (bytes, content_type) = runtime.block_on(fetch_pdf(url, total, stall))?;
    if !content_type.contains("pdf") && !bytes.starts_with(b"%PDF") {
        return Err("内容不是 PDF（可能是付费墙页面）".to_string());
    }
    let path = std::env::temp_dir().join(format!(
        "paper-reader-import-{}-{}-{}.pdf",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|since| since.as_nanos())
            .unwrap_or_default(),
        IMPORT_TEMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    std::fs::write(&path, &bytes).map_err(|e| format!("写临时文件失败：{e}"))?;
    Ok(path)
}

/// 对外统一的 User-Agent（不含个人信息）。
const IMPORT_USER_AGENT: &str = "paper-reader/0.1 (local research assistant)";

/// 取回整个文件：正文与 Content-Type。边收边卡大小上限。
async fn fetch_pdf(
    url: &str,
    total: Duration,
    stall: Duration,
) -> Result<(Vec<u8>, String), String> {
    let client = reqwest::Client::builder()
        .timeout(total)
        .read_timeout(stall)
        .build()
        .map_err(|e| format!("起下载客户端失败：{}", error_chain(&e)))?;
    let started = Instant::now();
    let mut response = client
        .get(url)
        .header("User-Agent", IMPORT_USER_AGENT)
        .send()
        .await
        .map_err(|e| {
            format!(
                "请求失败：{}",
                download_failure(&e, total, stall, started.elapsed())
            )
        })?;
    if !response.status().is_success() {
        return Err(format!("源站返回 {}", response.status()));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mut body: Vec<u8> = Vec::new();
    let mut last_data = Instant::now();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if body.len() as u64 + chunk.len() as u64 > IMPORT_MAX_BYTES {
                    return Err(format!(
                        "文件太大（超过 {} MB）",
                        IMPORT_MAX_BYTES / 1024 / 1024
                    ));
                }
                body.extend_from_slice(&chunk);
                last_data = Instant::now();
            }
            Ok(None) => return Ok((body, content_type)),
            Err(e) => {
                return Err(format!(
                    "读内容失败：{}",
                    download_failure(&e, total, stall, last_data.elapsed())
                ));
            }
        }
    }
}

/// 下载失败的说明。超时分两种说清楚——连接卡住（读超时，换一篇）还是太慢（撞了总上限，
/// 可以再试）——让模型知道下一步怎么办；其余错误只给成因链。`since_data` 是出错时
/// 距上一次收到数据（或请求发出）过了多久。
fn download_failure(
    error: &reqwest::Error,
    total: Duration,
    stall: Duration,
    since_data: Duration,
) -> String {
    let chain = error_chain(error);
    if !error.is_timeout() {
        return chain;
    }
    if since_data >= stall.saturating_mul(3) / 4 {
        format!(
            "连接卡住（{:.0} 秒没有收到数据；{chain}）",
            since_data.as_secs_f32()
        )
    } else {
        format!("太慢（{} 秒内没下完；{chain}）", total.as_secs())
    }
}

/// 参数里的 paper_id（两种拼写都认）。
fn paper_id_arg(args: &Value) -> Result<i64, String> {
    args.get("paper_id")
        .or_else(|| args.get("paperId"))
        .and_then(Value::as_i64)
        .filter(|id| *id > 0)
        .ok_or_else(|| "缺少 paper_id 参数".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    use super::super::permissions::PermissionRequest;

    fn migrated_with_ui() -> (Connection, tempfile::TempDir, UiContext) {
        let (conn, dir) = migrated();
        (conn, dir, UiContext::new())
    }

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

    /// 最通用的一个：带上确认通道、库根、作用域、权限档，走生产用的 [`run`]
    /// （外部检索的闸也走它）。工具用的是同一库文件的另一条连接（生产走共享的那一个 Db）。
    #[allow(clippy::too_many_arguments)] // 测试替身：把 ToolContext 的每一项都摆成参数
    fn execute(
        dir: &Path,
        ui: &UiContext,
        perms: &PermissionHub,
        library_root: &Path,
        scope: &SessionScope,
        permission: PermissionLevel,
        tool: &str,
        args: Value,
    ) -> Result<Executed, String> {
        // 迁移再跑一遍是幂等的：为的是在**这条**连接上注册 fts_bigram 标量函数
        // （notes / papers 的 FTS 触发器要用；共享连接的生产代码不需要这一步）。
        let tool_conn = Connection::open(dir.join("t.db")).expect("test db");
        crate::db::migrations::run_migrations(&tool_conn).expect("migrations on tool connection");
        let db = crate::db::Db::new(tool_conn);
        let context = ToolContext {
            db: &db,
            ui,
            perms,
            library_root,
            scope: scope.clone(),
            permission,
        };
        run(&context, tool, &args)
    }

    /// 指定作用域的调用（R4/T4 的作用域用例）。
    fn call_scoped(
        conn: &Connection,
        dir: &Path,
        ui: &UiContext,
        scope: &SessionScope,
        tool: &str,
        args: Value,
    ) -> Result<String, String> {
        // `conn` 同 [`call_with`]：测试本体断言用的那条连接，这里不用。
        let _ = conn;
        call_with_scope(
            dir,
            ui,
            &PermissionHub::new(),
            Path::new("/nonexistent"),
            scope,
            tool,
            args,
        )
    }

    /// [`call_scoped`] 的本体：带确认通道与库根（append_note 用）。权限档是「请求批准」
    /// （每一档都先问读者，R5-A/A4 之前的行为）。
    fn call_with_scope(
        dir: &Path,
        ui: &UiContext,
        perms: &PermissionHub,
        library_root: &Path,
        scope: &SessionScope,
        tool: &str,
        args: Value,
    ) -> Result<String, String> {
        execute(
            dir,
            ui,
            perms,
            library_root,
            scope,
            PermissionLevel::Ask,
            tool,
            args,
        )
        .map(|done| done.text)
    }

    fn call(
        conn: &Connection,
        dir: &Path,
        ui: &UiContext,
        tool: &str,
        args: Value,
    ) -> Result<String, String> {
        call_with(
            conn,
            dir,
            ui,
            &PermissionHub::new(),
            Path::new("/nonexistent"),
            tool,
            args,
        )
    }

    /// 带上真库根与确认通道的调用（import / 确认类工具的用例用）。`conn` 是测试本体
    /// 断言用的那条连接（工具用的是同一库文件的另一条，见 [`execute`]）。
    fn call_with(
        conn: &Connection,
        dir: &Path,
        ui: &UiContext,
        perms: &PermissionHub,
        library_root: &Path,
        tool: &str,
        args: Value,
    ) -> Result<String, String> {
        let _ = conn;
        execute(
            dir,
            ui,
            perms,
            library_root,
            &SessionScope::Software,
            PermissionLevel::Ask,
            tool,
            args,
        )
        .map(|done| done.text)
    }

    /// 指定权限档、软件级的调用（R5-A/A4 的权限矩阵用例用）。
    fn call_as(
        dir: &Path,
        ui: &UiContext,
        perms: &PermissionHub,
        library_root: &Path,
        permission: PermissionLevel,
        tool: &str,
        args: Value,
    ) -> Result<Executed, String> {
        execute(
            dir,
            ui,
            perms,
            library_root,
            &SessionScope::Software,
            permission,
            tool,
            args,
        )
    }

    #[test]
    fn search_takes_title_and_note_hits_from_the_index() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let ui = UiContext::new();

        // 标题：全文索引。
        let text = call(
            &conn,
            _dir.path(),
            &ui,
            "search_library",
            json!({ "query": "文本检索" }),
        )
        .expect("call");
        assert!(text.contains("命中 1 篇"), "{text}");
        assert!(
            text.contains("《基于深度学习的文本检索》（id=1，标题（ref:1））"),
            "{text}"
        );

        // 笔记：带页码（与引用标记）。
        let text = call(
            &conn,
            _dir.path(),
            &ui,
            "search_library",
            json!({ "query": "自注意力" }),
        )
        .expect("call");
        assert!(text.contains("（id=1，第 2 页笔记（ref:1#p2））"), "{text}");

        // 什么都没有：明说。
        let text = call(
            &conn,
            _dir.path(),
            &ui,
            "search_library",
            json!({ "query": "量子纠缠" }),
        )
        .expect("call");
        assert!(text.contains("没有命中"), "{text}");

        // 参数缺失：报错。
        assert!(call(&conn, _dir.path(), &ui, "search_library", json!({})).is_err());
    }

    #[test]
    fn search_result_hints_the_other_language() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let ui = UiContext::new();
        let zh_hint = "同义的英文关键词也检索一次，两边的结果合起来再回答。）\n";
        let en_hint = "同义的中文关键词也检索一次，两边的结果合起来再回答。）\n";

        // 纯中文关键词：提醒补查英文；命中与没命中都提醒。
        let hit = call(
            &conn,
            _dir.path(),
            &ui,
            "search_library",
            json!({ "query": "自注意力" }),
        )
        .expect("call");
        assert!(hit.contains("命中"), "{hit}");
        assert!(hit.ends_with(zh_hint), "{hit}");
        let miss = call(
            &conn,
            _dir.path(),
            &ui,
            "search_library",
            json!({ "query": "量子纠缠" }),
        )
        .expect("call");
        assert!(miss.contains("没有命中"), "{miss}");
        assert!(miss.ends_with(zh_hint), "{miss}");

        // 纯英文关键词：提醒补查中文。
        let english = call(
            &conn,
            _dir.path(),
            &ui,
            "search_library",
            json!({ "query": "attention" }),
        )
        .expect("call");
        assert!(english.ends_with(en_hint), "{english}");

        // 两种文字都有的关键词：不提醒。
        let mixed = call(
            &conn,
            _dir.path(),
            &ui,
            "search_library",
            json!({ "query": "attention 注意力" }),
        )
        .expect("call");
        assert!(!mixed.contains("也检索一次"), "{mixed}");
    }

    #[test]
    fn body_pages_are_always_scanned_and_merged_per_paper() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let ui = UiContext::new();

        // 索引没命中的英文片段：正文页扫出来，带页码和上下文片段。
        let text = call(
            &conn,
            _dir.path(),
            &ui,
            "search_library",
            json!({ "query": "transduction" }),
        )
        .expect("call");
        assert!(
            text.contains("《Attention Is All You Need》（id=2，正文第 5 页（ref:2#p5））"),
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
            _dir.path(),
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
        let text = call(
            &conn,
            _dir.path(),
            &ui,
            "search_library",
            json!({ "query": "文本检索" }),
        )
        .expect("call");
        assert!(text.contains("命中 2 篇"), "{text}");
        assert!(
            text.contains("《基于深度学习的文本检索》（id=1，标题（ref:1））"),
            "{text}"
        );
        assert!(
            text.contains("《Attention Is All You Need》（id=2，正文第 9 页（ref:2#p9））"),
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
        let text = call(
            &conn,
            _dir.path(),
            &ui,
            "search_library",
            json!({ "query": "文本检索" }),
        )
        .expect("call");
        assert!(
            text.contains("（id=1，标题（ref:1）；正文第 4 页（ref:1#p4））"),
            "{text}"
        );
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
            _dir.path(),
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
            _dir.path(),
            &UiContext::new(),
            "search_library",
            json!({ "query": "检" }),
        )
        .expect("call");
        assert!(
            text.contains("《基于深度学习的文本检索》（id=1，元数据里出现（ref:1））"),
            "{text}"
        );
        assert!(text.contains("全文索引没有命中"), "{text}");
    }

    #[test]
    fn collections_tree_with_counts() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let text = call(
            &conn,
            _dir.path(),
            &UiContext::new(),
            "list_collections",
            json!({}),
        )
        .expect("call");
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
            _dir.path(),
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
                _dir.path(),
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
            _dir.path(),
            &UiContext::new(),
            "read_paper_text",
            json!({ "paper_id": 2, "from_page": 5, "to_page": 15 }),
        )
        .expect("call");
        assert!(text.contains("【第 5 页｜ref:2#p5】"), "{text}");
        assert!(text.contains("【第 7 页｜ref:2#p7】"), "{text}");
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
            _dir.path(),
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
                _dir.path(),
                &UiContext::new(),
                "read_paper_text",
                json!({ "paper_id": 9 })
            )
            .is_err()
        );
        // 全没缓存的文献。
        let text = call(
            &conn,
            _dir.path(),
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
            _dir.path(),
            &UiContext::new(),
            "read_notes",
            json!({ "paper_id": 1 }),
        )
        .expect("call");
        assert!(text.contains("第 2 页"), "{text}");
        assert!(text.contains("自注意力"), "{text}");
        let text = call(
            &conn,
            _dir.path(),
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
            _dir.path(),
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
                _dir.path(),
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
            _dir.path(),
            &UiContext::new(),
            "read_paper_text",
            json!({ "paper_id": 2, "from_page": 5, "to_page": 7 }),
        )
        .expect("总页数未知也要能读");
        assert!(text.contains("共 未知 页"), "{text}");
        assert!(text.contains("【第 5 页｜ref:2#p5】"), "{text}");
    }

    #[test]
    fn translations_report_done_and_pending_segments() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let text = call(
            &conn,
            _dir.path(),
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
            _dir.path(),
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
                _dir.path(),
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
        let text = call(
            &conn,
            _dir.path(),
            &UiContext::new(),
            "get_reading_status",
            json!({}),
        )
        .expect("call");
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
        let text = call(&conn, _dir.path(), &ui, "get_session_context", json!({})).expect("call");
        assert!(text.contains("没有打开任何文献"), "{text}");
        ui.update(Some(2), 6, "  self-attention  ");
        let text = call(&conn, _dir.path(), &ui, "get_session_context", json!({})).expect("call");
        assert!(text.contains("《Attention Is All You Need》"), "{text}");
        assert!(text.contains("第 6 页"), "{text}");
        assert!(text.contains("> self-attention"), "{text}");
        // 划选清掉后不再出现。
        ui.update(Some(2), 6, "");
        let text = call(&conn, _dir.path(), &ui, "get_session_context", json!({})).expect("call");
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
            _dir.path(),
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

    /// 等确认的工具在主线程上跑、回答从旁边一条线程送进来（&Connection 不能进线程）。
    fn auto_answer(
        perms: &Arc<PermissionHub>,
        answer: PermissionAnswer,
    ) -> std::thread::JoinHandle<()> {
        let hub = Arc::clone(perms);
        std::thread::spawn(move || {
            for _ in 0..2_000 {
                if let Some(first) = hub.pending().first() {
                    let id = first.id;
                    let _ = hub.answer(id, answer.clone());
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
            panic!("等不到要确认的请求");
        })
    }

    #[test]
    fn open_paper_validates_and_answers() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let ui = UiContext::new();

        let text = call(
            &conn,
            _dir.path(),
            &ui,
            "open_paper",
            json!({ "paper_id": 2, "page": 5 }),
        )
        .expect("call");
        assert!(
            text.contains("已请阅读器打开《Attention Is All You Need》（id=2）第 5 页"),
            "{text}"
        );

        // 不给页码默认第 1 页；库里的 id 不存在要如实报错。
        let text = call(
            &conn,
            _dir.path(),
            &ui,
            "open_paper",
            json!({ "paper_id": 2 }),
        )
        .expect("call");
        assert!(text.contains("第 1 页"), "{text}");
        assert!(
            call(
                &conn,
                _dir.path(),
                &ui,
                "open_paper",
                json!({ "paper_id": 99 })
            )
            .is_err()
        );
        assert!(call(&conn, _dir.path(), &ui, "open_paper", json!({})).is_err());
    }

    #[test]
    fn ask_user_surfaces_the_question_and_carries_the_answer_back() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let ui = UiContext::new();
        let perms = Arc::new(PermissionHub::new());

        let answered = auto_answer(
            &perms,
            PermissionAnswer::Granted {
                text: "用 Transformer 那篇".to_string(),
            },
        );
        let text = call_with(
            &conn,
            _dir.path(),
            &ui,
            &perms,
            Path::new("/nonexistent"),
            "ask_user",
            json!({ "question": "检索方向用哪个？", "options": ["图神经网络", "Transformer"] }),
        )
        .expect("call");
        answered.join().expect("answered");

        assert!(text.contains("读者的回答：用 Transformer 那篇"), "{text}");
        // 确认框里能看到问题与备选。
        let pending_before = perms.pending();
        // 已被回答：列表清空。
        assert!(pending_before.is_empty());

        // 拒绝：给模型一句可继续的说明，不是错误。
        let denied = auto_answer(
            &perms,
            PermissionAnswer::Denied {
                reason: "读者取消了这次提问".to_string(),
            },
        );
        let text = call_with(
            &conn,
            _dir.path(),
            &ui,
            &perms,
            Path::new("/nonexistent"),
            "ask_user",
            json!({ "question": "再问一个" }),
        )
        .expect("call");
        denied.join().expect("denied");
        assert!(text.contains("读者没有回答这次提问"), "{text}");
        assert!(text.contains("读者取消了这次提问"), "{text}");
    }

    #[test]
    fn append_note_writes_only_after_confirmation() {
        let (conn, _dir) = migrated();
        seed(&conn);
        let ui = UiContext::new();
        let perms = Arc::new(PermissionHub::new());

        // 同意：写进一期的 notes 表，阅读器的备注列表读得到（互通）。
        let answered = auto_answer(
            &perms,
            PermissionAnswer::Granted {
                text: String::new(),
            },
        );
        let text = call_with(
            &conn,
            _dir.path(),
            &ui,
            &perms,
            Path::new("/nonexistent"),
            "append_note",
            json!({ "paper_id": 2, "page": 5, "content": "自注意力替代了循环结构" }),
        )
        .expect("call");
        answered.join().expect("answered");
        assert!(
            text.contains("已把笔记写进《Attention Is All You Need》（id=2）第 5 页"),
            "{text}"
        );
        let notes = crate::note::list(&conn, 2).expect("notes");
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].page, 5);
        assert_eq!(notes[0].content, "自注意力替代了循环结构");

        // 拒绝：不写。
        let denied = auto_answer(
            &perms,
            PermissionAnswer::Denied {
                reason: "读者没有同意".to_string(),
            },
        );
        let text = call_with(
            &conn,
            _dir.path(),
            &ui,
            &perms,
            Path::new("/nonexistent"),
            "append_note",
            json!({ "paper_id": 2, "page": 6, "content": "这条不该被写进去" }),
        )
        .expect("call");
        denied.join().expect("denied");
        assert!(text.contains("读者没有同意写这条笔记"), "{text}");
        assert_eq!(
            crate::note::list(&conn, 2).expect("notes").len(),
            1,
            "拒绝的那条不能落库"
        );

        // 太长的内容在问读者之前就拦下（不弹框）。
        let long = "字".repeat(crate::note::MAX_CONTENT_CHARS + 1);
        let error = call_with(
            &conn,
            _dir.path(),
            &ui,
            &perms,
            Path::new("/nonexistent"),
            "append_note",
            json!({ "paper_id": 2, "page": 1, "content": long }),
        )
        .expect_err("太长要报错");
        assert!(error.contains("笔记太长"), "{error}");
        assert!(perms.pending().is_empty());
    }

    /// 起一个只服务一次的最小 HTTP 服务（import_papers 的下载用例）。
    fn serve_one_pdf(body: Vec<u8>) -> (u16, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buffer = [0u8; 4096];
            let _ = stream.read(&mut buffer);
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(head.as_bytes()).expect("write head");
            stream.write_all(&body).expect("write body");
        });
        (port, handle)
    }

    fn tiny_pdf(body: &[u8]) -> Vec<u8> {
        let mut bytes = b"%PDF-1.4\n".to_vec();
        bytes.extend_from_slice(body);
        bytes.extend_from_slice(b"\n%%EOF\n");
        bytes
    }

    /// 起一个「回了头、正文给一点就停，`hold` 之后才给完」的服务（下载卡住的用例）。
    fn serve_stalled_pdf(hold: Duration) -> (u16, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buffer = [0u8; 4096];
            let _ = stream.read(&mut buffer);
            let head = "HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Length: 20\r\nConnection: close\r\n\r\n";
            stream.write_all(head.as_bytes()).expect("write head");
            stream.write_all(b"%PDF-1.4\n").expect("write first bytes");
            std::thread::sleep(hold);
            let _ = stream.write_all(b"rest-of-body\n%%EOF\n");
        });
        (port, handle)
    }

    /// 起一个「正文一直在滴、永远滴不完」的服务（下载总上限的用例）。
    fn serve_dripping_pdf() -> (u16, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buffer = [0u8; 4096];
            let _ = stream.read(&mut buffer);
            let head = "HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Length: 100000\r\nConnection: close\r\n\r\n";
            stream.write_all(head.as_bytes()).expect("write head");
            // 客户端放弃后会关连接：写不进去就停。
            for _ in 0..500 {
                if stream.write_all(b"%PDF-1.4 slow\n").is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(40));
            }
        });
        (port, handle)
    }

    #[test]
    fn download_gives_up_on_stall_and_on_total_timeout_naming_the_cause() {
        // 卡住：头和头几个字节到了，然后没有数据——读超时放弃，不等满总上限。
        let (port, server) = serve_stalled_pdf(Duration::from_millis(1500));
        let started = Instant::now();
        let error = download_pdf_within(
            &format!("http://127.0.0.1:{port}/x.pdf"),
            Duration::from_secs(5),
            Duration::from_millis(300),
        )
        .expect_err("卡住的下载要放弃");
        let took = started.elapsed();
        assert!(
            took < Duration::from_millis(1200),
            "读超时后要尽快放弃：{took:?}"
        );
        assert!(error.contains("读内容失败：连接卡住"), "{error}");
        assert!(error.contains(" ← "), "要把成因带出来：{error}");
        server.join().expect("server");

        // 慢但在走：读超时不触发，撞的是总上限。
        let (port, server) = serve_dripping_pdf();
        let started = Instant::now();
        let error = download_pdf_within(
            &format!("http://127.0.0.1:{port}/x.pdf"),
            Duration::from_millis(400),
            Duration::from_secs(2),
        )
        .expect_err("滴不完的下载要撞总上限");
        let took = started.elapsed();
        assert!(took >= Duration::from_millis(400), "{took:?}");
        assert!(
            took < Duration::from_millis(1500),
            "总上限到了就停：{took:?}"
        );
        assert!(error.contains("读内容失败：太慢"), "{error}");
        assert!(error.contains(" ← "), "要把成因带出来：{error}");
        server.join().expect("server");
    }

    #[test]
    fn error_chain_lists_causes_once() {
        use std::error::Error;
        use std::fmt;

        #[derive(Debug)]
        struct Inner;
        impl fmt::Display for Inner {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "operation timed out")
            }
        }
        impl Error for Inner {}

        #[derive(Debug)]
        struct Outer(Inner);
        impl fmt::Display for Outer {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "error decoding response body")
            }
        }
        impl Error for Outer {
            fn source(&self) -> Option<&(dyn Error + 'static)> {
                Some(&self.0)
            }
        }

        assert_eq!(
            error_chain(&Outer(Inner)),
            "error decoding response body ← operation timed out"
        );
        #[derive(Debug)]
        struct Repeat;
        impl fmt::Display for Repeat {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "error sending request: dns error")
            }
        }
        impl Error for Repeat {}
        #[derive(Debug)]
        struct OuterRepeat(Repeat);
        impl fmt::Display for OuterRepeat {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "error sending request: dns error")
            }
        }
        impl Error for OuterRepeat {
            fn source(&self) -> Option<&(dyn Error + 'static)> {
                Some(&self.0)
            }
        }
        // 外层文字里已经有成因：不重复。
        assert_eq!(
            error_chain(&OuterRepeat(Repeat)),
            "error sending request: dns error"
        );
    }

    #[test]
    fn import_papers_downloads_imports_and_dedups() {
        let (conn, dir) = migrated();
        seed(&conn);
        let ui = UiContext::new();
        let perms = Arc::new(PermissionHub::new());
        let root = dir.path().join("library");

        let (port, server) = serve_one_pdf(tiny_pdf(b"unique-arxiv-body-1"));
        let answered = auto_answer(
            &perms,
            PermissionAnswer::Granted {
                text: String::new(),
            },
        );
        let text = call_with(
            &conn,
            dir.path(),
            &ui,
            &perms,
            &root,
            "import_papers",
            json!({
                // 模型常拿 0 表示「未分组」：要按没给处理，不能报目录不存在。
                "collection_id": 0,
                "items": [
                    { "title": "A Very New Paper", "authors": "Someone et al.", "year": 2026,
                      "source": "arxiv", "pdf_url": format!("http://127.0.0.1:{port}/pdf") },
                    { "title": "No Open Access Paper", "source": "openalex", "year": 2024,
                      "link": "https://example.org/paywalled" }
                ]
            }),
        )
        .expect("call");
        answered.join().expect("answered");
        server.join().expect("server");

        assert!(
            text.contains("《A Very New Paper》（arxiv，2026）：已入库"),
            "{text}"
        );
        assert!(text.contains("没有开放获取的 PDF 链接，未入库"), "{text}");
        // 「入库后跳精读」：结果里把下一步直接交代给模型。
        assert!(text.contains("open_paper（paper_id="), "{text}");
        assert!(
            text.contains("（共 1 篇入库、0 篇跳过、1 篇没成。）"),
            "{text}"
        );

        let (title, authors, year, collection): (String, String, Option<i64>, Option<i64>) = conn
            .query_row(
                "SELECT title, authors, year, collection_id FROM papers WHERE title = 'A Very New Paper'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .expect("query");
        assert_eq!(title, "A Very New Paper", "检索结果的标题要覆盖到新记录");
        assert_eq!(authors, "Someone et al.");
        assert_eq!(year, Some(2026));
        assert_eq!(collection, None, "collection_id 给 0 = 未分组");

        // 同一份文件再入：内容哈希查重，跳过（一期逻辑）。
        let (port, server) = serve_one_pdf(tiny_pdf(b"unique-arxiv-body-1"));
        let answered = auto_answer(
            &perms,
            PermissionAnswer::Granted {
                text: String::new(),
            },
        );
        let text = call_with(
            &conn,
            dir.path(),
            &ui,
            &perms,
            &root,
            "import_papers",
            json!({
                "items": [
                    { "title": "A Very New Paper", "source": "arxiv",
                      "pdf_url": format!("http://127.0.0.1:{port}/pdf") }
                ]
            }),
        )
        .expect("call");
        answered.join().expect("answered");
        server.join().expect("server");
        assert!(text.contains("库里已有同一份文件"), "{text}");
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM papers WHERE title = 'A Very New Paper'",
                [],
                |r| r.get(0),
            )
            .expect("count");
        assert_eq!(count, 1);

        // 拒绝：一篇都不下。
        let denied = auto_answer(
            &perms,
            PermissionAnswer::Denied {
                reason: "读者没要这些".to_string(),
            },
        );
        let text = call_with(
            &conn,
            dir.path(),
            &ui,
            &perms,
            &root,
            "import_papers",
            json!({
                "items": [
                    { "title": "Should Not Appear", "source": "arxiv",
                      "pdf_url": "http://127.0.0.1:1/pdf" }
                ]
            }),
        )
        .expect("call");
        denied.join().expect("denied");
        assert!(text.contains("读者没有同意入库"), "{text}");

        // 清单超上限：直接报错，不弹框。
        let many: Vec<Value> = (0..IMPORT_ITEMS_CAP + 1)
            .map(|i| json!({ "title": format!("P{i}"), "source": "arxiv" }))
            .collect();
        let error = call_with(
            &conn,
            dir.path(),
            &ui,
            &perms,
            &root,
            "import_papers",
            json!({ "items": many }),
        )
        .expect_err("超上限要报错");
        assert!(error.contains("一次最多入库"), "{error}");
        assert!(perms.pending().is_empty());
    }

    #[test]
    fn import_papers_rejects_unknown_collection_before_asking() {
        let (conn, dir) = migrated();
        seed(&conn);
        let ui = UiContext::new();
        let perms = Arc::new(PermissionHub::new());
        let root = dir.path().join("library");

        // 目录不存在：在弹框和下载之前就报错（端口 1 上没有服务，真去下载会是另一种报错）。
        // 不起应答线程——真弹了框，用例会卡到 60 秒超时才失败。
        let error = call_with(
            &conn,
            dir.path(),
            &ui,
            &perms,
            &root,
            "import_papers",
            json!({
                "collection_id": 99,
                "items": [{ "title": "Nowhere To Put", "source": "arxiv",
                            "pdf_url": "http://127.0.0.1:1/pdf" }]
            }),
        )
        .expect_err("目录不存在要报错");
        assert!(error.contains("目录 id=99 不存在"), "{error}");
        assert!(error.contains("list_collections"), "{error}");
        assert!(perms.pending().is_empty(), "目录不对就不该弹确认框");

        // 真目录照常可用：进「综述」（seed 里 id=1）。
        let (port, server) = serve_one_pdf(tiny_pdf(b"filed-under-review"));
        let answered = auto_answer(
            &perms,
            PermissionAnswer::Granted {
                text: String::new(),
            },
        );
        let text = call_with(
            &conn,
            dir.path(),
            &ui,
            &perms,
            &root,
            "import_papers",
            json!({
                "collection_id": 1,
                "items": [{ "title": "Filed Under Review", "source": "openalex", "year": 2025,
                            "pdf_url": format!("http://127.0.0.1:{port}/pdf") }]
            }),
        )
        .expect("call");
        answered.join().expect("answered");
        server.join().expect("server");
        assert!(text.contains("已入库"), "{text}");
        let collection: Option<i64> = conn
            .query_row(
                "SELECT collection_id FROM papers WHERE title = 'Filed Under Review'",
                [],
                |row| row.get(0),
            )
            .expect("query");
        assert_eq!(collection, Some(1));
    }

    // ---------- 三期 R4/T4：桥层强制作用域（验收 4：三种作用域 × 越权） ----------

    /// 作用域测试的库：目录 1（综述）> 2（经典），文献 1 在目录 1、文献 2 未分组、
    /// 文献 3 在子目录 2；再种三个会话（document / directory / software）。
    fn seed_scoped(conn: &Connection) {
        seed(conn);
        conn.execute_batch(
            "INSERT INTO collections(id, name, parent_id) VALUES (9, '别处', NULL);
             INSERT INTO papers(id, collection_id, title, file_path, file_hash, file_size)
             VALUES (3, 2, 'TransE 翻译模型', 'papers/c.pdf', 'h3', 1);
             INSERT INTO chat_sessions(id, paper_id, kind, title, scope, collection_id) VALUES
                 (100, 1, 'paper', '文献会话', 'document', NULL),
                 (200, NULL, 'workspace', '目录会话', 'directory', 1),
                 (300, NULL, 'workspace', '头脑风暴', 'software', NULL);",
        )
        .expect("seed scoped");
    }

    /** 科研大脑图谱的种子：paper 1 两实体一关系，paper 2（越权侧）一实体。 */
    fn seed_graph(conn: &Connection) {
        conn.execute_batch(
            "INSERT INTO kg_entities(id, paper_id, name, name_norm, mention_count, first_seen_segment)
             VALUES (1, 1, 'Self-Attention', 'selfattention', 9, 1),
                    (2, 1, 'Transformer', 'transformer', 6, 2),
                    (3, 2, 'BERT', 'bert', 4, 1);
             INSERT INTO kg_relations(paper_id, subject_id, object_id, predicate, predicate_norm,
                                      confidence, source_segment, source_page)
             VALUES (1, 1, 2, '基于', '基于', 0.9, 2, 3);",
        )
        .expect("seed graph");
    }

    fn graph_args(scope: Option<&str>, query: &str, limit: Option<u64>) -> Value {
        let mut args = serde_json::Map::new();
        if let Some(scope) = scope {
            args.insert("scope".into(), Value::String(scope.into()));
        }
        if !query.is_empty() {
            args.insert("query".into(), Value::String(query.into()));
        }
        if let Some(limit) = limit {
            args.insert("limit".into(), Value::from(limit));
        }
        Value::Object(args)
    }

    /// 四期 M4 验收口径：三作用域 × 越权（R4 同款）。请求面比会话大的整单拒绝，
    /// 错误文案带「越权」与「审计」；请求面 ≤ 会话的放行。
    #[test]
    fn knowledge_graph_enforces_scope_on_all_three_levels() {
        let (conn, _dir, ui) = migrated_with_ui();
        seed_scoped(&conn);
        seed_graph(&conn);
        let paper_ui = UiContext::new();
        paper_ui.update(Some(1), 1, "");

        // 文档级会话：默认（= 本篇）可以；要 software 越权。
        let doc = SessionScope::Document(1);
        let ok = knowledge_graph(&conn, &graph_args(None, "", None), &doc, &paper_ui)
            .expect("默认作用域放行");
        assert!(ok.contains("《基于深度学习的文本检索》"), "{ok}");
        let err = knowledge_graph(
            &conn,
            &graph_args(Some("software"), "", None),
            &doc,
            &paper_ui,
        )
        .expect_err("文档级要全库：越权");
        assert!(err.contains("越权") && err.contains("审计"), "{err}");
        let err = knowledge_graph(
            &conn,
            &graph_args(Some("directory"), "", None),
            &doc,
            &paper_ui,
        )
        .expect_err("文档级要目录级：越权");
        assert!(err.contains("越权"), "{err}");

        // 目录级会话（目录 1，含 paper 1、3）：默认放行；要 software 越权；
        // 要 document 退到阅读器正开的文献——开的是目录内的 paper 1，放行。
        let dir_scope = SessionScope::Directory(1);
        assert!(knowledge_graph(&conn, &graph_args(None, "", None), &dir_scope, &paper_ui)
            .expect("目录级默认放行")
            .contains("2 篇文献"));
        let err = knowledge_graph(
            &conn,
            &graph_args(Some("software"), "", None),
            &dir_scope,
            &paper_ui,
        )
        .expect_err("目录级要全库：越权");
        assert!(err.contains("越权"), "{err}");
        assert!(knowledge_graph(
            &conn,
            &graph_args(Some("document"), "", None),
            &dir_scope,
            &paper_ui,
        )
        .expect("目录级退到阅读器开的目录内文献")
        .contains("《基于深度学习的文本检索》"));

        // 目录级会话、阅读器开着目录外的 paper 2：要 document 越权拒绝。
        let outside_ui = UiContext::new();
        outside_ui.update(Some(2), 1, "");
        let err = knowledge_graph(
            &conn,
            &graph_args(Some("document"), "", None),
            &dir_scope,
            &outside_ui,
        )
        .expect_err("阅读器开着目录外的文献：越权");
        assert!(err.contains("越权"), "{err}");

        // 软件级会话：三档随便挑；没开文献时 document 报可读的错误（不是越权）。
        let soft = SessionScope::Software;
        let ok = knowledge_graph(&conn, &graph_args(None, "", None), &soft, &ui)
            .expect("软件级默认放行");
        assert!(ok.contains("3 篇文献"), "{ok}");
        let err = knowledge_graph(&conn, &graph_args(Some("document"), "", None), &soft, &ui)
            .expect_err("软件级要 document 但没开文献");
        assert!(err.contains("先打开一篇文献"), "{err}");
        assert!(knowledge_graph(
            &conn,
            &graph_args(Some("document"), "", None),
            &soft,
            &paper_ui,
        )
        .expect("软件级退到阅读器开的文献")
        .contains("1 篇文献"));
    }

    /// 空查询 = 摘要：覆盖（已抽 / 未抽）、合计、高频实体 top10、下一步提示。
    #[test]
    fn knowledge_graph_summary_reports_coverage_and_top_entities() {
        let (conn, _dir, ui) = migrated_with_ui();
        seed_scoped(&conn);
        seed_graph(&conn);
        let text = knowledge_graph(&conn, &graph_args(None, "", None), &SessionScope::Software, &ui)
            .expect("summary");
        assert!(
            text.starts_with("知识图谱摘要 · 全库：3 篇文献，已抽取图谱 2 篇、3 个实体、1 条关系。"),
            "{text}"
        );
        assert!(text.contains("ref:1《基于深度学习的文本检索》：2 个实体 · 1 条关系"), "{text}");
        assert!(text.contains("还没抽取图谱的 1 篇：id=3"), "{text}");
        assert!(text.contains("1. Self-Attention（提及 9 次）"), "{text}");
        assert!(text.contains("3. BERT（提及 4 次）"), "{text}");
        assert!(text.contains("query="), "{text}");
    }

    /// 带查询 = 命中实体 + 相邻三元组（ref 标记带页码与段号）；limit 封顶有提示。
    #[test]
    fn knowledge_graph_query_hits_entities_with_refs_and_limit() {
        let (conn, _dir, ui) = migrated_with_ui();
        seed_scoped(&conn);
        seed_graph(&conn);

        // 大小写变体也要能命中（归一名等值）。
        let text = knowledge_graph(
            &conn,
            &graph_args(None, "self attention", None),
            &SessionScope::Software,
            &ui,
        )
        .expect("query");
        assert!(text.contains("命中 1 个实体"), "{text}");
        assert!(text.contains("【Self-Attention】（提及 9 次；ref:1"), "{text}");
        assert!(
            text.contains("Self-Attention —基于→ Transformer（ref:1#p3 段2）"),
            "{text}"
        );

        // 命不中：可读的空结果，不报错。
        let miss = knowledge_graph(&conn, &graph_args(None, "不存在的实体", None), &SessionScope::Software, &ui)
            .expect("miss");
        assert!(miss.contains("没有名字包含"), "{miss}");

        // limit=0 视为缺省 30（>0 才认）；这里验证 limit 正常收紧并提示。
        let capped = knowledge_graph(
            &conn,
            &graph_args(None, "self", Some(1)),
            &SessionScope::Software,
            &ui,
        )
        .expect("capped");
        assert!(capped.contains("上限 1 条"), "{capped}");
        assert!(capped.contains("达到 limit 上限"), "{capped}");
    }

    #[test]
    fn resolve_scope_maps_sessions_and_falls_back_to_software() {
        let (conn, _dir) = migrated();
        seed_scoped(&conn);
        assert_eq!(resolve_scope(&conn, Some(100)), SessionScope::Document(1));
        assert_eq!(resolve_scope(&conn, Some(200)), SessionScope::Directory(1));
        assert_eq!(resolve_scope(&conn, Some(300)), SessionScope::Software);
        // 会话不在了 / 没带 session_id：按软件级（与 R4 之前的口径一致）。
        assert_eq!(resolve_scope(&conn, Some(999)), SessionScope::Software);
        assert_eq!(resolve_scope(&conn, None), SessionScope::Software);
    }

    /// 作用域外的文献：按文献的读工具一律拒绝，错误说明是哪种作用域并提示已记审计；
    /// 批量元数据混进一个越权的整单拒绝。文档级、目录级两套用例共用这一段。
    fn assert_outside_rejected(
        conn: &Connection,
        dir: &Path,
        ui: &UiContext,
        scope: &SessionScope,
        outside: i64,
        inside: i64,
    ) {
        for tool in [
            "read_paper_text",
            "read_notes",
            "read_translation",
            "open_paper",
        ] {
            let err = call_scoped(conn, dir, ui, scope, tool, json!({"paper_id": outside}))
                .expect_err("作用域外的文献要拒绝");
            assert!(err.contains("越权"), "{tool}：{err}");
            assert!(err.contains(&scope.describe()), "{tool}：{err}");
            assert!(err.contains("已拒绝并记录审计"), "{tool}：{err}");
        }
        let err = call_scoped(
            conn,
            dir,
            ui,
            scope,
            "get_paper_meta",
            json!({"paper_ids": [inside, outside]}),
        )
        .expect_err("混入越权 id 的批量查询要整单拒绝");
        assert!(err.contains("越权"), "{err}");
    }

    #[test]
    fn document_scope_only_sees_its_own_paper() {
        let (conn, dir) = migrated();
        seed_scoped(&conn);
        let ui = UiContext::new();
        let scope = SessionScope::Document(1);

        // 文献 2 不在这篇文献的作用域里。
        assert_outside_rejected(&conn, dir.path(), &ui, &scope, 2, 1);

        // 自己的文献照常。
        assert!(
            call_scoped(
                &conn,
                dir.path(),
                &ui,
                &scope,
                "get_paper_meta",
                json!({"paper_ids": [1]})
            )
            .is_ok()
        );

        // 检索：命中里不属于本文件的文献被滤掉（文献 2 的正文页里就有 self-attention）。
        let text = call_scoped(
            &conn,
            dir.path(),
            &ui,
            &scope,
            "search_library",
            json!({"query": "self-attention"}),
        )
        .expect("search");
        assert!(!text.contains("id=2"), "文档级检索不该看见文献 2：{text}");
        // 「注意力」命中文献 1 的笔记，应该看得到。
        let text = call_scoped(
            &conn,
            dir.path(),
            &ui,
            &scope,
            "search_library",
            json!({"query": "注意力"}),
        )
        .expect("search");
        assert!(text.contains("id=1"), "{text}");

        // 目录列表：只看本文件所在的子树，未分组不可见。
        let text = call_scoped(
            &conn,
            dir.path(),
            &ui,
            &scope,
            "list_collections",
            json!({}),
        )
        .expect("list");
        assert!(text.contains("综述"), "{text}");
        assert!(!text.contains("未分组"), "{text}");
        assert!(!text.contains("别处"), "{text}");
    }

    #[test]
    fn directory_scope_covers_the_subtree_and_rejects_outside() {
        let (conn, dir) = migrated();
        seed_scoped(&conn);
        let ui = UiContext::new();
        let scope = SessionScope::Directory(1);

        // 未分组的文献 2 不在目录 1 的子树里：读工具与批量元数据一律拒绝。
        assert_outside_rejected(&conn, dir.path(), &ui, &scope, 2, 1);

        // 子目录里的文献 3 也在作用域里：子树内的两篇都读得到。
        for paper_id in [1, 3] {
            assert!(
                call_scoped(
                    &conn,
                    dir.path(),
                    &ui,
                    &scope,
                    "read_paper_text",
                    json!({"paper_id": paper_id, "from_page": 1, "to_page": 2})
                )
                .is_ok()
            );
        }

        // 检索：子树内的文献 1、3 可见，未分组的 2 被滤掉。
        let text = call_scoped(
            &conn,
            dir.path(),
            &ui,
            &scope,
            "search_library",
            json!({"query": "self-attention"}),
        )
        .expect("search");
        assert!(!text.contains("id=2"), "{text}");

        // 目录列表：只看绑定的子树（综述 + 经典），未分组与别处不可见。
        let text = call_scoped(
            &conn,
            dir.path(),
            &ui,
            &scope,
            "list_collections",
            json!({}),
        )
        .expect("list");
        assert!(text.contains("综述") && text.contains("经典"), "{text}");
        assert!(!text.contains("未分组") && !text.contains("别处"), "{text}");
        assert!(text.contains("2 篇"), "此作用域里共 2 篇：{text}");
    }

    #[test]
    fn software_scope_sees_everything() {
        let (conn, dir) = migrated();
        seed_scoped(&conn);
        let ui = UiContext::new();
        let scope = SessionScope::Software;

        let text = call_scoped(
            &conn,
            dir.path(),
            &ui,
            &scope,
            "search_library",
            json!({"query": "self-attention"}),
        )
        .expect("search");
        assert!(text.contains("id=2"), "软件级看得见未分组文献：{text}");

        let text = call_scoped(
            &conn,
            dir.path(),
            &ui,
            &scope,
            "list_collections",
            json!({}),
        )
        .expect("list");
        assert!(text.contains("未分组") && text.contains("别处"), "{text}");

        assert!(
            call_scoped(
                &conn,
                dir.path(),
                &ui,
                &scope,
                "read_notes",
                json!({"paper_id": 2})
            )
            .is_ok()
        );
    }

    #[test]
    fn append_note_outside_scope_is_rejected_without_asking() {
        let (conn, dir) = migrated();
        seed_scoped(&conn);
        let ui = UiContext::new();
        let perms = PermissionHub::new();
        // 文档级、目录级会话试图往作用域外的文献 2 写笔记：连确认框都不该出
        // （没有读者点头也立刻拒绝）。
        for scope in [SessionScope::Document(1), SessionScope::Directory(1)] {
            let err = call_with_scope(
                dir.path(),
                &ui,
                &perms,
                Path::new("/nonexistent"),
                &scope,
                "append_note",
                json!({"paper_id": 2, "page": 1, "content": "越权笔记"}),
            )
            .expect_err("越权写入要拒绝");
            assert!(err.contains("越权"), "{scope:?}：{err}");
        }
        // 确认通道里没有挂起的请求。
        assert!(perms.pending().is_empty(), "越权时确认框都不该出现");
    }

    // ---------- 权限档（三期 R5-A/A4） ----------

    /// 盯着确认通道的看门人：一有请求就记下它、按给定的回答替读者答——该弹框的用例不用等，
    /// 不该弹框的用例也不会卡到超时才知道（记下来的请求就是证据）。离开作用域就收工。
    struct PromptWatch {
        requests: Arc<Mutex<Vec<PermissionRequest>>>,
        stop: Arc<AtomicBool>,
    }

    impl PromptWatch {
        fn requests(&self) -> Vec<PermissionRequest> {
            self.requests.lock().expect("watch lock").clone()
        }
    }

    impl Drop for PromptWatch {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
        }
    }

    fn watch_prompts(perms: &Arc<PermissionHub>, answer: PermissionAnswer) -> PromptWatch {
        let hub = Arc::clone(perms);
        let requests = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let (log, flag) = (Arc::clone(&requests), Arc::clone(&stop));
        std::thread::spawn(move || {
            // 最多盯 10 秒（用例忘了 drop 看门人也不会一直转）。
            for _ in 0..5_000 {
                if flag.load(Ordering::SeqCst) {
                    return;
                }
                if let Some(first) = hub.pending().first() {
                    log.lock().expect("watch lock").push(first.clone());
                    let _ = hub.answer(first.id, answer.clone());
                }
                std::thread::sleep(Duration::from_millis(2));
            }
        });
        PromptWatch { requests, stop }
    }

    /// 权限矩阵：四档 × 四个工具的逐格对照（owner 那四种说法）。改口径就改 needs_confirmation
    /// 和这张表。
    #[test]
    fn permission_matrix_decides_which_tools_ask() {
        use PermissionLevel::{AcceptEdits, ApproveForMe, Ask, FullAccess};
        // (工具, [请求批准, 接受编辑, 替我批准, 完全访问])：true = 执行前先问读者。
        let matrix = [
            ("ask_user", [true, true, true, true]),
            ("append_note", [true, false, false, false]),
            ("import_papers", [true, true, false, false]),
            (EXTERNAL_SEARCH_GATE, [true, true, true, false]),
        ];
        let levels = [Ask, AcceptEdits, ApproveForMe, FullAccess];
        for (tool, expected) in matrix {
            for (level, ask) in levels.into_iter().zip(expected) {
                assert_eq!(
                    needs_confirmation(level, tool),
                    ask,
                    "{tool} @ {}",
                    level.label()
                );
            }
        }
        // 只读工具与界面跳转哪一档都不问；闸是桥认识的名字、按交互工具的时限等读者。
        for tool in READ_ONLY_TOOL_NAMES {
            for level in levels {
                assert!(
                    !needs_confirmation(level, tool),
                    "{tool} @ {}",
                    level.label()
                );
            }
        }
        assert!(!needs_confirmation(Ask, "open_paper"));
        assert!(is_known_tool(EXTERNAL_SEARCH_GATE));
        assert_eq!(
            tool_timeout(EXTERNAL_SEARCH_GATE),
            super::super::INTERACTIVE_TOOL_TIMEOUT
        );
    }

    /// 写笔记：「接受编辑」起不弹确认框、直接写，结果里注明这一档和「读者没有逐条确认」；
    /// 「请求批准」照旧先问，读者不点头就不写。
    #[test]
    fn append_note_writes_without_asking_from_accept_edits() {
        let (conn, dir) = migrated();
        seed(&conn);
        let ui = UiContext::new();
        let root = dir.path().join("library");
        let args = json!({"paper_id": 1, "page": 3, "content": "自动写的结论"});
        for level in [
            PermissionLevel::AcceptEdits,
            PermissionLevel::ApproveForMe,
            PermissionLevel::FullAccess,
        ] {
            let perms = Arc::new(PermissionHub::new());
            let watch = watch_prompts(
                &perms,
                PermissionAnswer::Denied {
                    reason: "不该问到这里".into(),
                },
            );
            let done = call_as(
                dir.path(),
                &ui,
                &perms,
                &root,
                level,
                "append_note",
                args.clone(),
            )
            .expect("直接写");
            assert!(
                watch.requests().is_empty(),
                "{} 不该弹确认框：{:?}",
                level.label(),
                watch.requests()
            );
            assert_eq!(done.granted, None, "闸之外的工具有没有 granted 这一项");
            assert!(
                done.text.contains("已把笔记写进") && done.text.contains("没有弹确认框"),
                "{}",
                done.text
            );
            assert!(done.text.contains(level.label()), "{}", done.text);
            assert!(perms.pending().is_empty());
        }
        let written: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM notes WHERE paper_id = 1 AND page = 3 AND content = '自动写的结论'",
                [],
                |row| row.get(0),
            )
            .expect("count");
        assert_eq!(written, 3, "三档各写了一条");

        // 「请求批准」：先问；读者取消就不写，结果里说明被拒、不带「没有弹确认框」。
        let perms = Arc::new(PermissionHub::new());
        let watch = watch_prompts(
            &perms,
            PermissionAnswer::Denied {
                reason: "读者取消了这次提问".into(),
            },
        );
        let done = call_as(
            dir.path(),
            &ui,
            &perms,
            &root,
            PermissionLevel::Ask,
            "append_note",
            args,
        )
        .expect("问过了");
        let requests = watch.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].kind, "append_note");
        assert!(
            requests[0].body.contains("自动写的结论"),
            "{}",
            requests[0].body
        );
        assert!(
            done.text.contains("读者没有同意写这条笔记") && !done.text.contains("没有弹确认框"),
            "{}",
            done.text
        );
        let still: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM notes WHERE content = '自动写的结论'",
                [],
                |r| r.get(0),
            )
            .expect("count");
        assert_eq!(still, 3, "读者没同意，不该多写");
    }

    /// 入库：「接受编辑」还要问（入库不是编辑类），读者不点头就不下载；「替我批准」起不问、
    /// 直接做，结果里注明。条目不带 pdf_url：不联网、不下载，只看确认与否。
    #[test]
    fn import_papers_asks_until_approve_for_me() {
        let (conn, dir) = migrated();
        seed(&conn);
        let ui = UiContext::new();
        let root = dir.path().join("library");
        let args = json!({
            "items": [{ "title": "No PDF Here", "source": "openalex", "link": "https://example.org/p/1" }]
        });

        for level in [PermissionLevel::Ask, PermissionLevel::AcceptEdits] {
            let perms = Arc::new(PermissionHub::new());
            let watch = watch_prompts(
                &perms,
                PermissionAnswer::Denied {
                    reason: "读者取消了这次提问".into(),
                },
            );
            let denied = call_as(
                dir.path(),
                &ui,
                &perms,
                &root,
                level,
                "import_papers",
                args.clone(),
            )
            .expect("问过了");
            let requests = watch.requests();
            assert_eq!(requests.len(), 1, "{}", level.label());
            assert_eq!(requests[0].kind, "import_papers");
            assert!(
                requests[0].body.contains("No PDF Here"),
                "{}",
                requests[0].body
            );
            assert!(
                denied.text.contains("读者没有同意入库") && !denied.text.contains("没有弹确认框"),
                "{}",
                denied.text
            );
        }

        for level in [PermissionLevel::ApproveForMe, PermissionLevel::FullAccess] {
            let perms = Arc::new(PermissionHub::new());
            let watch = watch_prompts(
                &perms,
                PermissionAnswer::Denied {
                    reason: "不该问到这里".into(),
                },
            );
            let done = call_as(
                dir.path(),
                &ui,
                &perms,
                &root,
                level,
                "import_papers",
                args.clone(),
            )
            .expect("直接入库");
            assert!(
                watch.requests().is_empty(),
                "{} 不该弹确认框",
                level.label()
            );
            assert!(
                done.text.contains("没有开放获取的 PDF 链接，未入库"),
                "{}",
                done.text
            );
            assert!(
                done.text.contains("没有弹确认框") && done.text.contains(level.label()),
                "{}",
                done.text
            );
        }
    }

    /// 联网检索的闸：到「替我批准」为止都先问读者（确认框里写明哪个源、什么词、要出网），
    /// 同意才放行、不同意明确不放行；「完全访问」不问、直接放行。参数不对在问之前就报错。
    #[test]
    fn external_search_gate_asks_until_full_access() {
        let (_conn, dir) = migrated();
        let ui = UiContext::new();
        let root = dir.path().join("library");
        let args = json!({"source": "openalex", "query": "attention is all you need"});
        for level in [
            PermissionLevel::Ask,
            PermissionLevel::AcceptEdits,
            PermissionLevel::ApproveForMe,
        ] {
            // 读者取消：不放行，给模型的话里说明别再试、可以请读者换一档。
            let perms = Arc::new(PermissionHub::new());
            let watch = watch_prompts(
                &perms,
                PermissionAnswer::Denied {
                    reason: "读者取消了这次提问".into(),
                },
            );
            let denied = call_as(
                dir.path(),
                &ui,
                &perms,
                &root,
                level,
                EXTERNAL_SEARCH_GATE,
                args.clone(),
            )
            .expect("问过了");
            let requests = watch.requests();
            assert_eq!(requests.len(), 1, "{}", level.label());
            assert_eq!(requests[0].kind, "external_search");
            assert!(
                requests[0].title.contains("联网检索"),
                "{}",
                requests[0].title
            );
            assert!(
                requests[0].body.contains("OpenAlex")
                    && requests[0].body.contains("attention is all you need")
                    && requests[0].body.contains("本机出网"),
                "{}",
                requests[0].body
            );
            assert_eq!(denied.granted, Some(false));
            assert!(
                denied.text.contains("读者没有同意这次联网检索"),
                "{}",
                denied.text
            );

            // 读者同意：放行。
            let perms = Arc::new(PermissionHub::new());
            let watch = watch_prompts(
                &perms,
                PermissionAnswer::Granted {
                    text: String::new(),
                },
            );
            let allowed = call_as(
                dir.path(),
                &ui,
                &perms,
                &root,
                level,
                EXTERNAL_SEARCH_GATE,
                args.clone(),
            )
            .expect("问过了");
            assert_eq!(watch.requests().len(), 1, "{}", level.label());
            assert_eq!(allowed.granted, Some(true));
            assert!(
                allowed.text.contains("读者同意了这次联网检索"),
                "{}",
                allowed.text
            );
        }

        // 完全访问：不问，直接放行。
        let perms = Arc::new(PermissionHub::new());
        let watch = watch_prompts(
            &perms,
            PermissionAnswer::Denied {
                reason: "不该问到这里".into(),
            },
        );
        let passed = call_as(
            dir.path(),
            &ui,
            &perms,
            &root,
            PermissionLevel::FullAccess,
            EXTERNAL_SEARCH_GATE,
            args.clone(),
        )
        .expect("直接放行");
        assert!(watch.requests().is_empty(), "完全访问不该弹确认框");
        assert_eq!(passed.granted, Some(true));
        assert!(
            passed.text.contains("「完全访问」档") && passed.text.contains("不用逐次确认"),
            "{}",
            passed.text
        );

        // 参数不对：问之前就报错，不浪费读者一次点头（连「请求批准」档也不弹框）。
        let perms = Arc::new(PermissionHub::new());
        let unknown = call_as(
            dir.path(),
            &ui,
            &perms,
            &root,
            PermissionLevel::Ask,
            EXTERNAL_SEARCH_GATE,
            json!({"source": "wiki", "query": "anything"}),
        )
        .expect_err("不认识的源");
        assert!(unknown.contains("不认识的检索源"), "{unknown}");
        let blank = call_as(
            dir.path(),
            &ui,
            &perms,
            &root,
            PermissionLevel::Ask,
            EXTERNAL_SEARCH_GATE,
            json!({"source": "arxiv", "query": "  "}),
        )
        .expect_err("没给关键词");
        assert!(blank.contains("缺少 query"), "{blank}");
        assert!(perms.pending().is_empty());
    }

    /// 向读者提问哪一档都照常问（它不是替读者把关，是模型在问问题）。
    #[test]
    fn ask_user_asks_at_every_level() {
        let (_conn, dir) = migrated();
        let ui = UiContext::new();
        let root = dir.path().join("library");
        for level in crate::chat::PERMISSION_LEVELS {
            let perms = Arc::new(PermissionHub::new());
            let watch = watch_prompts(
                &perms,
                PermissionAnswer::Granted {
                    text: "先查综述".into(),
                },
            );
            let done = call_as(
                dir.path(),
                &ui,
                &perms,
                &root,
                level,
                "ask_user",
                json!({"question": "先查哪个方向？"}),
            )
            .expect("问到");
            assert_eq!(watch.requests().len(), 1, "{}", level.label());
            assert_eq!(done.text, "读者的回答：先查综述");
        }
    }

    /// 权限档只管「要不要先问」，不放宽作用域：完全访问的会话往作用域外的文献写笔记，
    /// 照样连确认框都不弹就拒绝。
    #[test]
    fn permission_level_does_not_widen_the_scope() {
        let (conn, dir) = migrated();
        seed_scoped(&conn);
        let ui = UiContext::new();
        let perms = Arc::new(PermissionHub::new());
        let error = execute(
            dir.path(),
            &ui,
            &perms,
            Path::new("/nonexistent"),
            &SessionScope::Document(1),
            PermissionLevel::FullAccess,
            "append_note",
            json!({"paper_id": 2, "page": 1, "content": "越权笔记"}),
        )
        .expect_err("越权写入要拒绝");
        assert!(error.contains("越权"), "{error}");
        assert!(perms.pending().is_empty());
    }
}
