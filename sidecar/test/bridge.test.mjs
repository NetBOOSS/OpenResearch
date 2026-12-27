/**
 * 工具桥的消费侧（二期 D3/D4）：bridge-client 与 tools（AgentTool 定义与白名单）。
 * 桥那头用假的 Unix socket 服务端模拟（令牌对了给固定应答，令牌错按主应用的话术拒绝）。
 *（mcp-serve 子命令与它的三个子进程用例在三期 R2/T1 随外部 Agent 一起退役。）
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AGENT_TOOLS, blockUnknownTool, bridgeTools } from "../src/tools.mjs";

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

test("bridgeTools 带上会话 id（R4/T4：桥按会话作用域把关）", async () => {
  const bridge = await fakeBridge();
  try {
    const tools = bridgeTools(bridge.runtimePath, "pi:7", 7);
    const search = tools.find((tool) => tool.name === "search_library");
    await search.execute("t1", { query: "注意力" });
    assert.equal(bridge.received.length, 1);
    assert.equal(bridge.received[0].session_id, 7);
    assert.equal(bridge.received[0].caller, "pi:7");
    // 不带会话 id 的调用照旧（session_id 为 null，桥按软件级）。
    const plain = bridgeTools(bridge.runtimePath, "pi:0");
    await plain.find((tool) => tool.name === "search_library").execute("t2", { query: "x" });
    assert.equal(bridge.received[1].session_id, null);
  } finally {
    await bridge.close();
  }
});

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
