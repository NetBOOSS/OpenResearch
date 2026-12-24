import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import App from "../../../App.vue";
import AiPanel from "../AiPanel.vue";
import { panelOpen } from "../../../ai/store";

enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({ startModelWarmUp: vi.fn() }));

// 预热会真的去请求本地模型：这里只关心「应用什么时候开始保温、什么时候停」。
vi.mock("../../../ai/warm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../ai/warm")>()),
  startModelWarmUp: mocks.startModelWarmUp,
}));

// AI 栏的展开状态是全局的（划选动作会去改它）：每个用例从默认的「展开」开始。
beforeEach(() => {
  panelOpen.value = true;
});

describe("App 三栏布局壳", () => {
  it("应用一启动就预热本地模型（赶在第一次划选之前），卸载时停掉保温", () => {
    const stop = vi.fn();
    mocks.startModelWarmUp.mockReset();
    mocks.startModelWarmUp.mockReturnValue(stop);
    const wrapper = mount(App);
    expect(mocks.startModelWarmUp).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    wrapper.unmount();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("渲染文献库侧栏、阅读区与 AI 栏三个区域", () => {
    const wrapper = mount(App);
    expect(wrapper.find('[data-testid="library-sidebar"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="reader-pane"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(true);
  });

  it("侧栏固定 260px，阅读区占剩余宽度", () => {
    const wrapper = mount(App);
    const sidebar = wrapper.find('[data-testid="library-sidebar"]');
    expect(sidebar.attributes("style")).toContain("260px");
    const reader = wrapper.find('[data-testid="reader-pane"]');
    expect(reader.attributes("style")).toContain("flex: 1 1 auto");
    expect(reader.attributes("style")).toContain("min-width: 0");
  });

  it("AI 栏默认展开且固定 340px", () => {
    const wrapper = mount(App);
    const aiPanel = wrapper.find('[data-testid="ai-panel"]');
    expect(aiPanel.attributes("style")).toContain("340px");
  });

  it("点击收起按钮折叠 AI 栏，出现窄竖栏入口", async () => {
    const wrapper = mount(App);
    await wrapper.find('[data-testid="ai-panel-collapse"]').trigger("click");
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="ai-panel-rail"]').exists()).toBe(true);
    expect(panelOpen.value).toBe(false);
  });

  it("点击展开按钮恢复 AI 栏", async () => {
    const wrapper = mount(App);
    await wrapper.find('[data-testid="ai-panel-collapse"]').trigger("click");
    await wrapper.find('[data-testid="ai-panel-expand"]').trigger("click");
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="ai-panel-rail"]').exists()).toBe(false);
  });

  it("AI 栏收着的时候别处把它拉开（划选「解释 / 提问」），界面跟着展开", async () => {
    panelOpen.value = false;
    const wrapper = mount(App);
    expect(wrapper.find('[data-testid="ai-panel-rail"]').exists()).toBe(true);

    panelOpen.value = true;
    await Promise.resolve();
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(true);
  });

  it("没有打开文献时 AI 栏提示先打开一篇", () => {
    const wrapper = mount(App);
    expect(wrapper.find('[data-testid="ai-panel-no-paper"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="chat-panel"]').exists()).toBe(false);
  });
});

describe("AiPanel 组件", () => {
  it("open=false 时只渲染窄竖栏并向父组件发出 update:open", async () => {
    const wrapper = mount(AiPanel, { props: { open: false } });
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="ai-panel-rail"]').exists()).toBe(true);

    await wrapper.find('[data-testid="ai-panel-expand"]').trigger("click");
    expect(wrapper.emitted("update:open")?.[0]).toEqual([true]);
  });

  it("open=true 时点击收起按钮发出 update:open=false", async () => {
    const wrapper = mount(AiPanel, { props: { open: true } });
    await wrapper.find('[data-testid="ai-panel-collapse"]').trigger("click");
    expect(wrapper.emitted("update:open")?.[0]).toEqual([false]);
  });
});
