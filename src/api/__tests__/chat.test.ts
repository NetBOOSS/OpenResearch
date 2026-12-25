import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatOutcome, ChatSession, StreamEvent } from "../chat";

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

const session = (id: number, overrides: Partial<ChatSession> = {}): ChatSession => ({
  id,
  paperId: 7,
  kind: "paper",
  title: "历史会话",
  backend: "auto",
  agentSessionId: "",
  createdAt: "2026-12-25 10:00:00",
  updatedAt: "2026-12-25 10:00:00",
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.invoke.mockResolvedValue(outcome);
});

describe("chat API：会话", () => {
  it("会话列表按上下文筛：给了文献传 paperId，没开文献传 null", async () => {
    const api = await import("../chat");
    mocks.invoke.mockResolvedValue([session(1)]);

    await expect(api.listChatSessions(7)).resolves.toEqual([session(1)]);
    expect(mocks.invoke).toHaveBeenLastCalledWith("list_chat_sessions", { paperId: 7 });

    await api.listChatSessions(null);
    expect(mocks.invoke).toHaveBeenLastCalledWith("list_chat_sessions", { paperId: null });
  });

  it("新建会话：类型、文献、回答方式按 Rust 端参数名传过去", async () => {
    const api = await import("../chat");

    await api.createChatSession({ kind: "workspace", paperId: null, backend: "direct" });
    expect(mocks.invoke).toHaveBeenLastCalledWith("create_chat_session", {
      kind: "workspace",
      paperId: null,
      backend: "direct",
    });
  });

  it("重命名、删除、改回答方式、读历史、清空都按会话 id 调命令", async () => {
    const api = await import("../chat");

    await api.renameChatSession(3, "方法对比");
    expect(mocks.invoke).toHaveBeenLastCalledWith("rename_chat_session", {
      sessionId: 3,
      title: "方法对比",
    });

    await api.deleteChatSession(3);
    expect(mocks.invoke).toHaveBeenLastCalledWith("delete_chat_session", { sessionId: 3 });

    await api.setChatSessionBackend(3, "direct");
    expect(mocks.invoke).toHaveBeenLastCalledWith("set_chat_session_backend", {
      sessionId: 3,
      backend: "direct",
    });

    await expect(api.listChatMessages(3)).resolves.toEqual(outcome as never);
    expect(mocks.invoke).toHaveBeenLastCalledWith("list_chat_messages", { sessionId: 3 });

    await api.clearChat(3);
    expect(mocks.invoke).toHaveBeenLastCalledWith("clear_chat", { sessionId: 3 });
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
