import { describe, expect, it } from "vitest";
import {
  bodyAfterTitle,
  buildDocBlocks,
  blocksOfSpan,
  destPointOf,
  findTitleBlock,
  needleOf,
  resolveSections,
  sectionOfBlock,
  type DocBlock,
} from "../sectionMap";
import { flattenOutline, recognizeHeadings, type OutlineSection } from "../outlineSections";
import type { PageTextSource } from "../text";

/**
 * 手搭的版面块：每一页的段落依次往下排（每段高 12、间隔 28），正文都在左栏；
 * 要右栏、通栏的块直接改它的矩形。
 */
function docOf(pages: string[][]): DocBlock[] {
  const blocks: DocBlock[] = [];
  pages.forEach((texts, pageIndex) => {
    let offset = 0;
    texts.forEach((text, position) => {
      const top = 750 - position * 40;
      blocks.push({
        index: blocks.length,
        page: pageIndex + 1,
        position,
        text,
        offset,
        end: offset + text.length,
        box: { left: 54, right: 297, top, bottom: top - 12 },
        size: 10,
        lineCount: text.split("\n").length,
        pageLeft: 0,
        pageWidth: 612,
        pageTop: 792,
        pageHeight: 792,
      });
      offset += text.length + 2;
    });
  });
  return blocks;
}

/** 一串顶层书签 → 节目录（键是 0、1、2…，目标坐标表按这个键给）。 */
const bookmarks = (items: Array<[string, number | null]>): OutlineSection[] =>
  flattenOutline(
    items.map(([title, pageNumber]) => ({ title, pageNumber, children: [] })),
    9,
  );

/** 两页的手搭正文：第 2 页上有先后起头的三节。 */
const DOC = docOf([
  [
    "Evidential Graph Reasoning for LLM Factuality",
    "Afshin Sadeghi, Sebastian Schmidt",
    "Abstract",
    "In claim verification, retrieved evidence is combined.",
    "1 Introduction",
    "Large language models are increasingly ubiquitous.",
    "In this work we study how retrieved triples are fused.",
  ],
  [
    "2 Related Work",
    "Prior work on claim verification.",
    "3 Method",
    "We present Evidential Graph Reasoning.",
    "3.1 Setup",
    "Details of the setup.",
  ],
]);
const PAGE_TEXT = (page: number): string =>
  DOC.filter((block) => block.page === page)
    .map((block) => block.text)
    .join("\n\n");

