import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import type { VueWrapper } from "@vue/test-utils";
import type { ComponentPublicInstance } from "vue";
import OutlinePane from "../OutlinePane.vue";
import type { PaperExtraction, Subgraph } from "../../../api/brain";
import type { DigestState } from "../../../api/digest";
import type { PaperRecord } from "../../../api/library";
import type { NoteRecord } from "../../../api/annotations";
import type { HighlightRecord } from "../../../api/highlights";
import { flattenOutline, type OutlineTreeItem } from "../../../reader/outlineSections";
import { resolveSections, type DocBlock, type SectionSpan } from "../../../reader/sectionMap";
import {
  digestRefreshRequest,
  publishCurrentSection,
  publishDigest,
  publishReaderNav,
  publishSectionNav,
  readerAnchors,
  readerBlocks,
  readerNav,
  readerPageTextOf,
  type DigestReadout,
} from "../../../reader/readerNav";

const mocks = vi.hoisted(() => ({
  kgPaperSubgraph: vi.fn(),
  kgPaperExtraction: vi.fn(),
  kgExtractPaperNow: vi.fn(),
  kgReextractPaper: vi.fn(),
  kgSegmentSpans: vi.fn(),
  outlineDigestRetry: vi.fn(),
  requestOpenPaper: vi.fn(),
  requestKnowledgeJump: vi.fn(),
  requestNoteJump: vi.fn(),
  notesOf: vi.fn(),
  highlightsOf: vi.fn(),
}));

vi.mock("../../../api/brain", () => ({
  kgPaperSubgraph: mocks.kgPaperSubgraph,
  kgPaperExtraction: mocks.kgPaperExtraction,
  kgExtractPaperNow: mocks.kgExtractPaperNow,
  kgReextractPaper: mocks.kgReextractPaper,
}));
vi.mock("../../../api/digest", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../api/digest")>()),
  kgSegmentSpans: mocks.kgSegmentSpans,
  outlineDigestRetry: mocks.outlineDigestRetry,
}));
vi.mock("../../../ai/refs", () => ({ requestOpenPaper: mocks.requestOpenPaper }));
vi.mock("../../../reader/knowledgeStore", () => ({
  requestKnowledgeJump: mocks.requestKnowledgeJump,
}));
vi.mock("../../../reader/annotationStore", () => ({
  requestNoteJump: mocks.requestNoteJump,
  notesOf: mocks.notesOf,
}));
vi.mock("../../../reader/highlightStore", () => ({ highlightsOf: mocks.highlightsOf }));

enableAutoUnmount(afterEach);

type Wrapper = VueWrapper<ComponentPublicInstance>;

function paper(id = 9): PaperRecord {
  return {
    id,
    collectionId: null,
    title: "Evidential Graph Reasoning for LLM Factuality",
    authors: "",
    year: null,
    journal: "",
    remarks: "",
    filePath: "papers/evidential.pdf",
    currentPage: 1,
    totalPages: 9,
    progressPercent: null,
    createdAt: "2026-12-24 12:00:00",
  };
}

/** 第 9 篇的书签形状（阅读器经 readerNav 报上来的书签树）。 */
const BOOKMARKS: OutlineTreeItem[] = [
  { title: "Introduction", pageNumber: 1, children: [] },
  {
    title: "Method",
    pageNumber: 2,
    children: [
      { title: "Evidence Context Construction", pageNumber: 2, children: [] },
      { title: "Graph Belief Function", pageNumber: 2, children: [] },
    ],
  },
  { title: "Conclusion", pageNumber: 2, children: [] },
];

/** 手搭的版面块：每页的段落依次往下排，全在左栏。 */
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
  ["Title of the paper", "Abstract", "1 Introduction", "Large language models are ubiquitous."],
  [
    "2 Method",
    "We present H-GBF, a belief-function fusion.",
    "2.1 Evidence Context Construction",
    "Retrieved triples form the evidence context.",
    "2.2 Graph Belief Function",
    "The graph belief function is fused.",
    "3 Conclusion",
    "We showed that fusion helps.",
  ],
]);
const SECTIONS = flattenOutline(BOOKMARKS, 2);
const { spans: SPANS, counts: LOCATED } = resolveSections(SECTIONS, BLOCKS);
const KEY = Object.fromEntries(SPANS.map((span) => [span.title, span.key])) as Record<
  string,
  string
>;

interface ReaderState {
  outline?: OutlineTreeItem[];
  currentKey?: string | null;
  titleZh?: Record<string, string>;
  digest?: DigestReadout;
  ready?: boolean;
}

/** 阅读器报一次读数：节范围、当前节、中文名、要点。 */
function publishReader(state: ReaderState = {}): void {
  const outline = state.outline ?? BOOKMARKS;
  publishReaderNav({ paperId: 9, outline, pageCount: 2, page: 1 });
  const resolved: { spans: SectionSpan[]; located: Record<string, number> } =
    outline === BOOKMARKS
      ? { spans: SPANS, located: LOCATED }
      : (() => {
          const result = resolveSections(flattenOutline(outline, 2), BLOCKS);
          return { spans: result.spans, located: result.counts };
        })();
  // 版面还没建好：阅读器报的是空节目录（算过了才有）。
  const ready = state.ready ?? true;
  publishSectionNav({
    spans: ready ? resolved.spans : [],
    ready,
    located: ready ? resolved.located : { title: 0, dest: 0, page: 0, none: 0 },
    titleZh: state.titleZh ?? {},
  });
  readerBlocks.value = BLOCKS;
  readerPageTextOf.value = (page) =>
    BLOCKS.filter((block) => block.page === page)
      .map((block) => block.text)
      .join("\n\n");
  publishCurrentSection(state.currentKey ?? null);
  publishDigest(
    state.digest ?? { modelConfigured: true, done: 0, total: 0, pending: 0, failed: 0, byKey: {} },
  );
}

const extraction = (status: PaperExtraction["status"], triples = 12): PaperExtraction => ({
  paperId: 9,
  status,
  segmentsDone: 3,
  segmentsTotal: 3,
  triples,
  promptTokens: 100,
  completionTokens: 20,
  model: "m",
  providerName: "p",
  finishedAt: null,
  lastError: status === "failed" ? "模型超时" : "",
  manual: true,
  autoExtract: false,
});

