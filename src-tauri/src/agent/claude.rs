//! ClaudeCliBackend（二期 C5，设计 4.3）：可选外接——起 `claude` CLI 的常驻子进程跑对话。
//!
//! 和 pi 的根本差别：claude 自己记会话（`--resume <session_id>` 续接），应用不再每轮发历史；
//! 只有 claude 新起一个会话、而会话里已经有对话时（从科研助手 / 直连切换过来，或第一轮就
//! 降级过），把最近的几条随第一条消息带过去一次（见 [`with_handoff`]）。应用仍是聊天记录的
//! 权威副本（落 chat_messages），claude 的会话号记在 chat_sessions.agent_session_id。
//!
//! 几条 A 阶段（P2A g / h / i）验证过、这里照做的要点：
//!
//! - 参数组合固定：`-p --input-format stream-json --output-format stream-json --verbose
//!   --include-partial-messages --strict-mcp-config --tools "" --permission-mode dontAsk
//!   --permission-prompts none`。工作目录是一个空的固定目录；不用 `--bare`（认证与路由来自用户级
//!   配置，要留着），不传 `--model`（模型名从 init 事件读）。
//! - 环境自己构造：只给 HOME / USER / LOGNAME / SHELL / TMPDIR，PATH 只有系统目录加 CLI 所在目录。
//!   从终端 `open` 出来的应用带着 20 多个 `ANTHROPIC_*` / `CLAUDE_CODE_*` 变量，继承过来会盖掉
//!   用户级配置（P2A-h 实测 112 个变量里有 25 个）。
//! - 进程常驻：一个进程服务一个会话（角色提示随进程），同一会话的后续轮次直接往 stdin 写；
//!   换会话就换进程，带 `--resume`。冷启动 P50 约 5.8 s，常驻约 1.8 s。
//! - init 事件是 `type:"system", subtype:"init"`，模型名在 `model` 字段；stderr 上的
//!   `[claude-code:unrecognized_model]` 警告无害，容忍（stderr 只落日志，不进界面）。
//!
//! CLI 的发现顺序见 [`discover`]。找不到不阻塞默认的 pi 路线：状态标「未检测到」，
//! 选了 Claude 的那一轮按降级规则改走直连。

use std::borrow::Cow;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::mpsc;
use tokio::time::{Sleep, sleep, timeout};
use tokio_util::sync::CancellationToken;

use crate::agent::backend::{
    AgentBackend, AgentError, AgentEvent, AgentKind, BackendTurn, EventSink, FailureKind, StopKind,
    TurnFuture, TurnOutcome, TurnUsage,
};
use crate::agent::pi::Watchdog;
use crate::sidecar::HistoryWire;

/// 设置键：设置页手填的 CLI 路径（发现顺序第 1 步）。
pub const SETTING_CLI_PATH: &str = "claude_cli_path";
/// 设置键：登录 shell 探测到的路径（第 3 步的缓存）。
pub const SETTING_SHELL_CACHE: &str = "claude_cli_shell_cache";

/// 受控参数组合里 `-p` 之后的部分（设计 4.3）；续接与角色提示另拼。
/// 二期 D 起有工具桥时再补 `--mcp-config` 与 `--allowedTools`（见 [`ClaudeCli::start`]）。
const CONTROLLED_ARGS: [&str; 12] = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--strict-mcp-config",
    "--tools",
    "",
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
];

/// MCP server 的名字：claude 把它的工具暴露成 `mcp__<名字>__<工具名>`。
const MCP_SERVER_NAME: &str = "paper_reader";
/// 有工具时放开的名字（只放开这个前缀；`--strict-mcp-config` 之外的用户配置不加载）。
const MCP_ALLOWED_TOOLS: &str = "mcp__paper_reader__*";

/// 读 CLI 版本、等登录 shell 探测的上限。
const VERSION_TIMEOUT: Duration = Duration::from_secs(10);
const SHELL_PROBE_TIMEOUT: Duration = Duration::from_secs(20);
/// 杀进程之后等它退出的上限。
const KILL_GRACE: Duration = Duration::from_secs(3);
/// claude 新起会话时带几条此前的对话（与直连轮的 12 条一致）、每条最多带多少字。
const HANDOFF_LIMIT: usize = 12;
const HANDOFF_MESSAGE_CHARS: usize = 4000;
const HANDOFF_HEAD: &str = "<prior_conversation>\n这个会话里此前已经有对话，当作已有的上下文（用户就是我，助手是此前别的模型的回答）：\n";
const HANDOFF_TAIL: &str = "</prior_conversation>\n\n";

// ---------- 发现顺序 ----------

/// 找到的 CLI。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredCli {
    pub path: PathBuf,
    /// setting（设置页手填）| fixed（固定目录）| nvm（nvm 目录）| shell（登录 shell 探测，已缓存）
    pub source: &'static str,
    /// 手填的路径不可用、改用了自动探测结果时说明一句。
    pub note: Option<String>,
}

/// 探测的结果：找到，或没找到（带一句给用户看的原因）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Discovery {
    Found(DiscoveredCli),
    Missing(String),
}

/// 探测时查的几个位置。正式运行用 [`SearchRoots::system`]；测试换成临时目录。
#[derive(Debug, Clone, Default)]
pub struct SearchRoots {
    pub home: Option<PathBuf>,
    pub local_bin: Option<PathBuf>,
    pub homebrew: Option<PathBuf>,
    pub usr_local: Option<PathBuf>,
}

impl SearchRoots {
    pub fn system() -> Self {
        SearchRoots {
            home: std::env::var_os("HOME").map(PathBuf::from),
            local_bin: None,
            homebrew: Some(PathBuf::from("/opt/homebrew/bin")),
            usr_local: Some(PathBuf::from("/usr/local/bin")),
        }
    }

    /// 固定目录与 nvm 目录下的候选，按发现顺序排。
    fn candidates(&self) -> Vec<(PathBuf, &'static str)> {
        let mut list = Vec::new();
        if let Some(home) = &self.home {
            list.push((home.join(".local/bin/claude"), "fixed"));
        }
        if let Some(dir) = &self.local_bin {
            list.push((dir.join("claude"), "fixed"));
        }
        if let Some(dir) = &self.homebrew {
            list.push((dir.join("claude"), "fixed"));
        }
        if let Some(dir) = &self.usr_local {
            list.push((dir.join("claude"), "fixed"));
        }
        // nvm：~/.nvm/versions/node/<版本>/bin/claude，版本号大的优先。
        if let Some(home) = &self.home {
            let mut versions: Vec<(Vec<u64>, PathBuf)> = Vec::new();
            if let Ok(entries) = std::fs::read_dir(home.join(".nvm/versions/node")) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    let numbers: Vec<u64> = name
                        .trim_start_matches('v')
                        .split('.')
                        .map(|piece| piece.parse().unwrap_or(0))
                        .collect();
                    if numbers.len() == 3 {
                        versions.push((numbers, entry.path().join("bin/claude")));
                    }
                }
            }
            versions.sort();
            for (_, path) in versions.into_iter().rev() {
                list.push((path, "nvm"));
            }
        }
        list
    }
}

fn is_executable(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        path.is_file()
    }
}

/// 一个路径能不能拿来起进程：绝对路径、是个可执行文件。
pub fn usable(path: &Path) -> bool {
    path.is_absolute() && is_executable(path)
}

/// 发现顺序（设计 4.3）：设置页手填 → `~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`、
/// nvm 目录 → 登录 shell 探测过的结果（缓存）。前面命中就不往后看。
/// 手填的路径不可用时照常往后找，并在 `note` 里说明。
pub fn discover(
    setting: Option<&str>,
    shell_cache: Option<&str>,
    roots: &SearchRoots,
) -> Discovery {
    let mut note = None;
    if let Some(raw) = setting.map(str::trim).filter(|raw| !raw.is_empty()) {
        let path = PathBuf::from(raw);
        if usable(&path) {
            return Discovery::Found(DiscoveredCli {
                path,
                source: "setting",
                note: None,
            });
        }
        note = Some(format!("设置里的路径不可用（不是可执行文件）：{raw}"));
    }
    let found = roots
        .candidates()
        .into_iter()
        .find(|(path, _)| usable(path))
        .map(|(path, source)| DiscoveredCli {
            path,
            source,
            note: note.clone(),
        });
    let cached = shell_cache
        .map(str::trim)
        .filter(|raw| !raw.is_empty() && usable(Path::new(raw)))
        .map(|raw| DiscoveredCli {
            path: PathBuf::from(raw),
            source: "shell",
            note: note.clone(),
        });
    match found.or(cached) {
        Some(cli) => Discovery::Found(cli),
        None => Discovery::Missing(note.unwrap_or_else(|| {
            "没找到 claude 命令。可以安装 Claude Code，或在设置里填写 claude 可执行文件的路径。"
                .into()
        })),
    }
}

/// 用登录 shell 探测一次（发现顺序第 3 步）：`$SHELL -l -i -c 'command -v claude'`。
/// 要读完全部启动文件，慢；所以只在前面都没找到时做，结果由调用方缓存
/// （见 [`SETTING_SHELL_CACHE`]）。找不到、超时都返回 None。
pub async fn probe_login_shell() -> Option<PathBuf> {
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|shell| !shell.is_empty())
        .unwrap_or_else(|| "/bin/zsh".to_string());
    probe_with(Path::new(&shell)).await
}

