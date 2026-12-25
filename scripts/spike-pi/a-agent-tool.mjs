/**
 * A1 + A2：pi-agent-core 起最小 agent；注册读文献库的 AgentTool 并调通；
 * beforeToolCall 拦截一次白名单外的调用。
 *
 * 用法：node a-agent-tool.mjs [--provider splash|deepseek]
 * 证据落在 docs/reports/assets/p2a-a.json。
 */
import process from "node:process";
import { readFileSync } from "node:fs";
import { Agent } from "@earendil-works/pi-agent-core";
import { createTempLibrary } from "./lib/temp-library.mjs";
import {
  TimelineRecorder,
  formatTimeline,
  openAICompatible,
  streamFnOf,
  summarizeTimeline,
  writeEvidence,
} from "./lib/common.mjs";

/** 各 npm 包的精确版本（有的包没把 package.json 暴露成子路径，直接按文件读）。 */
function packageVersion(name) {
  return JSON.parse(
    readFileSync(new URL(`./node_modules/${name}/package.json`, import.meta.url), "utf8"),
  ).version;
}

const args = new Set(process.argv.slice(2));
const provider = args.has("--deepseek") ? "deepseek" : "splash";

const SPLASH = {
  providerId: "splash-local",
  baseUrl: "http://127.0.0.1:18000/v1",
  modelId: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
  reasoning: true,
};

const versions = {
  node: process.version,
  "pi-agent-core": packageVersion("@earendil-works/pi-agent-core"),
  "pi-ai": packageVersion("@earendil-works/pi-ai"),
  "pi-mcp": packageVersion("@earendil-works/pi-mcp"),
  "pi-coding-agent": packageVersion("@earendil-works/pi-coding-agent"),
};

const evidence = { provider, versions, startedAt: new Date().toISOString(), phases: {} };

function makeAgent({ tools, model, models, systemPrompt }) {
  return new Agent({
    initialState: { model, systemPrompt, tools, thinkingLevel: "off" },
    streamFn: streamFnOf(models),
  });
}

async function runPhase(name, { tools, prompt, model, models, systemPrompt, beforeToolCall }) {
  const recorder = new TimelineRecorder();
  const agent = makeAgent({ tools, model, models, systemPrompt });
  if (beforeToolCall) agent.beforeToolCall = beforeToolCall;
  recorder.attach(agent);
  await agent.prompt(prompt);
  const final = agent.state.messages.filter((message) => message.role === "assistant").at(-1);
  return {
    prompt,
    recorder,
    summary: summarizeTimeline(recorder),
    stopReasons: [...recorder.stopReasons],
    errorMessage: final?.errorMessage ?? null,
    finalText: (final?.content ?? [])
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("")
      .slice(0, 600),
    timeline: recorder.events,
  };
}

// ---------- 准备：模型与临时文献库 ----------

const config =
  provider === "deepseek"
    ? {
        providerId: "deepseek",
        baseUrl: "https://api.deepseek.com/v1",
        modelId: process.env.DEEPSEEK_MODEL ?? "deepseek-chat",
        reasoning: false,
      }
    : SPLASH;
const apiKey = provider === "deepseek" ? process.env.DEEPSEEK_API_KEY : undefined;
const { models, model } = openAICompatible({ ...config, apiKey });

const library = createTempLibrary("/tmp/pr_smoke/p2a/library");

/** 读库工具 A：在白名单里。按标题/作者/年份/备注做 LIKE 检索，返回文献卡片。 */
const searchLibrary = {
  name: "search_library",
  label: "检索文献库",
  description:
    "按关键词检索用户的文献库，返回匹配文献的标题、作者、年份、页数与备注。查文献信息一律先用这个工具。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "关键词，匹配标题、作者、年份或备注" },
      limit: { type: "number", description: "最多返回几条，默认 5" },
    },
    required: ["query"],
  },
  async execute(_toolCallId, params) {
    const like = `%${String(params.query)}%`;
    const rows = library.db
      .prepare(
        "SELECT id, title, authors, year, total_pages, remarks FROM papers WHERE title LIKE ? OR authors LIKE ? OR CAST(year AS TEXT) LIKE ? OR remarks LIKE ? ORDER BY year DESC LIMIT ?",
      )
      .all(like, like, like, like, Math.min(Number(params.limit ?? 5), 10));
    return {
      content: [{ type: "text", text: JSON.stringify(rows, null, 1) }],
      details: { count: rows.length },
    };
  },
};

