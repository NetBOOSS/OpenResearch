import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h, nextTick, reactive } from "vue";
import { useSectionOutline } from "../useSectionOutline";
import type { TranslationSegment } from "../../../api/translation";
import type { DestPoint } from "../../../reader/sectionMap";
import type { OutlineTreeItem } from "../../../reader/outlineSections";
import { fingerprintOf } from "../../../reader/sectionDigest";
import { pageTextIndex, type PageTextSource } from "../../../reader/text";
import {
  digestRefreshRequest,
  publishDigest,
  publishReaderNav,
  readerAnchors,
  readerBlocks,
  readerNav,
  readerPageTextOf,
} from "../../../reader/readerNav";

const mocks = vi.hoisted(() => ({
  outlineDigestSync: vi.fn(),
  outlineDigestPutInputs: vi.fn(),
  outlineDigestStatus: vi.fn(),
  outlineDigestFocus: vi.fn(),
}));

vi.mock("../../../api/digest", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../api/digest")>()),
  outlineDigestSync: mocks.outlineDigestSync,
  outlineDigestPutInputs: mocks.outlineDigestPutInputs,
  outlineDigestStatus: mocks.outlineDigestStatus,
  outlineDigestFocus: mocks.outlineDigestFocus,
}));

enableAutoUnmount(afterEach);

/** 每行自成一段（行距 50，远大于单倍行距 12）：第 1 页上先起头的「2 方法」，第 2 页「3 结论」。 */
const line = (text: string, y: number): PageTextSource["items"][number] => ({
  str: text,
  transform: [10, 0, 0, 10, 54, y],
  width: text.length * 5,
  height: 10,
  hasEOL: true,
});
const SOURCES: PageTextSource[] = [
  {
    bounds: { top: 792, bottom: 0, left: 0, right: 612 },
    items: [
      line("1 Introduction", 700),
      line("Large language models are ubiquitous.", 650),
      line("2 Method", 600),
      line("We present H-GBF, a belief-function fusion.", 550),
    ],
  },
  { bounds: { top: 792, bottom: 0, left: 0, right: 612 }, items: [line("3 Conclusion", 740)] },
];
const PAGES = pageTextIndex(SOURCES);
const BOOKMARKS: OutlineTreeItem[] = [
  { title: "Introduction", pageNumber: 1, children: [] },
  { title: "Method", pageNumber: 1, children: [] },
  { title: "Conclusion", pageNumber: 2, children: [] },
];

const done = (sourceText: string, translatedText: string): TranslationSegment => ({
  paperId: 9,
  segmentIndex: 0,
  sourceText,
  translatedText,
  status: "done",
  model: "m",
  updatedAt: "",
});

interface State {
  outline: OutlineTreeItem[];
  dests: Record<string, DestPoint>;
  pageCount: number;
  layoutRevision: number;
  sources: PageTextSource[] | null;
  translating: boolean;
  loading: boolean;
  segments: TranslationSegment[];
  fallback: Record<string, string>;
  /** 当前所在的节（F4 的 useSectionEmphasis 报的）：这里直接给。 */
  currentKey: string | null;
}

/** 把阅读器的口子搭起来：状态都是响应式的。 */
function setup() {
  const state = reactive<State>({
    outline: [],
    dests: {},
    pageCount: 2,
    layoutRevision: 0,
    sources: null,
    translating: false,
    loading: false,
    segments: [],
    fallback: {},
    currentKey: null,
  });
  const ensureCache = vi.fn().mockResolvedValue(undefined);
  let outline!: ReturnType<typeof useSectionOutline>;
  const Host = defineComponent({
    setup() {
      outline = useSectionOutline({
        paperId: () => 9,
        outline: () => state.outline,
        dests: () => state.dests,
        pageCount: () => state.pageCount,
        layoutRevision: () => state.layoutRevision,
        sources: () => state.sources,
        pageIndex: () => (state.sources === null ? null : PAGES),
        segments: () => state.segments,
        translating: () => state.translating,
        translationLoading: () => state.loading,
        ensureTranslationCache: ensureCache,
        titleFallback: () => state.fallback,
        currentKey: () => state.currentKey,
      });
      return () => h("div");
    },
  });
  const wrapper = mount(Host);
  /** 全文抽完：阅读器给素材、加一。 */
  const extract = async () => {
    state.sources = SOURCES;
    state.layoutRevision += 1;
    await flushPromises();
  };
  return { state, wrapper, outline, extract, ensureCache };
}

