//! M2 验收冒烟（可复跑）：批量导入真实论文、查重、目录移动、检索统计。
//!
//! 用法（在 src-tauri 下）：
//! ```sh
//! cargo run --example m2_smoke -- /Users/netboss/Documents/paper
//! ```
//! 源目录只读（导入是复制）；库建在系统临时目录里，跑完即弃。

use std::path::{Path, PathBuf};

use paper_reader_lib::collection;
use paper_reader_lib::db;
use paper_reader_lib::paper::import::ImportOutcome;
use paper_reader_lib::paper::{import, list, metadata, r#move};

/// 收集目录下全部 PDF（按文件名排序，保证结果可复现）。
fn collect_pdfs(dir: &Path) -> Vec<PathBuf> {
    let mut pdfs: Vec<PathBuf> = std::fs::read_dir(dir)
        .unwrap_or_else(|e| panic!("读取目录失败 {}: {e}", dir.display()))
        .map(|e| e.expect("entry").path())
        .filter(|p| {
            p.is_file()
                && p.extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
        })
        .collect();
    pdfs.sort();
    pdfs
}

/// (file_path, title, authors, year, total_pages)
type PaperRow = (String, String, String, Option<i64>, Option<i64>);

fn main() {
    let src_dir = PathBuf::from(
        std::env::args()
            .nth(1)
            .expect("用法：m2_smoke <PDF 源目录>"),
    );
    let pdfs = collect_pdfs(&src_dir);
    println!("源目录：{}", src_dir.display());
    println!("发现 PDF：{} 篇", pdfs.len());

    // 临时库（进程退出前清理）。
    let workdir =
        std::env::temp_dir().join(format!("paper_reader_m2_smoke_{}", std::process::id()));
    std::fs::create_dir_all(&workdir).expect("create workdir");
    let library_root = workdir.join("library");
    let db_path = workdir.join("smoke.db");

    let conn = db::open(&db_path).expect("open db");
    db::migrations::run_migrations(&conn).expect("migrate");

    // 1) 批量导入
    let mut added = 0usize;
    let mut duplicates = 0usize;
    let mut failed: Vec<String> = Vec::new();
    let mut titles: Vec<(String, String, Option<i64>)> = Vec::new();
    for pdf in &pdfs {
        match import::import_pdf(&conn, &library_root, pdf, None) {
            ImportOutcome::Added { .. } => {
                added += 1;
            }
            ImportOutcome::Duplicate { .. } => duplicates += 1,
            ImportOutcome::Failed { message } => failed.push(message),
        }
    }
    println!(
        "导入完成：成功 {added}，重复 {duplicates}，失败 {}",
        failed.len()
    );
    for message in &failed {
        println!("  [失败] {message}");
    }

    // 每篇的识别结果（标题为空的记入失败清单，不硬凑规则）。
    let mut unrecognized: Vec<String> = Vec::new();
    let mut stmt = conn
        .prepare("SELECT file_path, title, authors, year, total_pages FROM papers ORDER BY id")
        .expect("prepare");
    let rows: Vec<PaperRow> = stmt
        .query_map([], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })
        .expect("query")
        .map(|r| r.expect("row"))
        .collect();
    for (file_path, title, authors, year, _pages) in &rows {
        if title.trim().is_empty() {
            unrecognized.push(file_path.clone());
        } else if titles.len() < 5 {
            // 抽样前 5 条供报告引用。
            titles.push((title.clone(), authors.clone(), *year));
        }
    }
    println!(
        "标题识别：{}/{} 篇识别出标题",
        rows.len() - unrecognized.len(),
        rows.len()
    );
    if !unrecognized.is_empty() {
        println!("  [未识别标题]");
        for file_path in &unrecognized {
            println!("    {file_path}");
        }
    }
    println!("识别样例（前 5 条）：");
    for (title, authors, year) in &titles {
        println!("    {title:?} | {authors} | {year:?}");
    }
    let _ = stmt; // rows 已收集

    // 2) 查重：重复导入第一个文件。
    if let Some(first) = pdfs.first() {
        match import::import_pdf(&conn, &library_root, first, None) {
            ImportOutcome::Duplicate { .. } => {
                println!("重复导入查重：Duplicate ✓（{}）", first.display())
            }
            other => println!("重复导入查重：异常结果 {other:?}"),
        }
    }

    // 3) 目录移动 + 范围查询。
    let group = collection::create_collection(&conn, None, "知识图谱").expect("create collection");
    let mut stmt = conn
        .prepare("SELECT id FROM papers ORDER BY id LIMIT 3")
        .expect("prepare");
    let first_ids: Vec<i64> = stmt
        .query_map([], |r| r.get(0))
        .expect("q")
        .map(|r| r.expect("r"))
        .collect();
    for id in &first_ids {
        r#move::move_paper_record(&conn, *id, Some(group.id)).expect("move");
    }
    let in_group =
        list::list_papers_by_scope(&conn, &list::PaperScope::Collection { id: group.id })
            .expect("scope list")
            .len();
    let unassigned = list::list_papers_by_scope(&conn, &list::PaperScope::Unassigned)
        .expect("unassigned list")
        .len();
    println!(
        "目录移动：{} 篇移入「知识图谱」，未分组剩 {} 篇（期望 3 / {}）",
        in_group,
        unassigned,
        added.saturating_sub(3)
    );

    // 4) 检索（与前端一致的模糊匹配规则：标题/作者/年份 contains，大小写不敏感）。
    let query = "knowledge graph";
    let matches = rows
        .iter()
        .filter(|(_, title, authors, year, _)| {
            let q = query.to_lowercase();
            title.to_lowercase().contains(&q)
                || authors.to_lowercase().contains(&q)
                || year.map(|y| y.to_string().contains(&q)).unwrap_or(false)
        })
        .count();
    println!("检索「{query}」：命中 {matches} 篇");

    // 元数据识别的总页数分布（供 M3 性能参考）。
    let with_pages = rows.iter().filter(|r| r.4.is_some()).count();
    println!("含总页数：{with_pages}/{} 篇", rows.len());

    // 清理临时库。
    drop(stmt);
    let _ = std::fs::remove_dir_all(&workdir);
    println!("冒烟结束，临时库已清理。");

    // 防止未使用告警：确认 metadata 模块可独立调用。
    let _ = metadata::extract_metadata(
        pdfs.first()
            .map(Path::new)
            .unwrap_or(Path::new("/dev/null")),
    );
}
