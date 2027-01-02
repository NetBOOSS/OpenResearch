//! 暴露给前端的 Tauri 命令（M1 导入/编辑，M2 目录树/列表/删除/移动，M4 模型服务，M5 对话与翻译）。
//!
//! async 命令都是薄壳：真正的逻辑在各自的 `run_*` 里，只吃 `&AppState`，测试可以直接调。
//! 拿着数据库锁的同步块里只能沿用手上的连接（见 [`crate::db::Db`]）。

use std::path::PathBuf;
use std::time::Instant;

use rusqlite::Connection;
use serde::Serialize;
use tauri::State;
use tauri::ipc::Channel;

use crate::db::Db;
use crate::paper::list::{PaperRecord, PaperScope};

/// 应用全局状态：数据库连接 + 默认库根目录 + Agent 服务（B3 起）+ 界面状态与工具桥（二期 D）
/// + 科研大脑抽取队列（四期 M1）。
pub struct AppState {
    /// 共享的数据库句柄（工具桥的服务端与命令走同一个连接）。
    pub db: std::sync::Arc<Db>,
    pub default_library_root: PathBuf,
    pub agent: std::sync::Arc<crate::agent::AgentService>,
    /// 界面当前状态（打开的文献 / 页码 / 划选）：`get_session_context` 工具的数据源。
    pub ui: std::sync::Arc<crate::bridge::UiContext>,
    /// 工具的用户确认通道（二期 E2/E3/E5）：`ask_user` / `append_note` / `import_papers`
    /// 在这里等读者点头，前端轮询 `pending_permissions` 弹框。
    pub perms: std::sync::Arc<crate::bridge::PermissionHub>,
    /// 起着的工具桥（二期 D3）。起失败是 None（Agent 退化为没有工具）。
    pub tool_bridge: Option<crate::bridge::Bridge>,
    /// 科研大脑的抽取队列 worker（后台逐篇抽取；命令只改状态并 wake）。
    pub brain: std::sync::Arc<crate::brain::queue::QueueService>,
    /// MinerU basic ONNX 解析运行时（懒启动，应用退出时停止）。
    pub mineru: std::sync::Arc<crate::mineru::Runtime>,
    /// 每篇文献这一轮整篇翻译的取消开关（v0.4.6/#8「翻译中 · 取消」）。
    pub translations: std::sync::Arc<crate::translate::TranslationCancels>,
}

/// 是不是调试构建（`tauri dev`、`tauri build --debug`）。前端据此跳过启动时的静默更新检查
/// （三期 R2/T3）：调试版不是从更新包装出来的，检查了也没有可装的东西。
#[tauri::command]
pub fn is_debug_build() -> bool {
    cfg!(debug_assertions)
}

/// 重启应用（R7/F1，owner 意见 1「更新完了之后自动重启」）：更新装完由前端调。
/// 走 tauri 的 restart（带上退出事件，运行时文件 / sidecar 的清理照跑）。
#[tauri::command]
pub fn relaunch_app(app: tauri::AppHandle) {
    app.restart();
}

/// 更新埋点（Gitee 镜像验收）：追加一行到 <app_data_dir>/updater-log.jsonl（见 [`crate::updater_log`]）。
/// 前端在每次检查 / 安装结束调一次；只落本机、不上传。失败只把原因返回去，不影响更新流程。
#[tauri::command]
pub fn record_updater_event(app: tauri::AppHandle, event: serde_json::Value) -> Result<(), String> {
    let dir = tauri::Manager::path(&app)
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    crate::updater_log::append_event(&dir.join(crate::updater_log::UPDATER_LOG_FILENAME), &event)
        .map_err(|error| error.to_string())
}

/// 读最近 `tail` 条更新埋点（设置页「复制诊断信息」用；读者主动复制才会离开本机）。
#[tauri::command]
pub fn read_updater_log(app: tauri::AppHandle, tail: usize) -> Result<Vec<String>, String> {
    let dir = tauri::Manager::path(&app)
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    crate::updater_log::tail_events(&dir.join(crate::updater_log::UPDATER_LOG_FILENAME), tail)
        .map_err(|error| error.to_string())
}

/// 界面状态上报（二期 D4 `get_session_context` 的数据源）：打开文献 / 翻页 / 划选变化时
/// 前端调一次。`paper_id` 为 null 表示没开文献；`selection` 给空串清掉划选。
#[tauri::command]
pub fn update_ui_context(
    state: State<'_, AppState>,
    paper_id: Option<i64>,
    page: i64,
    selection: Option<String>,
) -> crate::bridge::UiSnapshot {
    state
        .ui
        .update(paper_id, page, selection.as_deref().unwrap_or(""))
}

/// 还在等读者确认的工具请求（新的在前）；界面拿它弹确认框。
#[tauri::command]
pub fn pending_permissions(state: State<'_, AppState>) -> Vec<crate::bridge::PermissionRequest> {
    state.perms.pending()
}

/// 回答一条确认请求。返回 false = 这条已经不在了（回答过 / 超时），界面把框收掉即可。
#[tauri::command]
pub fn answer_permission(
    state: State<'_, AppState>,
    request_id: i64,
    granted: bool,
    text: Option<String>,
) -> Result<bool, String> {
    let answer = if granted {
        crate::bridge::PermissionAnswer::Granted {
            text: text.unwrap_or_default(),
        }
    } else {
        crate::bridge::PermissionAnswer::Denied {
            reason: text.unwrap_or_else(|| "读者取消了这次请求".to_string()),
        }
    };
    Ok(state.perms.answer(request_id, answer))
}

// 外部 Agent 接入的信息与注册入口在三期 R2/T1 随外部 Agent 一起退役；
// `bridge.runtime` 只服务 pi（工具桥本体见 `crate::bridge`）。

