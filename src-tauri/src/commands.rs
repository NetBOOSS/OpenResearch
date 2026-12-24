//! 暴露给前端的 Tauri 命令（M1 导入/编辑，M2 目录树/列表/删除/移动，M4 模型服务）。

use std::path::PathBuf;
use std::sync::Mutex;

use rusqlite::Connection;
use tauri::State;
use tauri::ipc::Channel;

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

/// 模型服务商配置列表（Key 打码）。
#[tauri::command]
pub fn list_model_providers(
    state: State<'_, AppState>,
) -> Result<Vec<crate::provider::ModelProviderPublic>, String> {
    let conn = state.db.lock().expect("db lock");
    crate::provider::list_providers(&conn)
}

/// 新建/更新模型服务商配置（id 为 null = 新建；apiKey 为 null = 保持原 Key）。
#[tauri::command]
pub fn save_model_provider(
    state: State<'_, AppState>,
    id: Option<i64>,
    input: crate::provider::ProviderInput,
) -> Result<crate::provider::ModelProviderPublic, String> {
    let conn = state.db.lock().expect("db lock");
    let saved = crate::provider::save_provider(&conn, id, &input)?;
    Ok(crate::provider::list_providers(&conn)?
        .into_iter()
        .find(|p| p.id == saved.id)
        .expect("saved provider must be listable"))
}

/// 切换使用中的配置（同一时间仅一份）。
#[tauri::command]
pub fn set_active_model_provider(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    crate::provider::set_active_provider(&conn, id)
}

/// 删除配置（使用中不可删）。
#[tauri::command]
pub fn delete_model_provider(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    crate::provider::delete_provider(&conn, id)
}

/// 预设四家的默认 BaseURL（前端新建表单预填用）。
#[tauri::command]
pub fn default_provider_base_url(provider_type: String) -> String {
    crate::provider::default_base_url(&provider_type).to_string()
}

/// 用「使用中」的配置发起流式对话（T5.3）：增量经 `onEvent` 推给前端，返回完整结果。
///
/// 读配置只在这一步同步完成，数据库锁不会跨 await 持有——网络请求期间不挡其它命令。
#[tauri::command]
pub async fn chat_stream(
    state: State<'_, AppState>,
    messages: Vec<crate::llm::ChatMessage>,
    on_event: Channel<crate::llm::StreamEvent>,
) -> Result<crate::llm::ChatOutcome, crate::llm::LlmError> {
    let endpoint = active_endpoint(&state)?;
    let options = crate::llm::ChatOptions::default();
    crate::llm::chat_stream(&endpoint, &messages, &options, |event| {
        // 前端已经离开页面时发送会失败；流照常读完，结果仍然返回。
        let _ = on_event.send(event);
    })
    .await
}

/// 当前使用中的配置转成调用端点。同步函数：返回时数据库锁已经释放。
fn active_endpoint(
    state: &State<'_, AppState>,
) -> Result<crate::llm::Endpoint, crate::llm::LlmError> {
    let conn = state
        .db
        .lock()
        .map_err(|_| crate::llm::LlmError::api("数据库正忙，请稍后重试。"))?;
    match crate::provider::get_active_provider(&conn) {
        Ok(Some(provider)) => Ok(crate::llm::Endpoint::from(&provider)),
        Ok(None) => Err(crate::llm::LlmError::not_configured()),
        Err(message) => Err(crate::llm::LlmError::api(message)),
    }
}

/// 拉取模型名列表（`GET {baseUrl}/models`），供设置页选模型（T5.2）。
///
/// `apiKey` 为 null 表示沿用 `providerId` 那份已保存配置的 Key——
/// 编辑时前端拿不到完整 Key，只能这样代传。
#[tauri::command]
pub async fn list_models(
    state: State<'_, AppState>,
    base_url: String,
    api_key: Option<String>,
    provider_id: Option<i64>,
) -> Result<Vec<String>, crate::llm::LlmError> {
    let key = submitted_api_key(&state, api_key.as_deref(), provider_id)?;
    crate::llm::list_models(&crate::llm::Endpoint::new(base_url, key, "")).await
}

/// 测试连接（T5.2）：用表单里的值发一个最小请求。
///
/// 连不上、鉴权失败等原因都放在结果的 `error` 里返回，命令本身不会失败
///（外层 `Result` 只是 Tauri 对带借用参数的 async 命令的要求）。
#[tauri::command]
pub async fn test_model_provider_connection(
    state: State<'_, AppState>,
    input: crate::provider::ProviderInput,
    provider_id: Option<i64>,
) -> Result<crate::llm::ConnectionTestResult, crate::llm::LlmError> {
    let endpoint = submitted_api_key(&state, input.api_key.as_deref(), provider_id)
        .map(|key| crate::llm::Endpoint::new(&input.base_url, key, &input.model));
    let result = match endpoint {
        Ok(endpoint) => crate::llm::test_connection(&endpoint).await,
        Err(error) => crate::llm::ConnectionTestResult::failed(std::time::Duration::ZERO, error),
    };
    Ok(result)
}

/// 表单提交的 Key → 实际使用的 Key。同步函数：返回时数据库锁已经释放。
fn submitted_api_key(
    state: &State<'_, AppState>,
    submitted: Option<&str>,
    provider_id: Option<i64>,
) -> Result<String, crate::llm::LlmError> {
    let conn = state
        .db
        .lock()
        .map_err(|_| crate::llm::LlmError::api("数据库正忙，请稍后重试。"))?;
    crate::provider::effective_api_key(&conn, submitted, provider_id)
        .map_err(crate::llm::LlmError::api)
}