describe("resolveSections：节目录落到版面块上（P5E2/F1）", () => {
  it("书签标题落在标题文字所在的块；范围到下一个标题（不论层级）的前一块；文首并入第一节", () => {
    const sections = bookmarks([
      ["Introduction", 1],
      ["Related Work", 2],
      ["Method", 2],
      ["Setup", 2],
    ]);
    const { spans, counts } = resolveSections(sections, DOC);
    expect(spans.map((span) => [span.title, span.startBlock, span.endBlock, span.located])).toEqual(
      [
        // 第一个标题（块 4）之前的内容（题目、作者、摘要）并入第一节。
        ["Introduction", 0, 7, "title"],
        ["Related Work", 7, 9, "title"],
        ["Method", 9, 11, "title"],
        ["Setup", 11, 13, "title"],
      ],
    );
    expect(counts).toEqual({ title: 4, dest: 0, page: 0, none: 0 });
    // 第一节到第 2 页开头之前为止，所以末块在第 1 页。
    expect(spans.map((span) => span.endPage)).toEqual([1, 2, 2, 2]);
    // 标题自己落在哪个块上：文首并进来不改它（第一节的范围从 0 起，标题在块 4）。
    expect(spans.map((span) => span.titleBlock)).toEqual([4, 7, 9, 11]);
    // 落点用的原文是页面上那一行的写法（带编号）。
    expect(spans[0]!.anchorText).toBe("1 Introduction");
    expect(spans[2]!.anchorText).toBe("3 Method");
  });

  it("同一页里先后起头的两节互不串：范围不重叠，各含自己的正文、不含子节", () => {
    const sections = bookmarks([
      ["Introduction", 1],
      ["Method", 2],
      ["Setup", 2],
    ]);
    const { spans } = resolveSections(sections, DOC);
    expect(blocksOfSpan(DOC, spans[1]!).map((block) => block.text)).toEqual([
      "3 Method",
      "We present Evidential Graph Reasoning.",
    ]);
    expect(blocksOfSpan(DOC, spans[2]!).map((block) => block.text)).toEqual([
      "3.1 Setup",
      "Details of the setup.",
    ]);
    expect(sectionOfBlock(spans, 9)?.key).toBe(spans[1]!.key);
    expect(sectionOfBlock(spans, 11)?.key).toBe(spans[2]!.key);
    // 目录里没列的「Related Work」那两块跟着前一个列出来的节走。
    expect(spans[0]).toMatchObject({ startBlock: 0, endBlock: 9 });
    expect(sectionOfBlock(spans, 7)?.key).toBe(spans[0]!.key);
  });

  it("标题文字对不上时用书签目标坐标下方的第一块（优先同栏）", () => {
    const sections = bookmarks([
      ["Method", 2],
      ["The Framework", 2],
    ]);
    // 「The Framework」在页面上叫「3.1 Setup」；书签目标点比它高一点（标题的上沿在目标点之上）。
    const { spans, counts } = resolveSections(sections, DOC, {
      "1": { x: 60, y: 750 - 4 * 40 + 20 },
    });
    expect(spans[1]).toMatchObject({
      startBlock: 11,
      endBlock: 13,
      located: "dest",
      anchorText: "The Framework",
    });
    expect(counts).toEqual({ title: 1, dest: 1, page: 0, none: 0 });
    // 目标点比这一页所有块都高：取这一页的第一块——排不到前一节的后面，并到它的起点上（范围空）。
    const high = resolveSections(sections, DOC, { "1": { x: null, y: 900 } });
    expect(high.spans[1]).toMatchObject({ startBlock: 9, endBlock: 9, located: "dest" });
  });

  it("书签的宽档标题比对排在目标坐标后面：严档对不上、又有目标点的，按目标点走", () => {
    // 标题折成两行又和正文并在一块（严档对不上）；它上面还有一段起头恰好是这几个词的正文（只有宽档会中）。
    const blocks = docOf([
      [
        "3 Method",
        "Evaluation setup\nDetails are described elsewhere.\nMore.",
        "Evaluation\nSetup Details\nWe do things.",
      ],
    ]);
    const sections = bookmarks([
      ["Method", 1],
      ["Evaluation Setup Details", 1],
    ]);
    const byDest = resolveSections(sections, blocks, { "1": { x: 60, y: 750 - 2 * 40 + 2 } });
    expect(byDest.spans[1]).toMatchObject({ startBlock: 2, endBlock: 3, located: "dest" });
    // 没有目标点才轮到宽档：这里就落到那段正文上了（宽档的已知取舍）。
    const byTitle = resolveSections(sections, blocks);
    expect(byTitle.spans[1]).toMatchObject({ startBlock: 1, endBlock: 3, located: "title" });
  });

  it("都没有就降级到页级：从该页第一块算起；同页第二个也降级时排不到它后面，并到它的起点上（范围空）", () => {
    const sections = bookmarks([
      ["Introduction", 1],
      ["Something Else", 2],
      ["More", 2],
    ]);
    const { spans, counts } = resolveSections(sections, DOC);
    expect(spans[1]).toMatchObject({ startBlock: 7, endBlock: 13, located: "page" });
    expect(spans[2]).toMatchObject({ startBlock: 7, endBlock: 7, endPage: 2, located: "page" });
    expect(blocksOfSpan(DOC, spans[2]!)).toEqual([]);
    expect(counts).toEqual({ title: 1, dest: 0, page: 2, none: 0 });
  });

  it("目标页解析不出来的书签：落不到位、没有范围，不占地方", () => {
    const sections = bookmarks([
      ["Introduction", 1],
      ["Broken", null],
      ["Related Work", 2],
    ]);
    const { spans, counts } = resolveSections(sections, DOC);
    expect(spans[1]).toMatchObject({ startBlock: null, endBlock: null, located: "none" });
    expect(spans[2]).toMatchObject({ startBlock: 7, endBlock: 13 });
    expect(counts.none).toBe(1);
  });

  it("这一页一个块都没有（空白页、纯图页）：顺延到后面第一个有字的页", () => {
    const blocks = docOf([["1 Introduction", "Body."], [], ["2 Method", "More body."]]);
    const { spans } = resolveSections(
      bookmarks([
        ["Introduction", 1],
        ["Method", 2],
      ]),
      blocks,
    );
    expect(spans[1]).toMatchObject({ startBlock: 2, endBlock: 4, endPage: 3, located: "page" });
  });

  it("认标题来的节：标题本身就是文本块，直接对上", () => {
    const headings = recognizeHeadings([
      { pageNo: 1, text: PAGE_TEXT(1) },
      { pageNo: 2, text: PAGE_TEXT(2) },
    ]);
    expect(headings.map((section) => section.title)).toEqual([
      "1 Introduction",
      "2 Related Work",
      "3 Method",
      "3.1 Setup",
    ]);
    const { spans, counts } = resolveSections(headings, DOC);
    expect(spans.map((span) => [span.startBlock, span.endBlock, span.located])).toEqual([
      [0, 7, "title"],
      [7, 9, "title"],
      [9, 11, "title"],
      [11, 13, "title"],
    ]);
    expect(counts).toEqual({ title: 4, dest: 0, page: 0, none: 0 });
  });

  it("落位排不到前一个节的后面：并到前一个节的起点上，范围空、内容归前一个节", () => {
    // 第三节「Again」的标题在页面上没有，降级到页首（块 2），排不到第二节「2 Method」（块 3）后面。
    const blocks = docOf([
      ["1 Introduction", "Body."],
      ["Body that mentions the Introduction again.", "2 Method", "More."],
    ]);
    const { spans } = resolveSections(
      bookmarks([
        ["Introduction", 1],
        ["Method", 2],
        ["Again", 2],
      ]),
      blocks,
    );
    expect(spans.map((span) => [span.startBlock, span.endBlock, span.located])).toEqual([
      [0, 3, "title"],
      [3, 5, "title"],
      [3, 3, "page"],
    ]);
  });

  it("全文没有块时全部落不到位", () => {
    const { spans } = resolveSections(bookmarks([["Introduction", 1]]), []);
    expect(spans[0]).toMatchObject({ startBlock: null, endBlock: null, located: "none" });
  });
});

