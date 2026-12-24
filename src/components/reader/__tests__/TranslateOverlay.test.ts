import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import TranslateOverlay from "../TranslateOverlay.vue";
import { closeSelectionTranslation, selection } from "../../../ai/store";

enableAutoUnmount(afterEach);

async function settle(wrapper: VueWrapper) {
  for (let round = 0; round < 200; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    await flushPromises();
    if (wrapper.find(".overlay-body .md").exists()) {
      return;
    }
  }
}

/** 按一次划选翻译刚发生时的样子打开浮层。 */
function openOverlay(overrides: Partial<typeof selection> = {}) {
  Object.assign(selection, {
    open: true,
    source: "attention is all you need",
    content: "",
    status: "streaming",
    error: "",
    left: 400,
    top: 300,
    bottom: 320,
    ...overrides,
  });
}

beforeEach(() => {
  closeSelectionTranslation();
});

afterEach(() => {
  closeSelectionTranslation();
});

describe("TranslateOverlay：划选翻译浮层（T6.1）", () => {
  it("默认不显示；开始翻译后显示原文与等待提示", async () => {
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });
    expect(wrapper.find('[data-testid="translate-overlay"]').exists()).toBe(false);

    openOverlay();
    await flushPromises();
    const overlay = wrapper.find('[data-testid="translate-overlay"]');
    expect(overlay.exists()).toBe(true);
    expect(wrapper.find('[data-testid="translate-overlay-source"]').text()).toBe(
      "attention is all you need",
    );
    expect(wrapper.find('[data-testid="translate-overlay-waiting"]').text()).toContain("正在翻译");
    expect(wrapper.find('[data-testid="translate-overlay-state"]').text()).toBe("正在翻译…");
  });

  it("译文流式出现，状态随之变化；完成后是「译文」", async () => {
    openOverlay();
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });

    selection.content = "注意力就是";
    await settle(wrapper);
    expect(wrapper.find(".overlay-body .md").text()).toBe("注意力就是");
    expect(wrapper.find('[data-testid="translate-overlay-waiting"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="translate-overlay-state"]').text()).toBe("翻译中…");

    selection.content = "注意力就是你所需要的一切。";
    selection.status = "done";
    await flushPromises();
    expect(wrapper.find(".overlay-body .md").text()).toBe("注意力就是你所需要的一切。");
    expect(wrapper.find('[data-testid="translate-overlay-state"]').text()).toBe("译文");
  });

  it("译文里的公式照常渲染", async () => {
    openOverlay({ source: "where $E = mc^2$" });
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });
    selection.content = "其中 $E = mc^2$ 是质能方程";
    await settle(wrapper);
    expect(wrapper.find(".overlay-body .katex").exists()).toBe(true);
  });

  it("翻译失败：显示原因", async () => {
    openOverlay({ status: "error", error: "网络错误：连接被拒绝。" });
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-overlay-error"]').text()).toBe(
      "网络错误：连接被拒绝。",
    );
    expect(wrapper.find('[data-testid="translate-overlay-state"]').text()).toBe("翻译失败");
  });

  it("点关闭按钮、按 Esc、点浮层外面都会关闭；点浮层里面不会", async () => {
    openOverlay();
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });

    await wrapper.find(".overlay-body").trigger("mousedown");
    expect(wrapper.find('[data-testid="translate-overlay"]').exists()).toBe(true);

    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-overlay"]').exists()).toBe(false);

    openOverlay();
    await flushPromises();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-overlay"]').exists()).toBe(false);

    openOverlay();
    await flushPromises();
    await wrapper.find('[data-testid="translate-overlay-close"]').trigger("click");
    expect(wrapper.find('[data-testid="translate-overlay"]').exists()).toBe(false);
  });

  it("选区在页面下半部时浮层放在选区上方（贴着底边，译文变长时向上长）", async () => {
    openOverlay({ top: 500, bottom: 520 });
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });
    await flushPromises();
    const style = wrapper.find('[data-testid="translate-overlay"]').attributes("style") ?? "";
    expect(style).toContain(`bottom: ${window.innerHeight - 500 + 8}px`);
    expect(style).not.toContain("top:");
  });

  it("选区靠近顶部时浮层放在选区下方", async () => {
    openOverlay({ top: 70, bottom: 90 });
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });
    await flushPromises();
    const style = wrapper.find('[data-testid="translate-overlay"]').attributes("style") ?? "";
    expect(style).toContain("top: 98px");
    expect(style).not.toContain("bottom:");
  });

  it("浮层不出视口左右边缘", async () => {
    openOverlay({ left: 20 });
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-overlay"]').attributes("style")).toContain(
      "left: 8px",
    );

    selection.left = window.innerWidth - 10;
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-overlay"]').attributes("style")).toContain(
      `left: ${window.innerWidth - 380 - 8}px`,
    );
  });

  it("组件卸载后不再监听全局事件", async () => {
    openOverlay();
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });
    wrapper.unmount();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(selection.open).toBe(true);
  });
});
