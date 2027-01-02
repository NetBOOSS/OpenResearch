//! 本地联调桥（验收取证用，不是应用的一部分）。
//!
//! 让前端不经 Tauri 也能调到**真正的命令本体**：前端照常 `invoke`，仓库根目录的垫片页
//! `smoke-bridge.html` 把调用转成 `POST /invoke {cmd, args}` 发到这里；这里直接调
//! `commands::run_*`（async 命令的本体），同步命令则照 `commands.rs` 里的一行本体去调库函数，
//! 流式事件按 Tauri `Channel` 的约定逐条推回。
//!
//! 用途：拿不到可见窗口时（例如会话锁屏——WebView 页面是 hidden，不渲染，定时器被挂起），
//! 在普通浏览器里把整条界面链路跑一遍：真实的 Rust 逻辑、真实的模型服务、真实的前端。
//! 不覆盖的只有 Tauri 自己那层 IPC 传输（参数名映射、`Channel` 的原生通道、窗口与事件插件）。
//!
//! 数据库是临时目录里的一份新库，进程退出即消失——不碰用户的应用数据库。要模拟「退出应用再
//! 打开」（对话历史、翻译缓存都还在），用第 4 个参数指定一个自己的目录来复用上一次的库；
//! 别把它指向真实应用的数据目录。
//!
//! 用法：
//! 1. `cd src-tauri && cargo run --example m5_ui_bridge -- [监听端口] [模型服务 BaseURL] [模型名] [数据库目录]`
//!    （省略端口时是 18002，垫片页里写死的也是它）
//! 2. `pnpm dev`，在浏览器里打开 `http://localhost:1420/smoke-bridge.html`
//!
//! 模型服务可以是同目录的假上游（`fake_upstream.py`，OpenAI 兼容、不联网）。三期 R4 收尾轮起，
//! `src/__tests__/overflow/` 里的用例设了 `PAPER_READER_BRIDGE` 就改走这座桥：自己起 Vite 和
//! Chrome、把每个关键视图点一遍、量溢出、截图——不用再手点垫片页。
//!
//! 取证用的调试命令（`debug_*`）：`debug_seed_keyed_providers` 按 Key 文件（默认 `../api_key.md`，
//! 格式同 m4_provider_check）给三家云端各存一份配置——页面上拿真实 Key 测连接，Key 不经页面
//! （见 [`debug_seed_keyed_providers`]）。
//!
//! 五期 E-2（P5E2/F5）起脉络页每一节的小结与要点由后台 worker 生成；桥例默认不跑 worker，设了
//! 环境变量 `PAPER_READER_BRIDGE_DIGEST` 才起一个只做要点的循环（见 `main`）。

use std::collections::VecDeque;
use std::future::Future;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};

use paper_reader_lib::agent;
use paper_reader_lib::agent::backend::AgentEvent;
use paper_reader_lib::chat;
use paper_reader_lib::commands::{self, AppState};
use paper_reader_lib::db::Db;
use paper_reader_lib::paper::list::PaperScope;
use paper_reader_lib::provider::ProviderInput;
use paper_reader_lib::{collection, llm, provider, settings, translate};
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{Value, json};

/// 验收铺垫用的一段对话历史（`debug_seed_chat`）。
#[derive(serde::Deserialize)]
struct SeedMessage {
    role: String,
    content: String,
}

fn main() {
    let mut args = std::env::args().skip(1);
    let port: u16 = args
        .next()
        .map(|value| value.parse().expect("监听端口要是数字"))
        .unwrap_or(18002);
    let base_url = args
        .next()
        .unwrap_or_else(|| "http://127.0.0.1:18000/v1".to_string());
    let model = args.next().unwrap_or_else(|| "test-model".to_string());

    // 不给目录：全新的临时库。给了目录：打开那里的库（模拟退出应用再打开）。
    let temp = tempfile::tempdir().expect("临时目录");
    let root: PathBuf = match args.next() {
        Some(path) => {
            std::fs::create_dir_all(&path).expect("建数据库目录");
            PathBuf::from(path)
        }
        None => temp.path().to_path_buf(),
    };
    let conn = paper_reader_lib::db::open(&root.join("library.db")).expect("打开数据库");
    paper_reader_lib::db::migrations::run_migrations(&conn).expect("迁移");
    // 还没有使用中的配置（全新的库）：预置一份指向给定模型服务的配置并启用。
    if provider::get_active_provider(&conn)
        .expect("读取使用中的配置")
        .is_none()
    {
        let saved = provider::save_provider(
            &conn,
            None,
            &ProviderInput {
                name: "bridge".into(),
                provider_type: "splash".into(),
                base_url,
                api_key: Some(String::new()),
                model,
                context_window: None,
                max_output_tokens: None,
            },
        )
        .expect("预置模型配置");
        provider::set_active_provider(&conn, saved.id).expect("启用模型配置");
    }

    // 工具桥（二期 D3）：和主应用一样起在数据目录里（pi 的 sidecar 连它；R2/T1 起只服务 pi）。
    let shared_db = Arc::new(Db::new(conn));
    let ui = Arc::new(paper_reader_lib::bridge::UiContext::new());
    let perms = Arc::new(paper_reader_lib::bridge::PermissionHub::new());
    let tool_bridge = paper_reader_lib::bridge::Bridge::start(
        &root,
        root.join("library"),
        Arc::clone(&shared_db),
        Arc::clone(&ui),
        Arc::clone(&perms),
    )
    .map_err(|e| format!("起工具桥失败：{e}"))
    .expect("bridge");
    let app = Arc::new(AppState {
        // 科研大脑的队列 worker：桥例不跑抽取产线（联调用），只给命令一个可 wake 的壳。
        brain: paper_reader_lib::brain::queue::QueueService::new(Arc::clone(&shared_db)),
        db: shared_db,
        default_library_root: root.join("library"),
        perms,
        // 桥也要真 sidecar：和主应用同一个解析顺序（环境变量 → 主程序同目录 → target/）。
        agent: paper_reader_lib::agent::AgentService::new(
            paper_reader_lib::sidecar::Supervisor::new(
                paper_reader_lib::sidecar_binary_path(),
                root.join("sidecar.log"),
            ),
        ),
        ui,
        tool_bridge: Some(tool_bridge),
        mineru: Arc::new(paper_reader_lib::mineru::Runtime::new(
            root.join("resources").join("mineru"),
            root.join("mineru-data"),
            root.join("mineru.log"),
        )),
        translations: std::sync::Arc::new(paper_reader_lib::translate::TranslationCancels::default()),
    });
    app.agent.set_bridge_runtime(
        app.tool_bridge
            .as_ref()
            .map(|bridge| bridge.runtime_path().to_path_buf()),
    );
    // 和主应用的启动路径一致（lib.rs 的 setup）：面板没打开也先把 sidecar 拉起来。
    {
        let app = Arc::clone(&app);
        tauri::async_runtime::spawn(async move {
            app.agent.warm_up().await;
        });
    }
    // 五期 E-2 的取证（P5E2/F5）：脉络页的要点要有人生成。设了 PAPER_READER_BRIDGE_DIGEST 才起一个
    // **只做要点**的循环——抽取产线和译名回填照旧不跑（库是隔离副本，别让它顺手去抽别的篇）。
    // 没有活的时候每 400ms 看一眼（桥里没有可唤醒的循环可叫）。
    if std::env::var_os("PAPER_READER_BRIDGE_DIGEST").is_some() {
        let db = Arc::clone(&app.db);
        tauri::async_runtime::spawn(async move {
            // 上一次桥进程被杀在半路时留下的「正在生成」放回队列（主应用里是 worker 启动时做的）。
            if let Ok(conn) = db.lock() {
                paper_reader_lib::brain::digest::recover(&conn);
            }
            loop {
                let endpoint = {
                    let Ok(conn) = db.lock() else {
                        break;
                    };
                    provider::get_active_provider(&conn)
                        .ok()
                        .flatten()
                        .map(|provider| {
                            llm::Endpoint::from(&provider).with_thinking_style(provider::digest_thinking_style(
                                &provider.provider_type,
                            ))
                        })
                };
                let acted = match endpoint {
                    Some(endpoint) => paper_reader_lib::brain::digest::step(&db, &endpoint).await,
                    None => false,
                };
                if !acted {
                    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                }
            }
        });
    }
    let listener = TcpListener::bind(("127.0.0.1", port)).expect("监听端口");
    eprintln!(
        "bridge listening on http://127.0.0.1:{port} (db: {})",
        root.display()
    );
    // 临时目录要活到进程结束。
    let _keep = temp;
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let app = Arc::clone(&app);
        std::thread::spawn(move || {
            let _ = serve(stream, app);
        });
    }
}

