/**
 * A4 前半：用 pi-ai 连 owner 的本地 Splash（127.0.0.1:18000，只发请求，不起停），
 * 流式输出跑 3 轮，记录每轮的首 token 延迟与总时长。
 * 证据落在 docs/reports/assets/p2a-c1.json。
 */
import process from "node:process";
import { Agent } from "@earendil-works/pi-agent-core";
import {
  TimelineRecorder,
  openAICompatible,
  streamFnOf,
  summarizeTimeline,
  writeEvidence,
} from "./lib/common.mjs";

const PROMPTS = [
  "用一句话说明什么是梯度下降。",
  "用一句话说明什么是反向传播。",
  "用一句话说明什么是注意力机制。",
];

const { models, model } = openAICompatible({
  providerId: "splash-local",
  baseUrl: "http://127.0.0.1:18000/v1",
  modelId: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
  reasoning: true,
});

const runs = [];
for (const [index, prompt] of PROMPTS.entries()) {
  const recorder = new TimelineRecorder();
  const agent = new Agent({
    initialState: {
      model,
      systemPrompt: "你是科研助手，用中文简洁回答。",
      tools: [],
      thinkingLevel: "off",
    },
    streamFn: streamFnOf(models),
  });
  recorder.attach(agent);
  await agent.prompt(prompt);
  const final = agent.state.messages.filter((message) => message.role === "assistant").at(-1);
  const firstText = recorder.events.find(
    (row) => row.type === "message_update" && row.inner === "text_delta",
  );
  runs.push({
    round: index + 1,
    prompt,
    firstTokenMs: recorder.firstTokenMs,
    firstTextDeltaMs: firstText ? firstText.t : null,
    totalMs: recorder.events.at(-1)?.t ?? null,
    stopReason: final?.stopReason,
    errorMessage: final?.errorMessage ?? null,
    usage: final?.usage ? { ...final.usage, cost: undefined } : null,
    textChars: (final?.content ?? [])
      .filter((block) => block.type === "text")
      .reduce((sum, block) => sum + block.text.length, 0),
    summary: summarizeTimeline(recorder),
  });
  console.log(
    `第 ${index + 1} 轮：首 token ${runs.at(-1).firstTokenMs}ms（首个正文 ${runs.at(-1).firstTextDeltaMs}ms）总 ${runs.at(-1).totalMs}ms stop=${final?.stopReason} tokens=${JSON.stringify(runs.at(-1).usage && { in: runs.at(-1).usage.input, out: runs.at(-1).usage.output })}`,
  );
}

const path = writeEvidence("c1", {
  provider: "splash-local",
  model: model.id,
  node: process.version,
  runs,
  finishedAt: new Date().toISOString(),
});
console.log(`evidence: ${path}`);
