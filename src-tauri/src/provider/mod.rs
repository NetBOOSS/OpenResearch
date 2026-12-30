//! 模型服务商配置（T5.1 设置页的后端）。
//!
//! 多份配置保存于 SQLite；同一时间仅一份 `is_active`（切换在事务里完成）。
//! 对前端只暴露打码后的 Key；完整 Key 仅在 Rust 侧调用模型时读取。

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

/// 预设服务商类型（splash = 本地推理引擎，默认无鉴权）。
///
/// 界面上的预设（设置页「模型服务」，R2/T2）除了 `custom` 和 `ollama` 都在这里：`custom`
/// 的地址由用户自己填；`ollama` 不再是预设，只为老库里已有的这种配置留着。
pub const PROVIDER_TYPES: [&str; 10] = [
    "deepseek",
    "zhipu",
    "tokenplus",
    "moonshot",
    "qwen",
    "siliconflow",
    "openrouter",
    "ollama",
    "splash",
    "custom",
];

/// 上下文窗口没填时的缺省值（token 数）：应用随每轮传给 sidecar，压缩阈值按它算（二期 C6）。
pub const DEFAULT_CONTEXT_WINDOW: i64 = 131_072;
/// 上下文窗口允许的最小值：再小的话压缩阈值算出来是负数，等于每一轮都在压缩。
pub const MIN_CONTEXT_WINDOW: i64 = 1024;

/// 预设类型的默认 BaseURL（OpenAI 兼容端点）。
pub fn default_base_url(provider_type: &str) -> &'static str {
    match provider_type {
        "deepseek" => "https://api.deepseek.com",
        "zhipu" => "https://open.bigmodel.cn/api/paas/v4",
        "tokenplus" => "https://api.tokenplus.cn/v1",
        // R2 新增四家，都是各家文档里的 OpenAI 兼容端点。
        "moonshot" => "https://api.moonshot.cn/v1",
        "qwen" => "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "siliconflow" => "https://api.siliconflow.cn/v1",
        "openrouter" => "https://openrouter.ai/api/v1",
        "ollama" => "http://localhost:11434/v1",
        // splash 本地推理引擎（github.com/incoai/splash），默认无鉴权。
        // 桌面应用默认 18000；`splash serve` CLI 默认 8000（在界面上改一下即可）。
        "splash" => "http://127.0.0.1:18000/v1",
        _ => "",
    }
}

/// 这个服务商关思考时认哪个请求参数（T7.3）。
///
/// 各家 OpenAI 兼容服务写法不一，没有一个字段能通吃，按类型选：
///
/// | 类型 | 参数 | 依据 |
/// | --- | --- | --- |
/// | splash | `chat_template_kwargs.enable_thinking=false` | M5 在 Splash 上实测 |
/// | deepseek、zhipu | `thinking: {"type":"disabled"}` | 两家的接口文档（DeepSeek 另认 `reasoning_effort: "none"`） |
/// | qwen、siliconflow | `enable_thinking: false` | 百炼与 SiliconFlow 的接口文档 |
/// | moonshot | `reasoning_effort: "low"` | Kimi 文档：K3 系列始终思考，只认 low / high / max |
/// | openrouter | 不发参数 | OpenRouter 用自家的 `reasoning` 对象，不认上面任何一种 |
/// | 其余（ollama、tokenplus、custom） | `reasoning_effort: "none"` | OpenAI 的写法；Ollama 的兼容端点也认 |
///
/// 云端那几档里只有 deepseek、zhipu、tokenplus 用真实 Key 实测过，其余只对照了文档。
/// 所以请求层留了退路：服务端以 400 / 422 拒绝时，先把思考压到 low 档重发，low 也被拒再去掉
/// 这个参数按普通模式重发（见 `llm` 的 `open_chat`，五期 E-2/F7）——最坏是没关成思考，
/// 不是请求失败。智谱 GLM-5.3 起就落在这条退路的 low 档上（它关不掉思考，见
/// [`digest_thinking_style`]）。
pub fn thinking_style(provider_type: &str) -> crate::llm::ThinkingStyle {
    use crate::llm::ThinkingStyle;
    match provider_type {
        "splash" => ThinkingStyle::ChatTemplateKwargs,
        "deepseek" | "zhipu" => ThinkingStyle::ThinkingDisabled,
        "qwen" | "siliconflow" => ThinkingStyle::EnableThinkingFlag,
        "moonshot" => ThinkingStyle::ReasoningLow,
        "openrouter" => ThinkingStyle::Unspecified,
        _ => ThinkingStyle::ReasoningEffort,
    }
}

