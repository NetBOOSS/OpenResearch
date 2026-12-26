-- 二期 E8 打磨项：历史消息标出是哪个后端、哪个模型答的。
-- assistant 消息写入时带上 backend（pi / claude / direct）与 model（后端事件里读到的
-- 模型名）；老消息两列都是 NULL，界面按「没有记录」处理（不显示）。
ALTER TABLE chat_messages ADD COLUMN backend TEXT;
ALTER TABLE chat_messages ADD COLUMN model TEXT;