/// 批量导入 PDF。返回与输入顺序一致的逐文件结果。
/// `target_collection`：落点目录（None = 未分组；选中目录拖入时由前端传当前范围）。
#[tauri::command]
pub fn import_pdfs(
    state: State<'_, AppState>,
    paths: Vec<String>,
    target_collection: Option<i64>,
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
        .map(|p| {
            crate::paper::import::import_pdf(
                &conn,
                &root,
                std::path::Path::new(p),
                target_collection,
            )
        })
        .inspect(|outcome| {
            // 导入成功即自动入队抽取（四期 M1；设置里关掉总开关则不排）。
            if let crate::paper::import::ImportOutcome::Added { paper_id, .. } = outcome {
                let _ = crate::brain::queue::enqueue_auto(&conn, *paper_id);
            }
        })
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

/// 还没有页文本缓存的文献（二期 E0：前端隐藏渲染的补齐任务挑活用；
/// 文本由前端用 pdf.js 抽，与打开文献同一条管线）。
#[tauri::command]
pub fn papers_missing_page_texts(
    state: State<'_, AppState>,
    limit: Option<i64>,
) -> Result<Vec<PaperRecord>, String> {
    let conn = state.db.lock().expect("db lock");
    crate::paper::list::papers_missing_page_texts(&conn, limit)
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
    run_chat_stream(&state, messages, |event| {
        // 前端已经离开页面时发送会失败；流照常读完，结果仍然返回。
        let _ = on_event.send(event);
    })
    .await
}

/// [`chat_stream`] 的本体（公开：不走 Tauri 的本地联调桥直接调它）。
pub async fn run_chat_stream(
    app: &AppState,
    messages: Vec<crate::llm::ChatMessage>,
    on_event: impl FnMut(crate::llm::StreamEvent),
) -> Result<crate::llm::ChatOutcome, crate::llm::LlmError> {
    let endpoint = active_endpoint(app)?;
    let options = crate::llm::ChatOptions::default();
    crate::llm::chat_stream(&endpoint, &messages, &options, on_event).await
}

/// 当前使用中的配置（完整，含 Key，只在 Rust 侧使用）。
/// 同步函数：返回时数据库锁已经释放。调用方此刻不能拿着锁。
///
/// `track_caller`：调用方要是拿着锁又调到这里，panic 会指向那一行，而不是这里的 `lock()`。
#[track_caller]
fn active_provider(app: &AppState) -> Result<crate::provider::ModelProvider, crate::llm::LlmError> {
    let conn = app
        .db
        .lock()
        .map_err(|_| crate::llm::LlmError::api("数据库正忙，请稍后重试。"))?;
    active_provider_with(&conn)
}

/// 当前使用中的配置——给已经拿着数据库锁的调用方。
///
/// 持锁期间不能再走 [`active_provider`]：同一把非重入锁会把自己锁死。
fn active_provider_with(
    conn: &Connection,
) -> Result<crate::provider::ModelProvider, crate::llm::LlmError> {
    match crate::provider::get_active_provider(conn) {
        Ok(Some(provider)) => Ok(provider),
        Ok(None) => Err(crate::llm::LlmError::not_configured()),
        Err(message) => Err(crate::llm::LlmError::api(message)),
    }
}

/// 当前使用中的配置转成调用端点。调用方此刻不能拿着数据库锁。
fn active_endpoint(app: &AppState) -> Result<crate::llm::Endpoint, crate::llm::LlmError> {
    active_provider(app).map(|provider| crate::llm::Endpoint::from(&provider))
}

/// 翻译请求（划选、整篇、单段重译）的参数：与逐段翻译一致，低温度求稳；一律关思考。
///
/// 关思考发哪个参数按服务商类型选（`provider::thinking_style`），云端和本地一视同仁；
/// 服务端不认这个参数时请求层会去掉它重发，见 `llm` 的 `open_chat`。
fn translation_options() -> crate::llm::ChatOptions {
    crate::llm::ChatOptions {
        temperature: Some(0.1),
        disable_thinking: true,
        ..crate::llm::ChatOptions::default()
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
/// 调用方此刻不能拿着锁（`track_caller` 的用意同 [`active_provider`]）。
#[track_caller]
fn submitted_api_key(
    app: &AppState,
    submitted: Option<&str>,
    provider_id: Option<i64>,
) -> Result<String, crate::llm::LlmError> {
    let conn = app
        .db
        .lock()
        .map_err(|_| crate::llm::LlmError::api("数据库正忙，请稍后重试。"))?;
    crate::provider::effective_api_key(&conn, submitted, provider_id)
        .map_err(crate::llm::LlmError::api)
}

// ---------- M5/C1：会话、消息与翻译 ----------

/// 会话列表。给了文献：该文献的会话 + 工作台会话；没给：只有工作台会话。
#[tauri::command]
pub fn list_chat_sessions(
    state: State<'_, AppState>,
    paper_id: Option<i64>,
) -> Result<Vec<crate::chat::ChatSessionRecord>, String> {
    let conn = state.db.lock().expect("db lock");
    crate::chat::list_sessions(&conn, paper_id)
}

/// 新建会话。kind 是 "paper"（要给 paperId）或 "workspace"（不给）。
/// backend 可选：R2 起界面不再传（一律默认 auto）；联调桥铺垫历史会话时用它
/// 存下旧后端（claude / direct），验证旧数据只读兼容。
#[tauri::command]
pub fn create_chat_session(
    state: State<'_, AppState>,
    kind: String,
    paper_id: Option<i64>,
    title: Option<String>,
    backend: Option<String>,
    scope: Option<String>,
    collection_id: Option<i64>,
) -> Result<crate::chat::ChatSessionRecord, String> {
    let conn = state.db.lock().expect("db lock");
    let session = crate::chat::create_session(
        &conn,
        &kind,
        paper_id,
        title.as_deref().unwrap_or(""),
        scope.as_deref(),
        collection_id,
    )?;
    match backend {
        Some(backend) => {
            crate::chat::set_session_backend(&conn, session.id, &backend)?;
            crate::chat::get_session(&conn, session.id).ok_or_else(|| "新建后读取失败".to_string())
        }
        None => Ok(session),
    }
}

/// 重命名会话。
#[tauri::command]
pub fn rename_chat_session(
    state: State<'_, AppState>,
    session_id: i64,
    title: String,
) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    crate::chat::rename_session(&conn, session_id, &title)
}

/// 改一个会话的权限档（三期 R5-A/A4，owner 验收意见 18）。`permission` 是四档之一
/// （ask / accept_edits / approve_for_me / full_access）；不给 = 回到跟设置里的默认档。
/// 工具桥每次调用都按会话读这一栏，所以改完对下一次工具调用就生效。
#[tauri::command]
pub fn set_chat_session_permission(
    state: State<'_, AppState>,
    session_id: i64,
    permission: Option<String>,
) -> Result<(), String> {
    let level = crate::chat::permission_arg(permission.as_deref())?;
    let conn = state.db.lock().expect("db lock");
    crate::chat::set_session_permission(&conn, session_id, level)
}

/// 删除会话（连同消息与压缩状态）。
#[tauri::command]
pub fn delete_chat_session(state: State<'_, AppState>, session_id: i64) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    crate::agent::store::clear_compaction(&conn, &crate::agent::session_ref(session_id));
    crate::chat::delete_session(&conn, session_id)
}

/// 历史消息（回看用）。
#[tauri::command]
pub fn list_chat_messages(
    state: State<'_, AppState>,
    session_id: i64,
) -> Result<Vec<crate::chat::ChatMessageRecord>, String> {
    let conn = state.db.lock().expect("db lock");
    crate::chat::list_messages(&conn, session_id)
}

/// 清空会话。
#[tauri::command]
pub fn clear_chat(state: State<'_, AppState>, session_id: i64) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    crate::chat::clear_messages(&conn, session_id)?;
    // 压缩状态一并清掉：历史没了，摘要与覆盖条数必然对不上（B4）。
    crate::agent::store::clear_compaction(&conn, &crate::agent::session_ref(session_id));
    Ok(())
}

// ---------- 二期 B：Agent 后端（pi 默认，直连兜底） ----------

/// 走 Agent 后端发一条消息并流式接收 `AgentEvent`（B7 的前端只认这一种事件流）。
///
/// 上下文由前端照旧传（工作台会话没有页文本）；`backend`（"pi" | "claude" | "direct"，
/// 缺省自动：pi 失败该轮降级直连）。`images`（三期 R5-A/A3）是这条提问附的图片，前端已经
/// 缩好图；只发图片不写字也算一条消息。返回值是这一轮的权威结果；一轮恰好一条终止事件
/// （`done` 或 `failed`），出错时命令本身一并 reject。
// 命令的参数就是前端 invoke 传来的具名参数，不另包一层结构（所以超过了参数个数上限）。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn agent_send(
    state: State<'_, AppState>,
    session_id: i64,
    user_content: String,
    page_number: i64,
    page_text: String,
    skill_id: Option<String>,
    backend: Option<String>,
    images: Option<Vec<crate::chat::ChatImage>>,
    on_event: Channel<crate::agent::backend::AgentEvent>,
) -> Result<crate::agent::backend::TurnOutcome, crate::agent::backend::AgentError> {
    run_agent_send(
        &state,
        session_id,
        user_content,
        page_number,
        page_text,
        skill_id,
        backend,
        images,
        move |event| {
            let _ = on_event.send(event);
        },
    )
    .await
}

/// [`agent_send`] 的本体（公开：本地联调桥直接调它）。
#[allow(clippy::too_many_arguments)] // 与命令的参数一一对应
pub async fn run_agent_send(
    app: &AppState,
    session_id: i64,
    user_content: String,
    page_number: i64,
    page_text: String,
    skill_id: Option<String>,
    backend: Option<String>,
    images: Option<Vec<crate::chat::ChatImage>>,
    on_event: impl Fn(crate::agent::backend::AgentEvent) + Send + Sync,
) -> Result<crate::agent::backend::TurnOutcome, crate::agent::backend::AgentError> {
    let content = user_content.trim().to_string();
    let images = images.unwrap_or_default();
    if content.is_empty() && images.is_empty() {
        return Err(crate::agent::backend::AgentError::api("消息内容为空。"));
    }
    crate::chat::validate_images(&images).map_err(crate::agent::backend::AgentError::api)?;
    let input = crate::agent::backend::TurnInput {
        session_id,
        user_content: content,
        page_number,
        page_text,
        skill_id: skill_id.filter(|value| !value.trim().is_empty()),
        images,
    };
    app.agent
        .run_turn(
            &app.db,
            &input,
            crate::agent::BackendChoice::parse(backend.as_deref()),
            &on_event,
        )
        .await
}

/// 读一张拖进输入框的图片文件（三期 R5-A/A3）：Tauri 的拖放只给路径，文件内容由这里读成
/// base64 交给前端缩图。只认 PNG / JPEG / WebP / GIF（按文件头），失败时错误文案直接给读者看。
#[tauri::command]
pub fn read_image_file(path: String) -> Result<crate::chat::ChatImage, String> {
    crate::chat::read_image_file(&path)
}

/// 停止当前轮（不杀常驻进程，保留已输出文本）。有轮在跑返回 true。
#[tauri::command]
pub fn agent_cancel(state: State<'_, AppState>) -> bool {
    state.agent.cancel_current()
}

/// 后端状态（前端显示：就绪 / 启动中 / 重启中 / 已降级 / 未检测到）。R2/T1 起只有
/// 科研助手（pi sidecar）一个后端。
#[tauri::command]
pub fn agent_backend_status(state: State<'_, AppState>) -> crate::agent::AgentStatus {
    state.agent.status()
}

/// 内置科研技能目录（资源随应用分发，不读用户机器上的 Claude 配置）。
#[tauri::command]
pub fn list_research_skills() -> Vec<crate::research_skills::ResearchSkill> {
    crate::research_skills::list()
}

/// 划选翻译（T6.1）：流式译文，不写会话。
#[tauri::command]
pub async fn translate_selection(
    state: State<'_, AppState>,
    text: String,
    on_event: Channel<crate::llm::StreamEvent>,
) -> Result<crate::llm::ChatOutcome, crate::llm::LlmError> {
    run_translate_selection(&state, text, |event| {
        let _ = on_event.send(event);
    })
    .await
}

/// [`translate_selection`] 的本体（公开：不走 Tauri 的本地联调桥直接调它）。
pub async fn run_translate_selection(
    app: &AppState,
    text: String,
    on_event: impl FnMut(crate::llm::StreamEvent),
) -> Result<crate::llm::ChatOutcome, crate::llm::LlmError> {
    let source = text.trim().to_string();
    if source.is_empty() {
        return Err(crate::llm::LlmError::api("没有选中文本。"));
    }
    let endpoint = active_endpoint(app)?;
    let options = translation_options();
    let template = crate::llm::prompts::translation();
    let user = crate::llm::prompts::fill(
        template.user("selection").unwrap_or_default(),
        &[("source", source.as_str())],
    );
    let messages = [
        crate::llm::ChatMessage::system(template.system.clone()),
        crate::llm::ChatMessage::user(user),
    ];
    crate::llm::chat_stream(&endpoint, &messages, &options, on_event).await
}

/// 预热本地模型服务（T6.1 的出字延迟）。
///
/// 本地推理服务闲置一段时间后，第一个请求要先把模型唤醒（实测 3 s 以上才出字），
/// 之后只要零点几秒。应用一启动就先发一个只出 1 个 token 的划选翻译请求，把服务焐热，
/// 赶在读者打开文献、划选文字之前。只对 Splash 做（云端按 token 计费，不白花）。
/// 没开服务、没配置都算正常：调用方不必等它，结果也不影响任何功能。
#[tauri::command]
pub async fn warm_model(state: State<'_, AppState>) -> Result<(), crate::llm::LlmError> {
    run_warm_model(&state).await
}

/// [`warm_model`] 的本体（公开：不走 Tauri 的本地联调桥直接调它）。
pub async fn run_warm_model(app: &AppState) -> Result<(), crate::llm::LlmError> {
    let provider = active_provider(app)?;
    if provider.provider_type != "splash" {
        return Ok(());
    }
    let template = crate::llm::prompts::translation();
    // 与划选翻译共用同一段提示词，服务端的前缀缓存下一次可以直接复用。
    let user = crate::llm::prompts::fill(
        template.user("selection").unwrap_or_default(),
        &[("source", "warm up")],
    );
    let messages = [
        crate::llm::ChatMessage::system(template.system.clone()),
        crate::llm::ChatMessage::user(user),
    ];
    let options = crate::llm::ChatOptions {
        max_tokens: Some(1),
        ..translation_options()
    };
    let _ =
        crate::llm::chat_once(&crate::llm::Endpoint::from(&provider), &messages, &options).await;
    Ok(())
}

/// 整篇翻译进度事件（T6.4）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationProgress {
    pub done: usize,
    pub total: usize,
    /// 对应的段；开场事件（段落刚切好、还没译）为 -1。
    pub segment_index: i64,
    /// 这一段刚派发出去、还没有结果（T7.4）：界面据此把它标成「翻译中」，
    /// 和还在排队的段区分开。
    pub started: bool,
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
    overwrite: Option<bool>,
    on_progress: Channel<TranslationProgress>,
) -> Result<Vec<crate::translate::TranslationSegment>, crate::llm::LlmError> {
    // 先登记取消开关再开工：读者在界面上点「取消」时这一轮已经找得到（v0.4.6/#8）。
    let token = state.translations.begin(paper_id);
    let result = run_translate_paper_cancellable(
        &state,
        paper_id,
        full_text,
        overwrite.unwrap_or(false),
        std::sync::Arc::clone(&token),
        |progress| {
            let _ = on_progress.send(progress);
        },
    )
    .await;
    state.translations.finish(paper_id, &token);
    result
}

