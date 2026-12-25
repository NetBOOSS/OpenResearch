-- C6：模型服务商配置上的两个可空字段——上下文窗口、最大输出（都是 token 数）。
--
-- 留空（NULL）按缺省：上下文窗口用应用里的 131072（provider::DEFAULT_CONTEXT_WINDOW，
-- 随每轮传给 sidecar，压缩阈值按它算）；最大输出按各家现状（科研助手走 sidecar 自己的
-- 8192 兜底，直连请求不带 max_tokens）。
-- 迁移按版本号只应用一次（schema_migrations 记账），所以这里直接 ADD COLUMN。

ALTER TABLE model_providers ADD COLUMN context_window INTEGER;
ALTER TABLE model_providers ADD COLUMN max_output_tokens INTEGER;
