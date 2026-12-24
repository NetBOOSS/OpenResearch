import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import App from "../../../App.vue";
import AiPanel from "../AiPanel.vue";

describe("App 三栏布局壳", () => {
  it("渲染文献库侧栏、阅读区与 AI 栏三个区域", () => {
    const wrapper = mount(App);
    expect(
      wrapper.find('[data-testid="library-sidebar"]').exists(),
    ).toBe(true);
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
    await wrapper
      .find('[data-testid="ai-panel-collapse"]')
      .trigger("click");
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="ai-panel-rail"]').exists()).toBe(true);
  });

  it("点击展开按钮恢复 AI 栏", async () => {
    const wrapper = mount(App);
    await wrapper
      .find('[data-testid="ai-panel-collapse"]')
      .trigger("click");
    await wrapper
      .find('[data-testid="ai-panel-expand"]')
      .trigger("click");
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="ai-panel-rail"]').exists()).toBe(false);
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
    await wrapper
      .find('[data-testid="ai-panel-collapse"]')
      .trigger("click");
    expect(wrapper.emitted("update:open")?.[0]).toEqual([false]);
  });
});
