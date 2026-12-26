//! FTS5 全文检索数据层（二期前置改造 D2）。
//!
//! 覆盖字段：papers 的标题 / 作者 / 期刊 / 备注，加 notes 的笔记文本。
//! 「摘要」一期还没有独立列，备注（remarks）先顶上；二期加了摘要列后把它并进
//! papers_fts 即可（迁移里加一列 + 回填）。
//!
//! 中文分词：对比实验的结论是「逐字 bigram 预分词 + unicode61」，
//! 落地成两块——[`fts_bigram_text`]（切词）和 [`register_bigram_function`]
//! （注册成 SQL 标量函数 `fts_bigram`，迁移回填和触发器都用它）。
//! 查询入口 [`search`]：关键词 → 命中文献 + 片段 + 出处（字段、笔记页码）。
//! 本模块不改一期任何现有命令的对外行为；接线留给阶段 D。

use rusqlite::Connection;
use serde::Serialize;

/// 一个关键词的命中：在哪篇文献、哪个字段（或哪页笔记）、上下文片段。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub paper_id: i64,
    /// 命中文献当时的标题（出处的一部分；笔记命中时也带上，省得前端再查）。
    pub title: String,
    /// 命中字段：title / authors / journal / remarks / note。
    pub field: String,
    /// 命中片段（清掉了 bigram 预分词塞进中文里的空格）。
    pub snippet: String,
    /// 笔记命中时的页码；元数据字段命中为 None。
    pub page: Option<i64>,
}

/// 逐个字段最多取这么多条（整体再按 [`search`] 的 limit 截断）。
const PER_FIELD_LIMIT: i64 = 20;

/// `fts_search` 命令不传 limit 时的默认条数。
pub const DEFAULT_LIMIT: i64 = 50;

/// snippets 的匹配标记。阶段 D 接线时前端按这对标记做高亮。
const SNIPPET_OPEN: &str = "「";
const SNIPPET_CLOSE: &str = "」";
/// 片段在命中词两侧各取的字符数。
const SNIPPET_RADIUS: usize = 16;

/// 判断是否按「中文类文字」处理：CJK 表意文字（含扩展 A、兼容区）、假名、谚文。
/// 谚文虽然不是表意文字，但 unicode61 同样把整段谚文当一个 token，一并切。
fn is_cjk(ch: char) -> bool {
    matches!(ch as u32,
        0x3040..=0x30FF   // 平假名 + 片假名
        | 0x3400..=0x4DBF // CJK 扩展 A
        | 0x4E00..=0x9FFF // CJK 统一表意文字
        | 0xAC00..=0xD7AF // 谚文音节
        | 0xF900..=0xFAFF // CJK 兼容表意文字
    )
}

/// 把一段连续的中文类字符切成 bigram，写进 out（两字一词，空格分隔；单字保留单字）。
fn push_cjk_run(run: &[char], out: &mut String) {
    if run.len() == 1 {
        out.push(run[0]);
        out.push(' ');
        return;
    }
    for pair in run.windows(2) {
        out.push(pair[0]);
        out.push(pair[1]);
        out.push(' ');
    }
}

/// 文本 → FTS5 的索引/查询文本：中文类连续段切两字 bigram，其余原样保留。
///
/// unicode61 按空白和标点分词：英文照常按词入索引；中文段预先摊成
/// 「深度 度学 学习」这样的词序列后，查询端做同样的变换、按短语匹配，
/// 就等价于「原文包含该连续中文片段」。索引和查询必须走同一个函数，
/// 否则 token 对不上。
///
/// 中英文交界处补一个空格：unicode61 把汉字当普通字符，「Transformer的检索」
/// 不隔开会变成一个混合 token，英文词就查不到了。
pub fn fts_bigram_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len() * 2);
    let mut run: Vec<char> = Vec::new();
    for ch in text.chars() {
        if is_cjk(ch) {
            if run.is_empty() && !out.is_empty() && !out.ends_with(|c: char| c.is_whitespace()) {
                out.push(' ');
            }
            run.push(ch);
            continue;
        }
        if !run.is_empty() {
            push_cjk_run(&run, &mut out);
            run.clear();
        }
        out.push(ch);
    }
    if !run.is_empty() {
        push_cjk_run(&run, &mut out);
    }
    out
}

/// 注册 SQL 标量函数 `fts_bigram`：迁移回填与触发器同步索引时在 SQL 里用它预分词。
///
/// 必须在任何会触发索引写入的语句之前注册（[`crate::db::migrations::run_migrations`]
/// 的开头就调这里，所有连接都从它过一遍）。
pub fn register_bigram_function(conn: &Connection) -> Result<(), rusqlite::Error> {
    use rusqlite::functions::FunctionFlags;
    conn.create_scalar_function(
        "fts_bigram",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            let text: String = ctx.get(0)?;
            Ok(fts_bigram_text(&text))
        },
    )
}

