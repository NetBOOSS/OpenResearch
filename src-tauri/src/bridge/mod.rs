//! 工具桥（二期 D3）：主应用侧的本机服务端。
//!
//! 形态按设计 5.1：`<应用数据目录>/bridge.runtime`（权限 0600，内容是 socket 地址 +
//! 一次性令牌）是唯一的发现入口——pi sidecar（每轮的 turn 消息里带它的路径）启动时读
//! 这一个文件。通道是本机 Unix domain socket，一行一个 JSON 请求、一行一个 JSON
//! 应答；令牌不符的请求直接拒绝，拒绝也一样落审计（迁移 `0010_bridge_audit`）。
//!（claude 的 `--mcp-config` 与外部 Agent 注册的 `mcp-serve` 曾是另外两个消费方，
//! 三期 R2/T1 起退役，桥只服务 pi。）
//!
//! 工具本体全在 [`tools`]（主应用 Rust 侧、只读）；写工具与交互工具按设计留给后面的
//! 阶段（`PermissionRequest` 事件已经在前端契约里）。应用退出时运行时文件与 socket
//! 文件一起删掉（[`Bridge::shutdown`]，`lib.rs` 的 `RunEvent::Exit` 调）。

pub mod permissions;
pub mod tools;

pub use permissions::{PermissionAnswer, PermissionHub, PermissionRequest};

use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio_util::sync::CancellationToken;

use crate::db::Db;

/// 运行时文件的名字（`<应用数据目录>/` 下）。
const RUNTIME_FILE: &str = "bridge.runtime";
/// socket 文件的名字。
const SOCKET_FILE: &str = "bridge.sock";
/// 单个只读工具调用的执行上限：超过就按超时应答（数据库被长事务占住之类的情形）。
const TOOL_TIMEOUT: Duration = Duration::from_secs(15);
/// 要读者确认的工具（ask_user / append_note / import_papers）的上限：等读者点头 +
/// 干活（import 要下载 PDF）都在这里面，得给足；pi 那头的空闲看门狗在工具执行期间
/// 暂停计时（见 agent/pi.rs），不会把这当成卡死。
const INTERACTIVE_TOOL_TIMEOUT: Duration = Duration::from_secs(170);
/// 一行请求的上限（1 MiB）：超了直接断开这条连接。
const MAX_LINE_BYTES: usize = 1024 * 1024;
/// 参数摘要落审计时最多留多少字符。
const AUDIT_ARGS_CHARS: usize = 500;
/// 错误文案落审计时最多留多少字符。
const AUDIT_ERROR_CHARS: usize = 300;

/// 令牌不符时的应答（也要让调用方知道去重读运行时文件）。
const UNAUTHORIZED: &str = "令牌不符，已拒绝。bridge.runtime 随每次应用启动更新，请重新读取。";

/// 界面当前状态的快照（`get_session_context` 用）：打开的文献、页码、划选。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSnapshot {
    pub paper_id: Option<i64>,
    pub page: i64,
    pub selection: String,
    /// 更新时刻（UNIX 秒）；`Default` 是 0 = 还没上报过。
    pub updated_unix: u64,
}

/// 界面状态的持有者：前端在打开文献 / 翻页 / 划选变化时经 `update_ui_context` 上报。
#[derive(Debug, Default)]
pub struct UiContext {
    snapshot: Mutex<UiSnapshot>,
}

impl UiContext {
    pub fn new() -> Self {
        UiContext::default()
    }

    /// 更新快照（空选区 = 清掉）。返回更新后的值。
    pub fn update(&self, paper_id: Option<i64>, page: i64, selection: &str) -> UiSnapshot {
        let mut guard = self.snapshot.lock().expect("ui context lock");
        guard.paper_id = paper_id;
        guard.page = page;
        guard.selection = selection.trim().to_string();
        guard.updated_unix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|since| since.as_secs())
            .unwrap_or_default();
        guard.clone()
    }

    pub fn snapshot(&self) -> UiSnapshot {
        self.snapshot.lock().expect("ui context lock").clone()
    }
}

/// 起好的工具桥。停掉用 [`Bridge::shutdown`]；丢弃（`Drop`）时也会做同样的清理。
#[derive(Debug)]
pub struct Bridge {
    runtime_path: PathBuf,
    socket_path: PathBuf,
    cancel: CancellationToken,
}

