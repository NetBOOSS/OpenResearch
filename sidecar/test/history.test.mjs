// 历史消息的形态（B3 实测踩到的坑）：应用每轮把全量历史发过来，助手消息必须带 usage 与分块 content，
// 否则 pi-ai 发请求前估算上下文时直接读 usage.totalTokens 就抛错，第二轮起整轮失败。
import assert from "node:assert/strict";
import test from "node:test";

import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";

import { textCharsOf } from "../src/compaction.mjs";
import { imageBlocksOf, toPiMessage } from "../src/pi-agent.mjs";

const model = {
  id: "m",
  name: "m",
  api: "openai-completions",
  provider: "app",
  baseUrl: "http://127.0.0.1:9/v1",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 131072,
  maxTokens: 8192,
};

test("照搬应用的 {role, content}：pi-ai 估算上下文时抛 TypeError（踩坑的现场）", () => {
  const naive = [
    { role: "user", content: "问", timestamp: 0 },
    { role: "assistant", content: "答", timestamp: 0 },
  ];
  assert.throws(() => estimateContextTokens(naive), /totalTokens/);
});

test("换成 pi 的消息形态后：估算不抛错，历史里的零用量不冒充服务商口径", () => {
  const history = [
    toPiMessage({ role: "user", content: "第一问" }, model),
    toPiMessage({ role: "assistant", content: "第一答" }, model),
    toPiMessage({ role: "user", content: "第二问" }, model),
  ];
  const estimate = estimateContextTokens(history);
  assert.equal(estimate.usageTokens, 0);
  assert.equal(estimate.lastUsageIndex, null);
  assert.ok(estimate.tokens > 0);

  const assistant = history[1];
  assert.deepEqual(assistant.content, [{ type: "text", text: "第一答" }]);
  assert.equal(assistant.stopReason, "stop");
  assert.equal(assistant.usage.totalTokens, 0);
  // 本轮新产生的助手消息带真实用量：估算认它，不认历史里的零用量。
  const live = {
    ...assistant,
    content: [{ type: "text", text: "第二答" }],
    timestamp: 1,
    usage: { ...assistant.usage, input: 100, output: 20, totalTokens: 120 },
  };
  const withLive = estimateContextTokens([
    ...history,
    live,
    toPiMessage({ role: "user", content: "第三问" }, model),
  ]);
  assert.equal(withLive.usageTokens, 120);
  assert.equal(withLive.lastUsageIndex, 3);
});

test("空正文与缺字段的历史消息不会让 pi 崩", () => {
  const empty = toPiMessage({ role: "assistant" }, model);
  assert.deepEqual(empty.content, []);
  assert.equal(toPiMessage({ role: "user" }, model).content, "");
  assert.deepEqual(
    estimateContextTokens([
      toPiMessage({ role: "assistant" }, model),
      toPiMessage({ role: "user" }, model),
    ]),
    { tokens: 0, usageTokens: 0, trailingTokens: 0, lastUsageIndex: null },
  );
  // 每条消息的用量对象各自独立，改一条不会串到别的消息上。
  empty.usage.totalTokens = 5;
  assert.equal(toPiMessage({ role: "assistant", content: "x" }, model).usage.totalTokens, 0);
});

// 三期 R5-A/A3：带图的提问。pi-ai 的 openai-completions 把 user 消息里的图片块编成
// content 数组（text 块 + image_url 的 data URL）；这里只管把应用的 {mimeType, data} 换成 pi 的图片块。
test("带图的提问：content 是分块数组，文字在前、图片在后", () => {
  const images = [
    { mimeType: "image/png", data: "QUJD" },
    { mimeType: "image/jpeg", data: "/9j/" },
  ];
  assert.deepEqual(toPiMessage({ role: "user", content: "看这张图", images }, model), {
    role: "user",
    content: [
      { type: "text", text: "看这张图" },
      { type: "image", data: "QUJD", mimeType: "image/png" },
      { type: "image", data: "/9j/", mimeType: "image/jpeg" },
    ],
    timestamp: 0,
  });
  // 只发了图片没写字：文字块是空的（pi-ai 发请求时把空文字块滤掉），图片照带。
  const onlyImages = toPiMessage({ role: "user", content: "", images }, model);
  assert.equal(onlyImages.content[0].text, "");
  assert.equal(onlyImages.content.length, 3);
  // pi-ai 估算上下文不抛错：两张图各按 4800 字符估。
  const withImages = estimateContextTokens([onlyImages]).tokens;
  const textOnly = estimateContextTokens([
    toPiMessage({ role: "user", content: "" }, model),
  ]).tokens;
  assert.equal(withImages, Math.ceil((2 * 4800) / 3.5));
  assert.equal(textOnly, 0);
});

test("形状不对的图片数据丢掉，不让一条坏数据拖垮整轮；助手消息不收图片", () => {
  assert.deepEqual(
    imageBlocksOf([
      { mimeType: "image/png" },
      { mimeType: "text/plain", data: "eA==" },
      null,
      { mimeType: "image/png", data: "" },
      { mimeType: "image/webp", data: "UklGRg==" },
    ]),
    [{ type: "image", data: "UklGRg==", mimeType: "image/webp" }],
  );
  for (const images of [undefined, null, "坏数据", {}, []]) {
    assert.equal(toPiMessage({ role: "user", content: "问", images }, model).content, "问");
  }
  assert.deepEqual(imageBlocksOf([{ mimeType: "image/png" }, { data: "QUJD" }]), []);
  // 助手消息：给了 images 也不理（图片只在提问上）。
  const assistant = toPiMessage(
    { role: "assistant", content: "答", images: [{ mimeType: "image/png", data: "QUJD" }] },
    model,
  );
  assert.deepEqual(assistant.content, [{ type: "text", text: "答" }]);
});

test("压缩时图片按固定量估大小，不把整段 base64 当文字数", () => {
  const big = "A".repeat(1_000_000);
  const message = {
    role: "user",
    content: [
      { type: "text", text: "问" },
      { type: "image", data: big, mimeType: "image/png" },
      { type: "image", data: big, mimeType: "image/png" },
    ],
    timestamp: 0,
  };
  // 按 pi-ai 的口径：两张图各 4800 字符。按字符数算的话是 200 万，会被当成几十万 token。
  assert.equal(textCharsOf(message), 1 + 2 * 4800);
  assert.equal(textCharsOf({ role: "user", content: "问", timestamp: 0 }), 1);
  assert.equal(textCharsOf({ role: "user", timestamp: 0 }), 0);
  // 思考块、工具调用块照旧按字符数算。
  assert.equal(
    textCharsOf({ role: "assistant", content: [{ type: "thinking", thinking: "想一想" }] }),
    3,
  );
});