/// 脉络页每一节的小结与要点（五期 E-2）这一类调用「关思考」的写法。
///
/// 这类调用短小、格式约束紧，后台一节一节地出、读者正等着看，要的是快。智谱 GLM-5.3 起
/// 关不掉思考：`thinking.type: disabled` 被 400 拒（1210「该模型始终思考，不支持关闭思考；
/// 请使用 low、high 或 max」）。请求层的退路现在会落到 `reasoning_effort: "low"`（五期
/// E-2/F7，所有调用都一样）；这里直接对智谱发 low，省掉每回先吃的那一个 400（F7 之前退路是
/// 去掉参数、落在默认档：输出上限 16000 时实测两节分别思考 2131 和 7494 个 token、用时
/// 32 秒和 97 秒；low 档第 9 篇 27 节平均 2.85 秒、最长 4.58 秒）。别家与
/// [`thinking_style`] 相同。
pub fn digest_thinking_style(provider_type: &str) -> crate::llm::ThinkingStyle {
    use crate::llm::ThinkingStyle;
    match provider_type {
        "zhipu" => ThinkingStyle::ReasoningLow,
        other => thinking_style(other),
    }
}

/// 完整配置（仅 Rust 侧使用，含明文 Key）。
///
/// 不派生 `Debug`：那会把明文 Key 打进日志。手写的实现只输出「是否已设置」。
#[derive(Clone)]
pub struct ModelProvider {
    pub id: i64,
    pub name: String,
    pub provider_type: String,
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    /// 上下文窗口（token 数）；没填是 None（按 [`DEFAULT_CONTEXT_WINDOW`]）。
    pub context_window: Option<i64>,
    /// 单次回答的最大输出（token 数）；没填是 None（按各家现状）。
    pub max_output_tokens: Option<i64>,
    pub is_active: bool,
}

/// 前端可见的配置（Key 打码）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelProviderPublic {
    pub id: i64,
    pub name: String,
    pub provider_type: String,
    pub base_url: String,
    /// 打码显示（如 "sk****abcd"）；空 Key 为空串。
    pub api_key_masked: String,
    pub model: String,
    /// 上下文窗口（token 数）；没填是 None。
    pub context_window: Option<i64>,
    /// 单次回答的最大输出（token 数）；没填是 None。
    pub max_output_tokens: Option<i64>,
    pub is_active: bool,
}

/// 保存输入（id 为 None = 新建）。`api_key` 为 None 表示编辑时保持原 Key。
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInput {
    pub name: String,
    pub provider_type: String,
    pub base_url: String,
    pub api_key: Option<String>,
    pub model: String,
    /// 上下文窗口、最大输出（token 数）：null = 不设，按缺省。保存时以表单为准
    /// （这点与 api_key 不同：表单清掉就是清掉）。旧调用方不带这两个字段也能解析。
    #[serde(default)]
    pub context_window: Option<i64>,
    #[serde(default)]
    pub max_output_tokens: Option<i64>,
}

