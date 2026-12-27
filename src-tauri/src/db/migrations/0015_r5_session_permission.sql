-- 三期 R5-A/A4：会话的权限档（owner 验收意见 18：请求批准 / 接受编辑 / 替我批准 / 完全访问）。
--
-- permission 四档之一；NULL = 没有在这个会话里单独选过，跟着设置里的默认档
-- （settings 表 agent_permission 键，缺省 ask）。工具桥按它决定写工具与联网检索执行前
-- 要不要先弹确认框（矩阵见 bridge/tools.rs 的 needs_confirmation）：
--   ask            请求批准：写笔记、入库、联网检索逐次确认；
--   accept_edits   接受编辑：写笔记自动通过，入库、联网检索仍确认；
--   approve_for_me 替我批准：写操作都自动通过，联网检索仍确认；
--   full_access    完全访问：全部自动通过，含联网检索。
-- 老会话都是 NULL（跟默认档），行为与原来一致。ask_user 不在这一栏里：它本身就是向读者提问，
-- 哪一档都照常问。
ALTER TABLE chat_sessions ADD COLUMN permission TEXT
    CHECK (permission IN ('ask', 'accept_edits', 'approve_for_me', 'full_access'));