const report = (missing: string[] = [], extra: Record<string, number> = {}) => ({
  modelConfigured: true,
  total: 3,
  todo: missing.length,
  queued: 0,
  running: 0,
  done: 3 - missing.length,
  failed: 0,
  missingInput: missing,
  ...extra,
});
const statusOf = (items: Array<{ key: string; status: string }>) => ({
  modelConfigured: true,
  // 这些用例看的是自动产线的刷新节奏；开关关着的那一例自己给 false。
  autoDigest: true,
  manualPending: 0,
  items: items.map((item) => ({
    key: item.key,
    status: item.status,
    summary: item.status === "done" ? `小结 ${item.key}` : "",
    points: [],
    attempts: 0,
    error: "",
  })),
});

/** 等到防抖过去、异步走完（settle 600ms）。 */
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 700));
  await flushPromises();
};

beforeEach(() => {
  vi.clearAllMocks();
  publishReaderNav({ paperId: 9, outline: [], pageCount: 2, page: 1 });
  publishDigest({ modelConfigured: true, done: 0, total: 0, pending: 0, failed: 0, byKey: {} });
  readerNav.spansReady = false;
  readerAnchors.value = new Map();
  digestRefreshRequest.value = 0;
  mocks.outlineDigestSync.mockResolvedValue(report());
  mocks.outlineDigestPutInputs.mockResolvedValue(0);
  mocks.outlineDigestStatus.mockResolvedValue(statusOf([]));
  mocks.outlineDigestFocus.mockResolvedValue(undefined);
});

afterEach(() => {
  readerNav.paperId = null;
});

describe("useSectionOutline：节范围（P5E2/F1）", () => {
  it("全文没抽完：版面没就绪、节目录空；抽完之后报节范围、块表、页文本与中文名", async () => {
    const { state, extract, outline, ensureCache } = setup();
    expect(readerNav.spansReady).toBe(false);
    expect(readerNav.spans).toEqual([]);
    expect(ensureCache).not.toHaveBeenCalled();
    state.outline = BOOKMARKS;
    state.fallback = { Conclusion: "结论" };
    state.segments = [done("1 Introduction", "1 引言")];
    await extract();
    expect(outline.ready.value).toBe(true);
    expect(readerNav.spansReady).toBe(true);
    expect(
      readerNav.spans.map((span) => [span.key, span.title, span.startBlock, span.endBlock]),
    ).toEqual([
      ["0", "Introduction", 0, 2],
      ["1", "Method", 2, 4],
      ["2", "Conclusion", 4, 5],
    ]);
    expect(readerNav.located).toEqual({ title: 3, dest: 0, page: 0, none: 0 });
    expect(readerBlocks.value).toHaveLength(5);
    expect(readerPageTextOf.value(2)).toBe("3 Conclusion");
    // 中文名：零成本匹配（同一页上的译文段）优先，兜底表其次，配不上（Method）不在表里。
    expect(readerNav.titleZh).toEqual({ "0": "1 引言", "2": "结论" });
    // 译文段已经在：不再读缓存。
    expect(ensureCache).not.toHaveBeenCalled();
  });

  it("版面建好时翻译段缓存还没读：读一遍（只是读，不发起翻译）；一篇只读一次", async () => {
    const { state, extract, ensureCache } = setup();
    state.outline = BOOKMARKS;
    await extract();
    expect(ensureCache).toHaveBeenCalledTimes(1);
    // 书签晚到重算节范围：不重复读。
    state.dests = { "0": { x: 60, y: 720 } };
    await nextTick();
    expect(ensureCache).toHaveBeenCalledTimes(1);
  });

  it("书签晚于版面到位：目录到了重算一遍（先按认标题，再按书签）", async () => {
    const { state, extract } = setup();
    await extract();
    // 还没有书签：从页文本里认标题（页面上有编号的才算）。
    expect(readerNav.spans.map((span) => span.title)).toEqual([
      "1 Introduction",
      "2 Method",
      "3 Conclusion",
    ]);
    expect(readerNav.spans.every((span) => span.source === "heading")).toBe(true);
    state.outline = [BOOKMARKS[1]!, BOOKMARKS[2]!];
    await nextTick();
    expect(readerNav.spans.map((span) => [span.title, span.source])).toEqual([
      ["Method", "bookmark"],
      ["Conclusion", "bookmark"],
    ]);
    expect(readerNav.located).toEqual({ title: 2, dest: 0, page: 0, none: 0 });
  });

  it("书签目标坐标记下来给落位用：标题文字对不上时按目标点落", async () => {
    const { state, extract } = setup();
    // 「The Method」在页面上叫「2 Method」：标题比对严档配不上，按目标坐标（标题上方一点）落到它下面的第一块。
    state.outline = [
      { title: "The Method", pageNumber: 1, children: [] },
      { title: "3 Conclusion", pageNumber: 2, children: [] },
    ];
    state.dests = { "0": { x: 60, y: 620 } };
    await extract();
    // 它是目录上第一个节：文首并进来（范围从 0 起），标题自己落在块 2 上。
    expect(readerNav.spans[0]).toMatchObject({
      title: "The Method",
      titleBlock: 2,
      startBlock: 0,
      endBlock: 4,
      located: "dest",
    });
    expect(readerNav.located).toEqual({ title: 1, dest: 1, page: 0, none: 0 });
  });
});

