/**
 * A8-g：claude 受控参数组合跑通（经 owner 的 magpie 网关，完整加载用户级配置）。
 *
 * 参数组合（设计 4.3）：空固定工作目录 + --strict-mcp-config + --tools "" +
 * --permission-mode dontAsk --permission-prompts none，-p 流式 JSON 输出。
 * 验证：magpie 认证可用（拿到真回答）、模型名从 init 事件读到、没有任何工具执行。
 *
 * 默认在「类 Dock 的干净环境」里跑一次（产品从 Dock 启动时就是这种环境）；
 * 加 `--compare` 再用继承自当前终端的环境跑一次做对照（h 的教训：继承的环境会掩盖问题）。
 * 证据落在 docs/reports/assets/p2a-g.json。
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { CONTROLLED_ARGS, dockLikeEnv, writeEvidence } from "./lib/common.mjs";

const CLAUDE = `${process.env.HOME}/.local/bin/claude`;
const WORKSPACE = "/tmp/pr_smoke/p2a/agent-workspace";
const PROMPT = "只回答一个数字：1+1 等于几？";

// 空固定目录（模拟 <app_data>/agent-workspace/）：先清空再建。
rmSync(WORKSPACE, { recursive: true, force: true });
mkdirSync(WORKSPACE, { recursive: true });

// 干净环境 = 类 Dock 环境 + 应用把「发现 CLI 的目录」加进子进程 PATH。
const CLEAN_ENV = dockLikeEnv({ extraPath: [dirname(CLAUDE)] });
const INHERITED_ENV = { ...process.env };

function envSummary(env) {
  const keys = Object.keys(env).sort();
  return {
    keyCount: keys.length,
    keys: env === CLEAN_ENV ? keys : undefined,
    claudeRelatedKeys: keys.filter((key) => /^(ANTHROPIC|CLAUDE)/.test(key)),
  };
}

/** 跑一次，返回人读的汇总（不保留整条 init 事件，只取要核对的字段）。 */
function runOnce(env) {
  const started = Date.now();
  const run = spawnSync(CLAUDE, ["-p", ...CONTROLLED_ARGS, PROMPT], {
    cwd: WORKSPACE,
    env,
    encoding: "utf8",
    timeout: 180_000,
  });
  const totalMs = Date.now() - started;

  const events = (run.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { type: "unparsable", head: line.slice(0, 120) };
      }
    });

  // claude 2.1.351 的 init 事件是 type:"system" + subtype:"init"，模型名在 model 字段。
  const init = events.find((event) => event.type === "system" && event.subtype === "init");
  const result = events.find((event) => event.type === "result");
  const toolUses = events.filter(
    (event) =>
      event.type === "assistant" &&
      JSON.stringify(event.message?.content ?? []).includes('"type":"tool_use"'),
  );
  const answerText = events
    .filter((event) => event.type === "assistant")
    .flatMap((event) => event.message?.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");

  return {
    exit: run.status,
    totalMs,
    eventTypes: events.reduce((acc, event) => {
      const key = event.subtype ? `${event.type}/${event.subtype}` : event.type;
      return { ...acc, [key]: (acc[key] ?? 0) + 1 };
    }, {}),
    init: init
      ? {
          eventType: "system/init",
          model: init.model ?? null,
          tools: init.tools ?? null,
          mcpServers: init.mcp_servers ?? null,
          permissionMode: init.permissionMode ?? null,
        }
      : null,
    sessionId: result?.session_id ?? init?.session_id ?? null,
    toolUseCount: toolUses.length,
    answerText: answerText.slice(0, 200),
    resultUsage: result?.usage
      ? { input_tokens: result.usage.input_tokens, output_tokens: result.usage.output_tokens }
      : null,
    resultDurationMs: result?.duration_ms ?? null,
    stderrHead: (run.stderr ?? "").slice(0, 300) || null,
  };
}

const runs = { clean: runOnce(CLEAN_ENV) };
if (process.argv.includes("--compare")) runs.inherited = runOnce(INHERITED_ENV);

for (const [mode, run] of Object.entries(runs)) {
  console.log(
    `${mode}: exit=${run.exit} 耗时 ${run.totalMs}ms 模型=${run.init?.model} 工具=${JSON.stringify(run.init?.tools)} MCP=${JSON.stringify(run.init?.mcpServers)} 工具调用=${run.toolUseCount} 回答=${run.answerText}`,
  );
  if (run.stderrHead) console.log(`  stderr: ${run.stderrHead}`);
}

const evidence = {
  claudeVersion: spawnSync(CLAUDE, ["--version"], {
    env: CLEAN_ENV,
    encoding: "utf8",
  }).stdout.trim(),
  workspace: WORKSPACE,
  args: CONTROLLED_ARGS,
  envModes: { clean: envSummary(CLEAN_ENV), inherited: envSummary(INHERITED_ENV) },
  runs,
  finishedAt: new Date().toISOString(),
};
const path = writeEvidence("g", evidence);
console.log(`evidence: ${path}`);