/// [`probe_login_shell`] 的本体：shell 可换（测试用假 shell）。
async fn probe_with(shell: &Path) -> Option<PathBuf> {
    let mut command = Command::new(shell);
    command
        .args(["-l", "-i", "-c", "command -v claude"])
        .env_clear()
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
    if let Some(home) = std::env::var_os("HOME") {
        command.env("HOME", home);
    }
    let output = timeout(SHELL_PROBE_TIMEOUT, command.output())
        .await
        .ok()?
        .ok()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let path = stdout
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    let path = PathBuf::from(path);
    usable(&path).then_some(path)
}

/// 起子进程用的干净环境（P2A-h 的教训）：只有 launchd 给的那几个变量，PATH 只有系统目录
/// 加 CLI 所在目录（npm 装的 shim 靠同一目录里的 node）。调用方先 `env_clear()` 再装进去，
/// 终端里的 `ANTHROPIC_*` / `CLAUDE_CODE_*` 一个都带不进去。
pub fn clean_env(cli: &Path) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR"]
        .iter()
        .filter_map(|key| {
            std::env::var(key)
                .ok()
                .filter(|value| !value.is_empty())
                .map(|value| (key.to_string(), value))
        })
        .collect();
    let dir = cli.parent().unwrap_or(Path::new("/"));
    env.push((
        "PATH".into(),
        format!("/usr/bin:/bin:/usr/sbin:/sbin:{}", dir.display()),
    ));
    env
}

/// 读一次 `claude --version`（同样在干净环境里）；超时或失败返回 None。
async fn version_of(cli: &Path) -> Option<String> {
    let output = timeout(
        VERSION_TIMEOUT,
        Command::new(cli)
            .arg("--version")
            .env_clear()
            .envs(clean_env(cli))
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!text.is_empty()).then_some(text)
}

// ---------- 一行输出 ----------

/// stdout 的一行：一个 JSON 对象；不是的（空行、杂音）忽略。
fn parse(line: &str) -> Option<Value> {
    serde_json::from_str::<Value>(line)
        .ok()
        .filter(Value::is_object)
}

/// 一行输出处理完之后这一轮该怎么办。
// `Result` 装着完整的 TurnOutcome（两百来个字节），另一支是空的。一轮里它只在栈上过一遍，
// 为这点差距装箱不值得。
#[allow(clippy::large_enum_variant)]
enum Control {
    Keep,
    /// claude 回了 `result`：正常结束（`Done` 由调用方发）或出错。
    Result(Result<TurnOutcome, AgentError>),
}

/// 这一轮累计的状态。
#[derive(Default)]
struct Progress {
    content: String,
    reasoning: String,
    /// 先是 init 里的模型名；init 没给时取助手消息里的。
    model: Option<String>,
    usage: Option<TurnUsage>,
    /// 收到过模型的第一口输出（思考流、正文）：首包看门狗据此停表。
    seen_output: bool,
    /// 收到过这一轮的 init（进程真起来了）。
    got_init: bool,
    /// 工具调用的 id → 名字（去掉 `mcp__paper_reader__` 前缀后的）：tool_result 只有 id，
    /// 界面卡片要的是名字。
    tool_names: std::collections::HashMap<String, String>,
}

/// 按字符截断（补省略号）。
pub(super) fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        let cut: String = text.chars().take(max).collect();
        format!("{cut}…")
    }
}

/// claude 的工具名（`mcp__paper_reader__search_library`）→ 我们的工具名。
fn plain_tool_name(name: &str) -> &str {
    name.strip_prefix("mcp__")
        .and_then(|rest| rest.split_once("__").map(|(_, tool)| tool))
        .unwrap_or(name)
}

fn on_line(line: &str, progress: &mut Progress, on_event: &EventSink<'_>) -> Control {
    let Some(value) = parse(line) else {
        return Control::Keep;
    };
    match value["type"].as_str() {
        Some("stream_event") => {
            let event = &value["event"];
            if event["type"] != "content_block_delta" {
                return Control::Keep;
            }
            let delta = &event["delta"];
            match delta["type"].as_str() {
                Some("text_delta") => {
                    if let Some(text) = delta["text"].as_str() {
                        progress.seen_output = true;
                        progress.content.push_str(text);
                        on_event(AgentEvent::TextDelta {
                            content: text.to_string(),
                        });
                    }
                }
                Some("thinking_delta") => {
                    if let Some(text) = delta["thinking"].as_str() {
                        progress.seen_output = true;
                        progress.reasoning.push_str(text);
                        on_event(AgentEvent::ReasoningDelta {
                            content: text.to_string(),
                        });
                    }
                }
                _ => {}
            }
            Control::Keep
        }
        Some("assistant") => {
            let message = &value["message"];
            if progress.model.is_none()
                && let Some(model) = message["model"].as_str()
                && !model.is_empty()
            {
                progress.model = Some(model.to_string());
                on_event(AgentEvent::Model {
                    name: model.to_string(),
                });
            }
            // 整条助手消息到了，说明模型出过手（哪怕增量被丢了）。
            if let Some(blocks) = message["content"].as_array() {
                if !blocks.is_empty() {
                    progress.seen_output = true;
                }
                // 工具调用（二期 D4）：claude 的 MCP 工具名带前缀，界面上用短名。
                for block in blocks.iter().filter(|block| block["type"] == "tool_use") {
                    if let Some(name) = block["name"].as_str() {
                        let plain = plain_tool_name(name).to_string();
                        let id = block["id"].as_str().unwrap_or_default().to_string();
                        if !id.is_empty() {
                            progress.tool_names.insert(id.clone(), plain.clone());
                        }
                        progress.seen_output = true;
                        on_event(AgentEvent::ToolCall {
                            id,
                            name: plain,
                            summary: super::normalize::summarize_args(&block["input"]),
                            args: block["input"].clone(),
                        });
                    }
                }
            }
            Control::Keep
        }
        Some("user") => {
            // claude 回给工具的 user 消息：tool_result 块 = 工具执行完（二期 D5 的卡片）。
            if let Some(blocks) = value["message"]["content"].as_array() {
                for block in blocks.iter().filter(|block| block["type"] == "tool_result") {
                    let id = block["tool_use_id"].as_str().unwrap_or_default();
                    let name = progress
                        .tool_names
                        .get(id)
                        .cloned()
                        .unwrap_or_else(|| "工具".to_string());
                    // 卡片标题：结果文本的首个非空行（截 80 字），和 pi 侧（sidecar 的
                    // headlineOf）同一口径；没有就只说完成。MCP 把文本并成一段时首尾会带换行，
                    // 先 trim。
                    let text = match &block["content"] {
                        Value::String(text) => Some(text.as_str()),
                        Value::Array(parts) => parts.iter().find_map(|part| part["text"].as_str()),
                        _ => None,
                    }
                    .map(str::trim);
                    let headline = text
                        .and_then(|text| text.lines().map(str::trim).find(|line| !line.is_empty()))
                        .map(|line| truncate_chars(line, 80))
                        .unwrap_or_else(|| "完成".to_string());
                    on_event(AgentEvent::ToolResult {
                        id: id.to_string(),
                        name,
                        ok: !block["is_error"].as_bool().unwrap_or(false),
                        brief: headline,
                        // 卡片展开后看的摘要：结果的开头一段（和 pi 侧同一口径）。
                        detail: text
                            .map(|text| {
                                truncate_chars(text, crate::agent::backend::TOOL_DETAIL_CHARS)
                            })
                            .unwrap_or_default(),
                    });
                }
            }
            Control::Keep
        }
        Some("system") => {
            // 每一轮都跟着一条 init（常驻进程里也一样）：进程真起来了，模型名以它为准。
            if value["subtype"] == "init" {
                progress.got_init = true;
                if let Some(model) = value["model"].as_str().filter(|model| !model.is_empty())
                    && progress.model.as_deref() != Some(model)
                {
                    progress.model = Some(model.to_string());
                    on_event(AgentEvent::Model {
                        name: model.to_string(),
                    });
                }
            }
            Control::Keep
        }
        Some("result") => Control::Result(result_of(&value, progress)),
        _ => Control::Keep,
    }
}

/// `result` 事件 → 权威结果。正文以流式累计的为准（`result` 字段在没开增量时才有用）。
fn result_of(value: &Value, progress: &Progress) -> Result<TurnOutcome, AgentError> {
    let agent_session_id = value["session_id"].as_str().map(str::to_string);
    let usage = value["usage"]["input_tokens"]
        .as_u64()
        .zip(value["usage"]["output_tokens"].as_u64())
        .map(|(input, output)| TurnUsage { input, output });
    let subtype = value["subtype"].as_str().unwrap_or_default();
    if subtype != "success" || value["is_error"].as_bool().unwrap_or(false) {
        let raw = value["result"]
            .as_str()
            .or_else(|| value["errors"][0].as_str())
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .unwrap_or(subtype);
        let message = if raw.is_empty() {
            "claude 返回了错误".to_string()
        } else {
            raw.to_string()
        };
        return Err(AgentError::new(
            FailureKind::from_message(&message),
            message,
        ));
    }
    let content = if progress.content.is_empty() {
        value["result"].as_str().unwrap_or_default().to_string()
    } else {
        progress.content.clone()
    };
    Ok(TurnOutcome {
        stop: StopKind::Stop,
        content,
        reasoning: progress.reasoning.clone(),
        model: progress.model.clone().unwrap_or_default(),
        backend: AgentKind::Claude.label().into(),
        degraded: false,
        usage,
        error: None,
        baseline_tokens: None,
        baseline_message_count: None,
        agent_session_id,
    })
}

