-- 二期 D3：工具桥的审计日志。每一次工具调用一条（被令牌拒掉的也记），
-- 列按设计 5.1：时间、调用方（会话）、工具、参数摘要、耗时、结果大小。
-- 只读工具不留结果正文（read_paper_text 的正文可能很长，也带版权敏感性），只留字符数。

CREATE TABLE bridge_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    -- 谁在调：pi:<会话号> / mcp（claude 的 mcp-serve 与外部 Agent 都算 mcp）。
    caller TEXT NOT NULL DEFAULT '',
    tool TEXT NOT NULL DEFAULT '',
    -- 参数摘要（截断后的 JSON 文本；被拒的请求也记它想调的工具与参数）。
    args TEXT NOT NULL DEFAULT '',
    ok INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    duration_ms INTEGER NOT NULL DEFAULT 0,
    -- 结果给模型看的文本有多少字符；出错与被拒是 0。
    result_chars INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_bridge_audit_at ON bridge_audit(at);
