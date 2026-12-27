import { describe, expect, it } from "vitest";
import { locateSpans, pageStartOffsets } from "../locate";

/**
 * 全文偏移的两位配角（locateSpans / pageStartOffsets）：排版保真视图的段落对位靠它们
 * （translateLayout.ts）。列表对照视图连同 createLocator 一起删了（R5-B/B4）。
 */
describe("locateSpans：每一段的原文在全文里的起止", () => {
  it("按顺序往下找；相邻两段首尾相接", () => {
    const fullText = "First paragraph.\n\nSecond paragraph.\n\nThird paragraph.";
    const spans = locateSpans(fullText, [
      "First paragraph.",
      "Second paragraph.",
      "Third paragraph.",
    ]);
    expect(spans.map((span) => fullText.slice(span.start, span.end))).toEqual([
      "First paragraph.",
      "Second paragraph.",
      "Third paragraph.",
    ]);
    for (let i = 1; i < spans.length; i += 1) {
      expect(spans[i]!.start).toBeGreaterThan(spans[i - 1]!.start);
    }
  });

  it("后端把超长段落按句子重新打包过（空白和全文不同）：靠开头一截照样找得到", () => {
    const fullText = "Sentence one.\nSentence two.\nSentence three.";
    const spans = locateSpans(fullText, ["Sentence one. Sentence two.", "Sentence three."]);
    expect(spans[0]).toEqual({ start: 0, end: "Sentence one. Sentence two.".length });
    expect(spans[1]).toEqual({
      start: fullText.indexOf("Sentence three."),
      end: fullText.length,
    });
  });

  it("全文里找不到的段（全文变了）：顺着上一段的位置往下估，只往后、不乱跳", () => {
    const fullText = "First paragraph.\n\nThird paragraph.";
    const spans = locateSpans(fullText, ["不存在的段落", "Third paragraph."]);
    expect(spans[0]!.start).toBe(0);
    expect(spans[1]!.start).toBe(fullText.indexOf("Third paragraph."));
  });
});

describe("pageStartOffsets：每页文本在全文里的起点", () => {
  it("页间空一行（+2）；空页不占位置，对齐到后面第一篇有字的页", () => {
    const pages = ["First page text.", "", "Third page text."];
    expect(pageStartOffsets(pages)).toEqual([0, 18, 18]);
  });

  it("开头的空页对齐到第一篇有字的页；整篇都是空页时都是 0", () => {
    expect(pageStartOffsets(["", "", "Only page."])).toEqual([0, 0, 0]);
    expect(pageStartOffsets(["", ""])).toEqual([0, 0]);
  });
});