fn outcome_of(
    progress: &Progress,
    stop: StopKind,
    agent_session_id: Option<String>,
) -> TurnOutcome {
    TurnOutcome {
        stop,
        content: progress.content.clone(),
        reasoning: progress.reasoning.clone(),
        model: progress.model.clone().unwrap_or_default(),
        backend: AgentKind::Claude.label().into(),
        degraded: false,
        usage: progress.usage.clone(),
        error: None,
        baseline_tokens: None,
        baseline_message_count: None,
        agent_session_id,
    }
}

// ---------- 常驻进程 ----------

/// 常驻进程：服务一个会话，一轮一轮地用。
struct Resident {
    session_id: i64,
    cli: DiscoveredCli,
    /// claude 自己的会话号（下次 `--resume` 用）：起进程时带的那个，或 init 里读到的。
    claude_session_id: Option<String>,
    model: String,
    child: Child,
    stdin: ChildStdin,
    /// stdout 逐行；进程的 stdout 关了以后流结束。
    lines: mpsc::UnboundedReceiver<String>,
    /// 进程还活着（活着才留着给下一轮用）。
    alive: bool,
    /// 这个进程带没带工具（--mcp-config）：有没有工具的进程不能混用（工具集变了）。
    tools: bool,
}

impl Resident {
    fn pid(&self) -> u32 {
        self.child.id().unwrap_or(0)
    }

    /// 立刻杀掉并等它退出（卡住、取消、出错之后用）。
    async fn kill(&mut self) {
        if !self.alive {
            return;
        }
        let _ = self.child.start_kill();
        let _ = timeout(KILL_GRACE, self.child.wait()).await;
        self.alive = false;
    }

    /// 进程已经没了之后收尸：拿到它的退出方式（多半已经退了，等着只是为了读到退出码）。
    async fn reap(&mut self) -> String {
        let status = match timeout(KILL_GRACE, self.child.wait()).await {
            Ok(Ok(status)) => Some(status),
            _ => None,
        };
        self.kill().await;
        status
            .map(describe_exit)
            .unwrap_or_else(|| "被终止".to_string())
    }
}

/// 这一轮怎么结束的（循环之后的收尾按它分）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ending {
    /// claude 回了 `result`。
    Reported,
    /// 进程中途没了（或 stdout 先关了）。
    Gone,
    /// 看门狗到点：进程还在，这一轮却不动了。值 = 中断前是否有过输出。
    Stalled(bool),
    /// 用户取消：进程已经杀掉，已输出文本保留。
    Abandoned,
}

fn rearm(timer: &mut Pin<Box<Sleep>>, after: Duration) {
    timer.as_mut().reset(tokio::time::Instant::now() + after);
}

async fn write_line(stdin: &mut ChildStdin, line: &str) -> std::io::Result<()> {
    stdin.write_all(line.as_bytes()).await?;
    stdin.write_all(b"\n").await?;
    stdin.flush().await
}

fn describe_exit(status: std::process::ExitStatus) -> String {
    match status.code() {
        Some(code) => format!("退出码 {code}"),
        None => "被信号终止".to_string(),
    }
}

/// claude 新起会话（没带 `--resume`）、而会话里已经有对话：把最近的几条随这条消息带过去。
/// claude 的会话记忆从这一轮才开始，不带它就不知道之前聊过什么——从科研助手或直连切换
/// 过来的会话、第一轮就降级了的会话都是这样。只在起进程的这一轮带；之后靠 claude 自己的
/// 会话记忆（常驻进程、`--resume`），所以 claude 的会话号记下之后、中间由别的后端答的轮次
/// 不会再补（已知边界，验收报告里列了）。
fn with_handoff<'a>(history: &[HistoryWire], text: &'a str) -> Cow<'a, str> {
    if history.is_empty() {
        return Cow::Borrowed(text);
    }
    let mut sent = String::from(HANDOFF_HEAD);
    if history.len() > HANDOFF_LIMIT {
        sent.push_str(&format!(
            "（更早的 {} 条没有带。）\n",
            history.len() - HANDOFF_LIMIT
        ));
    }
    for record in history.iter().rev().take(HANDOFF_LIMIT).rev() {
        let who = if record.role == "assistant" {
            "助手"
        } else {
            "用户"
        };
        sent.push_str(&format!(
            "{who}：{}\n",
            crate::llm::error::truncate(&record.content, HANDOFF_MESSAGE_CHARS)
        ));
    }
    sent.push_str(HANDOFF_TAIL);
    sent.push_str(text);
    Cow::Owned(sent)
}

/// 发出这一轮的用户消息，然后读输出直到 `result`。
async fn drive(
    resident: &mut Resident,
    text: &str,
    cancel: &CancellationToken,
    on_event: &EventSink<'_>,
    watchdog: Watchdog,
) -> Result<TurnOutcome, AgentError> {
    let line = json!({
        "type": "user",
        "message": { "role": "user", "content": text },
    })
    .to_string();
    if let Err(error) = write_line(&mut resident.stdin, &line).await {
        resident.alive = false;
        return Err(AgentError::sidecar(format!(
            "Claude CLI 进程已退出（{error}）"
        )));
    }
    let mut first_event = Box::pin(sleep(watchdog.first_event));
    let mut idle = Box::pin(sleep(watchdog.idle));
    // 模型名先取 init 里读到的；助手消息里的只在 init 没给时补上。
    let mut progress = Progress {
        model: (!resident.model.is_empty()).then(|| resident.model.clone()),
        ..Progress::default()
    };
    let mut reported: Option<Result<TurnOutcome, AgentError>> = None;

    let ending = loop {
        tokio::select! {
            line = resident.lines.recv() => {
                let Some(line) = line else { break Ending::Gone; };
                match on_line(&line, &mut progress, on_event) {
                    Control::Keep => {
                        // 有输出之后，空闲看门狗从最后一个事件重新起算。
                        if progress.seen_output {
                            rearm(&mut idle, watchdog.idle);
                        }
                    }
                    Control::Result(found) => {
                        reported = Some(found);
                        break Ending::Reported;
                    }
                }
            }
            _ = resident.child.wait() => break Ending::Gone,
            _ = &mut first_event, if !progress.seen_output => break Ending::Stalled(false),
            _ = &mut idle, if progress.seen_output => break Ending::Stalled(true),
            _ = cancel.cancelled() => {
                on_event(AgentEvent::status("stopping", None));
                break Ending::Abandoned;
            }
        }
    };

    match ending {
        Ending::Reported => match reported.expect("result 行到了才有 Reported") {
            Ok(outcome) => {
                resident.claude_session_id = outcome
                    .agent_session_id
                    .clone()
                    .or_else(|| resident.claude_session_id.clone());
                // 留给这个会话下一轮的 Started 事件用。
                if !progress.model.as_deref().unwrap_or_default().is_empty() {
                    resident.model = progress.model.clone().unwrap_or_default();
                }
                on_event(AgentEvent::Done {
                    stop: StopKind::Stop,
                });
                Ok(outcome)
            }
            // 模型层的错误：进程还活着，但这一轮已经不可信，换一个带 --resume 重起。
            Err(error) => {
                resident.kill().await;
                Err(error)
            }
        },
        Ending::Gone => {
            // stdout 先关了、或进程没了：都按进程退了处理。
            let exit = resident.reap().await;
            Err(AgentError::sidecar(if progress.got_init {
                format!("Claude CLI 进程在回答完成前退出了（{exit}）")
            } else {
                format!("Claude CLI 启动后立即退出（{exit}）")
            }))
        }
        Ending::Stalled(after_output) => {
            resident.kill().await;
            let what = if after_output {
                format!("{} 秒没有新事件", watchdog.idle.as_secs_f64())
            } else {
                format!(
                    "{} 秒内没有返回任何内容",
                    watchdog.first_event.as_secs_f64()
                )
            };
            Err(AgentError::new(
                FailureKind::Timeout,
                format!("claude {what}（进程还在，可能卡住了）"),
            ))
        }
        Ending::Abandoned => {
            resident.kill().await;
            on_event(AgentEvent::Done {
                stop: StopKind::Aborted,
            });
            Ok(outcome_of(
                &progress,
                StopKind::Aborted,
                resident.claude_session_id.clone(),
            ))
        }
    }
}

/// stderr 只落日志（排障用），不进界面：上面可能有服务商的原话。每行最多留 400 个字符。
/// 写不进去就停（返回 None），不影响轮次。
async fn log_stderr(stderr: Option<tokio::process::ChildStderr>, path: PathBuf) -> Option<()> {
    use std::io::Write;

    let stderr = stderr?;
    let mut reader = BufReader::new(stderr);
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let trimmed = crate::llm::error::truncate(line.trim_end(), 400);
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .ok()?;
        writeln!(file, "{trimmed}").ok()?;
    }
    Some(())
}

