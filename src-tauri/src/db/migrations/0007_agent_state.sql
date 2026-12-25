-- B4：Agent 会话的压缩状态（应用持有、随会话持久化）。
-- B 阶段 session_id = 'paper-<id>'（一期一篇文献一个会话）；阶段 C 的会话表沿用这张表。
-- baseline_*：上一轮结束时服务商口径的上下文 token 与当时的消息条数，
-- 下一轮把它传回 sidecar，跨轮的阈值判断才不会退回「字符数 ÷ 4」的估算（中文低估约一倍）。
CREATE TABLE IF NOT EXISTS agent_session_state (
  session_id           TEXT PRIMARY KEY,
  summary              TEXT NOT NULL DEFAULT '',
  covered_count        INTEGER NOT NULL DEFAULT 0,
  baseline_tokens      INTEGER NOT NULL DEFAULT 0,
  baseline_message_count INTEGER NOT NULL DEFAULT 0,
  updated_at           INTEGER NOT NULL DEFAULT 0
);
