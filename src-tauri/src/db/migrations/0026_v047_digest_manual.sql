-- v0.4.7 验收修复（知识抽取 lane 第 4 条）：脉络要点默认不自动生成，读者点「开始抽取」才跑。
--
-- 一行 = 一篇文献的一个目录节。manual = 读者对这一篇点了手动抽取（知识页 / 脉络页的「立即抽取」
-- 「重新抽取」，或某一节的「重试」）：「自动生成要点」关着时 worker 也认领这一节；生成过一次
-- （done / failed）就清回 0。已有的行从 0 开始：存量要点不动，也不会因为这一列被重新生成。

ALTER TABLE outline_digest ADD COLUMN manual INTEGER NOT NULL DEFAULT 0;
