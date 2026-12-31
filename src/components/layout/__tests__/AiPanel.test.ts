import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import AiPanel from "../AiPanel.vue";
import type { AgentBackendStatus } from "../../../api/agent";
import type { ModelProvider } from "../../../api/providers";
import type { ChatMessageRecord, ChatSession } from "../../../api/chat";
import type { PaperRecord } from "../../../api/library";
import { chat, openConversation } from "../../../ai/store";
import { permissionDefault } from "../../../ai/permissionLevels";

enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({
  listModelProviders: vi.fn(),
  saveModelProvider: vi.fn(),
  setActiveModelProvider: vi.fn(),
  deleteModelProvider: vi.fn(),
  defaultProviderBaseUrl: vi.fn(),
  listChatSessions: vi.fn(),
  createChatSession: vi.fn(),
  renameChatSession: vi.fn(),
  deleteChatSession: vi.fn(),
  listChatMessages: vi.fn(),
  clearChat: vi.fn(),
  setChatSessionPermission: vi.fn(),
  streamTranslation: vi.fn(),
  agentSend: vi.fn(),
  agentCancel: vi.fn(),
  agentBackendStatus: vi.fn(),
  revealItemInDir: vi.fn(),
}));

vi.mock("../../../api/providers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/providers")>();
  return { ...actual, ...mocks };
});

vi.mock("../../../api/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/chat")>();
  return { ...actual, ...mocks };
});

vi.mock("../../../api/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/agent")>();
  return { ...actual, ...mocks };
});

vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: mocks.revealItemInDir }));

const sidecar = (state: AgentBackendStatus["state"]): AgentBackendStatus => ({
  state,
  failures: 0,
  pid: null,
  logPath: state === "missing" ? "" : "/tmp/logs/sidecar.log",
});

function provider(id: number, overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id,
    name: `配置${id}`,
    providerType: "deepseek",
    baseUrl: "https://api.deepseek.com",
    apiKeyMasked: "sk-t****wxyz",
    model: "deepseek-chat",
    contextWindow: null,
    maxOutputTokens: null,
    isActive: false,
    ...overrides,
  };
}

async function mountPanel() {
  const wrapper = mount(AiPanel);
  await flushPromises();
  await expandHistory(wrapper);
  return wrapper;
}

/** 历史会话默认收起（v0.4.3/A2）：老用例要动列表，先点头部展开（读者手点的那一下）。 */
async function expandHistory(wrapper: Awaited<ReturnType<typeof mountPanel>>) {
  await wrapper.find('[data-testid="session-toggle"]').trigger("click");
}

beforeEach(async () => {
  localStorage.clear();
  vi.clearAllMocks();
  mocks.defaultProviderBaseUrl.mockResolvedValue("https://api.deepseek.com");
  mocks.clearChat.mockResolvedValue(undefined);
  mocks.agentBackendStatus.mockResolvedValue(sidecar("ready"));
  mocks.listChatSessions.mockResolvedValue([]);
  mocks.listChatMessages.mockResolvedValue([]);
  mocks.renameChatSession.mockResolvedValue(undefined);
  mocks.deleteChatSession.mockResolvedValue(undefined);
  // 会话状态是全局单例：每个用例从「没有打开文献、没有会话」开始。
  chat.turnStatus = null;
  chat.degradedNotice = "";
  await openConversation(null);
});

