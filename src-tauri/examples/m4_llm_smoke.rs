//! M4 验收冒烟（可复跑）：模型列表、非流式与流式对话、TLS 连通性。
//!
//! 用法（在 src-tauri 下）：
//! ```sh
//! cargo run --example m4_llm_smoke
//! cargo run --example m4_llm_smoke -- --base-url http://127.0.0.1:18000/v1
//! ```
//! 本示例不读取、不使用任何 API Key：只探测本地服务，并做一次不带凭据的 TLS 握手。
//! 输出里只有结果与耗时。

use std::future::Future;
use std::time::{Duration, Instant};

use paper_reader_lib::llm::{
    ChatMessage, ChatOptions, Endpoint, StreamEvent, chat_once, chat_stream, list_models,
};

/// owner 机器上的 Splash 桌面应用默认端口（`splash serve` CLI 是 8000）。
const SPLASH: &str = "http://127.0.0.1:18000/v1";
const OLLAMA: &str = "http://127.0.0.1:11434/v1";
/// 仅用于确认 rustls 能完成握手；与任何模型服务商无关。
const TLS_PROBE: &str = "https://api.github.com/";

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build tokio runtime");
    runtime.block_on(run(&args));
}

async fn run(args: &[String]) {
    let custom: Vec<&str> = args
        .windows(2)
        .filter(|pair| pair[0] == "--base-url")
        .map(|pair| pair[1].as_str())
        .collect();
    if custom.is_empty() {
        full_check("Splash", SPLASH).await;
        models_only("Ollama", OLLAMA).await;
        tls_check().await;
    } else {
        for base_url in custom {
            full_check("自定义端点", base_url).await;
        }
    }
}

/// 模型列表 + 非流式 + 英文/中文流式。
async fn full_check(label: &str, base_url: &str) {
    println!("== {label}（{base_url}）==");

    let endpoint = Endpoint::new(base_url, "", "");
    let (result, elapsed) = timed(|| list_models(&endpoint)).await;
    let models = match result {
        Ok(models) => models,
        Err(error) => {
            report("模型列表", &Err(error), elapsed);
            return;
        }
    };
    report("模型列表", &Ok(()), elapsed);
    println!("              共 {} 个", models.len());
    for model in &models {
        println!("              - {model}");
    }
    let Some(model) = models.first() else {
        println!("              没有可用模型，跳过对话探测");
        return;
    };
    let endpoint = Endpoint::new(base_url, "", model);
    let options = ChatOptions {
        disable_thinking: false,
        max_tokens: Some(32),
        temperature: Some(0.0),
        read_timeout: None,
        timeout: Duration::from_secs(120),
    };

    let messages = [ChatMessage::user(
        "Reply with exactly the single word: pong",
    )];
    let (result, elapsed) = timed(|| chat_once(&endpoint, &messages, &options)).await;
    match &result {
        Ok(outcome) => {
            report("非流式", &Ok(()), elapsed);
            println!(
                "              content={:?}，思考 {} 字，finish={:?}",
                outcome.content,
                outcome.reasoning.chars().count(),
                outcome.finish_reason
            );
        }
        Err(_) => report("非流式", &result.map(|_| ()), elapsed),
    }

    // 思考模型把 max_tokens 也花在思考上（上限 32 时正文为空、finish=length），
    // 流式探测给足额度，才能看到中文正文跨分片到达。
    let stream_options = ChatOptions {
        disable_thinking: false,
        max_tokens: Some(512),
        temperature: Some(0.0),
        read_timeout: None,
        timeout: Duration::from_secs(120),
    };

    for prompt in [
        "Reply with exactly the single word: pong",
        "用不超过 15 个字说明什么是注意力机制",
    ] {
        let messages = [ChatMessage::user(prompt)];
        let started = Instant::now();
        let mut first_event_ms: Option<u128> = None;
        let mut reasoning_chunks = 0usize;
        let mut content_chunks = 0usize;
        let result = chat_stream(&endpoint, &messages, &stream_options, |event| {
            first_event_ms.get_or_insert_with(|| started.elapsed().as_millis());
            match event {
                StreamEvent::Reasoning { .. } => reasoning_chunks += 1,
                StreamEvent::Delta { .. } => content_chunks += 1,
                StreamEvent::Done { .. } => {}
            }
        })
        .await;
        match &result {
            Ok(outcome) => {
                report("流式", &Ok(()), started.elapsed());
                println!(
                    "              首事件 {}ms，思考 {reasoning_chunks} 片 / 正文 {content_chunks} 片，content={:?}，finish={:?}",
                    first_event_ms.unwrap_or(0),
                    outcome.content,
                    outcome.finish_reason
                );
            }
            Err(_) => report("流式", &result.map(|_| ()), started.elapsed()),
        }
    }
}

/// 只拉模型列表（该服务上可能没有对话模型）。
async fn models_only(label: &str, base_url: &str) {
    println!("== {label}（{base_url}）==");
    let endpoint = Endpoint::new(base_url, "", "");
    let (result, elapsed) = timed(|| list_models(&endpoint)).await;
    match result {
        Ok(models) => {
            report("模型列表", &Ok(()), elapsed);
            println!("              共 {} 个", models.len());
            for model in &models {
                println!("              - {model}");
            }
        }
        Err(error) => report("模型列表", &Err(error), elapsed),
    }
}

/// 云端服务商走 HTTPS，mock 测试覆盖不到 TLS；这里确认一次握手与错误归类。
async fn tls_check() {
    println!("== TLS（{TLS_PROBE}）==");
    let endpoint = Endpoint::new(TLS_PROBE, "", "");
    let (result, elapsed) = timed(|| list_models(&endpoint)).await;
    match result {
        // 该地址不提供模型列表：握手成功后拿到的是 HTML，被归类为接口错误。
        Err(error) if error.kind == paper_reader_lib::llm::ErrorKind::Api => {
            report("TLS 握手", &Ok(()), elapsed);
            println!("              已收到 HTTPS 响应（非模型列表，按预期归类为接口错误）");
        }
        Ok(_) => report("TLS 握手", &Ok(()), elapsed),
        Err(error) => report("TLS 握手", &Err(error), elapsed),
    }
}

fn report(step: &str, result: &Result<(), paper_reader_lib::llm::LlmError>, elapsed: Duration) {
    match result {
        Ok(()) => println!("  {step:<10} 成功（{}ms）", elapsed.as_millis()),
        Err(error) => println!(
            "  {step:<10} 失败 [{}] {}（{}ms）",
            error.kind.label(),
            error.message,
            elapsed.as_millis()
        ),
    }
}

async fn timed<T, Fut>(work: impl FnOnce() -> Fut) -> (T, Duration)
where
    Fut: Future<Output = T>,
{
    let started = Instant::now();
    (work().await, started.elapsed())
}
