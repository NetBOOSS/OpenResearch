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
  it("页头是「Settings / 设置」，分区顺序：外观、对话、模型服务、页面缓存、科研大脑、软件更新、项目仓库、关于", async () => {
    const wrapper = await open();
    expect(wrapper.find('[data-testid="settings-page"]').exists()).toBe(true);
    expect(wrapper.find(".set-head .eyebrow").text()).toBe("Settings");
    expect(wrapper.find(".set-head h2").text()).toBe("设置");

    const titles = wrapper.findAll(".set-section h3").map((heading) => heading.text());
    expect(titles).toEqual([
      "外观",
      "对话",
      "模型服务",
      "页面缓存",
      "科研大脑",
      "软件更新",
      "项目仓库",
      "关于",
    ]);
    for (const id of [
      "settings-section-appearance",
      "settings-section-sendkey",
      "settings-section-providers",
      "settings-section-cache",
      "settings-section-brain",
      "settings-section-update",
      "settings-section-repos",
      "settings-section-about",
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
    expect(wrapper.findAll(".set-scroll > .set-section")).toHaveLength(8);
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

  it("「对话」分区里是两行：发送键，新会话权限（三期 R5-A/A4 加的后一行）", async () => {
    const wrapper = await open();
    const section = wrapper.find('[data-testid="settings-section-sendkey"]');
    expect(section.find('[data-testid="send-key-settings"]').exists()).toBe(true);
    const permission = section.find('[data-testid="permission-default-settings"]');
    expect(permission.exists()).toBe(true);
    // 与权限菜单同一份四档（名字与次序）。
    expect(
      permission
        .findAll('[data-testid^="permission-default-option-"]')
        .map((option) => option.text()),
    ).toEqual(["请求批准", "接受编辑", "替我批准", "完全访问"]);
    // 行的样式沿用这一页的 cache-row（窄版时按钮挪到说明下面靠右）。
    expect(permission.classes()).toContain("cache-row");
    expect(section.findAll(".cache-row")).toHaveLength(2);
    // 「对话」仍是两行；整页分区数含四期 M1 的「科研大脑」、v0.4.8 的「项目仓库」与新「关于」共八节。
    expect(wrapper.findAll(".set-scroll > .set-section")).toHaveLength(8);
  });

  it("「关于」展示新 logo、应用名和构建注入的版本号", async () => {
    const wrapper = await open();
    const section = wrapper.find('[data-testid="settings-section-about"]');
    const logo = section.find(".app-logo");
    expect(logo.exists()).toBe(true);
    expect(logo.attributes("src")).toContain("logo");
    expect(section.find(".about-name").text()).toBe("OpenResearch");
    expect(section.find(".about-version").text()).toMatch(/^v\d+\.\d+\.\d+$/u);
  });
});
