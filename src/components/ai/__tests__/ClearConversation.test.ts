import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import type { ChatMessageRecord, ChatSession } from "../../../api/chat";

const mocks = vi.hoisted(() => ({
  listChatSessions: vi.fn(),
  createChatSession: vi.fn(),
  renameChatSession: vi.fn(),
  deleteChatSession: vi.fn(),
  listChatMessages: vi.fn(),
  clearChat: vi.fn(),
}));

vi.mock("../../../api/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/chat")>();
  return { ...actual, ...mocks };
});

enableAutoUnmount(afterEach);

/** store 是模块级单例：每个用例前取一份干净的实例。 */
async function fresh() {
  vi.resetModules();
  const store = await import("../../../ai/store");
  const { default: ClearConversation } = await import("../ClearConversation.vue");
  return { store, ClearConversation };
}

const session = (id: number, overrides: Partial<ChatSession> = {}): ChatSession => ({
  id,
  paperId: null,
  kind: "workspace",
  title: `会话${id}`,
  backend: "auto",
  agentSessionId: "",
  scope: "software",
  collectionId: null,
  createdAt: "2026-12-28 10:00:00",
  updatedAt: "2026-12-28 10:00:00",
  ...overrides,
});

/** sessions 为空 = 还没有会话；history 是正在看的那个会话已有的对话。 */
async function mountButton(
  sessions: ChatSession[] = [session(1)],
  history: ChatMessageRecord[] = [],
) {
  const { store, ClearConversation } = await fresh();
  mocks.listChatSessions.mockResolvedValue(sessions);
  mocks.listChatMessages.mockResolvedValue(history);
  await store.openConversation(null);
  const wrapper = mount(ClearConversation, { attachTo: document.body });
  await flushPromises();
  return { wrapper, store };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.clearChat.mockResolvedValue(undefined);
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("ClearConversation：清空当前对话（R5-C 交接，owner 意见 13；语义沿用 R1/T2）", () => {
  it("还没有会话：灰着，点不开", async () => {
    const { wrapper } = await mountButton([]);
    const button = wrapper.find('[data-testid="chat-clear"]');
    expect(button.attributes("disabled")).toBeDefined();
    await button.trigger("click");
    expect(wrapper.find('[data-testid="confirm-dialog"]').exists()).toBe(false);
    expect(mocks.clearChat).not.toHaveBeenCalled();
  });

  it("点了先二次确认（带会话名，写明会话本身保留）；确认后清空这个会话的对话", async () => {
    const { wrapper, store } = await mountButton(
      [session(4, { title: "图神经网络综述" })],
      [
        {
          id: 1,
          sessionId: 4,
          paperId: null,
          role: "user",
          content: "第一问",
          reasoning: "",
          toolCalls: "",
          createdAt: "2026-12-28 10:00:00",
        },
        {
          id: 2,
          sessionId: 4,
          paperId: null,
          role: "assistant",
          content: "第一答",
          reasoning: "",
          toolCalls: "",
          createdAt: "2026-12-28 10:00:05",
        },
      ],
    );
    expect(store.chat.messages).toHaveLength(2);
    const button = wrapper.find('[data-testid="chat-clear"]');
    expect(button.attributes("disabled")).toBeUndefined();
    expect(button.attributes("title")).toBe("清空当前对话");

    await button.trigger("click");
    const dialog = wrapper.find('[data-testid="confirm-dialog"]');
    expect(dialog.exists()).toBe(true);
    expect(dialog.text()).toContain("清空这个会话的对话历史");
    expect(dialog.text()).toContain("将删除「图神经网络综述」的全部对话历史");
    expect(dialog.text()).toContain("会话本身保留");
    expect(mocks.clearChat).not.toHaveBeenCalled();
    expect(store.chat.messages).toHaveLength(2);

    await dialog.find('[data-testid="confirm-ok"]').trigger("click");
    await flushPromises();
    expect(mocks.clearChat).toHaveBeenCalledTimes(1);
    expect(mocks.clearChat).toHaveBeenCalledWith(4);
    expect(store.chat.messages).toHaveLength(0);
    // 会话本身还在，确认框收起。
    expect(store.chat.session?.id).toBe(4);
    expect(wrapper.find('[data-testid="confirm-dialog"]').exists()).toBe(false);
  });

  it("取消：什么都不动", async () => {
    const { wrapper } = await mountButton();
    await wrapper.find('[data-testid="chat-clear"]').trigger("click");
    await wrapper.find('[data-testid="confirm-cancel"]').trigger("click");
    await flushPromises();
    expect(mocks.clearChat).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="confirm-dialog"]').exists()).toBe(false);
  });

  it("这一轮正在回答：灰着，点不开", async () => {
    const { wrapper, store } = await mountButton();
    store.chat.sending = true;
    await flushPromises();
    const button = wrapper.find('[data-testid="chat-clear"]');
    expect(button.attributes("disabled")).toBeDefined();
    await button.trigger("click");
    expect(wrapper.find('[data-testid="confirm-dialog"]').exists()).toBe(false);

    store.chat.sending = false;
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-clear"]').attributes("disabled")).toBeUndefined();
  });

  it("别的会话在回答（这一轮不在当前会话）：当前会话照常能清", async () => {
    const { wrapper, store } = await mountButton([session(1), session(2)]);
    store.chat.turnSessionId = 2;
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-clear"]').attributes("disabled")).toBeUndefined();
  });
});
