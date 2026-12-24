//! 暴露给前端的 Tauri 命令（M1 导入/编辑，M2 目录树/列表/删除/移动，M4 模型服务）。

use std::path::PathBuf;
use std::sync::Mutex;

use rusqlite::Connection;
use serde::Serialize;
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

// ---------- M5：对话与翻译 ----------

/// 会话固定用 default（一期：一篇文献一个会话）。
const DEFAULT_SESSION: &str = "default";

/// 组装进上下文的历史消息条数上限：再多对回答帮助有限，还拖慢请求。
const HISTORY_LIMIT: usize = 12;

/// 历史消息（回看用）。
#[tauri::command]
pub fn list_chat_messages(
    state: State<'_, AppState>,
    paper_id: i64,
) -> Result<Vec<crate::chat::ChatMessageRecord>, String> {
    let conn = state.db.lock().expect("db lock");
    crate::chat::list_messages(&conn, paper_id, DEFAULT_SESSION)
}

/// 清空会话。
#[tauri::command]
pub fn clear_chat(state: State<'_, AppState>, paper_id: i64) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    crate::chat::clear_messages(&conn, paper_id, DEFAULT_SESSION)
}

/// 发送一条消息并流式回答（T6.3）。
///
/// 上下文 = 文献元数据 + 当前页文本（+ 可选全文节选）+ 最近历史。
/// 回答完成才把 user / assistant 两条写库；流式增量经 `onEvent` 推送。
#[tauri::command]
pub async fn send_chat_message(
    state: State<'_, AppState>,
    paper_id: i64,
    user_content: String,
    page_number: i64,
    page_text: String,
    /// 点了「补充全文」时是全文文本；平时为 None。
    full_text: Option<String>,
    on_event: Channel<crate::llm::StreamEvent>,
) -> Result<crate::llm::ChatOutcome, crate::llm::LlmError> {
    let content = user_content.trim().to_string();
    if content.is_empty() {
        return Err(crate::llm::LlmError::api("消息内容为空。"));
    }

    // 同步块：读文献、历史、活动端点（锁不跨 await）。
    let (system, history, endpoint) = {
        let conn = state
            .db
            .lock()
            .map_err(|_| crate::llm::LlmError::api("数据库正忙，请稍后重试。"))?;
        let paper = crate::paper::list::get_paper(&conn, paper_id)
            .map_err(crate::llm::LlmError::api)?
            .ok_or_else(|| crate::llm::LlmError::api("文献不存在，可能已被删除。"))?;
        let context = crate::llm::context::PaperContext {
            title: paper.title,
            authors: paper.authors,
            year: paper.year,
            journal: paper.journal,
        };
        let system = crate::llm::context::build_system_prompt(
            &context,
            page_number,
            &page_text,
            full_text.as_deref().map(|text| (content.as_str(), text)),
        );
        let history = crate::chat::list_messages(&conn, paper_id, DEFAULT_SESSION)
            .map_err(crate::llm::LlmError::api)?;
        let endpoint = active_endpoint(&state)?;
        (system, history, endpoint)
    };

    let mut messages = Vec::with_capacity(2 + HISTORY_LIMIT);
    messages.push(crate::llm::ChatMessage::system(system));
    for record in history.iter().rev().take(HISTORY_LIMIT).rev() {
        messages.push(crate::llm::ChatMessage::new(&record.role, &record.content));
    }
    messages.push(crate::llm::ChatMessage::user(content.clone()));

    let outcome = crate::llm::chat_stream(
        &endpoint,
        &messages,
        &crate::llm::ChatOptions::default(),
        |event| {
            let _ = on_event.send(event);
        },
    )
    .await?;

    // 写库（user 先、assistant 后）；失败不让回答丢失——结果已经返回给前端了。
    {
        let conn = state
            .db
            .lock()
            .map_err(|_| crate::llm::LlmError::api("数据库正忙，请稍后重试。"))?;
        let _ = crate::chat::append_message(&conn, paper_id, DEFAULT_SESSION, "user", &content, "");
        let _ = crate::chat::append_message(
            &conn,
            paper_id,
            DEFAULT_SESSION,
            "assistant",
            &outcome.content,
            &outcome.reasoning,
        );
    }
    Ok(outcome)
}

