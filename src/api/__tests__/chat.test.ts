import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatOutcome, StreamEvent } from "../chat";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  // 只保留测试关心的形状：一个带 onmessage 的通道对象。
  Channel: class {
    onmessage: ((message: StreamEvent) => void) | undefined;
  },
}));

/** 最近一次调用里传给 Rust 的 Channel */
function lastChannel(): { onmessage?: (message: StreamEvent) => void } {
  const call = mocks.invoke.mock.calls[mocks.invoke.mock.calls.length - 1];
  const args = call?.[1] as Record<string, unknown>;
  return args.onEvent as { onmessage?: (message: StreamEvent) => void };
}

const outcome: ChatOutcome = { content: "完整回答", reasoning: "思考", finishReason: "stop" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.invoke.mockResolvedValue(outcome);
});

describe("chat API：历史与清空", () => {
  it("按文献 id 读历史、清空会话", async () => {
    const api = await import("../chat");

    await expect(api.listChatMessages(7)).resolves.toEqual(outcome as never);
    expect(mocks.invoke).toHaveBeenLastCalledWith("list_chat_messages", { paperId: 7 });

    await api.clearChat(7);
    expect(mocks.invoke).toHaveBeenLastCalledWith("clear_chat", { paperId: 7 });
  });
});

describe("chat API：发送与流式事件", () => {
  it("输入按 Rust 端参数名传过去，fullText 为 null 时原样传 null", async () => {
    const api = await import("../chat");

    await api.streamChat(
      {
        paperId: 7,
        userContent: "这段什么意思",
        pageNumber: 3,
        pageText: "页文本",
        fullText: null,
        quickAnswer: false,
      },
      { onDelta: vi.fn(), onReasoning: vi.fn() },
    );

    const args = mocks.invoke.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(mocks.invoke.mock.calls[0]?.[0]).toBe("send_chat_message");
    expect(args).toMatchObject({
      paperId: 7,
      userContent: "这段什么意思",
      pageNumber: 3,
      pageText: "页文本",
      fullText: null,
      quickAnswer: false,
    });
    expect(args.onEvent).toHaveProperty("onmessage", expect.any(Function));
  });

  it("「快速回答」开着时 quickAnswer 原样传给 Rust 端（T7.3）", async () => {
    const api = await import("../chat");

    await api.streamChat(
      {
        paperId: 7,
        userContent: "问",
        pageNumber: 1,
        pageText: "",
        fullText: null,
        quickAnswer: true,
      },
      { onDelta: vi.fn(), onReasoning: vi.fn() },
    );

    const args = mocks.invoke.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(args.quickAnswer).toBe(true);
  });

  it("正文增量进 onDelta，思考过程增量进 onReasoning，互不混入", async () => {
    const api = await import("../chat");
    const onDelta = vi.fn();
    const onReasoning = vi.fn();

    const pending = api.streamChat(
      {
        paperId: 7,
        userContent: "问",
        pageNumber: 1,
        pageText: "",
        fullText: "全文",
        quickAnswer: false,
      },
      { onDelta, onReasoning },
    );
    const channel = lastChannel();
    channel.onmessage?.({ type: "reasoning", content: "先想" });
    channel.onmessage?.({ type: "delta", content: "回答" });
    channel.onmessage?.({ type: "delta", content: "的前半" });
    channel.onmessage?.({ type: "reasoning", content: "一想" });
    channel.onmessage?.({ type: "done", finishReason: "stop" });

    expect(onDelta).toHaveBeenCalledTimes(2);
    expect(onDelta.mock.calls.map((call) => call[0])).toEqual(["回答", "的前半"]);
    expect(onReasoning).toHaveBeenCalledTimes(2);
    expect(onReasoning.mock.calls.map((call) => call[0])).toEqual(["先想", "一想"]);

    await expect(pending).resolves.toEqual(outcome);
  });

  it("命令失败时原样 reject（错误对象由上层转成给用户看的文字）", async () => {
    const api = await import("../chat");
    const error = { kind: "notConfigured", message: "尚未启用任何模型服务。", status: null };
    mocks.invoke.mockRejectedValue(error);

    await expect(
      api.streamChat(
        {
          paperId: 7,
          userContent: "问",
          pageNumber: 1,
          pageText: "",
          fullText: null,
          quickAnswer: false,
        },
        { onDelta: vi.fn(), onReasoning: vi.fn() },
      ),
    ).rejects.toEqual(error);
  });
});

describe("chat API：划选翻译", () => {
  it("只传选中文本；思考过程不会混进译文", async () => {
    const api = await import("../chat");
    const onDelta = vi.fn();
    const onReasoning = vi.fn();

    api.streamTranslation("attention is all you need", { onDelta, onReasoning });
    const channel = lastChannel();
    expect(mocks.invoke.mock.calls[0]?.[0]).toBe("translate_selection");
    expect(mocks.invoke.mock.calls[0]?.[1]).toMatchObject({
      text: "attention is all you need",
    });

    channel.onmessage?.({ type: "reasoning", content: "思考" });
    channel.onmessage?.({ type: "delta", content: "注意力就是你所需要的一切" });

    expect(onDelta.mock.calls.map((call) => call[0])).toEqual(["注意力就是你所需要的一切"]);
    expect(onReasoning.mock.calls.map((call) => call[0])).toEqual(["思考"]);
  });
});