/// 一次调用的应答通道：JSON 行，一行一块，边产生边推。
struct Reply<'a> {
    stream: &'a mut TcpStream,
    /// 流式事件要送到的 Channel（前端 `transformCallback` 发的编号）。
    channel: Option<u64>,
    index: u64,
}

impl Reply<'_> {
    fn line(&mut self, value: &Value) {
        // 写失败多半是页面关了：后面的写入一样会失败，不必逐次处理。
        let text = value.to_string();
        let _ = write!(self.stream, "{:x}\r\n{text}\n\r\n", text.len() + 1);
        let _ = self.stream.flush();
    }

    /// 推一条流式事件（与 Tauri `Channel::send` 的前端约定一致：`{index, message}`）。
    fn event<T: Serialize>(&mut self, message: &T) {
        let Some(channel) = self.channel else {
            return;
        };
        self.line(&json!({
            "type": "event",
            "channel": channel,
            "index": self.index,
            "message": serde_json::to_value(message).unwrap_or(Value::Null),
        }));
        self.index += 1;
    }

    /// Channel 结束（与 Tauri 一致：`{index, end: true}`）。
    fn close_channel(&mut self) {
        if let Some(channel) = self.channel {
            self.line(&json!({
                "type": "event",
                "channel": channel,
                "index": self.index,
                "end": true,
            }));
        }
    }
}

/// `__CHANNEL__:<id>` → 编号。
fn channel_of(value: &Value) -> Option<u64> {
    value.as_str()?.strip_prefix("__CHANNEL__:")?.parse().ok()
}

fn serve(mut stream: TcpStream, app: Arc<AppState>) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut request_line = String::new();
    reader.read_line(&mut request_line)?;
    let mut length = 0usize;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 || line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.trim().eq_ignore_ascii_case("content-length")
        {
            length = value.trim().parse().unwrap_or(0);
        }
    }
    let mut body = vec![0u8; length];
    reader.read_exact(&mut body)?;

    stream.write_all(
        b"HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-store\r\n\
          Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
    )?;
    let request: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let cmd = request["cmd"].as_str().unwrap_or_default().to_string();
    let args = request["args"].clone();
    let started = std::time::Instant::now();
    let mut reply = Reply {
        stream: &mut stream,
        channel: None,
        index: 0,
    };
    dispatch(&app, &cmd, &args, &mut reply);
    eprintln!(
        "{} cmd={} {}ms",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|since| since.as_secs())
            .unwrap_or_default(),
        cmd,
        started.elapsed().as_millis()
    );
    stream.write_all(b"0\r\n\r\n")?;
    stream.flush()
}

/// 调用结束时前端拿到的东西。
enum Delivered {
    /// 命令的返回值。
    Value(Value),
    /// `read_paper` 的原始字节（Tauri 里走的是不经 JSON 的原始通道）。
    Bytes(Vec<u8>),
}

fn settle<T: Serialize, E: Serialize>(result: Result<T, E>) -> Result<Delivered, Value> {
    result
        .map(|value| Delivered::Value(serde_json::to_value(value).unwrap_or(Value::Null)))
        .map_err(|error| serde_json::to_value(error).unwrap_or(Value::Null))
}

/// 被拒绝的原因与 Tauri 一致：字符串错误原样，结构化错误（LlmError）是对象。
fn finish(reply: &mut Reply<'_>, outcome: Result<Delivered, Value>) {
    reply.close_channel();
    match outcome {
        Ok(Delivered::Value(value)) => reply.line(&json!({ "type": "ok", "value": value })),
        Ok(Delivered::Bytes(bytes)) => {
            let value = serde_json::to_value(bytes).unwrap_or(Value::Null);
            reply.line(&json!({ "type": "bytes", "value": value }))
        }
        Err(error) => reply.line(&json!({ "type": "err", "error": error })),
    }
}

fn busy() -> Value {
    Value::String("数据库正忙，请稍后重试。".to_string())
}

fn reason(error: impl std::fmt::Display) -> Value {
    Value::String(error.to_string())
}

/// 桥里对更新插件（三期 R2/T3）的替身脚本，由 `debug_mock_update` 设：
/// 0 = 已是最新（`check` 返回 null）；1 = 有新版本 9.9.9；2 = 检查失败（404）。
static MOCK_UPDATE: AtomicU8 = AtomicU8::new(0);

/// 更新插件在桥里不存在。按 [`MOCK_UPDATE`] 应答 `plugin:updater|*`，好让「发现新版本 →
/// 右下角提示条 / 设置页」这条界面链路能在浏览器里走一遍；下载、安装一律拒绝（桥里没有可装的东西）。
/// 不是更新插件的调用返回 None，走原来的处理。
fn mock_updater(cmd: &str) -> Option<Result<Delivered, Value>> {
    match cmd {
        "plugin:updater|check" => Some(match MOCK_UPDATE.load(Ordering::SeqCst) {
            1 => Ok(Delivered::Value(json!({
                "rid": 0,
                "currentVersion": env!("CARGO_PKG_VERSION"),
                "version": "9.9.9",
                "date": null,
                "body": "（联调桥模拟的更新说明）这不是真实的新版本。",
                "rawJson": {}
            }))),
            2 => Err(Value::String(
                "an error occurred while checking for updates: https://github.com/NetBOOSS/paper_reader/releases/latest/download/latest.json: HTTP status client error (404 Not Found)（联调桥模拟）".to_string(),
            )),
            _ => Ok(Delivered::Value(Value::Null)),
        }),
        "plugin:updater|download" | "plugin:updater|install" | "plugin:updater|download_and_install" => {
            Some(Err(Value::String(
                "联调桥里不能真的下载、安装更新".to_string(),
            )))
        }
        _ => None,
    }
}

