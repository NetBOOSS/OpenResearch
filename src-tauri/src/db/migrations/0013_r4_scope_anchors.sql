-- 三期 R4/T2：会话作用域 + 备注锚型 + 独立的文字底色表。
--
-- 会话作用域（R4/T4 的桥层安全边界依据）：
--   document  = 本文件（沿用 paper_id）；
--   directory = 本目录（collection_id）；
--   software  = 全部文献（头脑风暴）。
-- 旧会话按 kind 回填：paper 会话 → document；工作台会话 → software。
ALTER TABLE chat_sessions ADD COLUMN scope TEXT NOT NULL DEFAULT 'software'
    CHECK (scope IN ('document', 'directory', 'software'));
ALTER TABLE chat_sessions ADD COLUMN collection_id INTEGER
    REFERENCES collections(id) ON DELETE SET NULL;
UPDATE chat_sessions SET scope = 'document' WHERE kind = 'paper';
CREATE INDEX idx_chat_sessions_collection ON chat_sessions(collection_id);

-- 备注锚型扩展：位置锚（沿用 page + pos_x/pos_y，M7 起的形态）与文字锚（选区）。
-- 文字锚 = 选区在该页文本层里的起止字符偏移 + 引文（版面重排后可以按引文找回）。
-- 旧备注全部是位置锚（建库以来 notes 只存过 page + 比例坐标），由默认值回填。
ALTER TABLE notes ADD COLUMN anchor_type TEXT NOT NULL DEFAULT 'position'
    CHECK (anchor_type IN ('text', 'position'));
ALTER TABLE notes ADD COLUMN text_start INTEGER;
ALTER TABLE notes ADD COLUMN text_end INTEGER;
ALTER TABLE notes ADD COLUMN text_quote TEXT NOT NULL DEFAULT '';

-- 独立的文字底色（R4/T5）：只给选区上持久底色，与备注彻底解耦。
-- text_start/text_end 与文字锚同一套偏移口径（该页文本层的字符偏移）。
CREATE TABLE highlights (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id INTEGER NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    page INTEGER NOT NULL,
    -- 右键菜单色板的四色。
    color TEXT NOT NULL CHECK (color IN ('yellow', 'green', 'blue', 'pink')),
    text_start INTEGER NOT NULL,
    text_end INTEGER NOT NULL,
    -- 选区原文（上限 2000 字符，超出截断）：偏移对不上时的兜底线索。
    text_quote TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_highlights_paper ON highlights(paper_id);
