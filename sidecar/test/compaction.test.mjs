import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_SUMMARY_CHARS,
  contextTokens,
  createCompaction,
  tokensOf,
} from "../src/compaction.mjs";

/** 测试用 Model：只有 contextWindow 有意义。 */
const model = (contextWindow) => ({
  id: "m",
  name: "m",
  api: "openai-completions",
  provider: "app",
  baseUrl: "http://127.0.0.1:1/v1",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow,
  maxTokens: 8192,
});

/** 一轮「user 提问 + assistant 回答」；note 4,000 字 ≈ 估算 1,000 token。 */
const note = (n) => ({
  role: "user",
  content: `第 ${n} 条阅读笔记：` + "字".repeat(4000),
  timestamp: 0,
});
const reply = (n) => ({ role: "assistant", content: `记下了第 ${n} 条。`, timestamp: 0 });
const SYSTEM = { role: "system", content: "你是科研助手。", timestamp: 0 };

/** 假的摘要函数：不联网，记录调用，返回固定长度的摘要。 */
function fakeSummaries(text = "（摘要）" + "要".repeat(600)) {
  const calls = [];
  return {
    calls,
    summarize: async (fresh, modelArg, previous) => {
      calls.push({ freshCount: fresh.length, previousChars: previous?.length ?? 0 });
      return {
        text,
        usage: { input: 100, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 300 },
      };
    },
  };
}

test("阈值之下不压缩、不回调", async () => {
  const fake = fakeSummaries();
  let compacting = [];
  let persisted = 0;
  const comp = createCompaction({
    model: model(4096),
    settings: { enabled: true, reserveTokens: 512, keepRecentTokens: 400 },
    streamFn: null,
    onStatus: (on) => compacting.push(on),
    onCompaction: () => (persisted += 1),
    summarize: fake.summarize,
  });
  const messages = [SYSTEM, note(1), reply(1)];
  const result = await comp.transformContext(messages);
  assert.deepEqual(result, messages);
  assert.equal(fake.calls.length, 0);
  assert.equal(persisted, 0);
  assert.deepEqual(compacting, []);
  assert.equal(comp.observations.at(-1).compacted, false);
});

test("过阈值压缩一次：切点在 user 消息、立刻回调持久化、发出摘要+保留尾部", async () => {
  const fake = fakeSummaries();
  const compacting = [];
  const persisted = [];
  const comp = createCompaction({
    model: model(4096),
    settings: { enabled: true, reserveTokens: 512, keepRecentTokens: 400 },
    streamFn: null,
    onStatus: (on) => compacting.push(on),
    onCompaction: (state) => persisted.push(state),
    summarize: fake.summarize,
  });
  // 8 条消息 ≈ 4,000+ 估算 token > 阈值 3,584。
  const rest = [note(1), reply(1), note(2), reply(2), note(3), reply(3), note(4), reply(4)];
  const result = await comp.transformContext([SYSTEM, ...rest]);

  assert.equal(fake.calls.length, 1);
  assert.deepEqual(compacting, [true, false]);
  assert.equal(persisted.length, 1);
  // 发出去的是 system + 摘要消息 + 保留的尾部；尾部从 user 消息开始。
  assert.equal(result[0], SYSTEM);
  assert.equal(result[1].role, "user");
  assert.ok(result[1].content.includes("<之前对话的机器摘要>"));
  const covered = persisted[0].coveredCount;
  assert.ok(covered > 0 && covered < rest.length, `coveredCount 应在中间，得到 ${covered}`);
  assert.equal(rest[covered].role, "user");
  assert.equal(result.length - 2, rest.length - covered);
  assert.equal(comp.state.summary, persisted[0].summary);
});

test("跨轮 baseline：上一轮的服务商口径 + 新增估算，没过阈值就不重新摘要", async () => {
  const fake = fakeSummaries();
  const comp1 = createCompaction({
    model: model(4096),
    settings: { enabled: true, reserveTokens: 512, keepRecentTokens: 400 },
    streamFn: null,
    summarize: fake.summarize,
  });
  const rest1 = [note(1), reply(1), note(2), reply(2), note(3), reply(3), note(4), reply(4)];
  await comp1.transformContext([SYSTEM, ...rest1]);
  assert.equal(fake.calls.length, 1);

  // 应用落库后传回：摘要、覆盖位置、上一轮的服务商口径（3,000）与当时的消息条数。
  const baseline = {
    summary: comp1.state.summary,
    coveredCount: comp1.state.coveredCount,
    baselineTokens: 3000,
    baselineMessageCount: rest1.length + 1,
  };
  const comp2 = createCompaction({
    model: model(4096),
    settings: { enabled: true, reserveTokens: 512, keepRecentTokens: 400 },
    streamFn: null,
    baseline,
    summarize: fake.summarize,
  });
  // 新一轮：历史 = rest1 + 上轮回答 + 新提问（400 字 ≈ 100 token）。
  const rest2 = [...rest1, reply(4), { role: "user", content: "新".repeat(400), timestamp: 0 }];
  const result = await comp2.transformContext([SYSTEM, ...rest2]);
  assert.equal(fake.calls.length, 1, "不该重新摘要");
  assert.equal(comp2.observations.at(-1).summaryReused, true);
  assert.equal(comp2.observations.at(-1).tokensBeforeRequest, 3000 + 100);
  assert.ok(result[1].content.includes("<之前对话的机器摘要>"));
});