fn dispatch(app: &Arc<AppState>, cmd: &str, args: &Value, reply: &mut Reply<'_>) {
    if let Some(result) = mock_updater(cmd) {
        return finish(reply, result);
    }
    // 插件调用（事件监听之类）在桥里不存在：当作成功，前端才不会卡在启动流程上。
    if cmd.starts_with("plugin:") {
        return finish(reply, Ok(Delivered::Value(json!(0))));
    }
    let arg = |name: &str| args.get(name).cloned().unwrap_or(Value::Null);
    let num = |name: &str| arg(name).as_i64().unwrap_or_default();
    let text = |name: &str| arg(name).as_str().unwrap_or_default().to_string();
    // 先取好 Channel 编号：后面的闭包只管往外推事件。
    reply.channel = ["onEvent", "onProgress"]
        .iter()
        .find_map(|name| channel_of(&arg(name)));

    let outcome = match cmd {
        // ---------- M5/B7/C1：流式 / 耗时的命令本体 ----------
        "agent_send" => stream_turn(app, args, reply),
        "agent_cancel" => Ok(Delivered::Value(json!(app.agent.cancel_current()))),
        "agent_backend_status" => Ok(Delivered::Value(
            serde_json::to_value(app.agent.status()).unwrap_or(Value::Null),
        )),
        // 三期 R5-A/A3：拖进输入框的图片文件由后端读成 base64（Tauri 的拖放只给路径）。
        "read_image_file" => settle(chat::read_image_file(&text("path")).map_err(reason)),
        "translate_selection" => settle(run(commands::run_translate_selection(
            app,
            text("text"),
            |event| reply.event(&event),
        ))),
        "chat_stream" => {
            let messages =
                serde_json::from_value::<Vec<llm::ChatMessage>>(arg("messages")).map_err(reason);
            match messages {
                Ok(messages) => settle(run(commands::run_chat_stream(app, messages, |event| {
                    reply.event(&event)
                }))),
                Err(error) => Err(error),
            }
        }
        "warm_model" => settle(run(commands::run_warm_model(app))),
        // 三期 R4/T2：首页带附件发送时给目录起名（收尾轮验收 6 取证时补上）。
        "suggest_collection_name" => settle(run(commands::run_suggest_collection_name(
            app,
            &text("prompt"),
        ))),
        "translate_paper" => settle(run(commands::run_translate_paper(
            app,
            num("paperId"),
            text("fullText"),
            arg("overwrite").as_bool().unwrap_or(false),
            |progress| reply.event(&progress),
        ))),
        "retry_translation_segment" => settle(run(commands::run_retry_translation_segment(
            app,
            num("paperId"),
            num("segmentIndex"),
        ))),
        // 五期 P5B2/D2：书签标题的中文译名（缓存 + 整篇一次批量调用）。
        "translate_outline_titles" => {
            let titles = serde_json::from_value::<Vec<String>>(arg("titles")).map_err(reason);
            match titles {
                Ok(titles) => settle(run(commands::run_translate_outline_titles(app, titles))),
                Err(error) => Err(error),
            }
        }
        // `commands::list_models` 与 `commands::test_model_provider_connection`（M4 起）。那两个命令
        // 要 `State<'_, AppState>`，桥里拿不到，本体照 commands.rs 的那几行在下面再写一遍。
        // 三期 R2/T2 取证时补上：之前桥里没有，页面上点「测试」会报「不认识的命令」。
        "test_model_provider_connection" => {
            let input = serde_json::from_value::<ProviderInput>(arg("input")).map_err(reason);
            match input {
                Ok(input) => settle(run(test_model_provider_connection(
                    app,
                    input,
                    arg("providerId").as_i64(),
                ))),
                Err(error) => Err(error),
            }
        }
        "list_models" => settle(run(list_models(
            app,
            &text("baseUrl"),
            arg("apiKey").as_str(),
            arg("providerId").as_i64(),
        ))),
        // 五期 E-2 取证（P5E2/F5）：替后台 worker 把页面点了「重新抽取」的那篇抽掉（真实模型），
        // 见 [`debug_reextract_paper`]。放到异步运行时上，立刻回「已开始」：进度页面自己两秒一读。
        "debug_reextract_paper" => {
            let app = Arc::clone(app);
            let paper_id = num("paperId");
            tauri::async_runtime::spawn(async move {
                if let Err(error) = debug_reextract_paper(app, paper_id).await {
                    eprintln!("debug_reextract_paper 没跑完：{error}");
                }
            });
            Ok(Delivered::Value(json!({ "started": true, "paperId": paper_id })))
        }

        // ---------- 同步命令 ----------
        "read_paper" => {
            let result = app.db.lock().map_err(|_| busy()).and_then(|conn| {
                sync_command(app, &conn, cmd, args)
                    .and_then(|value| serde_json::from_value::<Vec<u8>>(value).map_err(reason))
            });
            result.map(Delivered::Bytes)
        }
        _ => app
            .db
            .lock()
            .map_err(|_| busy())
            .and_then(|conn| sync_command(app, &conn, cmd, args))
            .map(Delivered::Value),
    };
    finish(reply, outcome);
}

/// 跑一个 async 命令本体：每个连接一个线程，就在这个线程上等它完成。
fn run<F: Future>(task: F) -> F::Output {
    tauri::async_runtime::block_on(task)
}

/// Agent 轮次的事件队列：命令本体在异步运行时上推入，桥的连接线程取出写回页面。
type EventQueue = Arc<Mutex<VecDeque<AgentEvent>>>;

/// Agent 轮次（B7）：命令本体丢到异步运行时上跑，这个线程把事件边到边推回页面——
/// 与 Tauri 一样是流式的。别的命令用 [`run`] 就行，这里不行：推事件的回调得跨线程，
/// 而回包的 `TcpStream` 只能在当前线程写，所以两个线程各管一头。
fn stream_turn(
    app: &Arc<AppState>,
    args: &Value,
    reply: &mut Reply<'_>,
) -> Result<Delivered, Value> {
    let arg = |name: &str| args.get(name).cloned().unwrap_or(Value::Null);
    let text = |name: &str| arg(name).as_str().unwrap_or_default().to_string();
    // 先把参数取成自有值：任务要 'static，不能借着这一帧的 args。
    let (session_id, user_content, page_number, page_text, backend) = (
        arg("sessionId").as_i64().unwrap_or_default(),
        text("userContent"),
        arg("pageNumber").as_i64().unwrap_or_default(),
        text("pageText"),
        arg("backend").as_str().map(str::to_string),
    );
    // 三期 R5-A/A3：提问附的图片（前端缩好图的 base64）。形状不对就报错，不悄悄当成没带图。
    let images = match arg("images") {
        Value::Null => None,
        value => Some(serde_json::from_value::<Vec<chat::ChatImage>>(value).map_err(reason)?),
    };
    let queued: EventQueue = Arc::default();
    let sink = Arc::clone(&queued);
    let app = Arc::clone(app);
    let task = tauri::async_runtime::spawn(async move {
        commands::run_agent_send(
            &app,
            session_id,
            user_content,
            page_number,
            page_text,
            None,
            backend,
            images,
            move |event| sink.lock().expect("event queue").push_back(event),
        )
        .await
    });
    loop {
        flush_events(&queued, reply);
        if task.inner().is_finished() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(15));
    }
    flush_events(&queued, reply);
    match tauri::async_runtime::block_on(task) {
        Ok(result) => settle(result),
        Err(_) => Err(Value::String("Agent 轮次的任务异常结束".to_string())),
    }
}

fn flush_events(queued: &EventQueue, reply: &mut Reply<'_>) {
    loop {
        let next = queued.lock().expect("event queue").pop_front();
        let Some(event) = next else { break };
        reply.event(&event);
    }
}