describe("AiPanel 科研助手状态（二期 B7；R2/T1 起唯一的回答方式）", () => {
  const chip = (wrapper: Awaited<ReturnType<typeof mountPanel>>) =>
    wrapper.find('[data-testid="agent-backend-state"]');

  it("R2/T1：没有回答方式切换，只有一个「科研助手」标签", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    const wrapper = await mountPanel();
    // 标题里同时渲染全名与短名（容器查询整词切换，窄栏才露「助手」）；读全名那一个。
    expect(wrapper.find('[data-testid="agent-backend-label"] .assistant-title-full').text()).toBe(
      "科研助手",
    );
    expect(wrapper.find('[data-testid="agent-backend-label"] .assistant-title-short').text()).toBe(
      "助手",
    );
    // 三个切换按钮（科研助手 / Claude / 直连模型）都不在了。
    expect(wrapper.find('[data-testid="agent-backend-pi"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="agent-backend-claude"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="agent-backend-direct"]').exists()).toBe(false);
  });

  it("空闲态不显示任何状态（v0.4.6 #2：「就绪」整个去掉，不留变体）", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    const wrapper = await mountPanel();
    expect(chip(wrapper).exists()).toBe(false);
    expect(wrapper.find('[data-testid="active-provider"]').text()).not.toContain("就绪");
  });

  it("有事才显示状态：启动中 / 重启中 / 已降级 / 未检测到 / 未启动", async () => {
    const cases: Array<[AgentBackendStatus["state"], string]> = [
      ["starting", "启动中…"],
      ["restarting", "重启中…"],
      ["degraded", "已降级"],
      ["missing", "未检测到"],
      ["stopped", "未启动"],
    ];
    for (const [state, text] of cases) {
      mocks.listModelProviders.mockResolvedValue([]);
      mocks.agentBackendStatus.mockResolvedValue(sidecar(state));
      const wrapper = await mountPanel();
      expect(chip(wrapper).text()).toBe(text);
      expect(chip(wrapper).attributes("data-state")).toBe(state);
    }
  });

  it("读不到状态（不在应用里跑）时不显示芯片，也没有日志入口", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    mocks.agentBackendStatus.mockRejectedValue(
      new Error("window.__TAURI_INTERNALS__ is undefined"),
    );
    const wrapper = await mountPanel();
    expect(chip(wrapper).exists()).toBe(false);
    // 日志在「更多」里：没有记录时置灰（不是不渲染，菜单不空）。
    const trigger = wrapper.find('[data-testid="assistant-more-trigger"]');
    await trigger.trigger("click");
    const log = wrapper.find('[data-testid="assistant-more-log"]');
    expect(log.exists()).toBe(true);
    expect(log.attributes("disabled")).toBeDefined();
  });

  it("这一轮压缩中、启动中、停止中时，芯片先显示轮次的状态", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    const wrapper = await mountPanel();
    expect(chip(wrapper).exists()).toBe(false);

    chat.turnStatus = "compacting";
    await flushPromises();
    expect(chip(wrapper).text()).toBe("压缩中…");
    expect(chip(wrapper).attributes("data-state")).toBe("compacting");

    chat.turnStatus = "starting";
    await flushPromises();
    expect(chip(wrapper).text()).toBe("启动中…");

    chat.turnStatus = "stopping";
    await flushPromises();
    expect(chip(wrapper).text()).toBe("停止中…");

    chat.turnStatus = null;
    await flushPromises();
    expect(chip(wrapper).exists()).toBe(false);
  });

  it("生成中：头部底边 2px 进度条 +「生成中」短词；空闲态没有进度条", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    const wrapper = await mountPanel();
    expect(wrapper.find(".assistant-progress").exists()).toBe(false);

    chat.sending = true;
    chat.turnStatus = null;
    chat.backendState = "ready";
    await flushPromises();
    expect(chip(wrapper).text()).toBe("生成中");
    expect(wrapper.find(".assistant-progress").exists()).toBe(true);

    chat.sending = false;
    await flushPromises();
    expect(chip(wrapper).exists()).toBe(false);
    expect(wrapper.find(".assistant-progress").exists()).toBe(false);
  });

  it("「更多」里的「日志」在 Finder 里显示科研助手的运行日志", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    mocks.revealItemInDir.mockResolvedValue(undefined);
    const wrapper = await mountPanel();
    await wrapper.find('[data-testid="assistant-more-trigger"]').trigger("click");
    await wrapper.find('[data-testid="assistant-more-log"]').trigger("click");
    expect(mocks.revealItemInDir).toHaveBeenCalledWith("/tmp/logs/sidecar.log");
  });

  it("Windows 上日志入口的提示说文件资源管理器，不说 Finder", async () => {
    vi.stubGlobal("navigator", { ...window.navigator, platform: "Win32" });
    try {
      mocks.listModelProviders.mockResolvedValue([]);
      const wrapper = await mountPanel();
      await wrapper.find('[data-testid="assistant-more-trigger"]').trigger("click");
      expect(wrapper.find('[data-testid="assistant-more-log"]').attributes("title")).toContain(
        "文件资源管理器",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("AiPanel 模型状态与设置入口", () => {
  it("没有启用任何配置时提示去配置；点击向上发 open-settings（R1/T2 起设置入口在工具箱顶栏）", async () => {
    mocks.listModelProviders.mockResolvedValue([provider(1)]);
    const wrapper = await mountPanel();

    const status = wrapper.find('[data-testid="active-provider"]');
    expect(status.text()).toContain("尚未配置模型服务");

    await wrapper.find('[data-testid="provider-settings-open-empty"]').trigger("click");
    expect(wrapper.emitted("open-settings")?.length).toBe(1);
  });

  it("显示使用中的配置名与模型，不显示未启用的配置", async () => {
    mocks.listModelProviders.mockResolvedValue([
      provider(1, { name: "闲置的那份", model: "old-model" }),
      provider(2, { name: "DeepSeek 主力", model: "deepseek-chat", isActive: true }),
    ]);
    const wrapper = await mountPanel();

    expect(wrapper.find('[data-testid="active-provider-name"]').text()).toBe("DeepSeek 主力");
    expect(wrapper.find('[data-testid="active-provider-model"]').text()).toBe("deepseek-chat");
    expect(wrapper.find('[data-testid="active-provider"]').text()).not.toContain("闲置的那份");
    // 状态区不展示 Key（连打码串也不需要）。
    expect(wrapper.find('[data-testid="active-provider"]').text()).not.toContain("sk-t");
  });

  it("读取失败（没有 Tauri IPC 的环境）时按未配置处理，不抛错", async () => {
    mocks.listModelProviders.mockRejectedValue(
      new Error("window.__TAURI_INTERNALS__ is undefined"),
    );
    const wrapper = await mountPanel();
    expect(wrapper.find('[data-testid="active-provider"]').text()).toContain("尚未配置");
  });

  it("settingsVersion 变化时重新读取使用中的配置（R1/T4：设置页改动由 App 递增传进来）", async () => {
    mocks.listModelProviders.mockResolvedValue([provider(1)]);
    const wrapper = mount(AiPanel);
    await flushPromises();
    expect(wrapper.find('[data-testid="active-provider"]').text()).toContain("尚未配置");

    mocks.listModelProviders.mockResolvedValue([
      provider(1, { name: "DeepSeek 主力", isActive: true }),
    ]);
    await wrapper.setProps({ settingsVersion: 1 });
    await flushPromises();

    expect(wrapper.find('[data-testid="active-provider-name"]').text()).toBe("DeepSeek 主力");
  });
});

describe("AiPanel 会话列表（二期 C）", () => {
  const history = (): ChatMessageRecord[] => [
    {
      id: 1,
      sessionId: 1,
      paperId: 7,
      role: "user",
      content: "这篇文章的贡献是什么？",
      reasoning: "",
      toolCalls: "",
      createdAt: "2026-12-25 10:00:00",
    },
    {
      id: 2,
      sessionId: 1,
      paperId: 7,
      role: "assistant",
      content: "贡献有三点。",
      reasoning: "",
      toolCalls: "",
      createdAt: "2026-12-25 10:00:05",
    },
  ];

  /** 文献 7 的一个文献会话。 */
  const session = (id: number, overrides: Partial<ChatSession> = {}): ChatSession => {
    const kind = overrides.kind ?? "paper";
    return {
      id,
      paperId: kind === "paper" ? 7 : null,
      kind,
      title: `会话${id}`,
      backend: "auto",
      agentSessionId: "",
      scope: kind === "paper" ? "document" : "software",
      collectionId: null,
      createdAt: "2026-12-25 10:00:00",
      updatedAt: "2026-12-25 10:00:00",
      ...overrides,
    };
  };

  const paper = (id: number): PaperRecord => ({
    id,
    collectionId: null,
    title: "Attention Is All You Need",
    authors: "",
    year: null,
    journal: "",
    remarks: "",
    filePath: `papers/${id}.pdf`,
    currentPage: 1,
    totalPages: null,
    progressPercent: null,
    createdAt: "",
  });

  const items = (wrapper: Awaited<ReturnType<typeof mountPanel>>) =>
    wrapper.findAll('[data-testid="session-list"] > li[data-session-id]');

  /** 列表里各项的会话名（不含后面的重命名 / 删除按钮）。 */
  const names = (wrapper: Awaited<ReturnType<typeof mountPanel>>) =>
    items(wrapper).map((item) => item.find(".session-name").text());

  async function mountWithPaper(id = 7, sessions: ChatSession[] = [session(1)]) {
    mocks.listChatSessions.mockResolvedValue(sessions);
    // 只有最近用过的那个会话（第一次读）有历史。
    mocks.listChatMessages.mockResolvedValue([]);
    mocks.listChatMessages.mockResolvedValueOnce(history());
    const wrapper = mount(AiPanel, { props: { paper: paper(id) } });
    await flushPromises();
    await expandHistory(wrapper);
    return wrapper;
  }

  it("打开文献后：列出这篇文献的会话，打开最近用过的那个并读出它的历史", async () => {
    const wrapper = await mountWithPaper(7, [session(1), session(2)]);

    expect(mocks.listChatSessions).toHaveBeenCalledWith(7);
    expect(names(wrapper)).toEqual(["会话1", "会话2"]);
    expect(mocks.listChatMessages).toHaveBeenCalledWith(1);
    expect(
      items(wrapper)[0]?.find('[data-testid="session-select"]').attributes("aria-current"),
    ).toBe("true");
    expect(wrapper.find('[data-testid="chat-message-user"]').text()).toContain(
      "这篇文章的贡献是什么？",
    );
  });

  it("点一项切过去；工作台会话带「工作台」标；正在回答的会话标「回答中…」", async () => {
    const workspace = session(3, { kind: "workspace", paperId: null, title: "跨文献的想法" });
    const wrapper = await mountWithPaper(7, [session(1), session(2), workspace]);
    expect(items(wrapper)[2]?.find(".session-tag").text()).toBe("软件级");
    expect(items(wrapper)[0]?.find(".session-tag").text()).toBe("文档级");
    // 徽标淡底色三档的断言在 SessionHistoryList.test.ts（挂它自己的组件）。
    expect(items(wrapper)[0]?.find(".session-tag").classes()).toContain("tint-doc");
    expect(items(wrapper)[2]?.find(".session-tag").classes()).toContain("tint-app");

    await items(wrapper)[1]?.find('[data-testid="session-select"]').trigger("click");
    await flushPromises();
    expect(mocks.listChatMessages).toHaveBeenLastCalledWith(2);
    expect(chat.session?.id).toBe(2);
    expect(
      items(wrapper)[1]?.find('[data-testid="session-select"]').attributes("aria-current"),
    ).toBe("true");
    expect(wrapper.find('[data-testid="chat-message-user"]').exists()).toBe(false);
    // 点一条只在右栏切过去（R6-A/E1，owner 意见 2）：不再向上发 open-chat，中间区不动。
    expect(wrapper.emitted("open-chat")).toBeUndefined();
    // 要大屏畅聊，点对话面板顶部的「放大」钮才进聊天视图。
    await wrapper.find('[data-testid="chat-expand"]').trigger("click");
    expect(wrapper.emitted("open-chat")).toHaveLength(1);

    // 那一轮属于会话 2：标在会话 2 上，别的会话不标。
    chat.turnSessionId = 2;
    await flushPromises();
    expect(items(wrapper)[1]?.find('[data-testid="session-running"]').text()).toBe("回答中…");
    expect(wrapper.findAll('[data-testid="session-running"]')).toHaveLength(1);
  });

  it("换一篇文献，列表跟着换；关掉文献后是工作台会话（只列工作台会话）", async () => {
    const wrapper = await mountWithPaper(7, [session(1)]);
    mocks.listChatSessions.mockResolvedValue([session(5, { paperId: 8 })]);
    await wrapper.setProps({ paper: paper(8) });
    await flushPromises();
    expect(mocks.listChatSessions).toHaveBeenLastCalledWith(8);
    expect(names(wrapper)).toEqual(["会话5"]);
    expect(chat.paperId).toBe(8);

    mocks.listChatSessions.mockResolvedValue([]);
    await wrapper.setProps({ paper: null });
    await flushPromises();
    expect(mocks.listChatSessions).toHaveBeenLastCalledWith(null);
    expect(wrapper.find('[data-testid="session-empty"]').text()).toContain("工作台会话");
    // 工作台会话不绑定文献，对话面板照常在。
    expect(wrapper.find('[data-testid="chat-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="chat-empty-workspace"]').exists()).toBe(true);
  });

  it("还没有会话时提示可以直接提问；点「新建」建一个并切过去（开着文献是文献会话）", async () => {
    mocks.createChatSession.mockResolvedValue(session(9, { title: "新会话" }));
    const wrapper = await mountWithPaper(7, []);
    expect(wrapper.find('[data-testid="session-empty"]').text()).toContain("直接提问");
    expect(wrapper.find('[data-testid="chat-empty"]').text()).toContain("就这篇文献提问");

    await wrapper.find('[data-testid="session-new"]').trigger("click");
    await flushPromises();
    expect(mocks.createChatSession).toHaveBeenCalledWith({
      kind: "paper",
      paperId: 7,
    });
    expect(names(wrapper)).toEqual(["新会话"]);
    expect(chat.session?.id).toBe(9);
    expect(wrapper.find('[data-testid="session-empty"]').exists()).toBe(false);
  });

  it("阅读态当前文献没有会话：显示空态，不跳到目录级 / 软件级历史（v0.4.7 验收第 2 条）", async () => {
    const directory = session(41, {
      kind: "workspace",
      paperId: null,
      title: "目录级会话",
      scope: "directory",
      collectionId: 5,
    });
    const software = session(40, { kind: "workspace", paperId: null, title: "软件级会话" });
    mocks.listChatSessions.mockResolvedValue([directory, software]);
    mocks.listChatMessages.mockResolvedValue([]);
    const wrapper = mount(AiPanel, { props: { paper: paper(7) } });
    await flushPromises();
    await expandHistory(wrapper);

    expect(chat.paperId).toBe(7);
    expect(chat.session).toBeNull();
    // 目录级从阅读态列表里整个去掉；软件级留着，但不自动打开。
    expect(names(wrapper)).toEqual(["软件级会话"]);
    expect(wrapper.find('[data-testid="chat-empty-document"]').text()).toContain(
      "这篇文献还没有会话",
    );
    expect(wrapper.find('[data-testid="chat-message-user"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="scope-chip"]').text()).toContain("文档级");
  });

  it("阅读态作用域菜单只有文档级与软件级，目录级整个去掉（v0.4.7 验收第 3 条）", async () => {
    const wrapper = await mountWithPaper(7, [session(1)]);
    await wrapper.find('[data-testid="scope-chip"]').trigger("click");

    const options = wrapper.findAll(".scope-opt");
    expect(options).toHaveLength(2);
    expect(options[0]?.text()).toContain("文档级 · 本文件");
    expect(options[1]?.text()).toContain("软件级 · 全部文献");
    expect(options.map((option) => option.text()).join(" ")).not.toContain("目录级");
  });

  it("没开文献时点「新建」建的是工作台会话", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    mocks.createChatSession.mockResolvedValue(
      session(11, { kind: "workspace", paperId: null, title: "新会话" }),
    );
    const wrapper = await mountPanel();
    expect(wrapper.find('[data-testid="session-empty"]').text()).toContain("还没有工作台会话");

    await wrapper.find('[data-testid="session-new"]').trigger("click");
    await flushPromises();
    expect(mocks.createChatSession).toHaveBeenCalledWith({
      kind: "workspace",
      paperId: null,
    });
    expect(items(wrapper)[0]?.find(".session-tag").text()).toBe("软件级");
  });

  it("R5-A/A2：左栏的「科研对话」分组删了，软件级与目录级工作台会话都在右栏这一份列表里；点一条只在右栏切过去（R6-A/E1）", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    mocks.listChatMessages.mockResolvedValue([]);
    const directory = session(41, {
      kind: "workspace",
      paperId: null,
      title: "知识图谱补全综述",
      scope: "directory",
      collectionId: 5,
    });
    const software = session(40, { kind: "workspace", paperId: null, title: "头脑风暴" });
    const wrapper = await mountPanel();
    mocks.listChatSessions.mockResolvedValue([directory, software]);
    await openConversation(null);
    await flushPromises();

    // 与开没开文献无关：一次 listChatSessions(null) 就是全部工作台会话（两种作用域都算）。
    expect(mocks.listChatSessions).toHaveBeenLastCalledWith(null);
    expect(names(wrapper)).toEqual(["知识图谱补全综述", "头脑风暴"]);
    expect(items(wrapper)[0]?.find(".session-tag").text()).toBe("目录级");
    expect(items(wrapper)[1]?.find(".session-tag").text()).toBe("软件级");

    // 没开文献时面板自动打开排在最前的（目录级那个）；点另一条：只在右栏切过去（R6-A/E1）。
    expect(chat.session?.id).toBe(41);
    await items(wrapper)[1]?.find('[data-testid="session-select"]').trigger("click");
    await flushPromises();
    expect(mocks.listChatMessages).toHaveBeenLastCalledWith(40);
    expect(chat.session?.id).toBe(40);
    expect(wrapper.emitted("open-chat")).toBeUndefined();
    // 「放大」钮（R6-A/E1）：要大屏畅聊才进聊天视图。
    await wrapper.find('[data-testid="chat-expand"]').trigger("click");
    expect(wrapper.emitted("open-chat")).toHaveLength(1);
  });

  it("重命名：点✎ 出现输入框（带着原名），Enter 提交；名字没变不发；Esc 取消", async () => {
    const wrapper = await mountWithPaper(7, [session(1)]);
    await wrapper.find('[data-testid="session-rename"]').trigger("click");
    const input = wrapper.find('[data-testid="session-rename-input"]');
    expect((input.element as HTMLInputElement).value).toBe("会话1");

    await input.setValue("方法对比");
    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(mocks.renameChatSession).toHaveBeenCalledWith(1, "方法对比");
    expect(names(wrapper)).toEqual(["方法对比"]);
    expect(wrapper.find('[data-testid="session-rename-input"]').exists()).toBe(false);

    // 名字没改：不发。
    await wrapper.find('[data-testid="session-rename"]').trigger("click");
    await wrapper.find('[data-testid="session-rename-input"]').trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(mocks.renameChatSession).toHaveBeenCalledTimes(1);

    // Esc 放弃修改。
    await wrapper.find('[data-testid="session-rename"]').trigger("click");
    await wrapper.find('[data-testid="session-rename-input"]').setValue("随手指的");
    await wrapper
      .find('[data-testid="session-rename-input"]')
      .trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(wrapper.find('[data-testid="session-rename-input"]').exists()).toBe(false);
    expect(mocks.renameChatSession).toHaveBeenCalledTimes(1);
    expect(names(wrapper)).toEqual(["方法对比"]);
  });

  it("删除：先弹确认（带会话名）；确认后从列表拿掉并换到剩下的会话，取消则什么都不动", async () => {
    const wrapper = await mountWithPaper(7, [session(1), session(2)]);
    await wrapper.find('[data-testid="session-delete"]').trigger("click");
    expect(wrapper.find('[data-testid="confirm-dialog"]').text()).toContain("会话1");

    await wrapper.find('[data-testid="confirm-cancel"]').trigger("click");
    expect(wrapper.find('[data-testid="confirm-dialog"]').exists()).toBe(false);
    expect(mocks.deleteChatSession).not.toHaveBeenCalled();
    expect(items(wrapper)).toHaveLength(2);

    await wrapper.find('[data-testid="session-delete"]').trigger("click");
    await wrapper.find('[data-testid="confirm-ok"]').trigger("click");
    await flushPromises();
    expect(mocks.deleteChatSession).toHaveBeenCalledWith(1);
    expect(names(wrapper)).toEqual(["会话2"]);
    expect(chat.session?.id).toBe(2);
  });
  // 「清空当前对话」的用例在 ai/__tests__/ClearConversation.test.ts：R5-C 交接后入口在对话
  // 面板里面（R5-A/A4），不在工具箱顶栏上了。
});

describe("AiPanel 会话权限与清空当前对话（三期 R5-A/A4；R5-C 交接）", () => {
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

  beforeEach(async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    permissionDefault.level = "ask";
    mocks.setChatSessionPermission.mockResolvedValue(undefined);
  });

  it("权限菜单在科研助手那一行里；清空当前对话在对话面板里（输入框上方那一行的右端）", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1, { permission: "accept_edits" })]);
    await openConversation(null);
    const wrapper = await mountPanel();

    const row = wrapper.find(".assistant-head");
    expect(row.find('[data-testid="agent-backend-label"] .assistant-title-full').text()).toBe(
      "科研助手",
    );
    expect(row.find('[data-testid="permission-menu-toggle"]').exists()).toBe(true);
    expect(row.find('[data-testid="permission-current"]').text()).toBe("接受编辑");
    // 两个控件各只有一个，清空钮在对话面板里、作用域芯片的同一行。
    expect(wrapper.findAll('[data-testid="permission-menu-toggle"]')).toHaveLength(1);
    expect(wrapper.findAll('[data-testid="chat-clear"]')).toHaveLength(1);
    expect(
      wrapper.find('[data-testid="chat-panel"] .scope-row [data-testid="chat-clear"]').exists(),
    ).toBe(true);
    expect(wrapper.find('[data-testid="chat-clear"]').attributes("disabled")).toBeUndefined();
    // 接受编辑不是自动通过档：没有提示条。
    expect(wrapper.find('[data-testid="permission-banner"]').exists()).toBe(false);
  });

  it("在这个面板里换档：接口收到会话 id 与档，按钮跟着换；自动通过档在面板顶部挂提示条，「收回」退回", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1), session(2)]);
    await openConversation(null);
    const wrapper = await mountPanel();
    expect(wrapper.find('[data-testid="permission-current"]').text()).toBe("请求批准");

    await wrapper.find('[data-testid="permission-menu-toggle"]').trigger("click");
    expect(wrapper.find('[data-testid="permission-menu"]').exists()).toBe(true);
    await wrapper.find('[data-testid="permission-option-full_access"]').trigger("click");
    await flushPromises();

    expect(mocks.setChatSessionPermission).toHaveBeenCalledTimes(1);
    expect(mocks.setChatSessionPermission).toHaveBeenCalledWith(1, "full_access");
    expect(wrapper.find('[data-testid="permission-current"]').text()).toBe("完全访问");
    expect(wrapper.find('[data-testid="permission-menu"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="permission-banner-text"]').text()).toContain(
      "本会话是「完全访问」档",
    );
    // 提示条是消息区（自己滚的那一块）最上面的一条：右栏又窄又矮时消息区被压扁，提示条跟着
    // 一起扁，不会把下面的输入区挤出窗口。
    const scroll = wrapper.find('[data-testid="chat-scroll"]').element;
    const bannerBox = scroll.querySelector('[data-testid="permission-banner"]')?.parentElement;
    expect(bannerBox?.classList).toContain("scroll-banner");
    expect(scroll.firstElementChild).toBe(bannerBox ?? null);

    await wrapper.find('[data-testid="permission-revoke"]').trigger("click");
    await flushPromises();
    expect(mocks.setChatSessionPermission).toHaveBeenLastCalledWith(1, "ask");
    expect(wrapper.find('[data-testid="permission-current"]').text()).toBe("请求批准");
    expect(wrapper.find('[data-testid="permission-banner"]').exists()).toBe(false);
  });

  it("还没有会话：权限菜单灰着（按设置里的默认档），清空钮也灰着", async () => {
    const wrapper = await mountPanel();
    expect(
      wrapper.find('[data-testid="permission-menu-toggle"]').attributes("disabled"),
    ).toBeDefined();
    expect(wrapper.find('[data-testid="permission-current"]').text()).toBe("请求批准");
    expect(wrapper.find('[data-testid="chat-clear"]').attributes("disabled")).toBeDefined();
  });
});