test("反例：压缩后的服务商口径仍超阈值时，下一轮继续压缩（P2A 报告「四」）", async () => {
  const fake = fakeSummaries();
  const settings = { enabled: true, reserveTokens: 512, keepRecentTokens: 400 };
  const comp1 = createCompaction({
    model: model(4096),
    settings,
    streamFn: null,
    summarize: fake.summarize,
  });
  const rest1 = [note(1), reply(1), note(2), reply(2), note(3), reply(3), note(4), reply(4)];
  await comp1.transformContext([SYSTEM, ...rest1]);
  assert.equal(fake.calls.length, 1);

  // 服务商口径比估算大得多（中文低估 + 固定开销），压缩后仍然 > 阈值 3,584。
  const comp2 = createCompaction({
    model: model(4096),
    settings,
    streamFn: null,
    baseline: {
      summary: comp1.state.summary,
      coveredCount: comp1.state.coveredCount,
      baselineTokens: 4200,
      baselineMessageCount: rest1.length + 1,
    },
    summarize: fake.summarize,
  });
  // 新一轮历史多出两轮笔记（r4 / 第 5 条）再加大新提问，把保留窗口的边界推过去。
  const rest2 = [
    ...rest1,
    reply(4),
    note(5),
    reply(5),
    { role: "user", content: "新".repeat(400), timestamp: 0 },
  ];
  await comp2.transformContext([SYSTEM, ...rest2]);
  assert.equal(fake.calls.length, 2, "该继续压缩");
  assert.equal(comp2.observations.at(-1).compacted, true);
  assert.equal(comp2.observations.at(-1).summaryUpdated, true);
});

test("清空会话后条数对不上：丢弃旧摘要，从头重做", async () => {
  const fake = fakeSummaries();
  const settings = { enabled: true, reserveTokens: 512, keepRecentTokens: 400 };
  const comp = createCompaction({
    model: model(4096),
    settings,
    streamFn: null,
    baseline: { summary: "旧摘要", coveredCount: 50, baselineTokens: 0, baselineMessageCount: 0 },
    summarize: fake.summarize,
  });
  const rest = [note(1), reply(1), note(2), reply(2), note(3), reply(3), note(4), reply(4)];
  await comp.transformContext([SYSTEM, ...rest]);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].previousChars, 0, "旧摘要不该并进去");
});

test("切点自检：扫一遍保留量，切点只能落在 user 消息上", () => {
  const text = (length) => "字".repeat(length);
  const rest = [];
  for (let turn = 1; turn <= 12; turn += 1) {
    rest.push({ role: "user", content: `第 ${turn} 轮提问${text(200 + turn * 37)}`, timestamp: 0 });
    for (let call = 1; call <= 1 + (turn % 3); call += 1) {
      rest.push({
        role: "assistant",
        content: [
          { type: "toolCall", id: `c${turn}-${call}`, name: "search", arguments: { q: "x" } },
        ],
        timestamp: 0,
      });
      rest.push({
        role: "toolResult",
        toolCallId: `c${turn}-${call}`,
        toolName: "search",
        content: [{ type: "text", text: text(300 + call * 211) }],
        isError: false,
        timestamp: 0,
      });
    }
    rest.push({
      role: "assistant",
      content: [{ type: "text", text: `第 ${turn} 轮回答${text(120)}` }],
      timestamp: 0,
    });
  }
  let cases = 0;
  for (let keep = 1; keep < tokensOf(rest); keep += 53) {
    const { findCut } = createCompaction({
      model: model(131072),
      settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: keep },
      streamFn: null,
    });
    const cut = findCut(rest, 0);
    cases += 1;
    assert.ok(cut === 0 || rest[cut].role === "user", `keep=${keep} 时切点落在 ${rest[cut]?.role}`);
  }
  assert.ok(cases > 100, `扫的保留量太少：${cases}`);
});

test("摘要超长时硬截断到上限", async () => {
  const fake = fakeSummaries("长".repeat(MAX_SUMMARY_CHARS + 5000));
  const comp = createCompaction({
    model: model(4096),
    settings: { enabled: true, reserveTokens: 512, keepRecentTokens: 400 },
    streamFn: null,
    summarize: fake.summarize,
  });
  const rest = [note(1), reply(1), note(2), reply(2), note(3), reply(3), note(4), reply(4)];
  await comp.transformContext([SYSTEM, ...rest]);
  assert.equal(comp.state.summary.length, MAX_SUMMARY_CHARS);
});

test("contextTokens：最近的有效助手 usage + 其后估算；无效 usage 跳过", () => {
  const messages = [
    SYSTEM,
    note(1),
    {
      role: "assistant",
      content: "a",
      stopReason: "stop",
      usage: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1000 },
      timestamp: 0,
    },
    { role: "user", content: "新".repeat(400), timestamp: 0 },
  ];
  assert.equal(contextTokens(messages), 1000 + 100);
  // aborted / error / 空 usage 的助手消息不能用，继续往前找。
  const broken = [
    SYSTEM,
    note(1),
    {
      role: "assistant",
      content: "a",
      stopReason: "aborted",
      usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10 },
      timestamp: 0,
    },
    { role: "user", content: "新".repeat(400), timestamp: 0 },
  ];
  assert.equal(contextTokens(broken), null);
});