/// 同步命令的本体，逐条照 `commands.rs`（调用方已拿着数据库锁）。
fn sync_command(
    app: &AppState,
    conn: &Connection,
    cmd: &str,
    args: &Value,
) -> Result<Value, Value> {
    let arg = |name: &str| args.get(name).cloned().unwrap_or(Value::Null);
    let num = |name: &str| arg(name).as_i64().unwrap_or_default();
    let text = |name: &str| arg(name).as_str().unwrap_or_default().to_string();
    let library_root = || {
        paper_reader_lib::storage::prepare_library(conn, &app.default_library_root).map_err(reason)
    };
    match cmd {
        "list_papers" => {
            let scope = serde_json::from_value::<PaperScope>(arg("scope")).map_err(reason)?;
            json_of(paper_reader_lib::paper::list::list_papers_by_scope(
                conn, &scope,
            ))
        }
        // 二期 E0：前端隐藏渲染的正文补齐任务挑活。
        "papers_missing_page_texts" => json_of(
            paper_reader_lib::paper::list::papers_missing_page_texts(conn, arg("limit").as_i64()),
        ),
        // 二期 E2/E3/E5：工具的确认通道（前端轮询 pending，弹框后用 answer 送回）。
        "pending_permissions" => Ok(json!(
            app.perms
                .pending()
                .into_iter()
                .map(|request| serde_json::to_value(request).unwrap_or(Value::Null))
                .collect::<Vec<_>>()
        )),
        // 二期 E7 的「外部 Agent 接入」信息命令在三期 R2/T1 退役（bridge.runtime 只服务 pi）。
        "answer_permission" => {
            let answer = if arg("granted").as_bool().unwrap_or(false) {
                paper_reader_lib::bridge::PermissionAnswer::Granted { text: text("text") }
            } else {
                paper_reader_lib::bridge::PermissionAnswer::Denied {
                    reason: match arg("text").as_str() {
                        Some(reason) if !reason.is_empty() => reason.to_string(),
                        _ => "读者取消了这次请求".to_string(),
                    },
                }
            };
            json_of(Ok::<_, String>(app.perms.answer(num("requestId"), answer)))
        }
        "import_pdfs" => {
            let paths = serde_json::from_value::<Vec<String>>(arg("paths")).map_err(reason)?;
            let root = library_root()?;
            let outcomes = paths
                .iter()
                .map(|path| {
                    paper_reader_lib::paper::import::import_pdf(
                        conn,
                        &root,
                        Path::new(path),
                        arg("targetCollection").as_i64(),
                    )
                })
                .collect::<Vec<_>>();
            json_of(Ok::<_, String>(outcomes))
        }
        "delete_paper" => {
            let root = library_root()?;
            json_of(paper_reader_lib::paper::list::delete_paper_record(
                conn,
                num("id"),
                &root,
            ))
        }
        "read_paper" => {
            let root = library_root()?;
            json_of(paper_reader_lib::paper::read::read_paper_bytes(
                conn,
                &root,
                num("paperId"),
            ))
        }
        "update_reading_progress" => {
            json_of(paper_reader_lib::paper::progress::update_reading_progress(
                conn,
                num("paperId"),
                num("currentPage"),
            ))
        }
        "update_paper" => json_of(paper_reader_lib::paper::edit::update_paper_record(
            conn,
            num("id"),
            &text("title"),
            &text("authors"),
            arg("year").as_i64(),
            &text("journal"),
            &text("remarks"),
        )),
        "move_paper" => json_of(paper_reader_lib::paper::r#move::move_paper_record(
            conn,
            num("paperId"),
            arg("targetCollection").as_i64(),
        )),
        // 目录树的增删改（M7 F2 起在桥里也能走通整条界面链路）。
        "create_collection" => json_of(collection::create_collection(
            conn,
            arg("parentId").as_i64(),
            &text("name"),
        )),
        "rename_collection" => json_of(collection::rename_collection(
            conn,
            num("id"),
            &text("name"),
        )),
        "delete_collection_preview" => json_of(collection::delete_preview(conn, num("id"))),
        "delete_collection" => {
            let root = library_root()?;
            json_of(collection::delete_collection(conn, num("id"), &root))
        }
        "list_collections" => json_of(collection::list_collections(conn)),
        // ---------- C1：会话（逐条照 commands.rs 的本体） ----------
        "list_chat_sessions" => json_of(chat::list_sessions(conn, arg("paperId").as_i64())),
        "create_chat_session" => {
            let kind = text("kind");
            let session = chat::create_session(
                conn,
                &kind,
                arg("paperId").as_i64(),
                &text("title"),
                arg("scope").as_str(),
                arg("collectionId").as_i64(),
            );
            let session = session.and_then(|session| match text("backend") {
                backend if backend.is_empty() => Ok(session),
                backend => {
                    chat::set_session_backend(conn, session.id, &backend)?;
                    chat::get_session(conn, session.id).ok_or_else(|| "新建后读取失败".to_string())
                }
            });
            json_of(session)
        }
        "rename_chat_session" => {
            json_of(chat::rename_session(conn, num("sessionId"), &text("title")))
        }
        // 三期 R5-A/A4：与 `commands::set_chat_session_permission` 一致（不给 = 跟默认档）。
        "set_chat_session_permission" => json_of(
            chat::permission_arg(arg("permission").as_str())
                .and_then(|level| chat::set_session_permission(conn, num("sessionId"), level)),
        ),
        "delete_chat_session" => {
            let session_id = num("sessionId");
            agent::store::clear_compaction(conn, &agent::session_ref(session_id));
            json_of(chat::delete_session(conn, session_id))
        }
        "set_chat_session_backend" => json_of(chat::set_session_backend(
            conn,
            num("sessionId"),
            &text("backend"),
        )),
        "list_chat_messages" => json_of(chat::list_messages(conn, num("sessionId"))),
        // 与 `commands::clear_chat` 一致：压缩状态一并清掉（B4）。
        "clear_chat" => {
            let session_id = num("sessionId");
            chat::clear_messages(conn, session_id)
                .map_err(reason)
                .map(|_| {
                    agent::store::clear_compaction(conn, &agent::session_ref(session_id));
                })
                .map(|_| Value::Null)
        }
        // ---------- 验收铺垫（二期 B8）：种一篇文献、种一段对话历史、看压缩状态 ----------
        // 只在这个联调桥里有。写库必须走应用自己的连接：FTS 触发器用到应用注册的分词函数，
        // 用 sqlite3 命令行插不进去。缺省还是《Attention Is All You Need》；给了 title / fileHash
        // 就按给的种（二期 D 的桥实测要第二篇文献：file_hash 唯一，同一条种不进两行）。
        "debug_seed_paper" => {
            let given_or = |name: &str, default: &str| {
                let given = text(name);
                if given.is_empty() {
                    default.to_string()
                } else {
                    given
                }
            };
            let file_hash = given_or("fileHash", "p2b-attention");
            let file_path = if file_hash == "p2b-attention" {
                "papers/attention.pdf".to_string()
            } else {
                format!("papers/{file_hash}.pdf")
            };
            conn.execute(
                "INSERT OR IGNORE INTO papers(id, title, file_path, file_hash, file_size, authors, year, journal)
                 VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, ?7)",
                [
                    num("id").to_string(),
                    given_or("title", "Attention Is All You Need"),
                    file_path,
                    file_hash,
                    given_or("authors", "Vaswani et al."),
                    arg("year").as_i64().unwrap_or(2017).to_string(),
                    given_or("journal", "NeurIPS"),
                ],
            )
            .map_err(reason)
            .map(|_| Value::Null)
        }
        // 新建一个会话（给了 paperId 是文献会话，没给是工作台会话）并种入消息，返回这个会话。
        // 给了 backend 就把它标成那个后端答的（见 [`debug_seed_chat`]）。
        "debug_seed_chat" => {
            let paper_id = arg("paperId").as_i64();
            let messages =
                serde_json::from_value::<Vec<SeedMessage>>(arg("messages")).map_err(reason)?;
            let backend = text("backend");
            let model = text("model");
            let agent_session_id = text("agentSessionId");
            let label = if backend.is_empty() {
                None
            } else {
                Some((backend.as_str(), model.as_str(), agent_session_id.as_str()))
            };
            debug_seed_chat(conn, paper_id, &text("title"), &messages, label)
        }
        "debug_agent_state" => {
            let state = agent::store::load_compaction(conn, &agent::session_ref(num("sessionId")));
            Ok(serde_json::to_value(state).unwrap_or(Value::Null))
        }
        "get_paper_translation" => json_of(translate::list_segments(conn, num("paperId"))),
        // 打开译文时的对账（P5B2/C1）：命令本体要 `State<'_, AppState>`，桥里拿不到，调它的本体。
        "translation_needs_resync" => json_of(commands::translation_needs_resync_with(
            conn,
            num("paperId"),
            &text("fullText"),
        )),
        "get_setting" => json_of(settings::get_setting(conn, &text("key"))),
        "set_setting" => json_of(settings::set_setting(conn, &text("key"), &text("value"))),
        // ---------- 二期 D：界面状态上报与工具桥审计 ----------
        "update_ui_context" => {
            let paper_id = arg("paperId").as_i64();
            let page = num("page");
            let selection = arg("selection").as_str().map(str::to_string);
            Ok(serde_json::to_value(app.ui.update(
                paper_id,
                page,
                selection.as_deref().unwrap_or(""),
            ))
            .unwrap_or(Value::Null))
        }
        "debug_bridge_audit" => json_of(paper_reader_lib::bridge::list_audit(conn, num("limit"))),
        // 拿着数据库锁睡一会儿（验收用：模拟「别的命令正占着库」，实测工具桥这头的
        // 15 秒上限——外部进程用 BEGIN EXCLUSIVE 占库时，SQLite 自己会先报 locked，走不到
        // 那个上限）。只在这个联调桥里有。
        "debug_hold_db_lock" => {
            let ms = num("ms").clamp(0, 120_000) as u64;
            std::thread::sleep(std::time::Duration::from_millis(ms));
            Ok(json!(ms))
        }
        // 模拟应用退出（和 lib.rs 的 RunEvent::Exit 做的一样）：停工具桥——删掉运行时文件
        // 与 socket 文件——收掉 sidecar 常驻进程，然后退出。只在这个联调桥里有。
        "debug_shutdown" => {
            if let Some(bridge) = app.tool_bridge.as_ref() {
                bridge.shutdown();
            }
            tauri::async_runtime::block_on(app.agent.shutdown());
            std::process::exit(0);
        }
        "list_model_providers" => json_of(provider::list_providers(conn)),
        "save_model_provider" => {
            let input = serde_json::from_value::<ProviderInput>(arg("input")).map_err(reason)?;
            let saved =
                provider::save_provider(conn, arg("id").as_i64(), &input).map_err(reason)?;
            let list = provider::list_providers(conn).map_err(reason)?;
            list.into_iter()
                .find(|item| item.id == saved.id)
                .map(|item| serde_json::to_value(item).unwrap_or(Value::Null))
                .ok_or_else(|| Value::String("保存后读取失败".to_string()))
        }
        "set_active_model_provider" => json_of(provider::set_active_provider(conn, num("id"))),
        "delete_model_provider" => json_of(provider::delete_provider(conn, num("id"))),
        "default_provider_base_url" => Ok(Value::String(
            provider::default_base_url(&text("providerType")).to_string(),
        )),
        // 验收取证（R2/T2）：按 Key 文件给三家云端各存一份配置。Key 只在这个进程里读、
        // 直接进库，不经页面也不打印；返回的是打码后的配置。
        "debug_seed_keyed_providers" => debug_seed_keyed_providers(conn, &text("keysPath")),
        // 更新通道（三期 R2/T3）在桥里的替身：不是调试构建（静默检查会跑），检查结果按脚本给。
        "is_debug_build" => Ok(Value::Bool(false)),
        "debug_mock_update" => {
            let mode = num("mode").clamp(0, 2) as u8;
            MOCK_UPDATE.store(mode, Ordering::SeqCst);
            Ok(json!({ "mode": mode }))
        }

        // ---------- M6：页内备注 ----------
        "list_notes" => {
            let input = serde_json::from_value::<i64>(arg("paperId")).map_err(reason)?;
            json_of(paper_reader_lib::note::list(conn, input))
        }
        "create_note" => {
            let input = serde_json::from_value::<paper_reader_lib::note::NoteInput>(arg("input"))
                .map_err(reason)?;
            json_of(paper_reader_lib::note::create(conn, num("paperId"), &input))
        }
        "update_note" => {
            let input =
                serde_json::from_value::<paper_reader_lib::note::NoteUpdateInput>(arg("input"))
                    .map_err(reason)?;
            json_of(paper_reader_lib::note::update(conn, num("id"), &input))
        }
        "delete_note" => json_of(paper_reader_lib::note::remove(conn, num("id"))),

        // ---------- 三期 R4/T5：独立的文字底色 ----------
        // 收尾轮（验收 2 / 6 取证时补上）：之前桥里没有这四条，页面上「添加底色」会报
        // 「不认识的命令」，阅读器也读不到已存的底色。
        "list_highlights" => {
            let paper_id = serde_json::from_value::<i64>(arg("paperId")).map_err(reason)?;
            json_of(paper_reader_lib::highlight::list(conn, paper_id))
        }
        "create_highlight" => {
            let input =
                serde_json::from_value::<paper_reader_lib::highlight::HighlightInput>(arg("input"))
                    .map_err(reason)?;
            json_of(paper_reader_lib::highlight::create(
                conn,
                num("paperId"),
                &input,
            ))
        }
        "set_highlight_color" => json_of(paper_reader_lib::highlight::set_color(
            conn,
            num("id"),
            &text("color"),
        )),
        "delete_highlight" => json_of(paper_reader_lib::highlight::remove(conn, num("id"))),

        // ---------- 二期前置改造：页级文本缓存（D1）与 FTS 检索（D2） ----------
        "save_page_texts" => {
            let pages =
                serde_json::from_value::<Vec<paper_reader_lib::paper::pages::PageTextInput>>(arg(
                    "pages",
                ))
                .map_err(reason)?;
            json_of(paper_reader_lib::paper::pages::save_page_texts(
                conn,
                num("paperId"),
                &pages,
            ))
        }
        "get_page_texts" => json_of(paper_reader_lib::paper::pages::page_texts_in_range(
            conn,
            num("paperId"),
            num("fromPage"),
            num("toPage"),
        )),
        "backfill_page_texts" => {
            let root = library_root()?;
            json_of(paper_reader_lib::paper::pages::backfill_page_texts(
                conn,
                &root,
                arg("limit").as_i64(),
            ))
        }
        "fts_search" => json_of(paper_reader_lib::search::search(
            conn,
            &text("query"),
            arg("limit")
                .as_i64()
                .unwrap_or(paper_reader_lib::search::DEFAULT_LIMIT),
        )),

        // ---------- 五期 E-2：脉络页每一节的内容（P5E2/F3、F5 取证） ----------
        // 本体照 commands.rs 的那几行。要点由后台 worker 生成：桥例默认不跑 worker，设了
        // PAPER_READER_BRIDGE_DIGEST 才起一个只做要点的循环（见 main）。
        "kg_segment_spans" => {
            let pages = paper_reader_lib::paper::pages::page_texts_in_range(
                conn,
                num("paperId"),
                1,
                1_000_000,
            )
            .map_err(reason)?;
            json_of(Ok::<_, String>(
                paper_reader_lib::brain::extract::segment_spans(
                    &pages,
                    paper_reader_lib::brain::extract::SEGMENT_TARGET_CHARS,
                ),
            ))
        }
        "outline_digest_sync" => {
            let items = serde_json::from_value::<Vec<paper_reader_lib::brain::digest::DigestItem>>(
                arg("items"),
            )
            .map_err(reason)?;
            let current = arg("currentKey").as_str().map(str::to_string);
            let report =
                paper_reader_lib::brain::digest::sync(conn, num("paperId"), &items, current.as_deref());
            app.brain.wake();
            json_of(report)
        }
        "outline_digest_put_inputs" => {
            let inputs = serde_json::from_value::<Vec<paper_reader_lib::brain::digest::DigestInput>>(
                arg("inputs"),
            )
            .map_err(reason)?;
            let sent =
                paper_reader_lib::brain::digest::put_inputs(conn, num("paperId"), &inputs);
            app.brain.wake();
            json_of(sent)
        }
        "outline_digest_status" => {
            json_of(paper_reader_lib::brain::digest::status(conn, num("paperId")))
        }
        "outline_digest_retry" => {
            let retried = paper_reader_lib::brain::digest::retry(conn, num("paperId"), &text("key"));
            app.brain.wake();
            json_of(retried)
        }
        "outline_digest_focus" => {
            json_of(paper_reader_lib::brain::digest::focus(conn, num("paperId"), &text("key")))
        }
        // 「自动生成要点」开关（P5E2/F6）：与 commands.rs 的 kg_set_brain_auto_digest 相同。桥上
        // 只做要点的循环按 tick 自己会看到开关。
        "kg_set_brain_auto_digest" => {
            let on = arg("on").as_bool().unwrap_or(true);
            json_of(settings::set_setting(
                conn,
                paper_reader_lib::brain::digest::SETTING_AUTO_DIGEST,
                if on { "on" } else { "off" },
            ))
        }
        // v0.4.7 取证：设置页「科研大脑」那一区（以前桥上没接）。本体与 commands.rs 的同名命令相同。
        "kg_brain_status" => json_of(paper_reader_lib::brain::query::brain_status(conn)),
        "kg_set_brain_auto" => {
            let enabled = arg("enabled").as_bool().unwrap_or(true);
            let set = settings::set_setting(
                conn,
                paper_reader_lib::brain::queue::SETTING_AUTO_EXTRACT,
                if enabled { "on" } else { "off" },
            );
            if enabled {
                let _ = paper_reader_lib::brain::queue::enqueue_missing(conn);
            }
            app.brain.wake();
            json_of(set)
        }
        "kg_set_brain_queue_paused" => {
            let paused = arg("paused").as_bool().unwrap_or(true);
            let set = settings::set_setting(
                conn,
                paper_reader_lib::brain::queue::SETTING_QUEUE_PAUSED,
                if paused { "on" } else { "off" },
            );
            app.brain.wake();
            json_of(set)
        }
        "kg_retry_failed_extractions" => {
            let retried = paper_reader_lib::brain::queue::retry_failed(conn);
            app.brain.wake();
            json_of(retried)
        }
        // 知识页的「立即抽取」（v0.4.7 的「开始抽取」）：与 commands.rs 的 kg_extract_paper_now 相同——
        // 手动入队置顶 + 把这一篇还没有要点的节标成手动节。真去抽的是 debug_reextract_paper。
        "kg_extract_paper_now" => {
            let done = paper_reader_lib::brain::queue::extract_now(conn, num("paperId"));
            app.brain.wake();
            json_of(done)
        }
        // 三元组的就地编辑 / 删除（回归用）：与 commands.rs 的同名命令相同。
        "kg_update_triple" => {
            let edited = paper_reader_lib::brain::edit::update_triple(
                conn,
                num("relationId"),
                &paper_reader_lib::brain::edit::TripleEdit {
                    subject: text("subject"),
                    predicate: text("predicate"),
                    object: text("object"),
                },
            );
            json_of(edited)
        }
        "kg_delete_triple" => {
            json_of(paper_reader_lib::brain::edit::delete_triple(conn, num("relationId")))
        }
        // 脉络一侧的术语和关系靠这两条（与图谱一侧共用）。
        "kg_paper_subgraph" => json_of(paper_reader_lib::brain::paper_subgraph(conn, num("paperId"))),
        "kg_paper_extraction" => json_of(paper_reader_lib::brain::edit::paper_extraction(
            conn,
            num("paperId"),
        )),
        // 脉络一侧状态行的「重新抽取」（P5E2/F0）：与 commands.rs 的 kg_reextract_paper 相同——
        // 顶掉当前指纹的完整批次、手动入队，脉络里没要点的节标成手动节（v0.4.7）。
        // 真去抽的是上面的 debug_reextract_paper（桥例不跑产线）。
        "kg_reextract_paper" => {
            let done = paper_reader_lib::brain::queue::reextract_now(conn, num("paperId"));
            app.brain.wake();
            json_of(done)
        }
        other => Err(Value::String(format!("bridge：不认识的命令 {other}"))),
    }
}

