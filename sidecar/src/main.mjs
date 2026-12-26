/**
 * pi sidecar 入口（B0/B3）：stdin 每行一条请求，stdout 每行一条事件（见 src/protocol.mjs）。
 *
 * 协议（主应用 → sidecar）：
 *   {"type":"selftest"}                                  自检（不联网）
 *   {"type":"turn","id":…,provider,systemPrompt,messages,compaction,text}   跑一轮
 *   {"type":"cancel","id":…}                             取消进行中的一轮（不杀进程）
 *   {"type":"shutdown"}                                  优雅退出
 *
 * 协议（sidecar → 主应用）：ready / pi（蒸馏后的 pi 事件）/ compacting / compaction /
 * turn_done / fatal，全部见 README。
 *
 * SEA 打包要求入口是 CJS 且不能有顶层 await：main() 包装 + Promise 链。
 */
import process from "node:process";
import { readFileSync } from "node:fs";
import { flushAndExit, log, readLines, send } from "./protocol.mjs";
import { runMcpServe } from "./mcp-serve.mjs";
import { runTurn } from "./pi-agent.mjs";

/** 各依赖的版本（有的包不暴露 package.json 子路径，按文件读；SEA 里读不到就报 bundled）。 */
function versions() {
  const read = (name) => {
    try {
      return JSON.parse(
        readFileSync(new URL(`./node_modules/${name}/package.json`, import.meta.url), "utf8"),
      ).version;
    } catch {
      return "bundled";
    }
  };
  return {
    node: process.version,
    "pi-agent-core": read("@earendil-works/pi-agent-core"),
    "pi-ai": read("@earendil-works/pi-ai"),
    "pi-coding-agent": read("@earendil-works/pi-coding-agent"),
  };
}

/** 进行中的一轮：id 匹配才允许取消。 */
let current = null;

function startTurn(turn) {
  if (current) {
    send({ type: "turn_done", id: turn.id, stop: "error", error: "上一轮还没结束，一次只跑一轮" });
    return;
  }
  const controller = {
    id: turn.id,
    agent: null,
    attach(agent) {
      this.agent = agent;
    },
    abort() {
      this.agent?.abort();
    },
  };
  current = controller;
  runTurn(turn, send, controller)
    .then((done) => send({ type: "turn_done", id: turn.id, ...done }))
    .catch((error) => {
      log(`turn 失败：${String(error?.stack ?? error).slice(0, 400)}`);
      send({
        type: "turn_done",
        id: turn.id,
        stop: "error",
        error: String(error?.message ?? error).slice(0, 300),
      });
    })
    .finally(() => {
      current = null;
    });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--selftest")) {
    process.stdout.write(
      `${JSON.stringify({ ok: true, mode: "--selftest", versions: versions() })}\n`,
    );
    return;
  }
  // mcp-serve 子命令（二期 D4，也是外部接入 E7 的形态）：以 MCP server 的身份在 stdio
  // 上服务 8 个只读工具，调用经工具桥进主应用（claude 的 --mcp-config 指到这里，外部
  // Agent 也用它注册）。stdout 从这里起归 MCP 协议，不能再发 ready。
  // `--caller <名字>` 进审计（E7：区分是哪个外部 Agent；面板的 claude 写 claude，
  // 外部注册时用自己的名字，比如 codex）。
  const mcpServeIndex = args.indexOf("--mcp-serve");
  if (mcpServeIndex !== -1) {
    const runtimePath = args[mcpServeIndex + 1];
    if (!runtimePath) {
      process.stderr.write("用法：--mcp-serve <bridge.runtime 的路径> [--caller <名字>]\n");
      process.exitCode = 2;
      return;
    }
    const callerIndex = args.indexOf("--caller");
    const caller = callerIndex !== -1 ? args[callerIndex + 1] : undefined;
    if (callerIndex !== -1 && !caller) {
      process.stderr.write("--caller 要跟一个名字（比如 codex）\n");
      process.exitCode = 2;
      return;
    }
    runMcpServe(runtimePath, caller);
    return;
  }

  send({ type: "ready", pid: process.pid, versions: versions() });
  readLines((message) => {
    switch (message.type) {
      case "selftest":
        send({ type: "selftest_ok", versions: versions() });
        break;
      case "turn":
        startTurn(message);
        break;
      case "cancel":
        if (current && current.id === message.id) {
          current.abort();
        }
        break;
      case "shutdown":
        void flushAndExit(0);
        break;
      default:
        log(`未知消息类型：${message.type}`);
    }
  });

  // 监督进程的兜底杀进程：把已排空的事件写完再退。
  process.on("SIGTERM", () => void flushAndExit(0));
  process.on("SIGINT", () => void flushAndExit(0));
  // stdin 关闭（主应用退了）也退出，别留孤儿。
  process.stdin.on("end", () => void flushAndExit(0));
  process.stdin.on("error", () => void flushAndExit(0));
}

main().catch((error) => {
  log(`入口失败：${String(error?.stack ?? error).slice(0, 400)}`);
  send({ type: "fatal", message: String(error?.message ?? error).slice(0, 300) });
  process.exitCode = 1;
});
