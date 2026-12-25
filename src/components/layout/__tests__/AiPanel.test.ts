import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import AiPanel from "../AiPanel.vue";
import ProviderSettingsDialog from "../../settings/ProviderSettingsDialog.vue";
import type { AgentBackendStatus, ClaudeCliStatus } from "../../../api/agent";
import type { ModelProvider } from "../../../api/providers";
import type { ChatMessageRecord, ChatSession } from "../../../api/chat";
import type { PaperRecord } from "../../../api/library";
import { chat, openConversation, refreshBackendStatus } from "../../../ai/store";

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
  setChatSessionBackend: vi.fn(),
  listChatMessages: vi.fn(),
  clearChat: vi.fn(),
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
  claude: {
    state: "stopped",
    path: "/tools/claude",
    source: "fixed",
    version: "2.1.351 (Claude Code)",
    pid: null,
    detail: null,
  },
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
  const wrapper = mount(AiPanel, { props: { open: true } });
  await flushPromises();
  return wrapper;
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.defaultProviderBaseUrl.mockResolvedValue("https://api.deepseek.com");
  mocks.clearChat.mockResolvedValue(undefined);
  mocks.agentBackendStatus.mockResolvedValue(sidecar("ready"));
  mocks.listChatSessions.mockResolvedValue([]);
  mocks.listChatMessages.mockResolvedValue([]);
  mocks.renameChatSession.mockResolvedValue(undefined);
  mocks.deleteChatSession.mockResolvedValue(undefined);
  mocks.setChatSessionBackend.mockResolvedValue(undefined);
  // 会话状态是全局单例：每个用例从「没有打开文献、没有会话、默认科研助手」开始。
  chat.backend = "auto";
  chat.turnStatus = null;
  chat.degradedNotice = "";
  await openConversation(null);
});

describe("AiPanel 回答方式与科研助手状态（二期 B7）", () => {
  const chip = (wrapper: Awaited<ReturnType<typeof mountPanel>>) =>
    wrapper.find('[data-testid="agent-backend-state"]');

  it("默认选科研助手；点「直连模型」切过去，再点切回来", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    const wrapper = await mountPanel();
    const pi = wrapper.find('[data-testid="agent-backend-pi"]');
    const direct = wrapper.find('[data-testid="agent-backend-direct"]');
    expect(pi.attributes("aria-pressed")).toBe("true");
    expect(direct.attributes("aria-pressed")).toBe("false");

    await direct.trigger("click");
    expect(chat.backend).toBe("direct");
    expect(direct.attributes("aria-pressed")).toBe("true");
    expect(pi.attributes("aria-pressed")).toBe("false");

    await pi.trigger("click");
    expect(chat.backend).toBe("auto");
    expect(pi.attributes("aria-pressed")).toBe("true");
  });

  it("状态芯片显示科研助手的状态：就绪 / 启动中 / 重启中 / 已降级 / 未检测到", async () => {
    const cases: Array<[AgentBackendStatus["state"], string]> = [
      ["ready", "就绪"],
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

  /** 把后端状态里的 Claude CLI 部分换掉（其余照旧）。 */
  const withClaude = (claude: Partial<ClaudeCliStatus>): AgentBackendStatus => ({
    ...sidecar("ready"),
    claude: { ...sidecar("ready").claude, ...claude },
  });

  it("Claude 选项（二期 C5）：检测到 CLI 才能选；选了之后芯片改显示 Claude CLI 的状态", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    mocks.agentBackendStatus.mockResolvedValue(withClaude({ state: "stopped" }));
    const wrapper = await mountPanel();
    const claude = wrapper.find('[data-testid="agent-backend-claude"]');
    expect(claude.attributes("disabled")).toBeUndefined();
    // 选的还是科研助手：芯片显示的是 sidecar 的状态。
    expect(chip(wrapper).text()).toBe("就绪");

    await claude.trigger("click");
    expect(chat.backend).toBe("claude");
    expect(claude.attributes("aria-pressed")).toBe("true");
    // Claude CLI 找到了，但还没有常驻进程。
    expect(chip(wrapper).text()).toBe("未启动");
    expect(chip(wrapper).attributes("data-state")).toBe("stopped");

    mocks.agentBackendStatus.mockResolvedValue(withClaude({ state: "ready", pid: 4242 }));
    await refreshBackendStatus();
    await flushPromises();
    expect(chip(wrapper).text()).toBe("就绪");
    expect(chat.claude).toMatchObject({ state: "ready", pid: 4242 });
  });

  it("没检测到 Claude CLI：选项灰掉、点不动，悬停说明去设置里填路径", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    mocks.agentBackendStatus.mockResolvedValue(
      withClaude({
        state: "missing",
        path: "",
        source: "",
        detail: "没找到 claude 命令。",
      }),
    );
    const wrapper = await mountPanel();
    const claude = wrapper.find('[data-testid="agent-backend-claude"]');
    expect(claude.attributes("disabled")).toBeDefined();
    expect(claude.attributes("title")).toContain("未检测到 Claude CLI");
    await claude.trigger("click");
    expect(chat.backend).toBe("auto");
    // 选的还是科研助手：芯片不受影响。
    expect(chip(wrapper).text()).toBe("就绪");
  });

  it("读不到状态（不在应用里跑）时不显示芯片，也没有日志入口", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    mocks.agentBackendStatus.mockRejectedValue(
      new Error("window.__TAURI_INTERNALS__ is undefined"),
    );
    const wrapper = await mountPanel();
    expect(chip(wrapper).exists()).toBe(false);
    expect(wrapper.find('[data-testid="agent-log-reveal"]').exists()).toBe(false);
  });

  it("这一轮压缩中、启动中、停止中时，芯片先显示轮次的状态", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    const wrapper = await mountPanel();
    expect(chip(wrapper).text()).toBe("就绪");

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
    expect(chip(wrapper).text()).toBe("就绪");
  });

  it("「日志」在 Finder 里显示科研助手的运行日志", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    mocks.revealItemInDir.mockResolvedValue(undefined);
    const wrapper = await mountPanel();
    await wrapper.find('[data-testid="agent-log-reveal"]').trigger("click");
    expect(mocks.revealItemInDir).toHaveBeenCalledWith("/tmp/logs/sidecar.log");
  });
});