/// 划选翻译（T6.1）：流式译文，不写会话。
#[tauri::command]
pub async fn translate_selection(
    state: State<'_, AppState>,
    text: String,
    on_event: Channel<crate::llm::StreamEvent>,
) -> Result<crate::llm::ChatOutcome, crate::llm::LlmError> {
    let source = text.trim().to_string();
    if source.is_empty() {
        return Err(crate::llm::LlmError::api("没有选中文本。"));
    }
    let endpoint = active_endpoint(&state)?;
    let template = crate::llm::prompts::translation();
    let user = crate::llm::prompts::fill(
        template.user("selection").unwrap_or_default(),
        &[("source", source.as_str())],
    );
    let messages = [
        crate::llm::ChatMessage::system(template.system.clone()),
        crate::llm::ChatMessage::user(user),
    ];
    crate::llm::chat_stream(
        &endpoint,
        &messages,
        &crate::llm::ChatOptions::default(),
        |event| {
            let _ = on_event.send(event);
        },
    )
    .await
}

/// 整篇翻译进度事件（T6.4）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationProgress {
    pub done: usize,
    pub total: usize,
    /// 对应的段；开场事件（段落刚切好、还没译）为 -1。
    pub segment_index: i64,
    pub ok: bool,
    /// 失败时的简短原因。
    pub error: Option<String>,
    /// 成功时这一段的译文：界面据此逐段显示，不必等整篇结束。
    pub translated: Option<String>,
}

/// 整篇翻译（T6.4）：切分入缓存、并发翻译、逐段推进度。
///
/// 全部段落都已缓存且原文未变时，不发起任何请求，直接返回缓存。
#[tauri::command]
pub async fn translate_paper(
    state: State<'_, AppState>,
    paper_id: i64,
    full_text: String,
    on_progress: Channel<TranslationProgress>,
) -> Result<Vec<crate::translate::TranslationSegment>, crate::llm::LlmError> {
    let (jobs, endpoint) = {
        let conn = state
            .db
            .lock()
            .map_err(|_| crate::llm::LlmError::api("数据库正忙，请稍后重试。"))?;
        let paper = crate::paper::list::get_paper(&conn, paper_id)
            .map_err(crate::llm::LlmError::api)?
            .ok_or_else(|| crate::llm::LlmError::api("文献不存在，可能已被删除。"))?;
        let _ = paper;
        let _ = crate::translate::reset_running(&conn, paper_id).map_err(crate::llm::LlmError::api);
        let segments = crate::llm::segment::split_into_segments(&full_text);
        let pending = crate::translate::sync_segments(&conn, paper_id, &segments)
            .map_err(crate::llm::LlmError::api)?;
        let jobs = pending
            .iter()
            .map(|&index| crate::translate::build_job(&segments, index))
            .collect::<Vec<_>>();
        let endpoint = active_endpoint(&state)?;
        (jobs, endpoint)
    };
    let total = jobs.len();
    let concurrency = {
        let conn = state
            .db
            .lock()
            .map_err(|_| crate::llm::LlmError::api("数据库正忙，请稍后重试。"))?;
        crate::translate::concurrency_from_setting(
            crate::settings::get_setting(&conn, crate::translate::SETTING_CONCURRENCY)
                .map_err(crate::llm::LlmError::api)?
                .as_deref(),
        )
    };

    let mut done = 0usize;
    if total > 0 {
        // 「开场」事件：段落已切好并写入缓存（待译状态）。前端收到后把列表读出来，
        // 译文一到就能逐段显示。segment_index 为 -1 表示它不对应任何段。
        let _ = on_progress.send(TranslationProgress {
            done: 0,
            total,
            segment_index: -1,
            ok: true,
            error: None,
            translated: None,
        });
        let model = endpoint.model.clone();
        let state_for_progress = state.clone();
        crate::translate::translate_all(&endpoint, jobs, concurrency, move |outcome| {
            done += 1;
            let (ok, error, translated) = match &outcome.translated {
                Ok(text) => (true, None, Some(text.clone())),
                Err(e) => (false, Some(e.message.clone()), None),
            };
            if let Ok(conn) = state_for_progress.db.lock() {
                match outcome.translated.as_deref() {
                    Ok(translated) => {
                        let _ = crate::translate::save_translation(
                            &conn,
                            paper_id,
                            outcome.index as i64,
                            translated,
                            &model,
                        );
                    }
                    Err(_) => {
                        let _ = crate::translate::set_status(
                            &conn,
                            paper_id,
                            outcome.index as i64,
                            "failed",
                        );
                    }
                }
            }
            let _ = on_progress.send(TranslationProgress {
                done,
                total,
                segment_index: outcome.index as i64,
                ok,
                error,
                translated,
            });
        })
        .await?;
    }

    let conn = state
        .db
        .lock()
        .map_err(|_| crate::llm::LlmError::api("数据库正忙，请稍后重试。"))?;
    crate::translate::list_segments(&conn, paper_id).map_err(crate::llm::LlmError::api)
}

