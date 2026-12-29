import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { nextTick } from "vue";
import ToolDock from "../ToolDock.vue";
import { toolbox, readPersistedWidth } from "../toolboxStore";
import { chat, openConversation } from "../../../ai/store";
import { noteStore } from "../../../reader/annotationStore";
import type { AgentBackendStatus } from "../../../api/agent";
import type { ModelProvider } from "../../../api/providers";
import type { ChatMessageRecord, ChatSession } from "../../../api/chat";
import type { PaperRecord } from "../../../api/library";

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
  streamTranslation: vi.fn(),
  agentSend: vi.fn(),
  agentCancel: vi.fn(),
  agentBackendStatus: vi.fn(),
  listNotes: vi.fn(),
  createNote: vi.fn(),
  updateNote: vi.fn(),
  deleteNote: vi.fn(),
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

vi.mock("../../../api/annotations", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/annotations")>();
  return { ...actual, listNotes: mocks.listNotes, deleteNote: mocks.deleteNote };
});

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

function paper(id = 7): PaperRecord {
  return {
    id,
    collectionId: null,
    title: `文献${id}`,
    authors: "",
    year: 2020,
    journal: "",
    remarks: "",
    filePath: "papers/x.pdf",
    currentPage: 1,
    totalPages: null,
    progressPercent: null,
    createdAt: "2026-12-24 12:00:00",
  };
}

function session(id: number, overrides: Partial<ChatSession> = {}): ChatSession {
  const base: ChatSession = {
    id,
    paperId: 7,
    kind: "paper",
    title: `会话${id}`,
    backend: "auto",
    agentSessionId: "",
    scope: "document" as const,
    collectionId: null,
    createdAt: `2026-12-25 10:00:0${id}`,
    updatedAt: `2026-12-25 10:00:0${id}`,
  };
  return { ...base, ...overrides };
}

function history(): ChatMessageRecord[] {
  return [
    {
      id: 1,
      sessionId: 1,
      paperId: 7,
      role: "user",
      content: "这篇文章的贡献是什么？",
      reasoning: "",
      toolCalls: "",
      createdAt: "2026-12-25 10:00:01",
    },
    {
      id: 2,
      sessionId: 1,
      paperId: 7,
      role: "assistant",
      content: "它的贡献是注意力机制。",
      reasoning: "",
      toolCalls: "",
      createdAt: "2026-12-25 10:00:02",
    },
  ];
}

/** AI 标签下带着文献与会话挂工具箱（「清空」的 AI 语义要有会话在场）。 */
async function mountWithPaper(id = 7, sessions: ChatSession[] = [session(1)]) {
  mocks.listChatSessions.mockResolvedValue(sessions);
  mocks.listChatMessages.mockResolvedValue([]);
  mocks.listChatMessages.mockResolvedValueOnce(history());
  const wrapper = mount(ToolDock, { props: { paper: paper(id) } });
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
  mocks.listNotes.mockResolvedValue([]);
  mocks.deleteNote.mockResolvedValue(undefined);
  mocks.renameChatSession.mockResolvedValue(undefined);
  mocks.deleteChatSession.mockResolvedValue(undefined);
  // 会话与工具箱状态是模块级单例：每个用例从「没有文献、展开 + AI 标签 + 默认宽」开始。
  chat.sending = false;
  chat.turnStatus = null;
  chat.degradedNotice = "";
  noteStore.byPaper = {};
  noteStore.error = "";
  toolbox.collapsed = false;
  toolbox.tab = "ai";
  toolbox.width = 340;
  localStorage.removeItem("paper-reader.toolbox-collapsed");
  localStorage.removeItem("paper-reader.toolbox-tab");
  localStorage.removeItem("paper-reader.toolbox-width");
  document.body.classList.remove("toolbox-dragging");
  await openConversation(null);
});

describe("ToolDock 标签条（R1/T2）", () => {
  it("默认在 AI 助手标签：会话、模型状态、对话面板都在；备注标签是占位面板", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    const wrapper = await mountWithPaper();
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="notes-panel"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="toolbox-tab-ai"]').attributes("aria-selected")).toBe("true");

    await wrapper.find('[data-testid="toolbox-tab-notes"]').trigger("click");
    expect(toolbox.tab).toBe("notes");
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(false);
    // 开着文献：备注标签是这篇文献的备注列表（还没有备注时是引导文案）。
    expect(wrapper.find('[data-testid="notes-empty"]').exists()).toBe(true);

    await wrapper.find('[data-testid="toolbox-tab-ai"]').trigger("click");
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(true);
  });

  it("当前标签记在本地：重启（重新挂载）后还在备注标签上", async () => {
    toolbox.tab = "notes";
    const first = mount(ToolDock);
    await flushPromises();
    expect(first.find('[data-testid="notes-panel"]').exists()).toBe(true);
    first.unmount();

    const second = mount(ToolDock);
    await flushPromises();
    expect(second.find('[data-testid="notes-panel"]').exists()).toBe(true);
    expect(second.find('[data-testid="toolbox-tab-notes"]').attributes("aria-selected")).toBe(
      "true",
    );
  });
});

