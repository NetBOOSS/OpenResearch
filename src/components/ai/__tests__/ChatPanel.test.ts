import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import type { ChatMessageRecord, ChatOutcome, StreamHandlers } from "../../../api/chat";

const mocks = vi.hoisted(() => ({
  listChatMessages: vi.fn(),
  clearChat: vi.fn(),
  streamChat: vi.fn(),
  streamTranslation: vi.fn(),
}));

vi.mock("../../../api/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/chat")>();
  return { ...actual, ...mocks };
});

enableAutoUnmount(afterEach);

/** 回答是经异步加载的 Markdown 组件渲染的：等所有回答都渲染出来（没有回答时等一轮即可）。 */
async function settle(wrapper?: VueWrapper) {
  const tick = () =>
    vi.isFakeTimers()
      ? vi.advanceTimersByTimeAsync(5)
      : new Promise((resolve) => setTimeout(resolve, 5));
  for (let round = 0; round < 200; round += 1) {
    await tick();
    await flushPromises();
    if (!wrapper) {
      return;
    }
    const pending = wrapper
      .findAll('[data-testid="chat-message-assistant"]')
      .some((bubble) => !bubble.find(".md").exists());
    if (!pending) {
      return;
    }
  }
}

/** store 是模块级单例：每个用例前取一份干净的实例。 */
async function fresh() {
  vi.resetModules();
  const store = await import("../../../ai/store");
  const { default: ChatPanel } = await import("../ChatPanel.vue");
  // 先把异步的 Markdown 组件加载好（真实计时器下），用例里开假计时器也不会卡住它。
  await import("../../../ai/MarkdownContent.vue");
  return { store, ChatPanel };
}

/** 输入框里的文字。 */
function inputValue(wrapper: VueWrapper): string {
  return (wrapper.find('[data-testid="chat-input"]').element as HTMLTextAreaElement).value;
}

async function mountPanel() {
  const { store, ChatPanel } = await fresh();
  const wrapper = mount(ChatPanel, { props: { paperId: 7 }, attachTo: document.body });
  await settle(wrapper);
  return { wrapper, store };
}

const record = (
  id: number,
  role: "user" | "assistant",
  content: string,
  reasoning = "",
): ChatMessageRecord => ({
  id,
  paperId: 7,
  sessionId: "default",
  role,
  content,
  reasoning,
  createdAt: "2026-12-25 10:00:00",
});

