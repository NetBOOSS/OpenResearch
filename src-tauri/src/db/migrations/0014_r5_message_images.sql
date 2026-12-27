-- 三期 R5-A/A3：对话可以带图片（粘贴截图 / 拖入 / 「+」选择），图片随提问一起存库。
--
-- images      JSON 数组文本，元素 {mimeType, data}（data 是不带前缀的 base64）；没有图片是空串。
-- images_seen 模型有没有看到这条消息里的图片：
--               1 = 看到了（随请求发出）；
--               0 = 没看到——当前模型或通道不支持图片，图片没有随请求发出。界面照常显示
--                   这条消息里的图片，但标出「模型没有看到」；之后拼历史时也不再带它们。
--             老消息没有图片，默认 1（对它们这个值没有意义）。
ALTER TABLE chat_messages ADD COLUMN images TEXT NOT NULL DEFAULT '';
ALTER TABLE chat_messages ADD COLUMN images_seen INTEGER NOT NULL DEFAULT 1;