/// 验收取证：新建一个会话并种入消息（`debug_seed_chat`）。
///
/// `label` 是 `(后端, 模型名, 外接会话号)`：给了就把这个会话标成那个后端答的——回答消息写入
/// backend / model，会话本身写入 backend 与 agent_session_id。三期 R2 取证要打开「R2 之前
/// 留下的 Claude 会话」用的就是它；在那之前只能种完再拿 sqlite3 改库。
fn debug_seed_chat(
    conn: &Connection,
    paper_id: Option<i64>,
    title: &str,
    messages: &[SeedMessage],
    label: Option<(&str, &str, &str)>,
) -> Result<Value, Value> {
    let kind = if paper_id.is_some() {
        "paper"
    } else {
        "workspace"
    };
    let session = chat::create_session(conn, kind, paper_id, title, None, None).map_err(reason)?;
    for message in messages {
        let saved = match label {
            Some((backend, model, _)) if message.role == "assistant" => {
                chat::append_message_with_turn(
                    conn,
                    session.id,
                    &message.role,
                    &message.content,
                    "",
                    "",
                    Some(backend),
                    if model.is_empty() { None } else { Some(model) },
                )
            }
            _ => chat::append_message(conn, session.id, &message.role, &message.content, ""),
        };
        saved.map_err(reason)?;
    }
    let mut value = serde_json::to_value(&session).unwrap_or(Value::Null);
    if let Some((backend, _, agent_session_id)) = label {
        conn.execute(
            "UPDATE chat_sessions SET backend = ?1, agent_session_id = ?2 WHERE id = ?3",
            rusqlite::params![backend, agent_session_id, session.id],
        )
        .map_err(reason)?;
        value["backend"] = json!(backend);
        value["agentSessionId"] = json!(agent_session_id);
    }
    Ok(value)
}