impl Bridge {
    /// 在 `data_dir` 里起服务端：绑 socket、写运行时文件、进入接受连接的循环。
    ///
    /// listener 必须在 tokio 运行时里绑（要挂到 reactor 上），而调用方都在同步线程上
    /// （主应用 setup、联调桥例子）。所以整个启动过程交给 tauri 的全局运行时，这里只等
    /// 「绑好了没有」的结果：返回 `Ok` 时运行时文件一定已经可读，调用方可以立刻引用。
    ///
    /// `library_root` 是写工具（import_papers 复用一期导入）要用的库根；`perms` 是
    /// 用户确认通道（ask_user / append_note / import_papers 都经它等读者点头）。
    pub fn start(
        data_dir: &Path,
        library_root: PathBuf,
        db: Arc<Db>,
        ui: Arc<UiContext>,
        perms: Arc<PermissionHub>,
    ) -> Result<Self, String> {
        let socket_path = data_dir.join(SOCKET_FILE);
        let runtime_path = data_dir.join(RUNTIME_FILE);
        // 上一次运行没删干净（崩溃 / 断电）：socket 文件挡路，先清掉。
        let _ = std::fs::remove_file(&socket_path);
        let token = new_token()?;
        let cancel = CancellationToken::new();
        let task_cancel = cancel.clone();
        let (bound_tx, bound_rx) = std::sync::mpsc::channel::<Result<(), String>>();
        let task_socket_path = socket_path.clone();
        let task_runtime_path = runtime_path.clone();
        tauri::async_runtime::spawn(async move {
            let listener = match tokio::net::UnixListener::bind(&task_socket_path) {
                Ok(listener) => listener,
                Err(e) => {
                    let _ = bound_tx.send(Err(format!("绑定工具桥的 socket 失败：{e}")));
                    return;
                }
            };
            if let Err(e) = write_runtime(&task_runtime_path, &task_socket_path, &token) {
                let _ = bound_tx.send(Err(e));
                return;
            }
            let _ = bound_tx.send(Ok(()));
            loop {
                tokio::select! {
                    _ = task_cancel.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { break };
                        let (db, ui, perms) = (Arc::clone(&db), Arc::clone(&ui), Arc::clone(&perms));
                        let (token, cancel, library_root) =
                            (token.clone(), task_cancel.clone(), library_root.clone());
                        tauri::async_runtime::spawn(async move {
                            serve_connection(stream, db, library_root, ui, perms, &token, &cancel)
                                .await;
                        });
                    }
                }
            }
        });
        match bound_rx.recv() {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return Err(e),
            Err(_) => return Err("工具桥的启动任务意外退出".to_string()),
        }
        Ok(Bridge {
            runtime_path,
            socket_path,
            cancel,
        })
    }

    /// 运行时文件的路径（pi 的 turn 消息要引用它）。
    pub fn runtime_path(&self) -> &Path {
        &self.runtime_path
    }

    /// 停下接受连接，删掉运行时文件与 socket 文件。重复调用无害。
    pub fn shutdown(&self) {
        self.cancel.cancel();
        let _ = std::fs::remove_file(&self.runtime_path);
        let _ = std::fs::remove_file(&self.socket_path);
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// 一条连接的生命周期：逐行读请求、逐行写应答；EOF / 出错 / 桥被停掉就结束。
async fn serve_connection(
    stream: tokio::net::UnixStream,
    db: Arc<Db>,
    library_root: PathBuf,
    ui: Arc<UiContext>,
    perms: Arc<PermissionHub>,
    token: &str,
    cancel: &CancellationToken,
) {
    let (reader_half, mut writer) = stream.into_split();
    let mut lines = BufReader::new(reader_half).lines();
    loop {
        let line = tokio::select! {
            _ = cancel.cancelled() => break,
            line = lines.next_line() => match line {
                Ok(Some(line)) => line,
                Ok(None) => break,
                Err(_) => break,
            },
        };
        if line.len() > MAX_LINE_BYTES {
            break;
        }
        let response = match serde_json::from_str::<Value>(&line) {
            Ok(request) => handle_request(request, &db, &library_root, &ui, &perms, token).await,
            Err(_) => json!({ "id": Value::Null, "ok": false, "error": "无法解析的请求行" }),
        };
        let mut out = response.to_string();
        out.push('\n');
        if writer.write_all(out.as_bytes()).await.is_err() {
            break;
        }
    }
}

/// 一条请求的完整处理：验令牌 → 执行工具（带上限）→ 审计。应答恒为一条 JSON。
async fn handle_request(
    request: Value,
    db: &Arc<Db>,
    library_root: &Path,
    ui: &Arc<UiContext>,
    perms: &Arc<PermissionHub>,
    token: &str,
) -> Value {
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    let tool = request
        .get("tool")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let args = request.get("args").cloned().unwrap_or(Value::Null);
    let caller = request
        .get("caller")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if request.get("token").and_then(Value::as_str) != Some(token) {
        // 拒绝的请求也记审计（拿不到共享连接就不记了：验令牌失败不该再报一层错）。
        if let Ok(conn) = db.lock() {
            record_audit(
                &conn,
                &AuditEntry {
                    caller: &caller,
                    tool: &tool,
                    args: &args,
                    ok: false,
                    error: UNAUTHORIZED,
                    duration_ms: 0,
                    result_chars: 0,
                },
            );
        }
        return json!({ "id": id, "ok": false, "code": "unauthorized", "error": UNAUTHORIZED });
    }
    if !tools::is_known_tool(&tool) {
        let message = format!(
            "未知的工具：{tool}（提供 8 个只读工具和 4 个联动 / 写工具；写与交互工具要经读者确认）"
        );
        if let Ok(conn) = db.lock() {
            record_audit(
                &conn,
                &AuditEntry {
                    caller: &caller,
                    tool: &tool,
                    args: &args,
                    ok: false,
                    error: &message,
                    duration_ms: 0,
                    result_chars: 0,
                },
            );
        }
        return json!({ "id": id, "ok": false, "error": message });
    }

    // 数据库是同步锁：放到阻塞线程池里做，连接线程只等结果（按工具带上限）。
    // 注意：审计写库要用手里这同一个连接（guard 还在手上时再 lock 是重入，会 panic）。
    let (task_db, task_ui, task_perms) = (Arc::clone(db), Arc::clone(ui), Arc::clone(perms));
    let (task_tool, task_args, task_caller) = (tool.clone(), args.clone(), caller.clone());
    let task_root = library_root.to_path_buf();
    // 三期 R4/T4：sidecar 每次调用带会话 id，桥按会话的作用域把关（安全边界）。
    let task_session = request.get("session_id").and_then(Value::as_i64);
    let started = Instant::now();
    let executing = tokio::task::spawn_blocking(move || {
        // 工具自己决定什么时候拿数据库锁（要读者确认的工具必须「先放锁再等确认」），
        // 这里只在收尾写审计时拿一次。作用域要先用一条连接解析出来——解析不了（库锁坏了）
        // 就不执行：安全边界宁可失败，也不退回最宽的作用域。
        let scope = match task_db.lock() {
            Ok(conn) => tools::resolve_scope(&conn, task_session),
            Err(_) => {
                return json!({ "ok": false, "error": "数据库正忙，请稍后重试。" });
            }
        };
        let context = tools::ToolContext {
            db: &task_db,
            ui: &task_ui,
            perms: &task_perms,
            library_root: &task_root,
            scope,
        };
        let executed = tools::dispatch(&context, &task_tool, &task_args);
        let Ok(conn) = task_db.lock() else {
            return json!({ "ok": false, "error": "数据库正忙，请稍后重试。" });
        };
        match executed {
            Ok(text) => {
                let (capped, truncated) = tools::cap_result_chars(&text);
                let chars = text.chars().count();
                record_audit(
                    &conn,
                    &AuditEntry {
                        caller: &task_caller,
                        tool: &task_tool,
                        args: &task_args,
                        ok: true,
                        error: "",
                        duration_ms: started.elapsed().as_millis() as i64,
                        result_chars: chars as i64,
                    },
                );
                json!({
                    "ok": true,
                    "text": capped,
                    "truncated": truncated,
                    "chars": chars,
                })
            }
            Err(message) => {
                record_audit(
                    &conn,
                    &AuditEntry {
                        caller: &task_caller,
                        tool: &task_tool,
                        args: &task_args,
                        ok: false,
                        error: &message,
                        duration_ms: started.elapsed().as_millis() as i64,
                        result_chars: 0,
                    },
                );
                json!({ "ok": false, "error": message })
            }
        }
    });
    let limit = tools::tool_timeout(&tool);
    let executed = tokio::time::timeout(limit, executing).await;
    let outcome = match executed {
        Ok(Ok(value)) => value,
        // 执行中的任务晚一点还是会把审计补上（带着真实的耗时），这里先按超时应答。
        Ok(Err(_)) => json!({ "ok": false, "error": "工具执行失败（内部任务没有完成）" }),
        Err(_) => {
            json!({ "ok": false, "error": format!("工具执行超过 {} 秒，已放弃这一条", limit.as_secs()) })
        }
    };
    let mut response = json!({ "id": id });
    if let Some(fields) = outcome.as_object() {
        for (key, value) in fields {
            response[key] = value.clone();
        }
    }
    response
}

/// 审计要落的一行（成功与失败都记；失败时 `result_chars` 是 0）。
struct AuditEntry<'a> {
    caller: &'a str,
    tool: &'a str,
    args: &'a Value,
    ok: bool,
    error: &'a str,
    duration_ms: i64,
    result_chars: i64,
}