describe("findTitleBlock：标题文字落在哪个块（P5E2/F1）", () => {
  const page = docOf([
    [
      "4.2 Experiments This section first characterizes what we evaluate.",
      "Related work has\nshown that retrieval helps.",
      "3.1 Setup",
      "Sensitivity to the Confidence\nParameter",
      "A Survey of Methods",
      "Introduction",
      "The introduction of retrieval changes the pipeline.",
    ],
  ]);

  it.each([
    ["带编号的书签对不带编号的块", "Experiments", 0],
    ["标题和正文排在同一行（首行以标题起头）", "Setup", 2],
    ["多行标题：整段就是标题（空白压一后相等）", "Sensitivity to the Confidence Parameter", 3],
    ["书签带编号、页面不带", "5 A Survey of Methods", 4],
    ["正文里恰好有这几个词的行不算标题（词的边界）", "Introduction", 5],
    ["宽档：整段以多行标题起头", "Related work has shown", 1],
    ["空标题", "   ", -1],
  ] as const)("findTitleBlock：%s", (_name, title, expected) => {
    const hit = findTitleBlock(page, title, { fuzzy: true });
    expect(hit ? hit.index : -1).toBe(expected);
  });

  it("严档认大小写：大小写不同的正文起头只有宽档会中", () => {
    expect(findTitleBlock(page, "Related Work has shown")).toBeNull();
    expect(findTitleBlock(page, "Related Work has shown", { fuzzy: true })).toEqual({
      index: 1,
      tier: 4,
    });
  });

  it("表驱动：档位从严到宽（整段的精确比对在整页里找，找到就不再放宽）", () => {
    const blocks = docOf([["Setup", "Setup and more text", "2 Setup", "3.3 Setup"]]);
    expect(findTitleBlock(blocks, "Setup")).toEqual({ index: 0, tier: 1 });
    expect(findTitleBlock(blocks, "2.2 Setup")).toEqual({ index: 0, tier: 1 });
    const prefixOnly = docOf([["Setup and more text", "Other text."]]);
    expect(findTitleBlock(prefixOnly, "Setup")).toEqual({ index: 0, tier: 3 });
    expect(findTitleBlock(prefixOnly, "Other text.")).toEqual({ index: 1, tier: 1 });
    const twoLine = docOf([["Setup and\nmore text", "Other text."]]);
    expect(findTitleBlock(twoLine, "Setup and more text")).toEqual({ index: 0, tier: 1 });
  });
});

