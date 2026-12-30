-- v0.4.3 C 线第 5 条：脉络节内容加「数据与结果」区块（用到哪些数据集、实验结果/指标）。
-- 缓存行带上 schema 版本：对不上就当作没生成过（sync 里按版本清状态重新排队），不硬解析旧缓存。
-- v1 = v0.4.2 及以前（小结与要点）；v2 = 有 datasets_json / results_json（digest.rs 的 SCHEMA_VERSION）。

ALTER TABLE outline_digest ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE outline_digest ADD COLUMN datasets_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE outline_digest ADD COLUMN results_json TEXT NOT NULL DEFAULT '[]';
