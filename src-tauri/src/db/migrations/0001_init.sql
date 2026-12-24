-- M1 初始 schema：collections / papers / notes / chat_messages / settings 五表。
-- 时间戳统一用 SQLite datetime('now')（UTC，"YYYY-MM-DD HH:MM:SS"）。

CREATE TABLE collections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    parent_id INTEGER REFERENCES collections(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 文献主表：元数据 + 库内相对路径 + 阅读进度。
-- file_path 相对库根目录（形如 "papers/xxx.pdf"），迁移库目录时无需改记录。
CREATE TABLE papers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    collection_id INTEGER REFERENCES collections(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    authors TEXT NOT NULL DEFAULT '',
    year INTEGER,
    journal TEXT NOT NULL DEFAULT '',
    -- 文献级备注（T2.5 编辑表单的"备注"字段；页内原位备注见 notes 表）
    remarks TEXT NOT NULL DEFAULT '',
    file_path TEXT NOT NULL UNIQUE,
    file_hash TEXT NOT NULL UNIQUE,
    file_size INTEGER NOT NULL,
    current_page INTEGER NOT NULL DEFAULT 1,
    total_pages INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_papers_collection ON papers(collection_id);

-- 页内原位备注（M6 使用；先行建表保证 schema 完整）。
CREATE TABLE notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id INTEGER NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    page INTEGER NOT NULL,
    pos_x REAL NOT NULL DEFAULT 0,
    pos_y REAL NOT NULL DEFAULT 0,
    color TEXT NOT NULL DEFAULT '#ffd54a',
    content TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_notes_paper ON notes(paper_id);

-- 与文献绑定的对话历史（M5 使用；session_id 支持一个文献多个会话）。
CREATE TABLE chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id INTEGER NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL DEFAULT 'default',
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_chat_paper ON chat_messages(paper_id);

-- 键值设置（如 library_root 覆盖默认库路径）。
CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
