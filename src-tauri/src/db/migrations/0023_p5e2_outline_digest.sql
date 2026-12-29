-- 五期 E-2（P5E2/F3）：脉络页每一节的小结与要点的缓存。
--
-- 一行 = 一篇文献的一个目录节。输入（这一节正文的编号段落）由前端按版面块切好送来：
-- 有译文的段用译文、没有的用英文原文，所以「重译后输入变了的节重生成」靠输入指纹判定；
-- 重抽知识图谱不改这里的输入，要点不重复生成（术语和关系另走图谱，即时刷新）。
--
-- status：todo = 前端报了节和指纹、段落还没送来；queued = 排队等后台 worker；
-- running = 正在生成；done = 完成；failed = 单节重试 3 次后放弃（等读者点「重试」）。

CREATE TABLE outline_digest (
    id INTEGER PRIMARY KEY,
    paper_id INTEGER NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    -- 节的键，与前端节目录的键一致（书签：树上的下标路径；认标题：页码加标题）。
    section_key TEXT NOT NULL,
    -- 节标题（英文原文；排查时看得出这一行是谁）。
    title TEXT NOT NULL DEFAULT '',
    level INTEGER NOT NULL DEFAULT 0,
    -- 目录顺序：当前所在的节之外按它排。
    position INTEGER NOT NULL DEFAULT 0,
    -- 输入内容指纹（前端按编号段落的文本算的）。
    fingerprint TEXT NOT NULL DEFAULT '',
    -- 编号段落的输入文本（JSON 字符串数组）；空串 = 前端还没送来。
    paragraphs_json TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    -- [{"text":"要点","source":段号}]（段号 1 起，对应 paragraphs_json 的下标 + 1）。
    points_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'todo'
        CHECK (status IN ('todo', 'queued', 'running', 'done', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    -- 当前所在的节先生成：1 = 优先。
    boost INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    -- 生成这份要点用的模型名。
    model TEXT NOT NULL DEFAULT '',
    -- 这一次调用的用量与耗时（服务端没报用量时是 0）：排查「怎么这么慢 / 这么贵」用。
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    elapsed_ms INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (paper_id, section_key)
);

CREATE INDEX idx_outline_digest_queue ON outline_digest(status, boost, position);