/// 新建或更新配置。返回完整配置。
pub fn save_provider(
    conn: &Connection,
    id: Option<i64>,
    input: &ProviderInput,
) -> Result<ModelProvider, String> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err("配置名称不能为空".to_string());
    }
    if !PROVIDER_TYPES.contains(&input.provider_type.as_str()) {
        return Err(format!("未知的服务商类型：{}", input.provider_type));
    }
    let base_url = input.base_url.trim().trim_end_matches('/');
    if base_url.is_empty() {
        return Err("BaseURL 不能为空".to_string());
    }
    if !(base_url.starts_with("http://") || base_url.starts_with("https://")) {
        return Err("BaseURL 必须以 http:// 或 https:// 开头".to_string());
    }
    // 模型名允许留空保存（如本地引擎未启动时先建配置）；设为「当前使用」前必须补上，见 set_active_provider。
    let model = input.model.trim();
    let context_window = match input.context_window {
        None => None,
        Some(value) if value >= MIN_CONTEXT_WINDOW => Some(value),
        Some(_) => {
            return Err(format!(
                "上下文窗口要填 {MIN_CONTEXT_WINDOW} 以上的整数（token 数），留空用缺省"
            ));
        }
    };
    let max_output_tokens = match input.max_output_tokens {
        None => None,
        Some(value) if value > 0 && value <= i64::from(u32::MAX) => Some(value),
        Some(_) => return Err("最大输出要填正整数（token 数），留空用缺省".to_string()),
    };

    match id {
        None => {
            conn.execute(
                "INSERT INTO model_providers(name, provider_type, base_url, api_key, model,
                                             context_window, max_output_tokens)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    name,
                    input.provider_type,
                    base_url,
                    input.api_key.clone().unwrap_or_default().trim(),
                    model,
                    context_window,
                    max_output_tokens
                ],
            )
            .map_err(|e| format!("保存配置失败：{e}"))?;
            let new_id = conn.last_insert_rowid();
            get_provider(conn, new_id).ok_or_else(|| "保存后读取失败".to_string())
        }
        Some(id) => {
            // api_key 为 None 保持原值。
            let changed = conn
                .execute(
                    "UPDATE model_providers
                     SET name = ?1, provider_type = ?2, base_url = ?3,
                         api_key = COALESCE(?4, api_key), model = ?5,
                         context_window = ?7, max_output_tokens = ?8,
                         updated_at = datetime('now')
                     WHERE id = ?6",
                    rusqlite::params![
                        name,
                        input.provider_type,
                        base_url,
                        input.api_key.as_deref().map(str::trim),
                        model,
                        id,
                        context_window,
                        max_output_tokens
                    ],
                )
                .map_err(|e| format!("更新配置失败：{e}"))?;
            if changed == 0 {
                return Err(format!("配置不存在：id={id}"));
            }
            get_provider(conn, id).ok_or_else(|| "更新后读取失败".to_string())
        }
    }
}

/// 配置列表（按创建时间升序），Key 打码。
pub fn list_providers(conn: &Connection) -> Result<Vec<ModelProviderPublic>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, name, provider_type, base_url, api_key, model, is_active, context_window, max_output_tokens, created_at
             FROM model_providers ORDER BY created_at, id",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], row_to_provider)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
        .map(|list| list.into_iter().map(|p| to_public(&p)).collect())
}

/// 切换使用中的配置（同一时间仅一份）。
pub fn set_active_provider(conn: &Connection, id: i64) -> Result<(), String> {
    let provider = get_provider(conn, id).ok_or_else(|| format!("配置不存在：id={id}"))?;
    if provider.model.is_empty() {
        return Err("该配置还没有模型名，请先获取或填写模型名，再设为「当前使用」".to_string());
    }
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("开启事务失败：{e}"))?;
    tx.execute("UPDATE model_providers SET is_active = 0", [])
        .map_err(|e| format!("切换失败：{e}"))?;
    tx.execute(
        "UPDATE model_providers SET is_active = 1 WHERE id = ?1",
        [id],
    )
    .map_err(|e| format!("切换失败：{e}"))?;
    tx.commit().map_err(|e| format!("切换失败：{e}"))
}

/// 删除配置。使用中的配置不可删除。
pub fn delete_provider(conn: &Connection, id: i64) -> Result<(), String> {
    let provider = get_provider(conn, id).ok_or_else(|| format!("配置不存在：id={id}"))?;
    if provider.is_active {
        return Err("使用中的配置不可删除，请先切换到其他配置".to_string());
    }
    conn.execute("DELETE FROM model_providers WHERE id = ?1", [id])
        .map_err(|e| format!("删除失败：{e}"))?;
    Ok(())
}

