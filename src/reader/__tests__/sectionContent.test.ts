import { describe, expect, it } from "vitest";
import type { NoteRecord } from "../../api/annotations";
import type { HighlightRecord } from "../../api/highlights";
import { flattenOutline } from "../outlineSections";
import {
  blockAtY,
  blockOfOffset,
  buildContentIndex,
  groupRelations,
  termJumpOf,
  type GraphEntity,
  type RelationEdge,
  type SegmentSpan,
} from "../sectionContent";
import { resolveSections, type DocBlock } from "../sectionMap";

/** 手搭的版面块：每页的段落依次往下排（段高 12、间隔 28），全在左栏。 */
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
        lineCount: 1,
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

const BLOCKS = docOf([
  [
    "Evidential Graph Reasoning for LLM Factuality",
    "Afshin Sadeghi, Sebastian Schmidt",
    "Abstract",
    "In claim verification, retrieved evidence is combined.",
    "1 Introduction",
    "Large language models are increasingly ubiquitous.",
    "We propose Evidential Graph Reasoning.",
  ],
  [
    "2 Related Work",
    "Prior work on claim verification.",
    "3 Method",
    "We present H-GBF, a belief-function fusion.",
    "3.1 Setup",
    "Details of the setup with PubHealth.",
  ],
]);
const TREE: Array<[string, number]> = [
  ["Introduction", 1],
  ["Related Work", 2],
  ["Method", 2],
  ["Setup", 2],
];
const SECTIONS = flattenOutline(
  TREE.map(([title, pageNumber]) => ({ title, pageNumber, children: [] })),
  2,
);
const { spans } = resolveSections(SECTIONS, BLOCKS);
const KEY = Object.fromEntries(spans.map((span) => [span.title, span.key])) as Record<
  string,
  string
>;
const pageTextOf = (page: number): string =>
  BLOCKS.filter((block) => block.page === page)
    .map((block) => block.text)
    .join("\n\n");
/** 一个抽取段：盖住同一页上连续的几块。 */
const segment = (no: number, from: number, to: number): SegmentSpan => ({
  no,
  page: BLOCKS[from]!.page,
  start: BLOCKS[from]!.offset,
  end: BLOCKS[to]!.end,
});

const entity = (id: number, name: string, nameZh = "", mentionCount = 1): GraphEntity => ({
  id,
  name,
  nameZh,
  mentionCount,
});
const edge = (
  id: number,
  subjectId: number,
  predicateNorm: string,
  objectId: number,
  sourceSegment: number,
  sourcePage: number,
): RelationEdge => ({
  id,
  subjectId,
  objectId,
  predicate: predicateNorm,
  predicateNorm,
  confidence: 0.9,
  sourceSegment,
  sourcePage,
  edited: false,
});

const highlight = (id: number, page: number, textQuote: string): HighlightRecord => ({
  id,
  paperId: 9,
  page,
  color: "yellow",
  textStart: 3,
  textEnd: 3 + textQuote.length,
  textQuote,
  createdAt: "2026-12-30 00:00:00",
  updatedAt: "2026-12-30 00:00:00",
});
const textNote = (id: number, page: number, textQuote: string): NoteRecord => ({
  id,
  paperId: 9,
  page,
  anchorType: "text",
  posX: 0,
  posY: 0,
  color: "",
  content: `备注 ${id}`,
  textStart: 10,
  textEnd: 10 + textQuote.length,
  textQuote,
  side: "original",
  createdAt: "2026-12-30 00:00:00",
});
const pinNote = (id: number, page: number, posY: number, content: string): NoteRecord => ({
  id,
  paperId: 9,
  page,
  anchorType: "position",
  posX: 0.5,
  posY,
  color: "#ffd54a",
  content,
  textStart: null,
  textEnd: null,
  textQuote: "",
  side: "original",
  createdAt: "2026-12-30 00:00:00",
});

