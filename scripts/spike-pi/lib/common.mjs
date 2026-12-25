/**
 * 阶段 A 验证脚本共用的工具：OpenAI 兼容服务商的 pi-ai 接入、事件时间线记录、证据落盘。
 *
 * 只服务 scripts/spike-pi/ 下的验证脚本，不是产品代码。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createModels, createProvider } from "@earendil-works/pi-ai";
import * as openaiCompletions from "@earendil-works/pi-ai/api/openai-completions";

/** 证据 JSON 统一落在 docs/reports/assets/（验收报告引用这些文件）。延迟解析：
 *  sidecar 打包成 CJS 单文件时 import.meta.url 不可用，模块加载阶段不能碰 URL 构造。 */
export function assetsDir() {
  return new URL("../../../docs/reports/assets/", import.meta.url);
}

export function writeEvidence(name, value) {
  const dir = assetsDir();
  mkdirSync(dir, { recursive: true });
  const path = new URL(`p2a-${name}.json`, dir);
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
  return path.pathname;
}

/**
 * 用 pi-ai 接一个任意的 OpenAI 兼容端点（Splash、DeepSeek、magpie 都走这一个函数）。
 * 返回 { models, model }：model 直接喂给 pi-agent-core 的 Agent。
 */
export function openAICompatible({
  providerId,
  baseUrl,
  apiKey = "not-needed",
  modelId,
  label,
  contextWindow = 131072,
  maxTokens = 8192,
  reasoning = false,
}) {
  const model = {
    id: modelId,
    name: label ?? modelId,
    api: "openai-completions",
    provider: providerId,
    baseUrl,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning,
    contextWindow,
    maxTokens,
  };
  const provider = createProvider({
    id: providerId,
    name: label ?? providerId,
    baseUrl,
    auth: {
      apiKey: {
        name: `${providerId} key`,
        resolve: async () => ({ auth: { apiKey, baseUrl } }),
      },
    },
    models: [model],
    api: openaiCompletions,
  });
  const models = createModels();
  models.setProvider(provider);
  return { models, model };
}

/**
 * 类 Dock 启动的干净环境：只有 launchd 给的那几个变量，PATH 只有系统目录。
 *
 * h 的教训：从终端 `open` 起的 .app 会继承调用方的全部环境（PATH、ANTHROPIC_*、
 * CLAUDE_CODE_* ……），和用户从 Dock 启动时的真实情况不一样。所以 claude 相关验证
 * 默认在这个干净环境里跑，`extraPath` 模拟「应用把发现 CLI 的目录加进子进程 PATH」。
 */
