-- M4 模型服务商配置。
-- api_key 明文存本地 SQLite（约束：全本地，不联网上传）；
-- is_active 保证同一时间只有一份配置使用中（由 set_active 事务维护）。

CREATE TABLE model_providers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    -- 界面显示名（如 "DeepSeek 主力"、"本地 Ollama"）
    name TEXT NOT NULL,
    -- 预设类型：deepseek / zhipu / tokenplus / ollama / splash / custom
    provider_type TEXT NOT NULL CHECK (provider_type IN
        ('deepseek', 'zhipu', 'tokenplus', 'ollama', 'splash', 'custom')),
    -- OpenAI 兼容 BaseURL（如 https://api.deepseek.com）
    base_url TEXT NOT NULL,
    -- API Key；Ollama 本地服务可为空
    api_key TEXT NOT NULL DEFAULT '',
    -- 默认模型名（如 deepseek-chat）
    model TEXT NOT NULL DEFAULT '',
    is_active INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
