import readline from "node:readline";

const kind = process.argv[2] ?? "Answer";
const failureMessage = process.argv[3] ?? "401 Unauthorized";

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const bookkeeping = () => {
  send({ type: "pi", event: { type: "agent_start" } });
  send({ type: "pi", event: { type: "turn_start" } });
};

const delta = () =>
  send({ type: "pi", event: { type: "message_update", inner: "text_delta", delta: "半句" } });

const done = (id, stop, extra = {}) =>
  send({
    type: "turn_done",
    id,
    stop,
    content: stop === "error" ? "" : "半句",
    contextTokens: 12,
    baselineMessageCount: 2,
    ...extra,
  });

const answer = (id) => {
  bookkeeping();
  send({ type: "pi", event: { type: "message_update", inner: "thinking_delta", delta: "想一想" } });
  send({ type: "pi", event: { type: "message_update", inner: "text_start" } });
  delta();
  send({
    type: "pi",
    event: {
      type: "message_end",
      stopReason: "stop",
      model: "stub-model",
      usage: { input: 10, output: 2 },
    },
  });
  send({ type: "pi", event: { type: "turn_end", stopReason: "stop", model: "stub-model" } });
  done(id, "stop");
};

const failure = (id, message) => {
  send({
    type: "pi",
    event: { type: "message_end", stopReason: "error", errorMessage: message },
  });
  done(id, "error", { error: message });
};

const sleep = (milliseconds) =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });

async function handleLine(line) {
  if (line.includes('"type":"shutdown"')) {
    process.exit(0);
  }
  if (!line.includes('"type":"turn"')) {
    return;
  }
  const request = JSON.parse(line);
  const id = request.id;
  switch (kind) {
    case "Silent":
      bookkeeping();
      await sleep(60_000);
      return;
    case "Cancellable":
      delta();
      awaitingCancel = id;
      return;
    case "Dying":
      delta();
      process.exit(0);
    case "Stubborn":
      delta();
      await sleep(60_000);
      return;
    case "Compacting":
      send({ type: "compacting", on: true });
      await sleep(600);
      send({ type: "compacting", on: false });
      send({ type: "compaction", summary: "机器摘要", coveredCount: 2 });
      delta();
      done(id, "stop");
      return;
    case "Tooling":
    case "SlowTool": {
      bookkeeping();
      const slow = kind === "SlowTool";
      send({
        type: "pi",
        event: {
          type: "tool_execution_start",
          toolCallId: slow ? "tc_slow" : "tc_1",
          toolName: slow ? "ask_user" : "search_library",
          args: slow ? { question: "检索方向用哪个？" } : { query: "注意力", limit: 5 },
        },
      });
      if (slow) {
        await sleep(900);
      }
      send({
        type: "pi",
        event: {
          type: "tool_execution_end",
          toolCallId: slow ? "tc_slow" : "tc_1",
          toolName: slow ? "ask_user" : "search_library",
          isError: false,
          durationMs: slow ? 910 : 40,
          headline: slow ? "读者的回答：用 Transformer" : "检索「注意力」命中 1 篇：",
          excerpt: slow
            ? "读者的回答：用 Transformer"
            : "检索「注意力」命中 1 篇：\n1. 《Deep Residual Learning for Image Recognition》（id=2，第 5 页笔记）：残差连接和「注意力」的对比",
        },
      });
      send({ type: "pi", event: { type: "message_update", inner: "text_start" } });
      delta();
      send({
        type: "pi",
        event: {
          type: "message_end",
          stopReason: "stop",
          model: "stub-model",
          usage: { input: 10, output: 2 },
        },
      });
      send({ type: "pi", event: { type: "turn_end", stopReason: "stop", model: "stub-model" } });
      done(id, "stop");
      return;
    }
    case "Failing":
      failure(id, failureMessage);
      return;
    case "ImageBlind": {
      const hasImages =
        (request.images ?? []).length > 0 ||
        (request.messages ?? []).some((message) => (message.images ?? []).length > 0);
      if (hasImages) {
        failure(id, "image content is not supported by this model");
      } else {
        answer(id);
      }
      return;
    }
    default:
      answer(id);
  }
}

let awaitingCancel = null;
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (awaitingCancel !== null) {
    const id = awaitingCancel;
    awaitingCancel = null;
    done(id, "aborted");
    return;
  }
  void handleLine(line);
});

send({
  type: "ready",
  pid: 1,
  versions: {
    node: "stub",
    platform: process.platform,
    environment: process.env.PAPER_READER_TEST_LEAK === "1" ? "leaked" : "clean",
  },
});
