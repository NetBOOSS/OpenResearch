import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { reactive } from "vue";
import TranslationPinRail from "../TranslationPinRail.vue";
import {
  selectionPins,
  useSelectionTranslations,
  type PinnedTranslation,
} from "../../../ai/selectionTranslation";

enableAutoUnmount(afterEach);

function pin(overrides: Partial<PinnedTranslation>): PinnedTranslation {
  return reactive({
    id: selectionPins.items.length + 1,
    source: "attention is all you need",
    content: "注意力就是你所需要的一切。",
    status: "done",
    error: "",
    pageNumber: 2,
    start: 3,
    end: 27,
    quote: null,
    ...overrides,
  }) as PinnedTranslation;
}

/** 等够 n 条译文渲染出来（异步组件）。 */
async function settle(wrapper: VueWrapper, n: number) {
  for (let round = 0; round < 200; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    await flushPromises();
    if (wrapper.findAll(".pin-seg .trans-dst .md").length >= n) {
      return;
    }
  }
}

beforeEach(() => {
  useSelectionTranslations(1);
  useSelectionTranslations(null);
});

afterEach(() => {
  useSelectionTranslations(null);
});

describe("TranslationPinRail：对照栏（三期 R4/T7）", () => {
  it("竖着列出固定下来的几条（原文在上、译文在下），头上写着几段", async () => {
    selectionPins.items.push(
      pin({ id: 1, source: "attention is all you need" }),
      pin({ id: 2, source: "recurrent neural networks", content: "循环神经网络" }),
    );
    const wrapper = mount(TranslationPinRail);
    await settle(wrapper, 2);

    expect(wrapper.find('[data-testid="translation-pin-count"]').text()).toBe("已固定 2 段");
    expect(
      wrapper
        .findAll(".pin-seg")
        .map((item) => [item.find(".trans-src").text(), item.find(".trans-dst .md").text()]),
    ).toEqual([
      ["attention is all you need", "注意力就是你所需要的一切。"],
      ["recurrent neural networks", "循环神经网络"],
    ]);
    expect(wrapper.find('[data-testid="translation-pin-2"]').exists()).toBe(true);
  });

  it("单条可关：只拿掉那一条，计数跟着变", async () => {
    selectionPins.items.push(pin({ id: 1 }), pin({ id: 2 }), pin({ id: 3 }));
    const wrapper = mount(TranslationPinRail);
    await flushPromises();

    await wrapper.findAll('[data-testid="translation-pin-close"]')[1]!.trigger("click");
    await flushPromises();
    expect(selectionPins.items.map((item) => item.id)).toEqual([1, 3]);
    expect(wrapper.find('[data-testid="translation-pin-count"]').text()).toBe("已固定 2 段");
    expect(wrapper.find('[data-testid="translation-pin-2"]').exists()).toBe(false);
  });

  it("还在译的那一条显示「正在翻译…」并接着长；译失败的显示原因", async () => {
    const streaming = pin({ id: 1, content: "", status: "streaming" });
    selectionPins.items.push(
      streaming,
      pin({ id: 2, content: "", status: "error", error: "网络错误：连接被拒绝。" }),
    );
    const wrapper = mount(TranslationPinRail);
    await flushPromises();

    expect(wrapper.find('[data-testid="translation-pin-1-waiting"]').text()).toBe("正在翻译…");
    expect(wrapper.find('[data-testid="translation-pin-2-error"]').text()).toBe(
      "网络错误：连接被拒绝。",
    );

    streaming.content = "注意力";
    await settle(wrapper, 1);
    expect(wrapper.find('[data-testid="translation-pin-1"] .trans-dst .md').text()).toBe("注意力");
    expect(wrapper.find('[data-testid="translation-pin-1-waiting"]').exists()).toBe(false);
  });
});
