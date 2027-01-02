//! 页级文本缓存（二期前置改造 D1）。
//!
//! 打开文献时，前端把 pdf.js 抽取并规整好的每页文本（与对话上下文、整篇翻译
//! 同一条管线，见 `src/reader/text.ts`）回传到这里落库；`text_hash` 记内容指纹，
//! 同页内容没变就跳过重写。从未打开过的文献可以用 [`backfill_page_texts`]
//! 手动批量补齐（Rust 侧用 pdf-extract 抽取，按 `\x0C` 分页对齐页码）。
//!
//! 这个缓存是「预计算」性质：AI 功能取当前页 / 全文文本时先查缓存，
//! 命中就不必再跑一遍抽取。接线留给后续阶段，这里只做数据层。

use std::path::Path;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// 前端回传的一页文本。
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageTextInput {
    pub page_no: i64,
    pub text: String,
}

/// 一次落库的结果：写了几页、几页内容没变直接跳过。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveOutcome {
    pub written: usize,
    pub skipped: usize,
}

/// 查询出的一页文本。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageTextRecord {
    pub page_no: i64,
    pub text: String,
}

/// 一篇补齐失败的文献与原因。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackfillFailure {
    pub paper_id: i64,
    pub title: String,
    pub reason: String,
}

/// 批量补齐的报告。
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackfillReport {
    /// 处理过的文献数（成功 + 失败）。
    pub attempted: usize,
    /// 成功落库的文献数。
    pub filled: usize,
    pub failed: Vec<BackfillFailure>,
}

/// 文本内容指纹（SHA-256 十六进制）。空文本也有指纹，照样参与「没变就跳过」。
fn text_hash(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

/// 把一页文本落库：内容指纹与库里相同就跳过，不同（或还没有）就写入。
///
/// 整批在一个事务里完成；页码必须 ≥ 1。文献不存在报错（前端回传时文献刚被
/// 删掉是可能发生的竞态，报错让调用方知道缓存没写成）。
pub fn save_page_texts(
    conn: &Connection,
    paper_id: i64,
    pages: &[PageTextInput],
) -> Result<SaveOutcome, String> {
    if conn
        .query_row("SELECT 1 FROM papers WHERE id = ?1", [paper_id], |_| Ok(()))
        .is_err()
    {
        return Err(format!("文献不存在：id={paper_id}"));
    }
    for page in pages {
        if page.page_no < 1 {
            return Err(format!("页码必须从 1 开始：{}", page.page_no));
        }
    }

    let mut outcome = SaveOutcome::default();
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("开启事务失败：{e}"))?;
    for page in pages {
        let hash = text_hash(&page.text);
        let stored: Option<String> = tx
            .query_row(
                "SELECT text_hash FROM paper_pages WHERE paper_id = ?1 AND page_no = ?2",
                rusqlite::params![paper_id, page.page_no],
                |row| row.get(0),
            )
            .ok();
        if stored.as_deref() == Some(hash.as_str()) {
            outcome.skipped += 1;
            continue;
        }
        tx.execute(
            "INSERT INTO paper_pages(paper_id, page_no, text, text_hash)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(paper_id, page_no)
             DO UPDATE SET text = excluded.text, text_hash = excluded.text_hash",
            rusqlite::params![paper_id, page.page_no, page.text, hash],
        )
        .map_err(|e| format!("写入页文本失败（第 {} 页）：{e}", page.page_no))?;
        outcome.written += 1;
    }
    tx.commit().map_err(|e| format!("提交事务失败：{e}"))?;
    Ok(outcome)
}

