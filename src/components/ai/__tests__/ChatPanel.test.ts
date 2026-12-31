import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { readFileSync } from "node:fs";
import type { AgentBackendStatus, AgentEvent, TurnOutcome } from "../../../api/agent";
import type { ChatMessageRecord, ChatSession } from "../../../api/chat";
import { parseRules } from "../../../testUtils/cssRules";

const mocks = vi.hoisted(() => ({
  listChatSessions: vi.fn(),
  createChatSession: vi.fn(),
  renameChatSession: vi.fn(),
  deleteChatSession: vi.fn(),
  listChatMessages: vi.fn(),
  clearChat: vi.fn(),
  streamTranslation: vi.fn(),
  agentSend: vi.fn(),
  agentCancel: vi.fn(),
  agentBackendStatus: vi.fn(),
  listResearchSkills: vi.fn(),
}));

vi.mock("../../../api/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/chat")>();
  return { ...actual, ...mocks };
});

vi.mock("../../../api/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/agent")>();
  return { ...actual, ...mocks };
});

/** 往最近一轮里送一条事件（Rust 端经 Channel 推过来的）。 */
function emit(event: AgentEvent) {
  const call = mocks.agentSend.mock.calls[mocks.agentSend.mock.calls.length - 1];
  (call?.[1] as (event: AgentEvent) => void)(event);
}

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
  // 面板只管呈现：绑定上下文、打开会话由 AiPanel 经 store 做，这里直接调。
  await store.openConversation(7);
  const wrapper = mount(ChatPanel, { attachTo: document.body });
  await settle(wrapper);
  return { wrapper, store };
}

/** 文献 7 的一个文献会话（列表里排在最前的那个是会话 1）。 */
const session = (id: number, overrides: Partial<ChatSession> = {}): ChatSession => ({
  id,
  paperId: 7,
  kind: "paper",
  title: `会话${id}`,
  backend: "auto",
  agentSessionId: "",
  scope: "document" as const,
  collectionId: null,
  createdAt: "2026-12-25 10:00:00",
  updatedAt: "2026-12-25 10:00:00",
  ...overrides,
});

const record = (
  id: number,
  role: "user" | "assistant",
  content: string,
  reasoning = "",
): ChatMessageRecord => ({
  id,
  sessionId: 1,
  paperId: 7,
  role,
  content,
  reasoning,
  toolCalls: "",
  createdAt: "2026-12-25 10:00:00",
});

/** 一轮的权威结果（命令的返回值）。 */
const answer = (content: string, reasoning = ""): TurnOutcome => ({
  stop: "stop",
  content,
  reasoning,
  model: "test-model",
  backend: "pi",
  degraded: false,
  usage: null,
  error: null,
});