/**
 * 一个抽取段盖住第 2 页的块 6–9（从 2.1 的标题到 2.2 的正文）：跨了两节的边界，
 * 里面的关系按主语（再宾语）在段里的第一处出现落到块上、归到各自的节。
 */
const SEGMENTS = [{ no: 1, page: 2, start: BLOCKS[6]!.offset, end: BLOCKS[9]!.end }];
const CONSTRUCTION = KEY["Evidence Context Construction"]!;
const GRAPH: Subgraph = {
  paperId: 9,
  nodes: [
    {
      id: 1,
      name: "H-GBF",
      nameZh: "分层图信念函数",
      entityType: "method",
      mentionCount: 9,
      firstSeenSegment: 1,
      firstSeenPage: 2,
    },
    {
      id: 2,
      name: "evidence context",
      nameZh: "证据上下文",
      entityType: "concept",
      mentionCount: 5,
      firstSeenSegment: 1,
      firstSeenPage: 2,
    },
    {
      id: 3,
      name: "graph belief function",
      nameZh: "图信念函数",
      entityType: "concept",
      mentionCount: 4,
      firstSeenSegment: 1,
      firstSeenPage: 2,
    },
    {
      id: 4,
      name: "belief propagation",
      nameZh: "",
      entityType: "",
      mentionCount: 2,
      firstSeenSegment: 1,
      firstSeenPage: 2,
    },
  ],
  edges: [
    {
      id: 11,
      subjectId: 1,
      objectId: 3,
      predicate: "使用",
      predicateNorm: "使用",
      confidence: 0.9,
      sourceSegment: 1,
      sourcePage: 2,
      edited: false,
    },
    {
      id: 12,
      subjectId: 2,
      objectId: 4,
      predicate: "基于",
      predicateNorm: "基于",
      confidence: 0.8,
      sourceSegment: 1,
      sourcePage: 2,
      edited: false,
    },
    {
      id: 13,
      subjectId: 3,
      objectId: 4,
      predicate: "评估于",
      predicateNorm: "评估于",
      confidence: 0.7,
      sourceSegment: 1,
      sourcePage: 2,
      edited: true,
    },
    {
      id: 14,
      subjectId: 1,
      objectId: 2,
      predicate: "提出",
      predicateNorm: "提出",
      confidence: 0.7,
      sourceSegment: 1,
      sourcePage: 2,
      edited: false,
    },
  ],
};

const done = (
  key: string,
  summary: string,
  points: Array<[string, number]>,
  datasets: Array<[string, number]> = [],
  results: Array<[string, string, number]> = [],
) => ({
  key,
  status: "done" as const,
  summary,
  points: points.map(([text, source]) => ({ text, source })),
  datasets: datasets.map(([name, source]) => ({ name, source })),
  results: results.map(([metric, value, source]) => ({ metric, value, source })),
  attempts: 0,
  error: "",
});

const digestOf = (
  items: Array<ReturnType<typeof done>>,
  extra: Partial<DigestReadout> = {},
): DigestReadout => ({
  modelConfigured: true,
  done: items.length,
  total: items.length,
  pending: 0,
  failed: 0,
  byKey: Object.fromEntries(items.map((item) => [item.key, item])),
  ...extra,
});

async function open(props: { paper?: PaperRecord; settingsVersion?: number } = {}) {
  const wrapper = mount(OutlinePane, {
    props: { paper: props.paper ?? paper(), settingsVersion: props.settingsVersion },
  });
  await flushPromises();
  return wrapper;
}

const row = (wrapper: Wrapper, key: string) => wrapper.find(`[data-testid="outline-item-${key}"]`);
const item = (wrapper: Wrapper, key: string) => wrapper.find(`li[data-key="${key}"]`);
const titles = (wrapper: Wrapper) =>
  wrapper
    .findAll("[data-testid^='outline-item-']")
    .map((node) => `${node.find(".op-label").text()} ${node.find(".op-page").text()}`);
const currentKeys = (wrapper: Wrapper) =>
  wrapper
    .findAll(".op-item.is-current")
    .map((node) => node.find(".op-row").attributes("data-testid"));
const openKeys = (wrapper: Wrapper) =>
  wrapper.findAll(".op-item.is-open").map((node) => node.attributes("data-key"));
/** 文字压成一排（模板里的换行缩进不算）。 */
const flat = (text: string): string => text.replace(/\s+/gu, " ").trim();

beforeEach(() => {
  vi.clearAllMocks();
  mocks.kgPaperSubgraph.mockResolvedValue(GRAPH);
  mocks.kgPaperExtraction.mockResolvedValue(extraction(null, 0));
  mocks.kgSegmentSpans.mockResolvedValue(SEGMENTS);
  mocks.kgExtractPaperNow.mockResolvedValue(undefined);
  mocks.kgReextractPaper.mockResolvedValue(undefined);
  mocks.outlineDigestRetry.mockResolvedValue(undefined);
  mocks.notesOf.mockReturnValue([]);
  mocks.highlightsOf.mockReturnValue([]);
  readerNav.paperId = null;
  readerNav.outline = [];
  readerNav.pageCount = 0;
  readerNav.page = 1;
  readerNav.spansReady = false;
  publishCurrentSection(null);
  publishDigest({ modelConfigured: true, done: 0, total: 0, pending: 0, failed: 0, byKey: {} });
  readerAnchors.value = new Map();
  digestRefreshRequest.value = 0;
});

afterEach(() => {
  vi.useRealTimers();
  readerNav.paperId = null;
  readerNav.spansReady = false;
  publishCurrentSection(null);
});