/// 验收取证（R2/T2）：读 Key 文件，给文件里有的每家云端各存一份配置（预设的地址与默认模型）。
///
/// `keys_path` 留空时用 `../api_key.md`（按文件头的用法在 src-tauri 下起桥时的相对路径）。
/// 这样页面上「测试连接」用的是真实 Key，而 Key 全程不经页面、不经取证脚本：只在这个进程里
/// 读出来、直接进桥自己的库。返回值只有打码串。
fn debug_seed_keyed_providers(conn: &Connection, keys_path: &str) -> Result<Value, Value> {
    let path = if keys_path.is_empty() {
        "../api_key.md"
    } else {
        keys_path
    };
    let text = std::fs::read_to_string(path).map_err(|error| {
        // 只说错误的种类（NotFound、PermissionDenied……），不回显任何文件内容。
        Value::String(format!("读不到 Key 文件（{:?}）", error.kind()))
    })?;
    let mut seeded = Vec::new();
    for (kind, key) in parse_key_file(&text) {
        let Some((label, model)) = keyed_preset(kind) else {
            continue;
        };
        let saved = provider::save_provider(
            conn,
            None,
            &ProviderInput {
                name: label.into(),
                provider_type: kind.into(),
                base_url: provider::default_base_url(kind).into(),
                api_key: Some(key),
                model: model.into(),
                context_window: None,
                max_output_tokens: None,
            },
        )
        .map_err(reason)?;
        seeded.push(json!({
            "id": saved.id,
            "name": saved.name,
            "providerType": saved.provider_type,
            "model": saved.model,
            "apiKeyMasked": provider::mask_key(&saved.api_key),
        }));
    }
    Ok(json!({ "seeded": seeded }))
}

