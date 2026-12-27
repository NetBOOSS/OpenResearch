//! 目录树（collections）CRUD：新建/重命名/删除（级联）。

use std::path::Path;

use rusqlite::Connection;
use serde::Serialize;

/// 一个目录节点（父目录 + 名称 + 直属文献数，计数给左栏树的行尾小字用）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Collection {
    pub id: i64,
    pub name: String,
    pub parent_id: Option<i64>,
    /// 直属该目录的文献数（不含子目录；三期 R4/T1 树上显示）。
    pub paper_count: i64,
}

/// 新建目录。名称非空，父目录必须存在（None = 根级目录）。
pub fn create_collection(
    conn: &Connection,
    parent_id: Option<i64>,
    name: &str,
) -> Result<Collection, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("目录名不能为空".to_string());
    }
    if let Some(parent) = parent_id
        && collection_exists(conn, parent).is_none()
    {
        return Err(format!("父目录不存在：id={parent}"));
    }
    conn.execute(
        "INSERT INTO collections(name, parent_id) VALUES (?1, ?2)",
        rusqlite::params![name, parent_id],
    )
    .map_err(|e| format!("创建目录失败：{e}"))?;
    Ok(Collection {
        id: conn.last_insert_rowid(),
        name: name.to_string(),
        parent_id,
        paper_count: 0,
    })
}

/// 重命名目录。
pub fn rename_collection(conn: &Connection, id: i64, name: &str) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("目录名不能为空".to_string());
    }
    let changed = conn
        .execute(
            "UPDATE collections SET name = ?1 WHERE id = ?2",
            rusqlite::params![name, id],
        )
        .map_err(|e| format!("重命名失败：{e}"))?;
    if changed == 0 {
        return Err(format!("目录不存在：id={id}"));
    }
    Ok(())
}

/// 删除预览（二次确认的级联提示数据）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletePreview {
    /// 连带删除的子目录数（不含自身）
    pub subdirectory_count: i64,
    /// 连带删除的文献数（含所有子目录内）
    pub paper_count: i64,
}

/// 删除前的级联影响预览：这个目录树下有多少子目录、多少篇文献。
pub fn delete_preview(conn: &Connection, id: i64) -> Result<DeletePreview, String> {
    if collection_exists(conn, id).is_none() {
        return Err(format!("目录不存在：id={id}"));
    }
    let subtree = collect_subtree_ids(conn, id);
    let placeholders = repeat_placeholders(subtree.len());

    let subdirectory_count = (subtree.len() - 1) as i64;
    let paper_count = conn
        .query_row(
            &format!("SELECT COUNT(*) FROM papers WHERE collection_id IN ({placeholders})"),
            rusqlite::params_from_iter(subtree.iter()),
            |r| r.get(0),
        )
        .map_err(|e| format!("查询文献数失败：{e}"))?;
    Ok(DeletePreview {
        subdirectory_count,
        paper_count,
    })
}