describe("buildDocBlocks：从全文素材建版面块表（P5E2/F1）", () => {
  it("阅读顺序 = 页序 × 页内序；偏移与页文本一致；矩形是成员行的并", () => {
    // 每行自成一段（行距 50，远大于单倍行距 12）。
    const line = (text: string, y: number): PageTextSource["items"][number] => ({
      str: text,
      transform: [10, 0, 0, 10, 54, y],
      width: text.length * 5,
      height: 10,
      hasEOL: true,
    });
    const sources: PageTextSource[] = [
      {
        bounds: { top: 792, bottom: 0, left: 0, right: 612 },
        items: [
          line("First paragraph.", 700),
          line("Second paragraph.", 650),
          line("Third paragraph.", 600),
        ],
      },
      {
        bounds: { top: 792, bottom: 0, left: 0, right: 612 },
        items: [line("On the second page.", 740)],
      },
    ];
    const blocks = buildDocBlocks(sources);
    expect(
      blocks.map((block) => [block.index, block.page, block.position, block.text, block.lineCount]),
    ).toEqual([
      [0, 1, 0, "First paragraph.", 1],
      [1, 1, 1, "Second paragraph.", 1],
      [2, 1, 2, "Third paragraph.", 1],
      [3, 2, 0, "On the second page.", 1],
    ]);
    expect([blocks[0]!.offset, blocks[0]!.end, blocks[1]!.offset, blocks[2]!.offset]).toEqual([
      0, 16, 18, 37,
    ]);
    expect(blocks[0]!.box).toEqual({ left: 54, right: 54 + 16 * 5, top: 710, bottom: 697.5 });
    expect(blocks[3]).toMatchObject({ pageTop: 792, pageHeight: 792, pageWidth: 612, pageLeft: 0 });
  });
});