/// Claude 后端的状态（设置页与 AI 栏显示）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeStatus {
    /// missing（没找到 CLI）| stopped（找到了，没有常驻进程）| starting（正在起）| ready（常驻进程就绪）
    pub state: &'static str,
    /// 生效的路径；没找到是空串。
    pub path: String,
    /// setting | fixed | nvm | shell；没找到是空串。
    pub source: &'static str,
    /// 版本（`claude --version` 的输出）；还没读到是 None。
    pub version: Option<String>,
    /// 常驻进程号；没有常驻进程是 None。
    pub pid: Option<u32>,
    /// 没找到时的原因 / 建议；手填路径不可用时的说明。
    pub detail: Option<String>,
}

/// Claude CLI 后端：发现结果 + 一个常驻进程 + 一套时限。
pub struct ClaudeCli {
    workspace: PathBuf,
    watchdog: Watchdog,
    resolved: Mutex<Option<Discovery>>,
    /// 探测时查的位置；None = 正式运行的那几个（见 [`SearchRoots::system`]）。
    roots: Mutex<Option<SearchRoots>>,
    /// 已知版本的 CLI 路径 → 版本（探到后不再变）。
    versions: Arc<Mutex<HashMap<PathBuf, Option<String>>>>,
    resident: tokio::sync::Mutex<Option<Resident>>,
    /// 常驻进程的号（给状态用；进程在换的时候是 None）。
    pid: Mutex<Option<u32>>,
    starting: AtomicBool,
}

impl ClaudeCli {
    /// `workspace` 是给 claude 用的空的固定工作目录（`<应用数据目录>/agent-workspace`）。
    pub fn new(workspace: PathBuf, watchdog: Watchdog) -> Arc<Self> {
        Arc::new(ClaudeCli {
            workspace,
            watchdog,
            resolved: Mutex::new(None),
            roots: Mutex::new(None),
            versions: Arc::default(),
            resident: tokio::sync::Mutex::new(None),
            pid: Mutex::new(None),
            starting: AtomicBool::new(false),
        })
    }

    /// 测试用：把探测时查的位置钉死（本机可能真装了 claude，不能让测试碰它）。
    pub fn pin_roots(&self, roots: SearchRoots) {
        *self.roots.lock().expect("claude roots lock") = Some(roots);
        *self.resolved.lock().expect("claude resolved lock") = None;
    }

    fn search_roots(&self) -> SearchRoots {
        self.roots
            .lock()
            .expect("claude roots lock")
            .clone()
            .unwrap_or_else(SearchRoots::system)
    }

    /// 按设置重探一遍（几个 stat，很快）。设置页改了路径、状态命令来问之前都调它。
    pub fn configure(&self, setting: Option<&str>, shell_cache: Option<&str>) {
        let next = discover(setting, shell_cache, &self.search_roots());
        let path = match &next {
            Discovery::Found(cli) => Some(cli.path.clone()),
            Discovery::Missing(_) => None,
        };
        let mut resolved = self.resolved.lock().expect("claude resolved lock");
        let previous = match resolved.as_ref() {
            Some(Discovery::Found(old)) => Some(old.path.clone()),
            _ => None,
        };
        *resolved = Some(next);
        drop(resolved);
        if let Some(path) = path.filter(|path| Some(path) != previous.as_ref()) {
            self.refresh_version(path);
        }
    }

    fn discovery(&self) -> Discovery {
        if let Some(found) = self.resolved.lock().expect("claude resolved lock").clone() {
            return found;
        }
        discover(None, None, &self.search_roots())
    }

    /// 找到了没有（不触发登录 shell 探测）。
    pub fn found(&self) -> bool {
        matches!(self.discovery(), Discovery::Found(_))
    }

    /// 没找到 CLI 时给原因（降级提示里用）；找到了是 None。
    pub fn missing_reason(&self) -> Option<String> {
        match self.discovery() {
            Discovery::Missing(reason) => Some(reason),
            Discovery::Found(_) => None,
        }
    }

    /// 版本只在后台读一次（`--version` 也要起进程，不挡界面）。
    fn refresh_version(&self, path: PathBuf) {
        if self
            .versions
            .lock()
            .expect("claude versions lock")
            .contains_key(&path)
        {
            return;
        }
        let versions = Arc::clone(&self.versions);
        tauri::async_runtime::spawn(async move {
            let version = version_of(&path).await;
            versions
                .lock()
                .expect("claude versions lock")
                .insert(path, version);
        });
    }

    pub fn status(&self) -> ClaudeStatus {
        let pid = *self.pid.lock().expect("claude pid lock");
        match self.discovery() {
            Discovery::Missing(reason) => ClaudeStatus {
                state: "missing",
                path: String::new(),
                source: "",
                version: None,
                pid: None,
                detail: Some(reason),
            },
            Discovery::Found(cli) => {
                let version = self
                    .versions
                    .lock()
                    .expect("claude versions lock")
                    .get(&cli.path)
                    .cloned()
                    .flatten();
                let state = if self.starting.load(Ordering::Relaxed) {
                    "starting"
                } else if pid.is_some() {
                    "ready"
                } else {
                    "stopped"
                };
                ClaudeStatus {
                    state,
                    path: cli.path.display().to_string(),
                    source: cli.source,
                    version,
                    pid,
                    detail: cli.note,
                }
            }
        }
    }

    /// 应用退出：停掉常驻进程。
    pub async fn shutdown(&self) {
        if let Some(mut resident) = self.resident.lock().await.take() {
            resident.kill().await;
        }
        *self.pid.lock().expect("claude pid lock") = None;
    }

    fn cli(&self) -> Result<DiscoveredCli, AgentError> {
        match self.discovery() {
            Discovery::Found(cli) => Ok(cli),
            Discovery::Missing(reason) => Err(AgentError::sidecar(format!(
                "未检测到 Claude CLI：{reason}"
            ))),
        }
    }

    /// 角色提示文件、stderr 日志都放在工作目录外面：工作目录保持是空的。
    fn sibling(&self, name: &str) -> PathBuf {
        self.workspace
            .parent()
            .unwrap_or(&self.workspace)
            .join(name)
    }

    /// 起一个新的常驻进程（不等 init，见函数末尾的说明）。
    async fn start(&self, cli: &DiscoveredCli, turn: &BackendTurn) -> Result<Resident, AgentError> {
        std::fs::create_dir_all(&self.workspace).map_err(|error| {
            AgentError::sidecar(format!(
                "建不了 Claude 的工作目录（{}）：{error}",
                self.workspace.display()
            ))
        })?;
        let prompt_file = self.sibling("claude-system-prompt.txt");
        std::fs::write(&prompt_file, &turn.agent_system_prompt).map_err(|error| {
            AgentError::sidecar(format!("写不了 Claude 的角色提示文件：{error}"))
        })?;
        let mut args: Vec<String> = vec!["-p".into()];
        args.extend(CONTROLLED_ARGS.iter().map(|arg| (*arg).to_string()));
        args.push("none".into());
        // 工具（二期 D4）：--mcp-config 指到 sidecar 的 mcp-serve 子命令，它再经工具桥
        // 调主应用。真 CLI 在 dontAsk 下会拒未列名的工具（D 阶段 spike 实测），要配
        // --allowedTools 放开这个前缀；--strict-mcp-config 保证只加载这一份配置。
        let tools = turn.bridge_runtime.is_some();
        if let Some(runtime) = turn.bridge_runtime.as_deref() {
            let config_file = self.sibling("claude-mcp.json");
            let config = json!({
                "mcpServers": {
                    MCP_SERVER_NAME: {
                        "command": crate::sidecar_binary_path().display().to_string(),
                        // --caller claude：审计里区分面板的 claude 与外部注册的 Agent（E7）。
                        "args": ["--mcp-serve", runtime, "--caller", "claude"],
                    }
                }
            });
            std::fs::write(&config_file, config.to_string()).map_err(|error| {
                AgentError::sidecar(format!("写不了 Claude 的 MCP 配置：{error}"))
            })?;
            args.push("--mcp-config".into());
            args.push(config_file.display().to_string());
            args.push("--allowedTools".into());
            args.push(MCP_ALLOWED_TOOLS.into());
        }
        if let Some(id) = &turn.agent_session_id {
            args.extend(["--resume".into(), id.clone()]);
        }
        args.extend([
            "--append-system-prompt-file".into(),
            prompt_file.display().to_string(),
        ]);

        let mut child = Command::new(&cli.path)
            .args(&args)
            .current_dir(&self.workspace)
            .env_clear()
            .envs(clean_env(&cli.path))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|error| AgentError::sidecar(format!("起不来 Claude CLI：{error}")))?;
        let stdin = child.stdin.take().expect("claude stdin");
        let stdout = child.stdout.take().expect("claude stdout");
        let stderr = child.stderr.take();
        let (sender, lines) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let reader = BufReader::with_capacity(256 * 1024, stdout);
            let mut lines = reader.lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if sender.send(line).is_err() {
                    break;
                }
            }
        });
        let log = self.sibling("claude-cli.log");
        tokio::spawn(log_stderr(stderr, log));

        // 不在这里等 init：`-p --input-format stream-json` 的 claude 要读到第一条用户消息才初始化
        // 这一轮、才发 init（C5 桥实测：先等 init 再写 stdin，等到超时也不会来）。所以进程一起来
        // 就交回去，init 连同后面的输出都由 drive 读；起不来 / 立刻退也在那里收口。
        Ok(Resident {
            session_id: turn.session_id,
            cli: cli.clone(),
            claude_session_id: turn.agent_session_id.clone(),
            model: String::new(),
            child,
            stdin,
            lines,
            alive: true,
            tools,
        })
    }

    async fn run(
        &self,
        turn: &BackendTurn,
        text: &str,
        cancel: &CancellationToken,
        on_event: &EventSink<'_>,
    ) -> Result<TurnOutcome, AgentError> {
        let cli = self.cli()?;
        // 常驻进程只服务一个会话：同一个会话、同一个 CLI 接着用，否则换进程。
        let mut held = self.resident.lock().await.take();
        let reuse = held.as_ref().is_some_and(|resident| {
            resident.session_id == turn.session_id
                && resident.cli.path == cli.path
                && resident.claude_session_id == turn.agent_session_id
                && resident.tools == turn.bridge_runtime.is_some()
        });
        let fresh = !reuse;
        let mut resident = if reuse {
            held.take().expect("checked above")
        } else {
            if let Some(mut old) = held.take() {
                old.kill().await;
            }
            *self.pid.lock().expect("claude pid lock") = None;
            on_event(AgentEvent::status("starting", None));
            self.starting.store(true, Ordering::Relaxed);
            let started = self.start(&cli, turn).await;
            self.starting.store(false, Ordering::Relaxed);
            started?
        };
        *self.pid.lock().expect("claude pid lock") = Some(resident.pid());
        on_event(AgentEvent::status("ready", None));
        on_event(AgentEvent::Started {
            backend: AgentKind::Claude.label().into(),
            session_ref: turn.session_ref.clone(),
            model: resident.model.clone(),
        });

        // 没带 --resume 的新进程才带此前的对话（常驻进程、续接的都不带，见 with_handoff）。
        let text = if fresh && turn.agent_session_id.is_none() {
            with_handoff(&turn.history, text)
        } else {
            Cow::Borrowed(text)
        };
        let result = drive(&mut resident, &text, cancel, on_event, self.watchdog).await;
        if result.is_ok() && resident.alive {
            // 进程留着：这个会话的下一轮直接用。
            *self.resident.lock().await = Some(resident);
        } else {
            resident.kill().await;
            *self.pid.lock().expect("claude pid lock") = None;
        }
        result
    }
}

