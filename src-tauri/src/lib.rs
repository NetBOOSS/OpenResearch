pub mod agent;
pub mod chat;
pub mod collection;
pub mod commands;
pub mod db;
pub mod llm;
pub mod note;
pub mod paper;
pub mod provider;
pub mod search;
pub mod settings;
pub mod sidecar;
pub mod storage;
pub mod translate;

use commands::AppState;
use db::Db;
use tauri::Manager;

/// sidecar 可执行的位置：优先环境变量，其次是主程序同目录（tauri 把 externalBin
/// 拷到那里），再退到 target/<profile>/（cargo run --example 的联调桥用）。
pub fn sidecar_binary_path() -> std::path::PathBuf {
    if let Ok(path) = std::env::var("PAPER_READER_SIDECAR") {
        return std::path::PathBuf::from(path);
    }
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        candidates.push(dir.join("pi-agent"));
        // target/<profile>/examples/<name> → target/<profile>/pi-agent
        candidates.push(dir.join("..").join("pi-agent"));
        // dev 时 tauri 把产物拷到 target/<profile>/；主程序也在那里，上面第一条已覆盖。
    }
    for candidate in &candidates {
        if candidate.is_file() {
            return candidate.clone();
        }
    }
    candidates.pop().unwrap_or_else(|| std::path::PathBuf::from("pi-agent"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // 应用数据目录：<app_data_dir>/library.db + 默认库根 <app_data_dir>/library
            let app_data = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("无法定位应用数据目录：{e}"))?;
            std::fs::create_dir_all(&app_data).map_err(|e| format!("创建应用数据目录失败：{e}"))?;

            let conn = db::open(&app_data.join("library.db"))
                .map_err(|e| format!("打开数据库失败：{e}"))?;
            db::migrations::run_migrations(&conn)
                .map_err(|e| format!("执行数据库迁移失败：{e}"))?;

            let logs = app_data.join("logs");
            let _ = std::fs::create_dir_all(&logs);
            let agent = agent::AgentService::with_workspace(
                sidecar::Supervisor::new(sidecar_binary_path(), logs.join("sidecar.log")),
                // 可选外接的 Claude CLI 用的空的固定工作目录（二期 C5）。
                app_data.join("agent-workspace"),
            );

            app.manage(AppState {
                db: Db::new(conn),
                default_library_root: app_data.join("library"),
                agent: std::sync::Arc::clone(&agent),
            });

            // 预热（设计 4.5）：面板没打开也把 sidecar 拉起来；失败不致命
            // （状态栏显示，轮次自动降级直连）。顺带把 Claude CLI 探测一遍。
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let state = handle.state::<AppState>();
                state.agent.warm_up(&state.db).await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::import_pdfs,
            commands::list_papers,
            commands::update_paper,
            commands::delete_paper,
            commands::move_paper,
            commands::read_paper,
            commands::update_reading_progress,
            commands::get_setting,
            commands::set_setting,
            commands::list_model_providers,
            commands::save_model_provider,
            commands::set_active_model_provider,
            commands::delete_model_provider,
            commands::default_provider_base_url,
            commands::chat_stream,
            commands::list_models,
            commands::test_model_provider_connection,
            commands::list_chat_sessions,
            commands::create_chat_session,
            commands::rename_chat_session,
            commands::delete_chat_session,
            commands::set_chat_session_backend,
            commands::list_chat_messages,
            commands::clear_chat,
            commands::agent_send,
            commands::agent_cancel,
            commands::agent_backend_status,
            commands::claude_cli_redetect,
            commands::translate_selection,
            commands::warm_model,
            commands::translate_paper,
            commands::get_paper_translation,
            commands::retry_translation_segment,
            commands::list_collections,
            commands::create_collection,
            commands::rename_collection,
            commands::delete_collection_preview,
            commands::delete_collection,
            commands::list_notes,
            commands::create_note,
            commands::update_note,
            commands::delete_note,
            commands::save_page_texts,
            commands::get_page_texts,
            commands::backfill_page_texts,
            commands::fts_search
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event
                && let Some(state) = app.try_state::<AppState>()
            {
                tauri::async_runtime::block_on(state.agent.shutdown());
            }
        });
}
