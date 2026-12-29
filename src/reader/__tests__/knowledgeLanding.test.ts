import { describe, expect, it } from "vitest";
import {
  blockRectPx,
  blocksForText,
  findTextInLayer,
  paragraphInPageText,
} from "../knowledgeLanding";
import type { PageTextIndex } from "../text";
import type { LayoutBlock, PageLayout } from "../translateLayout";

/** 一页缓存页文本：几段，锚点按「每段后面空一行」累加（与 text.ts 同一套）。 */
function page(paragraphs: string[]): PageTextIndex {
  let offset = 0;
  const anchors = paragraphs.map((text) => {
    const anchor = { offset, top: 700 - offset / 10, bottom: 600 - offset / 10 };
    offset += text.length + 2;
    return anchor;
  });
  return { text: paragraphs.join("\n\n"), anchors };
}

function block(key: string, sourceText: string, top: number, bottom: number): LayoutBlock {
  return {
    key,
    rect: { left: 108, top, right: 504, bottom },
    masks: [],
    originalSize: 10,
    segmentIndex: 0,
    from: 0,
    to: 1,
    sourceText,
    lineCount: 2,
  };
}

const LAYOUT: PageLayout = {
  pageNumber: 3,
  pageTop: 792,
  pageBottom: 0,
  pageLeft: 36,
  pageWidth: 540,
  blocks: [
    block("3-0", "3.1 Evidence Context Construction", 720, 708),
    block("3-1", "We release the knowledge graphs generated in our experiments.", 690, 666),
    block("3-2", "Evidential Graph Reasoning combines evidence from multiple paths.", 650, 626),
    block("3-3", "The Evidential Graph Reasoning module fuses retrieved triples.", 610, 586),
  ],
};

describe("findTextInLayer：在页文本层的文字里找原文", () => {
  // 偏移："3.1 " 占 0–3；"Evidence Context Construction" 29 个字符占 4–32；"We release " 占 33–43；
  // "knowl-\nedge graphs." 占 44–62；空格 63；"R-GCNs" 占 64–69。
  const layerText =
    "3.1 Evidence Context ConstructionWe release knowl-\nedge graphs. R-GCNs are applied";

  it("原样找得到：返回页文本里的范围（首尾空白不算）", () => {
    expect(findTextInLayer(layerText, "Evidence Context Construction")).toEqual({
      start: 4,
      end: 33,
      text: "Evidence Context Construction",
    });
    expect(findTextInLayer(layerText, "  R-GCNs \n")).toEqual({
      start: 64,
      end: 70,
      text: "R-GCNs",
    });
  });

  it("文本层是 pdf.js 片段的原样拼接（断词连字符还在、行尾没有空格）：按骨架也找得到", () => {
    // 段落原文拼行后是 "knowledge"；文本层里是 "knowl-" + 换行 + "edge"。
    // 落点报页文本的原范围（中间的连字符与换行都算在内）。
    expect(findTextInLayer(layerText, "knowl edge graphs")).toEqual({
      start: 44,
      end: 62,
      text: "knowl-\nedge graphs",
    });
    expect(findTextInLayer("We release knowl-\nedge graphs today.", "knowledge graphs")).toEqual({
      start: 11,
      end: 29,
      text: "knowl-\nedge graphs",
    });
    // 上一段的末尾与这一段的标题粘在一起，标题照样认得出。
    expect(
      findTextInLayer(
        "3.1 Evidence Context ConstructionWe release",
        "Evidence Context Construction",
      )?.start,
    ).toBe(4);
  });

  it("只是大小写不同的拼法也找得到；找不到、或要找的是空串时返回 null", () => {
    // 范围按原文字符算（连字符不是骨架，但落在首尾之间，算在范围里）。
    expect(findTextInLayer("R-GCNs are applied to two tasks.", "r-gcns")).toEqual({
      start: 0,
      end: 6,
      text: "R-GCNs",
    });
    expect(findTextInLayer(layerText, "Graph Belief Function")).toBeNull();
    expect(findTextInLayer(layerText, "")).toBeNull();
    expect(findTextInLayer(layerText, "   ")).toBeNull();
    // 骨架不到 4 个字的不走骨架对法（到处都能对上）：只认原样。
    expect(findTextInLayer("xGBFy", "gbf")).toBeNull();
    expect(findTextInLayer("a GBF b", "GBF")?.text).toBe("GBF");
  });
});