impl AgentBackend for ClaudeCli {
    fn kind(&self) -> AgentKind {
        AgentKind::Claude
    }

    fn run_turn<'a>(
        &'a self,
        turn: &'a BackendTurn,
        text: &'a str,
        cancel: &'a CancellationToken,
        on_event: &'a EventSink<'a>,
    ) -> TurnFuture<'a> {
        Box::pin(self.run(turn, text, cancel, on_event))
    }
}

/// 测试用的假 claude CLI（AgentService 的用例也用它）。
#[cfg(test)]
pub(crate) mod test_support {
    use std::path::Path;

    /// 假的 claude CLI：按 stdin 进来的用户消息决定怎么应答。每启动一次往自己旁边的
    /// `claude.log` 追加三行：启动参数、看到的环境变量名、工作目录；收到的每条用户消息
    /// 原样追加到旁边的 `claude.users`（核对发过去了什么用）。
    pub const STUB: &str = r#"#!/bin/sh
case "$1" in
  --version) echo "stub-claude 9.9.9 (Claude Code)"; exit 0 ;;
esac
echo "start $*" >> "$0.log"
env | cut -d= -f1 | sort | tr '\n' ' ' >> "$0.log"
echo >> "$0.log"
pwd >> "$0.log"
case " $* " in
  *" --resume STUB_NO_INIT "*) exit 3 ;;
esac
printf '%s\n' '{"type":"system","subtype":"hook_started","hook_id":"h1"}'
# 和真的 claude 一样（C5 桥实测）：读到第一条用户消息才发这一轮的 init；常驻进程里每轮一条。
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$0.users"
  printf '%s\n' '{"type":"system","subtype":"init","session_id":"stub-session-1","model":"stub-claude","permissionMode":"dontAsk","tools":[],"mcp_servers":[]}'
  case "$line" in
    *STUB_QUIET*) exec sleep 60 ;;
    *STUB_ERROR*) printf '%s\n' '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Invalid API key provided","session_id":"stub-session-1"}'; continue ;;
    *STUB_DIE*) printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"半句"}},"session_id":"stub-session-1"}'; exit 9 ;;
    *STUB_HANG*) printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"讲到一半"}},"session_id":"stub-session-1"}'; exec sleep 60 ;;
  esac
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"想一想"}},"session_id":"stub-session-1"}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"claude "}},"session_id":"stub-session-1"}'
  printf '%s\n' '{"type":"assistant","message":{"model":"stub-claude-real"},"parent_tool_use_id":null}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"的回答"}},"session_id":"stub-session-1"}'
  printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"result":"claude 的回答","session_id":"stub-session-1","usage":{"input_tokens":12,"output_tokens":3}}'
