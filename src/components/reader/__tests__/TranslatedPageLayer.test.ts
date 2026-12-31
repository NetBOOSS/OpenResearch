import { nextTick, reactive } from "vue";
import { afterEach, describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import TranslatedPageLayer from "../TranslatedPageLayer.vue";
import type { PageLayout, SegmentState } from "../../../reader/translateLayout";

const layout: PageLayout = {
  pageNumber: 3,
  pageTop: 792,
  pageBottom: 20,
  pageLeft: 0,
  pageWidth: 612,
  blocks: [
    {
      key: "3-0-0",
      sourceText: "Original paragraph 3-0-0.",
      rect: { left: 54, right: 296, top: 700, bottom: 660 },
      masks: [
        { left: 52, right: 298, top: 702, bottom: 658 },
        { left: 52, right: 298, top: 690, bottom: 646 },
      ],
      originalSize: 10,
      segmentIndex: 0,
      from: 0,
      to: 1,
      lineCount: 3,
    },
    {
      key: "3-1-0",
      sourceText: "Original paragraph 3-1-0.",
      rect: { left: 54, right: 296, top: 640, bottom: 600 },
      masks: [{ left: 52, right: 298, top: 642, bottom: 598 }],
      originalSize: 10,
      segmentIndex: 1,
      from: 0,
      to: 1,
      lineCount: 3,
    },
    {
      // 对不上任何翻译段的块（表格数字行）：不遮白、不给角标。
      key: "3-2-0",
      sourceText: "Original paragraph 3-2-0.",
      rect: { left: 54, right: 296, top: 560, bottom: 520 },
      masks: [{ left: 52, right: 298, top: 562, bottom: 518 }],
      originalSize: 10,
      segmentIndex: null,
      from: 0,
      to: 0,
      lineCount: 3,
    },
    {
      // 原文字号很小、译文很长的块：缩到最小字号仍然放不下 → 截断 +「展开」。
      key: "3-3-0",
      sourceText: "Original paragraph 3-3-0.",
      rect: { left: 320, right: 520, top: 700, bottom: 690 },
      masks: [{ left: 318, right: 522, top: 701, bottom: 688 }],
      originalSize: 6,
      segmentIndex: 0,
      from: 0,
      to: 1,
      lineCount: 1,
    },
  ],
};

const segments: SegmentState[] = [
  { status: "done", translatedText: "第一段的译文。" },
  { status: "pending", translatedText: "" },
];

function mountLayer(
  overrides: Partial<{ layout: PageLayout; scale: number; segments: SegmentState[] }> = {},
) {
  return mount(TranslatedPageLayer, {
    props: {
      layout: overrides.layout ?? layout,
      scale: overrides.scale ?? 1.5,
      segments: overrides.segments ?? segments,
    },
  });
}

describe("TranslatedPageLayer（排版保真的单页覆盖层）", () => {
  it("已译块：遮白矩形按块给出、译文按比例定位，字号随缩放换算成像素", () => {
    const wrapper = mountLayer();
    const layer = wrapper.find('[data-testid="translate-layer-3"]');
    expect(layer.exists()).toBe(true);
    // 遮白只有已译的块画：块 0 两条 + 块 3 一条（截断块也有译文）；待译的块 1 和无段的块 2 不画。
    expect(wrapper.findAll(".translate-mask")).toHaveLength(3);
    const block = wrapper.find('[data-block="3-0-0"]');
    expect(block.text()).toContain("第一段的译文。");
    // scale 1.5：left = 54×1.5，top = (792−700)×1.5，宽高同理（宽 = (296−54)×1.5）。
    expect(block.attributes("style")).toContain("left: 81px;");
    expect(block.attributes("style")).toContain("top: 138px;");
    expect(block.attributes("style")).toContain("width: 363px;");
    expect(block.attributes("style")).toContain("height: 60px;");
    // 字号 ≤ 原文字号 × 缩放。
    const fontSize = Number(block.attributes("style")!.match(/font-size: ([\d.]+)px/)?.[1]);
    expect(fontSize).toBeGreaterThan(0);
    expect(fontSize).toBeLessThanOrEqual(10 * 1.5 + 0.001);
    // 应用耗时读数挂在根元素上。
    expect(Number(layer.attributes("data-apply-ms"))).toBeGreaterThanOrEqual(0);
    // 最小可读字号（原文字号 10 × 0.5 = 5pt，R7/F8 PM 拍板 0.36 → 0.5）也按缩放换算成像素，挂在块上供实测收字号时用。
    expect(block.attributes("data-min-font")).toBe("7.5");
  });

  it("待译块：原文不遮白，右上角给「待译」角标；对不上段的块什么都不给", () => {
    const wrapper = mountLayer();
    expect(wrapper.find('[data-testid="translate-badge-pending"]').exists()).toBe(true);
    const badge = wrapper.find('[data-testid="translate-badge-pending"]');
    expect(badge.text()).toBe("待译");
    // 待译块的遮白不出现（原文留在画布上），块本身也不渲染（v-if，译完才上屏）。
    expect(wrapper.findAll(".translate-mask")).toHaveLength(3);
    expect(wrapper.find('[data-block="3-1-0"]').exists()).toBe(false);
    // 无段的块：没有块文本也没有角标。
    expect(wrapper.find('[data-block="3-2-0"]').exists()).toBe(false);
  });

  it("译中的块给「译中…」角标", () => {
    const wrapper = mountLayer({
      segments: [segments[0]!, { status: "running", translatedText: "" }],
    });
    expect(wrapper.find('[data-testid="translate-badge-running"]').text()).toBe("译中…");
    expect(wrapper.find('[data-testid="translate-badge-pending"]').exists()).toBe(false);
  });

  it("段译完了：遮白和译文马上替换上来，角标消失（已译段即时上屏；store 里是原地改的）", async () => {
    // 与 PdfReader 的用法一致：传进去的是 store 里那个数组本身，译完只改其中一项（引用不变）。
    const states = reactive<SegmentState[]>([
      { status: "done", translatedText: "第一段的译文。" },
      { status: "pending", translatedText: "" },
    ]);
    const wrapper = mount(TranslatedPageLayer, {
      props: { layout, scale: 1.5, segments: states },
    });
    expect(wrapper.find('[data-testid="translate-badge-pending"]').exists()).toBe(true);
    expect(wrapper.find('[data-block="3-1-0"]').exists()).toBe(false);

    states[1]!.status = "done";
    states[1]!.translatedText = "第二段也译好了。";
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[data-testid="translate-badge-pending"]').exists()).toBe(false);
    const block = wrapper.find('[data-block="3-1-0"]');
    expect(block.exists()).toBe(true);
    expect(block.isVisible()).toBe(true);
    expect(block.text()).toContain("第二段也译好了。");
    // 遮白跟着出现。
    expect(wrapper.findAll(".translate-mask")).toHaveLength(4);
  });

  it("截断块：末行淡出并带「展开」按钮，点开是贴着块的浮层（不推挤版面），能收起", async () => {
    // 这一块只拿到所在翻译段的前一半（合并段分摊）：块里是切过的，浮层里要是整段。
    const partial: PageLayout = {
      ...layout,
      blocks: layout.blocks.map((block) =>
        block.key === "3-3-0" ? { ...block, from: 0, to: 0.5 } : block,
      ),
    };
    // R6-B/D5 高度预算加倍后，要更长的译文才估出「截断」。
    const full = "很长的译文。".repeat(140);
    const wrapper = mountLayer({
      layout: partial,
      segments: [
        { status: "done", translatedText: full },
        { status: "pending", translatedText: "" },
      ],
    });
    const block = wrapper.find('[data-block="3-3-0"]');
    expect(block.classes()).toContain("truncated");
    // 点的是这一块自己的「展开」（第一块同样放不下，也有一个按钮）。
    const button = block.find('[data-testid="translate-expand"]');
    expect(button.exists()).toBe(true);
    expect(wrapper.find('[data-testid="translate-popover-text"]').exists()).toBe(false);
    await button.trigger("click");
    const popover = wrapper.find('[data-testid="translate-popover-text"]');
    expect(popover.exists()).toBe(true);
    // 浮层里是整段完整译文（140 句），块里只有前一半（70 句），还放不下。
    expect(popover.text()).toBe(full);
    expect(block.text().replace(/\s+/gu, "")).toBe("很长的译文。".repeat(70) + "⋯");
    await wrapper.find('[data-testid="translate-popover-close"]').trigger("click");
    expect(wrapper.find('[data-testid="translate-popover-text"]').exists()).toBe(false);
  });

  it("译文里的行内公式切成片段：公式交给渲染层（带 TeX 的占位元素），正文照排", async () => {
    // 这一块要估出「截断」才有「展开」浮层可开：R6-B/D5 高度预算加倍后加长到放不下两倍高。
    const full = "其中 $h_i^{(l+1)}$ 是下一层的隐藏状态。" + "说明文字很长。".repeat(120);
    const wrapper = mountLayer({
      segments: [{ status: "done", translatedText: full }, segments[1]!],
    });
    const math = wrapper.findAll('[data-block="3-0-0"] .math[data-tex]');
    expect(math.map((el) => el.attributes("data-tex"))).toEqual(["h_i^{(l+1)}"]);
    // 源码不作为正文露出来：块里公式占位元素之外只有正文。
    const blockText = wrapper
      .find('[data-block="3-0-0"]')
      .text()
      .replace(wrapper.find('[data-block="3-0-0"] .math')!.text(), "");
    expect(blockText.startsWith("其中 ")).toBe(true);
    expect(blockText).not.toContain("$");
    // 「展开」浮层里是整段译文，同样带公式占位元素。
    await wrapper.find('[data-block="3-3-0"] [data-testid="translate-expand"]').trigger("click");
    const popoverMath = wrapper.findAll('[data-testid="translate-popover-text"] .math[data-tex]');
    expect(popoverMath.map((el) => el.attributes("data-tex"))).toEqual(["h_i^{(l+1)}"]);
    expect(wrapper.find('[data-testid="translate-popover-text"]').text().startsWith("其中 ")).toBe(
      true,
    );
  });

  it("v0.4.6 第 4 条：脚注段的编号按上标排（sup 片段），不并入正文；「展开」浮层里同样带着", async () => {
    const footLayout: PageLayout = {
      ...layout,
      blocks: [
        {
          ...layout.blocks[0]!,
          sourceText:
            "2 Note that this represents a simplification of the message passing network.",
          footnote: "2",
          leadingMarker: "2",
        },
        { ...layout.blocks[3]!, footnote: "2", leadingMarker: "2" },
      ],
    };
    // 模型把编号照抄成上标 ²：块里只排一个上标 2，后面直接是正文。
    const translated =
      "² 注意，这是对消息传递神经网络的一种简化，足以把上述模型作为特例包含在内。" +
      "补充说明。".repeat(60);
    const wrapper = mountLayer({
      layout: footLayout,
      segments: [{ status: "done", translatedText: translated }, segments[1]!],
    });
    const block = wrapper.find('[data-block="3-0-0"]');
    const sup = block.find("sup.translate-fn");
    expect(sup.exists()).toBe(true);
    expect(sup.text()).toBe("2");
    expect(block.find("sup").exists()).toBe(true);
    expect(block.text().startsWith("2 注意，这是")).toBe(true);
    expect(block.text()).not.toContain("²");
    expect(block.text()).not.toContain("[^2]");
    expect(block.text()).toBe(translated.replace("²", "2"));
    // 浮层里是整段译文，开头同样是上标编号。
    await wrapper.find('[data-block="3-3-0"] [data-testid="translate-expand"]').trigger("click");
    const popover = wrapper.find('[data-testid="translate-popover-text"]');
    expect(popover.find("sup.translate-fn").text()).toBe("2");
    expect(popover.text().startsWith("2 注意，这是")).toBe(true);
  });

  it("页面范围带左边距（裁切过的页）：横向按 pageLeft 换算，纵向按 pageTop 换算", () => {
    const cropped: PageLayout = { ...layout, pageTop: 800, pageLeft: 20, pageWidth: 572 };
    const wrapper = mountLayer({ layout: cropped, scale: 1.5 });
    const block = wrapper.find('[data-block="3-0-0"]');
    const style = block.attributes("style")!;
    // left = (54 − 20) × 1.5；top = (800 − 700) × 1.5。
    expect(style).toContain("left: 51px;");
    expect(style).toContain("top: 150px;");
    // 遮白矩形走同一套换算：52 → (52 − 20) × 1.5。
    expect(wrapper.findAll(".translate-mask")[0]!.attributes("style")).toContain("left: 48px;");
  });

  it("缩放变了：块的位置和字号跟着重算（只换 DOM，不重建几何）", async () => {
    const wrapper = mountLayer();
    await wrapper.setProps({ scale: 2 });
    const block = wrapper.find('[data-block="3-0-0"]');
    expect(block.attributes("style")).toContain("left: 108px;");
    expect(block.attributes("style")).toContain("top: 184px;");
    const fontSize = Number(block.attributes("style")!.match(/font-size: ([\d.]+)px/)?.[1]);
    expect(fontSize).toBeGreaterThan(10);
  });
});

// ---------- R7/F5：按 DOM 实测收字号（不许断句） ----------

/**
 * 模拟排版（jsdom 没有排版）：给译文块按样式里的宽高、字号报可见高与内容高——
 * 每行装得下的字数 = 宽 ÷（字号 × 1.02 × wide），行高 = 字号 × 1.5。wide 调大 = 字体换上来后字变宽。
 * lie：每块前 lie 次读内容高时少报一半（量的时候和最后画出来的不一样）。
 */
function stubBoxLayout() {
  const state = { wide: 1, lie: 0 };
  const reads = new Map<HTMLElement, number>();
  const textUnits = (el: HTMLElement) =>
    [...(el.textContent ?? "").replace(/⋯/g, "")].reduce(
      (sum, ch) => sum + (/[\u4e00-\u9fff]/.test(ch) ? 1 : 0.5),
      0,
    );
  const oneLine = (el: HTMLElement) => el.hasAttribute("data-one-line");
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute("data-block") ? Math.floor(parseFloat(this.style.height)) : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute("data-block") ? Math.floor(parseFloat(this.style.width)) : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.hasAttribute("data-block")) {
        return 0;
      }
      const size = parseFloat(this.style.fontSize);
      // 一行的块（R7/F8）不折行：高度就是一行行高，放不放得下看宽度。
      if (oneLine(this)) {
        return Math.ceil(size * 1.5);
      }
      const perLine = Math.max(
        1,
        Math.floor(parseFloat(this.style.width) / (size * 1.02 * state.wide)),
      );
      const lines = Math.max(1, Math.ceil(textUnits(this) / perLine));
      const height = Math.ceil(lines * size * 1.5);
      const seen = (reads.get(this) ?? 0) + 1;
      reads.set(this, seen);
      return seen <= state.lie ? Math.ceil(height / 2) : height;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.hasAttribute("data-block")) {
        return 0;
      }
      const size = parseFloat(this.style.fontSize);
      return Math.ceil(textUnits(this) * size * 1.02 * state.wide);
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetTop", {
    configurable: true,
    get(this: HTMLElement) {
      return parseFloat(this.style.top) || 0;
    },
  });
  return {
    state,
    fits: (el: HTMLElement) =>
      oneLine(el)
        ? el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight + 1
        : el.scrollHeight <= el.clientHeight + 1,
    restore() {
      delete proto.clientHeight;
      delete proto.clientWidth;
      delete proto.scrollHeight;
      delete proto.scrollWidth;
      delete proto.offsetTop;
    },
  };
}

