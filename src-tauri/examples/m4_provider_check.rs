//! M4 验收：模型服务商连通性检查（可复跑）。
//!
//! 用法（在 src-tauri 下）：
//! ```sh
//! cargo run --example m4_provider_check                        # 只测本地服务，不读任何 Key
//! cargo run --example m4_provider_check -- --keys ../api_key.md  # 另测三家云端
//! ```
//!
//! 云端部分对每家做两次：正确的 Key 一次（预期成功）、把 Key 改错一位一次（预期鉴权失败）。
//!
//! Key 文件的格式是「`## 服务商` 注释行 + 下一行是裸 Key」。
//!
//! # 安全
//! Key 只在本进程内读取并用于请求，**任何输出都不含 Key 明文**：打印只用头尾各 4 位的打码形式，
//! 服务端返回的错误说明先经过脱敏；文件读取失败时也不回显文件内容。

use std::time::Duration;

use paper_reader_lib::llm::error::redact;
use paper_reader_lib::llm::{self, ConnectionTestResult, Endpoint, ErrorKind};
use paper_reader_lib::provider::{default_base_url, mask_key};

/// Splash 桌面应用的默认端口；`splash serve` CLI 默认是 8000。
const SPLASH_DESKTOP: &str = "http://127.0.0.1:18000/v1";
const SPLASH_CLI: &str = "http://127.0.0.1:8000/v1";
const OLLAMA: &str = "http://127.0.0.1:11434/v1";

/// 有预设的云端服务商。`default_model` 留空表示从 `/models` 自动选取第一个。
struct CloudProvider {
    kind: &'static str,
    label: &'static str,
    default_model: &'static str,
}

const CLOUD: [CloudProvider; 3] = [
    CloudProvider {
        kind: "deepseek",
        label: "DeepSeek",
        default_model: "deepseek-chat",
    },
    CloudProvider {
        kind: "zhipu",
        label: "智谱",
        default_model: "",
    },
    CloudProvider {
        kind: "tokenplus",
        label: "TokenPlus",
        default_model: "",
    },
];

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let keys_path = args
        .windows(2)
        .find(|pair| pair[0] == "--keys")
        .map(|pair| pair[1].clone());
    let timeout_override = args
        .windows(2)
        .find(|pair| pair[0] == "--timeout-secs")
        .and_then(|pair| pair[1].parse::<u64>().ok())
        .map(Duration::from_secs)
        .unwrap_or(llm::TEST_TIMEOUT);

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build tokio runtime");
    runtime.block_on(async {
        local_checks(timeout_override).await;
        match keys_path {
            Some(path) => cloud_checks(&path, timeout_override).await,
            None => println!(
                "\n（未指定 --keys，跳过三家云端服务商的验证；mock 测试已覆盖成功 / 401 / 超时路径）"
            ),
        }
    });
}

/// 本地服务：不需要任何 Key。
async fn local_checks(timeout: Duration) {
    println!("== Splash 桌面应用（{SPLASH_DESKTOP}）==");
    // 模型名留空：先拉 /models 自动选用第一个，再发最小请求。
    let blank = Endpoint::new(SPLASH_DESKTOP, "", "");
    let first = llm::test_connection_with(&blank, timeout).await;
    report("模型名留空（自动选取）", "", &[], &first);

    // 带上模型名：这正是「测试连接」在界面上的常规用法。
    if let Some(model) = first.model.clone() {
        let endpoint = Endpoint::new(SPLASH_DESKTOP, "", &model);
        let second = llm::test_connection_with(&endpoint, timeout).await;
        report("带模型名", "", &[], &second);
    }

    println!("\n== Splash CLI 默认端口（{SPLASH_CLI}）==");
    let cli = Endpoint::new(SPLASH_CLI, "", "");
    let result = llm::test_connection_with(&cli, Duration::from_secs(5)).await;
    report("未启动 CLI 时的表现", "", &[], &result);

    println!("\n== Ollama（{OLLAMA}）==");
    let ollama = Endpoint::new(OLLAMA, "", "");
    match llm::list_models(&ollama).await {
        Ok(models) => {
            println!("  模型列表      成功，共 {} 个", models.len());
            for model in &models {
                println!("                - {model}");
            }
        }
        Err(error) => println!(
            "  模型列表      失败［{}］{}",
            error.kind.label(),
            error.message
        ),
    }
    // 本机只有 embedding 模型：用它发对话请求会被拒绝，用来确认「接口错误」这一类的归类。
    let result = llm::test_connection_with(&ollama, Duration::from_secs(30)).await;
    report("模型名留空（自动选取）", "", &[], &result);
}

