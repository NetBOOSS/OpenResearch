//! OpenAI 兼容 chat completions 的调用封装（T5.3）。
//!
//! - [`chat_once`]：非流式，一次拿到完整回复。
//! - [`chat_stream`]：SSE 流式，逐 token 回调；思考内容与正文分开，互不混入。
//! - [`list_models`]：拉取 `GET /models` 的模型名列表。
//!
//! 所有请求都从 Rust 发出：Key 不进 WebView，也不受浏览器跨域限制
//!（所以 Ollama 不需要配置 OLLAMA_ORIGINS）。

pub mod context;
pub mod error;
pub mod prompts;
pub mod segment;
pub mod sse;

#[cfg(test)]
pub(crate) mod mock;

use std::fmt;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub use error::{ErrorKind, LlmError};
use error::{from_reqwest, from_status, redact, truncate};
pub use sse::{ChatChunk, SseParser};
use sse::{ChatStreamItem, SseEvent, parse_chat_data, stream_error};

/// 建立连接的超时。
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// 相邻两次读到数据之间的最大间隔，因此也是「等首 token」的上限。
/// 本地大模型首次加载可能要几十秒，放宽到 120 秒。
pub const READ_TIMEOUT: Duration = Duration::from_secs(120);
/// 非流式请求的默认总超时。
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);
/// 连接测试的超时。本地大模型首次加载可能要几十秒，所以放宽到 90 秒。
pub const TEST_TIMEOUT: Duration = Duration::from_secs(90);

/// 关思考的请求写法。各家 OpenAI 兼容服务认的参数不一样，按服务商类型选
///（见 [`crate::provider::thinking_style`]）；服务端不认时的退路见 `open_chat`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ThinkingStyle {
    /// OpenAI 的写法：`reasoning_effort: "none"`。Ollama 的兼容端点和多数云端网关也认它。
    #[default]
    ReasoningEffort,
    /// llama.cpp / vLLM 系（Splash）：`chat_template_kwargs: {"enable_thinking": false}`。
    ChatTemplateKwargs,
    /// DeepSeek、智谱：`thinking: {"type": "disabled"}`。
    ThinkingDisabled,
    /// 通义（百炼）、SiliconFlow：顶层 `enable_thinking: false`（布尔，不是对象）。
    EnableThinkingFlag,
    /// 关不了思考、只认推理强度的服务（Kimi K3 系列：low / high / max，缺省 max）：
    /// `reasoning_effort: "low"`。没有「关」这个档位，压到最低档是能做到的极限。
    ReasoningLow,
    /// 这家没有对应的参数可发（OpenRouter 用的是自家的 `reasoning` 对象，不认上面任何一种）。
    /// 带上「关思考」的选项也不往请求体里写东西，免得每次先吃一个 400 再重发。
    Unspecified,
}

impl ThinkingStyle {
    /// 把这个写法写进请求体。
    fn apply(self, body: &mut Value) {
        match self {
            ThinkingStyle::ReasoningEffort => body["reasoning_effort"] = json!("none"),
            ThinkingStyle::ChatTemplateKwargs => {
                body["chat_template_kwargs"] = json!({ "enable_thinking": false });
            }
            ThinkingStyle::ThinkingDisabled => {
                body["thinking"] = json!({ "type": "disabled" });
            }
            ThinkingStyle::EnableThinkingFlag => body["enable_thinking"] = json!(false),
            ThinkingStyle::ReasoningLow => body["reasoning_effort"] = json!("low"),
            ThinkingStyle::Unspecified => {}
        }
    }
}

/// 调用端点：BaseURL + Key + 模型。含明文 Key，`Debug` 只显示是否已设置。
#[derive(Clone)]
pub struct Endpoint {
    /// OpenAI 兼容服务的 BaseURL，例如 `https://api.deepseek.com`。
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    /// 这家服务关思考认哪个参数（见 [`ThinkingStyle`]）。
    pub thinking_style: ThinkingStyle,
}

impl Endpoint {
    pub fn new(
        base_url: impl Into<String>,
        api_key: impl Into<String>,
        model: impl Into<String>,
    ) -> Self {
        Endpoint {
            base_url: base_url.into().trim_end_matches('/').to_string(),
            api_key: api_key.into(),
            model: model.into(),
            thinking_style: ThinkingStyle::default(),
        }
    }

    /// 指定这家服务关思考的写法。
    pub fn with_thinking_style(mut self, style: ThinkingStyle) -> Self {
        self.thinking_style = style;
        self
    }

    /// 拼出接口地址，并顺便校验 BaseURL。
    fn url(&self, path: &str) -> Result<String, LlmError> {
        let url = reqwest::Url::parse(&format!("{}{path}", self.base_url))
            .map_err(|_| LlmError::api("BaseURL 不是合法的地址，请检查设置。"))?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(LlmError::api(
                "BaseURL 必须以 http:// 或 https:// 开头，请检查设置。",
            ));
        }
        Ok(url.to_string())
    }

    /// 请求的简短标识，用在错误文案里（BaseURL 不含 Key）。
    fn target(&self) -> &str {
        &self.base_url
    }
}

impl From<&crate::provider::ModelProvider> for Endpoint {
    fn from(provider: &crate::provider::ModelProvider) -> Self {
        Endpoint::new(
            provider.base_url.clone(),
            provider.api_key.clone(),
            provider.model.clone(),
        )
        .with_thinking_style(crate::provider::thinking_style(&provider.provider_type))
    }
}

impl fmt::Debug for Endpoint {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Endpoint")
            .field("base_url", &self.base_url)
            // 只说有没有 Key，不输出内容（哪怕是打码形式）。
            .field("api_key_set", &!self.api_key.is_empty())
            .field("model", &self.model)
            .finish()
    }
}

/// 一条对话消息。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

impl ChatMessage {
    pub fn new(role: impl Into<String>, content: impl Into<String>) -> Self {
        ChatMessage {
            role: role.into(),
            content: content.into(),
        }
    }

    pub fn system(content: impl Into<String>) -> Self {
        Self::new("system", content)
    }

    pub fn user(content: impl Into<String>) -> Self {
        Self::new("user", content)
    }

    pub fn assistant(content: impl Into<String>) -> Self {
        Self::new("assistant", content)
    }
}

/// 可选的调用参数。
#[derive(Debug, Clone)]
pub struct ChatOptions {
    /// 单次回复的最大 token 数；None 用服务端默认值。
    pub max_tokens: Option<u32>,
    /// 采样温度；None 用服务端默认值。
    pub temperature: Option<f64>,
    /// 让思考模型直接给正文、不先输出思考过程。具体发哪个参数由端点的
    /// [`ThinkingStyle`] 决定；服务端不认时先降到 low 档、再去掉参数重发（见 `open_chat`）。
    pub disable_thinking: bool,
    /// 读超时（相邻两次读到数据之间的上限；也是等首块的上限）。None = 默认 120 秒。
    /// 降级直连轮用它收紧（二期 D 的顺手项）。
    pub read_timeout: Option<Duration>,
    /// 非流式请求的总超时（流式请求只受连接/读取超时约束）。
    pub timeout: Duration,
}

impl Default for ChatOptions {
    fn default() -> Self {
        ChatOptions {
            max_tokens: None,
            temperature: None,
            disable_thinking: false,
            read_timeout: None,
            timeout: DEFAULT_TIMEOUT,
        }
    }
}

/// 一次调用的 token 用量（从响应的 `usage` 里读；服务端没报就是 `None`）。
/// 四期「科研大脑」的抽取成本核算靠它，字段缺失按 `None` 处理。
///
/// 序列化走前端惯用的 camelCase；OpenAI 兼容响应里 `usage` 是 snake_case，
/// 反序列化用别名两头都认。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TokenUsage {
    #[serde(alias = "prompt_tokens")]
    pub prompt_tokens: Option<u64>,
    #[serde(alias = "completion_tokens")]
    pub completion_tokens: Option<u64>,
    #[serde(alias = "total_tokens")]
    pub total_tokens: Option<u64>,
}

