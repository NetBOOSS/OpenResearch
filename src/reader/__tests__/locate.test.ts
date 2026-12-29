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

/**
 * 接段（P5B2/C1）：后端把被页界、公式切断的相邻两段并成一段送译，并出来的原文和版面全文
 * 只差分隔符（空行、去掉的断词连字符）。逐字找不到时去空白再找，别落到「沿用上一段位置」上——
 * 那会把上一段后几块错分给它。
 */
describe("locateSpans：接段之后的定位兜底", () => {
  it("短尾截（不到 24 个字符）并进下一段：去空白后整段对得上，落在尾截的起点上", () => {
    const fullText =
      "We define the message function for every layer of the network.\n\nwhere N r\n\ni denotes the set of neighbors. It follows that the sum is finite. This sentence only makes the paragraph long enough to matter.";
    const spans = locateSpans(fullText, [
      "We define the message function for every layer of the network.",
      "where N r i denotes the set of neighbors. It follows that the sum is finite. This sentence only makes the paragraph long enough to matter.",
    ]);
    expect(spans[1]!.start).toBe(fullText.indexOf("where N r"));
  });

  it("页界断词去掉连字符接上的段：连字符也一并忽略", () => {
    const fullText =
      "…background facts that relate to them.\n\nGraph-based RAGs: Several Graph-based ap-\n\nproaches provide factual grounding to LLMs by retrieving a related subgraph in the context window of the model.";
    const spans = locateSpans(fullText, [
      "…background facts that relate to them.",
      "Graph-based RAGs: Several Graph-based approaches provide factual grounding to LLMs by retrieving a related subgraph in the context window of the model.",
    ]);
    expect(spans[1]!.start).toBe(fullText.indexOf("Graph-based RAGs"));
  });

  it("不落到「沿用上一段位置」：上一段盖三个块时，并段仍落在自己的起点", () => {
    const fullText = [
      "The encoder takes the tokens and",
      "produces the hidden states, which",
      "are then fused with the retrieved triples in every layer of the model.",
      "while",
      "the decoder attends to them from the other side. This sentence is long enough for the lookup.",
    ].join("\n\n");
    const spans = locateSpans(fullText, [
      "The encoder takes the tokens and produces the hidden states, which are then fused with the retrieved triples in every layer of the model.",
      "while the decoder attends to them from the other side. This sentence is long enough for the lookup.",
    ]);
    expect(spans[0]!.start).toBe(0);
    // 逐字、前 24 个字符都对不上（全文里 while 和 the decoder 隔着空行）：去空白后落在 while 上，
    // 比上一段的起点靠后三个块，而不是上一段起点 + 1。
    expect(fullText.indexOf("while the decoder")).toBe(-1);
    expect(spans[1]!.start).toBe(fullText.indexOf("while\n\n"));
    expect(spans[1]!.start).toBeGreaterThan("The encoder takes the tokens and".length);
  });

  it("短段（and / then）的字到处都是：只认段落起头上的命中，取上一段之后最近的那个", () => {
    const fullText = [
      "First part ends here and",
      "then",
      "something else. Second part also ends with then",
      "then",
      "the final sentence follows.",
    ].join("\n\n");
    const spans = locateSpans(fullText, [
      "First part ends here and",
      "then",
      "something else. Second part also ends with then",
      "then",
      "the final sentence follows.",
    ]);
    expect(spans.map((span) => span.start)).toEqual([
      0,
      fullText.indexOf("then\n\nsomething"),
      fullText.indexOf("something else"),
      fullText.indexOf("then\n\nthe final"),
      fullText.indexOf("the final sentence"),
    ]);
  });

  it("句间补了空格的重打包段（全文里没有这个空格）：去空白后照样找得到", () => {
    const fullText = "Sentence one.Sentence two.\nSentence three.";
    const spans = locateSpans(fullText, ["Sentence one. Sentence two.", "Sentence three."]);
    expect(spans[0]!.start).toBe(0);
    expect(spans[1]!.start).toBe(fullText.indexOf("Sentence three."));
  });

  it("短段在附近找不到段落起头上的同文（全文变了）：照旧逐字找、再顺延", () => {
    const fullText = "First paragraph.\n\nSecond paragraph.";
    const spans = locateSpans(fullText, ["First paragraph.", "不存在的段", "Second paragraph."]);
    expect(spans[1]!.start).toBe(1);
    expect(spans[2]!.start).toBe(fullText.indexOf("Second paragraph."));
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
