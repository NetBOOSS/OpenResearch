/**
 * A7 的实测部分：无头模式对比（SDK 直嵌 vs pi CLI 的 json / rpc 模式）。
 *
 * 1. json 模式：pi -p --mode json 跑一轮，收集 stdout 的 JSONL 事件类型与延迟；
 * 2. rpc 模式：只确认握手命令集（不全跑，报告里以接口形态对比为主）。
 * 证据落在 docs/reports/assets/p2a-f.json。
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import process from "node:process";
import { writeEvidence } from "./lib/common.mjs";

const AGENT_DIR = "/tmp/pr_smoke/p2a/pi-agent-dir";
mkdirSync(AGENT_DIR, { recursive: true });
writeFileSync(
  `${AGENT_DIR}/models.json`,
  JSON.stringify(
    {
      providers: {
        "splash-local": {
          name: "Splash (local)",
          baseUrl: "http://127.0.0.1:18000/v1",
          api: "openai-completions",
          apiKey: "not-needed",
          models: [
            {
              id: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
              name: "Qwen4-35B (Splash)",
              reasoning: true,
              contextWindow: 131072,
              maxTokens: 8192,
            },
          ],
        },
      },
    },
    null,
    2,
  ),
);

const ENV = {
  ...process.env,
  PI_CODING_AGENT_DIR: AGENT_DIR,
  PATH: `${process.env.HOME}/.nvm/versions/node/v26.13.0/bin:${process.env.PATH}`,
};
const MODEL_ARGS = [
  "--provider",
  "splash-local",
  "--model",
  "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
];

// ---------- json 模式：一轮真实对话 ----------

const started = Date.now();
const jsonRun = spawnSync(
  "pi",
  [
    "-p",
    "--mode",
    "json",
    "--no-session",
    "--no-tools",
    "--thinking",
    "off",
    ...MODEL_ARGS,
    "用一句话说明什么是梯度下降。",
  ],
  { env: ENV, encoding: "utf8", timeout: 120_000 },
);
const jsonMs = Date.now() - started;
const jsonLines = (jsonRun.stdout ?? "")
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter(Boolean)
  .map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return { unparsable: line.slice(0, 120) };
    }
  });

const jsonTypes = {};
for (const event of jsonLines) {
  const key = event.type ?? (event.unparsable !== undefined ? "unparsable" : "unknown");
  jsonTypes[key] = (jsonTypes[key] ?? 0) + 1;
}
const sampleEvents = {};
for (const event of jsonLines) {
  if (event.type && sampleEvents[event.type] === undefined) {
    sampleEvents[event.type] = JSON.stringify(event).slice(0, 400);
  }
}

console.log(
  `json 模式：exit=${jsonRun.status} 耗时 ${jsonMs}ms，${jsonLines.length} 行 JSONL，事件类型=${JSON.stringify(jsonTypes)}`,
);
if (jsonRun.stderr) console.log(`stderr（前 300 字）：${jsonRun.stderr.slice(0, 300)}`);

// ---------- rpc 模式：只看握手（send -h / 列命令），不全跑 ----------

const rpcHelp = spawnSync("pi", ["--mode", "rpc", "--help"], {
  env: ENV,
  encoding: "utf8",
  timeout: 30_000,
});
console.log(`rpc --help：exit=${rpcHelp.status}`);

// pi --help 里 rpc/json 相关的行，作为接口形态的证据
const mainHelp = spawnSync("pi", ["--help"], { env: ENV, encoding: "utf8", timeout: 30_000 });
const modeLines = (mainHelp.stdout ?? "")
  .split(/\r?\n/)
  .filter((line) => /--mode|--print|--session-dir|--agent-dir/.test(line));

const evidence = {
  piVersion: spawnSync("pi", ["--version"], { env: ENV, encoding: "utf8" }).stdout.trim(),
  json: {
    exit: jsonRun.status,
    totalMs: jsonMs,
    lineCount: jsonLines.length,
    eventTypes: jsonTypes,
    sampleEvents,
    stderrHead: (jsonRun.stderr ?? "").slice(0, 400) || null,
  },
  rpcHelpExit: rpcHelp.status,
  cliModeFlags: modeLines,
  finishedAt: new Date().toISOString(),
};
const evidencePath = writeEvidence("f", evidence);
console.log(`evidence: ${evidencePath}`);