describe("书签目标坐标与跳转落点的原文（P5E2/F1）", () => {
  it.each([
    ["XYZ：左、上、缩放", [{ name: "XYZ" }, 306.14, 733.67, null], { x: 306.14, y: 733.67 }],
    ["FitH：只有上沿", [{ name: "FitH" }, 700, null], { x: null, y: 700 }],
    ["FitBH：只有上沿", [{ name: "FitBH" }, 650], { x: null, y: 650 }],
    ["FitV：只有左缘", [{ name: "FitV" }, 54, null], { x: 54, y: null }],
    ["FitR：左、下、右、上", [{ name: "FitR" }, 54, 100, 300, 700], { x: 54, y: 700 }],
    ["整页适配：没有点", [{ name: "Fit" }], null],
    ["没有参数名：没有点", [306, 733], null],
    ["空数组：没有点", [], null],
  ] as const)("destPointOf：%s", (_name, rest, expected) => {
    expect(destPointOf(["页面引用", ...rest])).toEqual(expected);
  });

  it("needleOf：头一两行接起来，最多 70 个字、不截半个词；换行与断词按拼行规则接上", () => {
    const block = (text: string): DocBlock => ({
      index: 0,
      page: 1,
      position: 0,
      text,
      offset: 0,
      end: text.length,
      box: { left: 54, right: 300, top: 700, bottom: 688 },
      size: 10,
      lineCount: text.split("\n").length,
      pageLeft: 0,
      pageWidth: 612,
      pageTop: 792,
      pageHeight: 792,
    });
    expect(needleOf(block("一行就够长的一句话，拿来去页面上找这一段。"))).toBe(
      "一行就够长的一句话，拿来去页面上找这一段。",
    );
    expect(needleOf(block("Short line.\nSecond line continues the paragraph."))).toBe(
      "Short line. Second line continues the paragraph.",
    );
    expect(needleOf(block("Evidence is com-\nbined from several sources."))).toBe(
      "Evidence is combined from several sources.",
    );
    const long = needleOf(
      block(
        "This first line is already quite long and then some more words keep coming along here",
      ),
    );
    expect([...long].length).toBeLessThanOrEqual(70);
    expect(long.endsWith(" ")).toBe(false);
    expect(block("只有一行。").text).toBe("只有一行。");
  });
});

describe("bodyAfterTitle：标题块里排在标题后面的正文（P5E2/F1）", () => {
  const block = (text: string): DocBlock => ({
    index: 0,
    page: 1,
    position: 0,
    text,
    offset: 0,
    end: text.length,
    box: { left: 54, right: 300, top: 700, bottom: 640 },
    size: 10,
    lineCount: text.split("\n").length,
    pageLeft: 0,
    pageWidth: 612,
    pageTop: 792,
    pageHeight: 792,
  });

  it("标题和第一段正文并成一块（第 9 篇 A.1 的样子）：取标题之后的", () => {
    const merged = block(
      "A.1 Evidence Context Construction Details Claims and evidential datasets are often in raw text\nformat; therefore, we first extract the claims from the text and then build the evidence graph.",
    );
    expect(bodyAfterTitle(merged, "Evidence Context Construction Details")).toBe(
      "Claims and evidential datasets are often in raw text format; therefore, we first extract the claims from the text and then build the evidence graph.",
    );
  });

  it("块就是标题（单行或多行）：没有正文；标题后面直接是下一节的标题也不算", () => {
    expect(bodyAfterTitle(block("3 Method"), "Method")).toBeNull();
    expect(bodyAfterTitle(block("3 Method"), "3 Method")).toBeNull();
    expect(
      bodyAfterTitle(
        block("Sensitivity to the\nConfidence\nParameter"),
        "Sensitivity to the Confidence Parameter",
      ),
    ).toBeNull();
    expect(
      bodyAfterTitle(
        block("G Additional analyses\nG.1 The Confidence Parameter"),
        "Additional analyses",
      ),
    ).toBe("G.1 The Confidence Parameter");
    expect(bodyAfterTitle(block("2 Method\nWe present the method in detail."), "Method")).toBe(
      "We present the method in detail.",
    );
  });

  it("标题在块里认不出、标题是空的：没有正文", () => {
    expect(bodyAfterTitle(block("We present a method here."), "Something Else")).toBeNull();
    expect(bodyAfterTitle(block("2 Method\nMore text."), "2")).toBeNull();
    expect(bodyAfterTitle(block(""), "Method")).toBeNull();
  });
});
