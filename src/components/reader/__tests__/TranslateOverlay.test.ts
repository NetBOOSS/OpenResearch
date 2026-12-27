import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import TranslateOverlay from "../TranslateOverlay.vue";
import {
  closeSelectionTranslation,
  selection,
  selectionPins,
  useSelectionTranslations,
} from "../../../ai/selectionTranslation";

enableAutoUnmount(afterEach);

/** 译文是异步加载的 Markdown 组件渲染的：等它出现。 */
async function settle(wrapper: VueWrapper, selector: string) {
  for (let round = 0; round < 200; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    await flushPromises();
    if (wrapper.find(selector).exists()) {
      return;
    }
  }
}

/** 按一次划选翻译刚发生时的样子打开翻译卡。 */
function openCard(overrides: Partial<typeof selection> = {}) {
  Object.assign(selection, {
    open: true,
    source: "attention is all you need",
    content: "",
    status: "streaming",
    error: "",
    left: 400,
    top: 300,
    bottom: 320,
    pinnedId: null,
    ...overrides,
  });
}

const card = (wrapper: VueWrapper) => wrapper.find('[data-testid="translate-overlay"]');
const styleOf = (wrapper: VueWrapper) => card(wrapper).attributes("style") ?? "";

beforeEach(() => {
  // 状态是模块级的：换一篇再换回来，对照栏和记着的译文都清空。
  useSelectionTranslations(1);
  useSelectionTranslations(null);
  closeSelectionTranslation();
});

afterEach(() => {
  closeSelectionTranslation();
});

describe("TranslateOverlay：划线翻译卡（T6.1；三期 R4/T7 照原型 page-5）", () => {
  it("默认不显示；开始翻译后显示眉题、原文与等待提示", async () => {
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });
    expect(card(wrapper).exists()).toBe(false);

    openCard();
    await flushPromises();
    expect(card(wrapper).exists()).toBe(true);
    expect(card(wrapper).find(".trans-head .eyebrow").text()).toBe("划线翻译");
    expect(card(wrapper).find('[data-testid="translate-overlay-source"]').text()).toBe(
      "attention is all you need",
    );
    expect(card(wrapper).find('[data-testid="translate-overlay-waiting"]').text()).toContain(
      "正在翻译",
    );
  });

  it("译文流式出现（原文在上、译文在下）", async () => {
    openCard();
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });

    selection.content = "注意力就是";
    await settle(wrapper, '[data-testid="translate-overlay-body"] .md');
    expect(wrapper.find('[data-testid="translate-overlay-body"] .md').text()).toBe("注意力就是");
    expect(wrapper.find('[data-testid="translate-overlay-waiting"]').exists()).toBe(false);

    // 原文在前、译文在后。
    const order = wrapper
      .findAll(
        '[data-testid="translate-overlay"] > .trans-src, [data-testid="translate-overlay"] > .trans-dst',
      )
      .map((item) => item.element.className);
    expect(order).toEqual(["trans-src", "trans-dst"]);

    selection.content = "注意力就是你所需要的一切。";
    selection.status = "done";
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-overlay-body"] .md').text()).toBe(
      "注意力就是你所需要的一切。",
    );
  });

  it("译文里的公式照常渲染", async () => {
    openCard({ source: "where $E = mc^2$" });
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });
    selection.content = "其中 $E = mc^2$ 是质能方程";
    await settle(wrapper, '[data-testid="translate-overlay-body"] .katex');
    expect(wrapper.find('[data-testid="translate-overlay-body"] .katex').exists()).toBe(true);
  });

  it("翻译失败：显示原因，这一条不能固定", async () => {
    openCard({ status: "error", error: "网络错误：连接被拒绝。" });
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-overlay-error"]').text()).toBe(
      "网络错误：连接被拒绝。",
    );
    expect(wrapper.find('[data-testid="translate-overlay-pin"]').attributes("disabled")).toBe("");
  });

  it("点关闭按钮、按 Esc、点卡片外面都会关闭；点卡片里面不会", async () => {
    openCard();
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });

    await wrapper.find('[data-testid="translate-overlay-body"]').trigger("mousedown");
    expect(card(wrapper).exists()).toBe(true);

    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();
    expect(card(wrapper).exists()).toBe(false);

    openCard();
    await flushPromises();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(card(wrapper).exists()).toBe(false);

    openCard();
    await flushPromises();
    await wrapper.find('[data-testid="translate-overlay-close"]').trigger("click");
    expect(card(wrapper).exists()).toBe(false);
  });

  it("卡片放在选区下面，左缘对齐选区起点", async () => {
    openCard({ left: 400, top: 300, bottom: 320 });
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });
    await flushPromises();
    expect(styleOf(wrapper)).toContain("left: 400px");
    expect(styleOf(wrapper)).toContain("top: 328px");
    expect(styleOf(wrapper)).not.toContain("bottom:");
  });

  it("选区贴近视口底部时卡片放在选区上面（贴着底边，译文变长时向上长）", async () => {
    openCard({ left: 400, top: 700, bottom: 720 });
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });
    await flushPromises();
    expect(styleOf(wrapper)).toContain(`bottom: ${window.innerHeight - 700 + 8}px`);
    expect(styleOf(wrapper)).toContain("left: 400px");
    expect(styleOf(wrapper)).not.toContain("top:");
  });

  it("卡片不出视口左右边缘", async () => {
    openCard({ left: 4 });
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });
    await flushPromises();
    expect(styleOf(wrapper)).toContain("left: 8px");

    selection.left = window.innerWidth - 10;
    await flushPromises();
    expect(styleOf(wrapper)).toContain(`left: ${window.innerWidth - 300 - 8}px`);
  });

  it("固定：点一下进对照栏（按钮亮着），再点一下取消", async () => {
    openCard({ content: "注意力就是你所需要的一切。", status: "done" });
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });
    await flushPromises();
    const pin = wrapper.find('[data-testid="translate-overlay-pin"]');

    expect(pin.attributes("aria-pressed")).toBe("false");
    await pin.trigger("click");
    expect(pin.attributes("aria-pressed")).toBe("true");
    expect(pin.classes()).toContain("is-active");
    expect(pin.attributes("title")).toBe("取消固定");
    expect(selectionPins.items).toHaveLength(1);
    expect(selectionPins.items[0]).toMatchObject({
      source: "attention is all you need",
      content: "注意力就是你所需要的一切。",
      status: "done",
    });
    expect(selection.pinnedId).toBe(selectionPins.items[0]!.id);

    await pin.trigger("click");
    expect(pin.attributes("aria-pressed")).toBe("false");
    expect(pin.attributes("title")).toBe("固定成侧边对照栏");
    expect(selectionPins.items).toHaveLength(0);
    expect(selection.pinnedId).toBeNull();
  });

  it("组件卸载后不再监听全局事件", async () => {
    openCard();
    const wrapper = mount(TranslateOverlay, { attachTo: document.body });
    wrapper.unmount();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(selection.open).toBe(true);
  });
});
