use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex as AsyncMutex, Notify, oneshot};
use tokio::time::timeout;

const READY_TIMEOUT: Duration = Duration::from_secs(20);
const PARSE_TIMEOUT: Duration = Duration::from_secs(600);
const BUNDLE_SCHEMA: u8 = 1;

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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BundleManifest {
    schema: u8,
    runtime_archive: String,
    runtime_sha256: String,
    #[serde(default)]
    models_archive: Option<String>,
    #[serde(default)]
    models_sha256: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
struct StageMarker {
    schema: u8,
    sha256: String,
}

#[derive(Debug, Clone)]
struct RuntimePaths {
    mineru_home: PathBuf,
    python: PathBuf,
}

struct Running {
    child: Child,
    stdin: ChildStdin,
    pending: Pending,
}

pub struct Runtime {
    resource_root: PathBuf,
    data_root: PathBuf,
    log_path: PathBuf,
    process: AsyncMutex<Option<Running>>,
}

impl Runtime {
    pub fn new(resource_root: PathBuf, data_root: PathBuf, log_path: PathBuf) -> Self {
        Self {
            resource_root,
            data_root,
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
        let resource_root = std::env::var("PAPER_READER_MINERU_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|_| self.resource_root.clone());
        let mineru_home = std::env::var("PAPER_READER_MINERU_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| self.data_root.clone());
        let paths = {
            let resource_root = resource_root.clone();
            let data_root = mineru_home.clone();
            let home_override = std::env::var_os("PAPER_READER_MINERU_HOME").is_some();
            tokio::task::spawn_blocking(move || {
                stage_paths(&resource_root, &data_root, home_override)
            })
            .await
            .map_err(|e| format!("MinerU staging task 失败：{e}"))??
        };
        let script = resource_root.join("runtime").join("parse_worker.py");
        let python = std::env::var("PAPER_READER_MINERU_PYTHON")
            .map(PathBuf::from)
            .unwrap_or(paths.python);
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
        command.envs(worker_environment(&paths.mineru_home)?);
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

fn stage_paths(
    resource_root: &Path,
    data_root: &Path,
    home_override: bool,
) -> Result<RuntimePaths, String> {
    let script = resource_root.join("runtime").join("parse_worker.py");
    let manifest_path = resource_root.join("bundle.json");
    if !manifest_path.is_file() {
        if !script.is_file() {
            return Err(format!("MinerU worker 脚本不存在：{}", script.display()));
        }
        let mineru_home = if home_override {
            data_root.to_path_buf()
        } else {
            resource_root.to_path_buf()
        };
        let staged_python = python_path(data_root);
        let resource_python = python_path(resource_root);
        let python = if staged_python.is_file() {
            staged_python
        } else if resource_python.is_file() {
            resource_python
        } else {
            system_python()
        };
        return Ok(RuntimePaths {
            mineru_home,
            python,
        });
    }

    let manifest: BundleManifest = serde_json::from_str(
        &std::fs::read_to_string(&manifest_path)
            .map_err(|e| format!("读取 MinerU bundle 清单失败：{e}"))?,
    )
    .map_err(|e| format!("解析 MinerU bundle 清单失败：{e}"))?;
    if manifest.schema != BUNDLE_SCHEMA {
        return Err(format!("MinerU bundle 清单版本不支持：{}", manifest.schema));
    }

    ensure_private_directory(data_root)?;
    stage_archive(
        resource_root,
        data_root,
        "runtime",
        &manifest.runtime_archive,
        &manifest.runtime_sha256,
        "python",
    )?;
    if let (Some(archive), Some(hash)) = (manifest.models_archive, manifest.models_sha256) {
        stage_archive(
            resource_root,
            data_root,
            "models",
            &archive,
            &hash,
            "MinerU-4.5_models_onnx",
        )?;
    }

    Ok(RuntimePaths {
        mineru_home: data_root.to_path_buf(),
        python: python_path(data_root),
    })
}

fn stage_archive(
    resource_root: &Path,
    data_root: &Path,
    component: &str,
    archive_name: &str,
    expected_hash: &str,
    expected_entry: &str,
) -> Result<(), String> {
    let archive_path = resource_root.join(archive_name);
    if !archive_path.is_file() {
        return Err(format!("MinerU 归档不存在：{}", archive_path.display()));
    }
    let final_path = data_root.join(component);
    let marker_path = final_path.join(".stage.json");
    let expected_hash = expected_hash.to_lowercase();
    if final_path.is_dir()
        && let Ok(marker) = std::fs::read_to_string(&marker_path)
        && let Ok(marker) = serde_json::from_str::<StageMarker>(&marker)
        && marker
            == (StageMarker {
                schema: BUNDLE_SCHEMA,
                sha256: expected_hash.clone(),
            })
        && final_path.join(expected_entry).exists()
    {
        return Ok(());
    }

    let actual_hash = file_sha256(&archive_path)?;
    if actual_hash != expected_hash {
        return Err(format!(
            "MinerU 归档指纹不匹配：{}（期望 {}，实际 {}）",
            archive_name, expected_hash, actual_hash
        ));
    }

    let temporary_path = data_root.join(format!(".{component}.unpacking.{}", std::process::id()));
    std::fs::remove_dir_all(&temporary_path).ok();
    ensure_private_directory(&temporary_path)?;
    let archive_file =
        std::fs::File::open(&archive_path).map_err(|e| format!("打开 MinerU 归档失败：{e}"))?;
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(archive_file));
    archive.set_preserve_permissions(true);
    archive
        .unpack(&temporary_path)
        .map_err(|e| format!("解压 MinerU 归档失败：{archive_name}：{e}"))?;
    if !temporary_path.join(expected_entry).exists() {
        std::fs::remove_dir_all(&temporary_path).ok();
        return Err(format!(
            "MinerU 归档形状不正确：{} 缺少 {expected_entry}",
            archive_name
        ));
    }

    if final_path.exists() {
        std::fs::remove_dir_all(&final_path)
            .map_err(|e| format!("替换 MinerU {component} 失败：{e}"))?;
    }
    std::fs::rename(&temporary_path, &final_path)
        .map_err(|e| format!("落位 MinerU {component} 失败：{e}"))?;
    let marker = StageMarker {
        schema: BUNDLE_SCHEMA,
        sha256: expected_hash,
    };
    let marker_json =
        serde_json::to_vec(&marker).map_err(|e| format!("序列化 MinerU staging 标记失败：{e}"))?;
    std::fs::write(&marker_path, marker_json)
        .map_err(|e| format!("写入 MinerU staging 标记失败：{e}"))?;
    Ok(())
}

fn ensure_private_directory(path: &Path) -> Result<(), String> {
    std::fs::create_dir_all(path).map_err(|e| format!("创建 MinerU 目录失败：{e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("设置 MinerU 目录权限失败：{e}"))?;
    }
    Ok(())
}

fn file_sha256(path: &Path) -> Result<String, String> {
    let mut file = std::fs::File::open(path).map_err(|e| format!("打开 MinerU 归档失败：{e}"))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|e| format!("读取 MinerU 归档失败：{e}"))?;
    let digest = Sha256::digest(&bytes);
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    Ok(hex)
}

fn python_path(root: &Path) -> PathBuf {
    if cfg!(windows) {
        root.join("runtime").join("python").join("python.exe")
    } else {
        root.join("runtime")
            .join("python")
            .join("bin")
            .join("python3")
    }
}

fn system_python() -> PathBuf {
    if cfg!(windows) {
        PathBuf::from("python")
    } else {
        PathBuf::from("python3")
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

    fn write_fixture_archive(path: &Path, entry: &str, content: &str) {
        use flate2::Compression;
        use flate2::write::GzEncoder;
        use std::io::Write as _;
        use tar::Builder;
        use tar::Header;

        let file = std::fs::File::create(path).expect("create archive");
        let encoder = GzEncoder::new(file, Compression::default());
        let mut archive = Builder::new(encoder);
        let mut header = Header::new_gnu();
        header.set_size(content.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        archive
            .append_data(&mut header, entry, content.as_bytes())
            .expect("append fixture");
        archive
            .into_inner()
            .expect("finish tar")
            .finish()
            .expect("finish gzip")
            .flush()
            .expect("flush gzip");
    }

    #[test]
    #[ignore = "requires a locally staged MinerU bundle and interpreter"]
    fn parses_two_fixture_pages_with_basic_onnx() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("mineru");
        let mineru = Runtime::new(
            root,
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../.tmp/mineru-staged")
                .to_path_buf(),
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

    #[test]
    fn stage_archive_unpacks_hash_verified_and_is_idempotent() {
        let dir = tempfile::tempdir().expect("tempdir");
        let resource = dir.path().join("resource");
        let data = dir.path().join("data");
        std::fs::create_dir_all(&resource).expect("mkdir resource");
        let archive = resource.join("runtime.tar.gz");
        write_fixture_archive(&archive, "python/ready.txt", "ready");
        let hash = file_sha256(&archive).expect("hash");

        stage_archive(
            &resource,
            &data,
            "runtime",
            "runtime.tar.gz",
            &hash,
            "python",
        )
        .expect("stage runtime");
        assert_eq!(
            std::fs::read_to_string(data.join("runtime/python/ready.txt")).expect("read staged"),
            "ready"
        );
        assert!(data.join("runtime/.stage.json").is_file());

        stage_archive(
            &resource,
            &data,
            "runtime",
            "runtime.tar.gz",
            &hash,
            "python",
        )
        .expect("stage runtime again");
    }

    #[test]
    fn stage_archive_rejects_hash_mismatch_without_writing_final() {
        let dir = tempfile::tempdir().expect("tempdir");
        let resource = dir.path().join("resource");
        let data = dir.path().join("data");
        std::fs::create_dir_all(&resource).expect("mkdir resource");
        let archive = resource.join("runtime.tar.gz");
        write_fixture_archive(&archive, "python/ready.txt", "ready");

        let error = stage_archive(
            &resource,
            &data,
            "runtime",
            "runtime.tar.gz",
            "0000000000000000000000000000000000000000000000000000000000000000",
            "python",
        )
        .expect_err("hash must reject");
        assert!(error.contains("指纹不匹配"), "{error}");
        assert!(!data.join("runtime").exists());
    }

    #[test]
    fn resource_layout_without_bundle_stays_development_compatible() {
        let dir = tempfile::tempdir().expect("tempdir");
        let resource = dir.path().join("resource");
        std::fs::create_dir_all(resource.join("runtime")).expect("mkdir runtime");
        std::fs::write(resource.join("runtime/parse_worker.py"), "# worker").expect("worker");

        let paths = stage_paths(&resource, &dir.path().join("data"), false).expect("paths");
        assert_eq!(paths.mineru_home, resource);
        assert_eq!(paths.python, system_python());
    }

    #[test]
    fn python_path_matches_platform_executable_name() {
        let path = python_path(Path::new("/app"));
        if cfg!(windows) {
            assert!(path.ends_with("python.exe"));
        } else {
            assert!(path.ends_with("bin/python3"));
        }
    }
}
