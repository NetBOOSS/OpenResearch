-- 五期 UX1/G3（意见 6 后端半）：实体的中文译名。
-- 抽取时模型顺手给（name_zh），存量用 backfill_entity_zh 批量补；已有译名的行不覆盖。
ALTER TABLE kg_entities ADD COLUMN name_zh TEXT NOT NULL DEFAULT '';
