// 三期 R5-A/A3：带图的一轮真的发到 OpenAI 兼容端点时长什么样。
// 本地起一个假的 /v1/chat/completions，把请求体记下来，再回一帧正文——走的是真的
// pi-agent-core + pi-ai（openai-completions），不是替身。不联网。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

import { runTurn } from "../src/pi-agent.mjs";

const FRAME = 'data: {"choices":[{"delta":{"content":"看到了"},"finish_reason":null}]}\n\n';
const STOP = 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n';

/**
 * 起一个假上游。`reply(request, nth)` 拿到刚收到的请求体，决定怎么回（默认回一帧正文）；
 * 每个请求体按顺序记进 `requests`。返回 `{ baseUrl, requests, close }`。
 */
function fakeUpstream(reply = () => ({ status: 200, body: `${FRAME}${STOP}data: [DONE]\n\n` })) {
  const requests = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const parsed = JSON.parse(body);
      requests.push(parsed);
      const { status, body: payload } = reply(parsed, requests.length);
      response.writeHead(status, {
        "Content-Type": status === 200 ? "text/event-stream" : "application/json",
        Connection: "close",
      });
      response.end(payload);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        requests,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

const history = () => [
  {
    role: "user",
    content: "上一张图",
    images: [{ mimeType: "image/png", data: "QUJD" }],
  },
  { role: "assistant", content: "看到了" },
];

/** 请求里有没有图片块（user 消息的 content 数组里出现 image_url）。 */
const hasImage = (request) => JSON.stringify(request.messages ?? []).includes('"image_url"');

test("带图的一轮：请求里的 user 消息是 content 数组（text + image_url 的 data URL），本轮的图排在文字后面", async () => {
  const upstream = await fakeUpstream();
  try {
    const events = [];
    const done = await runTurn(
      {
        provider: { baseUrl: upstream.baseUrl, model: "fake-vision", apiKey: "not-needed" },
        systemPrompt: "sys",
        messages: history(),
        text: "这张图呢",
        images: [
          { mimeType: "image/jpeg", data: "/9j/2Q==" },
          { mimeType: "image/png", data: "QUJD" },
        ],
      },
      (event) => events.push(event),
      null,
    );
    assert.equal(done.stop, "stop", JSON.stringify(done));
    assert.equal(done.content, "看到了");
    assert.equal(upstream.requests.length, 1);

    const request = upstream.requests[0];
    assert.equal(request.model, "fake-vision");
    assert.equal(request.messages[0].role, "system");
    assert.equal(request.messages[0].content, "sys");
    // 历史里带图的提问：图片还在（模型在后面的轮次里还看得到）。
    assert.deepEqual(request.messages[1], {
      role: "user",
      content: [
        { type: "text", text: "上一张图" },
        { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
      ],
    });
    assert.deepEqual(request.messages[2], {
      role: "assistant",
      content: "看到了",
    });
    // 本轮：文字在前、图片在后；多图的顺序与张数不变；base64 原样放进 data URL。
    assert.deepEqual(request.messages[3], {
      role: "user",
      content: [
        { type: "text", text: "这张图呢" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,/9j/2Q==" } },
        { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
      ],
    });
  } finally {
    await upstream.close();
  }
});

test("不带图的轮次照旧：历史消息是字符串 content，本轮消息是只有一个文字块的数组（pi 的 Agent.prompt 一直这么拼）", async () => {
  const upstream = await fakeUpstream();
  try {
    await runTurn(
      {
        provider: { baseUrl: upstream.baseUrl, model: "fake", apiKey: "not-needed" },
        systemPrompt: "sys",
        messages: [{ role: "user", content: "问" }],
        text: "再问",
        images: [],
      },
      () => {},
      null,
    );
    const messages = upstream.requests[0].messages;
    assert.deepEqual(
      messages.map((message) => message.content),
      ["sys", "问", [{ type: "text", text: "再问" }]],
    );
    // 整个请求体里没有图片。
    assert.equal(upstream.requests.some(hasImage), false);
  } finally {
    await upstream.close();
  }
});

test("服务商说不支持图片：turn_done 是 stop=error，带回来的原因里有服务商的原话（主应用据此去掉图重问）", async () => {
  // 像真的不支持图片的服务端：只有请求里真的带了图片才回 400（没带图的请求照常回正文）。
  const upstream = await fakeUpstream((request) =>
    hasImage(request)
      ? {
          status: 400,
          body: JSON.stringify({
            error: {
              message: "image content is not supported by this model",
              type: "invalid_request_error",
            },
          }),
        }
      : { status: 200, body: `${FRAME}${STOP}data: [DONE]\n\n` },
  );
  try {
    const turn = {
      provider: { baseUrl: upstream.baseUrl, model: "fake-text-only", apiKey: "not-needed" },
      systemPrompt: "sys",
      messages: [],
      text: "看图",
    };
    const rejected = await runTurn(
      { ...turn, images: [{ mimeType: "image/png", data: "QUJD" }] },
      () => {},
      null,
    );
    assert.equal(rejected.stop, "error", JSON.stringify(rejected));
    assert.match(rejected.error, /image/i);
    assert.match(rejected.error, /not supported/);
    // 请求确实带着图发出去过；一个字都没有产出；pi-ai 没有重试（4xx 不重试）。
    assert.equal(upstream.requests.length, 1);
    assert.ok(hasImage(upstream.requests[0]));
    assert.equal(rejected.content, "");

    // 主应用去掉图重问的同一句话：这次服务商照常回答。
    const answered = await runTurn(turn, () => {}, null);
    assert.equal(answered.stop, "stop", JSON.stringify(answered));
    assert.equal(answered.content, "看到了");
    assert.equal(hasImage(upstream.requests[1]), false);
  } finally {
    await upstream.close();
  }
});
