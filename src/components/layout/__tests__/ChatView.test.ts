import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import type { AgentBackendStatus } from "../../../api/agent";
import type { ChatMessageRecord, ChatSession } from "../../../api/chat";

const mocks = vi.hoisted(() => ({
  listChatSessions: vi.fn(),
  createChatSession: vi.fn(),
  renameChatSession: vi.fn(),
  deleteChatSession: vi.fn(),
  listChatMessages: vi.fn(),
  clearChat: vi.fn(),
  agentSend: vi.fn(),
  agentCancel: vi.fn(),
  agentBackendStatus: vi.fn(),
  listModelProviders: vi.fn(),
}));

vi.mock("../../../api/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/chat")>();
  return { ...actual, ...mocks };
});

vi.mock("../../../api/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/agent")>();
  return { ...actual, ...mocks };
});

vi.mock("../../../api/providers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/providers")>();
  return { ...actual, listModelProviders: mocks.listModelProviders };
});

enableAutoUnmount(afterEach);

/** store 是模块级单例：每个用例前取一份干净的实例。 */
async function fresh() {
  vi.resetModules();
  const store = await import("../../../ai/store");
  const { default: ChatView } = await import("../ChatView.vue");
  await import("../../../ai/MarkdownContent.vue");
  return { store, ChatView };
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
  createdAt: "2026-12-27 10:00:00",
  updatedAt: "2026-12-27 10:00:00",
  ...overrides,
});

const record = (id: number, role: "user" | "assistant", content: string): ChatMessageRecord => ({
  id,
  sessionId: 1,
  paperId: null,
  role,
  content,
  reasoning: "",
  toolCalls: "",
  createdAt: "2026-12-27 10:00:00",
});

async function mountView(notice?: { text: string; nonce: number }) {
  const { store, ChatView } = await fresh();
  await store.openConversation(null);
  const wrapper = mount(ChatView, {
    props: { notice: notice ?? null },
    attachTo: document.body,
  });
  // 等异步的 Markdown 渲染组件与状态读取收口。
  for (let i = 0; i < 20; i += 1) {
    await flushPromises();
  }
  return { wrapper, store };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listChatSessions.mockResolvedValue([session(1), session(2, { title: "第二条" })]);
  mocks.listChatMessages.mockResolvedValue([
    record(1, "user", "第一问"),
    record(2, "assistant", "第一答"),
  ]);
  mocks.createChatSession.mockResolvedValue(session(9, { title: "新会话" }));
  mocks.deleteChatSession.mockResolvedValue(undefined);
  mocks.renameChatSession.mockResolvedValue(undefined);
  mocks.agentBackendStatus.mockResolvedValue({
    state: "ready",
    failures: 0,
    pid: null,
    logPath: "",
  } satisfies AgentBackendStatus);
  mocks.listModelProviders.mockResolvedValue([
    { id: 1, name: "本地 Splash", model: "qwen-test", isActive: true },
  ]);
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("ChatView：整页聊天视图（R5-A/A1，owner 意见 1b/8/10a）", () => {
  it("头上有返回、当前会话名、作用域芯片与模型状态；消息流照常渲染", async () => {
    const { wrapper } = await mountView();
    expect(wrapper.find('[data-testid="chat-view"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="chat-sessions-toggle"]').text()).toContain("会话1");
    expect(wrapper.find('[data-testid="scope-chip"]').text()).toContain("软件级");
    expect(wrapper.find('[data-testid="chat-model-status"]').text()).toContain("qwen-test");
    const messages = wrapper.findAll('[data-testid^="chat-message-"]');
    expect(messages).toHaveLength(2);
    expect(wrapper.text()).toContain("第一问");
    // 输入框在（宽版），发送键行为与右栏共用同一份设置（sendKey.mode）。
    expect(wrapper.find('[data-testid="chat-input"]').classes()).toContain("wide");
    expect(wrapper.find('[data-testid="chat-input"]').attributes("placeholder")).toContain(
      "回车发送，Shift+回车换行",
    );
  });

  it("返回按钮向 App 发 exit（App 据此回到进来之前的视图）", async () => {
    const { wrapper } = await mountView();
    await wrapper.find('[data-testid="chat-back"]').trigger("click");
    expect(wrapper.emitted("exit")).toHaveLength(1);
  });

  it("会话菜单：点开列出上下文的会话，点一条在视图内切换；「+ 新会话」新建", async () => {
    const { wrapper, store } = await mountView();
    expect(wrapper.find('[data-testid="session-list"]').exists()).toBe(false);

    await wrapper.find('[data-testid="chat-sessions-toggle"]').trigger("click");
    const rows = wrapper.findAll('[data-testid="session-select"]');
    expect(rows).toHaveLength(2);
    expect(rows[1]?.text()).toContain("第二条");

    await rows[1].trigger("click");
    await flushPromises();
    // 菜单收起、切到了会话 2（store 里正在看的会话换了）。
    expect(wrapper.find('[data-testid="session-list"]').exists()).toBe(false);
    expect(store.chat.session?.id).toBe(2);
    expect(wrapper.find('[data-testid="chat-sessions-toggle"]').text()).toContain("第二条");

    // 新会话：菜单里也能建（聊天视图里右栏是藏着的，入口得有）。
    await wrapper.find('[data-testid="chat-sessions-toggle"]').trigger("click");
    await wrapper.find('[data-testid="session-new"]').trigger("click");
    await flushPromises();
    expect(mocks.createChatSession).toHaveBeenCalledTimes(1);
    expect(store.chat.session?.id).toBe(9);
  });

  it("首页带进来的导入结果：显示一次，能关掉；新的通知（nonce 变了）再显示", async () => {
    const { wrapper } = await mountView({ text: "目录「图神经网络」已建，导入 2 篇", nonce: 1 });
    expect(wrapper.find('[data-testid="chat-banner"]').text()).toContain("导入 2 篇");

    await wrapper.find('[data-testid="chat-banner-close"]').trigger("click");
    expect(wrapper.find('[data-testid="chat-banner"]').exists()).toBe(false);

    await wrapper.setProps({ notice: { text: "第二次的通知", nonce: 2 } });
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-banner"]').text()).toBe("第二次的通知");
  });

  it("错误 / 降级提示照常显示（与右栏面板同一份状态）", async () => {
    const { wrapper, store } = await mountView();
    store.chat.error = "发送失败：网络错误";
    store.chat.degradedNotice = "科研助手没能回答，这一轮改走备用通道。";
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-error"]').text()).toContain("网络错误");
    expect(wrapper.find('[data-testid="chat-degraded"]').text()).toContain("备用通道");

    await wrapper.find('[data-testid="chat-error-dismiss"]').trigger("click");
    expect(wrapper.find('[data-testid="chat-error"]').exists()).toBe(false);
  });

  it("没有会话内容时给出引导（工作台 / 文献两种话术）", async () => {
    mocks.listChatMessages.mockResolvedValue([]);
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    const { wrapper, store } = await mountView();
    expect(wrapper.find('[data-testid="chat-empty"]').text()).toContain("工作台会话");

    // 文献会话（开着文献的上下文）：话术换成文献的。
    const paperSession = session(3, {
      kind: "paper",
      paperId: 7,
      scope: "document",
      title: "文献会话",
    });
    mocks.listChatSessions.mockResolvedValue([paperSession]);
    await store.openConversation(7);
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-empty"]').text()).toContain("就这篇文献提问");
  });
});
