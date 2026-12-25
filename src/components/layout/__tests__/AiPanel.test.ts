import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import AiPanel from "../AiPanel.vue";
import ProviderSettingsDialog from "../../settings/ProviderSettingsDialog.vue";
import type { AgentBackendStatus } from "../../../api/agent";
import type { ModelProvider } from "../../../api/providers";
import type { ChatMessageRecord } from "../../../api/chat";
import type { PaperRecord } from "../../../api/library";
import { chat, openConversation } from "../../../ai/store";

enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({
  listModelProviders: vi.fn(),
  saveModelProvider: vi.fn(),
  setActiveModelProvider: vi.fn(),
  deleteModelProvider: vi.fn(),
  defaultProviderBaseUrl: vi.fn(),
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
});

function provider(id: number, overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id,
    name: `配置${id}`,
    providerType: "deepseek",
    baseUrl: "https://api.deepseek.com",
    apiKeyMasked: "sk-t****wxyz",
    model: "deepseek-chat",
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
  // 会话状态是全局单例：每个用例从「没有打开文献、默认科研助手」开始。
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

describe("AiPanel 会话（T6.3）", () => {
  const history = (): ChatMessageRecord[] => [
    {
      id: 1,
      paperId: 7,
      sessionId: "default",
      role: "user",
      content: "这篇文章的贡献是什么？",
      reasoning: "",
      createdAt: "2026-12-25 10:00:00",
    },
    {
      id: 2,
      paperId: 7,
      sessionId: "default",
      role: "assistant",
      content: "贡献有三点。",
      reasoning: "",
      createdAt: "2026-12-25 10:00:05",
    },
  ];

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

  async function mountWithPaper(id = 7) {
    mocks.listChatMessages.mockResolvedValue(history());
    const wrapper = mount(AiPanel, { props: { open: true, paper: paper(id) } });
    await flushPromises();
    return wrapper;
  }

  it("打开文献后显示对话面板并读出这篇文献的历史", async () => {
    const wrapper = await mountWithPaper(7);

    expect(wrapper.find('[data-testid="chat-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="ai-panel-no-paper"]').exists()).toBe(false);
    expect(mocks.listChatMessages).toHaveBeenCalledWith(7);
    expect(wrapper.find('[data-testid="chat-message-user"]').text()).toContain(
      "这篇文章的贡献是什么？",
    );
    expect(wrapper.find('[data-testid="chat-clear"]').exists()).toBe(true);
  });

  it("换一篇文献，会话跟着换", async () => {
    const wrapper = await mountWithPaper(7);
    mocks.listChatMessages.mockResolvedValue([]);
    await wrapper.setProps({ paper: paper(8) });
    await flushPromises();

    expect(mocks.listChatMessages).toHaveBeenLastCalledWith(8);
    expect(wrapper.find('[data-testid="chat-message-user"]').exists()).toBe(false);
    expect(chat.paperId).toBe(8);
  });

  it("关掉文献后会话解绑，回到「先打开一篇」的提示", async () => {
    const wrapper = await mountWithPaper(7);
    await wrapper.setProps({ paper: null });
    await flushPromises();

    expect(chat.paperId).toBeNull();
    expect(wrapper.find('[data-testid="chat-panel"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="ai-panel-no-paper"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="chat-clear"]').exists()).toBe(false);
  });

  it("点「清空」先弹确认；确认后清空这篇文献的会话，取消则什么都不动", async () => {
    mocks.clearChat.mockResolvedValue(undefined);
    const wrapper = await mountWithPaper(7);

    await wrapper.find('[data-testid="chat-clear"]').trigger("click");
    expect(wrapper.find('[data-testid="confirm-dialog"]').exists()).toBe(true);

    await wrapper.find('[data-testid="confirm-cancel"]').trigger("click");
    expect(wrapper.find('[data-testid="confirm-dialog"]').exists()).toBe(false);
    expect(mocks.clearChat).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="chat-message-user"]').exists()).toBe(true);

    await wrapper.find('[data-testid="chat-clear"]').trigger("click");
    await wrapper.find('[data-testid="confirm-ok"]').trigger("click");
    await flushPromises();
    expect(mocks.clearChat).toHaveBeenCalledWith(7);
    expect(wrapper.find('[data-testid="chat-message-user"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="chat-empty"]').exists()).toBe(true);
  });

  it("清空失败时在对话区显示原因", async () => {
    mocks.clearChat.mockRejectedValue("数据库正忙");
    const wrapper = await mountWithPaper(7);
    await wrapper.find('[data-testid="chat-clear"]').trigger("click");
    await wrapper.find('[data-testid="confirm-ok"]').trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="chat-error"]').text()).toContain("清空失败：数据库正忙");
  });
});
