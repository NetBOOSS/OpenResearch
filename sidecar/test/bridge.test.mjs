/**
 * 工具桥的消费侧（二期 D3/D4）：bridge-client 与 tools（AgentTool 定义与白名单）。
 * 桥那头用假的 IPC 服务端模拟（Unix socket / Windows named pipe；令牌对了给固定应答，
 * 令牌错按主应用的话术拒绝）。
 *（mcp-serve 子命令与它的三个子进程用例在三期 R2/T1 随外部 Agent 一起退役。）
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { AGENT_TOOLS, blockUnknownTool, bridgeTools } from "../src/tools.mjs";
import { CONFIRMING_CALL_TIMEOUT_MS, timeoutFor } from "../src/bridge-client.mjs";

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
  const socketPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\openresearch-bridge-test-${process.pid}-${randomUUID()}`
      : join(dir, "bridge.sock");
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

test("bridgeTools 给出面板 Agent 的 15 个工具，schema 与名字对得上", async () => {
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
    const badRuntime = join(dirname(bridge.runtimePath), "bad.runtime");
    writeFileSync(badRuntime, JSON.stringify({ socket: bridge.socketPath, token: "wrong" }));
    await assert.rejects(
      bridgeTools(badRuntime, "pi:1")
        .find((tool) => tool.name === "search_library")
        .execute("c", {}),
      /令牌不符/,
    );

    // 文件不存在：提示先开应用（设计 6.1：不挂起、不自己拉起应用）。
    const none = bridgeTools(join(dirname(bridge.runtimePath), "none.runtime"), "pi:1");
    await assert.rejects(
      none.find((tool) => tool.name === "search_library").execute("c", {}),
      /读不到工具桥的运行时文件/,
    );
  } finally {
    await bridge.close();
  }
});

test("白名单：面板 Agent 的 15 个工具放行（含联动 / 写），别的拦下并说明", async () => {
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

test("load_research_skill 只读随应用分发的技能包，越界直接拒绝", async () => {
  const skillRoot = mkdtempSync(join(tmpdir(), "ars-skill-test-"));
  writeFileSync(join(skillRoot, "deep-research.md"), "# Deep Research");
  try {
    const tools = bridgeTools(join(skillRoot, "none.runtime"), "pi:1", null, { skillRoot });
    const result = await tools
      .find((tool) => tool.name === "load_research_skill")
      .execute("skill-1", { skill_id: "deep-research", path: "deep-research.md" });
    assert.equal(result.content[0].text, "# Deep Research");
    assert.deepEqual(result.details, { chars: 15, truncated: false });

    await assert.rejects(
      tools
        .find((tool) => tool.name === "load_research_skill")
        .execute("skill-2", { skill_id: "deep-research", path: "../outside.md" }),
      /技能路径越界/,
    );
  } finally {
    rmSync(skillRoot, { recursive: true, force: true });
  }
});

// ---------- 外部检索的闸（三期 R5-A/A4） ----------

/** 假的 OpenAlex 应答（不出网）。 */
const OPENALEX_PAGE = {
  results: [
    {
      id: "https://openalex.org/W1",
      doi: "https://doi.org/10.1/example",
      display_name: "Attention Is All You Need",
      publication_year: 2017,
      authorships: [{ author: { display_name: "A. Vaswani" } }],
      cited_by_count: 3,
      best_oa_location: { pdf_url: null },
      abstract_inverted_index: null,
    },
  ],
};

/** 记下每次调用的假 fetch（只认 OpenAlex 的查询接口）。 */
function fakeOpenAlex(calls) {
  return async (url) => {
    calls.push(String(url));
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => OPENALEX_PAGE };
  };
}