describe("useSectionOutline：要点输入的同步（P5E2/F3）", () => {
  it("版面建好、停稳之后报节目录；缺输入的节补送段落；再读一次状态", async () => {
    const { state, extract } = setup();
    state.outline = BOOKMARKS;
    state.segments = [done("Large language models are ubiquitous.", "大语言模型无处不在。")];
    mocks.outlineDigestSync.mockResolvedValue(report(["1"]));
    mocks.outlineDigestStatus.mockResolvedValue(statusOf([{ key: "0", status: "done" }]));
    await extract();
    expect(mocks.outlineDigestSync).not.toHaveBeenCalled();
    await settle();
    expect(mocks.outlineDigestSync).toHaveBeenCalledTimes(1);
    const [paperId, items, currentKey] = mocks.outlineDigestSync.mock.calls[0]!;
    expect(paperId).toBe(9);
    expect(currentKey).toBeNull();
    // 有自己正文的节才报（「结论」底下只有标题：参考文献、致谢、没有正文的节都不生成）。
    expect((items as Array<{ key: string; fingerprint: string }>).map((item) => item.key)).toEqual([
      "0",
      "1",
    ]);
    expect(
      (items as Array<{ fingerprint: string }>).every((item) =>
        /^[0-9a-f]+$/u.test(item.fingerprint),
      ),
    ).toBe(true);
    // 只补送缺输入的那一节（段落送过去，锚留在前端）。
    expect(mocks.outlineDigestPutInputs).toHaveBeenCalledTimes(1);
    const inputs = mocks.outlineDigestPutInputs.mock.calls[0]![1] as Array<{
      key: string;
      paragraphs: string[];
    }>;
    expect(inputs.map((input) => input.key)).toEqual(["1"]);
    expect(inputs[0]!.paragraphs).toEqual(["We present H-GBF, a belief-function fusion."]);
    // 锚：这一节第 1 段在块 3、第 1 页（留在前端，点击要点时落出处）。
    expect(readerAnchors.value.get("1")).toEqual([
      { block: 3, page: 1, needle: "We present H-GBF, a belief-function fusion." },
    ]);
    // 有译文的段用译文：引言那一节的输入（指纹按译文算）。
    const sent = mocks.outlineDigestSync.mock.calls[0]![1] as Array<{
      key: string;
      fingerprint: string;
    }>;
    expect(sent[0]!.key).toBe("0");
    expect(sent[0]!.fingerprint).toBe(fingerprintOf(["大语言模型无处不在。"]));
    expect(mocks.outlineDigestStatus).toHaveBeenCalledWith(9);
    expect(readerNav.digest).toMatchObject({
      modelConfigured: true,
      done: 1,
      total: 1,
      pending: 0,
    });
    expect(readerNav.digest.byKey["0"]?.summary).toBe("小结 0");
  });

  it("报节目录时带上当前所在的节（后端让它排到最前面）", async () => {
    const { state, extract } = setup();
    state.outline = BOOKMARKS;
    state.currentKey = "1";
    await extract();
    await settle();
    expect(mocks.outlineDigestSync.mock.calls[0]![2]).toBe("1");
  });

  it("整篇翻译进行中先不算；译完（指纹变了）再报一遍，后端据此重新生成", async () => {
    const { state, extract } = setup();
    state.outline = BOOKMARKS;
    state.translating = true;
    await extract();
    await settle();
    expect(mocks.outlineDigestSync).not.toHaveBeenCalled();
    state.translating = false;
    state.segments = [done("Large language models are ubiquitous.", "大语言模型无处不在。")];
    await settle();
    expect(mocks.outlineDigestSync).toHaveBeenCalledTimes(1);
    // 译文又到了一段：这一节的指纹变了，再报一遍（后端只重算指纹变了的节）。
    state.segments = [
      done("Large language models are ubiquitous.", "大语言模型无处不在。"),
      done("We present H-GBF, a belief-function fusion.", "我们提出 H-GBF，一种信念函数融合。"),
    ];
    await settle();
    expect(mocks.outlineDigestSync).toHaveBeenCalledTimes(2);
  });

  it("翻译段缓存还在读：读完再算", async () => {
    const { state, extract } = setup();
    state.outline = BOOKMARKS;
    state.loading = true;
    await extract();
    await settle();
    expect(mocks.outlineDigestSync).not.toHaveBeenCalled();
    state.loading = false;
    await settle();
    expect(mocks.outlineDigestSync).toHaveBeenCalledTimes(1);
  });

  it("还有节在排队、在生成：隔一会儿再读状态；读完没有排队的就停", async () => {
    vi.useFakeTimers();
    try {
      const { state, extract } = setup();
      state.outline = BOOKMARKS;
      mocks.outlineDigestStatus.mockResolvedValueOnce(
        statusOf([
          { key: "0", status: "done" },
          { key: "1", status: "running" },
        ]),
      );
      await extract();
      await vi.advanceTimersByTimeAsync(700);
      expect(readerNav.digest.pending).toBe(1);
      mocks.outlineDigestStatus.mockResolvedValue(statusOf([{ key: "0", status: "done" }]));
      await vi.advanceTimersByTimeAsync(1500);
      expect(mocks.outlineDigestStatus).toHaveBeenCalledTimes(2);
      expect(readerNav.digest.pending).toBe(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(mocks.outlineDigestStatus).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("面板要它重读（设置页里配好了模型回来）：重读状态；没配模型时读得慢一些", async () => {
    vi.useFakeTimers();
    try {
      const { state, extract } = setup();
      state.outline = BOOKMARKS;
      mocks.outlineDigestStatus.mockResolvedValue({
        modelConfigured: false,
        items: [{ key: "1", status: "queued", summary: "", points: [], attempts: 0, error: "" }],
      });
      await extract();
      await vi.advanceTimersByTimeAsync(700);
      expect(readerNav.digest).toMatchObject({ modelConfigured: false, pending: 1 });
      // 没配模型：8 秒才看一眼。
      await vi.advanceTimersByTimeAsync(7000);
      expect(mocks.outlineDigestStatus).toHaveBeenCalledTimes(1);
      mocks.outlineDigestStatus.mockResolvedValue(
        statusOf([
          { key: "0", status: "done" },
          { key: "1", status: "done" },
        ]),
      );
      await vi.advanceTimersByTimeAsync(1500);
      expect(readerNav.digest).toMatchObject({ modelConfigured: true, done: 2, pending: 0 });
      digestRefreshRequest.value += 1;
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.outlineDigestStatus).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("「自动生成要点」关着（P5E2/F6）：读数里报出来；有节排队也读得慢一些，开关打开了回到 1.5 秒", async () => {
    vi.useFakeTimers();
    try {
      const { state, extract } = setup();
      state.outline = BOOKMARKS;
      const waiting = [
        { key: "1", status: "queued", summary: "", points: [], attempts: 0, error: "" },
      ];
      mocks.outlineDigestStatus.mockResolvedValue({
        modelConfigured: true,
        autoDigest: false,
        items: waiting,
      });
      await extract();
      await vi.advanceTimersByTimeAsync(700);
      expect(readerNav.digest).toMatchObject({
        modelConfigured: true,
        autoDigest: false,
        pending: 1,
      });
      // 开关关着：没有谁在生成，有节排队也是 8 秒才看一眼。
      await vi.advanceTimersByTimeAsync(7000);
      expect(mocks.outlineDigestStatus).toHaveBeenCalledTimes(1);

      // 设置页里打开开关回来：重读一次；之后有节在排队，回到 1.5 秒一读。
      mocks.outlineDigestStatus.mockResolvedValue({
        modelConfigured: true,
        autoDigest: true,
        items: waiting,
      });
      digestRefreshRequest.value += 1;
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.outlineDigestStatus).toHaveBeenCalledTimes(2);
      expect(readerNav.digest).toMatchObject({ autoDigest: true, pending: 1 });
      await vi.advanceTimersByTimeAsync(1500);
      expect(mocks.outlineDigestStatus).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("命令没接上（联调替身）：这一趟没有要点，不抛错；卸载时计时器清掉", async () => {
    const { state, extract, wrapper } = setup();
    state.outline = BOOKMARKS;
    mocks.outlineDigestSync.mockRejectedValue(new Error("数据库正忙"));
    await extract();
    await settle();
    expect(mocks.outlineDigestPutInputs).not.toHaveBeenCalled();
    expect(readerNav.digest.total).toBe(0);
    wrapper.unmount();
  });
});