/// 一次调用的完整结果。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatOutcome {
    /// 正文。
    pub content: String,
    /// 思考过程（模型不输出时为空串）。不进对话正文。
    pub reasoning: String,
    pub finish_reason: Option<String>,
    /// token 用量；服务端不回报时为 `None`。
    pub usage: Option<TokenUsage>,
}

/// 流式过程中推给前端的事件，JSON 形如 `{"type":"delta","content":"你"}`。
///
/// `rename_all` 只管变体名；字段名要靠 `rename_all_fields` 才是 camelCase，
/// 否则前端读到的是 `finish_reason` 而拿不到 `finishReason`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum StreamEvent {
    /// 正文增量。
    Delta { content: String },
    /// 思考过程增量。
    Reasoning { content: String },
    /// 流正常结束（出错时不会收到，而是让命令本身失败）。
    Done { finish_reason: Option<String> },
}

fn client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT)
        .user_agent(concat!("paper_reader/", env!("CARGO_PKG_VERSION")))
}

/// 跟随系统/环境变量代理的客户端（云端服务商）。
fn proxied_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        client_builder()
            .build()
            .expect("reqwest client with rustls must build")
    })
}

/// 不走任何代理的客户端（本地引擎）。设了 HTTP_PROXY 这类环境变量时，
/// 发往 127.0.0.1 的请求否则会被代理转发出去而失败。
fn direct_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        client_builder()
            .no_proxy()
            .build()
            .expect("reqwest client with rustls must build")
    })
}

fn client_for(base_url: &str) -> &'static reqwest::Client {
    if is_local(base_url) {
        direct_client()
    } else {
        proxied_client()
    }
}

/// 带自定读超时的客户端（降级直连轮用，二期 D 的顺手项）：代理规则与共享客户端一致。
/// 每次现建一个——降级轮很少见，不值得为它常驻连接池。
fn client_for_with_read_timeout(base_url: &str, read: Duration) -> reqwest::Client {
    let mut builder = client_builder().read_timeout(read);
    if is_local(base_url) {
        builder = builder.no_proxy();
    }
    builder
        .build()
        .expect("reqwest client with rustls must build")
}

/// BaseURL 指向本机（localhost / 回环地址 / 0.0.0.0）。
fn is_local(base_url: &str) -> bool {
    let Some(url) = reqwest::Url::parse(base_url).ok() else {
        return false;
    };
    match url.host_str() {
        Some("localhost") => true,
        Some(host) => host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback() || ip.is_unspecified()),
        None => false,
    }
}

/// 请求体（OpenAI 兼容 chat completions）。
fn request_body(
    model: &str,
    messages: &[ChatMessage],
    options: &ChatOptions,
    stream: bool,
    thinking_style: ThinkingStyle,
) -> Result<Value, LlmError> {
    if messages.is_empty() {
        return Err(LlmError::api("对话内容为空，无法发起请求。"));
    }
    if model.trim().is_empty() {
        return Err(LlmError::api(
            "这份配置还没有模型名，请先在设置里获取或填写。",
        ));
    }
    let mut body = json!({
        "model": model,
        "messages": messages,
        "stream": stream,
    });
    if let Some(max_tokens) = options.max_tokens {
        body["max_tokens"] = json!(max_tokens);
    }
    if let Some(temperature) = options.temperature {
        // NaN / 无穷大没有 JSON 表示，宁可在这里拒绝，也不要发一个服务端看不懂的请求。
        let temperature = serde_json::Number::from_f64(temperature)
            .ok_or_else(|| LlmError::api("采样温度必须是有限数值。"))?;
        body["temperature"] = Value::Number(temperature);
    }
    if options.disable_thinking {
        thinking_style.apply(&mut body);
    }
    Ok(body)
}

/// 服务端认为请求参数本身有问题的状态码：多半是不认「关思考」的那个参数。
fn rejects_parameters(status: reqwest::StatusCode) -> bool {
    status == reqwest::StatusCode::BAD_REQUEST
        || status == reqwest::StatusCode::UNPROCESSABLE_ENTITY
}

/// 关思考被拒（400 / 422）以后的退路，按顺序试：(写法, 这一回带不带「关思考」)。
///
/// 先压到最低档（`reasoning_effort: "low"`），最低档也被拒再去掉参数。第一回发的就是 low 的端点
/// （Kimi）不重发一遍一样的；没有参数可发的端点（OpenRouter）只走最后一档。
fn thinking_fallbacks(style: ThinkingStyle) -> Vec<(ThinkingStyle, bool)> {
    let plain = (ThinkingStyle::Unspecified, false);
    match style {
        ThinkingStyle::ReasoningLow | ThinkingStyle::Unspecified => vec![plain],
        _ => vec![(ThinkingStyle::ReasoningLow, true), plain],
    }
}

/// 发出对话请求，拿到成功（2xx）的响应；不成功时返回归类后的错误。
///
/// 关思考的参数各家写法不一，云端那几家只对照了文档、没法逐一实测。所以留一条退路
/// （[`thinking_fallbacks`]，五期 E-2/F7）：服务端以 400 / 422 拒绝时，先把思考压到最低档
/// （`reasoning_effort: "low"`）重发；最低档也被拒，再去掉这个参数按普通模式重发——最坏是
/// 这一次没关成思考，而不是请求失败。关不掉思考的模型（智谱 GLM-5.3 起：`thinking.type:
/// disabled` 被 1210 拒，点名让用 low / high / max）这样就落在 low 上，不再是默认档的长思考。
/// 重发都发生在开始生成之前，不计费。
async fn open_chat(
    client: &reqwest::Client,
    endpoint: &Endpoint,
    messages: &[ChatMessage],
    options: &ChatOptions,
    stream: bool,
) -> Result<reqwest::Response, LlmError> {
    let url = endpoint.url("/chat/completions")?;
    let mut response = send(
        chat_request(client, &url, endpoint, messages, options, stream)?,
        endpoint,
    )
    .await?;
    if options.disable_thinking && rejects_parameters(response.status()) {
        for (style, disable_thinking) in thinking_fallbacks(endpoint.thinking_style) {
            if !rejects_parameters(response.status()) {
                // 上一档已经被接受（或是与参数无关的错误）：不再往下试。
                break;
            }
            let retry = ChatOptions {
                disable_thinking,
                ..options.clone()
            };
            let mut variant = endpoint.clone();
            variant.thinking_style = style;
            let request = chat_request(client, &url, &variant, messages, &retry, stream)?;
            response = send(request, endpoint).await?;
        }
    }
    if !response.status().is_success() {
        return Err(status_error(response, &endpoint.api_key).await);
    }
    Ok(response)
}

/// 组好一个对话请求（还没发出）。流式请求不设总超时：整段生成的时长不可控，
/// 只靠连接超时和「多久没读到新数据」约束。
fn chat_request(
    client: &reqwest::Client,
    url: &str,
    endpoint: &Endpoint,
    messages: &[ChatMessage],
    options: &ChatOptions,
    stream: bool,
) -> Result<reqwest::RequestBuilder, LlmError> {
    let body = request_body(
        &endpoint.model,
        messages,
        options,
        stream,
        endpoint.thinking_style,
    )?;
    let request = client.post(url).json(&body);
    Ok(if stream {
        request
    } else {
        request.timeout(options.timeout)
    })
}

/// 带上鉴权头（Key 为空则不带，本地引擎默认无鉴权）并发出请求，把连接层错误归类。
async fn send(
    request: reqwest::RequestBuilder,
    endpoint: &Endpoint,
) -> Result<reqwest::Response, LlmError> {
    let request = if endpoint.api_key.is_empty() {
        request
    } else {
        request.bearer_auth(&endpoint.api_key)
    };
    request
        .send()
        .await
        .map_err(|error| from_reqwest(&error, endpoint.target(), &endpoint.api_key))
}

/// 读取非 2xx 响应的说明文字并归类。
async fn status_error(response: reqwest::Response, secret: &str) -> LlmError {
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    from_status(status, &body, secret)
}

/// 拉取模型名列表（去重并排序，便于界面展示）。
pub async fn list_models(endpoint: &Endpoint) -> Result<Vec<String>, LlmError> {
    list_models_via(client_for(&endpoint.base_url), endpoint).await
}