/// 当前使用中的配置（无则 None）。
pub fn get_active_provider(conn: &Connection) -> Result<Option<ModelProvider>, String> {
    let mut stmt = conn
        .prepare("SELECT id, name, provider_type, base_url, api_key, model, is_active, context_window, max_output_tokens FROM model_providers WHERE is_active = 1")
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query_map([], row_to_provider)
        .map_err(|e| e.to_string())?;
    match rows.next() {
        Some(row) => Ok(Some(row.map_err(|e| e.to_string())?)),
        None => Ok(None),
    }
}

/// 「测试连接 / 拉取模型列表」时实际应该使用的 Key。
///
/// 表单提交了 Key（包括空串，表示不带 Key）就用表单的；提交 `None` 表示「保持原样」，
/// 这时取已保存配置的 Key——前端从头到尾拿不到已保存的完整 Key，只能这样代传。
pub fn effective_api_key(
    conn: &Connection,
    submitted: Option<&str>,
    provider_id: Option<i64>,
) -> Result<String, String> {
    match submitted {
        Some(key) => Ok(key.trim().to_string()),
        None => match provider_id {
            Some(id) => Ok(get_provider(conn, id)
                .ok_or_else(|| format!("配置不存在：id={id}"))?
                .api_key),
            None => Ok(String::new()),
        },
    }
}

/// 按 id 读取配置；不存在返回 None。完整 Key 只留在 Rust 侧。
pub fn get_provider(conn: &Connection, id: i64) -> Option<ModelProvider> {
    conn.query_row(
        "SELECT id, name, provider_type, base_url, api_key, model, is_active, context_window, max_output_tokens FROM model_providers WHERE id = ?1",
        [id],
        row_to_provider,
    )
    .ok()
}

fn row_to_provider(row: &rusqlite::Row<'_>) -> rusqlite::Result<ModelProvider> {
    Ok(ModelProvider {
        id: row.get(0)?,
        name: row.get(1)?,
        provider_type: row.get(2)?,
        base_url: row.get(3)?,
        api_key: row.get(4)?,
        model: row.get(5)?,
        is_active: row.get::<_, i64>(6)? != 0,
        context_window: row.get(7)?,
        max_output_tokens: row.get(8)?,
    })
}

fn to_public(p: &ModelProvider) -> ModelProviderPublic {
    ModelProviderPublic {
        id: p.id,
        name: p.name.clone(),
        provider_type: p.provider_type.clone(),
        base_url: p.base_url.clone(),
        api_key_masked: mask_key(&p.api_key),
        model: p.model.clone(),
        context_window: p.context_window,
        max_output_tokens: p.max_output_tokens,
        is_active: p.is_active,
    }
}

/// 界面/测试输出统一打码：只显示头尾各 4 位，中间固定 4 个星号（不泄露长度）。
/// 不足 9 位（头尾会重叠）则输出等长星号；空 Key 返回空串。按字符切，不破坏 UTF-8。
pub fn mask_key(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.is_empty() {
        return String::new();
    }
    if chars.len() < 9 {
        return "*".repeat(chars.len());
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}****{tail}")
}

impl std::fmt::Debug for ModelProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ModelProvider")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("provider_type", &self.provider_type)
            .field("base_url", &self.base_url)
            .field("api_key", &secret_state(&self.api_key))
            .field("model", &self.model)
            .field("context_window", &self.context_window)
            .field("max_output_tokens", &self.max_output_tokens)
            .field("is_active", &self.is_active)
            .finish()
    }
}

impl std::fmt::Debug for ProviderInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProviderInput")
            .field("name", &self.name)
            .field("provider_type", &self.provider_type)
            .field("base_url", &self.base_url)
            .field("api_key", &self.api_key.as_deref().map(secret_state))
            .field("model", &self.model)
            .field("context_window", &self.context_window)
            .field("max_output_tokens", &self.max_output_tokens)
            .finish()
    }
}

