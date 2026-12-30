-- 五期 E-2 返修（P5E2/F8）：脉络页要点的缓存行记下「丢了什么」。
--
-- 生成一节时没被采用的要点、被拒的小结原稿，连同原因存在这里：调质量时要看得到丢了哪一条、
-- 因为什么丢（overlong 超长 / unsupported 没过防编造校验 / duplicate 重复 / extra 超出 5 条上限）。
-- 界面不显示，只供查询。行里已经生成过的要点不动：这一列从空数组开始。
--
-- [{"kind":"point"|"summary","reason":"overlong"|"unsupported"|"duplicate"|"extra",
--   "text":"…","source":段号}]

ALTER TABLE outline_digest ADD COLUMN dropped_json TEXT NOT NULL DEFAULT '[]';
