-- 三期 R2/T2：供应商预设从 6 种扩到 10 种。
--
-- 设置页改成「点一下预设、只填 APIKEY 就能添加」，新增四家：Moonshot/Kimi（moonshot）、
-- 阿里通义（qwen）、SiliconFlow（siliconflow）、OpenRouter（openrouter）。类型是 CHECK
-- 约束里的枚举，SQLite 改不了约束，只能建新表搬数据再换名。
--
-- ollama 不再出现在预设里，但老库里可能还有这种类型的配置，所以留在枚举里。
-- id、使用中标记、两个可空的限额、时间戳都原样搬；没有别的表引用这张表。
-- 整段可重放：换名之后 model_providers_rebuilt 不存在，再跑一遍等于原样重抄一次。

CREATE TABLE model_providers_rebuilt (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    -- 界面显示名（如 "DeepSeek 主力"、"本地 Splash"）
    name TEXT NOT NULL,
    -- 预设类型：deepseek / zhipu / tokenplus / moonshot / qwen / siliconflow /
    --           openrouter / ollama / splash / custom
    provider_type TEXT NOT NULL CHECK (provider_type IN
        ('deepseek', 'zhipu', 'tokenplus', 'moonshot', 'qwen', 'siliconflow',
         'openrouter', 'ollama', 'splash', 'custom')),
    -- OpenAI 兼容 BaseURL（如 https://api.deepseek.com）
    base_url TEXT NOT NULL,
    -- API Key；本地服务可为空
    api_key TEXT NOT NULL DEFAULT '',
    -- 默认模型名（如 deepseek-chat）
    model TEXT NOT NULL DEFAULT '',
    is_active INTEGER NOT NULL DEFAULT 0,
    -- 0009 加的两列：上下文窗口、最大输出（token 数），NULL = 按缺省。
    context_window INTEGER,
    max_output_tokens INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO model_providers_rebuilt
    (id, name, provider_type, base_url, api_key, model, is_active,
     context_window, max_output_tokens, created_at, updated_at)
SELECT id, name, provider_type, base_url, api_key, model, is_active,
       context_window, max_output_tokens, created_at, updated_at
FROM model_providers;

DROP TABLE model_providers;
ALTER TABLE model_providers_rebuilt RENAME TO model_providers;
