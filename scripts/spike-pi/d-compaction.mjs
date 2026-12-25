/**
 * A5：上下文压缩验证。
 *
 * 三个层面：
 * 1. 库层面：构造 ≥10 万 token 的会话，确认 shouldCompact 触发，并用 pi-coding-agent
 *    导出的 generateSummaryWithUsage（官方摘要提示词 + serializeConversation）真的生成摘要，
 *    记录压缩前后的 token 估算与摘要调用的用量、耗时。
 * 2. 切点自检（不联网）：扫一遍保留量，切点只能落在 user 消息上。
 * 3. SDK 集成：pi-agent-core 的 Agent 挂 transformContext（lib/compaction-glue.mjs），
 *    多轮真实对话把上下文推过阈值。跑两组参数：
 *    - 按官方默认等比缩小的参数：自动压缩、摘要只生成一次之后复用、答对最早的信息；
 *    - 保留量占比过大的反例：压缩后余量不足，连续每轮都重新摘要。
 *
 * 证据落在 docs/reports/assets/p2a-d.json。
 */
import { readFileSync } from "node:fs";
import { Agent } from "@earendil-works/pi-agent-core";
import {
  DEFAULT_COMPACTION_SETTINGS,
  estimateTokens,
  generateSummaryWithUsage,
  shouldCompact,
} from "@earendil-works/pi-coding-agent";
import { openAICompatible, streamFnOf, writeEvidence } from "./lib/common.mjs";
import { createCompaction, tokensOf, usageOf } from "./lib/compaction-glue.mjs";

const { models, model } = openAICompatible({
  providerId: "splash-local",
  baseUrl: "http://127.0.0.1:18000/v1",
  modelId: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
  reasoning: true,
});
const streamFn = streamFnOf(models);
const now = () => Date.now();

/** 合成一段「论文阅读笔记」正文：足够长、带可核对的标记信息。repeat 控制长度。 */
function excerpt(index, repeat = 6) {
  const titles = [
    "Attention Is All You Need",
    "BERT",
    "Generative Adversarial Nets",
    "Deep Residual Learning for Image Recognition",
    "Neural Architectures for Named Entity Recognition",
  ];
  const title = titles[index % titles.length];
  const paragraph =
    `第 ${index + 1} 条阅读笔记（关于《${title}》）：这一节讨论的方法把输入映射到隐空间，` +
    "在隐空间里做最近邻检索，再把检索到的邻居加权求和作为输出。作者在四个数据集上做了消融，" +
    "去掉最近邻项之后准确率下降百分之三到七不等；把加权换成均匀权重下降约百分之一点五。" +
    "实现细节里值得注意的是学习率预热与前五百步的梯度裁剪，训练曲线上能明显看到预热结束时的一个小尖峰。" +
    "与同期工作的差别主要在检索范围：本文只在同 batch 内检索，跨 batch 检索留作未来工作。";
  return paragraph.repeat(repeat);
}

const SYSTEM_TEXT = "你是文献阅读器里的科研助手。";

// ---------- 1. 库层面：≥10 万 token 的会话 + 官方摘要 ----------

const SYSTEM = { role: "system", content: SYSTEM_TEXT, timestamp: now() };
const synthetic = [SYSTEM];
for (let index = 0; tokensOf(synthetic) < 125_000; index += 1) {
  synthetic.push({ role: "user", content: excerpt(index), timestamp: now() });
  synthetic.push({
    role: "assistant",
    content: [
      {
        type: "text",
        text: `记下了第 ${index + 1} 条笔记的要点：检索式映射、消融结果与训练细节。`,
      },
    ],
    api: "openai-completions",
    provider: "splash-local",
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: now(),
  });
}

const tokensBefore = tokensOf(synthetic);
const trigger = shouldCompact(tokensBefore, model.contextWindow, DEFAULT_COMPACTION_SETTINGS);
console.log(
  `构造完成：${synthetic.length} 条消息，估算 ${tokensBefore} token；shouldCompact(窗口 ${model.contextWindow}) = ${trigger}`,
);