/// 审计一行（成功与失败都记）。写失败只影响审计，不影响调用。
fn record_audit(conn: &rusqlite::Connection, entry: &AuditEntry<'_>) {
    let AuditEntry {
        caller,
        tool,
        args,
        ok,
        error,
        duration_ms,
        result_chars,
    } = entry;
    let args_summary = truncate_chars(&args.to_string(), AUDIT_ARGS_CHARS);
    let _ = conn.execute(
        "INSERT INTO bridge_audit(caller, tool, args, ok, error, duration_ms, result_chars)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        rusqlite::params![
            caller,
            tool,
            args_summary,
            i64::from(*ok),
            truncate_chars(error, AUDIT_ERROR_CHARS),
            duration_ms,
            result_chars
        ],
    );
}

/// 按字符截断（补省略号）。
fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        let cut: String = text.chars().take(max).collect();
        format!("{cut}…")
    }
}

/// 一次性令牌：32 字节随机数的十六进制。先试 /dev/urandom，读不到用 SHA-256 兜底。
fn new_token() -> Result<String, String> {
    use std::io::Read;
    let mut buffer = [0u8; 32];
    let filled =
        std::fs::File::open("/dev/urandom").and_then(|mut file| file.read_exact(&mut buffer));
    if filled.is_ok() {
        return Ok(buffer.iter().map(|byte| format!("{byte:02x}")).collect());
    }
    // 兜底：机器熵源不可用时不至于起不来（本机 socket + 0600 文件仍是一道防线）。
    let seed = format!(
        "{}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|since| since.as_nanos())
            .unwrap_or_default(),
        std::thread::available_parallelism()
            .map(|count| count.get())
            .unwrap_or(1),
    );
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(seed.as_bytes());
    Ok(digest.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// 写运行时文件（0600，创建时就带权限，不给「先 644 再收紧」留窗口）。
fn write_runtime(path: &Path, socket: &Path, token: &str) -> Result<(), String> {
    let body = json!({ "socket": socket.to_string_lossy(), "token": token }).to_string();
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)
        .map_err(|e| format!("写运行时文件失败：{e}"))?;
    file.write_all(body.as_bytes())
        .map_err(|e| format!("写运行时文件失败：{e}"))?;
    Ok(())
}

/// 审计记录（联调桥 / 测试读用）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeAuditRecord {
    pub id: i64,
    pub at: String,
    pub caller: String,
    pub tool: String,
    pub args: String,
    pub ok: bool,
    pub error: String,
    pub duration_ms: i64,
    pub result_chars: i64,
}

