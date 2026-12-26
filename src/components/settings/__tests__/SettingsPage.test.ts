import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import SettingsPage from "../SettingsPage.vue";
import ProviderSettingsPanel from "../ProviderSettingsPanel.vue";

enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({
  listModelProviders: vi.fn(),
}));

vi.mock("../../../api/providers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/providers")>();
  return {
    ...actual,
    listModelProviders: mocks.listModelProviders,
    saveModelProvider: vi.fn(),
    setActiveModelProvider: vi.fn(),
    deleteModelProvider: vi.fn(),
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listModelProviders.mockResolvedValue([]);
});

describe("SettingsPage：独立设置页（R1/T4）", () => {
  it("分区：模型服务、更新（R2/T3）、页面缓存（Claude CLI 与外部 Agent 已退役）", async () => {
    const wrapper = mount(SettingsPage);
    await flushPromises();
    expect(wrapper.find('[data-testid="settings-page"]').exists()).toBe(true);
    for (const id of [
      "settings-section-providers",
      "settings-section-update",
      "settings-section-cache",
    ]) {
      expect(wrapper.find(`[data-testid="${id}"]`).exists()).toBe(true);
    }
    // 退役的两块不再出现。
    expect(wrapper.find('[data-testid="settings-section-claude"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="settings-section-external"]').exists()).toBe(false);
    // 模型服务面板（原对话框的内容）在分区里。
    expect(wrapper.find('[data-testid="provider-settings-section"]').exists()).toBe(true);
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
