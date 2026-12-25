/**
 * mcp-serve 子命令（二期 D4，也是三期外部接入 E7 的形态）：以 MCP server 的身份在
 * stdio 上服务 8 个只读工具，工具调用经工具桥进主应用。
 *
 * 给 claude 用：主应用把 `--mcp-config` 指到本程序（`<sidecar> --mcp-serve <bridge.runtime>`），
 * claude 自己把这个子进程拉起来；`--strict-mcp-config` 保证只加载这一份配置。
 * 主应用没开（读不到运行时文件 / 连不上 socket）时每个工具都返回明确的错误，
 * 不挂起、也不自己拉起应用（设计 6.1）。
 *
 * 协议：JSON-RPC 2.0，一行一条。只实现 headless 需要的四件事：initialize、tools/list、
 * tools/call、ping；别的方法按 -32601 回。通知（没有 id 的消息）忽略。
 */
import { createInterface } from "node:readline";
import process from "node:process";

import { callBridge } from "./bridge-client.mjs";
import { log } from "./protocol.mjs";
import { READ_ONLY_TOOLS, mcpToolList } from "./tools.mjs";

const JSON_RPC_METHOD_NOT_FOUND = -32601;

/** 用客户端请求的协议版本回（认得就回它，认不得回我们这版）。 */
const OUR_PROTOCOL_VERSION = "2025-06-18";

/**
 * 起服务：读 stdin 直到 EOF（claude 关掉我们）。
 *
 * @param runtimePath 工具桥运行时文件的路径
 * @param caller 审计里的调用方（默认 `mcp`；claude 拉起的与终端里手动起的都算它）
 */
export function runMcpServe(runtimePath, caller = "mcp") {
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
  const replyError = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

  const handle = async (message) => {
    if (message.id === undefined || message.id === null) {
      // 通知（notifications/initialized 之类）：没有应答。
      return;
    }
    switch (message.method) {
      case "initialize":
        reply(message.id, {
          protocolVersion:
            typeof message.params?.protocolVersion === "string"
              ? message.params.protocolVersion
              : OUR_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "paper-reader", version: "p2d" },
        });
        break;
      case "tools/list":
        reply(message.id, { tools: mcpToolList() });
        break;
      case "tools/call": {
        const name = message.params?.name;
        if (!READ_ONLY_TOOLS.includes(name)) {
          reply(message.id, {
            content: [{ type: "text", text: `未知的工具：${name}（只提供 8 个只读工具）` }],
            isError: true,
          });
          break;
        }
        try {
          const response = await callBridge(
            runtimePath,
            caller,
            name,
            message.params?.arguments ?? {},
          );
          if (response && response.ok === true) {
            reply(message.id, {
              content: [{ type: "text", text: response.text }],
              isError: false,
            });
          } else {
            reply(message.id, {
              content: [{ type: "text", text: response?.error ?? `工具 ${name} 调用失败` }],
              isError: true,
            });
          }
        } catch (error) {
          reply(message.id, {
            content: [{ type: "text", text: String(error?.message ?? error) }],
            isError: true,
          });
        }
        break;
      }
      case "ping":
        reply(message.id, {});
        break;
      default:
        replyError(message.id, JSON_RPC_METHOD_NOT_FOUND, `未知方法：${message.method}`);
    }
  };

  const readline = createInterface({ input: process.stdin, crlfDelay: Infinity });
  readline.on("line", (line) => {
    const text = line.trim();
    if (!text) {
      return;
    }
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      log(`mcp-serve：无法解析的输入行：${text.slice(0, 120)}`);
      return;
    }
    handle(message).catch((error) => {
      log(`mcp-serve：处理消息出错：${String(error?.stack ?? error).slice(0, 400)}`);
    });
  });
  // stdin 关了（claude 那头把我们关掉）就退，别留孤儿。
  readline.on("close", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
}
