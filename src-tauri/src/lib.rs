pub mod agent;
pub mod brain;
pub mod bridge;
pub mod chat;
pub mod collection;
pub mod commands;
pub mod db;
pub mod highlight;
pub mod llm;
pub mod mineru;
pub mod note;
pub mod outline_zh;
pub mod paper;
pub mod provider;
pub mod research_skills;
pub mod search;
pub mod settings;
pub mod sidecar;
pub mod storage;
pub mod translate;
pub mod updater_log;

use commands::AppState;
use db::Db;
use tauri::Manager;

fn sidecar_binary_name_for(platform: &str) -> &'static str {
    if platform == "windows" {
        "pi-agent.exe"
    } else {
        "pi-agent"
    }
}

fn sidecar_binary_name() -> &'static str {
    sidecar_binary_name_for(std::env::consts::OS)
}

fn sidecar_candidates_for(exe: &std::path::Path, platform: &str) -> Vec<std::path::PathBuf> {
    let mut candidates = Vec::new();
    if let Some(dir) = exe.parent() {
        let binary_name = sidecar_binary_name_for(platform);
        candidates.push(dir.join(binary_name));
        // target/<profile>/examples/<name> → target/<profile>/pi-agent[.exe]
        candidates.push(dir.join("..").join(binary_name));
        // dev 时 tauri 把产物拷到 target/<profile>/；主程序也在那里，上面第一条已覆盖。
    }
    candidates
}

fn sidecar_candidates(exe: &std::path::Path) -> Vec<std::path::PathBuf> {
    sidecar_candidates_for(exe, std::env::consts::OS)
}