describe("paragraphInPageText：在缓存页文本里找包含命中的段落", () => {
  const TEXTS = [
    "1 Introduction",
    "Evidential Graph Reasoning for LLM Factuality combines evidence with a belief function.",
    "5 Conclusion",
  ];

  it("命中落在哪一段就返回哪一段的文字与锚点", () => {
    const found = paragraphInPageText(page(TEXTS), "belief function.");
    expect(found?.text).toBe(TEXTS[1]);
    expect(found?.anchor.offset).toBe(TEXTS[0]!.length + 2);
    expect(found?.anchor.top).toBeCloseTo(700 - (TEXTS[0]!.length + 2) / 10, 5);
    // 第一段。
    expect(paragraphInPageText(page(TEXTS), "Introduction")?.anchor.offset).toBe(0);
  });

  it("不分大小写；空白与连字符对不上就比骨架；最后一段取到页文本末尾", () => {
    expect(paragraphInPageText(page(TEXTS), "EVIDENTIAL graph reasoning")?.text).toBe(TEXTS[1]);
    // 页文本里带着断词连字符的拼法。
    const hyphenated = page(["We combine knowl-\nedge graphs.", "5 Conclusion"]);
    expect(paragraphInPageText(hyphenated, "knowledge graphs.")?.text).toBe(
      "We combine knowl-\nedge graphs.",
    );
    // 最后一段：没有下一个锚点，取到末尾（不多算空行）。
    expect(paragraphInPageText(page(TEXTS), "5 Conclusion")?.text).toBe("5 Conclusion");
  });

  it("找不到、空串、页文本没有锚点时返回 null", () => {
    expect(paragraphInPageText(page(TEXTS), "Graph Belief Function")).toBeNull();
    expect(paragraphInPageText(page(TEXTS), "")).toBeNull();
    expect(paragraphInPageText({ text: "1 Introduction", anchors: [] }, "Introduction")).toBeNull();
  });
});

describe("blocksForText / blockRectPx：段落矩形取自排版保真的版面", () => {
  it("按原文找包含它的块（骨架比，大小写与空白不敏感）；同一个名字在几段里都有就都给", () => {
    expect(blocksForText(LAYOUT, "evidence context construction")?.map((b) => b.key)).toEqual([
      "3-0",
    ]);
    expect(blocksForText(LAYOUT, "We release the knowledge graphs")?.map((b) => b.key)).toEqual([
      "3-1",
    ]);
    expect(blocksForText(LAYOUT, "EVIDENTIAL graph reasoning").map((b) => b.key)).toEqual([
      "3-2",
      "3-3",
    ]);
    // 跨了两段的一串字不属于任何一块。
    expect(blocksForText(LAYOUT, "ConstructionWe release")).toEqual([]);
    expect(blocksForText(LAYOUT, "Graph Belief Function")).toEqual([]);
    // 版面还没建出来（全文没抽完）、或要找的字骨架不到 4 个：不认。
    expect(blocksForText(undefined, "Evidential Graph Reasoning")).toEqual([]);
    expect(blocksForText(LAYOUT, "GBF")).toEqual([]);
  });

  it("块矩形从 PDF 用户空间换算成页内像素：原点是页面范围，y 翻过来", () => {
    expect(blockRectPx(LAYOUT, LAYOUT.blocks[2]!, 2)).toEqual({
      left: (108 - 36) * 2,
      top: (792 - 650) * 2,
      width: (504 - 108) * 2,
      height: (650 - 626) * 2,
    });
  });
});
