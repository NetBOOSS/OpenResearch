//! PDF 导入：复制入库、按哈希查重、写数据库记录。

use std::path::{Path, PathBuf};

use rusqlite::{Connection, OptionalExtension};
use serde::Serialize;

use crate::paper::hash::sha256_hex;
use crate::paper::metadata::extract_metadata;
use crate::storage::{self, PAPERS_SUBDIR};

/// 单个文件的导入结果（序列化给前端，status 作判别字段）。
///
/// 字段名也必须是 camelCase：前端照 `paperId` / `existingId` 取值
///（`rename_all` 只管变体名，字段要靠 `rename_all_fields`）。
#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ImportOutcome {
    /// 成功入库。`metadata_missing` = 文件确实是 PDF，但标题 / 作者都没读出来
    /// （前端提示"已导入，但未能读取标题/作者"）。
    Added {
        paper_id: i64,
        metadata_missing: bool,
    },
    /// 内容哈希已存在，跳过（前端提示"已存在"并给出所在目录，可「移动到本目录」）。
    Duplicate {
        existing_id: i64,
        /// 那篇已有文献所在的目录（None = 未分组）。
        collection_id: Option<i64>,
        /// 目录名快照（目录被删后仍能显示当时的名字；None = 未分组）。
        collection_name: Option<String>,
    },
    /// 导入失败，附原因。
    Failed { message: String },
}

/// 把一个 PDF 文件导入库：查重 → 复制到 papers/ → 提取元数据 → 建记录。
///
/// `target_collection`：导入落点目录（None = 未分组）。目录不存在直接失败，不复制文件——
/// 选中目录后被别人删掉属竞态，宁可报清楚也不悄悄改投未分组。
///
/// 失败时保证不留半成品（复制成功但写库失败会删除已复制的文件）。
pub fn import_pdf(
    conn: &Connection,
    library_root: &Path,
    src_path: &Path,
    target_collection: Option<i64>,
) -> ImportOutcome {
    let outcome = import_pdf_inner(conn, library_root, src_path, target_collection);
    if let ImportOutcome::Failed { message } = &outcome {
        // 带上源文件路径便于用户定位是哪个文件出的问题。
        return ImportOutcome::Failed {
            message: format!("{}：{}", src_path.display(), message),
        };
    }
    outcome
}

fn import_pdf_inner(
    conn: &Connection,
    library_root: &Path,
    src_path: &Path,
    target_collection: Option<i64>,
) -> ImportOutcome {
    // 落点目录先验存在：失败在复制之前，papers/ 里不会多出文件。
    if let Some(id) = target_collection {
        let exists: Option<i64> = conn
            .query_row("SELECT id FROM collections WHERE id = ?1", [id], |row| {
                row.get(0)
            })
            .optional()
            .unwrap_or(None);
        if exists.is_none() {
            return ImportOutcome::Failed {
                message: format!("目标目录不存在（id={id}），可能已被删除"),
            };
        }
    }

    let Some(file_name) = src_path.file_name() else {
        return ImportOutcome::Failed {
            message: "路径没有文件名".to_string(),
        };
    };
    let file_size = match std::fs::metadata(src_path) {
        Ok(meta) if meta.is_file() => meta.len(),
        _ => {
            return ImportOutcome::Failed {
                message: "不是可读的文件".to_string(),
            };
        }
    };

    // 魔数校验：复制前读文件头。扩展名是 .pdf 但内容不是 PDF 的按失败处理，不入库。
    if !has_pdf_magic(src_path) {
        return ImportOutcome::Failed {
            message: "不是有效的 PDF 文件".to_string(),
        };
    }

    let hash = match sha256_hex(src_path) {
        Ok(hash) => hash,
        Err(e) => {
            return ImportOutcome::Failed {
                message: format!("读取文件失败：{e}"),
            };
        }
    };

    // 目录兜底：即使调用方没先跑 prepare_library 也不会因缺目录而失败。
    if let Err(e) = storage::ensure_library_dirs(library_root) {
        return ImportOutcome::Failed {
            message: format!("创建库目录失败：{e}"),
        };
    }

    // 内容查重：同一份文件（无论文件名）只入库一次。
    let existing: Option<(i64, Option<i64>, Option<String>)> = conn
        .query_row(
            "SELECT p.id, p.collection_id, c.name
             FROM papers p
             LEFT JOIN collections c ON c.id = p.collection_id
             WHERE p.file_hash = ?1",
            [&hash],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .unwrap_or(None);
    if let Some((existing_id, collection_id, collection_name)) = existing {
        return ImportOutcome::Duplicate {
            existing_id,
            collection_id,
            collection_name,
        };
    }

    let dest_abs = destination_path(library_root, &hash, Path::new(file_name));

    if let Err(e) = std::fs::copy(src_path, &dest_abs) {
        return ImportOutcome::Failed {
            message: format!("复制入库失败：{e}"),
        };
    }

    let meta = extract_metadata(src_path);
    let relative_path = format!(
        "{}/{}",
        PAPERS_SUBDIR,
        dest_abs
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
    );

    let insert = conn.execute(
        "INSERT INTO papers(collection_id, title, authors, year, file_path, file_hash, file_size, total_pages)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        rusqlite::params![
            target_collection,
            meta.title,
            meta.authors,
            meta.year,
            relative_path,
            hash,
            file_size as i64,
            meta.total_pages,
        ],
    );
    if let Err(e) = insert {
        // 写库失败：删除已复制的文件，不留半成品。
        let _ = std::fs::remove_file(&dest_abs);
        return ImportOutcome::Failed {
            message: format!("写入数据库失败：{e}"),
        };
    }

    ImportOutcome::Added {
        paper_id: conn.last_insert_rowid(),
        metadata_missing: meta.title.trim().is_empty() && meta.authors.trim().is_empty(),
    }
}