/// sidecar 可执行的位置：优先环境变量，其次是主程序同目录（tauri 把 externalBin
/// 拷到那里），再退到 target/<profile>/（cargo run --example 的联调桥用）。
pub fn sidecar_binary_path() -> std::path::PathBuf {
    if let Ok(path) = std::env::var("PAPER_READER_SIDECAR") {
        return std::path::PathBuf::from(path);
    }
    let mut candidates = std::env::current_exe()
        .map(|exe| sidecar_candidates(&exe))
        .unwrap_or_default();
    for candidate in &candidates {
        if candidate.is_file() {
            return candidate.clone();
        }
    }
    candidates
        .pop()
        .unwrap_or_else(|| std::path::PathBuf::from(sidecar_binary_name()))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // 应用内更新（三期 R2/T3）：清单地址与验签公钥在 tauri.conf.json 的 plugins.updater。
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            // 应用数据目录：<app_data_dir>/library.db + 默认库根 <app_data_dir>/library
            let app_data = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("无法定位应用数据目录：{e}"))?;
            std::fs::create_dir_all(&app_data).map_err(|e| format!("创建应用数据目录失败：{e}"))?;

            // identifier 换成规范反向域名后（三期 R3/T2），应用数据目录跟着换了位置：
            // 老数据不搬过来，owner 的库就成了空库。新目录还空着、旧目录有库时搬一次。
            if storage::migrate_legacy_app_data(&app_data) {
                eprintln!(
                    "已把旧 identifier 目录（{}）里的应用数据搬到 {}",
                    storage::LEGACY_APP_DATA_DIRNAME,
                    app_data.display()
                );
            }

            let conn = db::open(&app_data.join(storage::LIBRARY_DB_FILENAME))
                .map_err(|e| format!("打开数据库失败：{e}"))?;
            db::migrations::run_migrations(&conn)
                .map_err(|e| format!("执行数据库迁移失败：{e}"))?;

            let logs = app_data.join("logs");
            let _ = std::fs::create_dir_all(&logs);
            let agent = agent::AgentService::new(sidecar::Supervisor::new(
                sidecar_binary_path(),
                logs.join("sidecar.log"),
            ));
            let resource_dir = app
                .path()
                .resource_dir()
                .map_err(|e| format!("无法定位应用资源目录：{e}"))?;
            agent.set_skill_root(Some(resource_dir.join("resources").join("ars")));
            let mineru = std::sync::Arc::new(mineru::Runtime::new(
                resource_dir.join("resources").join("mineru"),
                app_data.join("mineru"),
                logs.join("mineru.log"),
            ));
            // 工具桥（二期 D3）：sidecar 经它调主应用的工具（R2/T1 起它是唯一的消费方）。
            // 起失败不致命（Agent 退化为没有工具），但要在状态里看得到。
            let shared_db = std::sync::Arc::new(Db::new(conn));
            let ui = std::sync::Arc::new(bridge::UiContext::new());
            let perms = std::sync::Arc::new(bridge::PermissionHub::new());
            let default_library_root = app_data.join("library");
            let tool_bridge = bridge::Bridge::start(
                &app_data,
                default_library_root.clone(),
                std::sync::Arc::clone(&shared_db),
                std::sync::Arc::clone(&ui),
                std::sync::Arc::clone(&perms),
            )
            .inspect_err(|error| eprintln!("工具桥起不来（Agent 退化为没有工具）：{error}"))
            .ok();
            if let Some(bridge) = &tool_bridge {
                // turn 消息要引用运行时文件（通道地址 + 一次性令牌）。
                agent.set_bridge_runtime(Some(bridge.runtime_path().to_path_buf()));
            }

            // 科研大脑抽取队列（四期 M1）：启动恢复 + 补齐入队（只在「自动抽取」打开时补；
            // v0.4.7 起缺省关，读者点「立即抽取」的篇才跑），然后后台逐篇跑。
            // worker 只在读写库的瞬间拿锁，等模型响应时不占着。
            {
                let conn = shared_db.lock().map_err(|e| e.to_string())?;
                let enqueued = brain::queue::enqueue_missing(&conn).unwrap_or(0);
                let stale = brain::queue::reset_stale_running(&conn);
                if enqueued + stale > 0 {
                    eprintln!("科研大脑队列：补齐入队 {enqueued} 篇，恢复中断 {stale} 篇");
                }
            }
            let brain = brain::queue::QueueService::new(std::sync::Arc::clone(&shared_db));
            let mineru = std::sync::Arc::clone(&mineru);

            app.manage(AppState {
                db: shared_db,
                default_library_root,
                ui,
                perms,
                agent: std::sync::Arc::clone(&agent),
                tool_bridge,
                brain,
                mineru,
                translations: std::sync::Arc::new(translate::TranslationCancels::default()),
            });

            // 预热（设计 4.5）：面板没打开也把 sidecar 拉起来；失败不致命
            //（状态栏显示，轮次自动走备用通道）。
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let state = handle.state::<AppState>();
                state.agent.warm_up().await;
            });
            // 抽取队列的 worker：应用活着就跑（暂停/开关在设置里，worker 每篇之间检查）。
            let worker = app.state::<AppState>().brain.clone();
            tauri::async_runtime::spawn(async move {
                worker.run().await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::import_pdfs,
            commands::list_papers,
            commands::papers_missing_page_texts,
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
            commands::set_chat_session_permission,
            commands::delete_chat_session,
            commands::list_chat_messages,
            commands::clear_chat,
            commands::agent_send,
            commands::agent_cancel,
            commands::agent_backend_status,
            commands::list_research_skills,
            commands::read_image_file,
            commands::translate_selection,
            commands::warm_model,
            commands::translate_paper,
            commands::cancel_translate_paper,
            commands::get_paper_translation,
            commands::translation_needs_resync,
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
            commands::translate_outline_titles,
            commands::list_highlights,
            commands::create_highlight,
            commands::set_highlight_color,
            commands::delete_highlight,
            commands::suggest_collection_name,
            commands::save_page_texts,
            commands::get_page_texts,
            commands::backfill_page_texts,
            commands::mineru_parse_paper,
            commands::mineru_runtime_status,
            commands::stop_mineru_runtime,
            commands::fts_search,
            commands::kg_brain_status,
            commands::kg_set_brain_auto,
            commands::kg_set_brain_queue_paused,
            commands::kg_retry_failed_extractions,
            commands::kg_extract_paper_now,
            commands::kg_paper_subgraph,
            commands::kg_library_graph,
            commands::kg_paper_extraction,
            commands::kg_update_triple,
            commands::kg_delete_triple,
            commands::kg_reextract_paper,
            commands::kg_set_brain_backfill_zh,
            commands::kg_segment_spans,
            commands::outline_digest_sync,
            commands::outline_digest_put_inputs,
            commands::outline_digest_status,
            commands::outline_digest_retry,
            commands::outline_digest_focus,
            commands::kg_set_brain_auto_digest,
            commands::update_ui_context,
            commands::pending_permissions,
            commands::answer_permission,
            commands::is_debug_build,
            commands::relaunch_app,
            commands::record_updater_event,
            commands::read_updater_log
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event
                && let Some(state) = app.try_state::<AppState>()
            {
                // 工具桥的运行时文件与 socket 随应用退出删掉（设计 5.1）。
                if let Some(bridge) = state.tool_bridge.as_ref() {
                    bridge.shutdown();
                }
                tauri::async_runtime::block_on(state.agent.shutdown());
                tauri::async_runtime::block_on(state.mineru.shutdown());
            }
        });
}

#[cfg(test)]
mod tests {
    use super::sidecar_candidates_for;
    use std::path::{Path, PathBuf};

    #[test]
    fn windows_sidecar_candidates_use_exe() {
        let exe = Path::new("C:/apps/OpenResearch/OpenResearch.exe");
        let candidates = sidecar_candidates_for(exe, "windows");
        assert_eq!(
            candidates,
            vec![
                PathBuf::from("C:/apps/OpenResearch/pi-agent.exe"),
                PathBuf::from("C:/apps/OpenResearch/../pi-agent.exe"),
            ]
        );
    }
}
