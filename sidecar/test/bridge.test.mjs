/**
 * 工具桥的消费侧（二期 D3/D4）：bridge-client、tools（AgentTool 定义与白名单）、
 * mcp-serve 子命令。桥那头用假的 Unix socket 服务端模拟（令牌对了给固定应答，
 * 令牌错按主应用的话术拒绝），mcp-serve 用子进程真跑 `node src/main.mjs --mcp-serve`。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

import {
  AGENT_TOOLS,
  READ_ONLY_TOOLS,
  blockUnknownTool,
  bridgeTools,
  mcpToolList,
} from "../src/tools.mjs";

const TOKEN = "test-token-123";

/**
 * 假的主应用：收一行请求，令牌对就按脚本回（默认 ok + 固定文本），令牌错回主应用
 * 那句拒绝话术。收到的请求都记下来供断言。给了 chunkBytes 就把应答按这个字节数
 * 分块发（多字节字符会被从中间切开）。
 */
function fakeBridge({ respond, chunkBytes } = {}) {
  const received = [];
  const server = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline === -1) {
        return;
      }
      const line = buffer.slice(0, newline).trim();
      buffer = "";
      let request;
      try {
        request = JSON.parse(line);
      } catch {
        return;
      }
      received.push(request);
      if (request.token !== TOKEN) {
        socket.write(
          `${JSON.stringify({
            id: request.id,
            ok: false,
            code: "unauthorized",
            error: "令牌不符，已拒绝。bridge.runtime 随每次应用启动更新，请重新读取。",
          })}\n`,
        );
        return;
      }
      const reply = respond?.(request) ?? {
        ok: true,
        text: "假的检索结果",
        truncated: false,
        chars: 7,
      };
      const replyLine = `${JSON.stringify({ id: request.id, ...reply })}\n`;
      if (!chunkBytes) {
        socket.write(replyLine);
        return;
      }
      // 一块发完（写回调到了）再发下一块，客户端那头就是分开的几次 data 事件。
      const bytes = Buffer.from(replyLine, "utf8");
      const writeSlice = (start) => {
        if (start >= bytes.length) {
          return;
        }
        const end = Math.min(start + chunkBytes, bytes.length);
        socket.write(bytes.subarray(start, end), () => writeSlice(end));
      };
      writeSlice(0);
    });
  });
  const dir = mkdtempSync(join(tmpdir(), "p2d-bridge-test-"));
  const socketPath = join(dir, "bridge.sock");
  const runtimePath = join(dir, "bridge.runtime");
  return new Promise((resolve) => {
    server.listen(socketPath, () => {
      writeFileSync(runtimePath, JSON.stringify({ socket: socketPath, token: TOKEN }));
      resolve({
        runtimePath,
        socketPath,
        received,
        async close() {
          await new Promise((done) => server.close(() => done()));
          rmSync(dir, { recursive: true, force: true });
        },
      });
    });
  });
}

test("bridgeTools 给出面板 Agent 的 12 个工具，schema 与名字对得上", async () => {
  const bridge = await fakeBridge();
  try {
    const tools = bridgeTools(bridge.runtimePath, "pi:7");
    assert.deepEqual(
      tools.map((tool) => tool.name),
      AGENT_TOOLS,
    );
    for (const tool of tools) {
      assert.equal(tool.parameters.type, "object", `${tool.name} 的参数要是 object`);
      assert.ok(tool.description.length > 10, `${tool.name} 要有说人话的描述`);
      assert.ok(tool.label, `${tool.name} 要有 label`);
    }
    // execute：令牌对 → content 文本 + details；桥的请求形态也对。
    const search = tools.find((tool) => tool.name === "search_library");
    const result = await search.execute("call-1", { query: "注意力" });
    assert.equal(result.content[0].type, "text");
    assert.equal(result.content[0].text, "假的检索结果");
    assert.deepEqual(result.details, { chars: 7, truncated: false });
    assert.equal(bridge.received.length, 1);
    const sent = bridge.received[0];
    assert.equal(sent.tool, "search_library");
    assert.equal(sent.caller, "pi:7");
    assert.deepEqual(sent.args, { query: "注意力" });
  } finally {
    await bridge.close();
  }
});