/// Key 文件里认得出的三家云端，与设置页预设的名称、默认模型一致（见 src/api/providers.ts）。
fn keyed_preset(kind: &str) -> Option<(&'static str, &'static str)> {
    match kind {
        "deepseek" => Some(("DeepSeek", "deepseek-chat")),
        "zhipu" => Some(("智谱", "glm-4-flash")),
        "tokenplus" => Some(("TokenPlus", "deepseek/deepseek-v4-flash")),
        _ => None,
    }
}

/// 注释行 → 服务商标识；认不出返回 None（与 m4_provider_check 的同一份约定）。
fn provider_kind(comment: &str) -> Option<&'static str> {
    let lower = comment.to_ascii_lowercase();
    if lower.contains("deepseek") {
        Some("deepseek")
    } else if lower.contains("zhipu")
        || lower.contains("glm")
        || lower.contains("bigmodel")
        || comment.contains("智谱")
    {
        Some("zhipu")
    } else if lower.contains("tokenplus") {
        Some("tokenplus")
    } else {
        None
    }
}

/// 解析 Key 文件：`#` 注释行声明后面的 Key 属于哪家，其后的第一个非空行是 Key。每家只取第一个。
fn parse_key_file(text: &str) -> Vec<(&'static str, String)> {
    let mut current: Option<&'static str> = None;
    let mut found: Vec<(&'static str, String)> = Vec::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(comment) = line.strip_prefix('#') {
            current = provider_kind(comment.trim());
            continue;
        }
        if let Some(kind) = current
            && !found.iter().any(|(seen, _)| *seen == kind)
        {
            found.push((kind, line.to_string()));
        }
    }
    found
}

/// 见 [`commands::list_models`]：照它的本体写的（那个命令函数要 `State<'_, AppState>`）。
async fn list_models(
    app: &Arc<AppState>,
    base_url: &str,
    api_key: Option<&str>,
    provider_id: Option<i64>,
) -> Result<Vec<String>, llm::LlmError> {
    let key = submitted_api_key(app, api_key, provider_id)?;
    llm::list_models(&llm::Endpoint::new(base_url, key, "")).await
}

/// 见 [`commands::test_model_provider_connection`]：连不上、鉴权失败都放在结果的 `error` 里。
async fn test_model_provider_connection(
    app: &Arc<AppState>,
    input: ProviderInput,
    provider_id: Option<i64>,
) -> Result<llm::ConnectionTestResult, llm::LlmError> {
    let endpoint = submitted_api_key(app, input.api_key.as_deref(), provider_id)
        .map(|key| llm::Endpoint::new(&input.base_url, key, &input.model));
    Ok(match endpoint {
        Ok(endpoint) => llm::test_connection(&endpoint).await,
        Err(error) => llm::ConnectionTestResult::failed(std::time::Duration::ZERO, error),
    })
}

/// 取证（五期 E-2，P5E2/F5）：替后台 worker 把排着队的一篇抽掉——认领、产线、收尾，与
/// [`paper_reader_lib::brain::queue::QueueService::tick`] 认领之后那几步相同。桥例不跑抽取产线，
/// 页面上点「重新抽取」（`kg_reextract_paper`）入了队也没有人在做。
///
/// 入队不在这里：页面点按钮走的是真命令。放在异步运行时上跑、立刻返回——启用中的模型思考得久时
/// 一篇要抽几十分钟，连接等不了（页面那头本来就是两秒一读地看进度）。
async fn debug_reextract_paper(app: Arc<AppState>, paper_id: i64) -> Result<(), String> {
    let (job, provider) = {
        let conn = app
            .db
            .lock()
            .map_err(|_| "数据库正忙，请稍后重试。".to_string())?;
        // 认领挑的是排最前的手动篇：排在那儿的不是这一篇就不认领（认领了就得替它做完）。
        let next: Option<i64> = rusqlite::OptionalExtension::optional(conn.query_row(
            "SELECT paper_id FROM kg_queue WHERE status = 'pending' AND manual = 1 ORDER BY id LIMIT 1",
            [],
            |row| row.get(0),
        ))
        .map_err(|e| e.to_string())?;
        match next {
            Some(next) if next == paper_id => {}
            Some(other) => return Err(format!("排在最前的手动篇是第 {other} 篇，不是第 {paper_id} 篇")),
            None => return Err(format!("第 {paper_id} 篇没有在排队（先在页面上点「重新抽取」）")),
        }
        let job = paper_reader_lib::brain::queue::claim_next(&conn, true)?
            .ok_or_else(|| "没有认领到活：这篇还没有页文本缓存".to_string())?;
        let provider = paper_reader_lib::provider::get_active_provider(&conn)?
            .ok_or_else(|| "没有启用中的模型配置".to_string())?;
        (job, provider)
    };
    // 与 worker 相同：不带「关思考」的写法，等模型的时候不占着数据库锁。
    let endpoint = llm::Endpoint::from(&provider);
    let started = std::time::Instant::now();
    let outcome = paper_reader_lib::brain::pipeline::extract_paper(
        app.db.as_ref(),
        &endpoint,
        &provider.name,
        job.paper_id,
    )
    .await;
    let brief = match &outcome {
        Ok(summary) => format!(
            "{} 段，{} 条三元组，按指纹跳过={}，噪声过滤 {}，解析失败 {}，落库 {} 个实体 / {} 条关系，token 提示 {} / 补全 {}",
            summary.segments_total,
            summary.triples,
            summary.skipped_same_fingerprint,
            summary.noise_filtered,
            summary.parse_failed_segments,
            summary.stored.entities,
            summary.stored.relations,
            summary.prompt_tokens,
            summary.completion_tokens,
        ),
        Err(message) => format!("失败：{message}"),
    };
    let (fingerprint, error) = match &outcome {
        Ok(summary) => (summary.fingerprint.clone(), String::new()),
        Err(message) => (String::new(), message.clone()),
    };
    {
        let conn = app
            .db
            .lock()
            .map_err(|_| "数据库正忙，请稍后重试。".to_string())?;
        paper_reader_lib::brain::queue::finish(&conn, job.paper_id, &fingerprint, &error)?;
    }
    println!(
        "debug_reextract_paper：第 {} 篇，模型 {}，用时 {:.1} 秒；{brief}",
        job.paper_id,
        provider.model,
        started.elapsed().as_secs_f64()
    );
    outcome.map(|_| ())
}