/// 日志里对密钥的描述：只说有没有、多长，不说内容。
fn secret_state(secret: &str) -> String {
    if secret.is_empty() {
        "unset".to_string()
    } else {
        format!("set({} chars)", secret.chars().count())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (Connection, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = Connection::open(dir.path().join("t.db")).expect("open");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        (conn, dir)
    }

    fn input(name: &str, api_key: Option<&str>) -> ProviderInput {
        ProviderInput {
            name: name.to_string(),
            provider_type: "deepseek".to_string(),
            base_url: "https://api.deepseek.com/".to_string(),
            api_key: api_key.map(str::to_string),
            model: "deepseek-chat".to_string(),
            context_window: None,
            max_output_tokens: None,
        }
    }

    #[test]
    fn thinking_switch_follows_the_provider_type() {
        use crate::llm::ThinkingStyle;
        assert_eq!(thinking_style("splash"), ThinkingStyle::ChatTemplateKwargs);
        for eastern in ["deepseek", "zhipu"] {
            assert_eq!(
                thinking_style(eastern),
                ThinkingStyle::ThinkingDisabled,
                "{eastern}"
            );
        }
        // 通义、SiliconFlow：顶层 enable_thinking: false。
        for flag in ["qwen", "siliconflow"] {
            assert_eq!(
                thinking_style(flag),
                ThinkingStyle::EnableThinkingFlag,
                "{flag}"
            );
        }
        // Kimi 现役的 K3 系列关不了思考，只能把强度压到最低。
        assert_eq!(thinking_style("moonshot"), ThinkingStyle::ReasoningLow);
        // OpenRouter 用的是自家的 reasoning 对象，不认上面任何一种写法。
        assert_eq!(thinking_style("openrouter"), ThinkingStyle::Unspecified);
        for other in ["tokenplus", "ollama", "custom", "", "something-new"] {
            assert_eq!(
                thinking_style(other),
                ThinkingStyle::ReasoningEffort,
                "{other}"
            );
        }
    }

    #[test]
    fn digest_calls_ask_zhipu_for_low_effort_instead_of_disabling_thinking() {
        use crate::llm::ThinkingStyle;
        // 智谱 GLM-5.3 起关不掉思考：要点这一类调用改发 reasoning_effort: low。
        assert_eq!(digest_thinking_style("zhipu"), ThinkingStyle::ReasoningLow);
        // 别家照 thinking_style 原样。
        for other in [
            "splash",
            "deepseek",
            "qwen",
            "siliconflow",
            "moonshot",
            "openrouter",
            "tokenplus",
            "ollama",
            "custom",
            "",
        ] {
            assert_eq!(digest_thinking_style(other), thinking_style(other), "{other}");
        }
    }

    /// 十种类型（界面上的九个预设 + 只为老库留着的 ollama），每种都有 Rust 侧认的默认地址。
    #[test]
    fn every_preset_type_has_a_default_base_url() {
        assert_eq!(PROVIDER_TYPES.len(), 10);
        for provider_type in PROVIDER_TYPES {
            let url = default_base_url(provider_type);
            if provider_type == "custom" {
                assert_eq!(url, "", "自定义由用户自己填");
            } else {
                assert!(url.starts_with("http"), "{provider_type}: {url}");
            }
        }
        // R2 新增四家：各家文档里的 OpenAI 兼容端点。
        assert_eq!(default_base_url("moonshot"), "https://api.moonshot.cn/v1");
        assert_eq!(
            default_base_url("qwen"),
            "https://dashscope.aliyuncs.com/compatible-mode/v1"
        );
        assert_eq!(
            default_base_url("siliconflow"),
            "https://api.siliconflow.cn/v1"
        );
        assert_eq!(
            default_base_url("openrouter"),
            "https://openrouter.ai/api/v1"
        );
    }

    /// 十种类型都得存得进库：Rust 侧的名单和表上的 CHECK 约束要对得上
    /// （迁移 0012 把约束从 6 种扩到了 10 种）。
    #[test]
    fn every_preset_type_can_be_saved() {
        let (conn, _dir) = setup();
        for provider_type in PROVIDER_TYPES {
            let mut form = input("配", Some("sk-1234567890abc"));
            form.provider_type = provider_type.to_string();
            form.base_url = "https://example.com/v1".to_string();
            let saved = save_provider(&conn, None, &form)
                .unwrap_or_else(|e| panic!("{provider_type} 应当能存：{e}"));
            assert_eq!(
                get_provider(&conn, saved.id).expect("读回").provider_type,
                provider_type
            );
        }
    }

    #[test]
    fn endpoint_takes_the_thinking_style_from_the_provider() {
        use crate::llm::ThinkingStyle;
        let (conn, _dir) = setup();
        for (provider_type, style) in [
            ("splash", ThinkingStyle::ChatTemplateKwargs),
            ("deepseek", ThinkingStyle::ThinkingDisabled),
            ("custom", ThinkingStyle::ReasoningEffort),
            ("qwen", ThinkingStyle::EnableThinkingFlag),
            ("moonshot", ThinkingStyle::ReasoningLow),
            ("openrouter", ThinkingStyle::Unspecified),
        ] {
            let mut form = input("配", Some("sk-1234567890abc"));
            form.provider_type = provider_type.to_string();
            let saved = save_provider(&conn, None, &form).expect("save");
            let loaded = get_provider(&conn, saved.id).expect("saved provider");
            assert_eq!(
                crate::llm::Endpoint::from(&loaded).thinking_style,
                style,
                "{provider_type}"
            );
        }
    }

    #[test]
    fn create_update_and_key_semantics() {
        let (conn, _dir) = setup();
        let created = save_provider(
            &conn,
            None,
            &input("DeepSeek 主力", Some("sk-1234567890abc")),
        )
        .expect("create");
        assert_eq!(created.name, "DeepSeek 主力");
        assert_eq!(created.base_url, "https://api.deepseek.com"); // 去掉尾斜杠
        assert_eq!(created.api_key, "sk-1234567890abc");

        // 编辑时 api_key=None 保持原 Key。
        let updated = save_provider(
            &conn,
            Some(created.id),
            &ProviderInput {
                name: "改名".into(),
                provider_type: "deepseek".into(),
                base_url: "https://api.deepseek.com".into(),
                api_key: None,
                model: "deepseek-reasoner".into(),
                context_window: None,
                max_output_tokens: None,
            },
        )
        .expect("update");
        assert_eq!(updated.api_key, "sk-1234567890abc");
        assert_eq!(updated.model, "deepseek-reasoner");

        // Some("") 替换为空。
        save_provider(&conn, Some(created.id), &input("改名", Some(""))).expect("clear key");
        assert_eq!(get_provider(&conn, created.id).unwrap().api_key, "");
    }

    #[test]
    fn validation_rejects_bad_input() {
        let (conn, _dir) = setup();
        assert!(save_provider(&conn, None, &input("  ", Some("k"))).is_err());
        assert!(
            save_provider(
                &conn,
                None,
                &ProviderInput {
                    name: "x".into(),
                    provider_type: "custom".into(),
                    base_url: "  ".into(),
                    api_key: Some("k".into()),
                    model: "m".into(),
                    context_window: None,
                    max_output_tokens: None,
                },
            )
            .is_err()
        );
        assert!(
            save_provider(
                &conn,
                None,
                &ProviderInput {
                    name: "n".into(),
                    provider_type: "unknown".into(),
                    base_url: "https://x.com".into(),
                    api_key: Some("k".into()),
                    model: "m".into(),
                    context_window: None,
                    max_output_tokens: None,
                },
            )
            .is_err()
        );
        assert!(
            save_provider(
                &conn,
                None,
                &ProviderInput {
                    name: "n".into(),
                    provider_type: "custom".into(),
                    base_url: "ftp://x.com".into(),
                    api_key: Some("k".into()),
                    model: "m".into(),
                    context_window: None,
                    max_output_tokens: None,
                },
            )
            .is_err()
        );
    }

    #[test]
    fn list_masks_keys() {
        let (conn, _dir) = setup();
        save_provider(&conn, None, &input("长Key", Some("sk-1234567890abc"))).expect("create");
        save_provider(&conn, None, &input("短Key", Some("abc"))).expect("create");
        save_provider(&conn, None, &input("空Key", None)).expect("create");

        let list = list_providers(&conn).expect("list");
        assert_eq!(list[0].api_key_masked, "sk-1****0abc");
        assert_eq!(list[1].api_key_masked, "***");
        assert_eq!(list[2].api_key_masked, "");
    }

    #[test]
    fn mask_key_shows_only_head_and_tail() {
        assert_eq!(mask_key(""), "");
        assert_eq!(mask_key("abc"), "***");
        // 头尾恰好 8 位会重叠 → 全星号；9 位起才显示头尾。
        assert_eq!(mask_key("12345678"), "********");
        assert_eq!(mask_key("123456789"), "1234****6789");
        // 长度不泄露：长短 Key 的打码形态一致（34 位，头 4 = 0123，尾 4 = uvwx）。
        assert_eq!(
            mask_key("0123456789abcdefghijklmnopqrstuvwx"),
            "0123****uvwx"
        );
        // 非 ASCII 按字符切、不 panic（9 个汉字：头 4 + 尾 4）。
        assert_eq!(mask_key("密钥密钥密钥密钥值"), "密钥密钥****钥密钥值");
    }

    #[test]
    fn debug_never_prints_the_key() {
        let (conn, _dir) = setup();
        let created =
            save_provider(&conn, None, &input("A", Some("sk-SECRET-VALUE-9999"))).expect("create");
        let debug = format!("{created:?}");
        assert!(debug.contains("set("), "debug = {debug}");
        assert!(!debug.contains("SECRET"), "Debug 泄露了 Key：{debug}");

        let input_dbg = format!("{:?}", input("A", Some("sk-SECRET-VALUE-9999")));
        assert!(
            !input_dbg.contains("SECRET"),
            "Debug 泄露了 Key：{input_dbg}"
        );
    }

    #[test]
    fn empty_model_can_be_saved_but_not_activated() {
        let (conn, _dir) = setup();
        let created = save_provider(&conn, None, &input("待补模型", Some("k"))).expect("save");
        let no_model = save_provider(
            &conn,
            Some(created.id),
            &ProviderInput {
                name: "待补模型".into(),
                provider_type: "splash".into(),
                base_url: "http://127.0.0.1:18000/v1".into(),
                api_key: None,
                model: "  ".into(),
                context_window: None,
                max_output_tokens: None,
            },
        )
        .expect("save with empty model");
        assert_eq!(no_model.model, "");

        let err = set_active_provider(&conn, created.id).unwrap_err();
        assert!(err.contains("模型名"), "err = {err}");
        assert!(get_active_provider(&conn).expect("active").is_none());
    }

    #[test]
    fn active_switch_is_exclusive() {
        let (conn, _dir) = setup();
        let a = save_provider(&conn, None, &input("A", Some("k"))).expect("create");
        let b = save_provider(&conn, None, &input("B", Some("k"))).expect("create");

        set_active_provider(&conn, a.id).expect("set a");
        assert!(get_active_provider(&conn).expect("active").unwrap().id == a.id);
        set_active_provider(&conn, b.id).expect("set b");
        assert!(get_active_provider(&conn).expect("active").unwrap().id == b.id);

        assert!(set_active_provider(&conn, 999).is_err());
    }

    #[test]
    fn effective_key_prefers_the_form_and_falls_back_to_the_saved_one() {
        let (conn, _dir) = setup();
        let saved =
            save_provider(&conn, None, &input("A", Some("saved-key-0001"))).expect("create");
        let missing_id = saved.id + 100;

        // 表单给了 Key：原样使用（含空串 = 不带 Key），不去碰数据库。
        assert_eq!(
            effective_api_key(&conn, Some("form-key"), Some(saved.id)).unwrap(),
            "form-key"
        );
        assert_eq!(
            effective_api_key(&conn, Some("  "), Some(saved.id)).unwrap(),
            ""
        );
        assert_eq!(
            effective_api_key(&conn, Some("form-key"), Some(missing_id)).unwrap(),
            "form-key"
        );

        // 表单留空（保持原样）：取已保存配置的 Key。
        assert_eq!(
            effective_api_key(&conn, None, Some(saved.id)).unwrap(),
            "saved-key-0001"
        );
        assert_eq!(effective_api_key(&conn, None, None).unwrap(), "");
        assert!(effective_api_key(&conn, None, Some(missing_id)).is_err());
    }

    #[test]
    fn active_provider_cannot_be_deleted() {
        let (conn, _dir) = setup();
        let a = save_provider(&conn, None, &input("A", Some("k"))).expect("create");
        let b = save_provider(&conn, None, &input("B", Some("k"))).expect("create");
        set_active_provider(&conn, a.id).expect("set a");

        let err = delete_provider(&conn, a.id).unwrap_err();
        assert!(err.contains("使用中"), "err = {err}");

        delete_provider(&conn, b.id).expect("delete inactive");
        assert!(get_provider(&conn, b.id).is_none());
        assert!(delete_provider(&conn, 999).is_err());
    }

    #[test]
    fn limits_are_optional_validated_and_roundtripped() {
        let (conn, _dir) = setup();
        // 不给：两列都是 NULL（按缺省）；旧调用方不带这两个字段也解析得出来。
        let legacy: ProviderInput = serde_json::from_str(
            r#"{"name":"旧调用方","providerType":"custom","baseUrl":"https://x.com","apiKey":null,"model":"m"}"#,
        )
        .expect("旧调用方的入参应当能解析");
        assert_eq!(
            (legacy.context_window, legacy.max_output_tokens),
            (None, None)
        );
        let plain = save_provider(&conn, None, &legacy).expect("save");
        assert_eq!(
            (plain.context_window, plain.max_output_tokens),
            (None, None)
        );
        assert_eq!(
            (plain.name.as_str(), plain.model.as_str()),
            ("旧调用方", "m")
        );

        // 给了：原样存取；前端拿到的是同样两个值。
        let mut form = input("带限", Some("k"));
        form.context_window = Some(262_144);
        form.max_output_tokens = Some(4_096);
        let saved = save_provider(&conn, None, &form).expect("save");
        assert_eq!(
            (saved.context_window, saved.max_output_tokens),
            (Some(262_144), Some(4_096))
        );
        let public = &list_providers(&conn).expect("list")[1];
        assert_eq!(
            (public.context_window, public.max_output_tokens),
            (Some(262_144), Some(4_096))
        );

        // 改：表单里清掉 = 回到缺省。
        let cleared = save_provider(&conn, Some(saved.id), &input("带限", None)).expect("update");
        assert_eq!(
            (cleared.context_window, cleared.max_output_tokens),
            (None, None)
        );

        // 校验：上下文窗口低于下限、最大输出不是正整数，都拒绝、都不落库。
        for (window, output) in [
            (Some(1023), None),
            (Some(-1), None),
            (None, Some(0)),
            (None, Some(-8)),
        ] {
            let mut bad = input("坏值", Some("k"));
            bad.context_window = window;
            bad.max_output_tokens = output;
            assert!(
                save_provider(&conn, None, &bad).is_err(),
                "{window:?} / {output:?}"
            );
        }
        // 下限本身、1 都收。
        let mut edge = input("边界", Some("k"));
        edge.context_window = Some(MIN_CONTEXT_WINDOW);
        edge.max_output_tokens = Some(1);
        let saved = save_provider(&conn, None, &edge).expect("save");
        assert_eq!(
            (saved.context_window, saved.max_output_tokens),
            (Some(1024), Some(1))
        );
        assert_eq!(list_providers(&conn).expect("list").len(), 3);
    }
}
