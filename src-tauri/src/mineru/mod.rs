use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex as AsyncMutex, Notify, oneshot};
use tokio::time::timeout;

const READY_TIMEOUT: Duration = Duration::from_secs(20);
const PARSE_TIMEOUT: Duration = Duration::from_secs(600);

pub type MineruPage = crate::paper::pages::PageTextInput;

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WorkerEvent {
    Ready {
        protocol: u8,
    },
    ParseDone {
        id: String,
        #[serde(default)]
        pages: Vec<MineruPage>,
    },
    ParseError {
        id: String,
        message: String,
    },
    Fatal {
        message: String,
    },
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WorkerRequest {
    Parse {
        id: String,
        path: String,
        pages: String,
    },
    Shutdown,
}

type Pending = Arc<AsyncMutex<HashMap<String, oneshot::Sender<WorkerEvent>>>>;

struct Running {
    child: Child,
    stdin: ChildStdin,
    pending: Pending,
}

pub struct Runtime {
    root: PathBuf,
    log_path: PathBuf,
    process: AsyncMutex<Option<Running>>,
}

impl Runtime {
    pub fn new(root: PathBuf, log_path: PathBuf) -> Self {
        Self {
            root,
            log_path,
            process: AsyncMutex::new(None),
        }
    }

    pub async fn status(&self) -> &'static str {
        let process = self.process.lock().await;
        if process.is_some() {
            "ready"
        } else {
            "stopped"
        }
    }

    pub async fn shutdown(&self) {
        let mut process = self.process.lock().await;
        if let Some(running) = process.as_mut() {
            stop_running(running).await;
        }
        *process = None;
    }

    pub async fn parse(&self, pdf_path: &Path) -> Result<Vec<MineruPage>, String> {
        let mut process = self.process.lock().await;
        if process.is_none() {
            *process = Some(self.spawn_running().await?);
        }
        let running = process.as_mut().expect("MinerU worker was just spawned");
        let id = next_request_id();
        let expected_id = id.clone();
        let (sender, receiver) = oneshot::channel();
        running.pending.lock().await.insert(id.clone(), sender);
        let request = serde_json::to_vec(&WorkerRequest::Parse {
            id,
            path: pdf_path.to_string_lossy().to_string(),
            pages: "all".to_string(),
        })
        .map_err(|e| format!("序列化 MinerU 请求失败：{e}"))?;
        running
            .stdin
            .write_all(&request)
            .await
            .map_err(|e| format!("发送 MinerU 请求失败：{e}"))?;
        running
            .stdin
            .write_all(b"\n")
            .await
            .map_err(|e| format!("发送 MinerU 请求失败：{e}"))?;
        running
            .stdin
            .flush()
            .await
            .map_err(|e| format!("刷新 MinerU 请求失败：{e}"))?;

        match timeout(PARSE_TIMEOUT, receiver).await {
            Ok(Ok(WorkerEvent::ParseDone { id, pages })) => {
                if id == expected_id {
                    Ok(pages)
                } else {
                    Err(format!("MinerU 返回了未知请求 ID：{id}"))
                }
            }
            Ok(Ok(WorkerEvent::ParseError { id, message })) => {
                if id == expected_id {
                    Err(format!("MinerU 解析失败（请求 {id}）：{message}"))
                } else {
                    Err(format!("MinerU 返回了未知请求 ID：{id}"))
                }
            }
            Ok(Ok(WorkerEvent::Fatal { message })) => Err(format!("MinerU worker 崩溃：{message}")),
            Ok(Ok(WorkerEvent::Ready { protocol })) => {
                Err(format!("MinerU worker 重复握手：protocol={protocol}"))
            }
            Ok(Err(_)) => Err("MinerU worker 在解析前退出".to_string()),
            Err(_) => {
                if let Some(running) = process.as_mut() {
                    stop_running(running).await;
                }
                *process = None;
                Err("MinerU 解析超时（10 分钟）".to_string())
            }
        }
    }

    async fn spawn_running(&self) -> Result<Running, String> {
        let root = std::env::var("PAPER_READER_MINERU_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|_| self.root.clone());
        let mineru_home = std::env::var("PAPER_READER_MINERU_HOME")
            .map(PathBuf::from)
            .unwrap_or(root.clone());
        let script = root.join("runtime").join("parse_worker.py");
        let python = std::env::var("PAPER_READER_MINERU_PYTHON")
            .map(PathBuf::from)
            .unwrap_or_else(|_| {
                root.join("runtime")
                    .join("python")
                    .join("bin")
                    .join("python3")
            });
        let python = if python.is_file() {
            python
        } else {
            PathBuf::from("python3")
        };
        if !script.is_file() {
            return Err(format!("MinerU worker 脚本不存在：{}", script.display()));
        }

        let mut command = Command::new(python);
        command.arg(&script);
        command.stdin(Stdio::piped());
        command.stdout(Stdio::piped());
        if let Some(parent) = self.log_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建 MinerU 日志目录失败：{e}"))?;
        }
        let log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.log_path)
            .map_err(|e| format!("打开 MinerU 日志失败：{e}"))?;
        command.stderr(Stdio::from(log));
        command.env_clear();
        command.envs(worker_environment(&mineru_home)?);
        command.kill_on_drop(true);
        #[cfg(windows)]
        {
            command.creation_flags(0x0800_0000);
        }

        let mut child = command
            .spawn()
            .map_err(|e| format!("启动 MinerU worker 失败：{e}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "MinerU worker 未提供 stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "MinerU worker 未提供 stdout".to_string())?;
        let pending: Pending = Arc::new(AsyncMutex::new(HashMap::new()));
        let (ready_sender, ready_receiver) = oneshot::channel::<()>();
        let mut ready_sender = Some(ready_sender);
        let read_pending = Arc::clone(&pending);
        let exited = Arc::new(Notify::new());
        let read_exited = Arc::clone(&exited);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let event: WorkerEvent = match serde_json::from_str(&line) {
                    Ok(event) => event,
                    Err(_) => continue,
                };
                match event {
                    WorkerEvent::Ready { .. } => {
                        if let Some(sender) = ready_sender.take() {
                            let _ = sender.send(());
                        }
                    }
                    event @ (WorkerEvent::ParseDone { .. } | WorkerEvent::ParseError { .. }) => {
                        let id = match &event {
                            WorkerEvent::ParseDone { id, .. } => id.clone(),
                            WorkerEvent::ParseError { id, .. } => id.clone(),
                            _ => String::new(),
                        };
                        if let Some(sender) = read_pending.lock().await.remove(&id) {
                            let _ = sender.send(event);
                        }
                    }
                    WorkerEvent::Fatal { message } => {
                        let senders: Vec<_> =
                            read_pending.lock().await.drain().map(|(_, v)| v).collect();
                        for sender in senders {
                            let _ = sender.send(WorkerEvent::Fatal {
                                message: message.clone(),
                            });
                        }
                    }
                }
            }
            let senders: Vec<_> = read_pending.lock().await.drain().map(|(_, v)| v).collect();
            for sender in senders {
                let _ = sender.send(WorkerEvent::Fatal {
                    message: "worker stdout closed".to_string(),
                });
            }
            read_exited.notify_one();
        });

        let wait_exited = Arc::clone(&exited);
        let ready = timeout(READY_TIMEOUT, async {
            tokio::select! {
                _ = wait_exited.notified() => Err("MinerU worker 启动后退出".to_string()),
                result = ready_receiver => result.map_err(|_| "MinerU worker 握手中断".to_string()),
            }
        })
        .await
        .map_err(|_| "MinerU worker 握手超时".to_string())?;
        if let Err(message) = ready {
            let _ = child.start_kill();
            return Err(message);
        }

        Ok(Running {
            child,
            stdin,
            pending,
        })
    }
}