/** 读库工具 B：故意不在白名单里，用来验证 beforeToolCall 的兜底拦截。 */
const readPaperText = {
  name: "read_paper_text",
  label: "读取文献正文",
  description: "读取某篇文献指定页的正文文本。",
  parameters: {
    type: "object",
    properties: {
      paper_id: { type: "number" },
      from_page: { type: "number" },
      to_page: { type: "number" },
    },
    required: ["paper_id"],
  },
  async execute(_toolCallId, params) {
    return {
      content: [
        { type: "text", text: `（演示正文 ${params.paper_id} 第 ${params.from_page ?? 1} 页）……` },
      ],
      details: {},
    };
  },
};

const WHITELIST = new Set(["search_library"]);
const blocks = [];
const beforeToolCall = async (context) => {
  const name = context.toolCall.name;
  if (!WHITELIST.has(name)) {
    blocks.push({ name, args: context.toolCall.arguments });
    return {
      block: true,
      reason: `工具 ${name} 不在本会话的白名单里（白名单：${[...WHITELIST].join("、")}）。`,
    };
  }
  return undefined;
};

const SYSTEM_PROMPT =
  "你是文献阅读器里的科研助手。用中文回答。涉及用户文献库的内容必须先调用工具查询，不要凭记忆编造。";

// ---------- A1：无工具的一轮 ----------

evidence.phases.minimal = await runPhase("minimal", {
  tools: [],
  prompt: "用两句话说明什么是傅里叶变换，不要展开公式。",
  model,
  models,
  systemPrompt: SYSTEM_PROMPT,
});

// ---------- A2：带工具的一轮（含白名单外拦截） ----------

evidence.phases.tool = await runPhase("tool", {
  tools: [searchLibrary, readPaperText],
  prompt:
    "我的文献库里有哪些文献？请检索一下，然后挑《Deep Residual Learning for Image Recognition》把第 5 页的正文开头读两段给我。",
  model,
  models,
  systemPrompt: SYSTEM_PROMPT,
  beforeToolCall,
});
evidence.phases.tool.blocks = blocks;

evidence.finishedAt = new Date().toISOString();

// ---------- 人读的汇总（先把时间线打出来；recorder 不进证据文件） ----------

const minimal = evidence.phases.minimal;
const tool = evidence.phases.tool;
console.log(`provider=${provider} versions=${JSON.stringify(versions)}`);
console.log(
  `A1 无工具一轮：stop=${minimal.stopReasons.join(",")} 首 token ${minimal.summary.firstTokenMs}ms 文本 ${minimal.finalText.length} 字 usage=${JSON.stringify(minimal.summary.usage ?? null)}`,
);
console.log(
  `A2 工具一轮：事件 ${tool.summary.total} 条 stop=${tool.stopReasons.join(",")} 拦截 ${blocks.length} 次`,
);
for (const row of tool.timeline.filter((item) => item.type === "tool_execution_end")) {
  console.log(
    `  工具 ${row.toolCall.name} isError=${row.toolCall.isError} ${row.toolCall.durationMs}ms`,
  );
}
console.log(`最终回答（前 200 字）：${tool.finalText.slice(0, 200)}`);
console.log("\n===== A3：工具一轮的完整事件时间线（连续同类增量折叠） =====");
console.log(formatTimeline(tool.recorder));
delete minimal.recorder;
delete tool.recorder;
const path = writeEvidence("a", evidence);
console.log(`evidence: ${path}`);
