import { describe, expect, it } from "vitest";
import type { Line } from "../text";
import {
  DEFAULT_MASK_PADDING,
  detectColumns,
  fitFontSize,
  lineBoxOf,
  maskRects,
  splitParagraphByColumns,
  unionBox,
  type LineBox,
} from "../layout";

/** 一行文字：基线在 y，行首 x，行尾 endX（默认按每字符 5pt 估），字号默认 10。 */
function line(
  x: number,
  y: number,
  text: string,
  options: { endX?: number; size?: number } = {},
): Line {
  const size = options.size ?? 10;
  return {
    text,
    x,
    endX: options.endX ?? x + text.length * 5,
    y,
    size,
    leadSize: size,
    open: false,
  };
}

/** 一个段落（成员行 + 顺拼的原文）。 */
function paragraph(lines: Line[]): { text: string; top: number; bottom: number; lines: Line[] } {
  return {
    text: lines.map((item) => item.text).join(" "),
    top: Math.max(...lines.map((item) => item.y + item.size)),
    bottom: Math.min(...lines.map((item) => item.y - item.size * 0.25)),
    lines,
  };
}

/** 美国信纸页宽（PDF 用户空间，x 方向 0–612）。 */
const LETTER_WIDTH = 612;

/** 两栏正文行：左栏 54–296，右栏 312–558。 */
function twoColumnLines(rows: number): Line[] {
  const lines: Line[] = [];
  for (let i = 0; i < rows; i += 1) {
    const y = 700 - i * 12;
    lines.push(line(54, y, "left column body text line", { endX: 296 }));
    lines.push(line(312, y, "right column body text line", { endX: 558 }));
  }
  return lines;
}

const boxesOf = (lines: Line[]): LineBox[] => lines.map(lineBoxOf);

describe("bbox 聚合（行 → 段落盒）", () => {
  it("单行段落：盒 = 行矩形（上沿含上伸部，下沿含下伸部）", () => {
    const [box] = splitParagraphByColumns(
      paragraph([line(54, 700, "Title text", { endX: 200 })]),
      [],
    );
    expect(box?.box).toEqual({ left: 54, right: 200, top: 710, bottom: 697.5 });
    expect(box?.text).toBe("Title text");
  });

  it("多行段落：盒 = 成员行矩形的联合（首行的上沿、末行的下沿、左右取极值）", () => {
    const lines = [
      line(54, 700, "first line of the paragraph", { endX: 296 }),
      line(54, 688, "second line is indented a little", { endX: 290 }),
      line(64, 676, "last line", { endX: 150 }),
    ];
    const [box] = splitParagraphByColumns(paragraph(lines), []);
    expect(box?.box).toEqual({ left: 54, right: 296, top: 710, bottom: 673.5 });
    expect(box?.lines).toHaveLength(3);
  });

  it("空集合没有联合矩形；上下标行把盒撑高但不撑宽", () => {
    expect(unionBox([])).toBeNull();
    const base = lineBoxOf(line(54, 700, "x", { endX: 64 }));
    const sup = lineBoxOf(line(64, 707, "2", { endX: 71, size: 7 }));
    const union = unionBox([base.box, sup.box]);
    expect(union).toEqual({ left: 54, right: 71, top: 714, bottom: 697.5 });
  });

  it("遮白矩形逐行给：只外扩边距，不越段合并", () => {
    const lines = [
      line(54, 700, "aaaaaaaaaa", { endX: 104 }),
      line(54, 688, "bbbbbbbbbb", { endX: 104 }),
    ];
    const masks = maskRects(boxesOf(lines), DEFAULT_MASK_PADDING);
    expect(masks).toHaveLength(2);
    expect(masks[0]).toEqual({
      left: 54 - DEFAULT_MASK_PADDING.x,
      right: 104 + DEFAULT_MASK_PADDING.x,
      top: 710 + DEFAULT_MASK_PADDING.y,
      bottom: 697.5 - DEFAULT_MASK_PADDING.y,
    });
  });

  it("行矩形取行的真实横向范围（left / right）；行上没有时退回 x / endX", () => {
    // pdf.js 把上标排在整行之后才给：按到达顺序记的 endX 被改短了，right 才是这一行真正排到的地方。
    const stale = { ...line(54, 700, "x = f(a)2", { endX: 60 }), left: 54, right: 100 };
    expect(lineBoxOf(stale).box).toEqual({ left: 54, right: 100, top: 710, bottom: 697.5 });
    expect(lineBoxOf(line(54, 700, "plain")).box).toEqual({
      left: 54,
      right: 79,
      top: 710,
      bottom: 697.5,
    });
  });
});

