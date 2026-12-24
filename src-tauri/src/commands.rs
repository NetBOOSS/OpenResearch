//! 暴露给前端的 Tauri 命令（M1 导入/编辑，M2 目录树/列表/删除/移动）。

use std::path::PathBuf;
use std::sync::Mutex;

use rusqlite::Connection;
use tauri::State;

use crate::paper::list::{PaperRecord, PaperScope};

/// 应用全局状态：数据库连接 + 默认库根目录。
pub struct AppState {
    pub db: Mutex<Connection>,
    pub default_library_root: PathBuf,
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

/// 文献列表（T3.2：按范围过滤，含阅读进度）。
#[tauri::command]
pub fn list_papers(
    state: State<'_, AppState>,
    scope: PaperScope,
) -> Result<Vec<PaperRecord>, String> {
    let conn = state.db.lock().expect("db lock");
    crate::paper::list::list_papers_by_scope(&conn, &scope)
}

/// 删除文献（连同库内文件与备注）。
#[tauri::command]
pub fn delete_paper(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    let root = crate::storage::prepare_library(&conn, &state.default_library_root)
        .map_err(|e| e.to_string())?;
    crate::paper::list::delete_paper_record(&conn, id, &root)
}

/// 移动文献到目录（target_collection 为 null = 未分组）。
#[tauri::command]
pub fn move_paper(
    state: State<'_, AppState>,
    paper_id: i64,
    target_collection: Option<i64>,
) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    crate::paper::r#move::move_paper_record(&conn, paper_id, target_collection)
}

/// 读取文献 PDF 的原始字节（pdf.js 渲染用，原始 IPC 通道不经过 JSON）。
#[tauri::command]
pub fn read_paper(
    state: State<'_, AppState>,
    paper_id: i64,
) -> Result<tauri::ipc::Response, String> {
    let conn = state.db.lock().expect("db lock");
    let root = crate::storage::prepare_library(&conn, &state.default_library_root)
        .map_err(|e| e.to_string())?;
    let bytes = crate::paper::read::read_paper_bytes(&conn, &root, paper_id)?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// 保存阅读进度（前端防抖后调用）。
#[tauri::command]
pub fn update_reading_progress(
    state: State<'_, AppState>,
    paper_id: i64,
    current_page: i64,
) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    crate::paper::progress::update_reading_progress(&conn, paper_id, current_page)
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

/// 读取设置（未设置返回 null，前端给默认值）。
#[tauri::command]
pub fn get_setting(state: State<'_, AppState>, key: String) -> Result<Option<String>, String> {
    let conn = state.db.lock().expect("db lock");
    crate::settings::get_setting(&conn, &key)
}

/// 写入设置。
#[tauri::command]
pub fn set_setting(state: State<'_, AppState>, key: String, value: String) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    crate::settings::set_setting(&conn, &key, &value)
}