async fn list_models_via(
    client: &reqwest::Client,
    endpoint: &Endpoint,
) -> Result<Vec<String>, LlmError> {
    let url = endpoint.url("/models")?;
    let response = send(client.get(&url).timeout(DEFAULT_TIMEOUT), endpoint).await?;
    if !response.status().is_success() {
        return Err(status_error(response, &endpoint.api_key).await);
    }
    let body = response.text().await.unwrap_or_default();
    parse_models(&body)
}

/// 从 `GET /models` 的响应体里取模型名。兼容 `data[].id`（OpenAI / Ollama / Splash）
/// 与 `models[].name` / `models[].model`（个别网关）。
pub fn parse_models(body: &str) -> Result<Vec<String>, LlmError> {
    let value: Value = serde_json::from_str(body).map_err(|_| {
        LlmError::api("模型列表不是有效的 JSON，请确认 BaseURL 指向 OpenAI 兼容接口。")
    })?;
    let mut ids: Vec<String> = Vec::new();
    for (list, keys) in [
        ("data", &["id", "name", "model"][..]),
        ("models", &["name", "model", "id"][..]),
    ] {
        if let Some(items) = value.get(list).and_then(Value::as_array) {
            for item in items {
                if let Some(id) = keys.iter().find_map(|key| item.get(*key)?.as_str()) {
                    ids.push(id.to_string());
                }
            }
        }
    }
    ids.sort();
    ids.dedup();
    Ok(ids)
}

/// 非流式对话：一次拿到完整回复。
pub async fn chat_once(
    endpoint: &Endpoint,
    messages: &[ChatMessage],
    options: &ChatOptions,
) -> Result<ChatOutcome, LlmError> {
    chat_once_via(client_for(&endpoint.base_url), endpoint, messages, options).await
}

async fn chat_once_via(
    client: &reqwest::Client,
    endpoint: &Endpoint,
    messages: &[ChatMessage],
    options: &ChatOptions,
) -> Result<ChatOutcome, LlmError> {
    let response = open_chat(client, endpoint, messages, options, false).await?;
    let text = response.text().await.unwrap_or_default();
    parse_chat_completion(&text, &endpoint.api_key)
}

/// 连接测试的结果（T5.2）。失败不抛错：前端要原样展示类别与原因。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionTestResult {
    pub ok: bool,
    /// 实际测试的模型：配置里填的模型，或模型名留空时从 `/models` 自动选取的第一个。
    pub model: Option<String>,
    /// 对话请求本身的耗时（模型名留空时不含拉取模型列表的时间）。
    pub latency_ms: u64,
    pub error: Option<LlmError>,
}

/// 用一个最小请求测试连接：发一句 "hi"、最多生成 8 个 token。
pub async fn test_connection(endpoint: &Endpoint) -> ConnectionTestResult {
    test_connection_with(endpoint, TEST_TIMEOUT).await
}

/// 同 [`test_connection`]，超时可调（测试用）。
pub async fn test_connection_with(endpoint: &Endpoint, timeout: Duration) -> ConnectionTestResult {
    let mut endpoint = Endpoint {
        model: endpoint.model.trim().to_string(),
        ..endpoint.clone()
    };

    // 模型名留空：先问服务有哪些模型，取第一个（本地引擎通常只加载一个模型）。
    if endpoint.model.is_empty() {
        match list_models(&endpoint).await {
            Ok(models) if !models.is_empty() => endpoint.model = models[0].clone(),
            Ok(_) => {
                return ConnectionTestResult::failed(
                    Duration::ZERO,
                    LlmError::api("服务可以访问，但上面没有可用的模型。"),
                );
            }
            Err(error) => return ConnectionTestResult::failed(Duration::ZERO, error),
        }
    }

    let options = ChatOptions {
        max_tokens: Some(8),
        temperature: None,
        disable_thinking: false,
        read_timeout: None,
        timeout,
    };
    let started = Instant::now();
    // 耗时必须跨过 await 再取：先取后等会得到 0。
    let outcome = chat_once(&endpoint, &[ChatMessage::user("hi")], &options).await;
    let latency = started.elapsed();
    match outcome {
        Ok(_) => ConnectionTestResult {
            ok: true,
            model: Some(endpoint.model),
            latency_ms: latency.as_millis() as u64,
            error: None,
        },
        Err(error) => ConnectionTestResult::failed(latency, error),
    }
}

impl ConnectionTestResult {
    /// 构造一个失败结果（命令层在还没发出请求就出错时也用它）。
    pub fn failed(latency: Duration, error: LlmError) -> Self {
        ConnectionTestResult {
            ok: false,
            model: None,
            latency_ms: latency.as_millis() as u64,
            error: Some(error),
        }
    }
}

/// 从非流式响应体里取出回复。
pub fn parse_chat_completion(body: &str, secret: &str) -> Result<ChatOutcome, LlmError> {
    let value: Value = serde_json::from_str(body).map_err(|_| {
        LlmError::api("模型服务返回的内容不是 JSON，请确认 BaseURL 指向 OpenAI 兼容接口。")
    })?;
    if let Some(error) = value.get("error").filter(|error| !error.is_null()) {
        return Err(stream_error(error, body, secret));
    }
    let choice = value
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
        .ok_or_else(|| LlmError::api("模型服务的响应里没有回复内容（choices）。"))?;
    let message = choice
        .get("message")
        .ok_or_else(|| LlmError::api("模型服务的响应里没有回复内容（message）。"))?;
    let text =
        |holder: &Value, key: &str| holder.get(key).and_then(Value::as_str).map(str::to_string);
    Ok(ChatOutcome {
        content: text(message, "content").unwrap_or_default(),
        reasoning: text(message, "reasoning_content")
            .or_else(|| text(message, "reasoning"))
            .unwrap_or_default(),
        finish_reason: text(choice, "finish_reason"),
        usage: value
            .get("usage")
            .filter(|usage| !usage.is_null())
            .and_then(|usage| serde_json::from_value(usage.clone()).ok()),
    })
}

/// 流式对话：每收到一段增量就调用 `on_event`，结束后返回完整结果。
///
/// 思考内容（`delta.reasoning_content`）走 [`StreamEvent::Reasoning`]，
/// 不会拼进 [`ChatOutcome::content`]。
pub async fn chat_stream<F>(
    endpoint: &Endpoint,
    messages: &[ChatMessage],
    options: &ChatOptions,
    on_event: F,
) -> Result<ChatOutcome, LlmError>
where
    F: FnMut(StreamEvent),
{
    // 读超时按调用给的来（None = 默认 120 秒）：降级轮收紧，正常轮不变。
    let owned;
    let client: &reqwest::Client = match options.read_timeout {
        Some(read) if read != READ_TIMEOUT => {
            owned = client_for_with_read_timeout(&endpoint.base_url, read);
            &owned
        }
        _ => client_for(&endpoint.base_url),
    };
    chat_stream_via(client, endpoint, messages, options, on_event).await
}

async fn chat_stream_via<F>(
    client: &reqwest::Client,
    endpoint: &Endpoint,
    messages: &[ChatMessage],
    options: &ChatOptions,
    mut on_event: F,
) -> Result<ChatOutcome, LlmError>
where
    F: FnMut(StreamEvent),
{
    let mut response = open_chat(client, endpoint, messages, options, true).await?;

    let mut parser = SseParser::new();
    let mut stream = StreamAccumulator::default();
    while !stream.finished {
        // 每个字节块的边界与 SSE 事件的边界无关，重组交给 SseParser。
        let chunk = response
            .chunk()
            .await
            .map_err(|error| from_reqwest(&error, endpoint.target(), &endpoint.api_key))?;
        let Some(chunk) = chunk else { break };
        stream.push_events(parser.feed(&chunk), &endpoint.api_key, &mut on_event)?;
    }
    if !stream.finished {
        stream.push_events(parser.finish(), &endpoint.api_key, &mut on_event)?;
    }

    let outcome = stream.finish(parser.overflowed())?;
    on_event(StreamEvent::Done {
        finish_reason: outcome.finish_reason.clone(),
    });
    Ok(outcome)
}

