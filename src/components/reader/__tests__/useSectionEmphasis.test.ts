import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h, nextTick, reactive, ref } from "vue";
import { TITLE_EMPHASIS_CLASS, useSectionEmphasis } from "../useSectionEmphasis";
import { useSectionOutline } from "../useSectionOutline";
import type { TranslationSegment } from "../../../api/translation";
import type { PageTextSource } from "../../../reader/text";
import { pageTextIndex } from "../../../reader/text";
import type { OutlineTreeItem } from "../../../reader/outlineSections";
import { publishDigest, publishReaderNav, readerNav } from "../../../reader/readerNav";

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

interface State {
  outline: OutlineTreeItem[];
  scale: number;
  sources: PageTextSource[] | null;
  segments: TranslationSegment[];
  /** 全文抽完的信号（阅读器的 layoutRevision）。 */
  revision: number;
}

/**
 * 阅读器里的接法照原样搭：节范围（useSectionOutline）在前，当前节（useSectionEmphasis）在后，
 * 当前节换了告诉前者调整要点队列的次序。
 */
function setup() {
  const state = reactive<State>({
    outline: [],
    scale: 1,
    sources: null,
    segments: [],
    revision: 0,
  });
  const scrollEl = ref<HTMLElement | null>(null);
  const layers = new Map<number, HTMLElement>();
  let outline!: ReturnType<typeof useSectionOutline>;
  let emphasis!: ReturnType<typeof useSectionEmphasis>;
  const Host = defineComponent({
    setup() {
      outline = useSectionOutline({
        paperId: () => 9,
        outline: () => state.outline,
        dests: () => ({}),
        pageCount: () => 2,
        layoutRevision: () => state.revision,
        sources: () => state.sources,
        pageIndex: () => (state.sources === null ? null : PAGES),
        segments: () => state.segments,
        translating: () => false,
        translationLoading: () => false,
        ensureTranslationCache: vi.fn().mockResolvedValue(undefined),
        titleFallback: () => ({}),
        currentKey: () => emphasis?.currentKey.value ?? null,
      });
      emphasis = useSectionEmphasis(
        {
          spans: outline.spans,
          blocks: outline.blocks,
          ready: outline.ready,
          scale: () => state.scale,
          scrollEl: () => scrollEl.value,
          textLayerOf: (page) => layers.get(page) ?? null,
        },
        { onChange: (key) => outline.focusDigest(key) },
      );
      return () =>
        h(
          "div",
          { ref: scrollEl, "data-testid": "reader-scroll" },
          state.sources === null
            ? []
            : SOURCES.map((_, index) =>
                h(
                  "div",
                  {
                    class: "pdf-page",
                    "data-testid": `pdf-page-${index + 1}`,
                    "data-page-number": String(index + 1),
                  },
                  [h("div", { class: "page-placeholder" })],
                ),
              ),
        );
    },
  });
  const wrapper = mount(Host, { attachTo: document.body });
  /** 全文抽完：阅读器给素材。 */
  const extract = async () => {
    state.sources = SOURCES;
    state.revision += 1;
    await flushPromises();
  };
  /** 滚动区高是 lineAt 的 3 倍、顶边在 0：阅读线落在 y = lineAt（纸面 1:1，第 1 页从 0 排到 792）。 */
  const layoutScroll = async (lineAt = 292) => {
    const scroller = scrollEl.value!;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 700, height: lineAt * 3 }),
    );
    Object.defineProperty(scroller, "clientHeight", { value: lineAt * 3, configurable: true });
    for (const page of scroller.querySelectorAll<HTMLElement>(".pdf-page")) {
      const top = Number(page.dataset.pageNumber) === 1 ? 0 : 804;
      vi.spyOn(page, "getBoundingClientRect").mockReturnValue(
        DOMRect.fromRect({ x: 0, y: top, width: 612, height: 792 }),
      );
      const paper = page.querySelector<HTMLElement>(".page-placeholder")!;
      vi.spyOn(paper, "getBoundingClientRect").mockReturnValue(
        DOMRect.fromRect({ x: 0, y: top, width: 612, height: 792 }),
      );
    }
  };
  /**
   * 第 1 页的文本层：几个片段，各给屏幕上的位置。标题「2 Method」在用户空间 top 610、
   * bottom 597.5、右缘 94（屏幕上 182–194.5）。`width` 默认 30。
   */
  const layerOf = (spans: Array<{ text: string; left: number; top: number; width?: number }>) => {
    const page = scrollEl.value!.querySelector<HTMLElement>('[data-page-number="1"]')!;
    const layer = document.createElement("div");
    layer.className = "textLayer";
    for (const span of spans) {
      const node = document.createElement("span");
      node.textContent = span.text;
      vi.spyOn(node, "getBoundingClientRect").mockReturnValue(
        DOMRect.fromRect({ x: span.left, y: span.top, width: span.width ?? 30, height: 12 }),
      );
      layer.appendChild(node);
    }
    vi.spyOn(layer, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 612, height: 792 }),
    );
    page.appendChild(layer);
    layers.set(1, layer);
    return layer;
  };
  return { state, scrollEl, wrapper, outline, emphasis, extract, layoutScroll, layerOf };
}