/// 见 `commands::submitted_api_key`（私有）：表单提交的 Key → 实际使用的 Key。
/// 同步函数：返回时数据库锁已经释放，后面的网络请求不占着锁。
fn submitted_api_key(
    app: &Arc<AppState>,
    submitted: Option<&str>,
    provider_id: Option<i64>,
) -> Result<String, llm::LlmError> {
    let conn = app
        .db
        .lock()
        .map_err(|_| llm::LlmError::api("数据库正忙，请稍后重试。"))?;
    provider::effective_api_key(&conn, submitted, provider_id).map_err(llm::LlmError::api)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seeds_a_legacy_session_labeled_with_its_backend() {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = fresh_db(dir.path());
        let messages = vec![
            SeedMessage {
                role: "user".into(),
                content: "问".into(),
            },
            SeedMessage {
                role: "assistant".into(),
                content: "答".into(),
            },
        ];

        let seeded = debug_seed_chat(
            &conn,
            None,
            "R2 之前的会话",
            &messages,
            Some(("claude", "claude-sonnet-4-5", "legacy-1")),
        )
        .expect("seed");
        assert_eq!(seeded["backend"], json!("claude"));
        assert_eq!(seeded["agentSessionId"], json!("legacy-1"));

        let id = seeded["id"].as_i64().expect("id");
        let (backend, agent_session_id): (String, String) = conn
            .query_row(
                "SELECT backend, agent_session_id FROM chat_sessions WHERE id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("read session");
        assert_eq!(
            (backend.as_str(), agent_session_id.as_str()),
            ("claude", "legacy-1")
        );

        let mut statement = conn
            .prepare(
                "SELECT role, backend, model FROM chat_messages WHERE session_id = ?1 ORDER BY id",
            )
            .expect("prepare");
        let rows: Vec<(String, Option<String>, Option<String>)> = statement
            .query_map([id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .expect("rows")
            .collect::<Result<_, _>>()
            .expect("collect");
        // 提问不标后端；回答标上后端和模型名。
        assert_eq!(rows[0], ("user".to_string(), None, None));
        assert_eq!(
            rows[1],
            (
                "assistant".to_string(),
                Some("claude".to_string()),
                Some("claude-sonnet-4-5".to_string())
            )
        );
    }

    /// 明显是测试用的假 Key；结构与真实文件相同（注释行 + 裸 Key 行），外加一行认不出归属的。
    const SAMPLE: &str = "## DeepSeek\nsk-fake-deepseek-0001\n\n## 智谱\nfake-zhipu-key-0002\n\n## 不知道哪家\nsk-fake-unknown-0004\n";

    fn fresh_db(dir: &Path) -> Connection {
        let conn = Connection::open(dir.join("t.db")).expect("open");
        paper_reader_lib::db::migrations::run_migrations(&conn).expect("migrate");
        conn
    }

    #[test]
    fn seeds_one_masked_provider_per_known_vendor() {
        let dir = tempfile::tempdir().expect("tempdir");
        let keys = dir.path().join("keys.md");
        std::fs::write(&keys, SAMPLE).expect("write keys");
        let conn = fresh_db(dir.path());

        let seeded =
            debug_seed_keyed_providers(&conn, keys.to_str().expect("utf-8 path")).expect("seed");
        // 返回值里有配置、有打码串，没有任何 Key 明文。
        let shown = seeded.to_string();
        assert!(
            shown.contains("DeepSeek") && shown.contains("智谱"),
            "{shown}"
        );
        assert!(
            !shown.contains("sk-fake") && !shown.contains("fake-zhipu-key"),
            "返回值里不能有 Key 明文：{shown}"
        );

        // 认得出归属的两家各一份，地址与默认模型按预设；认不出的那行不建。
        let list = provider::list_providers(&conn).expect("list");
        assert_eq!(
            list.iter()
                .map(|p| (p.provider_type.as_str(), p.model.as_str()))
                .collect::<Vec<_>>(),
            vec![("deepseek", "deepseek-chat"), ("zhipu", "glm-4-flash")]
        );
        assert_eq!(list[0].api_key_masked, "sk-f****0001");
        assert_eq!(
            list[1].api_key_masked.chars().filter(|c| *c == '*').count(),
            4
        );
        assert!(list.iter().all(|p| !p.is_active), "不去动「当前使用」");
    }

    #[test]
    fn missing_key_file_is_reported_by_error_kind_only() {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = fresh_db(dir.path());

        let error = debug_seed_keyed_providers(
            &conn,
            dir.path().join("nope.md").to_str().expect("utf-8 path"),
        )
        .expect_err("missing file");
        assert!(error.to_string().contains("NotFound"), "{error}");
        assert!(
            provider::list_providers(&conn).expect("list").is_empty(),
            "读不到文件时什么都不建"
        );
    }

    #[test]
    fn updater_mock_answers_check_by_script_and_refuses_installs() {
        let delivered = |result: Result<Delivered, Value>| match result.expect("answered") {
            Delivered::Value(value) => value,
            Delivered::Bytes(_) => panic!("更新检查不该返回原始字节"),
        };

        // 默认：已是最新（null）。别的插件调用不归它管。
        MOCK_UPDATE.store(0, Ordering::SeqCst);
        assert!(delivered(mock_updater("plugin:updater|check").expect("handled")).is_null());
        assert!(mock_updater("plugin:event|listen").is_none());

        // 有新版本：字段与真插件一致（rid + 版本号 + rawJson）。
        MOCK_UPDATE.store(1, Ordering::SeqCst);
        let update = delivered(mock_updater("plugin:updater|check").expect("handled"));
        assert_eq!(update["version"], "9.9.9");
        assert_eq!(update["currentVersion"], env!("CARGO_PKG_VERSION"));
        assert!(update["rawJson"].is_object());

        // 检查失败：字符串错误，和 Tauri 对 Result<_, String> 的处理一致。
        MOCK_UPDATE.store(2, Ordering::SeqCst);
        let error = match mock_updater("plugin:updater|check").expect("handled") {
            Err(error) => error,
            Ok(_) => panic!("脚本 2 应当是检查失败"),
        };
        assert!(error.to_string().contains("404"), "{error}");

        // 下载安装在任何脚本下都拒绝。
        for mode in [0, 1, 2] {
            MOCK_UPDATE.store(mode, Ordering::SeqCst);
            assert!(
                mock_updater("plugin:updater|download_and_install")
                    .expect("handled")
                    .is_err()
            );
        }
        MOCK_UPDATE.store(0, Ordering::SeqCst);
    }
}

/// 库函数的结果 → 前端拿到的 JSON（错误原样转成字符串，与 Tauri 对 `Result<_, String>` 的处理一致）。
fn json_of<T: Serialize, E: std::fmt::Display>(result: Result<T, E>) -> Result<Value, Value> {
    result
        .map_err(reason)
        .and_then(|value| serde_json::to_value(value).map_err(reason))
}
