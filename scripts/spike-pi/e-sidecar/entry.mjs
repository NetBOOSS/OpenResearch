/**
 * sidecar 入口的最小实现：验证「Node 运行时 + pi SDK」能以单文件形态跑起来。
 *
 * 两种模式：
 *   --selftest        不联网：打印各包版本与一条固定输出（量冷启动用）
 *   --ask <问题>       起一个最小 agent，经 Splash 流式回答（验证整栈）
 *
 * 打包：esbuild 打成 CJS 单文件（Node SEA 的入口要求 CJS、不能有顶层 await），
 * 再用 node --build-sea 嵌进 node 可执行文件。
 */
import process from "node:process";
import { readFileSync } from "node:fs";
import { Agent } from "@earendil-works/pi-agent-core";

function packageVersion(name) {
  try {
    return JSON.parse(
      readFileSync(new URL(`./node_modules/${name}/package.json`, import.meta.url), "utf8"),
    ).version;
  } catch {
    return "bundled";
  }
}

async function main() {
  const mode = process.argv[2] ?? "--selftest";

  if (mode === "--selftest") {
    const versions = {
      node: process.version,
      "pi-agent-core": packageVersion("@earendil-works/pi-agent-core"),
      "pi-ai": packageVersion("@earendil-works/pi-ai"),
    };
    process.stdout.write(`${JSON.stringify({ ok: true, mode, versions })}\n`);
    return;
  }

  if (mode === "--ask") {
    const { openAICompatible, streamFnOf } = await import("../lib/common.mjs");
    const { models, model } = openAICompatible({
      providerId: "splash-local",
      baseUrl: "http://127.0.0.1:18000/v1",
      modelId: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
      reasoning: true,
    });
    const agent = new Agent({
      initialState: {
        model,
        systemPrompt: "你是科研助手，用中文简洁回答。",
        tools: [],
        thinkingLevel: "off",
      },
      streamFn: streamFnOf(models),
    });
    let chars = 0;
    agent.subscribe((event) => {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        chars += event.assistantMessageEvent.delta.length;
      }
      return Promise.resolve();
    });
    const started = Date.now();
    await agent.prompt(process.argv[3] ?? "用一句话说明什么是知识蒸馏。");
    const final = agent.state.messages.filter((message) => message.role === "assistant").at(-1);
    const text = (final?.content ?? [])
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
    process.stdout.write(
      `${JSON.stringify({ ok: final?.stopReason === "stop", ms: Date.now() - started, chars, text: text.slice(0, 200) })}\n`,
    );
    return;
  }

  process.stderr.write(`未知模式：${mode}\n`);
  process.exitCode = 2;
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