// 官方保留量 keepRecentTokens：从最新往回收满为止，被摘要的是它之前的消息。
const keepFrom = (() => {
  let kept = 0;
  let index = synthetic.length;
  while (index > 1 && kept < DEFAULT_COMPACTION_SETTINGS.keepRecentTokens) {
    index -= 1;
    kept += estimateTokens(synthetic[index]);
  }
  return index;
})();
const toSummarize = synthetic.slice(1, keepFrom);
const tail = synthetic.slice(keepFrom);

const summaryStart = now();
const { text: summary, usage: summaryUsage } = await generateSummaryWithUsage(
  toSummarize,
  model,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  "off",
  streamFn,
);
const summaryMs = now() - summaryStart;
const compacted = [
  SYSTEM,
  { role: "user", content: `<之前对话的机器摘要（压缩生成）>\n${summary}`, timestamp: now() },
  ...tail,
];
const tokensAfter = tokensOf(compacted);
const promptTokens = summaryUsage
  ? summaryUsage.input + summaryUsage.cacheRead + summaryUsage.cacheWrite
  : null;
console.log(
  `摘要 ${summary.length} 字，耗时 ${summaryMs}ms，摘要请求的提示 ${promptTokens} token（估算口径只有 ${tokensOf(toSummarize)}），输出 ${summaryUsage?.output}；压缩后估算 ${tokensAfter} token`,
);

// ---------- 2. 切点自检（不联网）：扫一遍保留量，切点只能落在 user 消息上 ----------

function sweepCutPoints() {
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
  let invalid = 0;
  for (let keep = 1; keep < tokensOf(rest); keep += 53) {
    const { findCut } = createCompaction({
      model,
      settings: { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: keep },
      streamFn,
    });
    const cut = findCut(rest, 0);
    cases += 1;
    // 合法切点：开头，或者一条 user 消息（工具调用与它的结果不会被切开）。
    if (!(cut === 0 || rest[cut].role === "user")) invalid += 1;
  }
  return { messages: rest.length, cases, invalidCuts: invalid };
}
const cutSweep = sweepCutPoints();
console.log(`切点自检：${cutSweep.cases} 种保留量，非法切点 ${cutSweep.invalidCuts} 个`);

// ---------- 3. SDK 集成：transformContext 里自动压缩 ----------

// 窗口缩到 24,576，这样几轮真实对话就能推过阈值；Splash 实际窗口更大，这里验证的是机制本身。
const SCALED_WINDOW = 24_576;
const scaledModel = { ...model, contextWindow: SCALED_WINDOW };

async function runIntegration({ label, settings, rounds, finalQuestion }) {
  const compaction = createCompaction({ model: scaledModel, settings, streamFn });
  const agent = new Agent({
    initialState: {
      model: scaledModel,
      systemPrompt: SYSTEM_TEXT,
      tools: [],
      thinkingLevel: "off",
    },
    streamFn,
    transformContext: compaction.transformContext,
  });
  const threshold = scaledModel.contextWindow - settings.reserveTokens;
  console.log(
    `\n== ${label}：窗口 ${scaledModel.contextWindow}，阈值 ${threshold}，保留 ${settings.keepRecentTokens}，${rounds} 轮 ==`,
  );

  for (let round = 1; round <= rounds; round += 1) {
    const isFinal = Boolean(finalQuestion) && round === rounds;
    const prompt = isFinal
      ? finalQuestion
      : round === 1
        ? `我们开始逐篇过文献。第一篇是《Attention Is All You Need》。下面是我的阅读笔记：\n${excerpt(round, 18)}\n请只用一句话确认你记住了这一篇的标题。`
        : `第 ${round} 篇的阅读笔记：\n${excerpt(round, 18)}\n请只用一句话确认。`;
    const roundStarted = now();
    await agent.prompt(prompt);
    const final = agent.state.messages.filter((message) => message.role === "assistant").at(-1);
    const row = compaction.observations.at(-1);
    // 服务商回报的上下文 token：这一轮回答的 usage.totalTokens = 输入 + 缓存命中 + 输出。
    row.providerContextTokens = final?.usage?.totalTokens ?? null;
    console.log(
      `第 ${round} 轮（${now() - roundStarted}ms）：请求前 ${row.tokensBeforeRequest} token（估算 ${row.tokensEstimated}）→ 发出 ${row.tokensSent}${row.compacted ? `，重新摘要 ${row.summaryMs}ms${row.summaryUpdated ? "（增量更新）" : ""}` : row.stuck ? "，无可摘要的新消息" : row.summaryReused ? "，复用摘要" : "，未压缩"}；服务商口径 ${row.providerContextTokens}`,
    );
  }

  let longestStreak = 0;
  let streak = 0;
  for (const row of compaction.observations) {
    streak = row.compacted ? streak + 1 : 0;
    longestStreak = Math.max(longestStreak, streak);
  }
  const finalText = (
    agent.state.messages.filter((message) => message.role === "assistant").at(-1)?.content ?? []
  )
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
  return {
    label,
    settings,
    threshold,
    rounds,
    summaryCalls: compaction.state.summaryCalls,
    longestConsecutiveCompactions: longestStreak,
    // 没压缩过的轮次里，「服务商口径 / 字符数除以 4 的估算」——中文被低估的幅度。
    providerOverEstimateRatios: compaction.observations
      .filter((row) => !row.compacted && !row.summaryReused && row.providerContextTokens > 0)
      .map((row) => +(row.providerContextTokens / row.tokensEstimated).toFixed(2)),
    observations: compaction.observations,
    ...(finalQuestion
      ? {
          finalQuestion,
          finalAnswer: finalText.slice(0, 300),
          remembersFirstPaper: finalText.includes("Attention"),
        }
      : {}),
  };
}