describe("ToolDock 标签条清理（R5/C4，owner 意见 13：清空 / 设置从标签条上删掉）", () => {
  it("顶栏只剩两个标签 + 收起钮：没有「清空」和设置齿轮", async () => {
    const wrapper = await mountWithPaper();
    expect(wrapper.find('[data-testid="toolbox-clear"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="toolbox-settings"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="toolbox-tab-ai"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="toolbox-tab-notes"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="tool-dock-collapse"]').exists()).toBe(true);
  });

  it("备注的清空收进备注面板自己的顶行（notes-clear）；AI 侧的清空交接给 Lane-A", async () => {
    mocks.listNotes.mockResolvedValue([
      {
        id: 11,
        paperId: 7,
        page: 1,
        posX: 0.1,
        posY: 0.2,
        color: "#ffd54a",
        content: "第一条",
        createdAt: "2026-12-25 10:00:01",
      },
    ]);
    const wrapper = await mountWithPaper();
    await wrapper.find('[data-testid="toolbox-tab-notes"]').trigger("click");
    expect(wrapper.find('[data-testid="notes-clear"]').exists()).toBe(true);
  });
});

describe("ToolDock 设置入口（R1/T4；R5/C4 起齿轮删掉，只剩 AI 面板「去配置」的转发）", () => {
  it("AI 面板「去配置」发来的 open-settings 向上转", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    const wrapper = await mountWithPaper();

    await wrapper.find('[data-testid="provider-settings-open-empty"]').trigger("click");
    expect(wrapper.emitted("open-settings")?.length).toBe(1);
  });

  it("settingsVersion 变化时 AI 面板重新读取使用中的配置", async () => {
    mocks.listModelProviders.mockResolvedValue([provider(1)]);
    const wrapper = mount(ToolDock, {
      props: { paper: paper(7), settingsVersion: 0 },
    });
    await flushPromises();
    // 开着文献 → 绑定文献会话。
    mocks.listChatSessions.mockResolvedValue([]);
    expect(wrapper.find('[data-testid="active-provider"]').text()).toContain("尚未配置");

    mocks.listModelProviders.mockResolvedValue([
      provider(1, { name: "DeepSeek 主力", isActive: true }),
    ]);
    await wrapper.setProps({ settingsVersion: 1 });
    await flushPromises();

    expect(wrapper.find('[data-testid="active-provider-name"]').text()).toBe("DeepSeek 主力");
  });
});

describe("ToolDock 拖宽（R5/C2，owner 意见 14）", () => {
  it("默认 340px；拖左缘往左加宽、往右变窄，拖动期间 body 挂 col-resize 类", async () => {
    const wrapper = await mountWithPaper();
    expect(wrapper.find('[data-testid="tool-dock"]').attributes("style")).toContain("340px");

    const handle = wrapper.find('[data-testid="tool-dock-resizer"]');
    await handle.trigger("pointerdown", { button: 0, clientX: 1000 });
    expect(document.body.classList.contains("toolbox-dragging")).toBe(true);
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 900 }));
    expect(toolbox.width).toBe(440);
    await nextTick();
    expect(wrapper.find('[data-testid="tool-dock"]').attributes("style")).toContain("440px");
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 1050 }));
    expect(toolbox.width).toBe(290);
    window.dispatchEvent(new PointerEvent("pointerup"));
    await nextTick();
    expect(document.body.classList.contains("toolbox-dragging")).toBe(false);
  });

  it("宽度夹在 260–560：拖过头不越界；双击把手回默认 340", async () => {
    const wrapper = await mountWithPaper();
    const handle = wrapper.find('[data-testid="tool-dock-resizer"]');
    // 往左拖过头 = 最宽 560；往右拖过头 = 最窄 260。
    await handle.trigger("pointerdown", { button: 0, clientX: 1000 });
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: -100_000 }));
    expect(toolbox.width).toBe(560);
    window.dispatchEvent(new PointerEvent("pointerup"));

    await handle.trigger("pointerdown", { button: 0, clientX: 1000 });
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 100_000 }));
    expect(toolbox.width).toBe(260);
    window.dispatchEvent(new PointerEvent("pointerup"));

    await handle.trigger("dblclick");
    expect(toolbox.width).toBe(340);
  });

  it("宽度记在本地：拖完落盘；重新加载 store（下次启动）读回拖出来的宽度，非法值回默认", async () => {
    const wrapper = await mountWithPaper();
    const handle = wrapper.find('[data-testid="tool-dock-resizer"]');
    await handle.trigger("pointerdown", { button: 0, clientX: 1000 });
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 835 }));
    expect(toolbox.width).toBe(505);
    await nextTick();
    window.dispatchEvent(new PointerEvent("pointerup"));
    expect(localStorage.getItem("paper-reader.toolbox-width")).toBe("505");
    wrapper.unmount();

    // 下次启动读回拖出来的宽度；本地里的值被手改成非法 / 越界时夹回默认或上下限。
    expect(readPersistedWidth()).toBe(505);
    localStorage.removeItem("paper-reader.toolbox-width");
    expect(readPersistedWidth(), "没记过（null）是默认宽，不是夹到下限的 0").toBe(340);
    localStorage.setItem("paper-reader.toolbox-width", "not-a-number");
    expect(readPersistedWidth()).toBe(340);
    localStorage.setItem("paper-reader.toolbox-width", "9999");
    expect(readPersistedWidth()).toBe(560);
  });

  it("非主键（右键）不进入拖动", async () => {
    const wrapper = await mountWithPaper();
    await wrapper
      .find('[data-testid="tool-dock-resizer"]')
      .trigger("pointerdown", { button: 2, clientX: 1000 });
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 800 }));
    expect(toolbox.width).toBe(340);
  });
});