describe("AiPanel v0.4.3/A2：模型一行 + 历史会话默认折叠", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("模型显示收进「科研助手」标题右边的一行：名字与模型都在这一行里，不再单独占三行", async () => {
    mocks.listModelProviders.mockResolvedValue([
      provider(2, { name: "DeepSeek 主力", model: "deepseek-flash", isActive: true }),
    ]);
    const wrapper = await mountPanel();

    const row = wrapper.find('[data-testid="active-provider"]');
    expect(row.find('[data-testid="agent-backend-label"] .assistant-title-full').text()).toBe(
      "科研助手",
    );
    // 名字与模型收进同一行容器（原来是「当前模型」标签 / 名字 / 模型各占一行）。
    const line = row.find('[data-testid="active-provider-model-line"]');
    expect(line.exists()).toBe(true);
    expect(line.find('[data-testid="active-provider-name"]').text()).toBe("DeepSeek 主力");
    expect(line.find('[data-testid="active-provider-model"]').text()).toBe("deepseek-flash");
    // 那行「当前模型」标签没有了。
    expect(row.find(".status-label").exists()).toBe(false);
    // 行里放不下会截断，悬停给全名（主理人规矩：内容不得超出显示范围）。
    expect(line.attributes("title")).toBe("当前模型：DeepSeek 主力 · deepseek-flash");
  });

  it("没有配置时这一行还是「尚未配置模型服务 + 去配置」（不变）", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    const wrapper = await mountPanel();
    const row = wrapper.find('[data-testid="active-provider"]');
    expect(row.text()).toContain("尚未配置模型服务");
    expect(row.find('[data-testid="provider-settings-open-empty"]').exists()).toBe(true);
    expect(row.find('[data-testid="active-provider-model-line"]').exists()).toBe(false);
  });

  it("历史会话默认折叠；点头部展开；选择记住（下次挂载照旧）", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    // 直接挂（不走会自动展开的 mountPanel）：默认收起。
    let wrapper = mount(AiPanel);
    await flushPromises();
    expect(wrapper.find('[data-testid="session-body"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="session-toggle"]').attributes("aria-expanded")).toBe(
      "false",
    );

    // 展开：写进 localStorage。
    await wrapper.find('[data-testid="session-toggle"]').trigger("click");
    expect(wrapper.find('[data-testid="session-body"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="session-toggle"]').attributes("aria-expanded")).toBe("true");
    expect(localStorage.getItem("paper-reader.history-open")).toBe("1");

    // 再收起：也记住。
    await wrapper.find('[data-testid="session-toggle"]').trigger("click");
    expect(wrapper.find('[data-testid="session-body"]').exists()).toBe(false);
    expect(localStorage.getItem("paper-reader.history-open")).toBe("0");

    // 下次挂载：收起的记得收起。
    wrapper = mount(AiPanel);
    await flushPromises();
    expect(wrapper.find('[data-testid="session-body"]').exists()).toBe(false);

    // 展开过一次之后挂载：照旧展开。
    await wrapper.find('[data-testid="session-toggle"]').trigger("click");
    expect(localStorage.getItem("paper-reader.history-open")).toBe("1");
    wrapper = mount(AiPanel);
    await flushPromises();
    expect(wrapper.find('[data-testid="session-body"]').exists()).toBe(true);
  });
});
