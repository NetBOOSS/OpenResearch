import { reactive } from "vue";
import { describe, expect, it } from "vitest";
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
    // 最小可读字号（原文字号 10 × 0.36 = 3.6pt，R6-B/D5 起再小一档）也按缩放换算成像素，挂在块上供实测收字号时用。
    expect(block.attributes("data-min-font")).toBe("5.4");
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