/// 按文献 + 页码范围取文本（含两端，按页码升序）。范围内没有缓存的页不出现在结果里。
pub fn page_texts_in_range(
    conn: &Connection,
    paper_id: i64,
    from_page: i64,
    to_page: i64,
) -> Result<Vec<PageTextRecord>, String> {
    if from_page > to_page {
        return Ok(Vec::new());
    }
    let mut stmt = conn
        .prepare(
            "SELECT page_no, text FROM paper_pages
             WHERE paper_id = ?1 AND page_no BETWEEN ?2 AND ?3
             ORDER BY page_no",
        )
        .map_err(|e| format!("查询页文本失败：{e}"))?;
    let rows = stmt
        .query_map(rusqlite::params![paper_id, from_page, to_page], |row| {
            Ok(PageTextRecord {
                page_no: row.get(0)?,
                text: row.get(1)?,
            })
        })
        .map_err(|e| format!("查询页文本失败：{e}"))?;
    rows.map(|r| r.map_err(|e| e.to_string())).collect()
}

/// 批量补齐「从未打开过的文献」（一篇缓存行都没有的）的页文本。
///
/// 文本用 pdf-extract 在 Rust 侧抽取（导入识别用的同一条链路，对个别排版
/// 会 panic，按失败降级），页码按 `\x0C` 分页符对齐；`total_pages` 缺失时
/// 以抽出的段数为准。已经有缓存行的文献不动（打开文献时的回传自会补齐它们）。
pub fn backfill_page_texts(
    conn: &Connection,
    library_root: &Path,
    limit: Option<i64>,
) -> Result<BackfillReport, String> {
    let mut stmt = conn
        .prepare(
            "SELECT p.id, p.title, p.file_path, p.total_pages
             FROM papers p
             WHERE NOT EXISTS (SELECT 1 FROM paper_pages pp WHERE pp.paper_id = p.id)
             ORDER BY p.id
             LIMIT ?1",
        )
        .map_err(|e| format!("查询待补齐文献失败：{e}"))?;
    let pending: Vec<(i64, String, String, Option<i64>)> = stmt
        .query_map(rusqlite::params![limit.unwrap_or(-1)], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .map_err(|e| format!("查询待补齐文献失败：{e}"))?
        .map(|r| r.map_err(|e| e.to_string()))
        .collect::<Result<Vec<_>, _>>()?;

    let mut report = BackfillReport::default();
    for (paper_id, title, file_path, total_pages) in pending {
        report.attempted += 1;
        let abs = library_root.join(&file_path);
        let extracted = if !abs.exists() {
            Err(format!("库内文件不存在：{}", abs.display()))
        } else {
            // 与导入识别共用防 panic 的降级链路（见 metadata.rs 的 catch_panics）。
            crate::paper::metadata::extract_pages_text(&abs)
                .ok_or_else(|| "文本提取失败（解析器不支持该 PDF）".to_string())
        };
        match extracted {
            Ok(pages_text) => {
                let expected = total_pages.unwrap_or(pages_text.len() as i64).max(0) as usize;
                let inputs: Vec<PageTextInput> = (0..expected)
                    .map(|i| PageTextInput {
                        page_no: i as i64 + 1,
                        // 抽出的段数可能少于页数（空页/识别不到），缺的按空页补齐，
                        // 保证「行数 = 页数」这一验收口径。
                        text: pages_text.get(i).cloned().unwrap_or_default(),
                    })
                    .collect();
                match save_page_texts(conn, paper_id, &inputs) {
                    Ok(_) => report.filled += 1,
                    Err(reason) => report.failed.push(BackfillFailure {
                        paper_id,
                        title,
                        reason,
                    }),
                }
            }
            Err(reason) => report.failed.push(BackfillFailure {
                paper_id,
                title,
                reason,
            }),
        }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (Connection, std::path::PathBuf, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let library_root = dir.path().join("library");
        let conn = Connection::open(dir.path().join("t.db")).expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        (conn, library_root, dir)
    }

    fn seed_paper(conn: &Connection, id: i64, total_pages: Option<i64>) {
        conn.execute(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size, total_pages)
             VALUES (?1, ?2, ?3, ?4, 1, ?5)",
            rusqlite::params![
                id,
                format!("论文{id}"),
                format!("papers/p{id}.pdf"),
                format!("h{id}"),
                total_pages
            ],
        )
        .expect("seed");
    }

    fn page(no: i64, text: &str) -> PageTextInput {
        PageTextInput {
            page_no: no,
            text: text.into(),
        }
    }

    fn count_rows(conn: &Connection, paper_id: i64) -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM paper_pages WHERE paper_id = ?1",
            [paper_id],
            |r| r.get(0),
        )
        .expect("count")
    }

    #[test]
    fn saves_pages_and_same_content_is_skipped() {
        let (conn, _root, _dir) = setup();
        seed_paper(&conn, 1, None);

        let outcome = save_page_texts(
            &conn,
            1,
            &[page(1, "第一页"), page(2, "第二页"), page(3, "")],
        )
        .expect("save");
        assert_eq!(
            outcome,
            SaveOutcome {
                written: 3,
                skipped: 0
            }
        );
        assert_eq!(count_rows(&conn, 1), 3);

        // 内容没变：全部跳过，库里的文本原样。
        let outcome =
            save_page_texts(&conn, 1, &[page(1, "第一页"), page(2, "第二页")]).expect("save");
        assert_eq!(
            outcome,
            SaveOutcome {
                written: 0,
                skipped: 2
            }
        );

        // 内容变了：只重写变化的那页。
        let outcome = save_page_texts(&conn, 1, &[page(2, "第二页（改）")]).expect("save");
        assert_eq!(
            outcome,
            SaveOutcome {
                written: 1,
                skipped: 0
            }
        );
        let texts = page_texts_in_range(&conn, 1, 1, 3).expect("range");
        assert_eq!(
            texts,
            vec![
                PageTextRecord {
                    page_no: 1,
                    text: "第一页".into()
                },
                PageTextRecord {
                    page_no: 2,
                    text: "第二页（改）".into()
                },
                PageTextRecord {
                    page_no: 3,
                    text: String::new()
                },
            ]
        );
    }

    #[test]
    fn range_query_is_inclusive_ordered_and_sparse_aware() {
        let (conn, _root, _dir) = setup();
        seed_paper(&conn, 1, None);
        save_page_texts(
            &conn,
            1,
            &[page(1, "a"), page(2, "b"), page(4, "d"), page(7, "g")],
        )
        .expect("save");

        assert_eq!(
            page_texts_in_range(&conn, 1, 2, 4).expect("range"),
            vec![
                PageTextRecord {
                    page_no: 2,
                    text: "b".into()
                },
                PageTextRecord {
                    page_no: 4,
                    text: "d".into()
                },
            ]
        );
        // 起点大于终点：空结果，不报错。
        assert!(
            page_texts_in_range(&conn, 1, 5, 2)
                .expect("range")
                .is_empty()
        );
        // 别的文献的页不会串进来。
        seed_paper(&conn, 2, None);
        assert!(
            page_texts_in_range(&conn, 2, 1, 99)
                .expect("range")
                .is_empty()
        );
    }

    #[test]
    fn deleting_the_paper_clears_its_cache_and_bad_input_is_rejected() {
        let (conn, _root, _dir) = setup();
        seed_paper(&conn, 1, None);
        save_page_texts(&conn, 1, &[page(1, "a")]).expect("save");
        conn.execute("DELETE FROM papers WHERE id = 1", [])
            .expect("delete");
        assert_eq!(count_rows(&conn, 1), 0, "缓存应随文献级联删除");

        let err = save_page_texts(&conn, 42, &[page(1, "a")]).expect_err("不存在的文献");
        assert!(err.contains("文献不存在"), "{err}");
        seed_paper(&conn, 2, None);
        let err = save_page_texts(&conn, 2, &[page(0, "第 0 页")]).expect_err("页码从 1 开始");
        assert!(err.contains("页码"), "{err}");
    }

    fn fixture(name: &str) -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures")
            .join(name)
    }

    /// 把 fixture 拷进临时库（backfill 走库内相对路径）。
    fn put_in_library(root: &Path, name: &str) {
        let papers_dir = crate::storage::papers_dir(root);
        std::fs::create_dir_all(&papers_dir).expect("mkdir");
        std::fs::copy(fixture(name), papers_dir.join(name)).expect("copy");
    }

    /// 验收：一篇真实论文补齐后，paper_pages 行数 = 实际页数
    ///（1706.03762「Attention Is All You Need」，Info 字典页数 15，
    /// 见 metadata.rs 的固化测试）。
    #[test]
    fn backfill_fills_a_real_paper_with_one_row_per_page() {
        let (conn, root, _dir) = setup();
        put_in_library(&root, "1706.03762.pdf");
        conn.execute(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size, total_pages)
             VALUES (1, 'Attention Is All You Need', 'papers/1706.03762.pdf', 'h1', 1, 15)",
            [],
        )
        .expect("seed");

        let report = backfill_page_texts(&conn, &root, None).expect("backfill");
        assert_eq!((report.attempted, report.filled), (1, 1));
        assert!(report.failed.is_empty(), "{:?}", report.failed);
        assert_eq!(count_rows(&conn, 1), 15, "行数应当等于实际页数");

        // 每页都有文本（这篇论文没有空页），第一页含标题词。
        let texts = page_texts_in_range(&conn, 1, 1, 15).expect("range");
        assert_eq!(texts.len(), 15);
        assert!(
            texts[0].text.to_lowercase().contains("attention"),
            "第一页应含标题：{}",
            &texts[0].text[..texts[0].text.len().min(120)]
        );

        // 再跑一遍：已有缓存行的文献不再处理。
        let report = backfill_page_texts(&conn, &root, None).expect("backfill again");
        assert_eq!((report.attempted, report.filled), (0, 0));
    }

    /// 让 pdf-extract panic 的那篇（Type3 字体缺 Widths，见 M7 F1）：降级成
    /// 失败上报，进程不崩、不落一行半截数据；别的文献照常补齐。
    #[test]
    fn backfill_degrades_panicking_pdfs_and_reports_them() {
        let (conn, root, _dir) = setup();
        put_in_library(&root, "1902.10197.pdf");
        put_in_library(&root, "1706.03762.pdf");
        conn.execute(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size, total_pages)
             VALUES (1, 'RotatE', 'papers/1902.10197.pdf', 'h1', 1, 18),
                    (2, 'Attention', 'papers/1706.03762.pdf', 'h2', 1, 15)",
            [],
        )
        .expect("seed");

        let report = backfill_page_texts(&conn, &root, None).expect("backfill");
        assert_eq!((report.attempted, report.filled), (2, 1));
        assert_eq!(report.failed.len(), 1, "{:?}", report.failed);
        assert_eq!(report.failed[0].paper_id, 1);
        assert_eq!(count_rows(&conn, 1), 0, "失败的文献不落任何行");
        assert_eq!(count_rows(&conn, 2), 15);
    }

    #[test]
    fn backfill_reports_missing_files_and_respects_the_limit() {
        let (conn, root, _dir) = setup();
        seed_paper(&conn, 1, Some(3));
        seed_paper(&conn, 2, Some(3));
        seed_paper(&conn, 3, Some(3));
        // 一篇都不放进库里：全部按「文件不存在」失败。

        let report = backfill_page_texts(&conn, &root, Some(2)).expect("backfill");
        assert_eq!(report.attempted, 2, "limit=2 只处理两篇");
        assert_eq!(report.failed.len(), 2);
        assert!(
            report.failed[0].reason.contains("不存在"),
            "{:?}",
            report.failed
        );

        // 失败不占坑（没落任何行），下一轮全量跑时三篇都还会被尝试。
        let report = backfill_page_texts(&conn, &root, None).expect("backfill");
        assert_eq!(report.attempted, 3);
    }
}