async function settle() {
  for (let round = 0; round < 6; round += 1) {
    await nextTick();
    await Promise.resolve();
  }
}

describe("TranslatedPageLayer 按 DOM 实测收字号（R7/F5：宁可块加高也不许断句）", () => {
  const box = (left: number, right: number, top: number, bottom: number) => ({
    left,
    right,
    top,
    bottom,
  });
  /**
   * 一页五块（scale 1，页高 800，原文字号都是 10，最小可读 0.5 × 10 = 5px）：
   * 甲 = 四行译文装进两行高的块（收字号）；乙 / 戊 = 单行块（乙小幅加高、戊收字号后一行放下）；
   * 丙 / 丁 = 多行块最小字号也装不下的长译文（丙不设上限加高、丁贴着页底走截断）。
   */
  const fitLayout: PageLayout = {
    pageNumber: 1,
    pageTop: 800,
    pageBottom: 0,
    pageLeft: 0,
    pageWidth: 612,
    blocks: [
      {
        key: "1-0-0",
        sourceText: "a",
        rect: box(54, 254, 700, 660),
        masks: [],
        originalSize: 10,
        segmentIndex: 0,
        from: 0,
        to: 1,
        lineCount: 3,
      },
      {
        key: "1-1-0",
        sourceText: "b",
        rect: box(54, 354, 500, 487.5),
        masks: [],
        originalSize: 10,
        segmentIndex: 1,
        from: 0,
        to: 1,
        lineCount: 1,
      },
      {
        key: "1-4-0",
        sourceText: "e",
        rect: box(320, 420, 500, 487.5),
        masks: [],
        originalSize: 10,
        segmentIndex: 4,
        from: 0,
        to: 1,
        lineCount: 1,
      },
      {
        key: "1-2-0",
        sourceText: "c",
        rect: box(54, 154, 600, 580),
        masks: [],
        originalSize: 10,
        segmentIndex: 2,
        from: 0,
        to: 1,
        lineCount: 2,
      },
      {
        key: "1-3-0",
        sourceText: "d",
        rect: box(54, 154, 30, 10),
        masks: [],
        originalSize: 10,
        segmentIndex: 3,
        from: 0,
        to: 1,
        lineCount: 2,
      },
    ],
  };
  const fitSegments: SegmentState[] = [
    { status: "done", translatedText: "甲".repeat(70) },
    { status: "done", translatedText: "标题一。" },
    { status: "done", translatedText: "丙".repeat(400) },
    { status: "done", translatedText: "丁".repeat(400) },
    { status: "done", translatedText: "戊".repeat(15) },
  ];
  let model: ReturnType<typeof stubBoxLayout> | null = null;

  afterEach(() => {
    model?.restore();
    model = null;
    delete (document as { fonts?: unknown }).fonts;
  });

  async function mountFitted() {
    model = stubBoxLayout();
    const wrapper = mount(TranslatedPageLayer, {
      props: { layout: fitLayout, scale: 1, segments: fitSegments },
    });
    await settle();
    const block = (key: string) => wrapper.find(`[data-block="${key}"]`);
    const fontOf = (key: string) =>
      Number.parseFloat((block(key).element as HTMLElement).style.fontSize);
    const heightOf = (key: string) => (block(key).element as HTMLElement).style.height;
    return { wrapper, block, fontOf, heightOf };
  }

  it("收下来的字号留在 DOM 上（活得过收完之后的那次重渲染）：装不下的块按收下来的字号完整显示", async () => {
    const { block, fontOf, heightOf } = await mountFitted();
    // 估算是 10px（按两倍高度估的），块里只放得下两行：收到 8.1px 排三行。
    expect(block("1-0-0").attributes("data-font")).toBe("10");
    expect(Math.abs(fontOf("1-0-0") - 8.1)).toBeLessThan(0.06);
    expect(heightOf("1-0-0")).toBe("40px");
    expect(model!.fits(block("1-0-0").element as HTMLElement)).toBe(true);
    expect(block("1-0-0").classes()).not.toContain("truncated");
    expect(block("1-0-0").text()).toBe("甲".repeat(70));
  });

  it("收字号找的是放得下的最大字号：两行并成一行的块不按「可见高 ÷ 内容高」一步收过头", async () => {
    const { block, fontOf } = await mountFitted();
    // 估算 8.25px 下两行（25px），块只有一行高（12px）：按比例一步收是 4px 出头；
    // 字一小米数并成一行，放得下的最大字号有 6.5px。
    expect(block("1-4-0").attributes("data-font")).toBe("8.25");
    expect(fontOf("1-4-0")).toBeGreaterThan(6);
    expect(fontOf("1-4-0")).toBeLessThan(7);
    expect(model!.fits(block("1-4-0").element as HTMLElement)).toBe(true);
    expect(block("1-4-0").classes()).not.toContain("stretched");
  });

  it("只差不到四分之一行的块（单行块的一行行高）不缩字号：小幅加高，透明不补白", async () => {
    const { block, fontOf, heightOf } = await mountFitted();
    // 原版行框 12.5px 高，10px 的译文一行要 15px：差 3px——字号不动，块加高到 17px。
    expect(fontOf("1-1-0")).toBe(10);
    expect(heightOf("1-1-0")).toBe("17px");
    expect(block("1-1-0").classes()).toContain("stretched");
    expect(block("1-1-0").classes()).not.toContain("grown");
    expect(block("1-1-0").classes()).not.toContain("truncated");
  });

  it("缩到最小可读字号还放不下：块往下加高到装得下为止，不设两倍上限，也不截断", async () => {
    const { block, fontOf, heightOf } = await mountFitted();
    // 400 字在 100px 宽的两行块里，收到最小字号 5px（R7/F8：0.5 × 原文 10）也要 22 行（165px），
    // 原高只有 20px：加高到 167px（多行块不设上限，两行变二十二行也完整显示）。
    expect(fontOf("1-2-0")).toBe(5);
    expect(heightOf("1-2-0")).toBe("167px");
    expect(block("1-2-0").classes()).toContain("grown");
    expect(block("1-2-0").classes()).not.toContain("stretched");
    expect(block("1-2-0").classes()).not.toContain("truncated");
    expect(block("1-2-0").find('[data-testid="translate-expand"]').exists()).toBe(false);
    expect(model!.fits(block("1-2-0").element as HTMLElement)).toBe(true);
    // 修前：两倍（40px）就封顶，剩下的算截断——后半段译文看不到。
    expect(block("1-2-0").text()).toBe("丙".repeat(400));
  });

  it("只有加到页底都装不下才算截断（淡出 +「展开」，浮层里是整段）", async () => {
    const { wrapper, block, heightOf } = await mountFitted();
    // 块顶离页底 30px：最多加高到 29px，165px 的译文装不下。
    expect(heightOf("1-3-0")).toBe("29px");
    expect(block("1-3-0").classes()).toContain("truncated");
    expect(block("1-3-0").find('[data-testid="translate-expand"]').exists()).toBe(true);
    await block("1-3-0").find('[data-testid="translate-expand"]').trigger("click");
    expect(wrapper.find('[data-testid="translate-popover-text"]').text()).toBe("丁".repeat(400));
  });

  it("R7/F8：原文一行的窄块宽度放不下——字号收到 0.5 倍下限就停（不出蚂蚁字），一行横排右缘截断 +「展开」，不加高", async () => {
    model = stubBoxLayout();
    // 100px 宽的一行块（原文字号 10 → 下限 5px），译文 30 个字：横排至少要 153px。
    const layout8: PageLayout = {
      pageNumber: 1,
      pageTop: 800,
      pageBottom: 0,
      pageLeft: 0,
      pageWidth: 612,
      blocks: [
        {
          key: "8-0-0",
          sourceText: "x",
          rect: box(320, 420, 480, 467.5),
          masks: [],
          originalSize: 10,
          segmentIndex: 0,
          from: 0,
          to: 1,
          lineCount: 1,
        },
      ],
    };
    const wrapper = mount(TranslatedPageLayer, {
      props: {
        layout: layout8,
        scale: 1,
        segments: [{ status: "done", translatedText: "己".repeat(30) }],
      },
    });
    await settle();
    const block = wrapper.find('[data-block="8-0-0"]');
    const el = block.element as HTMLElement;
    // 下限 0.5 × 10 = 5px：字号停在 5，不再往 3.x 缩（蚂蚁字到此为止）。
    expect(el.dataset.minFont).toBe("5");
    expect(el.style.fontSize).toBe("5px");
    // 一行横排、右缘截断：淡化方向是横向（truncated-x），不加高、不小幅加高。
    expect(block.classes()).toContain("single-line");
    expect(block.classes()).toContain("truncated");
    expect(block.classes()).toContain("truncated-x");
    expect(block.classes()).not.toContain("grown");
    expect(block.classes()).not.toContain("stretched");
    expect(el.style.height).toBe("12.5px");
    // 「展开」角标在，浮层里是整段译文。
    expect(block.find('[data-testid="translate-expand"]').exists()).toBe(true);
    await block.find('[data-testid="translate-expand"]').trigger("click");
    expect(wrapper.find('[data-testid="translate-popover-text"]').text()).toBe("己".repeat(30));
  });

  it("量的时候内容高少报了：渲染落定后的复查发现还装不下，再收一轮", async () => {
    model = stubBoxLayout();
    model.state.lie = 1;
    const wrapper = mount(TranslatedPageLayer, {
      props: { layout: fitLayout, scale: 1, segments: fitSegments },
    });
    await settle();
    const a = wrapper.find('[data-block="1-0-0"]');
    // 第一次读少报（30px，像是放得下）：复查读到真实的 60px，再收一次。
    expect(
      Math.abs(Number.parseFloat((a.element as HTMLElement).style.fontSize) - 8.1),
    ).toBeLessThan(0.06);
    expect(a.classes()).not.toContain("truncated");
    expect(model.fits(a.element as HTMLElement)).toBe(true);
  });

  it("字体换上来之后行数变了：字体到齐的事件到了再量一遍", async () => {
    const fonts = new EventTarget();
    Object.defineProperty(document, "fonts", { value: fonts, configurable: true });
    const { block, fontOf } = await mountFitted();
    expect(Math.abs(fontOf("1-0-0") - 8.1)).toBeLessThan(0.06);
    // 公式字体到齐：字变宽一倍，8.1px 下 70 字要五行，块只有 40px。
    model!.state.wide = 2;
    await settle();
    expect(model!.fits(block("1-0-0").element as HTMLElement)).toBe(false);
    fonts.dispatchEvent(new Event("loadingdone"));
    await settle();
    expect(fontOf("1-0-0")).toBeLessThan(8.1);
    expect(model!.fits(block("1-0-0").element as HTMLElement)).toBe(true);
    expect(block("1-0-0").classes()).not.toContain("truncated");
  });
});

