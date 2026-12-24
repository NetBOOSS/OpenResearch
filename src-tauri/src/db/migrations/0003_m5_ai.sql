-- M5 AI 功能。
-- chat_messages 补 reasoning 列：思考模型的过程性输出单独保存（回看时可折叠），
-- 不与正文混存——渲染与导出都只把 content 当正文。
ALTER TABLE chat_messages ADD COLUMN reasoning TEXT NOT NULL DEFAULT '';

-- 整篇翻译的段落缓存（T6.4）。
-- 段落来自全文提取后按「段落 + token 上限」切分的结果；source_hash 记录切分时
-- 该段原文的哈希，重译时与缓存对比：内容没变的段落直接复用译文，不重复请求。
CREATE TABLE translations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id INTEGER NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    -- 段落在全文中的序号（从 0 开始），对照视图按它对齐左右两栏。
    segment_index INTEGER NOT NULL,
    -- 该段原文的 SHA-256 十六进制摘要。
    source_hash TEXT NOT NULL,
    source_text TEXT NOT NULL,
    -- 译文；status 为 failed/pending 时为空串。
    translated_text TEXT NOT NULL DEFAULT '',
    -- pending：已入库还没译；running：正在译；done：完成；failed：该段失败，可单独重译。
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'running', 'done', 'failed')),
    -- 译这段时使用的模型名（换模型后可据此决定是否整体重译）。
    model TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (paper_id, segment_index)
);
CREATE INDEX idx_translations_paper ON translations(paper_id);
