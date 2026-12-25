/**
 * A4 后半：用 DeepSeek 的真实 Key 跑一次流式。
 *
 * 安全红线：api_key.md 只由本脚本在运行时用 fs 读取，绝不打印；
 * 输出与证据里只有「服务商名 + 成败 + 打码后的 Key（头尾各 4 位）+ 延迟」。
 * 用法：node c2-deepseek.mjs
 */
import { readFileSync } from "node:fs";
import process from "node:process";
import { Agent } from "@earendil-works/pi-agent-core";
import {
  TimelineRecorder,
  openAICompatible,
  streamFnOf,
  summarizeTimeline,
  writeEvidence,
} from "./lib/common.mjs";

/** 读 Key 文件：`## 服务商` 注释行的下一行是裸 Key。找不到返回 null，不抛错、不打印内容。 */
function readProviderKey(path, providerNeedle) {
  let lines;
  try {
    lines = readFileSync(path, "utf8").split(/\r?\n/);
  } catch {
    return null;
  }
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].startsWith("##") && lines[index].toLowerCase().includes(providerNeedle)) {
      for (let next = index + 1; next < lines.length; next += 1) {
        const candidate = lines[next].trim();
        if (candidate === "") continue;
        if (candidate.startsWith("##")) break;
        return candidate;
      }
    }
  }
  return null;
}

function maskKey(key) {
  if (!key) return null;
  return key.length <= 8 ? "****" : `${key.slice(0, 4)}…${key.slice(-4)}（${key.length} 位）`;
}

const KEY_PATH = new URL("../../api_key.md", import.meta.url).pathname;
if (process.argv.includes("--list-providers")) {
  // 只打印注释行（服务商名），不打印任何 Key 内容。
  const headings = readFileSync(KEY_PATH, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith("#"));
  console.log(headings.join("\n"));
  process.exit(0);
}
const key = readProviderKey(KEY_PATH, "deepseek");

if (!key) {
  const result = {
    provider: "deepseek",
    ok: false,
    error: "api_key.md 里没有找到 DeepSeek 的 Key",
  };
  writeEvidence("c2", { ...result, finishedAt: new Date().toISOString() });
  console.log(JSON.stringify(result));
  process.exit(0);
}

const { models, model } = openAICompatible({
  providerId: "deepseek",
  baseUrl: "https://api.deepseek.com/v1",
  modelId: process.env.DEEPSEEK_MODEL ?? "deepseek-chat",
  apiKey: key,
  reasoning: false,
});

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
await agent.prompt("用一句话说明什么是知识图谱嵌入。");
const final = agent.state.messages.filter((message) => message.role === "assistant").at(-1);
const firstText = recorder.events.find(
  (row) => row.type === "message_update" && row.inner === "text_delta",
);

const result = {
  provider: "deepseek",
  model: model.id,
  ok: final?.stopReason === "stop",
  stopReason: final?.stopReason,
  errorMessage: final?.errorMessage ?? null,
  maskedKey: maskKey(key),
  firstTokenMs: recorder.firstTokenMs,
  firstTextDeltaMs: firstText ? firstText.t : null,
  totalMs: recorder.events.at(-1)?.t ?? null,
  usage: final?.usage ? { ...final.usage, cost: undefined } : null,
  textChars: (final?.content ?? [])
    .filter((block) => block.type === "text")
    .reduce((sum, block) => sum + block.text.length, 0),
  summary: summarizeTimeline(recorder),
};
const path = writeEvidence("c2", { ...result, finishedAt: new Date().toISOString() });
console.log(
  `provider=deepseek ok=${result.ok} stop=${result.stopReason} key=${result.maskedKey} 首 token ${result.firstTokenMs}ms 总 ${result.totalMs}ms tokens(in=${result.usage?.input} out=${result.usage?.output})`,
);
if (result.errorMessage) console.log(`errorMessage=${result.errorMessage.slice(0, 200)}`);
console.log(`evidence: ${path}`);