/**
 * 选区级底色（P5B2/C2）：译文侧的底色不再是整块铺底，而是 rebuild 重建行时把文字片段按
 * 译文偏移切开、中间包成行内 mark；句末没有段落状态的块照旧。
 */
describe("TranslatedPageLayer：选区级底色（行内 mark）", () => {
  const withTints = (
    translatedText: string,
    tints: Array<{ color: "yellow" | "green" | "blue" | "pink"; ranges: [number, number][] }>,
  ) =>
    mount(TranslatedPageLayer, {
      props: {
        layout,
        scale: 1.5,
        segments: [{ status: "done", translatedText }],
        marks: { "3-0-0": { notes: 0, tints } },
      },
    });

  it("只给被盖住的那几个字包 mark（按范围切开正文），块本身不再铺底，文字一个不少", () => {
    const wrapper = withTints("第一段的译文。", [{ color: "green", ranges: [[2, 5]] }]);
    const block = wrapper.find('[data-block="3-0-0"]');
    expect(block.classes().some((name) => name.startsWith("tint-"))).toBe(false);
    const marks = block.findAll("mark.translate-tint");
    expect(marks).toHaveLength(1);
    expect(marks[0]!.text()).toBe("段的译");
    expect(marks[0]!.classes()).toContain("tint-green");
    // 去掉 mark 的壳：块里的文字与译文逐字相同。
    expect(block.text()).toBe("第一段的译文。");
  });

  it("同一颜色的两条范围各包一段 mark；范围外的字留在 mark 外面", () => {
    const wrapper = withTints("第一段的译文，第二句。", [
      {
        color: "blue",
        ranges: [
          [0, 2],
          [4, 6],
        ],
      },
    ]);
    const block = wrapper.find('[data-block="3-0-0"]');
    const marks = block.findAll("mark.translate-tint");
    expect(marks.map((mark) => mark.text())).toEqual(["第一", "译文"]);
    expect(marks.every((mark) => mark.classes().includes("tint-blue"))).toBe(true);
    expect(block.text()).toBe("第一段的译文，第二句。");
  });

  it("公式片段整条按覆盖染色（不在 KaTeX 生成的文字里切），正文照常切", () => {
    const wrapper = withTints("公式$x_i$在此。", [{ color: "yellow", ranges: [[4, 9]] }]);
    const block = wrapper.find('[data-block="3-0-0"]');
    // 译文：正文「公式」（0–2）、公式 $x_i$（2–7，按记号长度算）、正文「在此。」（7–10）。
    // 范围 [4,9) 从公式中间跨到正文「在此」：公式整条染色，正文只包被盖住的那两个字。
    const math = block.find(".math");
    expect(math.classes()).toContain("tint-yellow");
    const marks = block.findAll("mark.translate-tint");
    expect(marks.map((mark) => mark.text())).toEqual(["在此"]);
    expect(block.text()).toContain("公式");
  });

  it("没有底色：不产生任何 mark，文字照旧", () => {
    const wrapper = withTints("第一段的译文。", []);
    const block = wrapper.find('[data-block="3-0-0"]');
    expect(block.findAll("mark.translate-tint")).toHaveLength(0);
    expect(block.text()).toBe("第一段的译文。");
  });
});