test("应答分成多块、中文从字节中间被切开时，拼回来的文本一字不差", async () => {
  // 20,000 个字符、60,000 字节的中文结果（上限附近的 read_paper_text 就是这个量级）。
  const text = "注意力机制".repeat(4000);
  const bridge = await fakeBridge({
    respond: () => ({ ok: true, text, truncated: false, chars: text.length }),
    chunkBytes: 4096,
  });
  try {
    const result = await bridgeTools(bridge.runtimePath, "pi:1")
      .find((tool) => tool.name === "read_paper_text")
      .execute("call-chunked", { paper_id: 1 });
    // 按块各自解码会把跨块的字拆成 U+FFFD，而 JSON 照样解析得出来：只能逐字比对。
    assert.equal(result.content[0].text, text);
    assert.ok(!result.content[0].text.includes("\uFFFD"), "不该有替换字符");
  } finally {
    await bridge.close();
  }
});

test("桥回 ok=false 时 execute 抛错（Agent 循环转成错误的工具结果）", async () => {
  const bridge = await fakeBridge({
    respond: () => ({ ok: false, error: "文献不存在：id=9" }),
  });
  try {
    const tools = bridgeTools(bridge.runtimePath, "pi:1");
    await assert.rejects(
      tools.find((tool) => tool.name === "read_paper_text").execute("call-2", { paper_id: 9 }),
      /文献不存在：id=9/,
    );
  } finally {
    await bridge.close();
  }
});

test("令牌不符与运行时文件缺失都有明确的报错", async () => {
  const bridge = await fakeBridge();
  try {
    // 运行时文件里的令牌对不上假桥认的令牌：主应用那句拒绝话术透传给模型。
    const badRuntime = join(bridge.socketPath, "..", "bad.runtime");
    writeFileSync(badRuntime, JSON.stringify({ socket: bridge.socketPath, token: "wrong" }));
    await assert.rejects(
      bridgeTools(badRuntime, "pi:1")
        .find((tool) => tool.name === "search_library")
        .execute("c", {}),
      /令牌不符/,
    );

    // 文件不存在：提示先开应用（设计 6.1：不挂起、不自己拉起应用）。
    const none = bridgeTools(join(bridge.socketPath, "..", "none.runtime"), "pi:1");
    await assert.rejects(
      none.find((tool) => tool.name === "search_library").execute("c", {}),
      /读不到工具桥的运行时文件/,
    );
  } finally {
    await bridge.close();
  }
});

test("白名单：面板 Agent 的 12 个工具放行（含联动 / 写），别的拦下并说明", async () => {
  for (const name of AGENT_TOOLS) {
    assert.equal(await blockUnknownTool({ toolCall: { name } }), undefined, name);
  }
  const blocked = await blockUnknownTool({ toolCall: { name: "delete_everything" } });
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /delete_everything 不在白名单/);
  assert.equal(blocked.terminate, true);
  // 联动 / 写工具确实在面板的白名单里（E2/E3/E5）。
  for (const name of ["open_paper", "ask_user", "append_note", "import_papers"]) {
    assert.equal(await blockUnknownTool({ toolCall: { name } }), undefined, name);
  }
});

test("mcpToolList 是 MCP 的形态（inputSchema），只列 8 个只读工具", () => {
  const listed = mcpToolList();
  assert.equal(listed.length, 8);
  assert.deepEqual(
    listed.map((tool) => tool.name),
    READ_ONLY_TOOLS,
  );
  assert.equal(listed[0].inputSchema.type, "object");
  // 联动 / 写工具不对外部 Agent 开放（设计 6.1）。
  for (const name of ["open_paper", "ask_user", "append_note", "import_papers"]) {
    assert.equal(
      listed.some((tool) => tool.name === name),
      false,
      name,
    );
  }
});