/// 删除目录及其整棵子树：先删 PDF 文件（失败即中止，DB 不动），
/// 再删记录（papers/notes/chat_messages 由外键级联清理）。
pub fn delete_collection(conn: &Connection, id: i64, library_root: &Path) -> Result<(), String> {
    if collection_exists(conn, id).is_none() {
        return Err(format!("目录不存在：id={id}"));
    }
    let subtree = collect_subtree_ids(conn, id);
    let placeholders = repeat_placeholders(subtree.len());

    // 1) 删除库内 PDF 文件（记录还在，删一半重试也安全：文件不存在则跳过）。
    let mut stmt = conn
        .prepare(&format!(
            "SELECT file_path FROM papers WHERE collection_id IN ({placeholders})"
        ))
        .map_err(|e| e.to_string())?;
    let file_paths: Vec<String> = stmt
        .query_map(rusqlite::params_from_iter(subtree.iter()), |r| r.get(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;
    for relative in &file_paths {
        let abs = library_root.join(relative);
        if abs.exists() {
            std::fs::remove_file(&abs)
                .map_err(|e| format!("删除文件失败 {}: {e}", abs.display()))?;
        }
    }

    // 2) 删文献记录（备注/聊天记录随外键级联），再删目录（子目录随级联）。
    conn.execute(
        &format!("DELETE FROM papers WHERE collection_id IN ({placeholders})"),
        rusqlite::params_from_iter(subtree.iter()),
    )
    .map_err(|e| format!("删除文献记录失败：{e}"))?;
    conn.execute("DELETE FROM collections WHERE id = ?1", [id])
        .map_err(|e| format!("删除目录失败：{e}"))?;
    Ok(())
}

/// 全部目录（数量小，前端自行组树）。
pub fn list_collections(conn: &Connection) -> Result<Vec<Collection>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT c.id, c.name, c.parent_id,
                    (SELECT COUNT(*) FROM papers p WHERE p.collection_id = c.id) AS paper_count
             FROM collections c ORDER BY c.name",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(Collection {
                id: row.get(0)?,
                name: row.get(1)?,
                parent_id: row.get(2)?,
                paper_count: row.get(3)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// 首页建目录时给模型起的名字兜底收口（三期 R4/T2）：去引号 / 标点 / 空白，
/// 超过 10 个字截断；收完是空的（模型跑题了 / 调用失败）就用「新建目录」。
pub fn sanitize_collection_name(raw: &str) -> String {
    let mut cleaned: String = raw
        .trim()
        .trim_matches(|c: char| {
            matches!(
                c,
                '"' | '\'' | '`' | '「' | '」' | '『' | '』' | '“' | '”' | '‘' | '’' | '《' | '》'
            )
        })
        .chars()
        .filter(|c| {
            !c.is_whitespace()
                && !c.is_ascii_punctuation()
                && !matches!(
                    c,
                    '，' | '。'
                        | '、'
                        | '；'
                        | '：'
                        | '！'
                        | '？'
                        | '（'
                        | '）'
                        | '【'
                        | '】'
                        | '…'
                        | '—'
                        | '·'
                        | '"'
                        | '\''
                        | '「'
                        | '」'
                        | '“'
                        | '”'
                )
        })
        .collect();
    if cleaned.chars().count() > 10 {
        cleaned = cleaned.chars().take(10).collect();
    }
    if cleaned.is_empty() {
        cleaned = "新建目录".to_string();
    }
    cleaned
}

fn collection_exists(conn: &Connection, id: i64) -> Option<i64> {
    conn.query_row("SELECT id FROM collections WHERE id = ?1", [id], |r| {
        r.get(0)
    })
    .ok()
}

/// 收集 id 及其全部后代（含自身）。
fn collect_subtree_ids(conn: &Connection, id: i64) -> Vec<i64> {
    let mut result = vec![id];
    let mut frontier = vec![id];
    while let Some(current) = frontier.pop() {
        let mut stmt = match conn.prepare("SELECT id FROM collections WHERE parent_id = ?1") {
            Ok(stmt) => stmt,
            Err(_) => break,
        };
        let children: Vec<i64> = match stmt.query_map([current], |r| r.get(0)) {
            Ok(rows) => rows.filter_map(|r| r.ok()).collect(),
            Err(_) => continue,
        };
        for child in children {
            result.push(child);
            frontier.push(child);
        }
    }
    result
}

fn repeat_placeholders(n: usize) -> String {
    vec!["?"; n].join(", ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage;

    /// 建一个带文献文件的测试库，返回 (conn, library_root, TempDir)。
    fn setup() -> (Connection, std::path::PathBuf, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let library_root = dir.path().join("library");
        let conn = Connection::open(dir.path().join("t.db")).expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        (conn, library_root, dir)
    }

    fn seed_paper(conn: &Connection, id: i64, collection: Option<i64>, name: &str) {
        conn.execute(
            "INSERT INTO papers(id, title, collection_id, file_path, file_hash, file_size)
             VALUES (?1, ?2, ?3, ?4, ?5, 1)",
            rusqlite::params![
                id,
                name,
                collection,
                format!("papers/{name}.pdf"),
                format!("h{id}")
            ],
        )
        .expect("seed paper");
    }

    #[test]
    fn create_rename_and_empty_name_rejected() {
        let (conn, _root, _dir) = setup();

        let created = create_collection(&conn, None, " 机器学习 ").expect("create");
        assert_eq!(created.name, "机器学习");
        assert_eq!(created.parent_id, None);

        let child =
            create_collection(&conn, Some(created.id), "Transformer").expect("create child");
        assert_eq!(child.parent_id, Some(created.id));

        rename_collection(&conn, child.id, " LLM ").expect("rename");
        let names: Vec<String> = list_collections(&conn)
            .expect("list")
            .into_iter()
            .map(|c| c.name)
            .collect();
        assert_eq!(names, vec!["LLM", "机器学习"]);

        assert!(create_collection(&conn, None, "  ").is_err());
        assert!(rename_collection(&conn, child.id, "").is_err());
        assert!(create_collection(&conn, Some(9999), "孤儿").is_err());
    }

    #[test]
    fn delete_preview_counts_subtree_papers() {
        let (conn, _root, _dir) = setup();
        let root = create_collection(&conn, None, "根").expect("create");
        let sub = create_collection(&conn, Some(root.id), "子").expect("create");
        let _subsub = create_collection(&conn, Some(sub.id), "孙").expect("create");
        seed_paper(&conn, 1, Some(root.id), "p1");
        seed_paper(&conn, 2, Some(sub.id), "p2");
        seed_paper(&conn, 3, None, "未分组");

        let preview = delete_preview(&conn, root.id).expect("preview");
        assert_eq!(preview.subdirectory_count, 2);
        assert_eq!(preview.paper_count, 2);
    }

    #[test]
    fn delete_collection_removes_subtree_files_and_records() {
        let (conn, root_dir, _dir) = setup();
        let papers_dir = storage::papers_dir(&root_dir);
        std::fs::create_dir_all(&papers_dir).expect("mkdir");

        let root = create_collection(&conn, None, "根").expect("create");
        let sub = create_collection(&conn, Some(root.id), "子").expect("create");
        seed_paper(&conn, 1, Some(root.id), "p1");
        seed_paper(&conn, 2, Some(sub.id), "p2");
        seed_paper(&conn, 3, None, "keep");
        conn.execute(
            "INSERT INTO notes(paper_id, page, content) VALUES (1, 1, 'n1')",
            [],
        )
        .expect("note");
        for name in ["p1", "p2", "keep"] {
            std::fs::write(papers_dir.join(format!("{name}.pdf")), b"%PDF-fake").expect("write");
        }

        delete_collection(&conn, root.id, &root_dir).expect("delete");

        // 子目录与文献记录全清，未分组文献保留。
        let collections_left = list_collections(&conn).expect("list");
        assert!(collections_left.is_empty());
        let papers_left: Vec<String> = conn
            .prepare("SELECT title FROM papers")
            .expect("prepare")
            .query_map([], |r| r.get(0))
            .expect("query")
            .map(|r| r.expect("row"))
            .collect();
        assert_eq!(papers_left, vec!["keep"]);
        let notes_left: i64 = conn
            .query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))
            .expect("count");
        assert_eq!(notes_left, 0);

        // 文件同步清理，未分组文件保留。
        let files: Vec<String> = std::fs::read_dir(&papers_dir)
            .expect("read")
            .map(|e| e.expect("entry").file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(files, vec!["keep.pdf"]);
    }

    #[test]
    fn delete_missing_collection_errors() {
        let (conn, root, _dir) = setup();
        assert!(delete_collection(&conn, 42, &root).is_err());
        assert!(delete_preview(&conn, 42).is_err());
    }

    /// 左栏树的行尾计数（R4/T1）：list_collections 带直属文献数，不含子目录。
    #[test]
    fn list_collections_counts_direct_papers_only() {
        let (conn, _root, _dir) = setup();
        let parent = create_collection(&conn, None, "父目录").expect("create");
        let child = create_collection(&conn, Some(parent.id), "子目录").expect("create");
        seed_paper(&conn, 1, Some(parent.id), "a");
        seed_paper(&conn, 2, Some(parent.id), "b");
        seed_paper(&conn, 3, Some(child.id), "c");
        seed_paper(&conn, 4, None, "unassigned");

        let list = list_collections(&conn).expect("list");
        let count_of = |name: &str| {
            list.iter()
                .find(|c| c.name == name)
                .unwrap_or_else(|| panic!("{name} 不在列表里"))
                .paper_count
        };
        assert_eq!(count_of("父目录"), 2);
        assert_eq!(count_of("子目录"), 1);
    }

    /// 首页建目录的起名收口（R4/T2）：模型输出再跑题也只留下一个 ≤10 字的干净名字。
    #[test]
    fn sanitize_collection_name_strips_noise_and_caps_length() {
        assert_eq!(sanitize_collection_name("知识图谱补全"), "知识图谱补全");
        assert_eq!(sanitize_collection_name("「知识图谱补全」"), "知识图谱补全");
        assert_eq!(
            sanitize_collection_name("  \"目录：知识图谱\" \n"),
            "目录知识图谱"
        );
        assert_eq!(
            sanitize_collection_name("基于深度学习的关系预测方法综述"),
            "基于深度学习的关系预"
        );
        assert_eq!(sanitize_collection_name("R-GCN 相关论文"), "RGCN相关论文");
        assert_eq!(
            sanitize_collection_name("好的，目录名是：图神经网络"),
            "好的目录名是图神经网"
        );
        // 空的 / 只剩标点的：兜底名。
        assert_eq!(sanitize_collection_name(""), "新建目录");
        assert_eq!(sanitize_collection_name("「」…—"), "新建目录");
    }
}