describe("归节：关系、底色、备注按块归到节里（P5E2/F1）", () => {
  const nodes = [
    entity(1, "Evidential Graph Reasoning", "证据图推理", 28),
    entity(2, "Dempster–Shafer reasoner", "登普斯特-谢弗推理器"),
    entity(3, "claim verification", "事实验证", 6),
    entity(4, "H-GBF"),
    entity(5, "belief function", "信念函数", 4),
  ];
  const edges = [
    // 第 1 段盖住第 1 页全部：主语在第 6 块（引言的正文里）。
    edge(11, 1, "属于", 2, 1, 1),
    // 第 2 段盖住第 2 页的块 7–10：「相关工作」和「方法」两节都在里面。
    edge(12, 3, "评估于", 5, 2, 2), // 主语 claim verification 在第 8 块 → 相关工作
    edge(13, 4, "使用", 5, 2, 2), // 主语 H-GBF 在第 10 块 → 方法
    edge(14, 3, "优于", 4, 2, 2), // 主语、宾语都在（主语先）→ 相关工作
    // 第 3 段只在「3.1 Setup」里。
    edge(15, 4, "基于", 5, 3, 2),
  ];
  const index = buildContentIndex(spans, BLOCKS, pageTextOf, {
    nodes,
    edges,
    segmentSpans: [segment(1, 0, 6), segment(2, 7, 10), segment(3, 12, 12)],
    highlights: [highlight(1, 2, "Details of the setup"), highlight(2, 1, "Large language models")],
    notes: [
      textNote(1, 2, "We present H-GBF"),
      pinNote(2, 2, 0.1, "钉在相关工作标题下面"),
      pinNote(3, 2, 0.2, "钉在方法标题下面"),
    ],
  });

  it("同一页里先后起头的两节互不串：段落在哪一节、关系就归哪一节", () => {
    const titles = (key: string) =>
      (index.bySection.get(key)?.relations ?? []).map((row) => row.id);
    expect(titles(KEY["Introduction"]!)).toEqual([11]);
    expect(titles(KEY["Related Work"]!)).toEqual([12, 14]);
    expect(titles(KEY["Method"]!)).toEqual([13]);
    expect(titles(KEY["Setup"]!)).toEqual([15]);
    expect(index.unassigned).toEqual({ relations: 0, highlights: 0, notes: 0 });
    expect(index.byPageFallback).toEqual({ relations: 0, highlights: 0, notes: 0 });
  });

  it("一个段跨了两节的边界、主语宾语在段里都找不到：归段首那一块所在的节", () => {
    const { bySection } = buildContentIndex(spans, BLOCKS, pageTextOf, {
      nodes: [entity(1, "Nowhere To Be Found")],
      edges: [edge(21, 1, "使用", 2, 2, 2)],
      segmentSpans: [segment(2, 7, 10)],
      highlights: [],
      notes: [],
    });
    expect([...bySection.keys()]).toEqual([KEY["Related Work"]!]);
  });

  it("段的范围对不上（这一页的页文本取不到或更短）：按页兜底；页也归不了的计数不丢", () => {
    const shorter = (page: number) => (page === 2 ? "太短的页文本" : pageTextOf(page));
    const { bySection, byPageFallback, unassigned } = buildContentIndex(spans, BLOCKS, shorter, {
      nodes,
      edges: [
        edge(31, 4, "基于", 5, 3, 2),
        edge(32, 1, "使用", 2, 99, 1),
        edge(33, 1, "使用", 2, 1, 9),
      ],
      segmentSpans: [segment(3, 12, 12)],
      highlights: [highlight(3, 2, "Details")],
      notes: [pinNote(4, 5, 0.5, "没有这一页")],
    });
    // 页级兜底取这一页落在的最后一节（Setup）。
    expect(bySection.get(KEY["Setup"]!)?.relations.map((row) => row.id)).toEqual([31]);
    expect(bySection.get(KEY["Introduction"]!)?.relations.map((row) => row.id)).toEqual([32]);
    expect(bySection.get(KEY["Setup"]!)?.marks.map((mark) => mark.id)).toEqual([3]);
    expect(byPageFallback).toEqual({ relations: 2, highlights: 1, notes: 0 });
    expect(unassigned).toEqual({ relations: 1, highlights: 0, notes: 1 });
  });

  it("底色和文字备注按原文所在的块归节（引文对到规整页文本上）；位置备注按纵坐标", () => {
    expect(index.bySection.get(KEY["Setup"]!)?.marks).toEqual([
      expect.objectContaining({
        kind: "highlight",
        id: 1,
        page: 2,
        excerpt: "Details of the setup",
      }),
    ]);
    expect(index.bySection.get(KEY["Introduction"]!)?.marks.map((mark) => mark.id)).toEqual([2]);
    const methodMarks = index.bySection.get(KEY["Method"]!)?.marks ?? [];
    expect(methodMarks.map((mark) => [mark.kind, mark.id, mark.excerpt])).toEqual([
      ["note", 1, "We present H-GBF"],
      ["note", 3, "钉在方法标题下面"],
    ]);
    // 钉在空白处：归它上面最近的那个块（「2 Related Work」）。
    expect(index.bySection.get(KEY["Related Work"]!)?.marks.map((mark) => mark.id)).toEqual([2]);
  });

  it("归不了的标记只是不进这份索引（备注标签里的列表不经过这里）", () => {
    const source = pinNote(9, 2, 0.3, "原文照旧在");
    const { bySection, unassigned } = buildContentIndex([], BLOCKS, pageTextOf, {
      nodes: [],
      edges: [],
      segmentSpans: [],
      highlights: [],
      notes: [source],
    });
    expect(bySection.size).toBe(0);
    expect(unassigned.notes).toBe(1);
    expect(source.content).toBe("原文照旧在");
  });

  it("术语：本节里度数最高的实体在前，最多 8 个，带它在本节第一处出处的页码", () => {
    const many = Array.from({ length: 10 }, (_, at) => entity(100 + at, `Entity ${at}`));
    const edgesFor = (sectionSeg: SegmentSpan, subjectId: number, objectId: number) =>
      edge(
        200 + subjectId * 10 + objectId,
        subjectId,
        "使用",
        objectId,
        sectionSeg.no,
        sectionSeg.page,
      );
    const { bySection } = buildContentIndex(spans, BLOCKS, pageTextOf, {
      nodes: [...many, entity(50, "Hub", "枢纽", 99)],
      edges: [
        edgesFor(segment(3, 12, 12), 100, 50),
        edgesFor(segment(3, 12, 12), 101, 50),
        edgesFor(segment(3, 12, 12), 102, 50),
        edgesFor(segment(3, 12, 12), 103, 50),
        edgesFor(segment(3, 12, 12), 104, 50),
        edgesFor(segment(3, 12, 12), 105, 50),
        edgesFor(segment(3, 12, 12), 106, 50),
        edgesFor(segment(3, 12, 12), 107, 50),
        edgesFor(segment(3, 12, 12), 108, 50),
      ],
      segmentSpans: [segment(3, 12, 12)],
      highlights: [],
      notes: [],
    });
    const terms = bySection.get(KEY["Setup"]!)!.terms;
    expect(terms).toHaveLength(8);
    // Hub 与 9 条关系都有关系（度 9）排最前；其余度都是 1，按全篇提及数、再按名字。
    expect(terms[0]).toMatchObject({
      id: 50,
      name: "Hub",
      nameZh: "枢纽",
      degree: 9,
      page: 2,
      segment: 3,
    });
    expect(terms.slice(1).map((term) => term.id)).toEqual([100, 101, 102, 103, 104, 105, 106]);
  });
});