/// 把流式分片攒成完整结果，并把增量回调出去。
#[derive(Debug, Default)]
struct StreamAccumulator {
    outcome: ChatOutcome,
    /// 已收到 `[DONE]`，之后的内容忽略。
    finished: bool,
    /// 收到的 SSE 事件数（用于识别「对方根本没发 SSE」）。
    events: usize,
}

impl StreamAccumulator {
    fn push_events(
        &mut self,
        events: Vec<SseEvent>,
        secret: &str,
        on_event: &mut impl FnMut(StreamEvent),
    ) -> Result<(), LlmError> {
        for event in events {
            if self.finished {
                break;
            }
            self.events += 1;
            if event.event.as_deref() == Some("error") {
                return Err(parse_chat_data(&event.data, secret)
                    .err()
                    .unwrap_or_else(|| {
                        LlmError::api(redact(
                            &format!(
                                "模型服务在响应中途返回错误：{}",
                                truncate(event.data.trim(), 200)
                            ),
                            secret,
                        ))
                    }));
            }
            match parse_chat_data(&event.data, secret)? {
                Some(ChatStreamItem::Done) => self.finished = true,
                Some(ChatStreamItem::Chunk(chunk)) => self.push_chunk(chunk, on_event),
                None => {}
            }
        }
        Ok(())
    }

    fn push_chunk(&mut self, chunk: ChatChunk, on_event: &mut impl FnMut(StreamEvent)) {
        if let Some(content) = chunk.content {
            self.outcome.content.push_str(&content);
            on_event(StreamEvent::Delta { content });
        }
        if let Some(content) = chunk.reasoning {
            self.outcome.reasoning.push_str(&content);
            on_event(StreamEvent::Reasoning { content });
        }
        if let Some(reason) = chunk.finish_reason {
            self.outcome.finish_reason = Some(reason);
        }
    }

    /// 流结束后的检查：一条 SSE 事件都没有，说明对方返回的不是流式数据。
    fn finish(self, overflowed: bool) -> Result<ChatOutcome, LlmError> {
        if self.events == 0 {
            return Err(LlmError::api(if overflowed {
                "模型服务返回的数据流不是预期的 SSE 格式。"
            } else {
                "模型服务没有返回流式数据，可能不支持 stream 参数。"
            }));
        }
        Ok(self.outcome)
    }
}

#[cfg(test)]
mod tests {
    use super::mock::{MockServer, RecordedRequest, Scripted};
    use super::*;
    use std::sync::Arc;

    /// 明显是测试用的假 Key。
    const TEST_KEY: &str = "test-key-1234567890abcd";

    /// Splash 实测到的流格式：先思考、再正文、尾帧带 finish_reason、最后 [DONE]。
    const FRAMES: &str = concat!(
        "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"\"},\"finish_reason\":null}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"思考中\"},\"finish_reason\":null}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"文献\"},\"finish_reason\":null}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"阅读\"},\"finish_reason\":null}]}\n\n",
        "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
        "data: [DONE]\n\n",
    );

    fn expected_events() -> Vec<StreamEvent> {
        vec![
            StreamEvent::Reasoning {
                content: "思考中".to_string(),
            },
            StreamEvent::Delta {
                content: "文献".to_string(),
            },
            StreamEvent::Delta {
                content: "阅读".to_string(),
            },
            StreamEvent::Done {
                finish_reason: Some("stop".to_string()),
            },
        ]
    }

    fn api(server: &MockServer) -> Endpoint {
        Endpoint::new(format!("{}/v1", server.base_url), TEST_KEY, "test-model")
    }

    fn user_prompt() -> [ChatMessage; 1] {
        [ChatMessage::user("你好")]
    }