done
"#;

    /// 写一个可执行脚本（连同它的上级目录）。
    pub fn write_script(path: &Path, body: &str) {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).expect("mkdir");
        }
        std::fs::write(path, body).expect("write script");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        }
    }

    /// 在 `dir` 下放一个假的 claude CLI，返回它的路径（测试经设置项「手填路径」指过去）。
    pub fn stub_in(dir: &Path) -> std::path::PathBuf {
        let path = dir.join("claude-stub/claude");
        write_script(&path, STUB);
        path
    }

    /// 假 CLI 到现在收到的用户消息正文（每轮一条，按先后）。
    pub fn user_texts(stub: &Path) -> Vec<String> {
        std::fs::read_to_string(stub.with_file_name("claude.users"))
            .unwrap_or_default()
            .lines()
            .map(|line| {
                serde_json::from_str::<serde_json::Value>(line).expect("用户消息是一行 JSON")
                    ["message"]["content"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string()
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::claude::test_support::{STUB, user_texts, write_script};
    use crate::llm::Endpoint;
    use crate::sidecar::{CompactionWire, ProviderWire};

    fn turn(session_id: i64, agent_session_id: Option<&str>) -> BackendTurn {
        BackendTurn {
            session_id,
            session_ref: session_id.to_string(),
            agent_system_prompt: "你是科研助手".into(),
            direct_system_prompt: String::new(),
            history: vec![],
            compaction: CompactionWire::default(),
            provider: ProviderWire::default(),
            endpoint: Endpoint::new("http://127.0.0.1:9/v1", "", "m"),
            quick_answer: false,
            agent_session_id: agent_session_id.map(str::to_string),
            claude_cli_path: None,
            claude_shell_cache: None,
            max_output_tokens: None,
            bridge_runtime: None,
            direct_read_timeout: None,
        }
    }

    fn sink() -> (
        Arc<Mutex<Vec<AgentEvent>>>,
        impl Fn(AgentEvent) + Send + Sync,
    ) {
        let log = Arc::new(Mutex::new(Vec::new()));
        let copy = Arc::clone(&log);
        let forward = move |event: AgentEvent| copy.lock().expect("events lock").push(event);
        (log, forward)
    }

    fn take(log: &Arc<Mutex<Vec<AgentEvent>>>) -> Vec<AgentEvent> {
        log.lock().expect("events lock").clone()
    }

    fn terminal(events: &[AgentEvent]) -> Vec<String> {
        events
            .iter()
            .filter_map(|event| match event {
                AgentEvent::Done { stop } => Some(format!("done:{stop:?}")),
                AgentEvent::Failed { kind, .. } => Some(format!("failed:{kind}")),
                _ => None,
            })
            .collect()
    }

    /// 一个空目录，里面放好假的 claude；工作目录是它的子目录。
    struct Fixture {
        dir: tempfile::TempDir,
        stub: PathBuf,
        backend: Arc<ClaudeCli>,
    }

    /// 起真进程的用例默认都用宽时限（见 [`lenient`]）。
    fn setup() -> Fixture {
        setup_with(lenient())
    }

    /// 起真进程的用例用的时限：首包放宽到 10 秒。起进程、跑几条 shell 命令的快慢不该
    /// 决定用例的成败——门禁里出过一次：同一轮里几个起进程的用例一起没等到首包。
    /// 空闲也放宽；要测「出字之后卡住」「一直不出字」的用例各自只把要测的那一个调短。
    fn lenient() -> Watchdog {
        Watchdog {
            first_event: Duration::from_secs(10),
            idle: Duration::from_secs(10),
            ..Watchdog::fast()
        }
    }

    /// 出字之后卡住：只把空闲时限调短（从出字那一刻起算，起进程多慢都不影响）。
    fn stalls_after_output() -> Watchdog {
        Watchdog {
            idle: Duration::from_millis(400),
            ..lenient()
        }
    }

    /// 一直不出字：只把首包时限调短（桩一个字都不出，起得再慢也是同一个结局）。
    fn never_outputs() -> Watchdog {
        Watchdog {
            first_event: Duration::from_millis(400),
            ..lenient()
        }
    }

    fn setup_with(watchdog: Watchdog) -> Fixture {
        let dir = tempfile::tempdir().expect("tempdir");
        let stub = dir.path().join("bin/claude");
        write_script(&stub, STUB);
        let backend = ClaudeCli::new(dir.path().join("agent-workspace"), watchdog);
        // 探测的位置钉死成「哪儿都不看」：只认手填的那一个路径（本机可能真装了 claude）。
        backend.pin_roots(SearchRoots::default());
        backend.configure(stub.to_str(), None);
        Fixture { dir, stub, backend }
    }

    impl Fixture {
        /// 假 CLI 的日志：每次启动三行（参数、环境变量名、工作目录）。
        fn stub_log(&self) -> Vec<String> {
            std::fs::read_to_string(self.stub.with_file_name("claude.log"))
                .unwrap_or_default()
                .lines()
                .map(str::to_string)
                .collect()
        }
    }

    fn process_alive(pid: u32) -> bool {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stderr(std::process::Stdio::null())
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }

    // ---------- 接手已有的对话 ----------

    fn prior_conversation() -> Vec<HistoryWire> {
        vec![
            HistoryWire {
                role: "user".into(),
                content: "这篇的核心贡献是什么？".into(),
            },
            HistoryWire {
                role: "assistant".into(),
                content: "一个新的检索框架。".into(),
            },
        ]
    }

    #[test]
    fn handoff_takes_the_last_dozen_messages_and_caps_each() {
        let message = |role: &str, content: &str| HistoryWire {
            role: role.into(),
            content: content.into(),
        };
        // 没有历史：原样。
        assert!(matches!(with_handoff(&[], "问"), Cow::Borrowed("问")));

        // 15 条：只带最后 12 条，并说明还有几条没带。
        let history: Vec<HistoryWire> =
            (0..15).map(|n| message("user", &format!("m{n}"))).collect();
        let sent = with_handoff(&history, "问").into_owned();
        assert!(sent.contains("（更早的 3 条没有带。）"), "{sent}");
        assert!(!sent.contains("m2\n"), "{sent}");
        assert!(sent.contains("用户：m3\n"), "{sent}");
        assert!(sent.contains("用户：m14\n"), "{sent}");
        assert!(sent.ends_with("</prior_conversation>\n\n问"), "{sent}");

        // 单条太长：截到上限。
        let long = vec![message(
            "assistant",
            &"长".repeat(HANDOFF_MESSAGE_CHARS + 50),
        )];
        let sent = with_handoff(&long, "问").into_owned();
        let capped = format!("助手：{}…\n", "长".repeat(HANDOFF_MESSAGE_CHARS));
        assert!(sent.contains(&capped), "{sent}");
    }

    /// 新起会话、会话里已有对话：第一条消息带上此前的对话；常驻进程的下一轮、带 `--resume`
    /// 重起的都不带（claude 自己记得）。
    #[tokio::test]
    async fn a_fresh_session_carries_the_earlier_conversation_once() {
        let fixture = setup();
        let cancel = CancellationToken::new();
        let (_log, forward) = sink();
        let mut cold = turn(7, None);
        cold.history = prior_conversation();

        fixture
            .backend
            .run_turn(&cold, "那它的局限呢？", &cancel, &forward)
            .await
            .expect("turn 1");
        let sent = user_texts(&fixture.stub);
        assert_eq!(sent.len(), 1);
        assert_eq!(
            sent[0],
            format!(
                "{HANDOFF_HEAD}用户：这篇的核心贡献是什么？\n助手：一个新的检索框架。\n{HANDOFF_TAIL}那它的局限呢？"
            )
        );

        // 常驻进程的下一轮：只有新问题。
        fixture
            .backend
            .run_turn(
                &turn(7, Some("stub-session-1")),
                "第二轮",
                &cancel,
                &forward,
            )
            .await
            .expect("turn 2");
        assert_eq!(user_texts(&fixture.stub)[1], "第二轮");

        // 进程没了、带 --resume 重起：历史还在会话里，也不带。
        let mut resumed = turn(7, Some("stub-session-1"));
        resumed.history = prior_conversation();
        fixture.backend.shutdown().await;
        fixture
            .backend
            .run_turn(&resumed, "重启之后", &cancel, &forward)
            .await
            .expect("turn 3");
        assert_eq!(user_texts(&fixture.stub)[2], "重启之后");
    }

    // ---------- 发现顺序 ----------

    #[test]
    fn discover_follows_the_documented_order() {
        let home = tempfile::tempdir().expect("home");
        let extra = tempfile::tempdir().expect("extra");
        let make = |path: PathBuf| {
            write_script(&path, "#!/bin/sh\nexit 0\n");
            path
        };
        let local = make(home.path().join(".local/bin/claude"));
        let homebrew_dir = extra.path().join("brew");
        let homebrew = make(homebrew_dir.join("claude"));
        let usr_local_dir = extra.path().join("usr");
        let usr_local = make(usr_local_dir.join("claude"));
        let old = make(home.path().join(".nvm/versions/node/v20.5.1/bin/claude"));
        let new = make(home.path().join(".nvm/versions/node/v22.11.0/bin/claude"));
        let roots = SearchRoots {
            home: Some(home.path().to_path_buf()),
            local_bin: None,
            homebrew: Some(homebrew_dir.clone()),
            usr_local: Some(usr_local_dir.clone()),
        };

        // 第 2 步：固定目录按顺序找，最前面命中就不往后看。
        assert_eq!(
            discover(None, None, &roots),
            Discovery::Found(DiscoveredCli {
                path: local.clone(),
                source: "fixed",
                note: None,
            })
        );
        std::fs::remove_file(&local).expect("remove");
        assert_eq!(
            discover(None, None, &roots).found_path(),
            Some(homebrew.clone())
        );
        std::fs::remove_file(&homebrew).expect("remove");
        assert_eq!(
            discover(None, None, &roots).found_path(),
            Some(usr_local.clone())
        );
        std::fs::remove_file(&usr_local).expect("remove");
        // nvm：版本号大的优先。
        let nvm = discover(None, None, &roots);
        assert_eq!(nvm.found_path(), Some(new.clone()));
        assert_eq!(nvm.found_source(), Some("nvm"));
        std::fs::remove_file(&new).expect("remove");
        assert_eq!(discover(None, None, &roots).found_path(), Some(old.clone()));
        std::fs::remove_file(&old).expect("remove");

        // 第 3 步：登录 shell 探测的缓存。
        let manual = make(extra.path().join("manual/claude"));
        assert_eq!(
            discover(None, manual.to_str(), &roots).found_source(),
            Some("shell")
        );
        // 第 1 步：设置页手填的优先于一切。
        assert_eq!(
            discover(Some(manual.to_str().unwrap()), None, &roots),
            Discovery::Found(DiscoveredCli {
                path: manual.clone(),
                source: "setting",
                note: None,
            })
        );
        // 都没有：没找到，带原因。
        assert!(matches!(
            discover(None, None, &roots),
            Discovery::Missing(_)
        ));
        assert!(matches!(
            discover(None, Some("/nope/claude"), &roots),
            Discovery::Missing(_)
        ));
    }

    impl Discovery {
        fn found_path(&self) -> Option<PathBuf> {
            match self {
                Discovery::Found(cli) => Some(cli.path.clone()),
                Discovery::Missing(_) => None,
            }
        }

        fn found_source(&self) -> Option<&'static str> {
            match self {
                Discovery::Found(cli) => Some(cli.source),
                Discovery::Missing(_) => None,
            }
        }
    }

    #[test]
    fn an_unusable_manual_path_falls_through_and_says_so() {
        let extra = tempfile::tempdir().expect("extra");
        let found = extra.path().join("brew/claude");
        write_script(&found, "#!/bin/sh\nexit 0\n");
        let roots = SearchRoots {
            home: None,
            local_bin: None,
            homebrew: Some(extra.path().join("brew")),
            usr_local: None,
        };
        match discover(Some("/nope/claude"), None, &roots) {
            Discovery::Found(cli) => {
                assert_eq!(cli.path, found);
                assert_eq!(cli.source, "fixed");
                assert!(cli.note.unwrap().contains("设置里的路径不可用"));
            }
            other => panic!("应当退回固定目录：{other:?}"),
        }
        // 相对路径不算数。
        assert!(matches!(
            discover(Some("claude"), None, &SearchRoots::default()),
            Discovery::Missing(_)
        ));
    }

    #[test]
    fn clean_env_carries_only_the_launchd_keys() {
        let env = clean_env(Path::new("/opt/tools/bin/claude"));
        let mut keys: Vec<&str> = env.iter().map(|(key, _)| key.as_str()).collect();
        keys.sort();
        let expected: Vec<&str> = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR"]
            .iter()
            .filter(|key| std::env::var(key).is_ok_and(|value| !value.is_empty()))
            .copied()
            .chain(["PATH"])
            .collect();
        let mut expected = expected;
        expected.sort();
        assert_eq!(keys, expected);
        let path = env
            .iter()
            .find(|(key, _)| key == "PATH")
            .map(|(_, value)| value.as_str());
        assert_eq!(path, Some("/usr/bin:/bin:/usr/sbin:/sbin:/opt/tools/bin"));
    }

    #[tokio::test]
    async fn the_login_shell_probe_takes_the_first_line_of_output() {
        let dir = tempfile::tempdir().expect("tempdir");
        let found = dir.path().join("claude");
        write_script(&found, "#!/bin/sh\nexit 0\n");
        // 假 shell：只在拿到 `-l -i -c 'command -v claude'` 时才回答；环境里只该有 HOME 和 PATH
        // （shell 自己加的 PWD / SHLVL / _ 不算），终端里的 USER / ANTHROPIC_* 一个都不该在。
        let fake = dir.path().join("zsh");
        write_script(
            &fake,
            &format!(
                "#!/bin/sh\n\
                 [ \"$1\" = -l ] && [ \"$2\" = -i ] && [ \"$3\" = -c ] && [ \"$4\" = 'command -v claude' ] || exit 7\n\
                 [ -n \"$HOME\" ] || exit 8\n\
                 env | cut -d= -f1 | grep -Eq '^(USER|LOGNAME|SHELL|TMPDIR|ANTHROPIC|CLAUDE)' && exit 9\n\
                 printf '%s\\n' '{}'\n",
                found.display()
            ),
        );
        assert_eq!(probe_with(&fake).await, Some(found.clone()));

        // 探到的路径得是个能用的可执行文件，不然落空。
        let plain = dir.path().join("not-executable");
        std::fs::write(&plain, "#!/bin/sh\n").expect("plain file");
        write_script(
            &fake,
            &format!("#!/bin/sh\nprintf '%s\\n' '{}'\n", plain.display()),
        );
        assert_eq!(probe_with(&fake).await, None);

        // shell 自己不说话（起了又退）也落空。
        write_script(&fake, "#!/bin/sh\nexit 0\n");
        assert_eq!(probe_with(&fake).await, None);
    }

    // ---------- 一轮 ----------

    #[tokio::test]
    async fn a_turn_streams_deltas_and_reports_the_result() {
        let fixture = setup();
        let (log, forward) = sink();
        let outcome = fixture
            .backend
            .run_turn(&turn(1, None), "问", &CancellationToken::new(), &forward)
            .await
            .expect("turn ok");

        assert_eq!(outcome.stop, StopKind::Stop);
        assert_eq!(outcome.content, "claude 的回答");
        assert_eq!(outcome.reasoning, "想一想");
        assert_eq!(outcome.backend, "claude");
        // 模型名以 init 的为准，不被助手消息里的别名改掉。
        assert_eq!(outcome.model, "stub-claude");
        assert_eq!(
            outcome.usage,
            Some(TurnUsage {
                input: 12,
                output: 3
            })
        );
        assert_eq!(outcome.agent_session_id.as_deref(), Some("stub-session-1"));

        let events = take(&log);
        // 第一轮起进程时还不知道模型名（init 要等第一条消息之后才来）：Started 里是空的，
        // 模型名随 init 的 Model 事件补上，而且只补一次。
        assert!(events.contains(&AgentEvent::Started {
            backend: "claude".into(),
            session_ref: "1".into(),
            model: String::new(),
        }));
        assert_eq!(
            events
                .iter()
                .filter(
                    |event| matches!(event, AgentEvent::Model { name } if name == "stub-claude")
                )
                .count(),
            1
        );
        assert!(events.contains(&AgentEvent::ReasoningDelta {
            content: "想一想".into()
        }));
        assert_eq!(terminal(&events), vec!["done:Stop"], "一轮恰好一条终止事件");

        // 受控参数、干净环境、空工作目录：假 CLI 把它看到的都记下来了。
        let log = fixture.stub_log();
        assert_eq!(log.len(), 3, "{log:?}");
        let args = &log[0];
        for arg in [
            "-p",
            "--input-format stream-json",
            "--output-format stream-json",
            "--verbose",
            "--include-partial-messages",
            "--strict-mcp-config",
            "--tools  --permission-mode dontAsk --permission-prompts none",
            "--append-system-prompt-file",
        ] {
            assert!(args.contains(arg), "参数里缺 {arg}：{args}");
        }
        assert!(!args.contains("--resume"), "第一轮不续接：{args}");
        assert!(
            !args.contains("--bare") && !args.contains("--model"),
            "{args}"
        );
        assert_eq!(
            std::fs::read_to_string(fixture.dir.path().join("claude-system-prompt.txt"))
                .expect("prompt file"),
            "你是科研助手"
        );
        let mut seen: Vec<String> = log[1].split_whitespace().map(str::to_string).collect();
        seen.sort();
        // 我们给它的正好是 clean_env 那几个（HOME / USER / LOGNAME / SHELL / TMPDIR / PATH）；
        // sh 自己还会导出 PWD / SHLVL / _，不算。
        let shell_added = ["PWD", "SHLVL", "_"];
        let carried: Vec<String> = seen
            .iter()
            .filter(|key| !shell_added.contains(&key.as_str()))
            .cloned()
            .collect();
        let mut expected: Vec<String> = clean_env(&fixture.stub)
            .into_iter()
            .map(|(key, _)| key)
            .collect();
        expected.sort();
        assert_eq!(carried, expected, "子进程的环境只能是构造出来的那几个变量");
        assert!(
            expected.iter().any(|key| key == "PATH") && expected.iter().any(|key| key == "HOME")
        );
        assert!(
            !seen
                .iter()
                .any(|key| key.starts_with("ANTHROPIC") || key.starts_with("CLAUDE")),
            "终端里的 ANTHROPIC_* / CLAUDE_CODE_* 一个都不能带进去：{seen:?}"
        );
        // pwd 给的是物理路径（macOS 上 /var 是 /private/var 的链接）。
        assert_eq!(
            PathBuf::from(&log[2]),
            std::fs::canonicalize(fixture.dir.path().join("agent-workspace"))
                .expect("canonical workspace")
        );
        assert_eq!(
            std::fs::read_dir(fixture.dir.path().join("agent-workspace"))
                .expect("workspace")
                .count(),
            0,
            "工作目录保持是空的"
        );
    }

    #[tokio::test]
    async fn the_resident_process_is_reused_and_resumed_per_session() {
        let fixture = setup_with(lenient());
        let cancel = CancellationToken::new();
        let (log, forward) = sink();
        let (log2, forward2) = sink();

        fixture
            .backend
            .run_turn(&turn(1, None), "问一", &cancel, &forward)
            .await
            .expect("turn 1");
        let first_pid = fixture.backend.status().pid.expect("resident pid");
        assert_eq!(fixture.backend.status().state, "ready");
        // 第一轮读到模型名之后进程里就记住了。
        assert!(
            take(&log)
                .iter()
                .any(|event| matches!(event, AgentEvent::Model { name } if name == "stub-claude"))
        );

        // 同一个会话的下一轮：进程不换，也不往 stdin 之外发历史；上一轮读到的模型名直接带在
        // Started 里（init 再报一次同名，不重复发 Model）。
        fixture
            .backend
            .run_turn(&turn(1, Some("stub-session-1")), "问二", &cancel, &forward2)
            .await
            .expect("turn 2");
        let events = take(&log2);
        assert!(events.contains(&AgentEvent::Started {
            backend: "claude".into(),
            session_ref: "1".into(),
            model: "stub-claude".into(),
        }));
        assert!(
            !events
                .iter()
                .any(|event| matches!(event, AgentEvent::Model { .. }))
        );
        assert_eq!(fixture.stub_log().len(), 3, "第二次没有起新进程");
        assert_eq!(fixture.backend.status().pid, Some(first_pid));

        // 换会话：换进程，带着那个会话在 claude 那边的号续接。
        fixture
            .backend
            .run_turn(&turn(2, Some("stub-session-2")), "问三", &cancel, &forward)
            .await
            .expect("turn 3");
        let log = fixture.stub_log();
        assert_eq!(log.len(), 6, "换会话起了一个新进程");
        assert!(log[3].contains("--resume stub-session-2"), "{}", log[3]);
        assert_ne!(fixture.backend.status().pid, Some(first_pid));
        assert!(!process_alive(first_pid), "换下来的进程要停掉");

        fixture.backend.shutdown().await;
        assert_eq!(fixture.backend.status().state, "stopped");
        let pid = fixture.backend.status().pid;
        assert_eq!(pid, None);
    }

    #[tokio::test]
    async fn cancel_kills_the_process_and_keeps_what_was_streamed() {
        let fixture = setup();
        let cancel = CancellationToken::new();
        let (log, forward) = sink();
        let trigger = Arc::new(tokio::sync::Notify::new());
        let fired = Arc::clone(&trigger);
        let sink = move |event: AgentEvent| {
            if matches!(event, AgentEvent::TextDelta { .. }) {
                fired.notify_one();
            }
            forward(event);
        };
        let mut running = {
            let backend = Arc::clone(&fixture.backend);
            let cancel = cancel.clone();
            tokio::spawn(async move {
                backend
                    .run_turn(&turn(1, None), "STUB_HANG", &cancel, &sink)
                    .await
            })
        };
        // 等第一口输出。这一轮要是先结束了，把结果亮出来——等一个不会来的通知会把整套
        // 测试挂到门禁超时。
        tokio::select! {
            _ = trigger.notified() => {}
            result = &mut running => panic!("还没出字这一轮就结束了：{result:?}"),
        }
        let pid = fixture.backend.status().pid.expect("resident pid");
        cancel.cancel();
        let outcome = running.await.expect("task").expect("aborted turn");

        assert_eq!(outcome.stop, StopKind::Aborted);
        assert_eq!(outcome.content, "讲到一半");
        assert_eq!(terminal(&take(&log)), vec!["done:Aborted"]);
        // 进程真被杀了；下一轮会带 --resume 重起。
        assert!(!process_alive(pid), "取消后进程还活着：{pid}");
        assert_eq!(fixture.backend.status().state, "stopped");
    }

    #[tokio::test]
    async fn death_stall_and_error_each_end_the_turn_once() {
        // 进程中途没了：以「进程退出」收口，不发终止事件（由上层决定降级还是报错）。
        let fixture = setup();
        let (log, forward) = sink();
        let error = fixture
            .backend
            .run_turn(
                &turn(1, None),
                "STUB_DIE",
                &CancellationToken::new(),
                &forward,
            )
            .await
            .expect_err("dies");
        assert_eq!(error.kind, FailureKind::Sidecar);
        assert!(error.message.contains("退出"));
        assert!(terminal(&take(&log)).is_empty());
        fixture.backend.shutdown().await;

        // 卡住不动：出字之后空闲看门狗到点，进程被杀。
        let fixture = setup_with(stalls_after_output());
        let (log, forward) = sink();
        let error = fixture
            .backend
            .run_turn(
                &turn(1, None),
                "STUB_HANG",
                &CancellationToken::new(),
                &forward,
            )
            .await
            .expect_err("stalls");
        assert_eq!(error.kind, FailureKind::Timeout);
        assert!(terminal(&take(&log)).is_empty());
        fixture.backend.shutdown().await;

        // claude 自己报错（result 带 is_error）：原因原样交回，按文案归类。
        let fixture = setup();
        let (log, forward) = sink();
        let error = fixture
            .backend
            .run_turn(
                &turn(1, None),
                "STUB_ERROR",
                &CancellationToken::new(),
                &forward,
            )
            .await
            .expect_err("api error");
        assert_eq!(error.kind, FailureKind::Auth);
        assert_eq!(error.message, "Invalid API key provided");
        assert!(terminal(&take(&log)).is_empty());
        fixture.backend.shutdown().await;
    }

    #[tokio::test]
    async fn a_cli_that_never_inits_or_is_missing_fails_with_a_reason() {
        // 起了就退。
        let fixture = setup_with(lenient());
        let (_log, forward) = sink();
        let error = fixture
            .backend
            .run_turn(
                &turn(1, Some("STUB_NO_INIT")),
                "问",
                &CancellationToken::new(),
                &forward,
            )
            .await
            .expect_err("no init");
        assert_eq!(error.kind, FailureKind::Sidecar);
        assert!(error.message.contains("退出码 3"), "{}", error.message);
        assert_eq!(fixture.backend.status().state, "stopped");

        // 没检测到 CLI。
        fixture.backend.configure(Some("/nope/claude"), None);
        assert!(!fixture.backend.found());
        let status = fixture.backend.status();
        assert_eq!(status.state, "missing");
        assert!(status.detail.unwrap().contains("设置里的路径不可用"));
        let error = fixture
            .backend
            .run_turn(&turn(1, None), "问", &CancellationToken::new(), &forward)
            .await
            .expect_err("missing");
        assert!(
            error.message.contains("未检测到 Claude CLI"),
            "{}",
            error.message
        );
    }

    /// 一直不出字：首包看门狗到点，卡住的进程被杀，报「N 秒内没有返回任何内容」。
    #[tokio::test]
    async fn a_cli_that_never_answers_times_out() {
        let fixture = setup_with(never_outputs());
        let (_log, forward) = sink();
        let error = fixture
            .backend
            .run_turn(
                &turn(1, None),
                "STUB_QUIET",
                &CancellationToken::new(),
                &forward,
            )
            .await
            .expect_err("never answers");
        assert_eq!(error.kind, FailureKind::Timeout);
        assert!(
            error.message.contains("没有返回任何内容"),
            "{}",
            error.message
        );
        assert_eq!(fixture.backend.status().state, "stopped");
        assert!(
            fixture.backend.status().pid.is_none(),
            "卡住的进程应当已经被杀掉"
        );
    }

    /// D4：turn 带了工具桥运行时文件时，参数里补 --mcp-config（指到 sidecar 的
    /// mcp-serve）与 --allowedTools；没带时两样都没有。配置文件写在工作目录外面。
    #[tokio::test]
    async fn a_bridge_runtime_adds_the_mcp_config_and_allowed_tools() {
        let fixture = setup();
        let runtime = fixture.dir.path().join("bridge.runtime");
        std::fs::write(&runtime, r#"{"socket":"/tmp/none.sock","token":"t"}"#).expect("runtime");
        let mut with_tools = turn(1, None);
        with_tools.bridge_runtime = Some(runtime.display().to_string());
        let (_log, forward) = sink();
        fixture
            .backend
            .run_turn(&with_tools, "问", &CancellationToken::new(), &forward)
            .await
            .expect("turn ok");

        let log = fixture.stub_log();
        let args = &log[0];
        assert!(
            args.contains("--mcp-config"),
            "参数里缺 --mcp-config：{args}"
        );
        assert!(
            args.contains("--allowedTools mcp__paper_reader__*"),
            "参数里缺 --allowedTools：{args}"
        );
        let config_text =
            std::fs::read_to_string(fixture.dir.path().join("claude-mcp.json")).expect("mcp 配置");
        let config: serde_json::Value = serde_json::from_str(&config_text).expect("json");
        let server = &config["mcpServers"]["paper_reader"];
        assert!(
            server["command"]
                .as_str()
                .unwrap_or_default()
                .contains("pi-agent"),
            "command 要指到 sidecar 产物：{server}"
        );
        assert_eq!(server["args"][0], "--mcp-serve");
        assert!(
            server["args"][1]
                .as_str()
                .unwrap_or_default()
                .ends_with("bridge.runtime"),
            "args 要带运行时文件：{server}"
        );

        // 没带运行时文件的轮：不带 MCP 参数；带过工具的常驻进程也不复用（换了进程）。
        std::fs::remove_file(fixture.dir.path().join("claude-mcp.json")).expect("删配置");
        let (_log2, forward2) = sink();
        fixture
            .backend
            .run_turn(&turn(1, None), "问", &CancellationToken::new(), &forward2)
            .await
            .expect("turn 2");
        let second = &fixture.stub_log()[3];
        assert!(
            !second.contains("--mcp-config"),
            "不该带 MCP 参数：{second}"
        );
        assert!(
            std::fs::read(fixture.dir.path().join("claude-mcp.json")).is_err(),
            "没工具的轮不该再写配置"
        );
    }

    /// D5：claude 的 tool_use / tool_result 行 → 卡片事件（名字去掉前缀，结果按 id 配对）。
    #[test]
    fn tool_use_and_tool_result_lines_map_to_card_events() {
        let mut progress = Progress::default();
        let (log, forward) = sink();
        let keep = on_line(
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu_1","name":"mcp__paper_reader__search_library","input":{"query":"注意力","limit":5}}]}}"#,
            &mut progress,
            &forward,
        );
        assert!(matches!(keep, Control::Keep));
        let keep = on_line(
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_1","content":[{"type":"text","text":"检索「注意力」命中 1 篇：\n1. 《Deep Residual Learning for Image Recognition》（id=2，第 5 页笔记）：残差连接和「注意力」的对比"}],"is_error":false}]}}"#,
            &mut progress,
            &forward,
        );
        assert!(matches!(keep, Control::Keep));

        let events = log.lock().expect("events lock").clone();
        assert_eq!(events.len(), 2);
        match &events[0] {
            AgentEvent::ToolCall {
                id,
                name,
                summary,
                args,
            } => {
                assert_eq!(id, "tu_1", "调用带 claude 的 tool_use id");
                assert_eq!(name, "search_library", "名字要去掉 mcp 前缀");
                assert!(summary.contains("query=注意力"), "{summary}");
                assert_eq!(args["limit"], serde_json::json!(5), "参数要原样带给前端");
            }
            other => panic!("第一条该是 ToolCall：{other:?}"),
        }
        match &events[1] {
            AgentEvent::ToolResult {
                id,
                ok,
                name,
                brief,
                detail,
            } => {
                assert_eq!(id, "tu_1", "结果带同一个 id，配对靠它");
                assert!(ok);
                assert_eq!(name, "search_library");
                assert_eq!(
                    brief, "检索「注意力」命中 1 篇：",
                    "brief 只取结果的首行：{brief}"
                );
                // 展开后看的摘要是结果的开头一段，换行保留。
                assert!(
                    detail.contains("\n1. 《Deep Residual Learning for Image Recognition》"),
                    "{detail}"
                );
            }
            other => panic!("第二条该是 ToolResult：{other:?}"),
        }
        assert!(progress.seen_output, "工具调用也算模型出过手");

        // 结果内容是纯字符串（MCP 把文本并成了一段）时也一样：首个非空行。
        let (log, forward) = sink();
        let keep = on_line(
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_9","content":"\n\n第 5 页的原文：\nWe propose…","is_error":false}]}}"#,
            &mut progress,
            &forward,
        );
        assert!(matches!(keep, Control::Keep));
        let events = log.lock().expect("events lock").clone();
        assert!(
            matches!(
                &events[..],
                [AgentEvent::ToolResult { id, name, brief, ok, detail }]
                    if id == "tu_9" && name == "工具" && brief == "第 5 页的原文：" && *ok
                        && detail == "第 5 页的原文：\nWe propose…"
            ),
            "{events:?}"
        );
    }

    #[tokio::test]
    async fn status_shows_the_effective_path_and_eventually_the_version() {
        let fixture = setup();
        let status = fixture.backend.status();
        assert_eq!(status.state, "stopped");
        assert_eq!(status.path, fixture.stub.display().to_string());
        assert_eq!(status.source, "setting");
        for _ in 0..50 {
            if fixture.backend.status().version.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert_eq!(
            fixture.backend.status().version.as_deref(),
            Some("stub-claude 9.9.9 (Claude Code)")
        );
    }
}