/// 最近的审计记录（新的在前）。
pub fn list_audit(
    conn: &rusqlite::Connection,
    limit: i64,
) -> Result<Vec<BridgeAuditRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, at, caller, tool, args, ok, error, duration_ms, result_chars
             FROM bridge_audit ORDER BY id DESC LIMIT ?1",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([limit.max(0)], |row| {
            Ok(BridgeAuditRecord {
                id: row.get(0)?,
                at: row.get(1)?,
                caller: row.get(2)?,
                tool: row.get(3)?,
                args: row.get(4)?,
                ok: row.get::<_, i64>(5)? != 0,
                error: row.get(6)?,
                duration_ms: row.get(7)?,
                result_chars: row.get(8)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn migrated() -> (rusqlite::Connection, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = rusqlite::Connection::open(dir.path().join("t.db")).expect("open");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        (conn, dir)
    }

    fn seed_paper(conn: &rusqlite::Connection, id: i64, title: &str) {
        conn.execute(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (?1, ?2, ?3, ?4, 1)",
            rusqlite::params![id, title, format!("papers/{id}.pdf"), format!("h{id}")],
        )
        .expect("seed paper");
    }

    #[test]
    fn ui_snapshot_updates_and_clears_selection() {
        let ui = UiContext::new();
        assert_eq!(ui.snapshot().paper_id, None);
        ui.update(Some(3), 5, "  注意力机制  ");
        let snapshot = ui.snapshot();
        assert_eq!(
            (
                snapshot.paper_id,
                snapshot.page,
                snapshot.selection.as_str()
            ),
            (Some(3), 5, "注意力机制")
        );
        assert!(snapshot.updated_unix > 0);
        ui.update(Some(3), 6, "");
        assert_eq!(ui.snapshot().selection, "", "空选区要清掉");
    }

    /// 一条连接上的一次调用：写一行请求，读一行应答。
    async fn round_trip(socket: &str, request: Value) -> Value {
        use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _};
        let mut stream = tokio::net::UnixStream::connect(socket)
            .await
            .expect("connect");
        stream
            .write_all(format!("{request}\n").as_bytes())
            .await
            .expect("write");
        let mut line = String::new();
        BufReader::new(stream)
            .read_line(&mut line)
            .await
            .expect("read");
        serde_json::from_str(line.trim()).expect("json")
    }

    #[tokio::test]
    async fn a_bridge_serves_tools_and_rejects_wrong_tokens_with_audit() {
        let (conn, dir) = migrated();
        seed_paper(&conn, 1, "Attention Is All You Need");
        conn.execute(
            "INSERT INTO notes(paper_id, page, content) VALUES (1, 2, '注意力的笔记')",
            [],
        )
        .expect("note");
        let db = Arc::new(Db::new(conn));
        let ui = Arc::new(UiContext::new());
        let perms = Arc::new(PermissionHub::new());
        ui.update(Some(1), 2, "选区文字");

        let bridge = Bridge::start(
            dir.path(),
            dir.path().join("library"),
            Arc::clone(&db),
            Arc::clone(&ui),
            Arc::clone(&perms),
        )
        .expect("start");
        let runtime: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.path().join(RUNTIME_FILE)).expect("runtime file"),
        )
        .expect("runtime json");
        let socket = runtime["socket"].as_str().expect("socket").to_string();
        let token = runtime["token"].as_str().expect("token").to_string();

        // 0600。
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(dir.path().join(RUNTIME_FILE))
            .expect("stat")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600, "运行时文件权限要是 0600");

        // 令牌对：get_session_context 读到界面状态。
        let response = round_trip(
            &socket,
            json!({ "id": 1, "token": token, "caller": "pi:1", "tool": "get_session_context", "args": {} }),
        )
        .await;
        assert_eq!(response["ok"], json!(true), "{response}");
        let text = response["text"].as_str().expect("text");
        assert!(text.contains("Attention Is All You Need"), "{text}");
        assert!(text.contains("第 2 页"), "{text}");
        assert!(text.contains("选区文字"), "{text}");

        // 令牌错：拒绝。
        let response = round_trip(
            &socket,
            json!({ "id": 2, "token": "wrong-token", "caller": "x", "tool": "search_library", "args": { "query": "任意" } }),
        )
        .await;
        assert_eq!(response["ok"], json!(false), "{response}");
        assert_eq!(response["code"], json!("unauthorized"));
        assert!(
            response["error"]
                .as_str()
                .expect("error")
                .contains("令牌不符")
        );

        // 未知工具（编出来的名字）：拒绝（不执行）。写工具现在是真的了，
        // 得拿一个谁都不认识的名字来试。
        let response = round_trip(
            &socket,
            json!({ "id": 3, "token": token, "caller": "pi:1", "tool": "delete_everything", "args": {} }),
        )
        .await;
        assert_eq!(response["ok"], json!(false));
        assert!(
            response["error"]
                .as_str()
                .expect("error")
                .contains("未知的工具")
        );

        // 审计：新的在前——未知工具、令牌拒绝、成功，各一条。
        let audit = {
            let conn = db.lock().expect("db");
            list_audit(&conn, 10).expect("audit")
        };
        assert_eq!(audit.len(), 3, "{audit:?}");
        assert_eq!(
            (audit[0].tool.as_str(), audit[0].ok),
            ("delete_everything", false)
        );
        assert_eq!(
            (audit[1].tool.as_str(), audit[1].ok),
            ("search_library", false)
        );
        assert!(audit[1].error.contains("令牌不符"));
        assert_eq!(
            (
                audit[2].tool.as_str(),
                audit[2].ok,
                audit[2].caller.as_str()
            ),
            ("get_session_context", true, "pi:1")
        );
        assert!(audit[2].result_chars > 0);

        // 停掉：运行时文件与 socket 都删了。
        bridge.shutdown();
        assert!(!dir.path().join(RUNTIME_FILE).exists());
        assert!(!dir.path().join(SOCKET_FILE).exists());
    }

    #[tokio::test]
    async fn a_scoped_session_is_enforced_over_the_socket_and_rejections_are_audited() {
        let (conn, dir) = migrated();
        seed_paper(&conn, 1, "Attention Is All You Need");
        seed_paper(&conn, 2, "Attention Is All You Need（另存）");
        // 文献 1 的文档级会话（id 100）。
        conn.execute(
            "INSERT INTO chat_sessions(id, paper_id, kind, title, scope, collection_id)
             VALUES (100, 1, 'paper', '文献会话', 'document', NULL)",
            [],
        )
        .expect("session");
        let db = Arc::new(Db::new(conn));
        let bridge = Bridge::start(
            dir.path(),
            dir.path().join("library"),
            Arc::clone(&db),
            Arc::new(UiContext::new()),
            Arc::new(PermissionHub::new()),
        )
        .expect("start");
        let runtime: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.path().join(RUNTIME_FILE)).expect("runtime file"),
        )
        .expect("runtime json");
        let socket = runtime["socket"].as_str().expect("socket").to_string();
        let token = runtime["token"].as_str().expect("token").to_string();

        // 文档级会话读自己这篇：照常。
        let response = round_trip(
            &socket,
            json!({ "id": 1, "token": token, "caller": "pi:1", "session_id": 100,
                    "tool": "read_notes", "args": { "paper_id": 1 } }),
        )
        .await;
        assert_eq!(response["ok"], json!(true), "{response}");

        // 同一个会话读别的文献：拒绝，错误里说明作用域与审计。
        let response = round_trip(
            &socket,
            json!({ "id": 2, "token": token, "caller": "pi:1", "session_id": 100,
                    "tool": "read_notes", "args": { "paper_id": 2 } }),
        )
        .await;
        assert_eq!(response["ok"], json!(false), "{response}");
        let error = response["error"].as_str().expect("error");
        assert!(
            error.contains("越权") && error.contains("已拒绝并记录审计"),
            "{error}"
        );

        // 不带会话 id 的老调用方：软件级，两篇都读得到。
        let response = round_trip(
            &socket,
            json!({ "id": 3, "token": token, "caller": "pi:1",
                    "tool": "read_notes", "args": { "paper_id": 2 } }),
        )
        .await;
        assert_eq!(response["ok"], json!(true), "{response}");

        // 审计：新的在前——两次成功，中间那条越权拒绝带着原文错误。
        let audit = {
            let conn = db.lock().expect("db");
            list_audit(&conn, 10).expect("audit")
        };
        assert_eq!(audit.len(), 3, "{audit:?}");
        assert_eq!((audit[0].tool.as_str(), audit[0].ok), ("read_notes", true));
        assert_eq!((audit[1].tool.as_str(), audit[1].ok), ("read_notes", false));
        assert!(
            audit[1].error.contains("越权") && audit[1].error.contains("记录审计"),
            "{}",
            audit[1].error
        );
        assert_eq!((audit[2].tool.as_str(), audit[2].ok), ("read_notes", true));

        bridge.shutdown();
    }
}