export function dockLikeEnv({ extraPath = [] } = {}) {
  const env = {};
  for (const key of ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin", ...extraPath].join(":");
  return env;
}

/** 设计 4.3 的受控参数组合（不含 `-p`、`--resume`、提示词本身）。 */
export const CONTROLLED_ARGS = [
  "--output-format",
  "stream-json",
  "--verbose",
  "--include-partial-messages",
  "--strict-mcp-config",
  "--tools",
  "",
  "--permission-mode",
  "dontAsk",
  "--permission-prompts",
  "none",
];

/** pi-agent-core 的 Agent 要的 streamFn：直接转发给 Models.streamSimple。 */
export function streamFnOf(models) {
  return (model, context, options) => models.streamSimple(model, context, options);
}

/**
 * 事件时间线记录器：订阅 Agent 的全部事件，逐条记 { t(相对毫秒), type, 摘要 }。
 * message_update 里的 assistantMessageEvent（text_delta / thinking_delta / toolcall_*）
 * 是前端打字机真正要消费的增量，单独记一层。
 */
export class TimelineRecorder {
  constructor() {
    this.events = [];
    this.startedAt = null;
    this.usage = null;
    this.stopReasons = [];
  }

  attach(agent) {
    this.startedAt = performance.now();
    agent.subscribe((event) => {
      const at = performance.now();
      const row = { t: Math.round(at - this.startedAt), type: event.type };
      if (event.type === "message_update") {
        const inner = event.assistantMessageEvent;
        row.inner = inner.type;
        if (inner.type === "text_delta" || inner.type === "thinking_delta") {
          row.deltaChars = inner.delta.length;
          row.deltaHead = inner.delta.slice(0, 24);
        } else if (inner.type === "toolcall_end") {
          row.toolCall = {
            id: inner.toolCall.id,
            name: inner.toolCall.name,
            args: inner.toolCall.arguments,
          };
        }
      } else if (event.type === "message_end" || event.type === "turn_end") {
        const message = event.type === "turn_end" ? event.message : event.message;
        if (message?.role === "assistant") {
          row.model = message.model;
          row.stopReason = message.stopReason;
          row.usage = message.usage ? { ...message.usage, cost: undefined } : undefined;
          this.usage = row.usage ?? this.usage;
          row.durationMs = message.durationMs;
          row.textChars = (message.content ?? [])
            .filter((block) => block.type === "text")
            .reduce((sum, block) => sum + block.text.length, 0);
          row.toolCalls = (message.content ?? [])
            .filter((block) => block.type === "toolCall")
            .map((block) => block.name);
          this.stopReasons.push(message.stopReason);
        }
      } else if (event.type === "tool_execution_start") {
        row.toolCall = { id: event.toolCallId, name: event.toolName, args: event.args };
      } else if (event.type === "tool_execution_end") {
        row.toolCall = {
          id: event.toolCallId,
          name: event.toolName,
          isError: event.isError,
          durationMs: event.durationMs,
          resultHead: JSON.stringify(event.result).slice(0, 200),
        };
      } else if (event.type === "agent_end") {
        row.messageCount = event.messages.length;
      }
      this.events.push(row);
      return Promise.resolve();
    });
  }

  get firstTokenMs() {
    const first = this.events.find(
      (row) =>
        row.type === "message_update" &&
        (row.inner === "text_delta" || row.inner === "thinking_delta"),
    );
    return first ? first.t : null;
  }
}

/** 汇总时间线：按事件类型 / 内层事件类型计数，方便报告引用。 */
export function summarizeTimeline(recorder) {
  const byType = {};
  const byInner = {};
  for (const row of recorder.events) {
    byType[row.type] = (byType[row.type] ?? 0) + 1;
    if (row.inner) byInner[row.inner] = (byInner[row.inner] ?? 0) + 1;
  }
  return {
    total: recorder.events.length,
    byType,
    byInner,
    usage: recorder.usage,
    firstTokenMs: recorder.firstTokenMs,
  };
}

/**
 * 把时间线打印成人读的表：连续同类 message_update 折叠成一行（×N），
 * 其余事件逐行列出。这是 A3 要的「一轮对话的全部事件时间线」。
 */
export function formatTimeline(recorder) {
  const lines = [];
  let index = 0;
  while (index < recorder.events.length) {
    const row = recorder.events[index];
    const collapsible = row.type === "message_update";
    let count = 1;
    let deltaChars = row.deltaChars ?? 0;
    while (
      collapsible &&
      index + count < recorder.events.length &&
      recorder.events[index + count].type === "message_update" &&
      recorder.events[index + count].inner === row.inner
    ) {
      deltaChars += recorder.events[index + count].deltaChars ?? 0;
      count += 1;
    }
    let text = `${String(row.t).padStart(6)}ms  ${row.type}${row.inner ? ` (${row.inner})` : ""}`;
    if (collapsible && count > 1) text += ` ×${count}`;
    if (collapsible) text += ` 共 ${deltaChars} 字`;
    if (row.toolCall)
      text += ` → ${row.toolCall.name}${row.toolCall.isError !== undefined ? ` isError=${row.toolCall.isError}` : ""}`;
    if (row.stopReason) text += ` stop=${row.stopReason}`;
    if (row.usage)
      text += ` usage(in=${row.usage.input} out=${row.usage.output} cacheRead=${row.usage.cacheRead})`;
    if (row.toolCalls) text += ` tools=[${row.toolCalls.join(",")}]`;
    if (row.messageCount !== undefined) text += ` messages=${row.messageCount}`;
    lines.push(text);
    index += count;
  }
  return lines.join("\n");
}
