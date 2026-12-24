//! 暴露给前端的 Tauri 命令（M1 导入/编辑，M2 目录树/删除/移动）。

use std::path::PathBuf;
use std::sync::Mutex;

use rusqlite::Connection;
use serde::Serialize;
use tauri::State;

/// 应用全局状态：数据库连接 + 默认库根目录。
pub struct AppState {
    pub db: Mutex<Connection>,
    pub default_library_root: PathBuf,
}

/// 文献列表行（前端展示用）。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperListItem {
    pub id: i64,
    pub title: String,
    pub authors: String,
    pub year: Option<i64>,
    pub journal: String,
    pub remarks: String,
    pub file_path: String,
    pub current_page: i64,
    pub total_pages: Option<i64>,
    pub created_at: String,
}

/// 批量导入 PDF。返回与输入顺序一致的逐文件结果。
#[tauri::command]
pub fn import_pdfs(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Vec<crate::paper::import::ImportOutcome> {
    let conn = state.db.lock().expect("db lock");
    let root = match crate::storage::prepare_library(&conn, &state.default_library_root) {
        Ok(root) => root,
        Err(e) => {
            let message = e.to_string();
            return paths
                .into_iter()
                .map(|_| crate::paper::import::ImportOutcome::Failed {
                    message: message.clone(),
                })
                .collect();
        }
    };
    paths
        .iter()
        .map(|p| crate::paper::import::import_pdf(&conn, &root, std::path::Path::new(p)))
        .collect()
}

/// 当前文献列表（按添加时间倒序）。
#[tauri::command]
pub fn list_papers(state: State<'_, AppState>) -> Result<Vec<PaperListItem>, String> {
    let conn = state.db.lock().expect("db lock");
    let mut stmt = conn
        .prepare(
            "SELECT id, title, authors, year, journal, remarks, file_path,
                    current_page, total_pages, created_at
             FROM papers ORDER BY created_at DESC, id DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(PaperListItem {
                id: row.get(0)?,
                title: row.get(1)?,
                authors: row.get(2)?,
                year: row.get(3)?,
                journal: row.get(4)?,
                remarks: row.get(5)?,
                file_path: row.get(6)?,
                current_page: row.get(7)?,
                total_pages: row.get(8)?,
                created_at: row.get(9)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// 更新文献元数据（T2.5 编辑表单保存）。
#[tauri::command]
pub fn update_paper(
    state: State<'_, AppState>,
    id: i64,
    title: String,
    authors: String,
    year: Option<i64>,
    journal: String,
    remarks: String,
) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    crate::paper::edit::update_paper_record(&conn, id, &title, &authors, year, &journal, &remarks)
}

/// 全部目录（T3.1 目录树）。
#[tauri::command]
pub fn list_collections(
    state: State<'_, AppState>,
) -> Result<Vec<crate::collection::Collection>, String> {
    let conn = state.db.lock().expect("db lock");
    crate::collection::list_collections(&conn)
}

/// 新建目录（parent_id 为 null 时建在根级）。
#[tauri::command]
pub fn create_collection(
    state: State<'_, AppState>,
    parent_id: Option<i64>,
    name: String,
) -> Result<crate::collection::Collection, String> {
    let conn = state.db.lock().expect("db lock");
    crate::collection::create_collection(&conn, parent_id, &name)
}

/// 重命名目录。
#[tauri::command]
pub fn rename_collection(state: State<'_, AppState>, id: i64, name: String) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    crate::collection::rename_collection(&conn, id, &name)
}

/// 删除目录前的级联影响预览（二次确认提示用）。
#[tauri::command]
pub fn delete_collection_preview(
    state: State<'_, AppState>,
    id: i64,
) -> Result<crate::collection::DeletePreview, String> {
    let conn = state.db.lock().expect("db lock");
    crate::collection::delete_preview(&conn, id)
}

/// 删除目录及其子树（级联删除文献记录与库内文件）。
#[tauri::command]
pub fn delete_collection(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    let root = crate::storage::prepare_library(&conn, &state.default_library_root)
        .map_err(|e| e.to_string())?;
    crate::collection::delete_collection(&conn, id, &root)
}