/// 文件头是不是 PDF：读前 1 KiB，跳过前导空白后必须以 `%PDF` 开头。
/// 在复制前调用，非 PDF 不入库也不占 `papers/`。
fn has_pdf_magic(path: &Path) -> bool {
    use std::io::Read;

    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let mut buffer = [0u8; 1024];
    let Ok(read) = file.read(&mut buffer) else {
        return false;
    };
    let head = &buffer[..read];
    let start = head
        .iter()
        .position(|byte| !byte.is_ascii_whitespace())
        .unwrap_or(head.len());
    head[start..].starts_with(b"%PDF")
}

/// 目标文件名规则：保留原文件名；若 papers/ 里已有同名但内容不同的文件，
/// 加 8 位哈希前缀避免覆盖。同一文件不会走到这里（哈希查重先行拦截）。
fn destination_path(library_root: &Path, hash: &str, file_name: &Path) -> PathBuf {
    let sanitized = sanitize_file_name(&file_name.to_string_lossy());
    let dest = storage::papers_dir(library_root).join(&sanitized);
    if dest.exists() {
        storage::papers_dir(library_root).join(format!("{}-{}", &hash[..8], sanitized))
    } else {
        dest
    }
}

/// 去掉路径分隔符与控制字符，空名兜底为 untitled.pdf。
fn sanitize_file_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c == '/' || c == '\\' || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "untitled.pdf".to_string()
    } else {
        trimmed.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_pdf(dir: &Path, name: &str, body: &[u8]) -> PathBuf {
        let path = dir.join(name);
        let mut content = b"%PDF-1.4\n".to_vec();
        content.extend_from_slice(body);
        content.extend_from_slice(b"\n%%EOF\n");
        std::fs::write(&path, content).expect("write pdf");
        path
    }

    /// 独立的临时库：显式传入基准目录，保证 TempDir 活到断言结束。
    fn setup_at(base: &Path) -> (Connection, PathBuf, PathBuf) {
        let library_root = base.join("library");
        let src_dir = base.join("downloads");
        std::fs::create_dir_all(&src_dir).expect("create src dir");
        let conn = Connection::open(base.join("library.db")).expect("open db");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        (conn, library_root, src_dir)
    }

    fn papers_count(conn: &Connection) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM papers", [], |r| r.get(0))
            .expect("count")
    }

    /// IPC 契约：前端照 TS 类型 `ImportOutcome` 读 `paperId` / `existingId`。
    /// 枚举上的 `rename_all` 只管变体名，字段名得另外声明——漏了的话前端读到的全是 undefined。
    #[test]
    fn import_outcome_is_camel_case_on_the_wire() {
        let added = serde_json::to_value(ImportOutcome::Added {
            paper_id: 4,
            metadata_missing: false,
        })
        .expect("json");
        assert_eq!(
            added,
            serde_json::json!({ "status": "added", "paperId": 4, "metadataMissing": false })
        );
        let duplicate = serde_json::to_value(ImportOutcome::Duplicate {
            existing_id: 2,
            collection_id: Some(7),
            collection_name: Some("知识图谱".to_string()),
        })
        .expect("json");
        assert_eq!(
            duplicate,
            serde_json::json!({
                "status": "duplicate",
                "existingId": 2,
                "collectionId": 7,
                "collectionName": "知识图谱"
            })
        );
        let failed = serde_json::to_value(ImportOutcome::Failed {
            message: "读不了".to_string(),
        })
        .expect("json");
        assert_eq!(
            failed,
            serde_json::json!({ "status": "failed", "message": "读不了" })
        );
    }

    #[test]
    fn import_copies_file_and_creates_record() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (conn, root, src_dir) = setup_at(dir.path());
        let src = make_pdf(&src_dir, "My Paper.pdf", b"unique-content-1");

        let outcome = import_pdf(&conn, &root, &src, None);
        let ImportOutcome::Added { paper_id, .. } = outcome else {
            panic!("expected Added, got {outcome:?}");
        };
        assert!(paper_id > 0);

        // papers/ 目录出现文件，DB 有一条记录且相对路径指向它。
        let papers = storage::papers_dir(&root);
        let entries: Vec<_> = std::fs::read_dir(&papers).expect("read dir").collect();
        assert_eq!(
            entries.len(),
            1,
            "papers dir should contain the imported file"
        );
        assert_eq!(papers_count(&conn), 1);

        let (path, hash, size): (String, String, i64) = conn
            .query_row(
                "SELECT file_path, file_hash, file_size FROM papers WHERE id = ?1",
                [paper_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .expect("query");
        assert!(path.starts_with("papers/"), "relative path: {path}");
        assert!(
            root.join(&path).is_file(),
            "relative path must resolve under root"
        );
        assert_eq!(hash, sha256_hex(&src).expect("hash"));
        assert_eq!(size, std::fs::metadata(&src).expect("meta").len() as i64);
    }

    #[test]
    fn reimporting_same_file_is_duplicate() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (conn, root, src_dir) = setup_at(dir.path());
        let src = make_pdf(&src_dir, "Same.pdf", b"unique-content-2");

        assert!(matches!(
            import_pdf(&conn, &root, &src, None),
            ImportOutcome::Added { .. }
        ));
        let second = import_pdf(&conn, &root, &src, None);
        let ImportOutcome::Duplicate { existing_id, .. } = second else {
            panic!("expected Duplicate, got {second:?}");
        };
        assert_eq!(existing_id, 1);
        assert_eq!(papers_count(&conn), 1);
        assert_eq!(
            std::fs::read_dir(storage::papers_dir(&root))
                .expect("read")
                .count(),
            1
        );
    }

    #[test]
    fn same_content_different_name_is_duplicate() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (conn, root, src_dir) = setup_at(dir.path());
        let first = make_pdf(&src_dir, "v1.pdf", b"identical-body");
        let second_dir = src_dir.join("renamed");
        std::fs::create_dir_all(&second_dir).expect("dir");
        let second = make_pdf(&second_dir, "totally-different-name.pdf", b"identical-body");

        assert!(matches!(
            import_pdf(&conn, &root, &first, None),
            ImportOutcome::Added { .. }
        ));
        assert!(matches!(
            import_pdf(&conn, &root, &second, None),
            ImportOutcome::Duplicate { .. }
        ));
        assert_eq!(papers_count(&conn), 1);
    }

    #[test]
    fn same_name_different_content_gets_hash_prefix() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (conn, root, src_dir) = setup_at(dir.path());
        let dir_a = src_dir.join("a");
        let dir_b = src_dir.join("b");
        std::fs::create_dir_all(&dir_a).expect("dir a");
        std::fs::create_dir_all(&dir_b).expect("dir b");
        let first = make_pdf(&dir_a, "paper.pdf", b"content-one");
        let second = make_pdf(&dir_b, "paper.pdf", b"content-two");

        assert!(matches!(
            import_pdf(&conn, &root, &first, None),
            ImportOutcome::Added { .. }
        ));
        let outcome = import_pdf(&conn, &root, &second, None);
        assert!(
            matches!(outcome, ImportOutcome::Added { .. }),
            "got {outcome:?}"
        );

        assert_eq!(papers_count(&conn), 2);
        let names: Vec<String> = std::fs::read_dir(storage::papers_dir(&root))
            .expect("read")
            .map(|e| e.expect("entry").file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names.len(), 2);
        assert!(names.iter().any(|n| n == "paper.pdf"));
        let renamed = names
            .iter()
            .find(|n| *n != "paper.pdf")
            .expect("renamed copy");
        let prefix = &renamed[..8];
        assert!(
            renamed.ends_with("-paper.pdf")
                && prefix.len() == 8
                && prefix
                    .chars()
                    .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
            "renamed copy should start with 8-char lowercase hash prefix: {renamed}"
        );
    }

    #[test]
    fn missing_source_fails_without_side_effects() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (conn, root, _src_dir) = setup_at(dir.path());
        // 生产环境里命令层会先 prepare_library，测试保持同样前置状态。
        storage::ensure_library_dirs(&root).expect("ensure dirs");

        let outcome = import_pdf(&conn, &root, &root.join("ghost.pdf"), None);
        assert!(matches!(outcome, ImportOutcome::Failed { .. }));
        assert_eq!(papers_count(&conn), 0);
        assert_eq!(
            std::fs::read_dir(storage::papers_dir(&root))
                .expect("read")
                .count(),
            0
        );
    }

    #[test]
    fn import_extracts_metadata_into_record() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (conn, root, _src_dir) = setup_at(dir.path());
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/1706.03762.pdf");

        let outcome = import_pdf(&conn, &root, &fixture, None);
        let ImportOutcome::Added { paper_id, .. } = outcome else {
            panic!("expected Added, got {outcome:?}");
        };

        let (title, authors, year, pages): (String, String, Option<i64>, Option<i64>) = conn
            .query_row(
                "SELECT title, authors, year, total_pages FROM papers WHERE id = ?1",
                [paper_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .expect("query");
        assert_eq!(title, "Attention Is All You Need");
        assert!(authors.contains("Vaswani"), "authors: {authors}");
        assert_eq!(year, Some(2017));
        assert_eq!(pages, Some(15));
    }

    fn collection_id_of(conn: &Connection, paper_id: i64) -> Option<i64> {
        conn.query_row(
            "SELECT collection_id FROM papers WHERE id = ?1",
            [paper_id],
            |r| r.get(0),
        )
        .expect("query collection_id")
    }

    /// S1：拖进窗口的落点是当前选中的目录——带目录导入，记录落在那个目录。
    #[test]
    fn import_with_target_collection_lands_in_it() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (conn, root, src_dir) = setup_at(dir.path());
        conn.execute(
            "INSERT INTO collections(id, name) VALUES (4, '知识图谱')",
            [],
        )
        .expect("seed collection");
        let src = make_pdf(&src_dir, "rotate.pdf", b"unique-content-target");

        let outcome = import_pdf(&conn, &root, &src, Some(4));
        let ImportOutcome::Added { paper_id, .. } = outcome else {
            panic!("expected Added, got {outcome:?}");
        };
        assert_eq!(collection_id_of(&conn, paper_id), Some(4));
    }

    /// S1：不带目录（未选中 / 全部文献 / 智能视图）导入，落回未分组。
    #[test]
    fn import_without_target_stays_unassigned() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (conn, root, src_dir) = setup_at(dir.path());
        conn.execute(
            "INSERT INTO collections(id, name) VALUES (4, '知识图谱')",
            [],
        )
        .expect("seed collection");
        let src = make_pdf(&src_dir, "anywhere.pdf", b"unique-content-nocollection");

        let outcome = import_pdf(&conn, &root, &src, None);
        let ImportOutcome::Added { paper_id, .. } = outcome else {
            panic!("expected Added, got {outcome:?}");
        };
        assert_eq!(collection_id_of(&conn, paper_id), None);
    }

    /// S1：目录已不存在（选中后被删的竞态）要在复制之前失败，不留文件不留记录。
    #[test]
    fn import_with_missing_collection_fails_before_copying() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (conn, root, src_dir) = setup_at(dir.path());
        // 生产环境里命令层会先 prepare_library，测试保持同样前置状态。
        storage::ensure_library_dirs(&root).expect("ensure dirs");
        let src = make_pdf(&src_dir, "stale.pdf", b"unique-content-stale");

        let outcome = import_pdf(&conn, &root, &src, Some(999));
        let ImportOutcome::Failed { message } = outcome else {
            panic!("expected Failed, got {outcome:?}");
        };
        assert!(message.contains("目标目录不存在"), "message: {message}");
        assert_eq!(papers_count(&conn), 0);
        assert_eq!(
            std::fs::read_dir(storage::papers_dir(&root))
                .expect("read")
                .count(),
            0,
            "失败必须发生在复制之前，papers/ 不该有文件"
        );
    }

    /// 魔数校验：扩展名是 .pdf、内容不是 PDF 的文件在复制前失败，文案明确。
    #[test]
    fn non_pdf_content_fails_before_copying() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (conn, root, src_dir) = setup_at(dir.path());
        storage::ensure_library_dirs(&root).expect("ensure dirs");
        let src = src_dir.join("fake.pdf");
        std::fs::write(&src, b"not a pdf at all, just some text").expect("write fake");

        let outcome = import_pdf(&conn, &root, &src, None);
        let ImportOutcome::Failed { message } = outcome else {
            panic!("expected Failed, got {outcome:?}");
        };
        assert!(
            message.contains("不是有效的 PDF 文件"),
            "message: {message}"
        );
        assert_eq!(papers_count(&conn), 0);
        assert_eq!(
            std::fs::read_dir(storage::papers_dir(&root))
                .expect("read")
                .count(),
            0
        );
    }

    /// 元数据读不出来但文件确实是 PDF：照常入库，`metadataMissing` 标记给前端提示。
    #[test]
    fn valid_pdf_without_metadata_is_added_with_warning() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (conn, root, src_dir) = setup_at(dir.path());
        // 只有 %PDF 头、没有 Info 字典和可读文本的裸 PDF。
        let src = make_pdf(&src_dir, "bare.pdf", b"1 0 obj\n<<>>\nendobj\n");

        let outcome = import_pdf(&conn, &root, &src, None);
        let ImportOutcome::Added {
            paper_id,
            metadata_missing,
        } = outcome
        else {
            panic!("expected Added, got {outcome:?}");
        };
        assert!(paper_id > 0);
        assert!(metadata_missing, "bare PDF should be flagged");
        let (title, authors): (String, String) = conn
            .query_row(
                "SELECT title, authors FROM papers WHERE id = ?1",
                [paper_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .expect("query");
        assert_eq!(title, "");
        assert_eq!(authors, "");
    }

    /// 重复命中时把已有文献所在目录一起带回，前端才能提示「在哪个目录」并给移动动作。
    #[test]
    fn duplicate_reports_existing_collection() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (conn, root, src_dir) = setup_at(dir.path());
        conn.execute(
            "INSERT INTO collections(id, name) VALUES (4, '知识图谱')",
            [],
        )
        .expect("seed collection");
        let src = make_pdf(&src_dir, "dup.pdf", b"unique-content-dup-collection");
        assert!(matches!(
            import_pdf(&conn, &root, &src, Some(4)),
            ImportOutcome::Added { .. }
        ));

        let outcome = import_pdf(&conn, &root, &src, Some(4));
        let ImportOutcome::Duplicate {
            existing_id,
            collection_id,
            collection_name,
        } = outcome
        else {
            panic!("expected Duplicate, got {outcome:?}");
        };
        assert_eq!(existing_id, 1);
        assert_eq!(collection_id, Some(4));
        assert_eq!(collection_name.as_deref(), Some("知识图谱"));
    }
}