describe("小的查找函数", () => {
  it("blockOfOffset：偏移落在哪个块里；块与块之间的空白归前一块", () => {
    const page = BLOCKS.filter((block) => block.page === 2);
    expect(blockOfOffset(page, 0)?.position).toBe(0);
    expect(blockOfOffset(page, 13)?.position).toBe(0);
    expect(blockOfOffset(page, 14)?.position).toBe(0); // 块 0 与块 1 之间的空行
    expect(blockOfOffset(page, 16)?.position).toBe(1);
    expect(blockOfOffset(page, 9999)?.position).toBe(5);
    expect(blockOfOffset([], 3)).toBeNull();
  });

  it("blockAtY：点在块里就是那个块；空白处归上面最近的块；比所有块都高取第一块", () => {
    const page = BLOCKS.filter((block) => block.page === 2);
    expect(blockAtY(page, 745)?.position).toBe(0);
    expect(blockAtY(page, 720)?.position).toBe(0);
    expect(blockAtY(page, 790)?.position).toBe(0);
    expect(blockAtY(page, 10)?.position).toBe(5);
    expect(blockAtY([], 10)).toBeNull();
  });

  it("termJumpOf：术语在本节里头一个点到它的块（标题块不算）；原文里找不到就落到关系的出处页", () => {
    const spanOf = (title: string) => spans.find((span) => span.key === KEY[title])!;
    const term = (name: string, page: number) => ({
      id: 1,
      name,
      nameZh: "",
      degree: 1,
      mentionCount: 1,
      page,
      segment: 2,
    });
    // 「3 方法」的正文只有块 10。
    expect(termJumpOf(term("H-GBF", 9), BLOCKS, spanOf("Method"))).toEqual({
      page: 2,
      text: "We present H-GBF, a belief-function fusion.",
    });
    // 「3.1 Setup」：PubHealth 在它的正文块里，落点不是关系的出处页（第 1 页）。
    expect(termJumpOf(term("PubHealth", 1), BLOCKS, spanOf("Setup"))).toEqual({
      page: 2,
      text: "Details of the setup with PubHealth.",
    });
    // 按整词找：「Details」里的 tail 不算，落到关系的出处页、拿名字去闪。
    expect(termJumpOf(term("tail", 2), BLOCKS, spanOf("Setup"))).toEqual({
      page: 2,
      text: "tail",
    });
    expect(termJumpOf(term("claim verification", 1), BLOCKS, spanOf("Related Work"))).toEqual({
      page: 2,
      text: "Prior work on claim verification.",
    });
    // 本节正文里没有这个写法（页面上是 belief-function）：落到它第一条关系的出处页，拿名字去闪。
    expect(termJumpOf(term("belief function", 2), BLOCKS, spanOf("Method"))).toEqual({
      page: 2,
      text: "belief function",
    });
    // 名字为空、又没有出处页：没有落点。
    expect(termJumpOf(term("  ", 0), BLOCKS, spanOf("Method"))).toBeNull();
    // 落不到位的节没有落点。
    expect(
      termJumpOf(term("H-GBF", 0), BLOCKS, {
        ...spanOf("Method"),
        startBlock: null,
        endBlock: null,
      }),
    ).toBeNull();
  });
});

describe("groupRelations：按谓词分组，提出 / 使用 / 评估于 / 优于 在前", () => {
  it("固定次序的四个在前，其余按条数多在前、再按名称", () => {
    const row = (id: number, predicateNorm: string): RelationEdge =>
      edge(id, 1, predicateNorm, 2, 1, 1);
    const groups = groupRelations([
      row(1, "其他"),
      row(2, "基于"),
      row(3, "使用"),
      row(4, "基于"),
      row(5, "优于"),
      row(6, "提出"),
      row(7, "评估于"),
    ]);
    expect(groups.map((group) => [group.predicate, group.rows.length])).toEqual([
      ["提出", 1],
      ["使用", 1],
      ["评估于", 1],
      ["优于", 1],
      ["基于", 2],
      ["其他", 1],
    ]);
  });
});