// 官方默认（131,072 窗口：reserve 16,384 / keep 20,000）按 24,576 窗口等比缩小。
const officialProportions = await runIntegration({
  label: "官方默认等比缩小",
  settings: { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 3_072, keepRecentTokens: 3_750 },
  rounds: 16,
  finalQuestion: "先不要给新笔记。只回答：我们最开始讨论的第一篇论文的标题是什么？",
});
// 反例：保留量占了阈值的四成，压缩后的上下文贴着阈值，下一轮马上又超。
const illProportioned = await runIntegration({
  label: "保留量占比过大（反例）",
  settings: { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 16_384, keepRecentTokens: 3_000 },
  rounds: 6,
});

const glueLines = readFileSync(new URL("./lib/compaction-glue.mjs", import.meta.url), "utf8")
  .split("\n")
  .filter(
    (line) =>
      line.trim() &&
      !line.trim().startsWith("//") &&
      !line.trim().startsWith("*") &&
      !line.trim().startsWith("/*"),
  ).length;

const evidence = {
  modelContextWindow: model.contextWindow,
  scaledWindowForIntegration: scaledModel.contextWindow,
  glue: {
    file: "scripts/spike-pi/lib/compaction-glue.mjs",
    codeLinesWithoutComments: glueLines,
    reusedFromPiCodingAgent: [
      "shouldCompact",
      "estimateTokens",
      "generateSummaryWithUsage（含官方摘要提示词与会话序列化）",
      "DEFAULT_COMPACTION_SETTINGS",
    ],
  },
  library: {
    messageCount: synthetic.length,
    tokensBefore,
    shouldCompact: trigger,
    settings: DEFAULT_COMPACTION_SETTINGS,
    summarizedMessages: toSummarize.length,
    summarizedTokensEstimated: tokensOf(toSummarize),
    keptTailMessages: tail.length,
    summaryChars: summary.length,
    summaryMs,
    summaryUsage: usageOf(summaryUsage),
    summaryPromptTokens: promptTokens,
    tokensAfter,
    summaryHead: summary.slice(0, 400),
  },
  cutSweep,
  integration: { officialProportions, illProportioned },
  finishedAt: new Date().toISOString(),
};
const path = writeEvidence("d", evidence);
console.log(
  `\n集成验证：等比缩小 ${officialProportions.rounds} 轮，重新摘要 ${officialProportions.summaryCalls} 次，最长连续 ${officialProportions.longestConsecutiveCompactions} 轮；反例 ${illProportioned.rounds} 轮，重新摘要 ${illProportioned.summaryCalls} 次，最长连续 ${illProportioned.longestConsecutiveCompactions} 轮`,
);
console.log(`集成验证最终回答：${officialProportions.finalAnswer}`);
console.log(`答对第一篇标题：${officialProportions.remembersFirstPaper}`);
console.log(`evidence: ${path}`);
