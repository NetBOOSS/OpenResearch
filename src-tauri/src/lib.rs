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

            app.manage(AppState {
                db: Db::new(conn),
                default_library_root: app_data.join("library"),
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
            commands::list_chat_messages,
            commands::clear_chat,
            commands::send_chat_message,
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
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