describe("AiPanel 模型状态与设置入口", () => {
  it("没有启用任何配置时提示去配置，点击打开设置对话框", async () => {
    mocks.listModelProviders.mockResolvedValue([provider(1)]);
    const wrapper = await mountPanel();

    const status = wrapper.find('[data-testid="active-provider"]');
    expect(status.text()).toContain("尚未配置模型服务");
    expect(wrapper.find('[data-testid="provider-settings-dialog"]').exists()).toBe(false);

    await wrapper.find('[data-testid="provider-settings-open-empty"]').trigger("click");
    expect(wrapper.find('[data-testid="provider-settings-dialog"]').exists()).toBe(true);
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

  it("点齿轮打开设置对话框，点关闭收回", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    const wrapper = await mountPanel();

    await wrapper.find('[data-testid="provider-settings-open"]').trigger("click");
    expect(wrapper.find('[data-testid="provider-settings-dialog"]').exists()).toBe(true);

    await wrapper.find('[data-testid="provider-settings-close"]').trigger("click");
    expect(wrapper.find('[data-testid="provider-settings-dialog"]').exists()).toBe(false);
  });

  it("设置变更后重新读取使用中的配置", async () => {
    mocks.listModelProviders.mockResolvedValue([provider(1)]);
    const wrapper = await mountPanel();
    expect(wrapper.find('[data-testid="active-provider"]').text()).toContain("尚未配置");

    mocks.listModelProviders.mockResolvedValue([
      provider(1, { name: "DeepSeek 主力", isActive: true }),
    ]);
    wrapper.findComponent(ProviderSettingsDialog).vm.$emit("changed");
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
  const session = (id: number, overrides: Partial<ChatSession> = {}): ChatSession => ({
    id,
    paperId: 7,
    kind: "paper",
    title: `会话${id}`,
    backend: "auto",
    agentSessionId: "",
    createdAt: "2026-12-25 10:00:00",
    updatedAt: "2026-12-25 10:00:00",
    ...overrides,
  });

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
    wrapper.findAll('[data-testid="session-list"] > li');

  /** 列表里各项的会话名（不含后面的重命名 / 删除按钮）。 */
  const names = (wrapper: Awaited<ReturnType<typeof mountPanel>>) =>
    items(wrapper).map((item) => item.find(".session-name").text());

  async function mountWithPaper(id = 7, sessions: ChatSession[] = [session(1)]) {
    mocks.listChatSessions.mockResolvedValue(sessions);
    // 只有最近用过的那个会话（第一次读）有历史。
    mocks.listChatMessages.mockResolvedValue([]);
    mocks.listChatMessages.mockResolvedValueOnce(history());
    const wrapper = mount(AiPanel, { props: { open: true, paper: paper(id) } });
    await flushPromises();
    return wrapper;
  }

  it("打开文献后：列出这篇文献的会话，打开最近用过的那个并读出它的历史", async () => {
    const wrapper = await mountWithPaper(7, [session(1), session(2)]);

    expect(mocks.listChatSessions).toHaveBeenCalledWith(7);
    expect(wrapper.find('[data-testid="session-scope"]').text()).toBe("本篇文献 + 工作台");
    expect(names(wrapper)).toEqual(["会话1", "会话2"]);
    expect(mocks.listChatMessages).toHaveBeenCalledWith(1);
    expect(
      items(wrapper)[0]?.find('[data-testid="session-select"]').attributes("aria-current"),
    ).toBe("true");
    expect(wrapper.find('[data-testid="chat-message-user"]').text()).toContain(
      "这篇文章的贡献是什么？",
    );
    expect(wrapper.find('[data-testid="chat-clear"]').exists()).toBe(true);
  });

  it("点一项切过去；工作台会话带「工作台」标；正在回答的会话标「回答中…」", async () => {
    const workspace = session(3, { kind: "workspace", paperId: null, title: "跨文献的想法" });
    const wrapper = await mountWithPaper(7, [session(1), session(2), workspace]);
    expect(items(wrapper)[2]?.find(".session-tag").text()).toBe("工作台");
    expect(items(wrapper)[0]?.find(".session-tag").exists()).toBe(false);

    await items(wrapper)[1]?.find('[data-testid="session-select"]').trigger("click");
    await flushPromises();
    expect(mocks.listChatMessages).toHaveBeenLastCalledWith(2);
    expect(chat.session?.id).toBe(2);
    expect(
      items(wrapper)[1]?.find('[data-testid="session-select"]').attributes("aria-current"),
    ).toBe("true");
    expect(wrapper.find('[data-testid="chat-message-user"]').exists()).toBe(false);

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
    expect(wrapper.find('[data-testid="session-scope"]').text()).toBe("工作台");
    expect(wrapper.find('[data-testid="session-empty"]').text()).toContain("工作台会话");
    // 工作台会话不绑定文献，对话面板照常在；还没有会话，所以没有「清空」。
    expect(wrapper.find('[data-testid="chat-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="chat-empty-workspace"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="chat-clear"]').exists()).toBe(false);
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
      backend: "auto",
    });
    expect(names(wrapper)).toEqual(["新会话"]);
    expect(chat.session?.id).toBe(9);
    expect(wrapper.find('[data-testid="session-empty"]').exists()).toBe(false);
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
      backend: "auto",
    });
    expect(items(wrapper)[0]?.find(".session-tag").text()).toBe("工作台");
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

  it("点「清空」先弹确认；确认后清空当前会话，取消则什么都不动", async () => {
    mocks.clearChat.mockResolvedValue(undefined);
    const wrapper = await mountWithPaper(7, [session(1)]);

    await wrapper.find('[data-testid="chat-clear"]').trigger("click");
    expect(wrapper.find('[data-testid="confirm-dialog"]').exists()).toBe(true);

    await wrapper.find('[data-testid="confirm-cancel"]').trigger("click");
    expect(wrapper.find('[data-testid="confirm-dialog"]').exists()).toBe(false);
    expect(mocks.clearChat).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="chat-message-user"]').exists()).toBe(true);

    await wrapper.find('[data-testid="chat-clear"]').trigger("click");
    await wrapper.find('[data-testid="confirm-ok"]').trigger("click");
    await flushPromises();
    expect(mocks.clearChat).toHaveBeenCalledWith(1);
    expect(wrapper.find('[data-testid="chat-message-user"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="chat-empty"]').exists()).toBe(true);
  });

  it("清空失败时在对话区显示原因", async () => {
    mocks.clearChat.mockRejectedValue("数据库正忙");
    const wrapper = await mountWithPaper(7, [session(1)]);
    await wrapper.find('[data-testid="chat-clear"]').trigger("click");
    await wrapper.find('[data-testid="confirm-ok"]').trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="chat-error"]').text()).toContain("清空失败：数据库正忙");
  });

  it("回答进行中不显示「清空」", async () => {
    const wrapper = await mountWithPaper(7, [session(1)]);
    expect(wrapper.find('[data-testid="chat-clear"]').exists()).toBe(true);
    chat.sending = true;
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-clear"]').exists()).toBe(false);
  });
});
