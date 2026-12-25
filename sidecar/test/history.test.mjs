// 历史消息的形态（B3 实测踩到的坑）：应用每轮把全量历史发过来，助手消息必须带 usage 与分块 content，
// 否则 pi-ai 发请求前估算上下文时直接读 usage.totalTokens 就抛错，第二轮起整轮失败。
import assert from "node:assert/strict";
import test from "node:test";

import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";

import { toPiMessage } from "../src/pi-agent.mjs";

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
