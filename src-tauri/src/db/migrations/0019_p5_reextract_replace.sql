-- 五期返修：重抽按篇替换上一轮（不再并集）。人工编辑过的三元组在重抽时保留，
-- 需要一个显式标记。置信度 1.0 不能当标记用——模型也会给到 1.0。
-- 历史行一律按「没有人工编辑」处理，不按置信度回填。
ALTER TABLE kg_relations ADD COLUMN edited INTEGER NOT NULL DEFAULT 0;