fn worker_environment(mineru_home: &Path) -> Result<HashMap<String, String>, String> {
    let mut environment = HashMap::new();
    let path = std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".to_string());
    environment.insert("PATH".to_string(), path);
    if let Ok(home) = std::env::var("HOME") {
        environment.insert("HOME".to_string(), home);
    }
    if let Ok(user) = std::env::var("USER") {
        environment.insert("USER".to_string(), user);
    }
    if let Ok(logname) = std::env::var("LOGNAME") {
        environment.insert("LOGNAME".to_string(), logname);
    }
    if let Ok(tmpdir) = std::env::var("TMPDIR") {
        environment.insert("TMPDIR".to_string(), tmpdir);
    }
    if cfg!(windows) {
        for name in [
            "SystemRoot",
            "TEMP",
            "TMP",
            "APPDATA",
            "LOCALAPPDATA",
            "ProgramData",
        ] {
            if let Ok(value) = std::env::var(name) {
                environment.insert(name.to_string(), value);
            }
        }
    }
    environment.insert(
        "MINERU_HOME".to_string(),
        mineru_home.to_string_lossy().to_string(),
    );
    environment.insert("MINERU_MODEL_SOURCE".to_string(), "local".to_string());
    environment.insert("MINERU_MODEL_SMALL_BACKEND".to_string(), "onnx".to_string());
    environment.insert("MINERU_MODEL_ONNX_DEVICE".to_string(), "cpu".to_string());
    environment.insert(
        "MINERU_UPDATE_CHECK_ENABLED".to_string(),
        "false".to_string(),
    );
    environment.insert("PYTHONUNBUFFERED".to_string(), "1".to_string());
    environment.insert("PYTHONIOENCODING".to_string(), "utf-8".to_string());
    Ok(environment)
}

async fn stop_running(running: &mut Running) {
    let request = serde_json::to_vec(&WorkerRequest::Shutdown).ok();
    if let Some(request) = request {
        let _ = running.stdin.write_all(&request).await;
        let _ = running.stdin.write_all(b"\n").await;
        let _ = running.stdin.flush().await;
    }
    let _ = running.stdin.shutdown().await;
    if timeout(Duration::from_secs(3), running.child.wait())
        .await
        .is_err()
    {
        let _ = running.child.start_kill();
        let _ = running.child.wait().await;
    }
}

fn next_request_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static REQUESTS: AtomicU64 = AtomicU64::new(1);
    let value = REQUESTS.fetch_add(1, Ordering::Relaxed);
    format!("mineru-{value}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires a locally staged MinerU bundle and interpreter"]
    fn parses_two_fixture_pages_with_basic_onnx() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("mineru");
        let mineru = Runtime::new(
            root,
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../.tmp/mineru-test.log")
                .canonicalize()
                .unwrap_or_else(|_| Path::new("../../.tmp/mineru-test.log").to_path_buf()),
        );
        let pdf = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/1706.03762.pdf");
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        let pages = runtime.block_on(mineru.parse(&pdf)).expect("parse fixture");
        assert_eq!(pages.len(), 15);
        assert!(pages[0].text.contains("Attention Is All You Need"));
        runtime.block_on(mineru.shutdown());
    }

    #[test]
    fn worker_environment_forces_local_cpu_onnx() {
        let environment = worker_environment(Path::new("/mineru")).expect("environment");
        assert_eq!(environment["MINERU_MODEL_SOURCE"], "local");
        assert_eq!(environment["MINERU_MODEL_SMALL_BACKEND"], "onnx");
        assert_eq!(environment["MINERU_MODEL_ONNX_DEVICE"], "cpu");
    }
}
