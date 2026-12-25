-- C1 会话模型：对话从「一篇文献一个会话」变成会话表驱动。
--
-- 会话（chat_sessions）分两种：文献会话（kind='paper'，挂在某篇文献下）和工作台会话
-- （kind='workspace'，不绑定文献、跨文献综合）。消息仍存在 chat_messages 里，改挂到
-- 会话上：session_id 是会话表的 id（外键），paper_id 因此只是冗余的展示字段，
-- 工作台会话的消息它为 NULL。
--
-- 会话上还带两样东西：backend（这个会话用哪个后端回答，随会话持久化，见 B7 的遗留）
-- 和 agent_session_id（claude CLI 的 --resume 会话号；pi 的会话状态本来就在
-- agent_session_state 里，键跟着换成会话 id 的十进制文本——那张表的键是文本，不改）。
--
-- 顺序是「先回填、后搬表」：回填的几条只认一期的文本键（'default' / 'paper-<id>'），
-- 搬完表这些键就不存在了，所以整段重放时前面几条什么都选不中，最后一条原样重抄一遍。

CREATE TABLE IF NOT EXISTS chat_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    -- 工作台会话没有文献。
    paper_id INTEGER REFERENCES papers(id) ON DELETE CASCADE,
    -- paper | workspace
    kind TEXT NOT NULL CHECK (kind IN ('paper', 'workspace')),
    title TEXT NOT NULL DEFAULT '',
    -- auto | pi | claude | direct（auto = 科研助手，失败该轮降级直连）
    backend TEXT NOT NULL DEFAULT 'auto',
    -- 外接 agent 的会话号（现在只有 claude --resume 用）；没用过是空串。
    agent_session_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_paper ON chat_sessions(paper_id);

-- 回填：每篇还有「一期默认会话」历史的文献生成一个「历史会话」，消息挪进去。
-- 没有历史的文献不建（打开时按需新建）。迁完不再有 session_id='default' 的行。
-- 连着现存的文献才建（文献已经不在的消息是孤儿，随搬表清掉）。
INSERT INTO chat_sessions(paper_id, kind, title, backend)
SELECT m.paper_id, 'paper', '历史会话', 'auto'
FROM chat_messages m
JOIN papers p ON p.id = m.paper_id
WHERE m.session_id = 'default'
GROUP BY m.paper_id;

-- 找不到对应会话的行原样留着（COALESCE），不会写进 NULL 撞非空约束。
UPDATE chat_messages
SET session_id = COALESCE((
    SELECT CAST(s.id AS TEXT) FROM chat_sessions s
    WHERE s.paper_id = chat_messages.paper_id AND s.kind = 'paper' AND s.title = '历史会话'
), session_id)
WHERE session_id = 'default';

-- pi 的压缩状态（0007）键从 paper-<id> 换成会话 id：续接时摘要跟得上。
UPDATE agent_session_state
SET session_id = COALESCE((
    SELECT CAST(s.id AS TEXT) FROM chat_sessions s
    WHERE s.paper_id = CAST(substr(agent_session_state.session_id, 7) AS INTEGER)
      AND s.kind = 'paper' AND s.title = '历史会话'
), session_id)
WHERE session_id LIKE 'paper-%';

-- chat_messages 重建：session_id 从文本改成会话 id（整数、外键），paper_id 放宽为可空
-- （工作台会话），补 tool_calls 列（阶段 D 的工具轮次；现在先建列不写入）。
-- SQLite 改不了列定义，建新表搬数据再换名；id 原样搬，行号不变。
-- 两边的 session_id 按数值对（CAST）：首次运行是文本 '3'，重放时已是整数 3，都抄得进去。
CREATE TABLE chat_messages_rebuilt (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id INTEGER REFERENCES papers(id) ON DELETE CASCADE,
    session_id INTEGER NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    reasoning TEXT NOT NULL DEFAULT '',
    tool_calls TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO chat_messages_rebuilt
    (id, paper_id, session_id, role, content, reasoning, created_at)
SELECT m.id, m.paper_id, s.id, m.role, m.content, m.reasoning, m.created_at
FROM chat_messages m
JOIN chat_sessions s ON s.id = CAST(m.session_id AS INTEGER);
DROP TABLE chat_messages;
ALTER TABLE chat_messages_rebuilt RENAME TO chat_messages;
CREATE INDEX IF NOT EXISTS idx_chat_paper ON chat_messages(paper_id);
CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id);