describe("栏切分（detectColumns / splitParagraphByColumns）", () => {
  it("两栏页：左右各成一带，边界贴行簇", () => {
    const columns = detectColumns(boxesOf(twoColumnLines(20)), LETTER_WIDTH);
    expect(columns).toHaveLength(2);
    expect(columns[0]?.left).toBeCloseTo(54, 0);
    expect(columns[0]?.right).toBeCloseTo(296, 0);
    expect(columns[1]?.left).toBeCloseTo(312, 0);
    expect(columns[1]?.right).toBeCloseTo(558, 0);
  });

  it("跨栏标题混在两栏正文里：不影响认栏；标题行不属于任何栏（自成一块）", () => {
    const lines = [
      ...twoColumnLines(20),
      line(54, 740, "A Full-Width Paper Title Spans Both Columns", { endX: 558, size: 14 }),
    ];
    const columns = detectColumns(boxesOf(lines), LETTER_WIDTH);
    expect(columns).toHaveLength(2);

    const mixed = paragraph([
      line(54, 740, "A Full-Width Paper Title Spans Both Columns", { endX: 558, size: 14 }),
      line(312, 700, "right column starts under the title", { endX: 558 }),
    ]);
    const boxes = splitParagraphByColumns(mixed, columns);
    expect(boxes).toHaveLength(2);
    expect(boxes[0]?.column).toBeNull(); // 跨栏行自成一块，不被栏带裁掉
    expect(boxes[0]?.box).toEqual({ left: 54, right: 558, top: 754, bottom: 736.5 });
    expect(boxes[1]?.column).toBe(columns[1] ?? null);
    expect(boxes[1]?.box.right).toBeCloseTo(558, 0);
  });

  it("乱序并进一段的两栏文字：按栏拆成两块，矩形不横跨两栏", () => {
    // pdf.js 条目乱序时，buildLines 会把同一基线上的左右栏拼成一段；
    // 栏切分要能把它们拆回左右两块。
    const mixed = paragraph([
      line(54, 700, "left fragment one", { endX: 296 }),
      line(312, 700, "right fragment one", { endX: 558 }),
      line(54, 688, "left fragment two", { endX: 296 }),
      line(312, 688, "right fragment two", { endX: 558 }),
    ]);
    const columns = detectColumns(mixed.lines.map(lineBoxOf), LETTER_WIDTH);
    expect(columns).toHaveLength(2);
    const boxes = splitParagraphByColumns(mixed, columns);
    expect(boxes).toHaveLength(2);
    expect(boxes[0]?.box.right).toBeLessThanOrEqual(296);
    expect(boxes[1]?.box.left).toBeGreaterThanOrEqual(312);
    // 两块的原文都带着同一段的 text（译文在渲染层按面积比分）。
    expect(boxes[0]?.text).toBe(mixed.text);
    expect(boxes[1]?.text).toBe(mixed.text);
  });

  it("单栏页 + 栏内表格列：表格的行簇不把正文栏拦腰截断", () => {
    const lines: Line[] = [];
    for (let i = 0; i < 40; i += 1) {
      lines.push(line(54, 700 - i * 12, "single column body line", { endX: 558 }));
    }
    // 一个三行两列的表：行宽 150–450，中间有缺口。
    for (let i = 0; i < 3; i += 1) {
      const y = 400 - i * 12;
      lines.push(line(150, y, "cell a", { endX: 250 }));
      lines.push(line(300, y, "cell b", { endX: 450 }));
    }
    const columns = detectColumns(boxesOf(lines), LETTER_WIDTH);
    expect(columns).toHaveLength(1);
    expect(columns[0]?.right ?? 0).toBeGreaterThanOrEqual(558);
  });

  it("比栏带略宽几个点的行：归进重叠占到七成以上的那一栏，矩形收回栏里；真正跨栏的行仍自成一块", () => {
    const columns = detectColumns(boxesOf(twoColumnLines(20)), LETTER_WIDTH);
    // 左栏的一行伸出去 6pt（到 302，超出 3pt 容差）：不归栏的话它会被拆成一块「不属于任何栏」的块，
    // 叠在它自己那个段落的块上。
    const over = paragraph([
      line(54, 712, "left column line that overruns a bit", { endX: 302 }),
      line(54, 700, "left column body text line", { endX: 296 }),
    ]);
    const fitted = splitParagraphByColumns(over, columns);
    expect(fitted).toHaveLength(1);
    expect(fitted[0]?.column).toBe(columns[0] ?? null);
    // 只有超出去的那一行被裁回栏带（右沿 = 296 + 容差 3），另一行原样。
    expect(fitted[0]?.box.right).toBe(299);
    expect(fitted[0]?.lines.map((item) => item.box.right)).toEqual([299, 296]);
    expect(fitted[0]?.text).toBe(over.text);

    // 从左栏中部一直伸到右栏中部（两栏各占一半）：哪一栏都不到七成，自成一块，矩形不裁。
    const straddling = splitParagraphByColumns(
      paragraph([line(200, 700, "straddling line", { endX: 420 })]),
      columns,
    );
    expect(straddling).toHaveLength(1);
    expect(straddling[0]?.column).toBeNull();
    expect(straddling[0]?.box).toEqual({ left: 200, right: 420, top: 710, bottom: 697.5 });
  });

  it("行太少不成栏：返回空，段落整段一块（安全兜底）", () => {
    const lines = [
      line(54, 700, "only one line here", { endX: 296 }),
      line(312, 688, "another stray", { endX: 558 }),
    ];
    expect(detectColumns(boxesOf(lines), LETTER_WIDTH)).toEqual([]);
    const [box] = splitParagraphByColumns(paragraph(lines), []);
    expect(box?.box.left).toBe(54);
    expect(box?.box.right).toBe(558);
  });
});