const answer = (content: string, reasoning = ""): ChatOutcome => ({
  content,
  reasoning,
  finishReason: "stop",
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listChatMessages.mockResolvedValue([]);
  mocks.clearChat.mockResolvedValue(undefined);
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("ChatPanel：历史与空状态（T6.3）", () => {
  it("没有对话时显示引导；绑定文献后读出历史", async () => {
    mocks.listChatMessages.mockResolvedValue([]);
    const { wrapper } = await mountPanel();
    expect(wrapper.find('[data-testid="chat-empty"]').exists()).toBe(true);
    expect(mocks.listChatMessages).toHaveBeenCalledWith(7);

    mocks.listChatMessages.mockResolvedValue([
      record(1, "user", "这篇文章的贡献是什么？"),
      record(2, "assistant", "贡献有三点：", "先看摘要"),
    ]);
    const second = await mountPanel();
    const messages = second.wrapper.findAll('[data-testid^="chat-message-"]');
    expect(messages).toHaveLength(2);
    expect(second.wrapper.text()).toContain("这篇文章的贡献是什么？");
    // 异步加载的 Markdown 渲染组件就位后正文才出现。
    await settle(second.wrapper);
    expect(second.wrapper.find('[data-testid="chat-message-assistant"] .md').text()).toBe(
      "贡献有三点：",
    );
    expect(second.wrapper.find('[data-testid="chat-empty"]').exists()).toBe(false);
  });

  it("读者的提问按纯文本显示，不当 Markdown 渲染", async () => {
    mocks.listChatMessages.mockResolvedValue([record(1, "user", "**不是粗体** <b>x</b>")]);
    const { wrapper } = await mountPanel();
    const bubble = wrapper.find('[data-testid="chat-message-user"]');
    expect(bubble.find(".user-text").exists()).toBe(true);
    expect(bubble.find("strong").exists()).toBe(false);
    expect(bubble.find("b").exists()).toBe(false);
    expect(bubble.text()).toContain("**不是粗体** <b>x</b>");
  });
});

describe("ChatPanel：思考过程与正文分开（T6.6）", () => {
  it("思考过程默认折叠、点开可见，且不出现在正文里", async () => {
    mocks.listChatMessages.mockResolvedValue([
      record(1, "assistant", "答案是 $x^2$。", "先想一下平方的定义"),
    ]);
    const { wrapper } = await mountPanel();

    const bubble = wrapper.find('[data-testid="chat-message-assistant"]');
    const body = bubble.find(".md");
    expect(body.text()).toContain("答案是");
    expect(body.text()).not.toContain("先想一下");
    expect(bubble.find('[data-testid="reasoning-body"]').exists()).toBe(false);

    await bubble.find('[data-testid="reasoning-toggle"]').trigger("click");
    expect(bubble.find('[data-testid="reasoning-body"]').text()).toBe("先想一下平方的定义");
    // 公式已展开（不是源码）
    expect(bubble.find(".katex").exists()).toBe(true);
  });
});

describe("ChatPanel：发送与流式回答（T6.3）", () => {
  it("输入后按 Enter 发送；回答逐字出现；完成后撤掉生成中提示", async () => {
    let resolve!: (outcome: ChatOutcome) => void;
    mocks.streamChat.mockImplementation(() => new Promise<ChatOutcome>((r) => (resolve = r)));
    const { wrapper } = await mountPanel();

    await wrapper.find('[data-testid="chat-input"]').setValue("这一节讲了什么？");
    await wrapper.find('[data-testid="chat-input"]').trigger("keydown", { key: "Enter" });
    await settle(wrapper);

    expect(mocks.streamChat).toHaveBeenCalledTimes(1);
    expect(inputValue(wrapper)).toBe("");
    expect(wrapper.find('[data-testid="chat-message-user"]').text()).toContain("这一节讲了什么？");
    expect(wrapper.find('[data-testid="chat-waiting"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="chat-send"]').attributes("disabled")).toBeDefined();

    const handlers = mocks.streamChat.mock.calls[0]?.[1] as StreamHandlers;
    handlers.onDelta("讲了");
    handlers.onDelta("自注意力");
    // 流式增量在 store 里攒 80ms 才刷一次到界面上。
    await new Promise((resolveWait) => setTimeout(resolveWait, 160));
    await settle(wrapper);
    expect(wrapper.find('[data-testid="chat-message-assistant"] .md').text()).toContain(
      "讲了自注意力",
    );
    expect(wrapper.find('[data-testid="chat-waiting"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="chat-generating"]').exists()).toBe(true);

    resolve(answer("讲了自注意力机制。"));
    await settle(wrapper);
    expect(wrapper.find('[data-testid="chat-message-assistant"] .md').text()).toBe(
      "讲了自注意力机制。",
    );
    expect(wrapper.find('[data-testid="chat-generating"]').exists()).toBe(false);
    // 回答结束后可以接着发下一条（输入框空着时按钮自然是禁用的）。
    expect(wrapper.find('[data-testid="chat-send"]').text()).toBe("发送");
    await wrapper.find('[data-testid="chat-input"]').setValue("再问一个");
    expect(wrapper.find('[data-testid="chat-send"]').attributes("disabled")).toBeUndefined();
  });

  it("Shift+Enter 换行不发送；输入法组字时的 Enter 不发送", async () => {
    const { wrapper } = await mountPanel();
    const input = wrapper.find('[data-testid="chat-input"]');
    await input.setValue("第一行");
    await input.trigger("keydown", { key: "Enter", shiftKey: true });
    await input.trigger("keydown", { key: "Enter", isComposing: true });
    await flushPromises();
    expect(mocks.streamChat).not.toHaveBeenCalled();
    expect(inputValue(wrapper)).toBe("第一行");

    await wrapper.find('[data-testid="chat-form"]').trigger("submit");
    await flushPromises();
    expect(mocks.streamChat).toHaveBeenCalledTimes(1);
  });

  it("发送失败：显示原因，问题回到输入框", async () => {
    mocks.streamChat.mockRejectedValue({ kind: "network", message: "连接被拒绝。" });
    const { wrapper } = await mountPanel();
    await wrapper.find('[data-testid="chat-input"]').setValue("这段什么意思");
    await wrapper.find('[data-testid="chat-form"]').trigger("submit");
    await flushPromises();

    expect(wrapper.find('[data-testid="chat-error"]').text()).toContain("网络错误：连接被拒绝。");
    expect(inputValue(wrapper)).toBe("这段什么意思");
    expect(wrapper.find('[data-testid="chat-message-user"]').exists()).toBe(false);

    await wrapper.find('[data-testid="chat-error-dismiss"]').trigger("click");
    expect(wrapper.find('[data-testid="chat-error"]').exists()).toBe(false);
  });

  it("「补充全文」是开关：点亮后下一条消息带全文，发完自动熄灭", async () => {
    mocks.streamChat.mockResolvedValue(answer("答"));
    const { wrapper } = await mountPanel();
    const attach = wrapper.find('[data-testid="chat-attach-fulltext"]');
    expect(attach.attributes("aria-pressed")).toBe("false");

    await attach.trigger("click");
    expect(attach.attributes("aria-pressed")).toBe("true");
    await wrapper.find('[data-testid="chat-input"]').setValue("前文的方法有什么问题？");
    await wrapper.find('[data-testid="chat-form"]').trigger("submit");
    await flushPromises();
    expect(attach.attributes("aria-pressed")).toBe("false");
  });
});

describe("ChatPanel：快速回答（T7.3）", () => {
  /** 第 index 次对话请求带没带「快速回答」。 */
  function quickAnswerOf(index: number): unknown {
    return (mocks.streamChat.mock.calls[index]?.[0] as Record<string, unknown>).quickAnswer;
  }

  it("默认关；旁边常驻「更快但可能更浅」；点一下开、再点关，请求跟着带不带 quickAnswer", async () => {
    mocks.streamChat.mockResolvedValue(answer("答"));
    const { wrapper } = await mountPanel();
    const toggle = wrapper.find('[data-testid="chat-quick-answer"]');
    expect(toggle.attributes("aria-pressed")).toBe("false");
    expect(toggle.text()).toBe("快速回答");
    expect(wrapper.find('[data-testid="chat-quick-answer-note"]').text()).toBe("更快但可能更浅");
    expect(wrapper.find('[data-testid="chat-quick-answer-ignored"]').exists()).toBe(false);

    await wrapper.find('[data-testid="chat-input"]').setValue("第一问");
    await wrapper.find('[data-testid="chat-form"]').trigger("submit");
    await flushPromises();
    expect(quickAnswerOf(0)).toBe(false);

    await toggle.trigger("click");
    expect(toggle.attributes("aria-pressed")).toBe("true");
    expect(toggle.classes()).toContain("active");
    await wrapper.find('[data-testid="chat-input"]').setValue("第二问");
    await wrapper.find('[data-testid="chat-form"]').trigger("submit");
    await flushPromises();
    expect(quickAnswerOf(1)).toBe(true);
    // 和「补充全文」不同：这是个模式开关，发完不熄灭。
    expect(toggle.attributes("aria-pressed")).toBe("true");

    await toggle.trigger("click");
    expect(toggle.attributes("aria-pressed")).toBe("false");
  });

  it("开着快速回答、回答却仍然先思考了：给出提示；关掉开关提示消失", async () => {
    mocks.streamChat.mockResolvedValue(answer("答", "想了想"));
    const { wrapper } = await mountPanel();
    await wrapper.find('[data-testid="chat-quick-answer"]').trigger("click");
    await wrapper.find('[data-testid="chat-input"]').setValue("问");
    await wrapper.find('[data-testid="chat-form"]').trigger("submit");
    await settle(wrapper);

    const hint = wrapper.find('[data-testid="chat-quick-answer-ignored"]');
    expect(hint.exists()).toBe(true);
    expect(hint.text()).toContain("仍然先思考");

    await wrapper.find('[data-testid="chat-quick-answer"]').trigger("click");
    expect(wrapper.find('[data-testid="chat-quick-answer-ignored"]').exists()).toBe(false);
  });
});

describe("ChatPanel：面板收起再展开", () => {
  it("重新挂载时还是同一篇文献就沿用现有会话，不重新读历史", async () => {
    mocks.listChatMessages.mockResolvedValue([record(1, "user", "旧消息")]);
    const { wrapper, store } = await mountPanel();
    expect(mocks.listChatMessages).toHaveBeenCalledTimes(1);
    store.chat.draft = "没发出去的草稿";

    wrapper.unmount();
    const { default: Again } = await import("../ChatPanel.vue");
    const again = mount(Again, { props: { paperId: 7 } });
    await settle(again);
    expect(mocks.listChatMessages).toHaveBeenCalledTimes(1);
    expect(inputValue(again)).toBe("没发出去的草稿");

    // 换了一篇文献才重新绑定。
    again.unmount();
    mocks.listChatMessages.mockResolvedValue([]);
    const other = mount(Again, { props: { paperId: 8 } });
    await settle(other);
    expect(mocks.listChatMessages).toHaveBeenLastCalledWith(8);
    expect(inputValue(other)).toBe("");
  });
});
