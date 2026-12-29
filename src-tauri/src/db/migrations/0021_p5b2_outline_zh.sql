-- 五期 P5B2/D2（owner 反馈 5 后半）：书签（PDF 目录项）的中文译名缓存。
-- 整篇译文里配不上的书签标题，整篇一次批量调用译出名，按标题哈希存进来；
-- 下次再开书签栏直接查表，不再调模型。不按文献分区：不同论文里同一个标题共用一条。
-- 已有译名不覆盖（先落库的为准）。
CREATE TABLE outline_zh (
    title_hash TEXT PRIMARY KEY,
    -- 规范化后的标题（空白压一、去首尾）：留一份原文，排查时看得出这行是谁。
    title TEXT NOT NULL,
    zh TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