/// [`translate_paper`] 的本体（公开：不走 Tauri 的本地联调桥直接调它）。
pub async fn run_translate_paper(
    app: &AppState,
    paper_id: i64,
    full_text: String,
    overwrite: bool,
    on_progress: impl FnMut(TranslationProgress),
) -> Result<Vec<crate::translate::TranslationSegment>, crate::llm::LlmError> {
    run_translate_paper_cancellable(
        app,
        paper_id,
        full_text,
        overwrite,
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        on_progress,
    )
    .await
}

/// [`run_translate_paper`] 的本体：带一枚取消开关（v0.4.6/#8）。取消后掐掉在飞的任务、
/// 正常返回缓存——已译完的段逐段落过库，留在页面上。
pub async fn run_translate_paper_cancellable(
    app: &AppState,
    paper_id: i64,
    full_text: String,
    overwrite: bool,
    cancelled: std::sync::Arc<std::sync::atomic::AtomicBool>,
    mut on_progress: impl FnMut(TranslationProgress),
) -> Result<Vec<crate::translate::TranslationSegment>, crate::llm::LlmError> {
    let segments = crate::llm::segment::split_into_segments(&full_text);
    // 同步块：对齐缓存、读并发度与使用中的配置（锁不跨 await）。
    let (jobs, endpoint, concurrency) = {
        let conn = app
            .db
            .lock()
            .map_err(|_| crate::llm::LlmError::api("数据库正忙，请稍后重试。"))?;
        // 只为确认文献还在。
        crate::paper::list::get_paper(&conn, paper_id)
            .map_err(crate::llm::LlmError::api)?
            .ok_or_else(|| crate::llm::LlmError::api("文献不存在，可能已被删除。"))?;
        let _ = crate::translate::reset_running(&conn, paper_id).map_err(crate::llm::LlmError::api);
        if overwrite {
            crate::translate::invalidate_translations(&conn, paper_id)
                .map_err(crate::llm::LlmError::api)?;
        }
        let pending = crate::translate::sync_segments(&conn, paper_id, &segments)
            .map_err(crate::llm::LlmError::api)?;
        let jobs = pending
            .iter()
            .map(|&index| crate::translate::build_job(&segments, index))
            .collect::<Vec<_>>();
        let concurrency = crate::translate::concurrency_from_setting(
            crate::settings::get_setting(&conn, crate::translate::SETTING_CONCURRENCY)
                .map_err(crate::llm::LlmError::api)?
                .as_deref(),
        );
        // 这里还拿着锁：配置只能顺着同一个连接读。
        let provider = active_provider_with(&conn)?;
        (jobs, crate::llm::Endpoint::from(&provider), concurrency)
    };

    let total = jobs.len();
    let mut done = 0usize;
    if total > 0 {
        // 「开场」事件：段落已切好并写入缓存（待译状态）。前端收到后把列表读出来，
        // 译文一到就能逐段显示。segment_index 为 -1 表示它不对应任何段。
        on_progress(TranslationProgress {
            done: 0,
            total,
            segment_index: -1,
            started: false,
            ok: true,
            error: None,
            translated: None,
        });
        let model = endpoint.model.clone();
        crate::translate::translate_all_with_events_cancellable(
            &endpoint,
            jobs,
            concurrency,
            // 译文不需要先思考；服务端不认关思考参数时会自动退回（见 translation_options）。
            true,
            std::sync::Arc::clone(&cancelled),
            |event| match event {
                // 这一段开始译了：不发请求、不写库，只告诉界面。
                crate::translate::SegmentEvent::Started(index) => {
                    on_progress(TranslationProgress {
                        done,
                        total,
                        segment_index: index as i64,
                        started: true,
                        ok: true,
                        error: None,
                        translated: None,
                    })
                }
                crate::translate::SegmentEvent::Done(outcome) => {
                    let empty_output =
                        matches!(outcome.translated.as_deref(), Ok(text) if text.trim().is_empty());
                    if outcome.translated.is_ok() && !empty_output {
                        done += 1;
                    }
                    let (ok, error, translated) = if empty_output {
                        (
                            false,
                            Some(String::from("译文为空，不能标记为成功。")),
                            None,
                        )
                    } else {
                        match &outcome.translated {
                            Ok(text) => (true, None, Some(text.clone())),
                            Err(e) => (false, Some(e.message.clone()), None),
                        }
                    };
                    // 这里不在任何同步块里：进度回调每段一次，短暂加锁写库。
                    if let Ok(conn) = app.db.lock() {
                        if empty_output {
                            let _ = crate::translate::set_status(
                                &conn,
                                paper_id,
                                outcome.index as i64,
                                "failed",
                            );
                        } else {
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
                    }
                    on_progress(TranslationProgress {
                        done,
                        total,
                        segment_index: outcome.index as i64,
                        started: false,
                        ok,
                        error,
                        translated,
                    });
                }
            },
        )
        .await?;
    }

    // 读者点了取消：在飞的任务已经被掐掉，已译完的段留在缓存里。收尾复查（会再发请求）
    // 也不再做——那是「这一轮真译过东西」之后的查漏补缺，取消就该立刻停手。
    if cancelled.load(std::sync::atomic::Ordering::SeqCst) {
        let conn = app
            .db
            .lock()
            .map_err(|_| crate::llm::LlmError::api("数据库正忙，请稍后重试。"))?;
        return crate::translate::list_segments(&conn, paper_id).map_err(crate::llm::LlmError::api);
    }

    // 收尾复查（P5B2/C1）：下一段的译文开头把上一段又译了一遍的，开着思考把下一段单独重译
    // 一次，结果照常报进度、写库；重译失败就留着原来的译文。只有这一轮真译过东西才查——
    // 全是缓存的旧译文不动，免得每次打开都为同一对重复花钱。
    if total > 0 {
        let leaks = {
            let conn = app
                .db
                .lock()
                .map_err(|_| crate::llm::LlmError::api("数据库正忙，请稍后重试。"))?;
            crate::translate::leaking_segment_indexes(&conn, paper_id)
                .map_err(crate::llm::LlmError::api)?
        };
        let model = endpoint.model.clone();
        for index in leaks {
            if index >= segments.len() {
                continue;
            }
            let job = crate::translate::build_repair_job(&segments, index);
            if let Ok(translated) = crate::translate::translate_job(&endpoint, &job, false).await {
                if let Ok(conn) = app.db.lock() {
                    let _ = crate::translate::save_translation(
                        &conn,
                        paper_id,
                        index as i64,
                        &translated,
                        &model,
                    );
                }
                on_progress(TranslationProgress {
                    done,
                    total,
                    segment_index: index as i64,
                    started: false,
                    ok: true,
                    error: None,
                    translated: Some(translated),
                });
            }
        }
    }

    let conn = app
        .db
        .lock()
        .map_err(|_| crate::llm::LlmError::api("数据库正忙，请稍后重试。"))?;
    crate::translate::list_segments(&conn, paper_id).map_err(crate::llm::LlmError::api)
}

/// 打开译文时的对账（P5B2/C1，只读、不写库）：按现在的切分把全文切一遍，与缓存里的段落配一遍，
/// 报告有没有「缓存全译完了、按现在的切法却还差几段」的情形。切段规则改了（把被页界、公式切断的
/// 半句接成一段）之后，译完的旧缓存不会自己重切：界面据此接着把差的那几段译掉。
#[tauri::command]
pub fn translation_needs_resync(
    state: State<'_, AppState>,
    paper_id: i64,
    full_text: String,
) -> Result<bool, String> {
    let conn = state
        .db
        .lock()
        .map_err(|_| "数据库正忙，请稍后重试。".to_string())?;
    translation_needs_resync_with(&conn, paper_id, &full_text)
}

/// 取消这一篇正在跑的整篇翻译（v0.4.6/#8「翻译中 · 取消」）。
///
/// 已译完的段留在缓存里（「保留已译页」），界面照常显示；没有在跑就返回 false。
#[tauri::command]
pub fn cancel_translate_paper(state: State<'_, AppState>, paper_id: i64) -> bool {
    state.translations.cancel(paper_id)
}

/// [`translation_needs_resync`] 的本体（公开：单测与不走 Tauri 的调用方直接调它）。
pub fn translation_needs_resync_with(
    conn: &rusqlite::Connection,
    paper_id: i64,
    full_text: &str,
) -> Result<bool, String> {
    let segments = crate::llm::segment::split_into_segments(full_text);
    crate::translate::resync_plan(conn, paper_id, &segments).map(|plan| plan.needs_resync())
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
    run_retry_translation_segment(&state, paper_id, segment_index).await
}

/// [`retry_translation_segment`] 的本体（公开：不走 Tauri 的本地联调桥直接调它）。
pub async fn run_retry_translation_segment(
    app: &AppState,
    paper_id: i64,
    segment_index: i64,
) -> Result<crate::translate::TranslationSegment, crate::llm::LlmError> {
    let (segments, endpoint) = {
        let conn = app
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
        // 这里还拿着锁：配置只能顺着同一个连接读。
        let provider = active_provider_with(&conn)?;
        (segments, crate::llm::Endpoint::from(&provider))
    };

    crate::translate::translate_one(&endpoint, &segments, segment_index as usize, true)
        .await
        .and_then(|translated| {
            let conn = app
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

/// 某篇文献的全部备注（按页、创建顺序）。
#[tauri::command]
pub fn list_notes(
    state: State<'_, AppState>,
    paper_id: i64,
) -> Result<Vec<crate::note::NoteRecord>, String> {
    let conn = state.db.lock().expect("db lock");
    crate::note::list(&conn, paper_id)
}

/// 在页面上插入一条备注（位置是相对页面宽高的比例，缩放不错位）。
#[tauri::command]
pub fn create_note(
    state: State<'_, AppState>,
    paper_id: i64,
    input: crate::note::NoteInput,
) -> Result<crate::note::NoteRecord, String> {
    let conn = state.db.lock().expect("db lock");
    crate::note::create(&conn, paper_id, &input)
}

/// 编辑一条备注：文本、颜色或位置，只改给出的字段。
#[tauri::command]
pub fn update_note(
    state: State<'_, AppState>,
    id: i64,
    input: crate::note::NoteUpdateInput,
) -> Result<crate::note::NoteRecord, String> {
    let conn = state.db.lock().expect("db lock");
    crate::note::update(&conn, id, &input)
}

/// 删除一条备注。
#[tauri::command]
pub fn delete_note(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    crate::note::remove(&conn, id)
}

/// 书签标题的中文名（五期 P5B2/D2）：`outline_zh` 缓存里已有的直接给，没有的整篇一次
/// 批量调用译出来再存。返回「标题 → 中文名」，键是传进来的标题原样；没有译名的标题不在表里。
/// 没有启用中的模型配置时报错，调用方（阅读器的书签栏）就只显示英文。
#[tauri::command]
pub async fn translate_outline_titles(
    app: State<'_, AppState>,
    titles: Vec<String>,
) -> Result<std::collections::BTreeMap<String, String>, crate::llm::LlmError> {
    run_translate_outline_titles(&app, titles).await
}

/// [`translate_outline_titles`] 的本体（公开：不走 Tauri 的本地联调桥直接调它）。
pub async fn run_translate_outline_titles(
    app: &AppState,
    titles: Vec<String>,
) -> Result<std::collections::BTreeMap<String, String>, crate::llm::LlmError> {
    let endpoint = active_endpoint(app)?;
    crate::outline_zh::translate_titles(&app.db, &endpoint, titles)
        .await
        .map_err(crate::llm::LlmError::api)
}

// ---------- 独立的文字底色（三期 R4/T2 建表、T5 接 UI） ----------

/// 某篇文献的全部底色（按页、选区顺序）。
#[tauri::command]
pub fn list_highlights(
    state: State<'_, AppState>,
    paper_id: i64,
) -> Result<Vec<crate::highlight::HighlightRecord>, String> {
    let conn = state.db.lock().expect("db lock");
    crate::highlight::list(&conn, paper_id)
}

/// 给一段选区上底色（选区偏移与文字锚备注同一口径：该页文本层的字符偏移）。
#[tauri::command]
pub fn create_highlight(
    state: State<'_, AppState>,
    paper_id: i64,
    input: crate::highlight::HighlightInput,
) -> Result<crate::highlight::HighlightRecord, String> {
    let conn = state.db.lock().expect("db lock");
    crate::highlight::create(&conn, paper_id, &input)
}

/// 已着色的选区改色（右键菜单再选一色）。
#[tauri::command]
pub fn set_highlight_color(
    state: State<'_, AppState>,
    id: i64,
    color: String,
) -> Result<crate::highlight::HighlightRecord, String> {
    let conn = state.db.lock().expect("db lock");
    crate::highlight::set_color(&conn, id, &color)
}

/// 清除一条底色。
#[tauri::command]
pub fn delete_highlight(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    crate::highlight::remove(&conn, id)
}

/// 首页带附件发送时给目录起名（三期 R4/T2）：用当前使用中的模型把提示词归纳成
/// 不超过 10 个汉字的目录名，一次便宜调用。起名失败不拦流程——调用方拿到空串就
/// 用兜底名（「新建目录」），界面上的确认框本来就允许改。
#[tauri::command]
pub async fn suggest_collection_name(
    state: State<'_, AppState>,
    prompt: String,
) -> Result<String, String> {
    run_suggest_collection_name(&state, &prompt).await
}

/// [`suggest_collection_name`] 的本体（公开：联调桥与测试不走 Tauri 命令层）。
pub async fn run_suggest_collection_name(app: &AppState, prompt: &str) -> Result<String, String> {
    let provider = active_provider(app).map_err(|e| e.to_string())?;
    // 提示词太长就只取开头：起名不需要全文，长文反而把便宜调用变贵。
    let head: String = prompt.chars().take(600).collect();
    let messages = [
        crate::llm::ChatMessage::system(
            "你是文献管理软件的目录命名助手。根据用户的研究意图起一个中文目录名。\
             规则：不超过 10 个汉字；不要标点、引号、序号或解释；只输出目录名本身。",
        ),
        crate::llm::ChatMessage::user(head),
    ];
    let options = crate::llm::ChatOptions {
        temperature: Some(0.2),
        disable_thinking: true,
        max_tokens: Some(48),
        ..translation_options()
    };
    let outcome =
        crate::llm::chat_once(&crate::llm::Endpoint::from(&provider), &messages, &options)
            .await
            .map_err(|e| e.to_string())?;
    Ok(crate::collection::sanitize_collection_name(
        &outcome.content,
    ))
}

// ---------- 二期前置改造：页级文本缓存（D1）与 FTS 检索（D2） ----------

/// 打开文献时前端按页回传 pdf.js 抽取的文本，落进 paper_pages 缓存。
/// 同页内容指纹没变的直接跳过；返回写了几页、跳了几页。
#[tauri::command]
pub fn save_page_texts(
    state: State<'_, AppState>,
    paper_id: i64,
    pages: Vec<crate::paper::pages::PageTextInput>,
) -> Result<crate::paper::pages::SaveOutcome, String> {
    let outcome = {
        let conn = state.db.lock().expect("db lock");
        let outcome = crate::paper::pages::save_page_texts(&conn, paper_id, &pages)?;
        // 页缓存有了着落（打开文献回传 / 前端补齐）：还没有队列位的自动入队。
        if outcome.written > 0 {
            let _ = crate::brain::queue::enqueue_missing(&conn);
        }
        outcome
    };
    state.brain.wake();
    Ok(outcome)
}

/// 按文献 + 页码范围（含两端）取缓存的页文本。
#[tauri::command]
pub fn get_page_texts(
    state: State<'_, AppState>,
    paper_id: i64,
    from_page: i64,
    to_page: i64,
) -> Result<Vec<crate::paper::pages::PageTextRecord>, String> {
    let conn = state.db.lock().expect("db lock");
    crate::paper::pages::page_texts_in_range(&conn, paper_id, from_page, to_page)
}

/// 手动批量补齐「从未打开过的文献」的页文本（Rust 侧 pdf-extract 抽取）。
/// 不自动跑：由调用方（设置入口 / 阶段 D 的接线）决定什么时候触发。
#[tauri::command]
pub fn backfill_page_texts(
    state: State<'_, AppState>,
    limit: Option<i64>,
) -> Result<crate::paper::pages::BackfillReport, String> {
    let report = {
        let conn = state.db.lock().expect("db lock");
        let root = crate::storage::prepare_library(&conn, &state.default_library_root)
            .map_err(|e| e.to_string())?;
        let report = crate::paper::pages::backfill_page_texts(&conn, &root, limit)?;
        // 批量补齐让更多文献有了页缓存：补进队列。
        if report.filled > 0 {
            let _ = crate::brain::queue::enqueue_missing(&conn);
        }
        report
    };
    state.brain.wake();
    Ok(report)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MineruParseOutcome {
    pub pages: Vec<crate::mineru::MineruPage>,
    pub cache: crate::paper::pages::SaveOutcome,
    pub elapsed_ms: u128,
    pub source: &'static str,
}

/// 用内置 MinerU basic ONNX 抽取整篇 PDF，并写入 paper_pages 结果缓存。
#[tauri::command]
pub async fn mineru_parse_paper(
    state: State<'_, AppState>,
    paper_id: i64,
) -> Result<MineruParseOutcome, String> {
    let pdf_path = {
        let conn = state.db.lock().expect("db lock");
        let root = crate::storage::prepare_library(&conn, &state.default_library_root)
            .map_err(|e| e.to_string())?;
        crate::paper::read::paper_file_path(&conn, &root, paper_id)?
    };
    let started = Instant::now();
    let pages = state.mineru.parse(&pdf_path).await?;
    if pages.is_empty() {
        return Err("MinerU 未返回页文本".to_string());
    }
    let cache = {
        let conn = state.db.lock().expect("db lock");
        let cache = crate::paper::pages::save_page_texts(&conn, paper_id, &pages)?;
        if cache.written > 0 {
            let _ = crate::brain::queue::enqueue_missing(&conn);
        }
        cache
    };
    state.brain.wake();
    Ok(MineruParseOutcome {
        pages,
        cache,
        elapsed_ms: started.elapsed().as_millis(),
        source: "mineru-basic-onnx",
    })
}

#[tauri::command]
pub async fn mineru_runtime_status(state: State<'_, AppState>) -> Result<String, String> {
    Ok(state.mineru.status().await.to_string())
}

#[tauri::command]
pub async fn stop_mineru_runtime(state: State<'_, AppState>) -> Result<(), String> {
    state.mineru.shutdown().await;
    Ok(())
}

/// 全文检索（标题 / 作者 / 期刊 / 备注 / 笔记文本；中英文关键词都行）。
/// 新增命令，不接现有任何界面——接线留给阶段 D。
#[tauri::command]
pub fn fts_search(
    state: State<'_, AppState>,
    query: String,
    limit: Option<i64>,
) -> Result<Vec<crate::search::SearchHit>, String> {
    let conn = state.db.lock().expect("db lock");
    crate::search::search(&conn, &query, limit.unwrap_or(crate::search::DEFAULT_LIMIT))
}

// ── 四期 M1「科研大脑」：抽取队列与图谱查询 ───────────────────────────────

/// 抽取产线总览（设置页「科研大脑」区与 M3 全库视图的数据源）。
#[tauri::command]
pub fn kg_brain_status(
    state: State<'_, AppState>,
) -> Result<crate::brain::query::BrainStatus, String> {
    let conn = state.db.lock().expect("db lock");
    crate::brain::query::brain_status(&conn)
}

/// 自动抽取新文献的总开关（缺省关，v0.4.7：知识图谱默认不自动抽取，只剩手动「立即抽取」）。
/// 打开时顺手把有页缓存、还没进过队列的篇补进队列（四期 M1 的后台产线从这一刻起接着做）。
#[tauri::command]
pub fn kg_set_brain_auto(state: State<'_, AppState>, enabled: bool) -> Result<(), String> {
    {
        let conn = state.db.lock().expect("db lock");
        crate::settings::set_setting(
            &conn,
            crate::brain::queue::SETTING_AUTO_EXTRACT,
            if enabled { "on" } else { "off" },
        )?;
        if enabled {
            let _ = crate::brain::queue::enqueue_missing(&conn);
        }
    }
    state.brain.wake();
    Ok(())
}

/// 暂停 / 继续抽取队列。暂停不打断正在抽的那篇，之后不认领新篇。
#[tauri::command]
pub fn kg_set_brain_queue_paused(state: State<'_, AppState>, paused: bool) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    crate::settings::set_setting(
        &conn,
        crate::brain::queue::SETTING_QUEUE_PAUSED,
        if paused { "on" } else { "off" },
    )?;
    state.brain.wake();
    Ok(())
}

/// 失败的篇全部置回待抽（设置页「失败重抽全部」）。返回重排的篇数。
#[tauri::command]
pub fn kg_retry_failed_extractions(state: State<'_, AppState>) -> Result<usize, String> {
    let count = {
        let conn = state.db.lock().expect("db lock");
        crate::brain::queue::retry_failed(&conn)?
    };
    state.brain.wake();
    Ok(count)
}

/// 手动「立即抽取本文」（v0.4.7 的「开始抽取」）：入队（排到自动篇前面）并唤醒 worker；
/// 脉络那一侧还没有要点的节一并标成手动节（「自动生成要点」关着时也给这一篇生成）。
/// 内容未变时由批次指纹短路，不重复花钱。
#[tauri::command]
pub fn kg_extract_paper_now(state: State<'_, AppState>, paper_id: i64) -> Result<(), String> {
    {
        let conn = state.db.lock().expect("db lock");
        crate::brain::queue::extract_now(&conn, paper_id)?;
    }
    state.brain.wake();
    Ok(())
}

/// 一篇文献的子图（M2「知识」标签页的数据源）。
#[tauri::command]
pub fn kg_paper_subgraph(
    state: State<'_, AppState>,
    paper_id: i64,
) -> Result<crate::brain::Subgraph, String> {
    let conn = state.db.lock().expect("db lock");
    crate::brain::paper_subgraph(&conn, paper_id)
}

/// M2「知识」标签页：这篇的抽取状态（未抽取 / 排队 / 抽取中进度 / 完成 / 失败）。
#[tauri::command]
pub fn kg_paper_extraction(
    state: State<'_, AppState>,
    paper_id: i64,
) -> Result<crate::brain::edit::PaperExtraction, String> {
    let conn = state.db.lock().expect("db lock");
    crate::brain::edit::paper_extraction(&conn, paper_id)
}

/// M2：就地编辑一条三元组（主/谓/宾写回 M1 表并重算归一）。
#[tauri::command]
pub fn kg_update_triple(
    state: State<'_, AppState>,
    relation_id: i64,
    subject: String,
    predicate: String,
    object: String,
) -> Result<crate::brain::edit::TripleEditOutcome, String> {
    let conn = state.db.lock().expect("db lock");
    crate::brain::edit::update_triple(
        &conn,
        relation_id,
        &crate::brain::edit::TripleEdit {
            subject,
            predicate,
            object,
        },
    )
}

/// M2：删除一条三元组（前端先二次确认）。
#[tauri::command]
pub fn kg_delete_triple(state: State<'_, AppState>, relation_id: i64) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    crate::brain::edit::delete_triple(&conn, relation_id)
}

/// M2：强制重抽本文（顶掉当前内容指纹的完整批次并手动入队置顶）；脉络里还没有要点的节
/// 一并标成手动节（v0.4.7）。
#[tauri::command]
pub fn kg_reextract_paper(state: State<'_, AppState>, paper_id: i64) -> Result<(), String> {
    {
        let conn = state.db.lock().expect("db lock");
        crate::brain::queue::reextract_now(&conn, paper_id)?;
    }
    state.brain.wake();
    Ok(())
}

/// 五期 UX1/G3：开 / 关译名回填（存量实体的中文译名，走当前供应商）。
/// 后台 worker 一批一批翻；关 = 暂停，正在翻的那批跑完才停（与抽取队列同一口径）。
/// 幂等（已有译名不覆盖），随时可续。进度走 `kg_brain_status`。
#[tauri::command]
pub fn kg_set_brain_backfill_zh(state: State<'_, AppState>, on: bool) -> Result<(), String> {
    {
        let conn = state.db.lock().expect("db lock");
        crate::brain::zh::set_backfill_on(&conn, on)?;
    }
    state.brain.wake();
    Ok(())
}

/// 全库合并图（M3 软件级 3D 视图的数据源）。`max_nodes` 缺省 2000，超出按度数裁剪。
#[tauri::command]
pub fn kg_library_graph(
    state: State<'_, AppState>,
    max_nodes: Option<usize>,
) -> Result<crate::brain::query::LibraryGraph, String> {
    let conn = state.db.lock().expect("db lock");
    crate::brain::query::library_graph(&conn, max_nodes.unwrap_or(2000))
}

// ── 五期 E-2：脉络页每一节的内容 ─────────────────────────────────────────

/// 这一篇的分段范围（与抽取产线同一段号口径）：每段落在哪一页、在页文本里的起止偏移。
/// 脉络页把关系归到节里用（F1）。页缓存还没有时返回空。
#[tauri::command]
pub fn kg_segment_spans(
    state: State<'_, AppState>,
    paper_id: i64,
) -> Result<Vec<crate::brain::extract::SegmentSpan>, String> {
    let conn = state.db.lock().expect("db lock");
    let pages = crate::paper::pages::page_texts_in_range(&conn, paper_id, 1, 1_000_000)?;
    Ok(crate::brain::extract::segment_spans(
        &pages,
        crate::brain::extract::SEGMENT_TARGET_CHARS,
    ))
}

/// 脉络页要点（F3）：前端打开文献时报这一篇的节目录和每节的输入指纹。
/// 缺输入的节由回执里的 `missingInput` 告诉前端补送（[`outline_digest_put_inputs`]）。
#[tauri::command]
pub fn outline_digest_sync(
    state: State<'_, AppState>,
    paper_id: i64,
    items: Vec<crate::brain::digest::DigestItem>,
    current_key: Option<String>,
) -> Result<crate::brain::digest::SyncReport, String> {
    let report = {
        let conn = state.db.lock().expect("db lock");
        crate::brain::digest::sync(&conn, paper_id, &items, current_key.as_deref())?
    };
    state.brain.wake();
    Ok(report)
}

/// 脉络页要点（F3）：补送节的输入（这一节正文的编号段落），后台 worker 一节一节地生成。
#[tauri::command]
pub fn outline_digest_put_inputs(
    state: State<'_, AppState>,
    paper_id: i64,
    inputs: Vec<crate::brain::digest::DigestInput>,
) -> Result<usize, String> {
    let sent = {
        let conn = state.db.lock().expect("db lock");
        crate::brain::digest::put_inputs(&conn, paper_id, &inputs)?
    };
    state.brain.wake();
    Ok(sent)
}

/// 脉络页要点（F3）：这一篇各节此刻的状态（按目录顺序）。
#[tauri::command]
pub fn outline_digest_status(
    state: State<'_, AppState>,
    paper_id: i64,
) -> Result<crate::brain::digest::DigestStatus, String> {
    let conn = state.db.lock().expect("db lock");
    crate::brain::digest::status(&conn, paper_id)
}

/// 脉络页要点（F3）：读者对失败的节点了「重试」。
#[tauri::command]
pub fn outline_digest_retry(
    state: State<'_, AppState>,
    paper_id: i64,
    key: String,
) -> Result<(), String> {
    {
        let conn = state.db.lock().expect("db lock");
        crate::brain::digest::retry(&conn, paper_id, &key)?;
    }
    state.brain.wake();
    Ok(())
}

/// 脉络页要点（F3）：当前所在的节换了，它（如果还在排队）排到最前面。
#[tauri::command]
pub fn outline_digest_focus(
    state: State<'_, AppState>,
    paper_id: i64,
    key: String,
) -> Result<(), String> {
    let conn = state.db.lock().expect("db lock");
    crate::brain::digest::focus(&conn, paper_id, &key)
}

/// 「自动生成要点」开关（五期 E-2/F6）：脉络页每一节的小结与要点要不要在后台自动生成。
/// 缺省关（v0.4.7）：关 = 后台只认领读者点过的篇 / 节（「立即抽取」、某一节「重试」），
/// 正在生成的那一节跑完才停；已有的要点照常显示。
#[tauri::command]
pub fn kg_set_brain_auto_digest(state: State<'_, AppState>, on: bool) -> Result<(), String> {
    {
        let conn = state.db.lock().expect("db lock");
        crate::settings::set_setting(
            &conn,
            crate::brain::digest::SETTING_AUTO_DIGEST,
            if on { "on" } else { "off" },
        )?;
    }
    state.brain.wake();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::mock::{MockServer, RecordedRequest, Scripted};
    use std::sync::Arc;
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    /// 每个命令最多等这么久。命令卡住（典型原因：拿着数据库锁又去加锁）时，
    /// 测试要在有限时间内失败，而不是跟着一起挂死。
    const LIMIT: Duration = Duration::from_secs(20);

    /// mock 的应答：流式请求先回一段思考、再分两块回正文；非流式请求回一段完整正文。
    fn reply(request: &RecordedRequest) -> Scripted {
        if request.body.contains("\"stream\":true") {
            Scripted::sse(
                200,
                [
                    "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"想一想\"},\"finish_reason\":null}]}\n\n",
                    "data: {\"choices\":[{\"delta\":{\"content\":\"文献\"},\"finish_reason\":null}]}\n\n",
                    "data: {\"choices\":[{\"delta\":{\"content\":\"阅读\"},\"finish_reason\":null}]}\n\n",
                    "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                    "data: [DONE]\n\n",
                ],
            )
        } else {
            Scripted::json(
                200,
                "{\"choices\":[{\"message\":{\"role\":\"assistant\",\"content\":\"译文\"},\"finish_reason\":\"stop\"}]}",
            )
        }
    }

    /// 最小可用的应用状态：库里有 1 篇文献，使用中的配置指向 mock 服务（本地引擎类型）。
    /// 返回 `(状态, mock, 临时目录)`——目录要活到测试结束。
    fn app_with_mock() -> (Arc<AppState>, MockServer, tempfile::TempDir) {
        app_with_provider("splash")
    }

    /// 同 [`app_with_mock`]，服务商类型可指定（关思考的请求写法跟着类型走）。
    fn app_with_provider(provider_type: &str) -> (Arc<AppState>, MockServer, tempfile::TempDir) {
        app_with_server(provider_type, reply)
    }

    /// 同 [`app_with_provider`]，mock 的应答脚本可指定（按请求内容给不同的译文）。
    fn app_with_server(
        provider_type: &str,
        handler: impl Fn(&RecordedRequest) -> Scripted + Send + Sync + 'static,
    ) -> (Arc<AppState>, MockServer, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = Connection::open(dir.path().join("t.db")).expect("open");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        conn.execute_batch(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (1, 'p', 'papers/a.pdf', 'h', 1);",
        )
        .expect("seed paper");
        let server = MockServer::start(handler);
        let saved = crate::provider::save_provider(
            &conn,
            None,
            &crate::provider::ProviderInput {
                name: "mock".into(),
                provider_type: provider_type.into(),
                base_url: server.base_url.clone(),
                api_key: Some(String::new()),
                model: "m".into(),
                context_window: None,
                max_output_tokens: None,
            },
        )
        .expect("save provider");
        crate::provider::set_active_provider(&conn, saved.id).expect("activate");
        let db = std::sync::Arc::new(Db::new(conn));
        let app = AppState {
            brain: crate::brain::queue::QueueService::new(std::sync::Arc::clone(&db)),
            db,
            default_library_root: dir.path().join("library"),
            agent: crate::agent::AgentService::offline(),
            ui: std::sync::Arc::new(crate::bridge::UiContext::new()),
            perms: std::sync::Arc::new(crate::bridge::PermissionHub::new()),
            tool_bridge: None,
            mineru: std::sync::Arc::new(crate::mineru::Runtime::new(
                dir.path().join("mineru"),
                dir.path().join("mineru-data"),
                dir.path().join("mineru.log"),
            )),
            translations: std::sync::Arc::new(crate::translate::TranslationCancels::default()),
        };
        (Arc::new(app), server, dir)
    }

    /// 走 Agent 直连后端发一条消息（会话先建好），返回这一轮的权威结果。
    fn send_direct(app: &Arc<AppState>, session_id: i64) -> crate::agent::backend::TurnOutcome {
        let app = Arc::clone(app);
        run("agent_send(direct)", move || {
            tauri::async_runtime::block_on(run_agent_send(
                &app,
                session_id,
                "这篇文章讲什么？".into(),
                1,
                "当前页文本".into(),
                None,
                Some("direct".into()),
                None,
                |_| {},
            ))
        })
        .expect("send ok")
    }

    /// 三期 R5-A/A3：只发图片不写字也算一条消息；图片不合法时命令直接报错（文案给读者看）。
    #[test]
    fn sending_rejects_empty_and_invalid_images_before_any_turn() {
        let (app, server, _dir) = app_with_mock();
        let session = paper_session(&app);
        let send = |content: &str, images: Option<Vec<crate::chat::ChatImage>>| {
            let app = Arc::clone(&app);
            let content = content.to_string();
            run("agent_send(images)", move || {
                tauri::async_runtime::block_on(run_agent_send(
                    &app,
                    session,
                    content,
                    1,
                    String::new(),
                    None,
                    None,
                    images,
                    |_| {},
                ))
            })
        };
        // 什么都没有：与从前一样报「消息内容为空」。
        let error = send("   ", None).expect_err("空消息");
        assert_eq!(error.message, "消息内容为空。");
        // 图片不合法：校验在任何一轮开始之前就报出来（这时 mock 服务一个请求都不该收到）。
        let bad = vec![crate::chat::ChatImage {
            mime_type: "image/heic".into(),
            data: "AAAA".into(),
        }];
        let error = send("看这张图", Some(bad)).expect_err("格式不支持");
        assert!(error.message.contains("格式不支持"), "{}", error.message);
        assert!(
            server.requests().is_empty(),
            "校验在任何一轮开始之前：不该有请求发出去"
        );
    }

    /// 给库里的 1 号文献建一个会话，返回会话 id（全新库里恒为 1）。
    fn paper_session(app: &Arc<AppState>) -> i64 {
        let conn = app.db.lock().expect("lock");
        crate::chat::create_session(&conn, "paper", Some(1), "会话一", None, None)
            .expect("session")
            .id
    }

    /// 在独立线程里跑一个 async 命令本体，限时等它返回。
    fn run<T: Send + 'static>(what: &str, body: impl FnOnce() -> T + Send + 'static) -> T {
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let _ = tx.send(body());
        });
        match rx.recv_timeout(LIMIT) {
            Ok(value) => value,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                panic!("{what} 在 {LIMIT:?} 内没有返回：多半是拿着数据库锁又去加锁")
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                panic!("{what} 的线程异常结束（panic 信息见上方输出）")
            }
        }
    }

    /// 把命令推来的流式事件记下来（命令在别的线程里跑，所以走共享句柄）。
    fn recorder() -> (
        Arc<std::sync::Mutex<Vec<String>>>,
        impl FnMut(crate::llm::StreamEvent),
    ) {
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        (seen, move |event| {
            sink.lock().expect("seen lock").push(format!("{event:?}"))
        })
    }

    #[test]
    fn chat_commands_reach_the_model_and_come_back() {
        let (app, server, _dir) = app_with_mock();

        // 流式对话：正文与思考是两种事件，结果里也分开。
        let (seen, record) = recorder();
        let outcome = {
            let app = Arc::clone(&app);
            run("chat_stream", move || {
                tauri::async_runtime::block_on(run_chat_stream(
                    &app,
                    vec![crate::llm::ChatMessage::user("你好")],
                    record,
                ))
            })
        }
        .expect("chat_stream ok");
        assert_eq!(outcome.content, "文献阅读");
        assert_eq!(outcome.reasoning, "想一想");
        assert_eq!(
            *seen.lock().expect("seen"),
            [
                "Reasoning { content: \"想一想\" }",
                "Delta { content: \"文献\" }",
                "Delta { content: \"阅读\" }",
                "Done { finish_reason: Some(\"stop\") }",
            ]
        );

        // 走 Agent 直连后端发消息（一期 send_chat_message 已由它接管）：回答完成后
        // user / assistant 两条落库，历史挂在会话上。
        let session = paper_session(&app);
        let outcome = send_direct(&app, session);
        assert_eq!(outcome.content, "文献阅读");
        {
            let conn = app.db.lock().expect("lock");
            let rows = crate::chat::list_messages(&conn, 1).expect("history");
            let roles = rows.iter().map(|m| m.role.as_str()).collect::<Vec<_>>();
            assert_eq!(roles, ["user", "assistant"]);
            assert_eq!(rows[0].content, "这篇文章讲什么？");
            assert_eq!(rows[1].content, "文献阅读");
            assert_eq!(rows[1].reasoning, "想一想");
        }

        // 划选翻译：只返回译文，不写会话。
        let outcome = {
            let app = Arc::clone(&app);
            run("translate_selection", move || {
                tauri::async_runtime::block_on(run_translate_selection(
                    &app,
                    "Selected text".into(),
                    |_| {},
                ))
            })
        }
        .expect("translate_selection ok");
        assert_eq!(outcome.content, "文献阅读");
        {
            let conn = app.db.lock().expect("lock");
            let count = crate::chat::list_messages(&conn, 1).expect("history");
            assert_eq!(count.len(), 2, "划选翻译不进会话历史");
        }

        // 预热：只发一个最多出 1 个 token 的请求。
        let before = server.requests().len();
        {
            let app = Arc::clone(&app);
            run("warm_model", move || {
                tauri::async_runtime::block_on(run_warm_model(&app))
            })
        }
        .expect("warm_model ok");
        let requests = server.requests();
        assert_eq!(requests.len(), before + 1);
        assert_eq!(requests[before].json()["max_tokens"], 1);
    }

    /// 对话默认保留思考（R0/F3 移除了「快速回答」开关）：请求里不带任何关思考的参数。
    #[test]
    fn chat_requests_carry_no_thinking_switch() {
        let (app, server, _dir) = app_with_mock();
        let session = paper_session(&app);

        assert_eq!(send_direct(&app, session).reasoning, "想一想");

        let requests = server.requests();
        assert_eq!(requests.len(), 1);
        // 默认：请求里没有任何关思考的参数，思考过程照常回来。
        assert!(requests[0].json().get("chat_template_kwargs").is_none());
        assert!(requests[0].json().get("reasoning_effort").is_none());
        assert!(requests[0].json().get("thinking").is_none());
    }

    /// T7.3：云端配置下翻译按那一家认的写法关思考。
    ///（M5 时翻译的关思考只对 Splash 发，云端一律不发。）
    #[test]
    fn cloud_providers_get_their_own_thinking_switch_for_translation() {
        let (app, server, _dir) = app_with_provider("deepseek");
        {
            let app = Arc::clone(&app);
            run("translate_selection", move || {
                tauri::async_runtime::block_on(run_translate_selection(
                    &app,
                    "Selected text".into(),
                    |_| {},
                ))
            })
        }
        .expect("translate_selection ok");

        let requests = server.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(
            requests[0].json()["thinking"],
            serde_json::json!({ "type": "disabled" }),
            "翻译按 DeepSeek 的写法关思考"
        );
        assert!(requests[0].json().get("chat_template_kwargs").is_none());
    }

    #[test]
    fn warm_model_only_reaches_splash() {
        // 云端按 token 计费：不预热，一个请求都不发。
        let (app, server, _dir) = app_with_provider("custom");
        {
            let app = Arc::clone(&app);
            run("warm_model", move || {
                tauri::async_runtime::block_on(run_warm_model(&app))
            })
        }
        .expect("warm_model ok");
        assert!(server.requests().is_empty());
    }

    /// 整篇翻译推来的一次进度。
    #[derive(Debug, Clone, PartialEq, Eq)]
    struct Mark {
        done: usize,
        total: usize,
        index: i64,
        started: bool,
        ok: bool,
    }

    #[test]
    fn paper_translation_commands_reach_the_model_and_come_back() {
        let (app, server, _dir) = app_with_mock();
        let full_text = "第一段。\n\n第二段。";

        let translate = |full_text: &'static str, overwrite: bool| {
            let app = Arc::clone(&app);
            let marks = Arc::new(std::sync::Mutex::new(Vec::new()));
            let sink = Arc::clone(&marks);
            let segments = run("translate_paper", move || {
                tauri::async_runtime::block_on(run_translate_paper(
                    &app,
                    1,
                    full_text.to_string(),
                    overwrite,
                    |event| {
                        sink.lock().expect("marks lock").push(Mark {
                            done: event.done,
                            total: event.total,
                            index: event.segment_index,
                            started: event.started,
                            ok: event.ok,
                        });
                    },
                ))
            })
            .expect("translate_paper ok");
            let marks = marks.lock().expect("marks lock").clone();
            (segments, marks)
        };

        let (segments, marks) = translate(full_text, false);
        assert_eq!(segments.len(), 2);
        assert!(
            segments
                .iter()
                .all(|s| s.status == "done" && s.translated_text == "译文"),
            "{segments:?}"
        );
        // 开场一次（不对应任何段）。
        assert_eq!(
            marks[0],
            Mark {
                done: 0,
                total: 2,
                index: -1,
                started: false,
                ok: true
            }
        );
        // 紧接着是「开始」事件：并发度 2，两段一开场就都派出去了（按段序），
        // 界面据此把这两段标成「翻译中」。
        assert_eq!(
            &marks[1..3],
            &[
                Mark {
                    done: 0,
                    total: 2,
                    index: 0,
                    started: true,
                    ok: true
                },
                Mark {
                    done: 0,
                    total: 2,
                    index: 1,
                    started: true,
                    ok: true
                },
            ],
            "{marks:?}"
        );
        // 之后每段完成一次，done 数到 total；两段并发，谁先完成不保证。
        let later = &marks[3..];
        assert_eq!(later.len(), 2, "{marks:?}");
        assert_eq!(later.iter().map(|m| m.done).collect::<Vec<_>>(), [1, 2]);
        let mut indices = later.iter().map(|m| m.index).collect::<Vec<_>>();
        indices.sort_unstable();
        assert_eq!(indices, [0, 1]);
        assert!(later.iter().all(|m| !m.started && m.ok), "{later:?}");
        assert_eq!(server.requests().len(), 2);

        // 单段重译：只发这一段的请求，结果写回缓存。
        let segment = {
            let app = Arc::clone(&app);
            run("retry_translation_segment", move || {
                tauri::async_runtime::block_on(run_retry_translation_segment(&app, 1, 1))
            })
        }
        .expect("retry ok");
        assert_eq!(segment.segment_index, 1);
        assert_eq!(segment.translated_text, "译文");
        assert_eq!(server.requests().len(), 3);

        // 同样的全文再跑一次：全部命中缓存，一个请求都不发。
        // 返回的和库里现存的逐行比。不和上面读出来的 `segments` 比：单段重译会把那一段的
        // updated_at 刷新，而它只有秒级精度——用例刚好跨过秒的边界时两边就差一秒（偶发变红）。
        let stored = {
            let conn = app.db.lock().expect("db lock");
            crate::translate::list_segments(&conn, 1).expect("list_segments")
        };
        let (cached, marks) = translate(full_text, false);
        assert_eq!(cached, stored);
        assert!(marks.is_empty(), "没有待译段就不该有进度事件：{marks:?}");
        assert_eq!(server.requests().len(), 3);

        // 重新翻译：旧译文作废，同样的两段重新发给模型并覆盖缓存。
        let (retranslated, marks) = translate(full_text, true);
        assert_eq!(retranslated.len(), 2);
        assert!(retranslated.iter().all(|s| s.status == "done"));
        assert_eq!(
            marks.first(),
            Some(&Mark {
                done: 0,
                total: 2,
                index: -1,
                started: false,
                ok: true
            })
        );
        assert_eq!(marks.len(), 5, "{marks:?}");
        assert_eq!(server.requests().len(), 5);
    }

    #[test]
    fn failed_paper_translation_does_not_advance_the_done_progress() {
        let (app, server, _dir) = app_with_server("splash", |request| {
            if request.body.contains("第 2 段") {
                Scripted::json(500, r#"{"error":{"message":"boom"}}"#)
            } else {
                Scripted::json(
                    200,
                    r#"{"choices":[{"message":{"role":"assistant","content":"译文"},"finish_reason":"stop"}]}"#,
                )
            }
        });
        let full_text = "一段。\n\n二段。\n\n三段。";
        let marks = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = Arc::clone(&marks);
        let segments = run("translate_paper failure progress", move || {
            tauri::async_runtime::block_on(run_translate_paper(
                &app,
                1,
                full_text.to_string(),
                false,
                |event| {
                    sink.lock().expect("marks lock").push(Mark {
                        done: event.done,
                        total: event.total,
                        index: event.segment_index,
                        started: event.started,
                        ok: event.ok,
                    });
                },
            ))
        })
        .expect("translate_paper ok");

        let marks = marks.lock().expect("marks lock").clone();
        let completed: Vec<Mark> = marks
            .iter()
            .filter(|mark| !mark.started && mark.index >= 0)
            .cloned()
            .collect();
        assert_eq!(
            segments
                .iter()
                .map(|segment| segment.status.as_str())
                .collect::<Vec<_>>(),
            ["done", "failed", "done"]
        );
        assert_eq!(
            completed
                .last()
                .map(|mark| (mark.done, mark.total))
                .expect("completion events"),
            (2, 3)
        );
        assert!(
            completed.iter().all(|mark| mark.done <= 2),
            "failed segment advanced progress: {completed:?}"
        );
        assert_eq!(server.requests().len(), 3);
    }

    #[test]
    fn empty_paper_translation_is_failed_progress_not_done() {
        let (app, server, _dir) = app_with_server("splash", |_| {
            Scripted::json(
                200,
                r#"{"choices":[{"message":{"role":"assistant","content":""},"finish_reason":"stop"}]}"#,
            )
        });
        let full_text = "一段。\n\n二段。\n\n三段。";
        let marks = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = Arc::clone(&marks);
        let segments = run("translate_paper empty progress", move || {
            tauri::async_runtime::block_on(run_translate_paper(
                &app,
                1,
                full_text.to_string(),
                false,
                |event| {
                    sink.lock().expect("marks lock").push(Mark {
                        done: event.done,
                        total: event.total,
                        index: event.segment_index,
                        started: event.started,
                        ok: event.ok,
                    });
                },
            ))
        })
        .expect("translate_paper ok");

        let marks = marks.lock().expect("marks lock").clone();
        let completed: Vec<Mark> = marks
            .iter()
            .filter(|mark| !mark.started && mark.index >= 0)
            .cloned()
            .collect();
        assert_eq!(
            segments
                .iter()
                .map(|segment| segment.status.as_str())
                .collect::<Vec<_>>(),
            ["failed", "failed", "failed"]
        );
        assert_eq!(
            completed
                .last()
                .map(|mark| (mark.done, mark.total))
                .expect("completion events"),
            (0, 3)
        );
        assert!(
            completed.iter().all(|mark| !mark.ok),
            "empty translation was reported as successful: {completed:?}"
        );
        assert_eq!(server.requests().len(), 3);
    }

    /// v0.4.6/#8：翻译中点「取消」——在飞的请求掐掉、后面排着的段不再发，已译完的段留在缓存里。
    #[test]
    fn cancelling_a_running_paper_translation_keeps_the_finished_segments() {
        let (app, server, _dir) = app_with_server("splash", |_| Scripted {
            delay_before: std::time::Duration::from_millis(60),
            ..Scripted::json(
                200,
                r#"{"choices":[{"message":{"role":"assistant","content":"译文"},"finish_reason":"stop"}]}"#,
            )
        });
        let full_text = "一段。\n\n二段。\n\n三段。\n\n四段。\n\n五段。\n\n六段。";
        let token = app.translations.begin(1);
        let cancelling = Arc::clone(&app);
        let running = Arc::clone(&app);
        let running_token = Arc::clone(&token);
        let segments = run("translate_paper cancel", move || {
            tauri::async_runtime::block_on(run_translate_paper_cancellable(
                &running,
                1,
                full_text.to_string(),
                false,
                Arc::clone(&running_token),
                move |event| {
                    // 第一段译完落库之后喊停：这一段要留下，后面的不再派。
                    if !event.started && event.ok && event.segment_index >= 0 {
                        assert!(cancelling.translations.cancel(1));
                    }
                },
            ))
        })
        .expect("cancelled translation is not an error");
        app.translations.finish(1, &token);

        assert_eq!(segments.len(), 6);
        let done = segments
            .iter()
            .filter(|segment| segment.status == "done")
            .count();
        assert!(done >= 1, "{segments:?}");
        assert!(done < 6, "取消后不该把六段都译完：{segments:?}");
        assert!(
            server.requests().len() < 6,
            "后面排着的段不该再发请求：{}",
            server.requests().len()
        );
        // 取消不是失败：这一轮的段落缓存原样返回，界面上照常读得到已译的段。
        assert!(segments.iter().all(|segment| segment.status != "failed"));
    }

    /// 收尾复查（P5B2/C1）：下一段的译文开头把上一段又译了一遍的，把下一段单独重译一次。
    #[test]
    fn leaked_translation_is_retranslated_once_after_the_paper_finishes() {
        /// 第 1 段的译文；第 2 段第一次把它又译了一遍，收尾重译后才干净。
        const HEAD: &str = "表 4：三个基准上的";
        const LEAKY: &str = "表 4：三个基准上的准确率，最优模型在各列加粗。";
        const CLEAN: &str = "最优模型在各列加粗。";
        let (app, server, _dir) = app_with_server("splash", |request| {
            let body = request.json();
            let prompt = body["messages"][1]["content"].as_str().unwrap_or_default();
            let content = if prompt.contains("又译了一遍") {
                CLEAN
            } else if prompt.contains("第 1 段") {
                HEAD
            } else {
                LEAKY
            };
            Scripted::json(
                200,
                &serde_json::json!({
                    "choices": [{
                        "message": { "role": "assistant", "content": content },
                        "finish_reason": "stop"
                    }]
                })
                .to_string(),
            )
        });
        // 图表题后面小写起头的半句接不上段（图表题不算句子）：两段各成一段送译。
        let full_text = "Table 4: Accuracy on the three benchmarks\n\nwith the best model shown in bold for each column of the table.";
        let translate = |full_text: &'static str| {
            let app = Arc::clone(&app);
            let events = Arc::new(std::sync::Mutex::new(Vec::new()));
            let sink = Arc::clone(&events);
            let segments = run("translate_paper", move || {
                tauri::async_runtime::block_on(run_translate_paper(
                    &app,
                    1,
                    full_text.to_string(),
                    false,
                    |event| {
                        sink.lock().expect("events lock").push((
                            event.segment_index,
                            event.done,
                            event.total,
                            event.translated,
                        ));
                    },
                ))
            })
            .expect("translate_paper ok");
            (segments, events.lock().expect("events lock").clone())
        };

        let (segments, events) = translate(full_text);
        assert_eq!(segments.len(), 2);
        assert_eq!(segments[0].translated_text, HEAD);
        assert_eq!(segments[1].translated_text, CLEAN, "{segments:?}");
        // 两段各一次；收尾复查认出重复，把第 2 段又译了一次——就这三次。
        assert_eq!(server.requests().len(), 3);
        // 复查的结果照常报进度：落在第 2 段上，done 不超额。
        let last = events.last().expect("progress events");
        assert_eq!(last.0, 1);
        assert_eq!((last.1, last.2), (2, 2));
        assert_eq!(last.3.as_deref(), Some(CLEAN));

        // 全是缓存的旧译文不动：把库里那一段改回重复的样子再跑一遍，一个请求都不发
        // （每次打开都为同一对重复重译，是花不完的钱）。
        {
            let conn = app.db.lock().expect("db lock");
            crate::translate::save_translation(&conn, 1, 1, LEAKY, "m").expect("save");
        }
        let (_, events) = translate(full_text);
        assert!(events.is_empty(), "{events:?}");
        assert_eq!(server.requests().len(), 3);
    }

    /// 打开译文时的对账（P5B2/C1）：切段规则改了之后，译完的旧缓存按现在的切法对不上，要报出来；
    /// 只读、不写库；对得上、没译完、没有缓存都不报。
    #[test]
    fn resync_check_is_read_only_and_flags_a_stale_cache() {
        let (app, server, _dir) = app_with_mock();
        let check = |full_text: &str, paper_id: i64| {
            let conn = app.db.lock().expect("db lock");
            translation_needs_resync_with(&conn, paper_id, full_text).expect("resync check")
        };
        let stored = |paper_id: i64| {
            let conn = app.db.lock().expect("db lock");
            crate::translate::list_segments(&conn, paper_id)
                .expect("list")
                .into_iter()
                .map(|s| (s.source_text, s.translated_text, s.status))
                .collect::<Vec<_>>()
        };
        // 旧缓存：跨页断开的两截各成一段（接段之前的切法），都译完了。
        let halves = "Graph-based RAGs: Several Graph-based ap-\n\nproaches provide factual grounding to LLMs.";
        {
            let conn = app.db.lock().expect("db lock");
            conn.execute_batch(
                "INSERT INTO translations(paper_id, segment_index, source_hash, source_text, translated_text, status, model)
                 VALUES (1, 0, 'a', 'Graph-based RAGs: Several Graph-based ap-', '基于图的 RAG：若干基于图的方', 'done', 'm'),
                        (1, 1, 'b', 'proaches provide factual grounding to LLMs.', '若干基于图的方法提供了事实依据。', 'done', 'm');",
            )
            .expect("seed stale cache");
        }
        let before = stored(1);
        assert!(check(halves, 1), "两截现在并成一段：缓存全译完了却对不上");
        assert_eq!(stored(1), before, "对账不写库");

        // 对得上：缓存就是按现在的切法存的。
        let whole = "First closed sentence.\n\nSecond closed sentence.";
        {
            let conn = app.db.lock().expect("db lock");
            conn.execute_batch("DELETE FROM translations WHERE paper_id = 1")
                .expect("clear");
            conn.execute_batch(
                "INSERT INTO translations(paper_id, segment_index, source_hash, source_text, translated_text, status, model)
                 VALUES (1, 0, 'c', 'First closed sentence.', '第一句。', 'done', 'm'),
                        (1, 1, 'd', 'Second closed sentence.', '第二句。', 'done', 'm');",
            )
            .expect("seed fresh cache");
        }
        assert!(!check(whole, 1));

        // 没译完的那段本来就会让翻译按钮亮起来、走正常流程：不用对账来催。
        {
            let conn = app.db.lock().expect("db lock");
            crate::translate::set_status(&conn, 1, 1, "failed").expect("fail");
        }
        assert!(!check(halves, 1), "缓存里有没译完的段");
        assert!(!check(halves, 2), "还没有缓存");

        // 报了之后照常跑整篇翻译：只有并出来的那一段要译。
        {
            let conn = app.db.lock().expect("db lock");
            conn.execute_batch("DELETE FROM translations WHERE paper_id = 1")
                .expect("clear");
            conn.execute_batch(
                "INSERT INTO translations(paper_id, segment_index, source_hash, source_text, translated_text, status, model)
                 VALUES (1, 0, 'a', 'Graph-based RAGs: Several Graph-based ap-', '基于图的 RAG：若干基于图的方', 'done', 'm'),
                        (1, 1, 'b', 'proaches provide factual grounding to LLMs.', '若干基于图的方法提供了事实依据。', 'done', 'm');",
            )
            .expect("seed stale cache again");
        }
        let segments = {
            let app = Arc::clone(&app);
            run("translate_paper", move || {
                tauri::async_runtime::block_on(run_translate_paper(
                    &app,
                    1,
                    halves.to_string(),
                    false,
                    |_| {},
                ))
            })
        }
        .expect("translate_paper ok");
        assert_eq!(segments.len(), 1, "{segments:?}");
        assert_eq!(segments[0].status, "done");
        assert_eq!(server.requests().len(), 1);
    }
}