/// 用户输入 → 关键词列表：按空白拆、剥掉 FTS5 短语语法字符 `"`、去掉空词。
fn query_terms(query: &str) -> Vec<String> {
    query
        .split_whitespace()
        .map(|term| term.chars().filter(|c| *c != '"').collect::<String>())
        .filter(|term| !term.is_empty())
        .collect()
}

/// 一个关键词 → 双引号短语（token 必须相邻 = 原文含这段连续文字）。
/// `column` 非空时加列过滤（只在该列上命中）。切不出 token 的词跳过。
fn phrase_for(term: &str, column: Option<&str>) -> Option<String> {
    let tokenized = fts_bigram_text(term);
    let words: Vec<&str> = tokenized.split_whitespace().collect();
    if words.is_empty() {
        return None;
    }
    let filter = column.map(|c| format!("{c}:")).unwrap_or_default();
    Some(format!("{filter}\"{}\"", words.join(" ")))
}

/// 关键词列表 → FTS5 MATCH 表达式：每个词一个短语，词间 AND。
fn match_expression_for(terms: &[String], column: Option<&str>) -> Option<String> {
    let phrases: Vec<String> = terms
        .iter()
        .filter_map(|term| phrase_for(term, column))
        .collect();
    if phrases.is_empty() {
        None
    } else {
        Some(phrases.join(" AND "))
    }
}

/// 在**原文**里找第一个出现的关键词，截它前后 [`SNIPPET_RADIUS`] 个字符做片段，
/// 「」包住命中词，截断处补省略号。找不到（理论上不会——FTS 已经命中）就从
/// 原文开头截一截。英文按不区分大小写找。
///
/// 片段不经过 bigram 预分词（那条路会把重叠字带进展示，「文本检索」显示成
/// 「文本本检检索」），所以展示出来和原文一字不差。
fn make_snippet(raw: &str, terms: &[String]) -> String {
    let chars: Vec<char> = raw.chars().collect();
    let mut span: Option<(usize, usize)> = None; // [start, end) 字符下标
    'outer: for term in terms {
        let needle: Vec<char> = term.chars().collect();
        if needle.is_empty() || needle.len() > chars.len() {
            continue;
        }
        for start in 0..=(chars.len() - needle.len()) {
            if (0..needle.len()).all(|k| chars[start + k].eq_ignore_ascii_case(&needle[k])) {
                span = Some((start, start + needle.len()));
                break 'outer;
            }
        }
    }
    let Some((hit_start, hit_end)) = span else {
        let end = chars.len().min(SNIPPET_RADIUS * 2);
        let head: String = chars[..end].iter().collect();
        return if end < chars.len() {
            format!("{head}…")
        } else {
            head
        };
    };
    let start = hit_start.saturating_sub(SNIPPET_RADIUS);
    let end = (hit_end + SNIPPET_RADIUS).min(chars.len());
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.extend(&chars[start..hit_start]);
    out.push_str(SNIPPET_OPEN);
    out.extend(&chars[hit_start..hit_end]);
    out.push_str(SNIPPET_CLOSE);
    out.extend(&chars[hit_end..end]);
    if end < chars.len() {
        out.push('…');
    }
    out
}