/** 跑一个 mcp-serve 子进程：把消息逐行写进去，把应答行收集出来。 */
function mcpServeProcess(runtimePath, extraArgs = []) {
  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, "../src/main.mjs"), "--mcp-serve", runtimePath, ...extraArgs],
    {
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const replies = [];
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        try {
          replies.push(JSON.parse(line));
        } catch {
          replies.push({ parseError: line });
        }
      }
      newline = buffer.indexOf("\n");
    }
  });
  const stderr = [];
  child.stderr.on("data", (chunk) => stderr.push(chunk.toString("utf8")));
  const sendLine = (message) =>
    new Promise((resolve) => {
      child.stdin.write(`${JSON.stringify(message)}\n`, resolve);
    });
  /** 等第 n 条应答（按调用顺序）。 */
  const waitFor = async (count) => {
    while (replies.length < count) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return replies[count - 1];
  };
  return { child, replies, stderr, sendLine, waitFor };
}

test("mcp-serve 子命令：握手、列工具、调工具、拒未知工具、退出", async () => {
  const bridge = await fakeBridge();
  const mcp = mcpServeProcess(bridge.runtimePath);
  try {
    // initialize
    await mcp.sendLine({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "0" },
      },
    });
    const init = await mcp.waitFor(1);
    assert.equal(init.id, 1);
    assert.equal(init.result.serverInfo.name, "paper-reader");
    assert.deepEqual(init.result.capabilities, { tools: {} });

    // 通知没有应答。
    await mcp.sendLine({ jsonrpc: "2.0", method: "notifications/initialized" });

    // tools/list
    await mcp.sendLine({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const list = await mcp.waitFor(2);
    assert.equal(list.result.tools.length, 8);
    assert.ok(list.result.tools[0].inputSchema);

    // tools/call：经桥到假主应用。
    await mcp.sendLine({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "search_library", arguments: { query: "注意力" } },
    });
    const call = await mcp.waitFor(3);
    assert.equal(call.result.isError, false);
    assert.equal(call.result.content[0].text, "假的检索结果");
    assert.equal(bridge.received.length, 1);
    assert.equal(bridge.received[0].caller, "mcp", "审计调用方要是 mcp");

    // 未知工具：isError 的结果（不炸进程）。
    await mcp.sendLine({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "append_note", arguments: {} },
    });
    const denied = await mcp.waitFor(4);
    assert.equal(denied.result.isError, true);
    assert.match(denied.result.content[0].text, /未知的工具：append_note/);

    // 未知方法：-32601。
    await mcp.sendLine({ jsonrpc: "2.0", id: 5, method: "resources/list" });
    const unknown = await mcp.waitFor(5);
    assert.equal(unknown.error.code, -32601);

    // stdin 关掉后进程自己退。
    mcp.child.stdin.end();
    const code = await new Promise((resolve) => mcp.child.on("exit", resolve));
    assert.equal(code, 0);
    assert.equal(mcp.replies.length, 5, "通知不该有应答");
  } finally {
    mcp.child.kill();
    await bridge.close();
  }
});

test("mcp-serve 的 --caller 进审计（E7：区分是哪个外部 Agent）", async () => {
  const bridge = await fakeBridge();
  const mcp = mcpServeProcess(bridge.runtimePath, ["--caller", "codex"]);
  try {
    await mcp.sendLine({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await mcp.waitFor(1);
    await mcp.sendLine({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_collections", arguments: {} },
    });
    const call = await mcp.waitFor(2);
    assert.equal(call.result.isError, false);
    assert.equal(bridge.received.length, 1);
    assert.equal(bridge.received[0].caller, "codex", "审计调用方要是 --caller 给的名字");
    mcp.child.stdin.end();
    await new Promise((resolve) => mcp.child.on("exit", resolve));
  } finally {
    mcp.child.kill();
    await bridge.close();
  }
});

test("mcp-serve 在主应用没开时给出明确的错误（不挂起）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p2d-mcp-missing-"));
  const runtimePath = join(dir, "bridge.runtime");
  // 不写运行时文件：读不到 → tools/call 回 isError 的错误文案。
  const mcp = mcpServeProcess(runtimePath);
  try {
    await mcp.sendLine({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await mcp.waitFor(1);
    await mcp.sendLine({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "search_library", arguments: { query: "x" } },
    });
    const call = await mcp.waitFor(2);
    assert.equal(call.result.isError, true);
    assert.match(call.result.content[0].text, /读不到工具桥的运行时文件/);
    assert.match(call.result.content[0].text, /请确认文献阅读器开着/);
  } finally {
    mcp.child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
