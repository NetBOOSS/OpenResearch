import { afterEach, describe, expect, it } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import SelectionToolbar from "../SelectionToolbar.vue";

enableAutoUnmount(afterEach);

/** 选区的视口矩形（默认在页面中部）。 */
const RECT = { top: 100, bottom: 120, left: 50, width: 200 };

/**
 * 在真实的页面结构里造一个选区：
 * <div data-page-number="7"><div class="textLayer"><span>text</span></div></div>
 */
function selectText(
  text: string,
  options: { pageNumber?: string; inTextLayer?: boolean; rect?: typeof RECT } = {},
): HTMLElement {
  const page = document.createElement("div");
  if (options.pageNumber !== undefined) {
    page.setAttribute("data-page-number", options.pageNumber);
  }
  const layer = document.createElement("div");
  layer.className = options.inTextLayer === false ? "plain-text" : "textLayer";
  const span = document.createElement("span");
  span.textContent = text;
  layer.appendChild(span);
  page.appendChild(layer);
  document.body.appendChild(page);

  const range = document.createRange();
  range.selectNodeContents(span);
  const rect = options.rect ?? RECT;
  // jsdom 不排版，没有 Range.getBoundingClientRect：直接给这一个选区矩形。
  Object.defineProperty(range, "getBoundingClientRect", {
    value: () => ({
      ...rect,
      right: rect.left + rect.width,
      height: rect.bottom - rect.top,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    }),
  });
  document.getSelection()?.removeAllRanges();
  document.getSelection()?.addRange(range);
  return page;
}

async function mouseup() {
  document.dispatchEvent(new MouseEvent("mouseup"));
  await flushPromises();
}

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  document.body.innerHTML = "";
});

describe("SelectionToolbar：浮条与动作", () => {
  it("文本层内选中后 mouseup 显示浮条，点按钮 emit 动作、文本、选区位置与页码", async () => {
    selectText("Attention mechanism", { pageNumber: "7" });
    const wrapper = mount(SelectionToolbar);
    await mouseup();

    expect(wrapper.find('[data-testid="selection-toolbar"]').exists()).toBe(true);

    await wrapper.find('[data-testid="selection-translate"]').trigger("click");
    expect(wrapper.emitted("action")?.[0]).toEqual([
      "translate",
      "Attention mechanism",
      { left: 150, top: 100, bottom: 120, pageNumber: 7 },
    ]);
    // 点击后浮条收起。
    expect(wrapper.find('[data-testid="selection-toolbar"]').exists()).toBe(false);

    // 另两个按钮带同样的位置信息。
    await mouseup();
    await wrapper.find('[data-testid="selection-explain"]').trigger("click");
    expect(wrapper.emitted("action")?.[1]?.slice(0, 2)).toEqual(["explain", "Attention mechanism"]);
    await mouseup();
    await wrapper.find('[data-testid="selection-ask"]').trigger("click");
    expect(wrapper.emitted("action")?.[2]).toEqual([
      "ask",
      "Attention mechanism",
      { left: 150, top: 100, bottom: 120, pageNumber: 7 },
    ]);
  });

  it("找不到所在页时页码为 null", async () => {
    selectText("some text");
    const wrapper = mount(SelectionToolbar);
    await mouseup();
    await wrapper.find('[data-testid="selection-translate"]').trigger("click");
    expect(wrapper.emitted("action")?.[0]?.[2]).toMatchObject({ pageNumber: null });
  });

  it("选区折叠（无选中）或不在文本层内时不显示", async () => {
    const wrapper = mount(SelectionToolbar);

    document.getSelection()?.removeAllRanges();
    await mouseup();
    expect(wrapper.find('[data-testid="selection-toolbar"]').exists()).toBe(false);

    // 选中文本但不属于 PDF 文本层（例如普通 UI 文本）。
    selectText("some ui text", { inTextLayer: false });
    await mouseup();
    expect(wrapper.find('[data-testid="selection-toolbar"]').exists()).toBe(false);
  });

  it("纯空白选择不显示", async () => {
    selectText("   ");
    const wrapper = mount(SelectionToolbar);
    await mouseup();
    expect(wrapper.find('[data-testid="selection-toolbar"]').exists()).toBe(false);
  });

  it("浮条放在选区上方（离选区 40px）；选区贴近视口顶部时放下方", async () => {
    selectText("Attention mechanism", { pageNumber: "7" });
    const wrapper = mount(SelectionToolbar);
    await mouseup();
    expect(wrapper.find('[data-testid="selection-toolbar"]').attributes("style")).toContain(
      "top: 60px",
    );
    // 原型：浮条左缘对齐选区起点。
    expect(wrapper.find('[data-testid="selection-toolbar"]').attributes("style")).toContain(
      "left: 50px",
    );

    selectText("Attention mechanism", {
      pageNumber: "7",
      rect: { top: 30, bottom: 50, left: 50, width: 200 },
    });
    await mouseup();
    expect(wrapper.find('[data-testid="selection-toolbar"]').attributes("style")).toContain(
      "top: 60px",
    );
  });

  it("选区贴着左边缘：浮条至少离视口边 8px（内容不伸出显示范围）", async () => {
    selectText("Attention mechanism", {
      pageNumber: "7",
      rect: { top: 100, bottom: 120, left: 4, width: 40 },
    });
    const wrapper = mount(SelectionToolbar);
    await mouseup();
    expect(wrapper.find('[data-testid="selection-toolbar"]').attributes("style")).toContain(
      "left: 8px",
    );
  });

  it("「加备注」也带上选区位置与页码（备注输入浮层落在选区行尾）", async () => {
    selectText("Attention mechanism", { pageNumber: "7" });
    const wrapper = mount(SelectionToolbar);
    await mouseup();
    expect(wrapper.text()).toContain("加备注");
    expect(wrapper.text()).toContain("问 AI");
    await wrapper.find('[data-testid="selection-note"]').trigger("click");
    expect(wrapper.emitted("action")?.[0]).toEqual([
      "note",
      "Attention mechanism",
      { left: 150, top: 100, bottom: 120, pageNumber: 7 },
    ]);
  });
});