describe("OutlinePane：节目录（P5B3/E1；中文优先 P5E2/F0）", () => {
  it("有 PDF 书签：按书签列出来（先序、带层级缩进与页码）；节名中文优先，配不上显英文", async () => {
    publishReader({ titleZh: { [KEY["Method"]!]: "方法", [KEY["Conclusion"]!]: "结论" } });
    const wrapper = await open();
    expect(titles(wrapper)).toEqual([
      "Introduction p.1",
      "方法 p.2",
      "Evidence Context Construction p.2",
      "Graph Belief Function p.2",
      "结论 p.2",
    ]);
    expect(wrapper.find('[data-testid="outline-source"]').text()).toBe("PDF 书签 · 5 节");
    expect(item(wrapper, KEY["Method"]!).attributes("data-level")).toBe("0");
    expect(item(wrapper, KEY["Graph Belief Function"]!).attributes("data-level")).toBe("1");
    // 每节是怎么落到块上的记在行上（验收证据用）：这里全是标题文字落位。
    expect(item(wrapper, KEY["Method"]!).attributes("data-located")).toBe("title");
    expect(wrapper.find('[data-testid="outline-empty"]').exists()).toBe(false);
  });

  it("超过 3 级的节并到第 3 级缩进", async () => {
    const deep: OutlineTreeItem[] = [
      {
        title: "A",
        pageNumber: 1,
        children: [
          {
            title: "B",
            pageNumber: 1,
            children: [
              {
                title: "C",
                pageNumber: 1,
                children: [
                  {
                    title: "D",
                    pageNumber: 1,
                    children: [{ title: "E", pageNumber: 1, children: [] }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ];
    publishReader({ outline: deep });
    const wrapper = await open();
    expect(wrapper.findAll(".op-item").map((node) => node.attributes("data-level"))).toEqual([
      "0",
      "1",
      "2",
      "3",
      "3",
    ]);
  });

  it("没有书签：节目录就是阅读器从页文本里认出来的标题", async () => {
    publishReaderNav({ paperId: 9, outline: [], pageCount: 2, page: 1 });
    const headings = [
      {
        key: "h1.0",
        title: "1 Introduction",
        titleZh: null,
        page: 1,
        endPage: 2,
        level: 0,
        source: "heading" as const,
      },
    ];
    publishSectionNav({
      spans: headings as unknown as SectionSpan[],
      ready: true,
      located: { title: 1, dest: 0, page: 0, none: 0 },
      titleZh: {},
    });
    const wrapper = await open();
    expect(titles(wrapper)).toEqual(["1 Introduction p.1"]);
    expect(wrapper.find('[data-testid="outline-source"]').text()).toBe("从页文本认出的标题 · 1 节");
  });

  it("阅读器的读数还没到：写「正在读目录…」；版面还在建：写「正在读版面…」", async () => {
    const wrapper = await open();
    expect(wrapper.find('[data-testid="outline-note"]').text()).toBe("正在读目录…");
    publishReader({ ready: false });
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-note"]').text()).toBe("正在读版面…");
    expect(wrapper.find('[data-testid="outline-list"]').exists()).toBe(false);
  });

  it("一个节都没有：空态说明原因", async () => {
    publishReader({ outline: [] });
    // 没有书签也没有认出标题：空节目录。
    publishSectionNav({
      spans: [],
      ready: true,
      located: { title: 0, dest: 0, page: 0, none: 0 },
      titleZh: {},
    });
    const wrapper = await open();
    expect(wrapper.find('[data-testid="outline-empty"]').text()).toBe(
      "这篇没有 PDF 书签，也没从页文本里认出小节标题。",
    );
    expect(wrapper.find('[data-testid="outline-source"]').text()).toBe("从页文本认出的标题 · 0 节");
  });

  it("目标页解析不出的节：页码按钮不可点，点了也不跳", async () => {
    const broken: OutlineTreeItem[] = [{ title: "Broken", pageNumber: null, children: [] }];
    publishReader({ outline: broken });
    const wrapper = await open();
    const page = row(wrapper, "0").find(".op-page");
    expect(page.text()).toBe("—");
    expect(page.attributes("disabled")).toBeDefined();
    await page.trigger("click");
    expect(mocks.requestOpenPaper).not.toHaveBeenCalled();
    expect(mocks.requestKnowledgeJump).not.toHaveBeenCalled();
  });
});

describe("OutlinePane：展开和收起、当前节（P5E2/F2、P5B3/E3）", () => {
  it("当前节高亮并自动展开；别的节收着", async () => {
    publishReader({ currentKey: KEY["Method"] });
    const wrapper = await open();
    expect(currentKeys(wrapper)).toEqual([`outline-item-${KEY["Method"]}`]);
    expect(openKeys(wrapper)).toEqual([KEY["Method"]!]);
    expect(wrapper.find(`[data-testid="outline-slot-${KEY["Method"]}"]`).exists()).toBe(true);
    expect(wrapper.find(`[data-testid="outline-slot-${KEY["Conclusion"]}"]`).exists()).toBe(false);
  });

  it("不再是当前节的那一节自动收起，除非手动点开过；手动收起的当前节下次读到它时照常展开", async () => {
    publishReader({ currentKey: KEY["Introduction"] });
    const wrapper = await open();
    expect(openKeys(wrapper)).toEqual([KEY["Introduction"]!]);
    // 手动点开「方法」。
    await row(wrapper, KEY["Method"]!).trigger("click");
    expect(openKeys(wrapper).sort()).toEqual([KEY["Introduction"]!, KEY["Method"]!].sort());
    // 滚到「方法」：引言不再是当前节 → 自动收起；手动点开过的不受影响。
    publishCurrentSection(KEY["Method"]!);
    await flushPromises();
    expect(openKeys(wrapper)).toEqual([KEY["Method"]!]);
    // 手动收起当前节「方法」。
    await row(wrapper, KEY["Method"]!).trigger("click");
    expect(openKeys(wrapper)).toEqual([]);
    // 滚到「结论」再滚回「方法」：它重新自动展开。
    publishCurrentSection(KEY["Conclusion"]!);
    await flushPromises();
    publishCurrentSection(KEY["Method"]!);
    await flushPromises();
    expect(openKeys(wrapper)).toEqual([KEY["Method"]!]);
    // 点行是展开收起，不跳走。
    expect(mocks.requestOpenPaper).not.toHaveBeenCalled();
    expect(mocks.requestKnowledgeJump).not.toHaveBeenCalled();
  });

  it("点页码：翻页走 openRequest，落点走 knowledgeJump（拿页面上那一行的原文去正文里找）", async () => {
    publishReader({ currentKey: KEY["Method"], titleZh: { [KEY["Method"]!]: "方法" } });
    const wrapper = await open();
    await row(wrapper, KEY["Graph Belief Function"]!).find(".op-page").trigger("click");
    expect(mocks.requestOpenPaper).toHaveBeenCalledWith(9, 2);
    expect(mocks.requestKnowledgeJump).toHaveBeenCalledWith(9, 2, "2.2 Graph Belief Function");
    // 跳转后面板不收：当前节的展开块还在。
    expect(openKeys(wrapper)).toEqual([KEY["Method"]!]);
  });

  it("当前节变了：只滚自己这个列表把它那一行带进可见范围，不调 scrollIntoView、不抢焦点", async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      value: scrollIntoView,
      configurable: true,
    });
    publishReader({ currentKey: KEY["Introduction"] });
    const wrapper = await open();
    const list = wrapper.find('[data-testid="outline-list"]').element as HTMLElement;
    // 列表高 200；各行依次往下排（每行高 20）。
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 240, height: 200 }),
    );
    let top = 0;
    for (const node of Array.from(list.children)) {
      vi.spyOn(node as HTMLElement, "getBoundingClientRect").mockImplementation(
        () => DOMRect.fromRect({ x: 0, y: top, width: 240, height: 20 }) as DOMRect,
      );
      top += 20;
    }
    const focus = document.createElement("button");
    document.body.appendChild(focus);
    focus.focus();
    const wasScrollTop = list.scrollTop;
    expect(wasScrollTop).toBe(0);
    publishCurrentSection(KEY["Conclusion"]!);
    await flushPromises();
    // 「结论」那一行滚到列表顶上（展开的内容跟在下面）。
    expect(list.scrollTop).toBeGreaterThan(0);
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(focus);
  });

  it("读者正在这个列表里滚动：不抢滚动", async () => {
    publishReader({ currentKey: KEY["Introduction"] });
    const wrapper = await open();
    const list = wrapper.find('[data-testid="outline-list"]').element as HTMLElement;
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 240, height: 200 }),
    );
    let top = 0;
    for (const node of Array.from(list.children)) {
      vi.spyOn(node as HTMLElement, "getBoundingClientRect").mockImplementation(
        () => DOMRect.fromRect({ x: 0, y: top, width: 240, height: 20 }) as DOMRect,
      );
      top += 20;
    }
    list.scrollTop = 60;
    await wrapper.find('[data-testid="outline-list"]').trigger("wheel");
    publishCurrentSection(KEY["Conclusion"]!);
    await flushPromises();
    expect(list.scrollTop).toBe(60);
  });
});

