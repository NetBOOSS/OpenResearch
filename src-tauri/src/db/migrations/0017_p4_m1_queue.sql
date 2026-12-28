-- 四期 M1：抽取产线补齐（在 spike 的 0016 之上）。
-- 分工：kg_queue 管「该谁抽、抽没抽成」（队列与重试），kg_runs 管「这一轮花了多少、
-- 抽出了什么」（按内容指纹的批次历史）。三元组的出处（页/段）在 kg_relations 上，
-- 再加一列 run_id 指向批次，指纹与供应商/模型随批次可查。

CREATE TABLE kg_queue (
    id INTEGER PRIMARY KEY,
    paper_id INTEGER NOT NULL UNIQUE REFERENCES papers(id) ON DELETE CASCADE,
    -- 状态机：pending → running → done / failed；失败可置回 pending 重抽。
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'running', 'done', 'failed')),
    -- 已尝试的完整轮数（重抽再 +1）。
    attempts INTEGER NOT NULL DEFAULT 0,
    -- 最近一次失败的原因（成功后清空）。
    last_error TEXT NOT NULL DEFAULT '',
    -- 最近一次抽取对象的内容指纹（调试与增量判断用；权威判断仍在 kg_runs）。
    last_fingerprint TEXT NOT NULL DEFAULT '',
    -- 手动「立即抽取」入队的记 1：排在自动入队的前面。暂停只停自动时也照跑。
    manual INTEGER NOT NULL DEFAULT 0,
    enqueued_at TEXT NOT NULL DEFAULT (datetime('now')),
    started_at TEXT,
    finished_at TEXT
);

CREATE INDEX idx_kg_queue_status ON kg_queue(status, manual DESC, id);

-- 三元组 → 批次的出处链接（spike 时期落的行是 NULL）。
ALTER TABLE kg_relations ADD COLUMN run_id INTEGER REFERENCES kg_runs(id) ON DELETE SET NULL;
