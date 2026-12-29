import { describe, expect, it } from "vitest";
import { currentSectionAt, readingLineAt, sectionStartsOf, type PageProbe } from "../readingLine";
import { flattenOutline, type OutlineTreeItem } from "../outlineSections";
import { resolveSections, type DocBlock } from "../sectionMap";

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

describe("当前节的判定：阅读线上方最近的节标题（P5E2/F4）", () => {
  // 第 1 页：左栏 3 方法（上），右栏 3.1 构造（上）、3.2 图信念函数（下）；第 2 页：4 评估。
  const twoColumn = docOf([
    ["Body of the previous section.", "3 Method", "3.1 Construction", "3.2 Graph Belief Function"],
    ["4 Evaluation", "Results."],
  ]);
  twoColumn[1]!.box = { left: 54, right: 297, top: 750, bottom: 738 };
  twoColumn[2]!.box = { left: 320, right: 560, top: 750, bottom: 738 };
  twoColumn[3]!.box = { left: 320, right: 560, top: 400, bottom: 388 };
  const tree: OutlineTreeItem[] = [
    { title: "Method", pageNumber: 1, children: [] },
    { title: "Construction", pageNumber: 1, children: [] },
    { title: "Graph Belief Function", pageNumber: 1, children: [] },
    { title: "Evaluation", pageNumber: 2, children: [] },
  ];
  const sections = flattenOutline(tree, 2);
  const { spans } = resolveSections(sections, twoColumn);
  const positions = sectionStartsOf(spans, twoColumn);
  const keyOf = (title: string) => sections.find((section) => section.title === title)!.key;

  it("标题的位置：块的上沿；右栏（左缘过了页宽 45%）记 1", () => {
    expect(spans.map((span) => [span.startBlock, span.endBlock])).toEqual([
      [0, 2],
      [2, 3],
      [3, 4],
      [4, 6],
    ]);
    // 文首并进了第一节，但标题自己的位置在块 1。
    expect(spans.map((span) => span.titleBlock)).toEqual([1, 2, 3, 4]);
    expect(positions).toEqual([
      { key: keyOf("Method"), page: 1, top: 750, column: 0 },
      { key: keyOf("Construction"), page: 1, top: 750, column: 1 },
      { key: keyOf("Graph Belief Function"), page: 1, top: 400, column: 1 },
      { key: keyOf("Evaluation"), page: 2, top: 750, column: 0 },
    ]);
    // 落不到位的节没有位置。
    expect(sectionStartsOf([], twoColumn)).toEqual([]);
  });

  it.each([
    ["阅读线还在全文第一个标题之前：不高亮任何节", { page: 1, y: 755 }, null],
    ["线在栏顶标题之上 2 点：仍是「之前」", { page: 1, y: 752 }, null],
    ["压线算：线正好压着标题上沿", { page: 1, y: 750 }, "Construction"],
    [
      "同一页多个标题在线上方：按版面阅读顺序取最后一个（先左栏后右栏）",
      { page: 1, y: 600 },
      "Construction",
    ],
    ["线过了右栏下面的标题：取它", { page: 1, y: 300 }, "Graph Belief Function"],
    ["线在标题下方不到 1 点：算压线", { page: 1, y: 399.2 }, "Graph Belief Function"],
    ["线在标题下方 2 点：还没到它", { page: 1, y: 402 }, "Construction"],
    [
      "线到了下一页的标题之上：上一页的标题里取最后一个",
      { page: 2, y: 760 },
      "Graph Belief Function",
    ],
    ["线在下一页的标题之下：取下一页的", { page: 2, y: 100 }, "Evaluation"],
    ["线在页间空隙里（y = null）：上一页的标题都算", { page: 1, y: null }, "Graph Belief Function"],
  ] as const)("当前节：%s", (_name, line, expected) => {
    const key = expected === null ? null : keyOf(expected as string);
    expect(currentSectionAt(positions, line)).toBe(key);
  });

  it("没有节：任何位置都是 null；标题表乱序给也按阅读顺序取最后一个", () => {
    expect(currentSectionAt([], { page: 1, y: 100 })).toBeNull();
    const shuffled = [...positions].reverse();
    expect(currentSectionAt(shuffled, { page: 1, y: 600 })).toBe(keyOf("Construction"));
  });

  // 屏幕上两页：第 1 页 1:1（高 1000），页间空隙 16px，第 2 页缩到一半（纸面宽 306、高 500）。
  const screen: PageProbe[] = [
    { page: 1, top: 0, bottom: 1000, paperTop: 0, paperWidth: 612, pageWidth: 612, pageTop: 792 },
    {
      page: 2,
      top: 1016,
      bottom: 1516,
      paperTop: 1016,
      paperWidth: 306,
      pageWidth: 612,
      pageTop: 792,
    },
  ];

  it.each([
    ["线在第 1 页里：换算成用户空间的高度（y 向上）", 300, { page: 1, y: 492 }],
    ["线压着第 1 页的顶边", 0, { page: 1, y: 792 }],
    ["线在页间空隙里：算上面那一页，y 为 null", 1008, { page: 1, y: null }],
    ["线在第 2 页里：按这一页的缩放换算", 1100, { page: 2, y: 624 }],
    ["线在第 1 页之上（还没进正文）：null", -50, null],
  ] as const)("阅读线：%s", (_name, lineY, expected) => {
    expect(readingLineAt(screen, lineY)).toEqual(expected);
  });

  it("阅读线 + 标题表：线落在右栏下面那个标题之下，当前节就是它", () => {
    // 第 1 页 1:1：屏幕上 y = 792 - 300 = 492 处是用户空间的 300。
    expect(currentSectionAt(positions, readingLineAt(screen, 492)!)).toBe(
      keyOf("Graph Belief Function"),
    );
    // 屏幕上 200 → 用户空间 592：在栏顶两个标题之下、右栏下面那个标题之上。
    expect(currentSectionAt(positions, readingLineAt(screen, 200)!)).toBe(keyOf("Construction"));
    // 纸面宽度量不出来：只报得出页，报不出高度。
    const blind = [{ ...screen[0]!, paperWidth: 0 }];
    expect(readingLineAt(blind, 300)).toEqual({ page: 1, y: null });
    expect(readingLineAt([], 300)).toBeNull();
  });
});