test("search_academic 先过桥的闸：闸放行才真的去检索；闸带着会话 id、只传源和关键词", async () => {
  const bridge = await fakeBridge({
    respond: (request) =>
      request.tool === "external_search"
        ? {
            ok: true,
            granted: true,
            text: "已放行：本会话是「完全访问」档，联网检索不用逐次确认。",
          }
        : { ok: true, text: "不该调别的工具", truncated: false, chars: 7 },
  });
  try {
    const calls = [];
    const tool = bridgeTools(bridge.runtimePath, "pi:9", 9, {
      fetchImpl: fakeOpenAlex(calls),
    }).find((item) => item.name === "search_academic");
    const result = await tool.execute("call-gate-1", {
      source: "openalex",
      query: "attention",
      limit: 3,
    });
    // 桥只收到闸这一条请求：工具名、参数（只有源和关键词，不带 limit）、会话 id 都对。
    assert.deepEqual(
      bridge.received.map((request) => request.tool),
      ["external_search"],
    );
    assert.deepEqual(bridge.received[0].args, { source: "openalex", query: "attention" });
    assert.equal(bridge.received[0].session_id, 9);
    assert.equal(bridge.received[0].caller, "pi:9");
    // 放行之后才出网：查的是 OpenAlex 的接口，limit 也带上了。
    assert.equal(calls.length, 1);
    assert.equal(calls[0], "https://api.openalex.org/works?search=attention&per-page=3");
    assert.match(result.content[0].text, /OpenAlex 检索「attention」命中 1 条/);
    assert.match(result.content[0].text, /《Attention Is All You Need》/);
    assert.deepEqual(result.details, { source: "openalex", count: 1 });
  } finally {
    await bridge.close();
  }
});

test("闸没放行（读者没同意联网）：桥给的那句话原样当作结果交回模型，不出网", async () => {
  const denied = "读者没有同意这次联网检索（读者取消了这次提问）。不要再试联网检索。";
  const bridge = await fakeBridge({ respond: () => ({ ok: true, granted: false, text: denied }) });
  try {
    const calls = [];
    const tool = bridgeTools(bridge.runtimePath, "pi:9", 9, {
      fetchImpl: fakeOpenAlex(calls),
    }).find((item) => item.name === "search_academic");
    const result = await tool.execute("call-gate-2", { source: "arxiv", query: "attention" });
    assert.equal(result.content[0].text, denied);
    assert.equal(calls.length, 0, "没放行就不该出网");
    assert.deepEqual(result.details, { source: "arxiv", count: 0, granted: false });
  } finally {
    await bridge.close();
  }
});

test("应答里没有 granted 也算没放行（宁可不出网）；闸自己报错时 execute 抛错", async () => {
  const bridge = await fakeBridge({
    respond: (request) =>
      request.tool === "external_search" && request.args.source === "wiki"
        ? { ok: false, error: "不认识的检索源：wiki（arxiv / semanticscholar / openalex）" }
        : { ok: true, text: "一个老桥的普通应答，没有 granted 这一项" },
  });
  try {
    const calls = [];
    const tool = bridgeTools(bridge.runtimePath, "pi:9", 9, {
      fetchImpl: fakeOpenAlex(calls),
    }).find((item) => item.name === "search_academic");
    const result = await tool.execute("call-gate-3", { source: "openalex", query: "attention" });
    assert.equal(result.content[0].text, "一个老桥的普通应答，没有 granted 这一项");
    assert.equal(result.details.granted, false);
    await assert.rejects(
      tool.execute("call-gate-4", { source: "wiki", query: "attention" }),
      /不认识的检索源：wiki/,
    );
    assert.equal(calls.length, 0);
  } finally {
    await bridge.close();
  }
});

test("闸不是给模型调的：白名单里没有它，模型自己叫会被拦下；它按「可能要等读者」的时限调桥", async () => {
  assert.ok(!AGENT_TOOLS.includes("external_search"));
  const blocked = await blockUnknownTool({ toolCall: { name: "external_search" } });
  assert.equal(blocked.block, true);
  assert.equal(blocked.terminate, true);
  assert.equal(timeoutFor("external_search"), CONFIRMING_CALL_TIMEOUT_MS);
  assert.equal(timeoutFor("ask_user"), CONFIRMING_CALL_TIMEOUT_MS);
  assert.equal(timeoutFor("search_library"), 12_000);
});