/// 三家云端：每家正确的 Key 一次、改错一位一次。输出里只有打码形式。
async fn cloud_checks(keys_path: &str, timeout: Duration) {
    println!("\n== 云端服务商（Key 文件：{keys_path}）==");
    let text = match std::fs::read_to_string(keys_path) {
        Ok(text) => text,
        Err(error) => {
            // 只说读不了，不输出任何文件内容。
            println!("  读取 Key 文件失败：{error}。本次未做云端验证。");
            return;
        }
    };
    let keys = parse_key_file(&text);
    drop(text);
    if keys.is_empty() {
        println!("  Key 文件里没有识别出服务商条目（需要「## 服务商名」+ 下一行 Key 的格式）。");
        return;
    }

    // 本进程读到的全部 Key：输出前对它们逐个脱敏。
    let secrets: Vec<&str> = keys.iter().map(|(_, key)| key.as_str()).collect();

    for provider in &CLOUD {
        println!("\n-- {} --", provider.label);
        let Some(key) = keys
            .iter()
            .find(|(kind, _)| *kind == provider.kind)
            .map(|(_, key)| key.as_str())
        else {
            println!("  该家无 Key，未实测（保持 mock 覆盖）");
            continue;
        };

        let base_url = default_base_url(provider.kind);
        let endpoint = Endpoint::new(base_url, key, provider.default_model);
        let correct = llm::test_connection_with(&endpoint, timeout).await;
        report("正确的 Key", key, &secrets, &correct);

        // 改错一位：最后一个字符换成另一个合法字符，预期被拒（401/403）。
        let wrong = corrupt(key);
        let endpoint = Endpoint::new(base_url, &wrong, provider.default_model);
        let mistaken = llm::test_connection_with(&endpoint, timeout).await;
        let mut known = secrets.clone();
        known.push(wrong.as_str());
        report("改错一位的 Key", &wrong, &known, &mistaken);

        let expectation = correct.ok
            && !mistaken.ok
            && matches!(
                mistaken.error.as_ref().map(|error| error.kind),
                Some(ErrorKind::Auth)
            );
        println!(
            "  结论          {}",
            if expectation {
                "符合预期（正确 Key 成功、错误 Key 鉴权失败）"
            } else {
                "不符合预期，见上方两行"
            }
        );
    }
}

/// 一行结果的文字。
///
/// `shown` 是这次请求用的 Key（只以打码形式出现）。`secrets` 是本进程读到的**全部** Key：
/// 服务端说明在这里对它们逐个脱敏，给 llm 层的脱敏再兜一层——不假设「回显的一定是这次用的那个」。
fn describe_result(
    attempt: &str,
    shown: &str,
    secrets: &[&str],
    result: &ConnectionTestResult,
) -> String {
    let shown_key = if shown.is_empty() {
        String::new()
    } else {
        format!("  key={}", mask_key(shown))
    };
    if result.ok {
        return format!(
            "{attempt:<18} 成功{shown_key}  模型 {}  {} ms",
            result.model.as_deref().unwrap_or("-"),
            result.latency_ms
        );
    }
    let error = result
        .error
        .as_ref()
        .map(|error| {
            let status = error
                .status
                .map(|status| format!(" HTTP {status}"))
                .unwrap_or_default();
            let message = secrets
                .iter()
                .fold(error.message.clone(), |message, secret| {
                    redact(&message, secret)
                });
            format!("［{}{status}］{}", error.kind.label(), message)
        })
        .unwrap_or_else(|| "未知错误".to_string());
    format!("{attempt:<18} 失败{shown_key}  {error}")
}

fn report(attempt: &str, shown: &str, secrets: &[&str], result: &ConnectionTestResult) {
    println!("  {}", describe_result(attempt, shown, secrets, result));
}

/// 注释行 → 服务商标识；认不出返回 None。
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

