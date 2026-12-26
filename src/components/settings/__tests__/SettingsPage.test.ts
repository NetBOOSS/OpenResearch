import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import SettingsPage from "../SettingsPage.vue";
import ProviderSettingsPanel from "../ProviderSettingsPanel.vue";

enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({
  listModelProviders: vi.fn(),
  agentBackendStatus: vi.fn(),
  claudeCliRedetect: vi.fn(),
  getClaudeCliPath: vi.fn(),
  setClaudeCliPath: vi.fn(),
}));

vi.mock("../../../api/providers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/providers")>();
  return {
    ...actual,
    PROVIDER_PRESETS: [],
    presetOf: () => ({ label: "", keyRequired: false, hint: "", modelPlaceholder: "" }),
    connectionTestText: () => "",
    defaultProviderBaseUrl: vi.fn(async () => ""),
    listModelProviders: mocks.listModelProviders,
    saveModelProvider: vi.fn(),
    setActiveModelProvider: vi.fn(),
    deleteModelProvider: vi.fn(),
    listRemoteModels: vi.fn(),
    maskKeyForDisplay: (key: string) => key,
    testProviderConnection: vi.fn(),
  };
});

vi.mock("../../../api/agent", () => ({
  agentBackendStatus: mocks.agentBackendStatus,
  claudeCliRedetect: mocks.claudeCliRedetect,
  getClaudeCliPath: mocks.getClaudeCliPath,
  setClaudeCliPath: mocks.setClaudeCliPath,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listModelProviders.mockResolvedValue([]);
  mocks.agentBackendStatus.mockResolvedValue({
    state: "ready",
    failures: 0,
    pid: null,
    logPath: "",
    claude: {
      state: "stopped",
      path: "/tools/claude",
      source: "fixed",
      version: "2.1.351 (Claude Code)",
      pid: null,
      detail: null,
    },
  });
  mocks.getClaudeCliPath.mockResolvedValue("");
});

describe("SettingsPage：独立设置页（R1/T4）", () => {
  it("四个分区都在：模型服务、Claude CLI、页面缓存、外部 Agent", async () => {
    const wrapper = mount(SettingsPage);
    await flushPromises();
    expect(wrapper.find('[data-testid="settings-page"]').exists()).toBe(true);
    for (const id of [
      "settings-section-providers",
      "settings-section-claude",
      "settings-section-cache",
      "settings-section-external",
    ]) {
      expect(wrapper.find(`[data-testid="${id}"]`).exists()).toBe(true);
    }
    // 模型服务面板（原对话框的内容）在分区里。
    expect(wrapper.find('[data-testid="provider-settings-section"]').exists()).toBe(true);
    // Claude CLI 的摘要行读到了状态。
    expect(wrapper.find('[data-testid="claude-cli-summary"]').text()).toContain("/tools/claude");
  });

  it("页面顶部 ✕ 发出 close（回到文献库由 App 处理）", async () => {
    const wrapper = mount(SettingsPage);
    await flushPromises();
    await wrapper.find('[data-testid="settings-page-close"]').trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("模型服务配置变化向上发 changed（App 据此让工具箱的模型状态重读）", async () => {
    const wrapper = mount(SettingsPage);
    await flushPromises();
    wrapper.findComponent(ProviderSettingsPanel).vm.$emit("changed");
    await flushPromises();
    expect(wrapper.emitted("changed")).toHaveLength(1);
  });
});
