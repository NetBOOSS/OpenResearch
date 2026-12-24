import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import SelectionToolbar from "../SelectionToolbar.vue";

enableAutoUnmount(afterEach);

function fakeSelection(options: {
  collapsed: boolean;
  inTextLayer: boolean;
  text: string;
  rect?: { top: number; bottom: number; left: number; width: number };
}) {
  const layerEl = options.inTextLayer
    ? { closest: (sel: string) => (sel === ".textLayer" ? {} : null) }
    : null;
  const parentElement = options.inTextLayer
    ? { closest: (sel: string) => (sel === ".textLayer" ? {} : null) }
    : { closest: () => null };
  return {
    isCollapsed: options.collapsed,
    rangeCount: options.collapsed ? 0 : 1,
    anchorNode: { parentElement },
    toString: () => options.text,
    getRangeAt: () => ({
      getBoundingClientRect: () => options.rect ?? { top: 100, bottom: 120, left: 50, width: 200 },
    }),
    _layerEl: layerEl,
  };
}

describe("SelectionToolbar T4.5", () => {
  let originalGetSelection: typeof document.getSelection;

  beforeEach(() => {
    originalGetSelection = document.getSelection.bind(document);
  });

  afterEach(() => {
    document.getSelection = originalGetSelection;
    vi.unstubAllGlobals();
  });

  function stubSelection(sel: unknown) {
    document.getSelection = () => sel as ReturnType<typeof document.getSelection>;
  }

  it("文本层内选中后 mouseup 显示浮条，点按钮 emit 动作与文本", async () => {
    stubSelection(
      fakeSelection({ collapsed: false, inTextLayer: true, text: "Attention mechanism" }),
    );
    const wrapper = mount(SelectionToolbar);
    document.dispatchEvent(new MouseEvent("mouseup"));
    await flushPromises();

    expect(wrapper.find('[data-testid="selection-toolbar"]').exists()).toBe(true);

    await wrapper.find('[data-testid="selection-translate"]').trigger("click");
    expect(wrapper.emitted("action")?.[0]).toEqual(["translate", "Attention mechanism"]);
    // 点击后浮条收起。
    expect(wrapper.find('[data-testid="selection-toolbar"]').exists()).toBe(false);

    // 另两个按钮。
    document.dispatchEvent(new MouseEvent("mouseup"));
    await flushPromises();
    await wrapper.find('[data-testid="selection-explain"]').trigger("click");
    expect(wrapper.emitted("action")?.[1]).toEqual(["explain", "Attention mechanism"]);
    document.dispatchEvent(new MouseEvent("mouseup"));
    await flushPromises();
    await wrapper.find('[data-testid="selection-ask"]').trigger("click");
    expect(wrapper.emitted("action")?.[2]).toEqual(["ask", "Attention mechanism"]);
  });

  it("选区折叠（无选中）或不在文本层内时不显示", async () => {
    const wrapper = mount(SelectionToolbar);

    stubSelection(fakeSelection({ collapsed: true, inTextLayer: true, text: "" }));
    document.dispatchEvent(new MouseEvent("mouseup"));
    await flushPromises();
    expect(wrapper.find('[data-testid="selection-toolbar"]').exists()).toBe(false);

    // 选中文本但不属于 PDF 文本层（例如普通 UI 文本）。
    stubSelection(fakeSelection({ collapsed: false, inTextLayer: false, text: "some ui text" }));
    document.dispatchEvent(new MouseEvent("mouseup"));
    await flushPromises();
    expect(wrapper.find('[data-testid="selection-toolbar"]').exists()).toBe(false);
  });

  it("纯空白选择不显示", async () => {
    stubSelection(fakeSelection({ collapsed: false, inTextLayer: true, text: "   " }));
    const wrapper = mount(SelectionToolbar);
    document.dispatchEvent(new MouseEvent("mouseup"));
    await flushPromises();
    expect(wrapper.find('[data-testid="selection-toolbar"]').exists()).toBe(false);
  });
});