describe("ToolDock 收起（R1/T1 骨架，store 驱动）", () => {
  it("点收起钮收起成窄竖栏，点展开钮恢复；状态写进 store", async () => {
    const wrapper = await mountWithPaper();
    await wrapper.find('[data-testid="tool-dock-collapse"]').trigger("click");
    expect(toolbox.collapsed).toBe(true);
    expect(wrapper.find('[data-testid="tool-dock-rail"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(false);

    await wrapper.find('[data-testid="tool-dock-expand"]').trigger("click");
    expect(toolbox.collapsed).toBe(false);
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(true);
  });
});

describe("ToolDock 第三枚标签叫「知识」，里面分脉络 / 图谱两侧（P5B3/E4 建；标签名 P5E2/F0 按定稿说明改回）", () => {
  it("标签叫「知识」；开着文献点进去默认是脉络一侧（节目录）", async () => {
    const wrapper = await mountWithPaper();
    const tab = wrapper.find('[data-testid="toolbox-tab-knowledge"]');
    expect(tab.text()).toBe("知识");
    expect(tab.attributes("disabled")).toBeUndefined();

    await tab.trigger("click");
    expect(toolbox.tab).toBe("knowledge");
    expect(wrapper.find('[data-testid="outline-tab"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="outline-side-outline"]').attributes("aria-selected")).toBe(
      "true",
    );
    expect(wrapper.find('[data-testid="outline-pane"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="knowledge-pane"]').exists()).toBe(false);
  });

  it("图谱一侧是原来的知识面板：2D 小图区、三元组列表、3D 全屏入口都在", async () => {
    const wrapper = await mountWithPaper();
    await wrapper.find('[data-testid="toolbox-tab-knowledge"]').trigger("click");
    await wrapper.find('[data-testid="outline-side-graph"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="knowledge-pane"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="knowledge-status"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="knowledge-expand"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="knowledge-list"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="outline-pane"]').exists()).toBe(false);
  });

  it("面板顶部「脉络 | 图谱」切换：默认脉络，点「图谱」换到图谱一侧", async () => {
    const wrapper = await mountWithPaper();
    await wrapper.find('[data-testid="toolbox-tab-knowledge"]').trigger("click");
    expect(wrapper.find('[data-testid="outline-side-outline"]').text()).toBe("脉络");
    expect(wrapper.find('[data-testid="outline-side-graph"]').text()).toBe("图谱");
    await wrapper.find('[data-testid="outline-side-graph"]').trigger("click");
    expect(wrapper.find('[data-testid="outline-side-graph"]').attributes("aria-selected")).toBe(
      "true",
    );
  });

  it("没开文献：标签置灰，占位说明写的是脉络与图谱", async () => {
    toolbox.tab = "knowledge";
    const wrapper = mount(ToolDock, { props: { paper: null } });
    await nextTick();
    const tab = wrapper.find('[data-testid="toolbox-tab-knowledge"]');
    expect(tab.attributes("disabled")).toBeDefined();
    expect(wrapper.find('[data-testid="knowledge-placeholder"]').text()).toBe(
      "打开一篇文献后，这里显示它的脉络（节目录）与知识图谱。",
    );
  });
});