/// 把 Key 改错一位（替换最后一个字符），用来验证鉴权失败路径。
fn corrupt(key: &str) -> String {
    let mut chars: Vec<char> = key.chars().collect();
    if let Some(last) = chars.last_mut() {
        *last = if *last == 'a' { 'b' } else { 'a' };
    }
    chars.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 明显是测试用的假 Key；结构与真实文件相同（注释行 + 裸 Key 行）。
    const SAMPLE: &str = "# 本地测试用的 Key\n\n## DeepSeek\nsk-fake-deepseek-0001\n\n## 智谱\nfake-zhipu-key-0002\n\n## TokenPlus\nsk-fake-tokenplus-0003\n";

    #[test]
    fn parses_comment_then_key_pairs() {
        let keys = parse_key_file(SAMPLE);
        assert_eq!(
            keys.iter().map(|(kind, _)| *kind).collect::<Vec<_>>(),
            vec!["deepseek", "zhipu", "tokenplus"]
        );
        assert_eq!(keys[0].1, "sk-fake-deepseek-0001");
        assert_eq!(keys[2].1, "sk-fake-tokenplus-0003");
    }

    #[test]
    fn keys_before_any_recognized_comment_are_ignored() {
        // 没有可识别的服务商标签时不猜测，宁可少测一家。
        assert!(parse_key_file("sk-orphan-key-0000\n").is_empty());
        assert!(parse_key_file("## 不知道是谁\nsk-unknown-key-0000\n").is_empty());
        assert!(parse_key_file("").is_empty());
    }

    #[test]
    fn only_the_first_key_per_provider_is_used() {
        let keys = parse_key_file(
            "## DeepSeek\nsk-first-0001\nsk-second-0002\n## deepseek 备用\nsk-third-0003\n",
        );
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].1, "sk-first-0001");
    }

    #[test]
    fn provider_kind_matches_names_case_insensitively() {
        assert_eq!(provider_kind("DeepSeek"), Some("deepseek"));
        assert_eq!(provider_kind("智谱 GLM"), Some("zhipu"));
        assert_eq!(provider_kind("TokenPlus"), Some("tokenplus"));
        assert_eq!(provider_kind("Ollama"), None);
        assert_eq!(provider_kind(""), None);
    }

    #[test]
    fn corrupt_changes_exactly_one_character() {
        for key in [
            "test-abcdef0123456789zzzz",
            "test-abcdef0123456789aaaa",
            "x",
            "密钥值",
        ] {
            let wrong = corrupt(key);
            assert_ne!(wrong, key);
            assert_eq!(wrong.chars().count(), key.chars().count());
            assert_eq!(
                wrong
                    .chars()
                    .zip(key.chars())
                    .filter(|(a, b)| a != b)
                    .count(),
                1
            );
            // 只动最后一位。
            assert_eq!(
                wrong.chars().rev().skip(1).collect::<String>(),
                key.chars().rev().skip(1).collect::<String>()
            );
        }
        assert_eq!(corrupt(""), "");
    }

    #[test]
    fn result_lines_never_contain_the_full_key() {
        let key = "sk-fake-secret-value-4242";
        let wrong = corrupt(key);
        let known = [key, wrong.as_str()];
        let passed = ConnectionTestResult {
            ok: true,
            model: Some("m".to_string()),
            latency_ms: 5,
            error: None,
        };

        // 最坏情况一：服务端把这次用的 Key 原样回显在错误说明里。
        // 最坏情况二：回显的是**另一把** Key（不是这次用的那个）。
        for echoed in [wrong.as_str(), key] {
            let failed = ConnectionTestResult::failed(
                Duration::ZERO,
                llm::LlmError {
                    kind: ErrorKind::Api,
                    message: format!("invalid token {echoed}"),
                    status: Some(401),
                },
            );
            for line in [
                describe_result("正确的 Key", key, &known, &passed),
                describe_result("改错一位的 Key", &wrong, &known, &failed),
                describe_result("正确的 Key", key, &known, &failed),
            ] {
                assert!(!line.contains(key), "{line}");
                assert!(!line.contains(&wrong), "{line}");
                assert!(line.contains("****"), "{line}");
            }
        }

        // 成功行带模型与延迟。
        let ok_line = describe_result("x", key, &known, &passed);
        assert!(ok_line.contains("成功"), "{ok_line}");
        assert!(ok_line.contains("模型 m"), "{ok_line}");
        assert!(ok_line.contains("5 ms"), "{ok_line}");
        assert!(ok_line.contains("key=sk-f****4242"), "{ok_line}");

        // 失败行带类别、状态码和脱敏后的原因。
        let rejected = ConnectionTestResult::failed(
            Duration::ZERO,
            llm::LlmError::new(ErrorKind::Auth, "Authentication Fails"),
        );
        let failed_line = describe_result("x", &wrong, &known, &rejected);
        assert!(failed_line.contains("失败"), "{failed_line}");
        assert!(failed_line.contains("鉴权失败"), "{failed_line}");
        assert!(failed_line.contains("key=sk-f****424a"), "{failed_line}");

        // 没有 Key 的本地探测不显示 key 字段。
        let local = describe_result("x", "", &[], &passed);
        assert!(!local.contains("key="), "{local}");
        assert!(!local.contains("****"), "{local}");
    }
}