/// 读取整篇翻译的缓存状态（对照视图用；还没有缓存时为空数组）。
#[tauri::command]
pub fn get_paper_translation(
    state: State<'_, AppState>,
    paper_id: i64,
) -> Result<Vec<crate::translate::TranslationSegment>, String> {
    let conn = state.db.lock().expect("db lock");
    crate::translate::list_segments(&conn, paper_id)
}

/// 单段重译（T6.4：失败段 / 想重译的段）。
#[tauri::command]
pub async fn retry_translation_segment(
    state: State<'_, AppState>,
    paper_id: i64,
    segment_index: i64,
) -> Result<crate::translate::TranslationSegment, crate::llm::LlmError> {
    let (segments, endpoint) = {
        let conn = state
            .db
            .lock()
            .map_err(|_| crate::llm::LlmError::api("数据库正忙，请稍后重试。"))?;
        let stored =
            crate::translate::list_segments(&conn, paper_id).map_err(crate::llm::LlmError::api)?;
        if stored.is_empty() {
            return Err(crate::llm::LlmError::api(
                "这篇文献还没有翻译缓存，先做整篇翻译。",
            ));
        }
        if segment_index < 0 || segment_index as usize >= stored.len() {
            return Err(crate::llm::LlmError::api(format!(
                "段落序号超出范围：{segment_index}"
            )));
        }
        let segments = stored
            .into_iter()
            .map(|s| crate::llm::segment::Segment {
                index: s.segment_index as usize,
                text: s.source_text,
            })
            .collect::<Vec<_>>();
        let endpoint = active_endpoint(&state)?;
        (segments, endpoint)
    };

    crate::translate::translate_one(&endpoint, &segments, segment_index as usize)
        .await
        .and_then(|translated| {
            let conn = state
                .db
                .lock()
                .map_err(|_| crate::llm::LlmError::api("数据库正忙，请稍后重试。"))?;
            crate::translate::save_translation(
                &conn,
                paper_id,
                segment_index,
                &translated,
                &endpoint.model,
            )
            .map_err(crate::llm::LlmError::api)?;
            crate::translate::list_segments(&conn, paper_id)
                .map_err(crate::llm::LlmError::api)
                .and_then(|all| {
                    all.into_iter()
                        .find(|s| s.segment_index == segment_index)
                        .ok_or_else(|| crate::llm::LlmError::api("保存后读取段落失败。"))
                })
        })
}