describe("OutlinePane：每一节的内容（P5E2/F2、F3）", () => {
  const SUMMARY = "这一节提出把检索到的证据建成的图上做信念函数融合，实验里 consistently 更好。";

  it("一级节折叠时显示一句话小结（最多两行）；小节折叠时只有节名和页码；展开后是小结全文", async () => {
    const method = done(KEY["Method"]!, SUMMARY, []);
    const construction = done(KEY["Evidence Context Construction"]!, "构造的小结。", []);
    publishReader({
      currentKey: KEY["Method"],
      digest: digestOf([method, construction]),
    });
    const wrapper = await open();
    // 「证据上下文构造」是小节、收着：不显示小结。
    expect(
      wrapper
        .find(`[data-testid="outline-summary-${KEY["Evidence Context Construction"]}"]`)
        .exists(),
    ).toBe(false);
    // 「方法」是当前节、展开着：小结全文。
    expect(wrapper.find(`[data-testid="outline-summary-full-${KEY["Method"]}"]`).text()).toBe(
      SUMMARY,
    );
    // 把「结论」（一级节、收着）补上小结：折叠行上出现，样式是两行省略。
    publishDigest(digestOf([method, construction, done(KEY["Conclusion"]!, "结论的小结。", [])]));
    await flushPromises();
    const collapsed = wrapper.find(`[data-testid="outline-summary-${KEY["Conclusion"]}"]`);
    expect(collapsed.text()).toBe("结论的小结。");
    expect(collapsed.classes()).toContain("op-summary-clamp");
    // 点折叠行上的小结也是展开。
    await collapsed.trigger("click");
    expect(openKeys(wrapper).sort()).toEqual([KEY["Conclusion"]!, KEY["Method"]!].sort());
  });

  it("要点：每条行尾带页码，点了落到来源段（这一节输入里第 n 段的锚）；没有锚时落到节开头", async () => {
    const construction = KEY["Evidence Context Construction"]!;
    publishReader({
      currentKey: construction,
      digest: digestOf([
        done(construction, "构造的小结。", [
          ["检索到的三元组构成证据上下文。", 1],
          ["上下文经过校验后进入图。", 2],
        ]),
      ]),
    });
    readerAnchors.value = new Map([
      [
        construction,
        [{ block: 7, page: 2, needle: "Retrieved triples form the evidence context." }],
      ],
    ]);
    const wrapper = await open();
    const points = wrapper.findAll(`[data-testid^='outline-point-${construction}-']`);
    expect(points.map((node) => node.find(".op-point-text").text())).toEqual([
      "检索到的三元组构成证据上下文。",
      "上下文经过校验后进入图。",
    ]);
    expect(points.map((node) => node.find("[data-testid='outline-point-page']").text())).toEqual([
      "p2",
      "…",
    ]);
    await points[0]!.trigger("click");
    expect(mocks.requestOpenPaper).toHaveBeenLastCalledWith(9, 2);
    expect(mocks.requestKnowledgeJump).toHaveBeenLastCalledWith(
      9,
      2,
      "Retrieved triples form the evidence context.",
      // 锚只是来源段的段头：按「段」发，阅读器盖不住整段时只画框（v0.4.5 验收第 3 条）。
      "paragraph",
    );
    // 第 2 段的锚还没报上来：落到这一节开头。
    await points[1]!.trigger("click");
    expect(mocks.requestKnowledgeJump).toHaveBeenLastCalledWith(
      9,
      2,
      "2.1 Evidence Context Construction",
    );
    // 跳转后面板不收。
    expect(openKeys(wrapper)).toEqual([construction]);
  });

  it("要点放宽到 8 条（v0.4.3 C 线第 6 条）：前 5 条直接显示，第 6 条起折叠进「展开更多」", async () => {
    const construction = KEY["Evidence Context Construction"]!;
    publishReader({
      currentKey: construction,
      digest: digestOf([
        done(construction, "小结。", [
          ["第一条要点。", 1],
          ["第二条要点。", 1],
          ["第三条要点。", 1],
          ["第四条要点。", 1],
          ["第五条要点。", 1],
          ["第六条要点。", 1],
          ["第七条要点。", 1],
          ["第八条要点。", 1],
        ]),
      ]),
    });
    const wrapper = await open();
    // jsdom 的 getComputedStyle 不给 @vue/test-utils 的 isVisible 折出 v-show 的 display:none，
    // 直接看内联样式。
    const visible = () =>
      wrapper
        .findAll(`[data-testid^='outline-point-${construction}-']`)
        .filter((node) => !(node.attributes("style") ?? "").includes("display: none"))
        .map((node) => node.find(".op-point-text").text());
    expect(visible()).toEqual([
      "第一条要点。",
      "第二条要点。",
      "第三条要点。",
      "第四条要点。",
      "第五条要点。",
    ]);
    const toggle = () => wrapper.find(`[data-testid="outline-points-toggle-${construction}"]`);
    expect(toggle().text()).toContain("还有 3 条");
    await toggle().trigger("click");
    expect(visible()).toHaveLength(8);
    expect(toggle().attributes("aria-expanded")).toBe("true");
    // 收回去。
    await toggle().trigger("click");
    expect(visible()).toHaveLength(5);
    expect(toggle().attributes("aria-expanded")).toBe("false");
  });

  it("数据与结果（v0.4.3 C 线第 5 条）：数据集一行一条、结果=指标名+数值，都带出处页码、点了落到出处段；没有就不出这一块", async () => {
    const construction = KEY["Evidence Context Construction"]!;
    publishReader({
      currentKey: construction,
      digest: digestOf([
        done(
          construction,
          "小结。",
          [["检索到的三元组构成证据上下文。", 1]],
          [
            ["AVeriTeC", 1],
            ["PubHealth", 2],
          ],
          [["macro-F1", "64.46%", 2]],
        ),
      ]),
    });
    readerAnchors.value = new Map([
      [
        construction,
        [
          { block: 7, page: 2, needle: "x" },
          { block: 8, page: 2, needle: "y" },
        ],
      ],
    ]);
    const wrapper = await open();
    const block = wrapper.find('[data-testid="outline-data"]');
    expect(block.exists()).toBe(true);
    expect(block.find(".op-block-title").text()).toBe("数据与结果");
    const datasets = block.findAll(`[data-testid^='outline-dataset-${construction}-']`);
    expect(datasets.map((node) => node.find(".op-point-text").text())).toEqual([
      "数据集：AVeriTeC",
      "数据集：PubHealth",
    ]);
    const results = block.findAll(`[data-testid^='outline-result-${construction}-']`);
    expect(results.map((node) => node.find(".op-point-text").text())).toEqual([
      "结果：macro-F1 64.46%",
    ]);
    // 出处页码与跳转：都走要点的落点（锚的页 + 锚里的原文，跟要点同一副面孔）。
    expect(results[0]!.find("[data-testid='outline-point-page']").text()).toBe("p2");
    await results[0]!.trigger("click");
    expect(mocks.requestKnowledgeJump).toHaveBeenLastCalledWith(9, 2, "y", "paragraph");
    // 没有数据与结果的节：这一块不出现。
    publishReader({
      currentKey: KEY["Method"]!,
      digest: digestOf([done(KEY["Method"]!, "小结。", [["一条要点。", 1]])]),
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-data"]').exists()).toBe(false);
  });

  it("术语：本节里度数最高的实体在前，双语，点了落到它在本节的第一处出处", async () => {
    publishReader({ currentKey: CONSTRUCTION });
    const wrapper = await open();
    const terms = wrapper.findAll('[data-testid="outline-terms"] .op-term');
    // 这一会里的关系：「证据上下文 基于 信念传播」「H-GBF 提出 证据上下文」——证据上下文度数最高；
    // 其余两个度数相同，按全篇提及数排。有译名的双语，没有（或译不出）的只写原名。
    expect(terms.map((node) => node.text())).toEqual([
      "证据上下文 · evidence context",
      "分层图信念函数 · H-GBF",
      "belief propagation",
    ]);
    await terms[0]!.trigger("click");
    expect(mocks.requestOpenPaper).toHaveBeenCalledWith(9, 2);
    expect(mocks.requestKnowledgeJump).toHaveBeenCalledWith(
      9,
      2,
      "Retrieved triples form the evidence context.",
    );
    await terms[2]!.trigger("click");
    // 本节正文里没有这个写法：落到它那条关系的出处页，拿原名去闪。
    expect(mocks.requestKnowledgeJump).toHaveBeenLastCalledWith(9, 2, "belief propagation");
  });

  it("我的标记：色点加摘录；点底色落到引文、点备注走备注的跳转；没有标记的节不出现这一块", async () => {
    const construction = KEY["Evidence Context Construction"]!;
    const highlight: HighlightRecord = {
      id: 5,
      paperId: 9,
      page: 2,
      color: "yellow",
      textStart: BLOCKS[7]!.offset,
      textEnd: BLOCKS[7]!.offset + "Retrieved triples".length,
      textQuote: "Retrieved triples",
      createdAt: "",
      updatedAt: "",
    };
    const note: NoteRecord = {
      id: 6,
      paperId: 9,
      page: 2,
      anchorType: "text",
      posX: 0,
      posY: 0,
      color: "#a5d6a7",
      content: "这条要回看",
      textStart: BLOCKS[7]!.offset + 25,
      textEnd: BLOCKS[7]!.offset + 25 + "evidence context".length,
      textQuote: "evidence context",
      side: "original",
      createdAt: "",
    };
    mocks.highlightsOf.mockReturnValue([highlight]);
    mocks.notesOf.mockReturnValue([note]);
    publishReader({ currentKey: construction });
    const wrapper = await open();
    // v0.4.3 C 线第 3 条（主理人 2026-12-30）：脉络节内容不再显示「我的标记」——
    // 底色和备注都在（术语、关系照旧），只是这一个块从脉络页拿掉了，数据层没动。
    expect(wrapper.findAll('[data-testid="outline-marks"]')).toHaveLength(0);
    expect(wrapper.findAll(".op-mark")).toHaveLength(0);
    expect(wrapper.findAll('[data-testid="outline-terms"]')).toHaveLength(1);
    expect(mocks.notesOf).toHaveBeenCalled();
    expect(mocks.highlightsOf).toHaveBeenCalled();
  });

  it("关系：默认折叠的「全部关系 N 条」，展开后按谓词分组（提出 / 使用 / 评估于 / 优于 在前），每条可跳出处；只读", async () => {
    publishReader({ currentKey: CONSTRUCTION });
    const wrapper = await open();
    const toggle = wrapper.find(`[data-testid="outline-relations-toggle-${CONSTRUCTION}"]`);
    expect(flat(toggle.text())).toBe("全部关系 2 条 ›");
    expect(wrapper.find('[data-testid="outline-relations-open"]').exists()).toBe(false);
    await toggle.trigger("click");
    const opened = wrapper.find('[data-testid="outline-relations-open"]');
    // 固定次序的「提出」在「基于」前面。
    expect(opened.findAll(".op-rel-predicate").map((node) => node.text())).toEqual([
      "提出",
      "基于",
    ]);
    const relations = opened.findAll(".op-rel-row");
    expect(relations.map((node) => flat(node.text()))).toEqual([
      "分层图信念函数证据上下文p2 ↗",
      "证据上下文belief propagationp2 ↗",
    ]);
    // 点一条：落到出处（在文本层里闪主语原名）。
    await relations[1]!.trigger("click");
    expect(mocks.requestOpenPaper).toHaveBeenCalledWith(9, 2);
    expect(mocks.requestKnowledgeJump).toHaveBeenCalledWith(9, 2, "evidence context");
    // 再点一下收起。
    await toggle.trigger("click");
    expect(wrapper.find('[data-testid="outline-relations-open"]').exists()).toBe(false);
    // 只读：这里没有编辑、删除。
    expect(wrapper.text()).not.toContain("删除");
    expect(wrapper.text()).not.toContain("编辑");
    // 没有关系的节（引言）不出这一块。
    expect(
      wrapper.find(`[data-testid="outline-relations-toggle-${KEY["Introduction"]}"]`).exists(),
    ).toBe(false);
  });

  it("还在生成的节：展开块里写「要点生成中…」，折叠的一级节只有节名和页码", async () => {
    const construction = KEY["Evidence Context Construction"]!;
    publishReader({
      currentKey: construction,
      digest: digestOf([], {
        done: 0,
        total: 3,
        pending: 3,
        byKey: {
          [construction]: {
            key: construction,
            status: "running",
            summary: "",
            points: [],
            datasets: [],
            results: [],
            attempts: 0,
            error: "",
          },
          [KEY["Conclusion"]!]: {
            key: KEY["Conclusion"]!,
            status: "queued",
            summary: "",
            points: [],
            datasets: [],
            results: [],
            attempts: 0,
            error: "",
          },
        },
      }),
    });
    const wrapper = await open();
    expect(wrapper.find(`[data-testid="outline-digest-pending-${construction}"]`).text()).toBe(
      "要点生成中…",
    );
    expect(wrapper.find(`[data-testid="outline-summary-${KEY["Conclusion"]}"]`).exists()).toBe(
      false,
    );
  });

  it("要点生成失败的节：写「要点生成失败 · 重试」，点了重试这一节；不影响别的节", async () => {
    const construction = KEY["Evidence Context Construction"]!;
    publishReader({
      currentKey: construction,
      digest: digestOf([done(KEY["Method"]!, SUMMARY, [])], {
        total: 2,
        failed: 1,
        byKey: {
          [KEY["Method"]!]: done(KEY["Method"]!, SUMMARY, []),
          [construction]: {
            key: construction,
            status: "failed",
            summary: "",
            points: [],
            datasets: [],
            results: [],
            attempts: 3,
            error: "超时",
          },
        },
      }),
    });
    const wrapper = await open();
    expect(flat(wrapper.find(`[data-testid="outline-digest-failed"]`).text())).toBe(
      "要点生成失败 · 重试",
    );
    await wrapper.find(`[data-testid="outline-digest-retry-${construction}"]`).trigger("click");
    expect(mocks.outlineDigestRetry).toHaveBeenCalledWith(9, construction);
    expect(digestRefreshRequest.value).toBe(1);
    // 别的节照常有内容。
    expect(wrapper.find(`[data-testid="outline-terms"]`).exists()).toBe(true);
  });

  it("不生成要点的节（参考文献、没有自己的正文）：没有小结、要点，也不写生成中", async () => {
    const construction = KEY["Evidence Context Construction"]!;
    publishReader({
      currentKey: KEY["Conclusion"]!,
      digest: digestOf([done(construction, "构造的小结。", [])]),
    });
    const wrapper = await open();
    const slot = wrapper.find(`[data-testid="outline-slot-${KEY["Conclusion"]}"]`);
    expect(slot.exists()).toBe(true);
    expect(slot.find('[data-testid^="outline-digest-pending-"]').exists()).toBe(false);
    expect(slot.find('[data-testid^="outline-summary-full-"]').exists()).toBe(false);
    expect(slot.find('[data-testid="outline-points"]').exists()).toBe(false);
  });
});

describe("OutlinePane：状态行（P5E2/F0、F3）", () => {
  it("未抽取：「未抽取」+「立即抽取本文」；点了入队并重读", async () => {
    publishReader();
    const wrapper = await open();
    expect(wrapper.find('[data-testid="outline-extraction-text"]').text()).toBe("未抽取");
    expect(wrapper.find('[data-testid="outline-extraction-dot"]').classes()).toContain("dot-grey");
    await wrapper.find('[data-testid="outline-extract"]').trigger("click");
    await flushPromises();
    expect(mocks.kgExtractPaperNow).toHaveBeenCalledWith(9);
    expect(mocks.kgPaperSubgraph).toHaveBeenCalledTimes(2);
    // 读者点了这一篇：脉络要点也标成手动节，阅读器立刻重读一次要点状态（v0.4.7）。
    expect(digestRefreshRequest.value).toBe(1);
  });

  it("抽过：「已抽取 N 条」+「重新抽取」；失败：「抽取失败」+「重试抽取」", async () => {
    mocks.kgPaperExtraction.mockResolvedValue(extraction("done", 12));
    publishReader();
    const wrapper = await open();
    expect(wrapper.find('[data-testid="outline-extraction-text"]').text()).toBe("已抽取 12 条");
    expect(wrapper.find('[data-testid="outline-extraction-dot"]').classes()).toContain("dot-green");
    await wrapper.find('[data-testid="outline-reextract"]').trigger("click");
    await flushPromises();
    expect(mocks.kgReextractPaper).toHaveBeenCalledWith(9);
    expect(digestRefreshRequest.value).toBe(1);

    // 重抽失败之后：状态行换成失败 + 重试。
    mocks.kgPaperExtraction.mockResolvedValue(extraction("failed", 0));
    await wrapper.find('[data-testid="outline-reextract"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-extraction-text"]').text()).toBe("抽取失败");
    expect(wrapper.find('[data-testid="outline-extraction-dot"]').classes()).toContain("dot-red");
    await wrapper.find('[data-testid="outline-retry"]').trigger("click");
    await flushPromises();
    expect(mocks.kgExtractPaperNow).toHaveBeenCalledWith(9);
  });

  it("排队 / 抽取中：没有按钮，写着进度；抽完重读图谱，术语和关系即时出现", async () => {
    vi.useFakeTimers();
    mocks.kgPaperExtraction.mockResolvedValueOnce(extraction("pending", 0));
    // 头两拍图谱还是空的（这一篇还没抽过）；抽完那一拍才有。
    mocks.kgPaperSubgraph.mockResolvedValueOnce({ paperId: 9, nodes: [], edges: [] });
    mocks.kgPaperSubgraph.mockResolvedValueOnce({ paperId: 9, nodes: [], edges: [] });
    publishReader({ currentKey: CONSTRUCTION });
    const wrapper = mount(OutlinePane, { props: { paper: paper() } });
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-extraction-text"]').text()).toBe("抽取排队中");
    expect(wrapper.find('[data-testid="outline-extract"]').exists()).toBe(false);
    expect(wrapper.find(`[data-testid="outline-relations-toggle-${CONSTRUCTION}"]`).exists()).toBe(
      false,
    );
    expect(wrapper.find('[data-testid="outline-terms"]').exists()).toBe(false);

    mocks.kgPaperExtraction.mockResolvedValue(extraction("running", 0));
    await vi.advanceTimersByTimeAsync(2000);
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-extraction-text"]').text()).toBe("抽取中 3/3");
    expect(wrapper.find(`[data-testid="outline-relations-toggle-${CONSTRUCTION}"]`).exists()).toBe(
      false,
    );

    // 抽完这一拍：图谱重读，这一节的术语和关系跟着出来（要点不在这里重算）。
    mocks.kgPaperExtraction.mockResolvedValue(extraction("done", 4));
    await vi.advanceTimersByTimeAsync(2000);
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-extraction-text"]').text()).toBe("已抽取 4 条");
    expect(
      flat(wrapper.find(`[data-testid="outline-relations-toggle-${CONSTRUCTION}"]`).text()),
    ).toBe("全部关系 2 条 ›");
    expect(wrapper.find('[data-testid="outline-terms"]').exists()).toBe(true);
    // 抽完就不再轮询。
    const calls = mocks.kgPaperExtraction.mock.calls.length;
    await vi.advanceTimersByTimeAsync(6000);
    expect(mocks.kgPaperExtraction.mock.calls.length).toBe(calls);
    expect(wrapper.find('[data-testid="outline-reextract"]').exists()).toBe(true);
  });

  it("动作失败：写明原因", async () => {
    mocks.kgExtractPaperNow.mockRejectedValue(new Error("队列正忙"));
    publishReader();
    const wrapper = await open();
    await wrapper.find('[data-testid="outline-extract"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-action-error"]').text()).toBe("队列正忙");
  });

  it("要点生成的进度：「要点生成 3/34」；全部生成后这一句收掉；有失败的单说", async () => {
    publishReader();
    const wrapper = await open();
    expect(wrapper.find('[data-testid="outline-digest-text"]').exists()).toBe(false);
    publishDigest({ modelConfigured: true, done: 3, total: 34, pending: 10, failed: 0, byKey: {} });
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-digest-text"]').text()).toBe("要点生成 3/34");
    publishDigest({ modelConfigured: true, done: 33, total: 34, pending: 0, failed: 1, byKey: {} });
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-digest-text"]').text()).toBe("1 节要点生成失败");
    publishDigest({ modelConfigured: true, done: 34, total: 34, pending: 0, failed: 0, byKey: {} });
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-digest-text"]').exists()).toBe(false);
  });

  it("没配模型：状态行写「配置模型后生成要点」，点了往上发 open-settings；术语、关系照常", async () => {
    publishReader({
      currentKey: CONSTRUCTION,
      // 当前这一节在排队：配了模型的话展开块里会写「要点生成中…」。
      digest: {
        modelConfigured: false,
        done: 0,
        total: 5,
        pending: 5,
        failed: 0,
        byKey: {
          [CONSTRUCTION]: {
            key: CONSTRUCTION,
            status: "queued",
            summary: "",
            points: [],
            datasets: [],
            results: [],
            attempts: 0,
            error: "",
          },
        },
      },
    });
    const wrapper = await open();
    const button = wrapper.find('[data-testid="outline-digest-settings"]');
    expect(button.text()).toBe("配置模型后生成要点");
    await button.trigger("click");
    expect(wrapper.emitted("open-settings")).toHaveLength(1);
    // 骨架内容照常。
    expect(wrapper.find('[data-testid="outline-terms"]').exists()).toBe(true);
    expect(wrapper.find(`[data-testid="outline-relations-toggle-${CONSTRUCTION}"]`).exists()).toBe(
      true,
    );
    // 没配模型时没有什么在生成：状态行不写进度、展开块里不写「要点生成中…」
    // （真窗口预演时抓到「要点生成 0/20 · 配置模型后生成要点」并排出现）。
    expect(wrapper.find('[data-testid="outline-digest-text"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid^="outline-digest-pending-"]').exists()).toBe(false);
  });

  it("「自动生成要点」关着（P5E2/F6）：状态行写「自动生成要点已关 · 去设置」，没有进度、不写生成中", async () => {
    const waiting: Record<string, DigestState> = {
      [CONSTRUCTION]: {
        key: CONSTRUCTION,
        status: "queued",
        summary: "",
        points: [],
        datasets: [],
        results: [],
        attempts: 0,
        error: "",
      },
    };
    publishReader({
      currentKey: CONSTRUCTION,
      digest: {
        modelConfigured: true,
        autoDigest: false,
        done: 2,
        total: 5,
        pending: 3,
        failed: 0,
        byKey: waiting,
      },
    });
    const wrapper = await open();
    const button = wrapper.find('[data-testid="outline-digest-settings"]');
    expect(button.text()).toBe("自动生成要点已关 · 去设置");
    await button.trigger("click");
    expect(wrapper.emitted("open-settings")).toHaveLength(1);
    // 开关关着时没有什么在生成：状态行不写进度、展开块里不写「要点生成中…」；骨架内容照常。
    expect(wrapper.find('[data-testid="outline-digest-text"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid^="outline-digest-pending-"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="outline-terms"]').exists()).toBe(true);

    // 设置页里打开开关回来（读数刷新）：进度那一句回来，排队的节写「要点生成中…」，入口收掉。
    publishDigest({
      modelConfigured: true,
      autoDigest: true,
      done: 2,
      total: 5,
      pending: 3,
      failed: 0,
      byKey: waiting,
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-digest-text"]').text()).toBe("要点生成 2/5");
    expect(wrapper.find('[data-testid="outline-digest-settings"]').exists()).toBe(false);
    expect(wrapper.find(`[data-testid="outline-digest-pending-${CONSTRUCTION}"]`).exists()).toBe(
      true,
    );
  });

  it("排队中（v0.4.7）：自动抽取关着、也不是读者点的篇——写明「自动抽取已关」；读者点的篇照旧", async () => {
    mocks.kgPaperExtraction.mockResolvedValue({ ...extraction("pending", 0), manual: false });
    publishReader({ currentKey: CONSTRUCTION });
    const stale = await open();
    expect(stale.find('[data-testid="outline-extraction-text"]').text()).toBe(
      "排队中·自动抽取已关",
    );
    expect(stale.find('[data-testid="outline-extract"]').exists()).toBe(false);
    stale.unmount();

    mocks.kgPaperExtraction.mockResolvedValue(extraction("pending", 0));
    publishReader({ currentKey: CONSTRUCTION });
    const manual = await open();
    expect(manual.find('[data-testid="outline-extraction-text"]').text()).toBe("抽取排队中");
  });

  it("开关关着、读者点了「立即抽取」（v0.4.7）：状态行报要点进度、排队的节写生成中，不摆去设置的入口", async () => {
    const waiting: Record<string, DigestState> = {
      [CONSTRUCTION]: {
        key: CONSTRUCTION,
        status: "queued",
        summary: "",
        points: [],
        datasets: [],
        results: [],
        attempts: 0,
        error: "",
      },
    };
    publishReader({
      currentKey: CONSTRUCTION,
      digest: {
        modelConfigured: true,
        autoDigest: false,
        manualPending: 2,
        done: 3,
        total: 5,
        pending: 2,
        failed: 0,
        byKey: waiting,
      },
    });
    const wrapper = await open();
    expect(wrapper.find('[data-testid="outline-digest-text"]').text()).toBe("要点生成 3/5");
    expect(wrapper.find('[data-testid="outline-digest-settings"]').exists()).toBe(false);
    expect(wrapper.find(`[data-testid="outline-digest-pending-${CONSTRUCTION}"]`).text()).toBe(
      "要点生成中…",
    );
    expect(wrapper.find('[data-testid="outline-extract"]').attributes("title")).toContain(
      "手动触发：不点不会自动跑",
    );

    // 这一篇做完（manualPending 回 0）：进度与「生成中」收掉；还有节没生成、开关仍关着 → 入口回来。
    publishDigest({
      modelConfigured: true,
      autoDigest: false,
      manualPending: 0,
      done: 4,
      total: 5,
      pending: 1,
      failed: 0,
      byKey: waiting,
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-digest-text"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="outline-digest-settings"]').text()).toBe(
      "自动生成要点已关 · 去设置",
    );
    expect(wrapper.find(`[data-testid="outline-digest-pending-${CONSTRUCTION}"]`).exists()).toBe(
      false,
    );
  });

  it("设置页里改了配置回来：让阅读器重读一次要点状态", async () => {
    publishReader();
    const wrapper = await open({ settingsVersion: 0 });
    expect(digestRefreshRequest.value).toBe(0);
    await wrapper.setProps({ settingsVersion: 1 });
    expect(digestRefreshRequest.value).toBe(1);
  });

  it("图谱读失败：写明原因，节目录照常", async () => {
    mocks.kgPaperSubgraph.mockRejectedValue(new Error("数据库正忙"));
    publishReader({ currentKey: KEY["Method"] });
    const wrapper = await open();
    expect(wrapper.find('[data-testid="outline-note"]').text()).toBe("图谱没读出来：数据库正忙");
    expect(titles(wrapper)).toHaveLength(5);
    expect(wrapper.find('[data-testid="outline-extraction-text"]').text()).toBe("未抽取");
  });
});