const sidecar = (state: AgentBackendStatus["state"]): AgentBackendStatus => ({
  state,
  failures: 0,
  pid: null,
  logPath: "",
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listChatSessions.mockResolvedValue([session(1)]);
  mocks.listChatMessages.mockResolvedValue([]);
  mocks.createChatSession.mockResolvedValue(session(9, { title: "新会话" }));
  mocks.clearChat.mockResolvedValue(undefined);
  mocks.agentCancel.mockResolvedValue(true);
  mocks.agentBackendStatus.mockResolvedValue(sidecar("ready"));
  mocks.listResearchSkills.mockResolvedValue([]);
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("ChatPanel：历史与空状态（T6.3，二期 C）", () => {
  it("没有对话时显示引导；打开会话后读出它的历史", async () => {
    mocks.listChatMessages.mockResolvedValue([]);
    const { wrapper } = await mountPanel();
    expect(wrapper.find('[data-testid="chat-empty"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="chat-empty"]').text()).toContain("就这篇文献提问");
    expect(mocks.listChatMessages).toHaveBeenCalledWith(1);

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

  it("作用域行右端的「放大」钮：点了向上发 expand（R6-A/E1，App 接了进整页聊天视图）", async () => {
    mocks.listChatMessages.mockResolvedValue([]);
    const { wrapper } = await mountPanel();
    const expand = wrapper.find('[data-testid="chat-expand"]');
    expect(expand.exists()).toBe(true);
    expect(expand.attributes("title")).toBe("放大成整页聊天");
    expect(wrapper.emitted("expand")).toBeUndefined();
    await expand.trigger("click");
    expect(wrapper.emitted("expand")).toHaveLength(1);
  });

  it("工作台会话（不绑定文献）：空状态和输入框的提示都说自己是工作台会话", async () => {
    mocks.listChatSessions.mockResolvedValue([
      session(4, { kind: "workspace", paperId: null, title: "写作思路" }),
    ]);
    const { store, ChatPanel } = await fresh();
    await store.openConversation(null);
    const wrapper = mount(ChatPanel, { attachTo: document.body });
    await settle(wrapper);

    expect(wrapper.find('[data-testid="chat-empty-workspace"]').text()).toContain("工作台会话");
    expect(wrapper.find('[data-testid="chat-input"]').attributes("placeholder")).toContain(
      "在工作台提问",
    );
    // 开着文献时切到工作台会话，提示一样跟着会话走。
    mocks.listChatSessions.mockResolvedValue([
      session(1),
      session(4, { kind: "workspace", paperId: null, title: "写作思路" }),
    ]);
    await store.openConversation(7);
    await store.selectSession(4);
    await settle(wrapper);
    expect(wrapper.find('[data-testid="chat-empty-workspace"]').exists()).toBe(true);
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

describe("ChatPanel：内置科研技能启动器", () => {
  it("技能目录随面板加载；选定后发送带上 skillId，切会话取消", async () => {
    mocks.listResearchSkills.mockResolvedValue([
      {
        id: "deep-research",
        name: "深度研究",
        description: "文献扫描与证据综合",
        entry: "deep-research/SKILL.md",
      },
    ]);
    const { wrapper, store } = await mountPanel();
    expect(wrapper.find('[data-testid="research-skill-launcher"]').exists()).toBe(true);

    await wrapper.find('[data-testid="skill-deep-research"]').trigger("click");
    expect(store.chat.activeSkillId).toBe("deep-research");
    await wrapper.find('[data-testid="chat-input"]').setValue("请做研究扫描");
    await wrapper.find('[data-testid="chat-form"]').trigger("submit");
    await settle(wrapper);
    expect(mocks.agentSend).toHaveBeenCalledWith(
      expect.objectContaining({ skillId: "deep-research" }),
      expect.any(Function),
    );

    await store.openConversation(null);
    await settle(wrapper);
    expect(store.chat.activeSkillId).toBeNull();
  });
});

describe("ChatPanel：技能条不截断（v0.4.5 / v0.4.6 / v0.4.7 验收修正 1）", () => {
  it("技能区上下加高；片内名字完整换行，不横向截断，也不靠横滚兜底", () => {
    const source = readFileSync("src/components/ai/ChatPanel.vue", "utf8");
    const blocks = [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(
      (match) => match[1],
    );
    const rules = parseRules(blocks.join("\n")).rules;
    const row = rules.get(".skill-row");
    const chip = rules.get(".skill-chip");
    // 折行：260 / 340 档的右栏里五枚技能名合计约 400px，单行横滚总有一枚在边上被切一半。
    expect(row?.get("flex-wrap")).toBe("wrap");
    // 上下加高（v0.4.7 验收第 1 条）：技能区按内容撑高，不再把名字挤成一行。
    expect(row?.get("padding")).toBe("8px 10px");
    expect(row?.get("flex")).toBe("none");
    // 不靠横滚兜底：片最多占满一行宽，名字在片内折行，任何位置都不横滚。
    expect(row?.has("overflow-x")).toBe(false);
    expect(row?.has("scrollbar-width")).toBe(false);
    expect(chip?.get("flex")).toBe("0 1 auto");
    expect(chip?.get("min-width")).toBe("0");
    expect(chip?.get("max-width")).toBe("100%");
    expect(chip?.get("white-space")).toBe("normal");
    expect(chip?.get("overflow-wrap")).toBe("anywhere");
    expect(chip?.has("text-overflow")).toBe(false);
    expect(chip?.has("overflow")).toBe(false);
  });

  it("长技能名在片内换行、整枚显示，悬停提示带全文", async () => {
    const name = "这是一个特别长的技能名字，用来确认横向滚动时不会被省略号截断";
    mocks.listResearchSkills.mockResolvedValue([
      { id: "long-skill", name, description: "说明", entry: "long-skill/SKILL.md" },
    ]);
    const { wrapper } = await mountPanel();
    const chip = wrapper.find('[data-testid="skill-long-skill"]');
    expect(chip.text()).toBe(name);
    expect(chip.attributes("title")).toBe(`${name}：说明`);
  });
});

describe("ChatPanel：发送与流式回答（T6.3）", () => {
  it("输入后按 Enter 发送；回答逐字出现；完成后撤掉生成中提示", async () => {
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    const { wrapper } = await mountPanel();

    await wrapper.find('[data-testid="chat-input"]').setValue("这一节讲了什么？");
    await wrapper.find('[data-testid="chat-input"]').trigger("keydown", { key: "Enter" });
    await settle(wrapper);

    expect(mocks.agentSend).toHaveBeenCalledTimes(1);
    expect(inputValue(wrapper)).toBe("");
    expect(wrapper.find('[data-testid="chat-message-user"]').text()).toContain("这一节讲了什么？");
    expect(wrapper.find('[data-testid="chat-waiting"]').text()).toBe("正在思考…");
    // 回答中发送按钮变成「停止」。
    expect(wrapper.find('[data-testid="chat-stop"]').text()).toBe("停止");
    expect(wrapper.find('[data-testid="chat-send"]').exists()).toBe(false);

    emit({ type: "reasoningDelta", content: "先想" });
    emit({ type: "textDelta", content: "讲了" });
    emit({ type: "textDelta", content: "自注意力" });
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
    // 回答结束后发送按钮回来（输入框空着时按钮自然是禁用的）。
    expect(wrapper.find('[data-testid="chat-stop"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="chat-send"]').attributes("aria-label")).toBe("发送");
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
    expect(mocks.agentSend).not.toHaveBeenCalled();
    expect(inputValue(wrapper)).toBe("第一行");

    await wrapper.find('[data-testid="chat-form"]').trigger("submit");
    await flushPromises();
    expect(mocks.agentSend).toHaveBeenCalledTimes(1);
  });

  it("发送失败：显示原因，问题回到输入框", async () => {
    mocks.agentSend.mockRejectedValue({ kind: "network", message: "连接被拒绝。" });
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

  it("输入区没有开关了（R0/F3）：只有发送/停止，不发全文与关思考字段", async () => {
    mocks.agentSend.mockResolvedValue(answer("答"));
    const { wrapper } = await mountPanel();
    expect(wrapper.find('[data-testid="chat-quick-answer"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="chat-attach-fulltext"]').exists()).toBe(false);

    await wrapper.find('[data-testid="chat-input"]').setValue("前文的方法有什么问题？");
    await wrapper.find('[data-testid="chat-form"]').trigger("submit");
    await flushPromises();
    const input = mocks.agentSend.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(input).not.toHaveProperty("fullText");
    expect(input).not.toHaveProperty("quickAnswer");
  });
});

describe("ChatPanel：停止、降级与回答的来历（二期 B7）", () => {
  it("回答中点「停止」：发出取消；这一轮以已输出的文本收尾，回答上标「已停止」", async () => {
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    const { wrapper } = await mountPanel();
    await wrapper.find('[data-testid="chat-input"]').setValue("详细讲讲");
    await wrapper.find('[data-testid="chat-form"]').trigger("submit");
    await settle(wrapper);

    emit({ type: "textDelta", content: "讲到一半" });
    await new Promise((resolveWait) => setTimeout(resolveWait, 160));
    await wrapper.find('[data-testid="chat-stop"]').trigger("click");
    await settle(wrapper);
    expect(mocks.agentCancel).toHaveBeenCalledTimes(1);

    resolve({ ...answer("讲到一半"), stop: "aborted" });
    await settle(wrapper);

    const bubble = wrapper.find('[data-testid="chat-message-assistant"]');
    expect(bubble.find(".md").text()).toBe("讲到一半");
    expect(bubble.find('[data-testid="chat-message-cut"]').text()).toBe("已停止");
    expect(wrapper.find('[data-testid="chat-generating"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="chat-error"]').exists()).toBe(false);
  });

  it("中途断流：已输出的文本留着，回答上标「已中断」并带原因", async () => {
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    const { wrapper } = await mountPanel();
    await wrapper.find('[data-testid="chat-input"]').setValue("问");
    await wrapper.find('[data-testid="chat-form"]').trigger("submit");
    await settle(wrapper);

    emit({ type: "textDelta", content: "前半句" });
    await new Promise((resolveWait) => setTimeout(resolveWait, 160));
    resolve({
      ...answer("前半句"),
      stop: "interrupted",
      error: "pi sidecar 进程已退出",
    });
    await settle(wrapper);

    const bubble = wrapper.find('[data-testid="chat-message-assistant"]');
    expect(bubble.find(".md").text()).toBe("前半句");
    const cut = bubble.find('[data-testid="chat-message-cut"]');
    expect(cut.text()).toBe("已中断");
    expect(cut.attributes("title")).toBe("pi sidecar 进程已退出");
    // 不算发送失败：问题不会被放回输入框。
    expect(inputValue(wrapper)).toBe("");
    expect(wrapper.find('[data-testid="chat-error"]').exists()).toBe(false);
  });

  it("这一轮降级了：面板里给出原因，回答记为「备用通道」和模型名（R2/T1）", async () => {
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    const { wrapper } = await mountPanel();
    await wrapper.find('[data-testid="chat-input"]').setValue("问");
    await wrapper.find('[data-testid="chat-form"]').trigger("submit");
    await settle(wrapper);

    emit({ type: "started", backend: "pi", sessionRef: "paper-7", model: "配置里的" });
    emit({
      type: "status",
      status: "degraded",
      reason: "科研助手没能回答（网络错误：fetch failed），这一轮改走备用通道。",
    });
    await settle(wrapper);
    expect(wrapper.find('[data-testid="chat-degraded"]').text()).toContain("fetch failed");

    emit({ type: "started", backend: "direct", sessionRef: "paper-7", model: "配置里的" });
    emit({ type: "model", name: "真实模型名" });
    emit({ type: "textDelta", content: "备用通道的回答" });
    resolve({
      ...answer("备用通道的回答"),
      backend: "direct",
      model: "真实模型名",
    });
    await settle(wrapper);

    const bubble = wrapper.find('[data-testid="chat-message-assistant"]');
    expect(bubble.find('[data-testid="chat-message-backend"]').text()).toBe("备用通道");
    expect(bubble.find('[data-testid="chat-message-model"]').text()).toBe("真实模型名");
  });

  it("回答的来历只标在这一轮的回答上：科研助手答的标「科研助手」，历史消息不标", async () => {
    mocks.listChatMessages.mockResolvedValue([record(1, "assistant", "旧回答")]);
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    const { wrapper } = await mountPanel();

    await wrapper.find('[data-testid="chat-input"]').setValue("问");
    await wrapper.find('[data-testid="chat-form"]').trigger("submit");
    await settle(wrapper);
    emit({ type: "started", backend: "pi", sessionRef: "paper-7", model: "m" });
    resolve(answer("新回答"));
    await settle(wrapper);

    const bubbles = wrapper.findAll('[data-testid="chat-message-assistant"]');
    expect(bubbles).toHaveLength(2);
    expect(bubbles[0]?.find('[data-testid="chat-message-meta"]').exists()).toBe(false);
    expect(bubbles[1]?.find('[data-testid="chat-message-backend"]').text()).toBe("科研助手");
  });

  it("Claude 答的回答标「Claude」和它报的模型名（二期 C5）", async () => {
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    const { wrapper } = await mountPanel();
    await wrapper.find('[data-testid="chat-input"]').setValue("问");
    await wrapper.find('[data-testid="chat-form"]').trigger("submit");
    await settle(wrapper);

    emit({ type: "started", backend: "claude", sessionRef: "1", model: "group/smart-split[1m]" });
    resolve({ ...answer("claude 的回答"), backend: "claude", model: "group/smart-split[1m]" });
    await settle(wrapper);

    const bubble = wrapper.find('[data-testid="chat-message-assistant"]');
    expect(bubble.find('[data-testid="chat-message-backend"]').text()).toBe("Claude");
    expect(bubble.find('[data-testid="chat-message-model"]').text()).toBe("group/smart-split[1m]");
  });

  it("没出字之前的等待文案跟着本轮状态走：启动中、压缩对话历史", async () => {
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    const { wrapper } = await mountPanel();
    await wrapper.find('[data-testid="chat-input"]').setValue("问");
    await wrapper.find('[data-testid="chat-form"]').trigger("submit");
    await settle(wrapper);
    const waiting = () => wrapper.find('[data-testid="chat-waiting"]').text();

    expect(waiting()).toBe("正在思考…");
    emit({ type: "status", status: "starting" });
    await settle(wrapper);
    expect(waiting()).toBe("助手启动中…");
    emit({ type: "status", status: "ready" });
    emit({ type: "status", status: "compacting" });
    await settle(wrapper);
    expect(waiting()).toBe("正在压缩对话历史…");
    emit({ type: "status", status: "ready" });
    await settle(wrapper);
    expect(waiting()).toBe("正在思考…");

    resolve(answer("答"));
    await settle(wrapper);
  });
});

describe("ChatPanel：别的会话正在回答（二期 C，全应用单轮）", () => {
  it("面板里说明原因并给出「停止那一轮」；输入留着，停止之后发得出去", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1), session(2)]);
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    const { wrapper, store } = await mountPanel();
    await wrapper.find('[data-testid="chat-input"]').setValue("第一个会话的问题");
    await wrapper.find('[data-testid="chat-form"]').trigger("submit");
    await settle(wrapper);
    expect(wrapper.find('[data-testid="chat-turn-elsewhere"]').exists()).toBe(false);

    await store.selectSession(2);
    await settle(wrapper);
    expect(wrapper.find('[data-testid="chat-turn-elsewhere"]').text()).toContain(
      "另一个会话还在回答",
    );
    // 这里不在「发送中」：没有停止按钮（那一轮的停止在提示里），发送按钮因为有名额占着而是禁用的。
    expect(wrapper.find('[data-testid="chat-stop"]').exists()).toBe(false);
    await wrapper.find('[data-testid="chat-input"]').setValue("第二个会话的问题");
    expect(wrapper.find('[data-testid="chat-send"]').attributes("disabled")).toBeDefined();
    await wrapper.find('[data-testid="chat-form"]').trigger("submit");
    await flushPromises();
    expect(mocks.agentSend).toHaveBeenCalledTimes(1);
    expect(inputValue(wrapper)).toBe("第二个会话的问题");

    await wrapper.find('[data-testid="chat-stop-elsewhere"]').trigger("click");
    expect(mocks.agentCancel).toHaveBeenCalledTimes(1);
    resolve(answer("讲到一半"));
    await settle(wrapper);
    expect(wrapper.find('[data-testid="chat-turn-elsewhere"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="chat-send"]').attributes("disabled")).toBeUndefined();
  });
});

describe("ChatPanel：面板收起再展开", () => {
  it("重新挂载时上下文没变就沿用现有会话，不重新读历史；换了才重新绑定", async () => {
    mocks.listChatMessages.mockResolvedValue([record(1, "user", "旧消息")]);
    const { wrapper, store } = await mountPanel();
    expect(mocks.listChatMessages).toHaveBeenCalledTimes(1);
    store.chat.draft = "没发出去的草稿";

    wrapper.unmount();
    const { default: Again } = await import("../ChatPanel.vue");
    const again = mount(Again);
    await settle(again);
    // 收起再展开：面板自己不动会话（绑定由 AiPanel 做，上下文没变就不重绑）。
    store.bindContext(7);
    await settle(again);
    expect(mocks.listChatMessages).toHaveBeenCalledTimes(1);
    expect(inputValue(again)).toBe("没发出去的草稿");

    // 换了一篇文献才重新绑定。
    again.unmount();
    mocks.listChatSessions.mockResolvedValue([session(8, { paperId: 8 })]);
    mocks.listChatMessages.mockResolvedValue([]);
    store.bindContext(8);
    await flushPromises();
    expect(mocks.listChatMessages).toHaveBeenLastCalledWith(8);
    expect(store.chat.draft).toBe("");
    expect(store.chat.session?.id).toBe(8);
  });
});
