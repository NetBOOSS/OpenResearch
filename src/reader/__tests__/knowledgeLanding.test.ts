import { describe, expect, it } from "vitest";
import {
  blockRectPx,
  blocksForText,
  findTextInLayer,
  frameBoxOf,
  landingTagOf,
  landingTierOf,
  mergeLineRects,
  nearestBlockFor,
  outsetRect,
  unionRects,
  paragraphInPageText,
  LANDING_FRAME_PAD,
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

describe("landingTierOf：落点的三档（五期 UX2/A）", () => {
  // 文本层是 pdf.js 片段的原样拼接：行尾没有空格的行和下一行粘在一起、断词的连字符还在。
  const layerText =
    "3.1 Evidence Context ConstructionWe release knowl-\nedge graphs. R-GCNs are applied";
  const pageText = page([
    "3.1 Evidence Context Construction",
    "We release the knowledge graphs generated in our experiments.",
    "Evidential Graph Reasoning combines evidence from multiple paths.",
  ]);

  it("文本层里找得到：hit（偏移按文本层算，原文是文本层里的写法）", () => {
    expect(landingTierOf(3, "R-GCNs", layerText, pageText, LAYOUT)).toEqual({
      tier: "hit",
      page: 3,
      start: 64,
      end: 70,
      text: "R-GCNs",
    });
    // 文本层还没有（那一页没画出文本层）：不算 hit。
    expect(landingTierOf(3, "R-GCNs", null, pageText, LAYOUT)?.tier).not.toBe("hit");
  });

  it("文本层里没有、缓存页文本认出了段、段在版面里有块：paragraph", () => {
    // 这一页没画出文本层（layerText 空）：按缓存页文本认出包含它的那一段，段在版面里有块。
    const state = landingTierOf(3, "generated in our experiments", "", pageText, LAYOUT);
    expect(state).toEqual({
      tier: "paragraph",
      page: 3,
      start: 0,
      end: 0,
      text: "We release the knowledge graphs generated in our experiments.",
    });
  });

  it('scope "paragraph"（要点 / 数据 / 结果的原文只是段头）：盖不住整段就退到 paragraph 只画框；盖住了、或判不了，照旧 hit', () => {
    const layer =
      "Evidential Graph Reasoning combines evidence from multiple paths. R-GCNs are applied";
    // 段头 34 个字，块 58 个字：底色会指到段头那句上，不拿它冒充那一句（v0.4.5 验收第 3 条）。
    expect(
      landingTierOf(3, "Evidential Graph Reasoning combines", layer, pageText, LAYOUT, "paragraph"),
    ).toEqual({
      tier: "paragraph",
      page: 3,
      start: 0,
      end: 0,
      text: "Evidential Graph Reasoning combines",
    });
    // 整段都在（块比段头长不了一成加几个字）：底色就是整段，hit。
    expect(
      landingTierOf(
        3,
        "Evidential Graph Reasoning combines evidence from multiple paths.",
        layer,
        pageText,
        LAYOUT,
        "paragraph",
      )?.tier,
    ).toBe("hit");
    // 版面里对不上块（R-GCNs 不在任何一块里）、或版面没建出来：判不了，照旧 hit。
    expect(landingTierOf(3, "R-GCNs", layer, pageText, LAYOUT, "paragraph")?.tier).toBe("hit");
    expect(
      landingTierOf(
        3,
        "Evidential Graph Reasoning combines",
        layer,
        pageText,
        undefined,
        "paragraph",
      )?.tier,
    ).toBe("hit");
    // 不给 scope（节名 / 术语 / 关系的主语）：命中就染，与以前一样。
    expect(
      landingTierOf(3, "Evidential Graph Reasoning combines", layer, pageText, LAYOUT)?.tier,
    ).toBe("hit");
  });

  it("只剩页：没给文字、或文本层和页文本里都没有——只要这一页有版面块", () => {
    expect(landingTierOf(3, "", layerText, pageText, LAYOUT)).toEqual({
      tier: "page",
      page: 3,
      start: 0,
      end: 0,
      text: "",
    });
    expect(landingTierOf(3, "zzz not anywhere", layerText, pageText, LAYOUT)?.tier).toBe("page");
    // 段在页文本里有、但版面里对不上任何一块（版面块跟页文本不是一套）：也算只剩页。
    const textOnlyLayout: PageLayout = { ...LAYOUT, blocks: [] };
    expect(
      landingTierOf(3, "generated in our experiments", "", pageText, textOnlyLayout),
    ).toBeNull();
  });

  it("这一页连版面块都没有：null（什么都不画，提示未找到出处）", () => {
    // 文本层里有命中，版面却没有：仍然是 hit（框退到底色的外接框，见阅读器里的重量）。
    expect(landingTierOf(3, "R-GCNs", layerText, pageText, undefined)?.tier).toBe("hit");
    expect(landingTierOf(3, "", null, null, undefined)).toBeNull();
    const empty: PageLayout = { ...LAYOUT, blocks: [] };
    expect(landingTierOf(3, "R-GCNs", "", null, empty)).toBeNull();
  });

  it("标签：hit 不标，paragraph「定位到段」，page「定位到页」", () => {
    expect(landingTagOf("hit")).toBe("");
    expect(landingTagOf("paragraph")).toBe("定位到段");
    expect(landingTagOf("page")).toBe("定位到页");
  });
});

describe("mergeLineRects：跨行一行一矩形", () => {
  const base = { left: 100, top: 50 } as DOMRect;
  const rect = (left: number, top: number, width: number, height: number) =>
    ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRect;

  it("同一行上的几段（pdf.js 把一行切成几个片段）并成一个；不同行各一个；换算到页盒坐标", () => {
    const lines = mergeLineRects(
      [
        rect(100, 60, 40, 12), // 第一行第一段
        rect(140, 60, 30, 12), // 第一行第二段（紧挨着）
        rect(100, 76, 20, 12), // 第二行
        rect(120, 74, 10, 16), // 第二行里的上下标：顶不齐、矮，竖向重叠过半算同一行
      ],
      base,
    );
    expect(lines).toEqual([
      { left: 0, top: 10, width: 70, height: 12 },
      { left: 0, top: 24, width: 30, height: 16 },
    ]);
  });

  it("宽或高为 0 的框（量不出来的）丢掉", () => {
    expect(mergeLineRects([rect(100, 60, 0, 12), rect(100, 60, 30, 0)], base)).toEqual([]);
  });
});

describe("nearestBlockFor / frameBoxOf：蓝框框住命中文字块", () => {
  it("同一个名字在几块里都有：取离命中（页内像素）最近的那块；没给 near 取第一块", () => {
    const near = { left: 72, top: 100, width: 396, height: 24 };
    // 3-2 的块顶 650、3-3 的块顶 610（用户空间）；按 scale 2 换成页内像素是 284 和 364——离 100 近的是 3-2。
    expect(nearestBlockFor(LAYOUT, "Evidential Graph Reasoning", near, 2)?.key).toBe("3-2");
    expect(
      nearestBlockFor(
        LAYOUT,
        "Evidential Graph Reasoning",
        { left: 72, top: 360, width: 396, height: 24 },
        2,
      )?.key,
    ).toBe("3-3");
    expect(nearestBlockFor(LAYOUT, "Evidential Graph Reasoning", null, 2)?.key).toBe("3-2");
    expect(nearestBlockFor(LAYOUT, "nothing like this", near, 2)).toBeUndefined();
  });

  it("框 = 块的矩形按比例换算 + 四周放出内边距；块或版面没有就没有框", () => {
    expect(outsetRect({ left: 10, top: 20, width: 30, height: 40 }, LANDING_FRAME_PAD)).toEqual({
      left: 7,
      top: 17,
      width: 36,
      height: 46,
    });
    expect(unionRects([])).toBeNull();
    expect(
      unionRects([
        { left: 10, top: 20, width: 30, height: 40 },
        { left: 0, top: 30, width: 10, height: 10 },
      ]),
    ).toEqual({ left: 0, top: 20, width: 40, height: 40 });
    // 没有版面 / 块：frameBoxOf 不画（DOM 那一层在阅读器里量，这里只验空入参）。
    const host = document.createElement("div");
    expect(frameBoxOf(undefined, undefined, host, 1)).toBeNull();
    expect(frameBoxOf(LAYOUT, undefined, host, 1)).toBeNull();
  });
});