/// 关键词 → 命中列表（文献 + 片段 + 出处）。关键词为空（或全是空白）返回空表。
///
/// 按 title → authors → journal → remarks → note 的字段顺序逐列查，
/// 每列内按 bm25 相关度排序；跨字段的分数来自不同的 FTS 表，不直接可比，
/// 就按字段优先级排列。整体最多 limit 条（0 或负数视为 0）。
pub fn search(conn: &Connection, query: &str, limit: i64) -> Result<Vec<SearchHit>, String> {
    let limit = limit.max(0) as usize;
    let terms = query_terms(query);
    let mut hits = Vec::new();
    if limit == 0 || terms.is_empty() {
        return Ok(hits);
    }

    // papers 的四个元数据字段：FTS 负责「谁命中、怎么排」，片段从原文渲染。
    for (column, field, raw_column) in [
        ("title", "title", "p.title"),
        ("authors", "authors", "p.authors"),
        ("journal", "journal", "p.journal"),
        ("remarks", "remarks", "p.remarks"),
    ] {
        let Some(expr) = match_expression_for(&terms, Some(column)) else {
            return Ok(Vec::new());
        };
        let sql = format!(
            "SELECT f.rowid, p.title, {raw_column}
             FROM papers_fts f JOIN papers p ON p.id = f.rowid
             WHERE papers_fts MATCH ?1
             ORDER BY bm25(papers_fts)
             LIMIT ?2"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![expr, PER_FIELD_LIMIT], |row| {
                let raw: String = row.get(2)?;
                Ok(SearchHit {
                    paper_id: row.get(0)?,
                    title: row.get(1)?,
                    snippet: make_snippet(&raw, &terms),
                    field: field.to_string(),
                    page: None,
                })
            })
            .map_err(|e| e.to_string())?;
        hits.extend(
            rows.map(|r| r.map_err(|e| e.to_string()))
                .collect::<Result<Vec<_>, _>>()?,
        );
        if hits.len() >= limit {
            hits.truncate(limit);
            return Ok(hits);
        }
    }

    // 笔记文本：命中后带出文献与页码。
    if let Some(expr) = match_expression_for(&terms, Some("content")) {
        let sql = "SELECT n.paper_id, p.title, n.page, n.content
             FROM notes_fts f
             JOIN notes n ON n.id = f.rowid
             LEFT JOIN papers p ON p.id = n.paper_id
             WHERE notes_fts MATCH ?1
             ORDER BY bm25(notes_fts)
             LIMIT ?2";
        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![expr, PER_FIELD_LIMIT], |row| {
                let raw: String = row.get(3)?;
                Ok(SearchHit {
                    paper_id: row.get(0)?,
                    title: row.get::<_, String>(1).unwrap_or_default(),
                    snippet: make_snippet(&raw, &terms),
                    field: "note".to_string(),
                    page: row.get(2)?,
                })
            })
            .map_err(|e| e.to_string())?;
        hits.extend(
            rows.map(|r| r.map_err(|e| e.to_string()))
                .collect::<Result<Vec<_>, _>>()?,
        );
    }

    hits.truncate(limit);
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn migrated() -> (Connection, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = Connection::open(dir.path().join("t.db")).expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        (conn, dir)
    }

    fn seed_paper(conn: &Connection, id: i64, title: &str, remarks: &str) {
        conn.execute(
            "INSERT INTO papers(id, title, authors, journal, remarks, file_path, file_hash, file_size)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1)",
            rusqlite::params![
                id,
                title,
                "张三, 李四",
                "计算机学报",
                remarks,
                format!("papers/p{id}.pdf"),
                format!("h{id}")
            ],
        )
        .expect("seed paper");
    }

    // ---------- 分词 ----------

    #[test]
    fn bigram_splits_cjk_runs_and_keeps_other_text() {
        assert_eq!(fts_bigram_text("深度学习"), "深度 度学 学习 ");
        assert_eq!(fts_bigram_text("图"), "图 ");
        assert_eq!(
            fts_bigram_text("Attention is all you need"),
            "Attention is all you need"
        );
        // 中英混排：中文段切 bigram，英文原样，段间保留原有分隔。
        assert_eq!(
            fts_bigram_text("基于Transformer的检索"),
            "基于 Transformer 的检 检索 "
        );
        assert_eq!(fts_bigram_text(""), "");
    }

    #[test]
    fn match_expression_builds_quoted_phrases_joined_by_and() {
        assert_eq!(
            match_expression_for(&query_terms("深度学习"), Some("title")).as_deref(),
            Some("title:\"深度 度学 学习\"")
        );
        assert_eq!(
            match_expression_for(&query_terms("attention 深度学习"), None).as_deref(),
            Some("\"attention\" AND \"深度 度学 学习\"")
        );
        // 空白、只剩引号的词都拿不出短语 → None（调用方返回空结果）。
        assert_eq!(match_expression_for(&query_terms("   "), None), None);
        assert_eq!(match_expression_for(&query_terms("\"\""), None), None);
    }

    #[test]
    fn snippets_come_from_the_raw_text_with_markers_and_ellipses() {
        // 命中词在中间：前后各留 SNIPPET_RADIUS 个字符，两侧截断补省略号。
        let raw = "前文".repeat(20) + "深度学习" + &"后文".repeat(20);
        let snippet = make_snippet(&raw, &["深度学习".to_string()]);
        assert_eq!(
            snippet,
            format!("…{}「深度学习」{}…", "前文".repeat(8), "后文".repeat(8)),
            "片段与原文一字不差（半径 {SNIPPET_RADIUS} 个字符）"
        );

        // 命中词靠头：不补开头的省略号；英文不区分大小写。
        let snippet = make_snippet("Attention is all you need", &["attention".to_string()]);
        assert_eq!(snippet, "「Attention」 is all you need");

        // 多关键词：围住第一个找得到的。
        let snippet = make_snippet("甲乙丙丁", &["不存在".to_string(), "丙丁".to_string()]);
        assert_eq!(snippet, "甲乙「丙丁」");

        // 都找不到（不该发生）：从头截一截。
        let snippet = make_snippet("短短", &["很长很长的词".to_string()]);
        assert_eq!(snippet, "短短");
    }

    // ---------- 对比实验（结论固化）：unicode61 直接吃原文 vs bigram 预分词 ----------

    /// 同一批中英文语料，两条索引路线跑同一组查询，逐条比对命中。
    /// 结论（详见验收报告）：raw 路线整段中文是一个 token，查段内片段全部 miss；
    /// bigram 路线中英文都能命中。阶段 D 换分词方案前，先让这条测试红。
    #[test]
    fn tokenizer_experiment_bigram_beats_raw_unicode61_on_chinese() {
        let (conn, _dir) = migrated();
        conn.execute_batch(
            "CREATE VIRTUAL TABLE raw_fts USING fts5(text, tokenize='unicode61');
             CREATE VIRTUAL TABLE bigram_fts USING fts5(text, tokenize='unicode61');
             INSERT INTO raw_fts(rowid, text) VALUES (1, '基于深度学习的文本检索方法研究');
             INSERT INTO raw_fts(rowid, text) VALUES (2, 'Attention Is All You Need');
             INSERT INTO bigram_fts(rowid, text) VALUES (1, '基于 深度 度学 学习 的文 文本 本检 检索 索方 方法 法研 研究 ');
             INSERT INTO bigram_fts(rowid, text) VALUES (2, 'Attention Is All You Need');",
        )
        .expect("experiment tables");

        let hits = |table: &str, phrase: &str| -> i64 {
            conn.query_row(
                &format!("SELECT count(*) FROM {table} WHERE {table} MATCH ?1"),
                [format!("\"{phrase}\"")],
                |r| r.get(0),
            )
            .unwrap_or(0)
        };

        // 中文查询（原文是更长段落的一部分，正是实际使用形态）：
        for query in ["深度学习", "文本检索", "方法研究"] {
            let bigram_query = fts_bigram_text(query);
            assert_eq!(
                hits("raw_fts", query),
                0,
                "raw 路线不该命中「{query}」——若是，实验前提变了"
            );
            assert_eq!(
                hits("bigram_fts", bigram_query.trim()),
                1,
                "bigram 路线应命中「{query}」"
            );
        }
        // 英文两路线等价：
        for table in ["raw_fts", "bigram_fts"] {
            assert_eq!(hits(table, "Attention"), 1);
            assert_eq!(
                hits(table, "attention"),
                1,
                "unicode61 大小写不敏感，两路线一致"
            );
        }
    }

    // ---------- 检索 ----------

    #[test]
    fn english_and_chinese_keywords_hit_metadata_fields() {
        let (conn, _dir) = migrated();
        seed_paper(&conn, 1, "基于深度学习的文本检索", "以中文备注为准");
        seed_paper(&conn, 2, "Attention Is All You Need", "");

        let hits = search(&conn, "attention", 10).expect("search");
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!((hits[0].paper_id, hits[0].field.as_str()), (2, "title"));
        assert!(
            hits[0].snippet.contains("「Attention」"),
            "{}",
            hits[0].snippet
        );

        // 中文关键词：命中标题（备注里没有这个词，不该命中）。
        let hits = search(&conn, "文本检索", 10).expect("search");
        let fields: Vec<(&i64, &str)> = hits
            .iter()
            .map(|h| (&h.paper_id, h.field.as_str()))
            .collect();
        assert_eq!(fields, [(&1, "title")], "{hits:?}");
        assert!(
            hits[0].snippet.contains("「文本检索」"),
            "命中片段要带标记、与原文一字不差：{}",
            hits[0].snippet
        );

        // 中文关键词查备注。
        let hits = search(&conn, "中文备注", 10).expect("search");
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].field, "remarks");
        assert!(
            hits[0].snippet.contains("「中文备注」"),
            "{}",
            hits[0].snippet
        );

        // 多关键词 AND。
        let hits = search(&conn, "深度学习 检索", 10).expect("search");
        assert!(hits.iter().all(|h| h.paper_id == 1), "{hits:?}");
        let hits = search(&conn, "深度学习 不存在词", 10).expect("search");
        assert!(hits.is_empty(), "{hits:?}");
    }

    #[test]
    fn note_hits_carry_paper_and_page_and_edits_stay_in_sync() {
        let (conn, _dir) = migrated();
        seed_paper(&conn, 1, "任意标题", "");
        let note = |content: &str| {
            conn.execute(
                "INSERT INTO notes(paper_id, page, content) VALUES (1, 3, ?1)",
                [content],
            )
            .expect("note");
            conn.last_insert_rowid()
        };
        let id = note("这篇文献的实验设计很有参考价值");

        let hits = search(&conn, "实验设计", 10).expect("search");
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(
            (hits[0].paper_id, hits[0].field.as_str(), hits[0].page),
            (1, "note", Some(3))
        );
        assert_eq!(hits[0].title, "任意标题");
        assert!(
            hits[0].snippet.contains("「实验设计」"),
            "{}",
            hits[0].snippet
        );

        // 改备注内容 → 触发器同步：新词能查到，旧词查不到。
        conn.execute(
            "UPDATE notes SET content = '改为记录复现细节' WHERE id = ?1",
            [id],
        )
        .expect("update");
        assert_eq!(search(&conn, "复现细节", 10).expect("search").len(), 1);
        assert!(search(&conn, "实验设计", 10).expect("search").is_empty());

        // 删备注 / 删文献 → 索引跟着清。
        conn.execute("DELETE FROM notes WHERE id = ?1", [id])
            .expect("delete note");
        assert!(search(&conn, "复现细节", 10).expect("search").is_empty());
        note("再记一条机器学习笔记");
        conn.execute("DELETE FROM papers WHERE id = 1", [])
            .expect("delete paper");
        assert!(search(&conn, "机器学习", 10).expect("search").is_empty());
    }

    #[test]
    fn editing_paper_metadata_resyncs_the_index() {
        let (conn, _dir) = migrated();
        seed_paper(&conn, 1, "旧标题", "");
        assert_eq!(search(&conn, "旧标题", 10).expect("search").len(), 1);

        conn.execute(
            "UPDATE papers SET title = '新标题：图神经网络综述', remarks = '备注' WHERE id = 1",
            [],
        )
        .expect("update");
        assert!(search(&conn, "旧标题", 10).expect("search").is_empty());
        let hits = search(&conn, "图神经网络", 10).expect("search");
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].field, "title");

        // 只改阅读进度不该惊动索引：current_page 不在触发器盯的列里。
        conn.execute("UPDATE papers SET current_page = 5 WHERE id = 1", [])
            .expect("progress");
        assert_eq!(search(&conn, "图神经网络", 10).expect("search").len(), 1);
    }

    /// 验收要求：一篇真实论文的标题/摘要命中。用识别链路从 fixture 里认出的
    /// 真实标题（「Attention Is All You Need」，见 metadata.rs 的固化测试），
    /// 备注放真实摘要的首句（与 PDF 首页文本一致）。
    #[test]
    fn a_real_papers_title_and_abstract_hit() {
        let (conn, _dir) = migrated();
        let fixture =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/1706.03762.pdf");
        let meta = crate::paper::metadata::extract_metadata(&fixture);
        assert_eq!(meta.title, "Attention Is All You Need");
        // 真实摘要首句（arXiv 1706.03762 摘要开头，逐字）。
        conn.execute(
            "INSERT INTO papers(id, title, authors, journal, remarks, file_path, file_hash, file_size)
             VALUES (1, ?1, 'Vaswani et al.', 'NIPS 2017', ?2, 'papers/a.pdf', 'h1', 1)",
            rusqlite::params![
                meta.title,
                "The dominant sequence transduction models are based on complex recurrent or convolutional neural networks that include an encoder and a decoder."
            ],
        )
        .expect("seed");

        let hits = search(&conn, "attention", 10).expect("search");
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].field, "title");

        let hits = search(&conn, "recurrent convolutional", 10).expect("search");
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].field, "remarks");
        assert!(hits[0].snippet.contains("recurrent"), "{}", hits[0].snippet);
    }

    #[test]
    fn empty_or_junk_queries_return_nothing_and_limit_is_respected() {
        let (conn, _dir) = migrated();
        seed_paper(&conn, 1, "图神经网络", "");
        seed_paper(&conn, 2, "图神经网络应用", "");
        assert!(search(&conn, "", 10).expect("search").is_empty());
        assert!(search(&conn, "  \"\" ", 10).expect("search").is_empty());
        assert_eq!(search(&conn, "图神经网络", 0).expect("search").len(), 0);
        assert_eq!(search(&conn, "图神经网络", 1).expect("search").len(), 1);
    }
}