    /// 确定性伪随机切块（1~5 字节一块），用于模拟 TCP 分片。
    fn scattered(text: &str, seed: u64) -> Vec<Vec<u8>> {
        let mut state = seed;
        let mut next = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state % 5 + 1) as usize
        };
        let bytes = text.as_bytes();
        let mut chunks = Vec::new();
        let mut rest = bytes;
        while !rest.is_empty() {
            let size = next().min(rest.len());
            chunks.push(rest[..size].to_vec());
            rest = &rest[size..];
        }
        chunks
    }

    async fn collect(endpoint: &Endpoint) -> (Result<ChatOutcome, LlmError>, Vec<StreamEvent>) {
        collect_with(endpoint, &ChatOptions::default()).await
    }

    async fn collect_with(
        endpoint: &Endpoint,
        options: &ChatOptions,
    ) -> (Result<ChatOutcome, LlmError>, Vec<StreamEvent>) {
        let mut events = Vec::new();
        let result = chat_stream(endpoint, &user_prompt(), options, |event| {
            events.push(event)
        })
        .await;
        (result, events)
    }

    fn assert_expected(result: &Result<ChatOutcome, LlmError>, events: &[StreamEvent]) {
        let outcome = result
            .as_ref()
            .unwrap_or_else(|error| panic!("stream failed: {error:?}"));
        assert_eq!(outcome.content, "文献阅读");
        assert_eq!(outcome.reasoning, "思考中");
        assert_eq!(outcome.finish_reason.as_deref(), Some("stop"));
        assert_eq!(events, expected_events());
    }

    #[tokio::test]
    async fn stream_reassembles_frames_whose_boundaries_ignore_event_boundaries() {
        // 把整个流打散成 1~5 字节的小块：一行 data、一个汉字、甚至空行都会被切在块中间。
        let chunks = scattered(FRAMES, 7);
        assert!(
            chunks.len() > 60,
            "stream should be split into many small chunks"
        );
        let server = MockServer::start(move |_| Scripted::sse(200, chunks.clone()));
        let (result, events) = collect(&api(&server)).await;
        assert_expected(&result, &events);
    }

    #[tokio::test]
    async fn stream_reassembles_every_two_way_split() {
        // 沿途取一批位置，把流切成两块，结果都必须一致
        //（全部边界在 sse.rs 的纯函数测试里穷举过，这里验证的是真实 TCP 路径）。
        let bytes = FRAMES.as_bytes();
        for split in (0..=bytes.len()).step_by(11) {
            let head = bytes[..split].to_vec();
            let tail = bytes[split..].to_vec();
            let server = MockServer::start(move |_| {
                Scripted::sse(200, vec![head.as_slice(), tail.as_slice()])
            });
            let (result, events) = collect(&api(&server)).await;
            if let Err(error) = &result {
                panic!("split at byte {split}: {error:?}");
            }
            assert_expected(&result, &events);
        }
    }

    #[tokio::test]
    async fn stream_reassembles_many_events_packed_into_one_chunk() {
        // 反过来：整个流一次到达，一块里有多条事件。
        let server = MockServer::start(move |_| Scripted::sse(200, vec![FRAMES.as_bytes()]));
        let (result, events) = collect(&api(&server)).await;
        assert_expected(&result, &events);
    }

    #[tokio::test]
    async fn stream_sends_an_openai_compatible_request() {
        let server = MockServer::start(move |_| Scripted::sse(200, vec![FRAMES.as_bytes()]));
        let options = ChatOptions {
            disable_thinking: false,
            read_timeout: None,
            max_tokens: Some(64),
            temperature: Some(0.2),
            timeout: Duration::from_secs(5),
        };
        chat_stream(
            &api(&server),
            &[ChatMessage::system("规则"), ChatMessage::user("你好")],
            &options,
            |_| {},
        )
        .await
        .expect("stream");

        let requests = server.requests();
        assert_eq!(requests.len(), 1);
        let request = &requests[0];
        assert_eq!(request.method, "POST");
        assert_eq!(request.path, "/v1/chat/completions");
        let expected = format!("Bearer {TEST_KEY}");
        assert_eq!(request.header("authorization"), Some(expected.as_str()));
        assert_eq!(request.header("content-type"), Some("application/json"));
        let body = request.json();
        assert_eq!(body["model"], "test-model");
        assert_eq!(body["stream"], true);
        assert_eq!(body["max_tokens"], 64);
        assert_eq!(body["temperature"], 0.2);
        assert_eq!(
            body["messages"][0],
            json!({"role": "system", "content": "规则"})
        );
        assert_eq!(
            body["messages"][1],
            json!({"role": "user", "content": "你好"})
        );
    }

    #[tokio::test]
    async fn stream_without_done_marker_but_with_content_is_accepted() {
        let frames = "data: {\"choices\":[{\"delta\":{\"content\":\"好\"}}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}]}\n\n";
        let server = MockServer::start(move |_| Scripted::sse(200, vec![frames.as_bytes()]));
        let (result, events) = collect(&api(&server)).await;
        assert_eq!(result.unwrap().content, "好");
        assert_eq!(
            events.last(),
            Some(&StreamEvent::Done {
                finish_reason: Some("length".to_string())
            })
        );
    }

    #[tokio::test]
    async fn content_after_done_marker_is_ignored() {
        let frames =
            format!("{FRAMES}data: {{\"choices\":[{{\"delta\":{{\"content\":\"多余\"}}}}]}}\n\n");
        let server = MockServer::start(move |_| Scripted::sse(200, vec![frames.as_bytes()]));
        let (result, events) = collect(&api(&server)).await;
        assert_expected(&result, &events);
    }

    #[tokio::test]
    async fn non_sse_response_to_a_stream_request_is_reported() {
        let server = MockServer::start(move |_| {
            Scripted::json(
                200,
                r#"{"choices":[{"message":{"role":"assistant","content":"整段"}}]}"#,
            )
        });
        let error = chat_stream(
            &api(&server),
            &user_prompt(),
            &ChatOptions::default(),
            |_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(error.kind, ErrorKind::Api);
        assert!(
            error.message.contains("没有返回流式数据"),
            "{}",
            error.message
        );
    }

    #[tokio::test]
    async fn error_event_in_the_stream_fails_the_call() {
        let frames = "data: {\"choices\":[{\"delta\":{\"content\":\"半\"}}]}\n\nevent: error\ndata: {\"error\":{\"message\":\"server exploding\"}}\n\n";
        let server = MockServer::start(move |_| Scripted::sse(200, vec![frames.as_bytes()]));
        let mut events = Vec::new();
        let error = chat_stream(
            &api(&server),
            &user_prompt(),
            &ChatOptions::default(),
            |event| events.push(event),
        )
        .await
        .unwrap_err();
        assert_eq!(error.kind, ErrorKind::Api);
        assert!(
            error.message.contains("server exploding"),
            "{}",
            error.message
        );
        // 出错时不发 Done。
        assert_eq!(
            events,
            vec![StreamEvent::Delta {
                content: "半".to_string()
            }]
        );
    }

    #[tokio::test]
    async fn chat_once_parses_a_full_completion() {
        let server = MockServer::start(move |_| {
            Scripted::json(
                200,
                r#"{"id":"c1","model":"test-model","choices":[{"index":0,"message":{"role":"assistant","content":"pong","reasoning_content":"想"},"finish_reason":"stop"}],"usage":{"total_tokens":3}}"#,
            )
        });
        let outcome = chat_once(&api(&server), &user_prompt(), &ChatOptions::default())
            .await
            .expect("chat once");
        assert_eq!(
            outcome,
            ChatOutcome {
                content: "pong".to_string(),
                reasoning: "想".to_string(),
                finish_reason: Some("stop".to_string()),
                usage: Some(TokenUsage {
                    total_tokens: Some(3),
                    ..Default::default()
                }),
            }
        );
        let body = server.requests()[0].json();
        assert_eq!(body["stream"], false);
        // 不传可选项，交给服务端用默认值。
        assert!(body.get("max_tokens").is_none());
        assert!(body.get("temperature").is_none());
        assert!(body.get("chat_template_kwargs").is_none());
    }

    /// 不带关思考参数的选项：任何写法都不该出现在请求体里。
    fn assert_no_thinking_switch(body: &serde_json::Value) {
        assert!(body.get("chat_template_kwargs").is_none());
        assert!(body.get("reasoning_effort").is_none());
        assert!(body.get("thinking").is_none());
        assert!(body.get("enable_thinking").is_none());
    }

    /// 请求体里出现过的关思考字段（几种写法各占一个顶层字段）。
    const SWITCH_FIELDS: [&str; 4] = [
        "chat_template_kwargs",
        "reasoning_effort",
        "thinking",
        "enable_thinking",
    ];

    #[tokio::test]
    async fn disable_thinking_uses_the_writing_the_endpoint_specifies() {
        // (写法, 请求体里该出现的字段)
        let cases = [
            (
                ThinkingStyle::ChatTemplateKwargs,
                json!({ "chat_template_kwargs": { "enable_thinking": false } }),
            ),
            (
                ThinkingStyle::ReasoningEffort,
                json!({ "reasoning_effort": "none" }),
            ),
            (
                ThinkingStyle::ThinkingDisabled,
                json!({ "thinking": { "type": "disabled" } }),
            ),
            // 通义、SiliconFlow：顶层 enable_thinking: false（注意是布尔，不是对象）。
            (
                ThinkingStyle::EnableThinkingFlag,
                json!({ "enable_thinking": false }),
            ),
            // Kimi K3 关不了思考：把强度压到最低档。
            (
                ThinkingStyle::ReasoningLow,
                json!({ "reasoning_effort": "low" }),
            ),
        ];
        for (style, expected) in cases {
            let server = MockServer::start(move |_| Scripted::json(200, PONG));
            let endpoint = api(&server).with_thinking_style(style);
            let options = ChatOptions {
                disable_thinking: true,
                read_timeout: None,
                ..ChatOptions::default()
            };
            chat_once(&endpoint, &user_prompt(), &options)
                .await
                .expect("chat once");

            let body = server.requests()[0].json();
            for (key, value) in expected.as_object().expect("object") {
                assert_eq!(&body[key], value, "{style:?}");
            }
            // 只发这一种写法，不把几种一起塞给服务端。
            let sent: Vec<&str> = SWITCH_FIELDS
                .into_iter()
                .filter(|key| body.get(key).is_some())
                .collect();
            assert_eq!(
                sent,
                Vec::from_iter(
                    expected
                        .as_object()
                        .expect("object")
                        .keys()
                        .map(String::as_str)
                ),
                "{style:?}"
            );
        }
    }

    /// `Unspecified`（OpenRouter）：这家没有关思考的参数可发。带上「关思考」的选项也不往
    /// 请求体里塞任何一种写法——省得每次都吃一个 400 再重发。
    #[tokio::test]
    async fn unspecified_style_sends_no_switch_and_never_retries() {
        let server = MockServer::start(move |_| Scripted::json(200, PONG));
        let options = ChatOptions {
            disable_thinking: true,
            read_timeout: None,
            ..ChatOptions::default()
        };
        chat_once(
            &api(&server).with_thinking_style(ThinkingStyle::Unspecified),
            &user_prompt(),
            &options,
        )
        .await
        .expect("chat once");

        assert_eq!(server.requests().len(), 1);
        assert_no_thinking_switch(&server.requests()[0].json());
    }

    #[tokio::test]
    async fn thinking_switch_is_sent_only_when_asked() {
        let server = MockServer::start(move |_| Scripted::json(200, PONG));
        chat_once(
            &api(&server).with_thinking_style(ThinkingStyle::ChatTemplateKwargs),
            &user_prompt(),
            &ChatOptions::default(),
        )
        .await
        .expect("chat once");
        assert_no_thinking_switch(&server.requests()[0].json());
    }

    /// 服务端：带着关思考参数的请求一律 400，不带的原样成功（`ok` 是给正常请求的应答脚本）。
    fn picky_server(ok: Scripted) -> MockServer {
        MockServer::start(move |request| {
            let carries_switch = SWITCH_FIELDS
                .iter()
                .any(|key| request.json().get(key).is_some());
            if carries_switch {
                Scripted::json(
                    400,
                    r#"{"error":{"message":"Unrecognized request argument supplied: reasoning_effort"}}"#,
                )
            } else {
                ok.clone()
            }
        })
    }

    /// 什么样的请求都拒的服务（400）：三档都试过之后，把拒的理由原样报出来。
    #[tokio::test]
    async fn a_request_rejected_all_the_way_reports_the_rejection() {
        let server = MockServer::start(move |_| {
            Scripted::json(400, r#"{"error":{"message":"context length exceeded"}}"#)
        });
        let options = ChatOptions {
            disable_thinking: true,
            read_timeout: None,
            ..ChatOptions::default()
        };
        let error = chat_once(&api(&server), &user_prompt(), &options)
            .await
            .expect_err("still rejected");
        assert!(error.message.contains("context length"), "{error:?}");
        assert_eq!(server.requests().len(), 3);
    }

    /// 关思考的写法被拒（P5E2/F7）：先压到 low 档重发，low 也被拒才去掉参数。
    #[tokio::test]
    async fn a_rejected_thinking_switch_falls_back_to_low_then_to_plain() {
        let server = picky_server(Scripted::json(200, PONG));
        let options = ChatOptions {
            disable_thinking: true,
            read_timeout: None,
            max_tokens: Some(64),
            ..ChatOptions::default()
        };
        let outcome = chat_once(&api(&server), &user_prompt(), &options)
            .await
            .expect("falls back to the normal mode");

        // 回答照常拿到；三回：关 → low → 不带。
        assert_eq!(outcome.content, "pong");
        let requests = server.requests();
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[0].json()["reasoning_effort"], "none");
        assert_eq!(requests[1].json()["reasoning_effort"], "low");
        assert_no_thinking_switch(&requests[2].json());
        // 除了关思考参数，三回请求的其余部分一样（输出上限这些选项不丢）。
        let mut first = requests[0].json();
        first["reasoning_effort"] = json!("low");
        assert_eq!(first, requests[1].json());
        first
            .as_object_mut()
            .expect("object")
            .remove("reasoning_effort");
        assert_eq!(first, requests[2].json());
    }

    /// 关不掉思考的模型（智谱 GLM-5.3 起）：`thinking: disabled` 被 400 拒（1210「该模型始终思考，
    /// 不支持关闭思考；请使用 low、high 或 max」），`reasoning_effort: low` 认。这一类服务落在 low
    /// 档上，不再按默认档长思考。
    #[tokio::test]
    async fn a_switch_the_model_always_rejects_lands_on_the_low_effort() {
        let server = MockServer::start(move |request: &RecordedRequest| {
            if request.json().get("thinking").is_some() {
                Scripted::json(
                    400,
                    r#"{"error":{"code":"1210","message":"该模型始终思考，不支持关闭思考；请使用 low、high 或 max"}}"#,
                )
            } else {
                Scripted::json(200, PONG)
            }
        });
        let options = ChatOptions {
            disable_thinking: true,
            read_timeout: None,
            ..ChatOptions::default()
        };
        let endpoint = api(&server).with_thinking_style(ThinkingStyle::ThinkingDisabled);
        let outcome = chat_once(&endpoint, &user_prompt(), &options)
            .await
            .expect("lands on low");

        assert_eq!(outcome.content, "pong");
        let requests = server.requests();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].json()["thinking"]["type"], "disabled");
        // 第二回只带 low，不带原来的那个写法。
        assert_eq!(requests[1].json()["reasoning_effort"], "low");
        assert!(requests[1].json().get("thinking").is_none());
    }

    /// 第一回发的就是 low 的端点（Kimi）：被拒以后不重发一遍一样的，直接去掉参数。
    #[tokio::test]
    async fn an_endpoint_already_at_low_skips_the_low_rung() {
        let server = picky_server(Scripted::json(200, PONG));
        let options = ChatOptions {
            disable_thinking: true,
            read_timeout: None,
            ..ChatOptions::default()
        };
        let endpoint = api(&server).with_thinking_style(ThinkingStyle::ReasoningLow);
        chat_once(&endpoint, &user_prompt(), &options)
            .await
            .expect("falls back to the normal mode");

        let requests = server.requests();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].json()["reasoning_effort"], "low");
        assert_no_thinking_switch(&requests[1].json());
    }

    /// 没有参数可发的端点（OpenRouter）：第一回不带任何写法；被拒（与参数无关的 400）时不试 low
    /// （那家不认），只按原样重发一回。
    #[tokio::test]
    async fn an_endpoint_without_a_switch_never_sends_low() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let seen = Arc::new(AtomicUsize::new(0));
        let server = MockServer::start(move |_request: &RecordedRequest| {
            if seen.fetch_add(1, Ordering::SeqCst) == 0 {
                Scripted::json(400, r#"{"error":{"message":"bad request"}}"#)
            } else {
                Scripted::json(200, PONG)
            }
        });
        let options = ChatOptions {
            disable_thinking: true,
            read_timeout: None,
            ..ChatOptions::default()
        };
        let endpoint = api(&server).with_thinking_style(ThinkingStyle::Unspecified);
        chat_once(&endpoint, &user_prompt(), &options)
            .await
            .expect("falls back to the normal mode");

        let requests = server.requests();
        assert_eq!(requests.len(), 2);
        for request in requests {
            assert_no_thinking_switch(&request.json());
        }
    }

    #[tokio::test]
    async fn rejected_thinking_switch_is_retried_before_the_stream_starts() {
        let server = picky_server(Scripted::sse(200, [FRAMES]));
        let options = ChatOptions {
            disable_thinking: true,
            read_timeout: None,
            ..ChatOptions::default()
        };
        let (result, events) = collect_with(&api(&server), &options).await;

        // 退路走通：流是正常开始的，一个增量都没丢（关 → low → 不带）。
        assert_expected(&result, &events);
        let requests = server.requests();
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[1].json()["reasoning_effort"], "low");
        assert_no_thinking_switch(&requests[2].json());
    }

    #[tokio::test]
    async fn other_client_errors_are_not_retried() {
        // 鉴权失败跟关思考参数无关：不重发，错误原样报出来。
        let server = MockServer::start(move |_| {
            Scripted::json(401, r#"{"error":{"message":"Authentication Fails"}}"#)
        });
        let options = ChatOptions {
            disable_thinking: true,
            read_timeout: None,
            ..ChatOptions::default()
        };
        let error = chat_once(&api(&server), &user_prompt(), &options)
            .await
            .expect_err("unauthorized");
        assert_eq!(error.status, Some(401));
        assert_eq!(server.requests().len(), 1);
    }

    const PONG: &str =
        r#"{"choices":[{"message":{"role":"assistant","content":"pong"},"finish_reason":"stop"}]}"#;

    #[tokio::test]
    async fn connection_test_succeeds_with_a_minimal_request() {
        let server = MockServer::start(move |_| Scripted::json(200, PONG));
        let result = test_connection_with(&api(&server), Duration::from_secs(5)).await;
        assert!(result.ok, "{result:?}");
        assert_eq!(result.model.as_deref(), Some("test-model"));
        assert_eq!(result.error, None);

        // 只发了一个对话请求，内容是最小请求。
        let requests = server.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].path, "/v1/chat/completions");
        let body = requests[0].json();
        assert_eq!(body["messages"], json!([{"role": "user", "content": "hi"}]));
        assert_eq!(body["max_tokens"], 8);
        assert_eq!(body["stream"], false);
        assert!(body.get("temperature").is_none());
    }

    #[tokio::test]
    async fn connection_test_picks_a_model_when_none_is_configured() {
        // 模型名留空：先拉模型列表（自动选排序后的第一个），再用它发对话请求。
        let server = MockServer::start(move |request| match request.path.as_str() {
            "/v1/models" => Scripted::json(200, r#"{"data":[{"id":"zeta"},{"id":"alpha"}]}"#),
            _ => Scripted::json(200, PONG),
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "", "  ");
        let result = test_connection_with(&endpoint, Duration::from_secs(5)).await;
        assert!(result.ok, "{result:?}");
        assert_eq!(result.model.as_deref(), Some("alpha"));

        let requests = server.requests();
        assert_eq!(
            requests
                .iter()
                .map(|r| r.method.clone() + " " + &r.path)
                .collect::<Vec<_>>(),
            vec![
                "GET /v1/models".to_string(),
                "POST /v1/chat/completions".to_string()
            ]
        );
        assert_eq!(requests[1].json()["model"], "alpha");
    }

    #[tokio::test]
    async fn connection_test_reports_the_time_the_request_actually_took() {
        // 服务端故意等 120ms 再回应：成功与失败两条路径报出来的耗时都应覆盖这段等待。
        let slow = MockServer::start(move |_| Scripted {
            delay_before: Duration::from_millis(120),
            ..Scripted::json(200, PONG)
        });
        let result = test_connection_with(&api(&slow), Duration::from_secs(5)).await;
        assert!(result.ok, "{result:?}");
        assert!(result.latency_ms >= 100, "{result:?}");
        assert!(result.latency_ms < 5000, "{result:?}");

        let slow_reject = MockServer::start(move |_| Scripted {
            delay_before: Duration::from_millis(120),
            ..Scripted::json(401, r#"{"error":{"message":"nope"}}"#)
        });
        let result = test_connection_with(&api(&slow_reject), Duration::from_secs(5)).await;
        assert!(!result.ok);
        assert!(result.latency_ms >= 100, "{result:?}");
    }

    #[tokio::test]
    async fn connection_test_reports_why_it_failed() {
        let unauthorized = MockServer::start(move |_| {
            Scripted::json(401, r#"{"error":{"message":"Authentication Fails"}}"#)
        });
        let result = test_connection_with(&api(&unauthorized), Duration::from_secs(5)).await;
        assert!(!result.ok);
        assert_eq!(result.model, None);
        assert_eq!(result.error.as_ref().unwrap().kind, ErrorKind::Auth);
        assert_eq!(result.error.as_ref().unwrap().status, Some(401));

        let limited =
            MockServer::start(move |_| Scripted::json(429, r#"{"error":{"message":"slow down"}}"#));
        let result = test_connection_with(&api(&limited), Duration::from_secs(5)).await;
        assert_eq!(result.error.unwrap().kind, ErrorKind::RateLimited);

        // 服务在，但一个模型都没有。
        let empty = MockServer::start(move |_| Scripted::json(200, r#"{"data":[]}"#));
        let endpoint = Endpoint::new(format!("{}/v1", empty.base_url), "", "");
        let result = test_connection_with(&endpoint, Duration::from_secs(5)).await;
        let error = result.error.unwrap();
        assert_eq!(error.kind, ErrorKind::Api);
        assert!(
            error.message.contains("没有可用的模型"),
            "{}",
            error.message
        );
        assert_eq!(empty.requests().len(), 1, "must not send a chat request");

        // 没人在监听。
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let address = listener.local_addr().expect("addr");
        drop(listener);
        let endpoint = Endpoint::new(format!("http://{address}/v1"), "", "m");
        let result = test_connection_with(&endpoint, Duration::from_secs(5)).await;
        assert_eq!(result.error.unwrap().kind, ErrorKind::Network);
    }

    #[tokio::test]
    async fn connection_test_times_out_instead_of_hanging() {
        let server = MockServer::start(move |_| Scripted::hanging());
        let started = Instant::now();
        let result = test_connection_with(&api(&server), Duration::from_millis(300)).await;
        assert!(!result.ok);
        assert_eq!(result.error.unwrap().kind, ErrorKind::Timeout);
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "gave up too late"
        );
    }

    #[test]
    fn connection_test_result_serializes_in_camel_case() {
        let failed = ConnectionTestResult::failed(
            Duration::from_millis(120),
            LlmError::new(ErrorKind::Auth, "x"),
        );
        assert_eq!(
            serde_json::to_value(&failed).unwrap(),
            json!({
                "ok": false,
                "model": null,
                "latencyMs": 120,
                "error": {"kind": "auth", "message": "x", "status": null},
            })
        );
        let passed = ConnectionTestResult {
            ok: true,
            model: Some("m".to_string()),
            latency_ms: 7,
            error: None,
        };
        assert_eq!(
            serde_json::to_value(&passed).unwrap(),
            json!({"ok": true, "model": "m", "latencyMs": 7, "error": null})
        );
    }

    #[tokio::test]
    async fn unauthorized_is_classified_as_auth_and_shows_the_server_message() {
        let server = MockServer::start(move |_| {
            Scripted::json(
                401,
                r#"{"error":{"message":"Authentication Fails","type":"authentication_error"}}"#,
            )
        });
        let error = chat_once(&api(&server), &user_prompt(), &ChatOptions::default())
            .await
            .unwrap_err();
        assert_eq!(error.kind, ErrorKind::Auth);
        assert_eq!(error.status, Some(401));
        assert!(error.message.contains("API Key"), "{}", error.message);
        assert!(
            error.message.contains("Authentication Fails"),
            "{}",
            error.message
        );
    }

    #[tokio::test]
    async fn rate_limit_and_server_errors_are_classified() {
        let limited = MockServer::start(move |_| {
            Scripted::json(429, r#"{"error":{"code":"1302","message":"并发超限"}}"#)
        });
        let error = chat_once(&api(&limited), &user_prompt(), &ChatOptions::default())
            .await
            .unwrap_err();
        assert_eq!(error.kind, ErrorKind::RateLimited);
        assert!(error.message.contains("并发超限"), "{}", error.message);

        let broken = MockServer::start(move |_| Scripted::json(503, "<html>busy</html>"));
        let error = chat_stream(
            &api(&broken),
            &user_prompt(),
            &ChatOptions::default(),
            |_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(error.kind, ErrorKind::Api);
        assert_eq!(error.status, Some(503));

        let missing = MockServer::start(move |_| Scripted::json(404, r#"{"detail":"Not Found"}"#));
        let error = list_models(&api(&missing)).await.unwrap_err();
        assert_eq!(error.kind, ErrorKind::Api);
        assert!(error.message.contains("/v1"), "{}", error.message);
    }

    #[tokio::test]
    async fn timeout_is_classified_as_timeout() {
        // 服务端收到请求后不回应；客户端总超时设为 300ms。
        let server = MockServer::start(move |_| Scripted::hanging());
        let options = ChatOptions {
            disable_thinking: false,
            read_timeout: None,
            timeout: Duration::from_millis(300),
            ..ChatOptions::default()
        };
        let started = std::time::Instant::now();
        let error = chat_once(&api(&server), &user_prompt(), &options)
            .await
            .unwrap_err();
        assert_eq!(error.kind, ErrorKind::Timeout);
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "gave up too late"
        );
    }

    #[tokio::test]
    async fn stream_timeout_waiting_for_data_is_classified_as_timeout() {
        // 流式没有总超时，靠「多久没读到数据」兜底：这里用一个读超时 300ms 的客户端。
        let server = MockServer::start(move |_| Scripted::hanging());
        let client = reqwest::Client::builder()
            .no_proxy()
            .read_timeout(Duration::from_millis(300))
            .build()
            .expect("client");
        let error = chat_stream_via(
            &client,
            &api(&server),
            &user_prompt(),
            &ChatOptions::default(),
            |_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(error.kind, ErrorKind::Timeout);
    }

    #[tokio::test]
    async fn connection_refused_is_classified_as_network() {
        // 绑定后立刻释放，得到一个确定没人监听的端口。
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let address = listener.local_addr().expect("addr");
        drop(listener);

        let endpoint = Endpoint::new(format!("http://{address}/v1"), "", "m");
        let error = chat_once(&endpoint, &user_prompt(), &ChatOptions::default())
            .await
            .unwrap_err();
        assert_eq!(error.kind, ErrorKind::Network);
        assert!(
            error.message.contains(&format!("http://{address}/v1")),
            "{}",
            error.message
        );
    }

    #[tokio::test]
    async fn a_server_that_echoes_the_key_never_gets_it_back_to_the_user() {
        let server = MockServer::start(move |request| {
            let echoed = request.header("authorization").unwrap_or("").to_string();
            Scripted::json(
                400,
                &format!(r#"{{"error":{{"message":"invalid token {echoed}"}}}}"#),
            )
        });
        let error = chat_once(&api(&server), &user_prompt(), &ChatOptions::default())
            .await
            .unwrap_err();
        assert_eq!(error.kind, ErrorKind::Api);
        assert!(error.message.contains("invalid token"), "{}", error.message);
        // 服务端原样回显了 Key，给用户看的文案里只有打码形式。
        assert!(!error.message.contains(TEST_KEY), "{}", error.message);
        assert!(!format!("{error:?}").contains(TEST_KEY), "{error:?}");
    }

    #[tokio::test]
    async fn empty_key_sends_no_authorization_header() {
        let server = MockServer::start(move |_| Scripted::sse(200, vec![FRAMES.as_bytes()]));
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "", "local-model");
        chat_stream(&endpoint, &user_prompt(), &ChatOptions::default(), |_| {})
            .await
            .expect("stream without key");
        assert_eq!(server.requests()[0].header("authorization"), None);
    }

    #[tokio::test]
    async fn list_models_returns_sorted_unique_ids() {
        let server = MockServer::start(move |_| {
            Scripted::json(
                200,
                r#"{"object":"list","data":[{"id":"zeta"},{"id":"alpha"},{"id":"zeta"},{"name":"beta"}],"models":[{"name":"gamma"}]}"#,
            )
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "", "");
        assert_eq!(
            list_models(&endpoint).await.expect("models"),
            vec![
                "alpha".to_string(),
                "beta".to_string(),
                "gamma".to_string(),
                "zeta".to_string()
            ]
        );
        let request = &server.requests()[0];
        assert_eq!(request.method, "GET");
        assert_eq!(request.path, "/v1/models");
        assert!(request.body.is_empty());
    }

    #[tokio::test]
    async fn unauthorized_models_request_is_auth() {
        let server = MockServer::start(move |_| {
            Scripted::json(
                401,
                r#"{"error":{"code":"1001","message":"Header中未收到Authorization参数"}}"#,
            )
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "", "");
        let error = list_models(&endpoint).await.unwrap_err();
        assert_eq!(error.kind, ErrorKind::Auth);
    }

    #[test]
    fn parse_models_accepts_the_shapes_seen_in_the_field() {
        // Splash 实测返回（精简）：data 里有 id。
        assert_eq!(
            parse_models(r#"{"object":"list","data":[{"id":"unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M","object":"model"}],"models":[{"name":"unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M"}]}"#)
                .unwrap()
                .len(),
            1
        );
        // Ollama 实测返回：embedding 模型也会被列出，是否可用交给用户判断。
        assert_eq!(
            parse_models(
                r#"{"object":"list","data":[{"id":"qwen3-embedding:0.6b","object":"model"}]}"#
            )
            .unwrap(),
            vec!["qwen3-embedding:0.6b".to_string()]
        );
        assert_eq!(
            parse_models(r#"{"object":"list","data":[]}"#).unwrap(),
            Vec::<String>::new()
        );
        let error = parse_models("<html>").unwrap_err();
        assert_eq!(error.kind, ErrorKind::Api);
    }

    #[test]
    fn invalid_inputs_are_rejected_before_any_request() {
        let bad = Endpoint::new("ftp://example.com/v1", "", "m")
            .url("/models")
            .unwrap_err();
        assert_eq!(bad.kind, ErrorKind::Api);
        assert!(bad.message.contains("http"), "{}", bad.message);
        assert!(Endpoint::new("not a url", "", "m").url("/models").is_err());

        let empty = request_body(
            "m",
            &[],
            &ChatOptions::default(),
            false,
            ThinkingStyle::default(),
        )
        .unwrap_err();
        assert!(empty.message.contains("对话内容为空"), "{}", empty.message);
        let no_model = request_body(
            "  ",
            &[ChatMessage::user("hi")],
            &ChatOptions::default(),
            false,
            ThinkingStyle::default(),
        )
        .unwrap_err();
        assert!(no_model.message.contains("模型名"), "{}", no_model.message);
    }

    #[tokio::test]
    async fn invalid_base_url_fails_without_starting_a_server() {
        // 没有任何服务在监听：若真发出了请求，会得到「网络错误」而不是参数校验错误。
        let endpoint = Endpoint::new("ftp://example.com/v1", "", "m");
        let error = chat_once(&endpoint, &user_prompt(), &ChatOptions::default())
            .await
            .unwrap_err();
        assert_eq!(error.kind, ErrorKind::Api);
        assert!(error.message.contains("http"), "{}", error.message);
    }

    #[tokio::test]
    async fn completion_without_choices_is_reported() {
        let server =
            MockServer::start(move |_| Scripted::json(200, r#"{"object":"chat.completion"}"#));
        let error = chat_once(&api(&server), &user_prompt(), &ChatOptions::default())
            .await
            .unwrap_err();
        assert_eq!(error.kind, ErrorKind::Api);
        assert!(error.message.contains("choices"), "{}", error.message);

        let html = MockServer::start(move |_| Scripted::json(200, "<html>not json</html>"));
        let error = list_models(&Endpoint::new(format!("{}/v1", html.base_url), "", "")).await;
        assert_eq!(error.unwrap_err().kind, ErrorKind::Api);
    }

    #[test]
    fn debug_of_endpoint_never_shows_the_key() {
        let debug = format!(
            "{:?}",
            Endpoint::new(
                "http://127.0.0.1:18000/v1",
                "sk-live-secret-value-0001",
                "m"
            )
        );
        assert!(debug.contains("api_key_set: true"), "{debug}");
        assert!(!debug.contains("secret"), "{debug}");
    }

    #[test]
    fn local_endpoints_bypass_proxies() {
        for local in [
            "http://127.0.0.1:18000/v1",
            "http://localhost:11434/v1",
            "http://[::1]:8000/v1",
            "http://0.0.0.0:8000",
            "http://127.5.4.3/v1",
        ] {
            assert!(is_local(local), "{local} should be local");
        }
        for remote in [
            "https://api.deepseek.com",
            "https://open.bigmodel.cn/api/paas/v4",
            "http://example.com:8000/v1",
            "http://192.168.1.10:11434/v1",
            "not a url",
        ] {
            assert!(!is_local(remote), "{remote} should not be local");
        }
    }

    #[test]
    fn request_body_is_openai_compatible() {
        let options = ChatOptions {
            disable_thinking: false,
            read_timeout: None,
            max_tokens: Some(8),
            temperature: Some(0.1),
            timeout: DEFAULT_TIMEOUT,
        };
        let body = request_body(
            "deepseek-chat",
            &[
                ChatMessage::system("s"),
                ChatMessage::user("u"),
                ChatMessage::assistant("a"),
            ],
            &options,
            true,
            ThinkingStyle::default(),
        )
        .unwrap();
        assert_eq!(
            body,
            json!({
                "model": "deepseek-chat",
                "messages": [
                    {"role": "system", "content": "s"},
                    {"role": "user", "content": "u"},
                    {"role": "assistant", "content": "a"},
                ],
                "stream": true,
                "max_tokens": 8,
                "temperature": 0.1,
            })
        );
    }

    #[test]
    /// 前端依赖的 JSON 形状。字段名必须是 camelCase——真实 IPC 冒烟曾抓到
    /// `finishReason` 实际发成了 `finish_reason`，所以这里对带值的事件逐字段断言。
    fn stream_events_serialize_to_the_frontend_contract() {
        let json = |event: &StreamEvent| serde_json::to_value(event).unwrap();

        let delta = json(&StreamEvent::Delta {
            content: "你".to_string(),
        });
        assert_eq!(delta, json!({"type": "delta", "content": "你"}));

        let reasoning = json(&StreamEvent::Reasoning {
            content: "想一想".to_string(),
        });
        assert_eq!(reasoning, json!({"type": "reasoning", "content": "想一想"}));

        let done = json(&StreamEvent::Done {
            finish_reason: Some("stop".to_string()),
        });
        assert_eq!(done, json!({"type": "done", "finishReason": "stop"}));

        let unfinished = json(&StreamEvent::Done {
            finish_reason: None,
        });
        assert_eq!(unfinished, json!({"type": "done", "finishReason": null}));
    }
}
