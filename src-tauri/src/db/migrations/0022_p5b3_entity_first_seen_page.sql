-- 五期第 3 批 E5：实体第一次出现在第几页（出处精确到篇 / 页 / 段）。
--
-- 回填口径：抽取时分段不跨页，三元组行保留 source_segment/source_page；实体的
-- first_seen_segment 是它第一次被三元组提到的段号。优先拿同一段号的三元组页码；
-- 存量里如果那条三元组不在（旧的并集轮 / 手工改出的孤儿），退到涉及该实体的最小
-- source_page，再退到 1。落库后没有任何三元组引用的孤儿实体会被回收，所以关系映射
-- 是存量实体的权威回填源，不需要从 PDF / 页文本重跑分段。

ALTER TABLE kg_entities
    ADD COLUMN first_seen_page INTEGER NOT NULL DEFAULT 1;

UPDATE kg_entities
SET first_seen_page = COALESCE(
    (
        SELECT r.source_page
        FROM kg_relations r
        WHERE r.paper_id = kg_entities.paper_id
          AND (r.subject_id = kg_entities.id OR r.object_id = kg_entities.id)
          AND r.source_segment = kg_entities.first_seen_segment
        ORDER BY r.id
        LIMIT 1
    ),
    (
        SELECT MIN(r.source_page)
        FROM kg_relations r
        WHERE r.paper_id = kg_entities.paper_id
          AND (r.subject_id = kg_entities.id OR r.object_id = kg_entities.id)
    ),
    1
);

CREATE INDEX idx_kg_entities_paper_first_page
    ON kg_entities(paper_id, first_seen_page, first_seen_segment);
