-- 四期「科研大脑」S1：知识图谱最小落库（spike）。
-- 三张表：实体（按文献隔离、按归一名去重）、关系（三元组 + 出处段号）、
-- 抽取批次（内容指纹增量 + 成本读数）。产品化的排队/暂停/总览在后续里程碑扩展。

CREATE TABLE kg_entities (
    id INTEGER PRIMARY KEY,
    paper_id INTEGER NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    -- 实体显示名：保留原文大小写（英文实体照抄论文写法）。
    name TEXT NOT NULL,
    -- 归一名（去重键）：小写、去空白与标点后的稳定形式。
    name_norm TEXT NOT NULL,
    -- 实体类型（method / dataset / metric / concept / task / other；抽取时给出，可为空串）。
    entity_type TEXT NOT NULL DEFAULT '',
    -- 该实体在本文被三元组提到的次数（重复出现累加）。
    mention_count INTEGER NOT NULL DEFAULT 1,
    -- 首次出现的全篇段号（1 起）。
    first_seen_segment INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(paper_id, name_norm)
);

CREATE INDEX idx_kg_entities_paper ON kg_entities(paper_id);

CREATE TABLE kg_relations (
    id INTEGER PRIMARY KEY,
    paper_id INTEGER NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    subject_id INTEGER NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
    object_id INTEGER NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
    -- 谓词显示形式（归一前的原文，如「采用」）。
    predicate TEXT NOT NULL,
    -- 归一谓词（同义合并后，如「使用」）：去重键的一部分。
    predicate_norm TEXT NOT NULL,
    -- 模型自报的置信度 0~1；同一三元组重复抽到取最大。
    confidence REAL NOT NULL DEFAULT 0.5 CHECK (confidence >= 0 AND confidence <= 1),
    -- 出处：全篇段号（1 起，对应抽取时的分段编号）。
    source_segment INTEGER NOT NULL,
    -- 出处页码（段号所属的页）。
    source_page INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(paper_id, subject_id, predicate_norm, object_id)
);

CREATE INDEX idx_kg_relations_paper ON kg_relations(paper_id);
CREATE INDEX idx_kg_relations_subject ON kg_relations(subject_id);
CREATE INDEX idx_kg_relations_object ON kg_relations(object_id);

CREATE TABLE kg_runs (
    id INTEGER PRIMARY KEY,
    paper_id INTEGER NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    -- 抽取对象的内容指纹（全部页文本哈希的哈希）：同一指纹视为内容未变，重复抽取按增量跳过。
    fingerprint TEXT NOT NULL,
    provider_name TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('running', 'done', 'failed')),
    -- 分段进度与产出计数。
    segments_total INTEGER NOT NULL DEFAULT 0,
    segments_done INTEGER NOT NULL DEFAULT 0,
    triples_found INTEGER NOT NULL DEFAULT 0,
    -- 成本读数（服务端 usage 累加；服务端不回报时为 0）。
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT,
    UNIQUE(paper_id, fingerprint)
);
