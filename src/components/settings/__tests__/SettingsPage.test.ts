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

async function open() {
  const wrapper = mount(SettingsPage, { attachTo: document.body });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listModelProviders.mockResolvedValue([]);
});

describe("SettingsPage：独立设置页（R1/T4；R4/T8 按原型 06 页重排；R5/C4 加外观与对话）", () => {
  it("页头是「Settings / 设置」，分区顺序：外观、对话、模型服务、页面缓存、软件更新", async () => {
    const wrapper = await open();
    expect(wrapper.find('[data-testid="settings-page"]').exists()).toBe(true);
    expect(wrapper.find(".set-head .eyebrow").text()).toBe("Settings");
    expect(wrapper.find(".set-head h2").text()).toBe("设置");

    const titles = wrapper.findAll(".set-section h3").map((heading) => heading.text());
    expect(titles).toEqual(["外观", "对话", "模型服务", "页面缓存", "软件更新"]);
    for (const id of [
      "settings-section-appearance",
      "settings-section-sendkey",
      "settings-section-providers",
      "settings-section-cache",
      "settings-section-update",
    ]) {
      expect(wrapper.find(`[data-testid="${id}"]`).exists(), id).toBe(true);
    }
    // 退役的两块不再出现。
    expect(wrapper.find('[data-testid="settings-section-claude"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="settings-section-external"]').exists()).toBe(false);
    // 模型服务面板（原对话框的内容）在分区里。
    expect(wrapper.find('[data-testid="provider-settings-section"]').exists()).toBe(true);
  });

  it("分区不再是一张张卡片：整页滚动，样式类照原型（set-scroll / set-section）", async () => {
    const wrapper = await open();
    expect(wrapper.find(".settings-page > .set-scroll > .set-head").exists()).toBe(true);
    expect(wrapper.findAll(".set-scroll > .set-section")).toHaveLength(5);
    expect(wrapper.find(".settings-section").exists()).toBe(false);
  });

  it("页面顶部 ✕ 发出 close（回到哪里由 App 处理）", async () => {
    const wrapper = await open();
    await wrapper.find('[data-testid="settings-page-close"]').trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("模型服务配置变化向上发 changed（App 据此让工具箱的模型状态重读）", async () => {
    const wrapper = await open();
    wrapper.findComponent(ProviderSettingsPanel).vm.$emit("changed");
    await flushPromises();
    expect(wrapper.emitted("changed")).toHaveLength(1);
  });
});
