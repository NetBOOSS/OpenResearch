//! 阶段 A e/h 的探针：一个不开窗口的最小 Tauri 应用。
//!
//! 打包成 .app 后用 `open`（LaunchServices，等同 Dock/Finder 启动）跑起来，它会：
//! 1. 记录自己的环境（PATH 摘要、环境变量名）——验证打包版 .app 里没有 shell 配置的目录；
//! 2. 按设计 4.3 的发现顺序找 claude / pi / node：PATH → 固定目录 → 登录 shell；
//! 3. 启动打进包里的 sidecar（externalBin，即 SEA 单文件）量冷启动，并跑一轮真模型；
//! 结果写到 /tmp/pr_smoke/p2a/app-probe.json 后退出。

use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::time::Instant;

fn which_in_path(name: &str, path_value: &str) -> Option<String> {
    for dir in path_value.split(':') {
        if dir.is_empty() {
            continue;
        }
        let candidate = PathBuf::from(dir).join(name);
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

fn fixed_dir_probe(name: &str) -> Vec<String> {
    let home = std::env::var("HOME").unwrap_or_default();
    let mut dirs = vec![
        format!("{home}/.local/bin"),
        "/opt/homebrew/bin".to_string(),
        "/usr/local/bin".to_string(),
    ];
    // ~/.nvm/versions/node/*/bin
    if let Ok(entries) = fs::read_dir(format!("{home}/.nvm/versions/node")) {
        let mut nodes: Vec<_> = entries.flatten().map(|e| e.path()).collect();
        nodes.sort();
        for node_dir in nodes {
            dirs.push(node_dir.join("bin").to_string_lossy().into_owned());
        }
    }
    dirs.into_iter()
        .map(|dir| PathBuf::from(dir).join(name))
        .filter(|candidate| candidate.is_file())
        .map(|candidate| candidate.to_string_lossy().into_owned())
        .collect()
}

fn run_capture(command: &mut Command) -> (Option<i32>, String, String, u128) {
    let started = Instant::now();
    let output = command.output();
    let elapsed = started.elapsed().as_millis();
    match output {
        Ok(output) => (
            Some(output.status.code().unwrap_or(-1)),
            String::from_utf8_lossy(&output.stdout).trim().to_string(),
            String::from_utf8_lossy(&output.stderr).trim().to_string(),
            elapsed,
        ),
        Err(error) => (None, String::new(), error.to_string(), elapsed),
    }
}

/// PATH 摘要：探针输出会进仓库，所以只记「与 CLI 发现有关的目录」（家目录写成 `~`），
/// 其余条目只计数——不把 owner 终端里其他工程的工具链目录抄进证据。
fn path_summary(path_value: &str) -> serde_json::Value {
    let home = std::env::var("HOME").unwrap_or_default();
    let entries: Vec<&str> = path_value.split(':').filter(|dir| !dir.is_empty()).collect();
    let is_discovery_dir = |dir: &str| {
        dir.ends_with("/.local/bin")
            || dir.contains("/.nvm/")
            || dir.contains("/homebrew/")
            || matches!(dir, "/usr/local/bin" | "/usr/bin" | "/bin" | "/usr/sbin" | "/sbin")
    };
    let discovery_dirs: Vec<String> = entries
        .iter()
        .filter(|dir| is_discovery_dir(dir))
        .map(|dir| dir.replace(&home, "~"))
        .collect();
    serde_json::json!({
        "entryCount": entries.len(),
        "discoveryDirs": discovery_dirs,
    })
}

fn main() {
    tauri::Builder::default()
        .setup(|_app| {
            let report = probe();
            let _ = fs::create_dir_all("/tmp/pr_smoke/p2a");
            fs::write(
                "/tmp/pr_smoke/p2a/app-probe.json",
                serde_json::to_string_pretty(&report).unwrap_or_default(),
            )
            .ok();
            std::process::exit(0);
        })
        .run(tauri::generate_context!())
        .expect("run p2a mini");
}

fn probe() -> serde_json::Value {
    let path_value = std::env::var("PATH").unwrap_or_default();
    let mut discovery = serde_json::json!({});
    for name in ["claude", "pi", "node"] {
        discovery[name] = serde_json::json!({
            "path": which_in_path(name, &path_value),
            "fixedDirs": fixed_dir_probe(name),
            "loginShell": {
                "command": format!("zsh -l -i -c 'command -v {name}'"),
                "result": run_capture(Command::new("zsh").args(["-l", "-i", "-c", &format!("command -v {name}")]))
                    .1,
            },
        });
    }

    // sidecar：externalBin 与主程序同目录（Contents/MacOS）
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(|dir| dir.to_path_buf()));
    let sidecar = exe_dir.map(|dir| dir.join("paper-reader-agent"));
    let sidecar_report = match sidecar {
        Some(sidecar) if sidecar.is_file() => {
            let (code, stdout, stderr, selftest_ms) =
                run_capture(Command::new(&sidecar).arg("--selftest"));
            let (ask_code, ask_stdout, ask_stderr, ask_ms) = run_capture(
                Command::new(&sidecar)
                    .args(["--ask", "用一句话说明什么是知识蒸馏。"]),
            );
            serde_json::json!({
                "path": sidecar.to_string_lossy(),
                "selftest": { "exit": code, "ms": selftest_ms, "stdout": stdout, "stderr": stderr },
                "ask": { "exit": ask_code, "ms": ask_ms, "stdout": ask_stdout, "stderrHead": ask_stderr.chars().take(300).collect::<String>() },
            })
        }
        _ => serde_json::json!({ "error": "sidecar 不在主程序同目录" }),
    };

    serde_json::json!({
        "context": {
            "argv0": std::env::args().next(),
            "cwd": std::env::current_dir().ok(),
            "exe": std::env::current_exe().ok(),
            // 只记条数与发现相关目录，不记整条 PATH（见 path_summary）。
            "PATH": path_summary(&path_value),
            "envKeys": std::env::vars().map(|(key, _)| key).collect::<Vec<_>>(),
        },
        "discovery": discovery,
        "sidecar": sidecar_report,
        "finishedAt": chrono_now(),
    })
}

fn chrono_now() -> String {
    // 不引 chrono；用 SystemTime 的毫秒数即可，报告侧换算。
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or_default();
    millis.to_string()
}