async function opened(lineAt = 292) {
  const app = setup();
  app.state.outline = BOOKMARKS;
  await app.extract();
  await app.layoutScroll(lineAt);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  publishReaderNav({ paperId: 9, outline: [], pageCount: 2, page: 1 });
  publishDigest({ modelConfigured: true, done: 0, total: 0, pending: 0, failed: 0, byKey: {} });
  readerNav.currentKey = null;
  mocks.outlineDigestFocus.mockResolvedValue(undefined);
  mocks.outlineDigestSync.mockResolvedValue({
    modelConfigured: true,
    total: 3,
    todo: 0,
    queued: 0,
    running: 0,
    done: 3,
    failed: 0,
    missingInput: [],
  });
});

afterEach(() => {
  readerNav.paperId = null;
  readerNav.currentKey = null;
});

describe("useSectionEmphasis：当前节按阅读线判（P5E2/F4）", () => {
  it("阅读线（顶边往下三分之一）落在哪一页的哪个高度，线上方最近的节标题就是当前节", async () => {
    const { emphasis } = await opened();
    emphasis.updateCurrent();
    expect(readerNav.currentKey).toBe("1");
  });

  it("节范围建好的时候不滚动也算一次当前节（打开文献恢复到上次那一页：页码比版面先到位）", async () => {
    const { state, extract, layoutScroll } = setup();
    state.outline = BOOKMARKS;
    await extract();
    await layoutScroll();
    // 版面建好那一刻页面还没量出来：这一下算不出。
    expect(readerNav.currentKey).toBeNull();
    // 节目录到位、节范围重建：没有人滚动，当前节自己出来。
    state.revision += 1;
    await nextTick();
    await flushPromises();
    expect(readerNav.currentKey).toBe("1");
  });

  it("阅读线还在全文第一个标题之前：没有当前节；滚过标题才有", async () => {
    // 阅读线在用户空间 720（屏幕上 72）：还在「1 Introduction」（top 710）之上。
    const { emphasis, scrollEl } = await opened(72);
    emphasis.updateCurrent();
    expect(readerNav.currentKey).toBeNull();
    expect(emphasis.titleMarker.value).toBeNull();
    // 往下滚到引言的正文里。
    vi.spyOn(scrollEl.value!, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 700, height: 336 }),
    );
    Object.defineProperty(scrollEl.value!, "clientHeight", { value: 336, configurable: true });
    emphasis.updateCurrent();
    expect(readerNav.currentKey).toBe("0");
  });

  it("滚到下一页的标题之下：取下一页的", async () => {
    const { emphasis, scrollEl } = await opened();
    emphasis.updateCurrent();
    vi.spyOn(scrollEl.value!, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 700, height: 3000 }),
    );
    Object.defineProperty(scrollEl.value!, "clientHeight", { value: 3000, configurable: true });
    emphasis.updateCurrent();
    expect(readerNav.currentKey).toBe("2");
  });

  it("原栏收起（量不出尺寸）：保持上一次的当前节", async () => {
    const { emphasis, scrollEl } = await opened();
    emphasis.updateCurrent();
    expect(readerNav.currentKey).toBe("1");
    Object.defineProperty(scrollEl.value!, "clientHeight", { value: 0, configurable: true });
    emphasis.updateCurrent();
    expect(readerNav.currentKey).toBe("1");
  });

  it("当前节变了告诉节范围那一边（它据此把这一节排到要点队列最前面）；都生成完了就不用", async () => {
    vi.useFakeTimers();
    try {
      // 阅读线在引言的正文里：当前节是「引言」。
      const { emphasis, scrollEl } = await opened(112);
      // 状态里「方法」还在排队。
      mocks.outlineDigestStatus.mockResolvedValue({
        modelConfigured: true,
        items: [
          { key: "0", status: "done", summary: "", points: [], attempts: 0, error: "" },
          { key: "1", status: "queued", summary: "", points: [], attempts: 0, error: "" },
        ],
      });
      await vi.advanceTimersByTimeAsync(700);
      expect(readerNav.digest.pending).toBe(1);
      // 判出当前节（「引言」）：还有节在排队，告诉后端。
      emphasis.updateCurrent();
      expect(readerNav.currentKey).toBe("0");
      expect(mocks.outlineDigestFocus).toHaveBeenCalledWith(9, "0");
      mocks.outlineDigestFocus.mockClear();
      // 阅读线挪到「2 方法」之下：当前节换成「方法」，请后端把它排到最前面。
      vi.spyOn(scrollEl.value!, "getBoundingClientRect").mockReturnValue(
        DOMRect.fromRect({ x: 0, y: 0, width: 700, height: 876 }),
      );
      Object.defineProperty(scrollEl.value!, "clientHeight", { value: 876, configurable: true });
      emphasis.updateCurrent();
      expect(readerNav.currentKey).toBe("1");
      expect(mocks.outlineDigestFocus).toHaveBeenCalledWith(9, "1");
      // 都生成完了（下一次刷新状态里没有排队的）：再换当前节也不叫后端调整次序。
      mocks.outlineDigestFocus.mockClear();
      mocks.outlineDigestStatus.mockResolvedValue({
        modelConfigured: true,
        items: [{ key: "0", status: "done", summary: "", points: [], attempts: 0, error: "" }],
      });
      await vi.advanceTimersByTimeAsync(1500);
      expect(readerNav.digest.pending).toBe(0);
      vi.spyOn(scrollEl.value!, "getBoundingClientRect").mockReturnValue(
        DOMRect.fromRect({ x: 0, y: 0, width: 700, height: 336 }),
      );
      Object.defineProperty(scrollEl.value!, "clientHeight", { value: 336, configurable: true });
      emphasis.updateCurrent();
      expect(readerNav.currentKey).toBe("0");
      expect(mocks.outlineDigestFocus).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("useSectionEmphasis：当前节标题的强调（P5E2/F4）", () => {
  it("文本层里落在标题矩形上的片段加类；换了一节，上一节的摘掉；强调条按缩放画在标题行首", async () => {
    const { emphasis, layerOf, state, scrollEl } = await opened();
    const layer = layerOf([
      { text: "Large", left: 54, top: 236 }, // 引言的正文（标题之上）
      { text: "2", left: 54, top: 182, width: 5 }, // 「2 Method」自己
      { text: "Method", left: 64, top: 182 },
      { text: "We present", left: 54, top: 236 }, // 标题下面的正文
    ]);
    const spans = Array.from(layer.children) as HTMLElement[];
    emphasis.updateCurrent();
    await nextTick();
    expect(spans.map((span) => span.classList.contains(TITLE_EMPHASIS_CLASS))).toEqual([
      false,
      true,
      true,
      false,
    ]);
    // 强调条：标题块的左边 9px、顶边按用户空间坐标 × 缩放。
    expect(emphasis.titleMarker.value).toEqual({
      page: 1,
      key: "1",
      style: { left: "45px", top: "182px", height: "12.5px" },
    });
    state.scale = 2;
    await nextTick();
    expect(emphasis.titleMarker.value?.style).toEqual({
      left: "99px",
      top: "364px",
      height: "25px",
    });
    // 滚到第 2 页：上一节的类摘掉；那一页还没有文本层，先不画。
    vi.spyOn(scrollEl.value!, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 700, height: 3000 }),
    );
    Object.defineProperty(scrollEl.value!, "clientHeight", { value: 3000, configurable: true });
    emphasis.updateCurrent();
    await nextTick();
    expect(readerNav.currentKey).toBe("2");
    expect(spans.map((span) => span.classList.contains(TITLE_EMPHASIS_CLASS))).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(emphasis.titleMarker.value).toMatchObject({ page: 2, key: "2" });
  });

  it("文本层画好了：这一页上有当前节的标题就补上强调", async () => {
    const { emphasis, layerOf } = await opened();
    emphasis.updateCurrent();
    await nextTick();
    // 文本层这时才画出来（按需渲染）。
    const layer = layerOf([{ text: "2 Method", left: 54, top: 182, width: 40 }]);
    emphasis.onTextLayer(99);
    expect(layer.children[0]!.classList.contains(TITLE_EMPHASIS_CLASS)).toBe(false);
    emphasis.onTextLayer(1);
    expect(layer.children[0]!.classList.contains(TITLE_EMPHASIS_CLASS)).toBe(true);
  });
});