describe("字号自适应（fitFontSize）", () => {
  const box = { left: 54, right: 296, top: 710, bottom: 674 }; // 宽 242 高 36

  it("译文短：字号顶到上限（原文字号），块内留白", () => {
    const fit = fitFontSize(box, "短译文。", { maxSize: 10 });
    expect(fit.fontSize).toBe(10);
    expect(fit.overflow).toBe(false);
  });

  it("译文长：字号缩到放得下（行数 × 字号 × 行高 ≤ 块高）", () => {
    const fit = fitFontSize(box, "长".repeat(67), { maxSize: 10 });
    expect(fit.fontSize).toBeGreaterThan(5);
    expect(fit.fontSize).toBeLessThan(10);
    expect(fit.lines * fit.fontSize * 1.5).toBeLessThanOrEqual(36);
    expect(fit.overflow).toBe(false);
  });

  it("译文再长也放不下：钳到最小字号并标记溢出（截断 + 展开）", () => {
    const flat = { left: 54, right: 296, top: 692, bottom: 674 }; // 高 18：两行都勉强
    const long = "这一段译文特别长".repeat(15) + "。";
    const fit = fitFontSize(flat, long, { maxSize: 10, minSize: 6 });
    expect(fit.fontSize).toBe(6);
    expect(fit.overflow).toBe(true);
  });

  it("中英文混排按各自字宽估行数：同样长度，英文能放更大字号", () => {
    const cjk = fitFontSize(box, "字".repeat(80), { maxSize: 10 });
    const latin = fitFontSize(box, "w".repeat(80), { maxSize: 10 });
    expect(latin.fontSize).toBeGreaterThan(cjk.fontSize);
  });
});
