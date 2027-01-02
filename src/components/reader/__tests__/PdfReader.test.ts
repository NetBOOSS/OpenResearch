import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  enableAutoUnmount,
  flushPromises,
  mount,
  type BaseWrapper,
  type VueWrapper,
} from "@vue/test-utils";
import { nextTick } from "vue";
import type { TurnOutcome } from "../../../api/agent";
import PdfReader from "../PdfReader.vue";
import type { PaperRecord } from "../../../api/library";
import type { NoteRecord } from "../../../api/annotations";
import type { StreamHandlers } from "../../../api/chat";
import { itemsToText, type TextItem } from "../../../reader/text";
import {
  chat,
  closeSelectionTranslation,
  openConversation,
  panelOpen,
  selection,
  selectionPins,
  send,
  useSelectionTranslations,
} from "../../../ai/store";
import { noteStore, noteUi, requestNoteJump } from "../../../reader/annotationStore";
import { highlightStore } from "../../../reader/highlightStore";
import { SEARCH_DEBOUNCE_MS } from "../../../reader/useTextSearch";
import { pointOfOffset } from "../../../reader/textMarks";
// 知识跳转的总线（P5B3/E2 落点的用例直接往总线上发请求）。
import { knowledgeJump, requestKnowledgeJump } from "../../../reader/knowledgeStore";
// 阅读器报给「脉络」的读数（P5B3/E1、E3）。
import { readerNav } from "../../../reader/readerNav";
import type { HighlightRecord } from "../../../api/highlights";
import { jobOf } from "../../../ai/translationStore";

// 上面 M5 的用例会把 document.getSelection 换成假的（不还原）；R4/T5 的用例要在真的
// 文本层里选字，先把真的留住。
const realGetSelection = document.getSelection.bind(document);

// 每个用例结束后自动卸载组件（清理全局 keydown 监听，避免用例间串扰）。
enableAutoUnmount(afterEach);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // 对照栏里的划线译文是模块级状态：别带到下一个用例。
  useSelectionTranslations(null);
});

const mocks = vi.hoisted(() => ({
  readPaper: vi.fn(),
  loadPdf: vi.fn(),
  updateReadingProgress: vi.fn(),
  savePageTexts: vi.fn(),
  parsePaperWithMinerU: vi.fn(),
  textLayerClass: vi.fn(),
  /** 用例给了文本层内容时，假的 pdf.js TextLayer 把它摆进容器（照 pdf.js 的样子：span 片段 + br） */
  textLayerHtml: vi.fn(),
  listChatSessions: vi.fn(),
  createChatSession: vi.fn(),
  listChatMessages: vi.fn(),
  clearChat: vi.fn(),
  streamTranslation: vi.fn(),
  getPaperTranslation: vi.fn(),
  getTranslationConcurrency: vi.fn(),
  translatePaper: vi.fn(),
  cancelTranslatePaper: vi.fn(),
  /** 打开译文时的对账（P5B2/C1）：默认返回 undefined（不算对不上），用例按需改。 */
  translationNeedsResync: vi.fn(),
  setTranslationConcurrency: vi.fn(),
}));

// 对话现在走 agent_send（二期 B7）：界面上只认它的事件流和权威结果。
const agentMocks = vi.hoisted(() => ({
  agentSend: vi.fn(),
  agentCancel: vi.fn(),
  agentBackendStatus: vi.fn(),
  updateUiContext: vi.fn(),
}));

const annotationMocks = vi.hoisted(() => ({
  listNotes: vi.fn(),
  createNote: vi.fn(),
  updateNote: vi.fn(),
  deleteNote: vi.fn(),
}));

vi.mock("../../../api/agent", () => ({
  agentSend: agentMocks.agentSend,
  agentCancel: agentMocks.agentCancel,
  agentBackendStatus: agentMocks.agentBackendStatus,
  updateUiContext: agentMocks.updateUiContext,
}));

vi.mock("../../../api/library", () => ({
  readPaper: mocks.readPaper,
  updateReadingProgress: mocks.updateReadingProgress,
  savePageTexts: mocks.savePageTexts,
  parsePaperWithMinerU: mocks.parsePaperWithMinerU,
}));

vi.mock("../../../api/annotations", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/annotations")>();
  return { ...actual, ...annotationMocks };
});

const highlightMocks = vi.hoisted(() => ({
  listHighlights: vi.fn(),
  createHighlight: vi.fn(),
  setHighlightColor: vi.fn(),
  deleteHighlight: vi.fn(),
}));

vi.mock("../../../api/highlights", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/highlights")>();
  return { ...actual, ...highlightMocks };
});

vi.mock("../../../api/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/chat")>();
  return { ...actual, ...mocks };
});

vi.mock("../../../api/translation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/translation")>();
  return { ...actual, ...mocks };
});

// v0.4.6/#8：整篇翻译前先看有没有启用中的模型。缺省当作配好了（要验「没配模型」的用例自己改）。
const providerMocks = vi.hoisted(() => ({
  hasActiveModelProvider: vi.fn(),
}));

vi.mock("../../../api/providers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/providers")>();
  return { ...actual, ...providerMocks };
});

// 书签标题批量译名（五期 P5B2/D2）：缺省回空表（= 一个都译不出）。
const outlineMocks = vi.hoisted(() => ({
  translateOutlineTitles: vi.fn(),
}));

vi.mock("../../../api/outline", () => ({
  translateOutlineTitles: outlineMocks.translateOutlineTitles,
}));

vi.mock("../../../reader/pdfjs", () => ({
  loadPdf: mocks.loadPdf,
  pdfjsLib: {
    TextLayer: class {
      private readonly params: unknown;
      constructor(params: unknown) {
        this.params = params;
        mocks.textLayerClass(params);
      }
      render() {
        const html = mocks.textLayerHtml();
        const container = (this.params as { container?: HTMLElement }).container;
        if (typeof html === "string" && container) {
          container.innerHTML = html;
        }
        return Promise.resolve();
      }
      cancel() {}
    },
  },
}));

function fakePage(pageNumber: number) {
  return {
    pageNumber,
    getViewport: ({ scale }: { scale: number }) => ({
      width: 600 * scale,
      height: 800 * scale,
      viewBox: [0, 0, 600, 800],
    }),
    render: () => ({ promise: Promise.resolve() }),
    cleanup: () => {},
  };
}

/** 带文字内容的页：lines 依次是正文行（栏宽 108–504，行距 12）。 */
function textPage(pageNumber: number, lines: string[]) {
  return {
    ...fakePage(pageNumber),
    getTextContent: async () => ({
      items: lines.map((text, i) => ({
        str: text,
        transform: [10, 0, 0, 10, 108, 600 - i * 12],
        width: 396,
        height: 10,
        hasEOL: true,
      })),
    }),
  };
}

/** 译文浮层是异步加载的 Markdown 组件渲染的：等它出现。 */
async function settleOverlay(wrapper: VueWrapper) {
  for (let round = 0; round < 200; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    await flushPromises();
    if (wrapper.find('[data-testid="translate-overlay"] .md').exists()) {
      return;
    }
  }
}

/**
 * v0.4.6/#8：整篇翻译先弹按钮旁的确认浮层，点「翻译全文 / 重新翻译」才发请求。
 * 浮层 Teleport 到 body，不走 wrapper.find。
 */
async function confirmTranslate() {
  await flushPromises();
  const ok = document.body.querySelector<HTMLButtonElement>('[data-testid="translate-confirm-ok"]');
  if (!ok) {
    throw new Error("确认浮层没出来");
  }
  ok.click();
  await flushPromises();
}

function fakeDoc(numPages: number) {
  const pages = Array.from({ length: numPages }, (_, i) => fakePage(i + 1));
  return {
    numPages,
    getPage: (n: number) => Promise.resolve(pages[n - 1]),
    destroy: () => Promise.resolve(),
  };
}

/** 文档内搜索用的假文字片段：和 LAYER_HTML 同一页文字（两个行尾）。 */
const LAYER_ITEMS = [
  { str: "We apply ", hasEOL: false },
  { str: "R-GCNs", hasEOL: true },
  { str: " to two tasks.", hasEOL: true },
];
const getTextContent = vi.fn(async () => ({ items: LAYER_ITEMS }));

/** 带文本层的假文档：页对象有 streamTextContent（PdfPage 才会去画文本层）和 getTextContent（搜索用）。 */
function layeredDoc(numPages: number) {
  const pages = Array.from({ length: numPages }, (_, i) => ({
    ...fakePage(i + 1),
    streamTextContent: () => null,
    getTextContent,
  }));
  return {
    numPages,
    getPage: (n: number) => Promise.resolve(pages[n - 1]),
    destroy: () => Promise.resolve(),
  };
}

function paper(overrides: Partial<PaperRecord>): PaperRecord {
  return {
    id: 7,
    collectionId: null,
    title: "Attention Is All You Need",
    authors: "",
    year: null,
    journal: "",
    remarks: "",
    filePath: "papers/a.pdf",
    currentPage: 1,
    totalPages: null,
    progressPercent: null,
    createdAt: "2026-12-24 12:00:00",
    ...overrides,
  };
}

/**
 * 记下阅读器滚动到过哪些页（连续模式的翻页靠 scrollIntoView；jsdom 里本来没有这个方法）。
 * `run` 里挂载 / 操作并返回组件；这里替它多等一帧——打开后的跳页就是那一帧才滚的。
 */
async function trackScrolling(run: () => Promise<VueWrapper>) {
  const scrollIntoView = vi.fn();
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    value: scrollIntoView,
    configurable: true,
    writable: true,
  });
  try {
    const wrapper = await run();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const scrolledTo = scrollIntoView.mock.instances.map(
      (element) => (element as HTMLElement).dataset.testid,
    );
    return { wrapper, scrolledTo };
  } finally {
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  }
}

beforeEach(async () => {
  vi.clearAllMocks();
  // 会话（二期 C）：这些用例只关心页上下文。上下文里先不给会话，发第一条消息时建出文献 7 的一个。
  mocks.listChatSessions.mockResolvedValue([]);
  mocks.listChatMessages.mockResolvedValue([]);
  mocks.createChatSession.mockResolvedValue({
    id: 1,
    paperId: 7,
    kind: "paper",
    title: "新会话",
    backend: "auto",
    agentSessionId: "",
    createdAt: "2026-12-24 12:00:00",
    updatedAt: "2026-12-24 12:00:00",
  });
  // AI 状态是全局单例：每个用例从「没有会话、没有浮层、AI 栏展开」开始。
  await openConversation(null);
  closeSelectionTranslation();
  panelOpen.value = true;
  mocks.readPaper.mockResolvedValue(new ArrayBuffer(8));
  mocks.updateReadingProgress.mockResolvedValue(undefined);
  mocks.savePageTexts.mockResolvedValue({ written: 3, skipped: 0 });
  mocks.parsePaperWithMinerU.mockRejectedValue(new Error("MinerU unavailable"));
  // 翻译缓存缺省是空的、并发度 2（五期 P5B2/D2 起书签栏一打开就读一遍缓存给中文名做零成本匹配）。
  mocks.getPaperTranslation.mockResolvedValue([]);
  mocks.getTranslationConcurrency.mockResolvedValue(2);
  mocks.cancelTranslatePaper.mockResolvedValue(true);
  providerMocks.hasActiveModelProvider.mockResolvedValue(true);
  outlineMocks.translateOutlineTitles.mockResolvedValue({});
  mocks.loadPdf.mockImplementation(async () => ({
    doc: fakeDoc(3),
    destroy: () => Promise.resolve(),
  }));
  resetNotes();
  resetHighlights();
  mocks.textLayerHtml.mockReturnValue(null);
});

describe("PdfReader T4.1", () => {
  it("MinerU 成功时直接写页缓存，pdf.js 只负责渲染和兜底", async () => {
    mocks.parsePaperWithMinerU.mockResolvedValueOnce({
      pages: [{ pageNo: 1, text: "MinerU text" }],
      cache: { written: 1, skipped: 0 },
      elapsedMs: 1200,
      source: "mineru-basic-onnx" as const,
    });
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();

    await vi.waitFor(() => expect(mocks.parsePaperWithMinerU).toHaveBeenCalledWith(7));
    expect(mocks.savePageTexts).not.toHaveBeenCalled();
    expect(mocks.loadPdf).toHaveBeenCalled();
    expect(wrapper.find('[data-testid="reader-scroll"]').exists()).toBe(true);
  });

  it("加载字节并渲染首页，页码指示正确，性能打点存在", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();

    expect(mocks.readPaper).toHaveBeenCalledWith(7);
    expect(mocks.loadPdf).toHaveBeenCalled();
    expect(wrapper.find('[data-testid="reader-loading"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="reader-scroll"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("1 / 3");
    expect(wrapper.find('[data-testid="pdf-page-1"]').exists()).toBe(true);
    const timing = wrapper.find('[data-testid="perf-timing"]').text();
    expect(timing).toContain("load=");
    expect(timing).toContain("total=");
  });

  it("打开时恢复上次阅读页", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({ currentPage: 2 }) } });
    await flushPromises();
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("2 / 3");
    expect(wrapper.find('[data-testid="pdf-page-2"]').exists()).toBe(true);
  });

  it("页码超界时钳制到最后一页", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({ currentPage: 99 }) } });
    await flushPromises();
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("3 / 3");
  });

  it("带着目标页挂载（阅读器是因为跳转才换的这一篇）：加载完成后翻过去，不回到上次的页", async () => {
    // 连续模式靠滚动到那一页：要等各页画出来再滚。早一帧会找不到滚动目标，「落定」时
    // 页码会被算回视口中线那一页（浏览器 + 联调桥里是第 1 页）。
    const { wrapper, scrolledTo } = await trackScrolling(async () => {
      const wrapper = mount(PdfReader, {
        props: { paper: paper({ currentPage: 2 }), jump: { page: 3, nonce: 1 } },
      });
      await flushPromises();
      return wrapper;
    });
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("3 / 3");
    expect(scrolledTo).toContain("pdf-page-3");
    expect(scrolledTo).not.toContain("pdf-page-2");
  });

  it("加载途中来了跳页请求：记下，文档就绪后翻过去", async () => {
    let release!: (value: {
      doc: ReturnType<typeof fakeDoc>;
      destroy: () => Promise<void>;
    }) => void;
    mocks.loadPdf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const { wrapper, scrolledTo } = await trackScrolling(async () => {
      const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
      await flushPromises();
      await wrapper.setProps({ jump: { page: 2, nonce: 1 } });
      expect(wrapper.find('[data-testid="reader-loading"]').exists()).toBe(true);

      release({ doc: fakeDoc(3), destroy: () => Promise.resolve() });
      await flushPromises();
      return wrapper;
    });
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("2 / 3");
    expect(scrolledTo).toContain("pdf-page-2");
  });

  it("加载完成后换目标页：直接翻过去", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    await wrapper.setProps({ jump: { page: 2, nonce: 1 } });
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("2 / 3");
    await wrapper.setProps({ jump: { page: 1, nonce: 2 } });
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("1 / 3");
  });

  it("翻页即上报界面状态（二期 E8）：500 毫秒防抖，连翻两页只报最后那一页", async () => {
    vi.useFakeTimers();
    try {
      const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
      await flushPromises();
      agentMocks.updateUiContext.mockClear();

      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
      await flushPromises();
      vi.advanceTimersByTime(300);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
      await flushPromises();
      expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("3 / 3");
      // 第二次翻页把 500 毫秒重新计：离第一次翻页已经过了 600 毫秒，还是不该报。
      vi.advanceTimersByTime(300);
      expect(agentMocks.updateUiContext).not.toHaveBeenCalled();

      vi.advanceTimersByTime(200);
      expect(agentMocks.updateUiContext).toHaveBeenCalledTimes(1);
      expect(agentMocks.updateUiContext).toHaveBeenLastCalledWith({
        paperId: 7,
        page: 3,
        selection: "",
      });
      wrapper.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("开发直连源（devSourceUrl）不报界面状态；卸载时不再补报", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
      }),
    );
    const wrapper = mount(PdfReader, {
      props: { paper: paper({}), devSourceUrl: "/tmp-perf/x.pdf" },
    });
    await flushPromises();
    agentMocks.updateUiContext.mockClear();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    await flushPromises();
    await new Promise<void>((resolve) => setTimeout(resolve, 700));
    expect(agentMocks.updateUiContext).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("加载失败显示错误", async () => {
    mocks.readPaper.mockRejectedValue(new Error("no such file"));
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    expect(wrapper.find('[data-testid="reader-error"]').text()).toContain("PDF 加载失败");
  });

  it("关闭按钮 emit close（R6-A/E3：✕ 图标，tooltip「关闭文献」）", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    const close = wrapper.find('[data-testid="reader-close"]');
    expect(close.attributes("title")).toBe("关闭文献");
    expect(close.attributes("aria-label")).toBe("关闭文献");
    expect(close.find("svg").exists()).toBe(true);
    await close.trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("devSourceUrl 走 fetch 通道", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
    });
    vi.stubGlobal("fetch", fetchMock);
    const wrapper = mount(PdfReader, {
      props: { paper: paper({}), devSourceUrl: "/tmp-perf/big.pdf" },
    });
    await flushPromises();

    expect(fetchMock).toHaveBeenCalledWith("/tmp-perf/big.pdf");
    expect(mocks.readPaper).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="pdf-page-1"]').exists()).toBe(true);
    // 开发直连源没有后端：不回传页文本。
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.savePageTexts).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("打开文献后把每页规整文本回传 Rust 落库（二期 D1 页级缓存）", async () => {
    const pages = [
      textPage(1, ["Attention Is All You Need", "Ashish Vaswani et al."]),
      textPage(2, [
        "The dominant sequence transduction models",
        "are based on recurrent networks.",
      ]),
      textPage(3, ["Conclusion", "We achieved state of the art."]),
    ];
    mocks.loadPdf.mockImplementation(async () => ({
      doc: {
        numPages: 3,
        getPage: (n: number) => Promise.resolve(pages[n - 1]),
        destroy: () => Promise.resolve(),
      },
      destroy: () => Promise.resolve(),
    }));
    mount(PdfReader, { props: { paper: paper({ id: 42 }) } });

    // 抽取是逐页串行的异步链：等回传发生。
    await vi.waitFor(() => expect(mocks.savePageTexts).toHaveBeenCalledTimes(1));
    const [paperId, payload] = mocks.savePageTexts.mock.calls[0] as [
      number,
      Array<{ pageNo: number; text: string }>,
    ];
    expect(paperId).toBe(42);
    // 每页一行、页码从 1 连续编号（行数 = 页数是验收口径）。
    expect(payload.map((page) => page.pageNo)).toEqual([1, 2, 3]);
    // 存的就是同一条规整管线的输出（页文本与 itemsToText 逐字相同，
    // 段落怎么切是 text.ts 自己的测试覆盖的事）。
    const firstPageItems = (await pages[0].getTextContent()).items as TextItem[];
    expect(payload[0].text).toBe(itemsToText(firstPageItems, { top: 800, bottom: 0 }));
    expect(payload[0].text).toContain("Attention Is All You Need");
  });
});

describe("PdfReader T4.2：翻页/缩放/适宽/模式", () => {
  it("连续模式渲染全部页占位，进入单页模式只渲染当前页", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();

    expect(wrapper.find('[data-testid="pdf-page-1"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="pdf-page-3"]').exists()).toBe(true);

    await wrapper.find('[data-testid="mode-toggle"]').trigger("click");
    expect(wrapper.find('[data-testid="pdf-page-1"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="pdf-page-2"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="pdf-page-3"]').exists()).toBe(false);
  });

  it("快捷键 → 翻页、← 回翻、钳制到边界", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    await flushPromises();
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("2 / 3");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    await flushPromises();
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("3 / 3");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }));
    await flushPromises();
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("2 / 3");
  });

  it("＋/− 调整缩放并显示百分比，适宽切换", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();

    // jsdom 无 ResizeObserver，适宽计算退回手动倍率（默认 1.2 = 120%）。
    expect(wrapper.find('[data-testid="zoom-indicator"]').text()).toBe("120%");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "+" }));
    await flushPromises();
    expect(wrapper.find('[data-testid="zoom-indicator"]').text()).toBe("140%");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "-" }));
    await flushPromises();
    expect(wrapper.find('[data-testid="zoom-indicator"]').text()).toBe("120%");

    // 手动缩放后适宽自动关闭。
    expect(wrapper.find('[data-testid="fit-width"]').classes()).not.toContain("is-active");

    await wrapper.find('[data-testid="fit-width"]').trigger("click");
    expect(wrapper.find('[data-testid="fit-width"]').classes()).toContain("is-active");
  });

  it("手动缩放的范围是 0.8–3 倍（三期 R3/T1 与排版保真对齐）：到头就停", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    const zoomText = () => wrapper.find('[data-testid="zoom-indicator"]').text();
    const press = async (key: string, times: number) => {
      for (let index = 0; index < times; index += 1) {
        window.dispatchEvent(new KeyboardEvent("keydown", { key }));
      }
      await flushPromises();
    };

    // 默认 1.2：减三次是 1.0 → 0.8 → 到头。
    await press("-", 3);
    expect(zoomText()).toBe("80%");
    // 0.8 起加十一次到 3.0，第十二次到头。
    await press("+", 12);
    expect(zoomText()).toBe("300%");
  });

  it("页码输入框跳转", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();

    await wrapper.find('[data-testid="page-input"]').setValue("3");
    await wrapper.find(".page-jump").trigger("submit");
    await flushPromises();
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("3 / 3");

    // 越界输入被钳制。
    await wrapper.find('[data-testid="page-input"]').setValue("99");
    await wrapper.find(".page-jump").trigger("submit");
    await flushPromises();
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("3 / 3");
  });

  it("输入框聚焦时快捷键不劫持", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    await wrapper.find('[data-testid="page-input"]').setValue("2");
    const input = wrapper.find('[data-testid="page-input"]').element as HTMLInputElement;
    Object.defineProperty(input, "tagName", { value: "INPUT" });
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await flushPromises();
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("1 / 3");
  });

  it("被设置页盖住时（covered，R1/T4）快捷键不翻页不缩放；盖子掀开就恢复", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}), covered: true } });
    await flushPromises();

    // 盖着的时候焦点在设置页的按钮 / 下拉框上，方向键不该动底下被盖住的阅读器。
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "+" }));
    await flushPromises();
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("1 / 3");
    expect(wrapper.find('[data-testid="zoom-indicator"]').text()).toBe("120%");
    expect(wrapper.find(".pdf-reader").classes()).toContain("covered");

    await wrapper.setProps({ covered: false });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    await flushPromises();
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("2 / 3");
    expect(wrapper.find(".pdf-reader").classes()).not.toContain("covered");
  });
});

describe("PdfReader M7：阅读模式（F7 文案 / F8 单页从页首开始）", () => {
  /** jsdom 不排版：给滚动区装一个可读写的滚动位置。 */
  function trackScroll(scroller: HTMLElement) {
    const state = { top: 0, left: 0 };
    for (const [property, key] of [
      ["scrollTop", "top"],
      ["scrollLeft", "left"],
    ] as const) {
      Object.defineProperty(scroller, property, {
        configurable: true,
        get: () => state[key],
        set: (value: number) => {
          state[key] = value;
        },
      });
    }
    return state;
  }

  it("按钮用直白的说法写当前模式，并用一句话说明；界面里不再出现「连续滚动」", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    const button = wrapper.find('[data-testid="mode-toggle"]');
    expect(button.text()).toBe("上下滚动");
    expect(button.attributes("title")).toBe(
      "现在是上下滚动：所有页连成一长条，滚动阅读。点一下换成一次一页。",
    );
    expect(wrapper.text()).not.toContain("连续滚动");

    await button.trigger("click");
    expect(button.text()).toBe("一次一页");
    expect(button.attributes("title")).toBe(
      "现在是一次一页：一屏一页，用 ← → 翻页。点一下换成上下滚动。",
    );
    expect(wrapper.text()).not.toContain("连续滚动");
  });

  it("一次一页里翻页后从页首开始：上一页滚到的位置不带给下一页", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    const scroller = wrapper.find('[data-testid="reader-scroll"]').element as HTMLElement;
    const scroll = trackScroll(scroller);

    await wrapper.find('[data-testid="mode-toggle"]').trigger("click");
    await flushPromises();
    // 读者在这一页里往下、往右滚了一段
    scroll.top = 300;
    scroll.left = 120;

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    await flushPromises();
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("2 / 3");
    expect([scroll.top, scroll.left]).toEqual([0, 0]);
  });

  it("上下滚动时滚在中间，切到一次一页也从页首开始", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    const scroller = wrapper.find('[data-testid="reader-scroll"]').element as HTMLElement;
    const scroll = trackScroll(scroller);

    scroll.top = 3000;
    await wrapper.find('[data-testid="mode-toggle"]').trigger("click");
    await flushPromises();
    expect(scroller.classList).toContain("single");
    expect(scroll.top).toBe(0);
  });

  it("上下滚动模式不动滚动位置（翻页、切回来都由原有的跳转逻辑负责）", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    const scroller = wrapper.find('[data-testid="reader-scroll"]').element as HTMLElement;
    const scroll = trackScroll(scroller);

    scroll.top = 777;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    await flushPromises();
    // 连续模式翻页走 scrollIntoView（jsdom 里没有），不能被这里顺手归零
    expect(scroll.top).toBe(777);
  });

  it("一次一页的居中不用 align-items / justify-content 的 center", async () => {
    // jsdom 不排版，量不出「页面顶部被遮住」。这里守住根因：
    // center 对齐在页面比滚动区高（或宽）时会把超出的一半放到起点之前，那一半永远滚不回来。
    const source = (await import("../PdfReader.vue?raw")).default as string;
    const body = (pattern: RegExp) => source.match(pattern)?.[1] ?? "";
    const container = body(/\.reader-scroll\.single \{([^}]*)\}/);
    expect(container).toContain("display: flex");
    expect(container).not.toMatch(/center/);
    // 页面靠自动外边距居中：放得下时居中，放不下时贴着起点
    expect(body(/\.reader-scroll\.single > :deep\(\.pdf-page\) \{([^}]*)\}/)).toContain(
      "margin: auto",
    );
  });
});

describe("PdfReader T4.3：书签导航", () => {
  function docWithOutline() {
    const doc = fakeDoc(3);
    return {
      ...doc,
      getOutline: () =>
        Promise.resolve([
          {
            title: "Introduction",
            dest: ["ref-0", { name: "XYZ" }],
            items: [{ title: "1.1 Motivation", dest: ["ref-1", { name: "XYZ" }], items: [] }],
          },
          { title: "Related Work", dest: "named-dest", items: [] },
        ]),
      getDestination: (name: string) =>
        Promise.resolve(name === "named-dest" ? ["ref-2", { name: "XYZ" }] : null),
      getPageIndex: (pageRef: unknown) => {
        const refs = ["ref-0", "ref-1", "ref-2"];
        return Promise.resolve(refs.indexOf(String(pageRef)));
      },
    };
  }

  it("有书签：显示入口，面板递归渲染，点击跳页", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: docWithOutline(),
      destroy: () => Promise.resolve(),
    }));
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();

    expect(wrapper.find('[data-testid="outline-toggle"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="outline-panel"]').exists()).toBe(false);

    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    expect(wrapper.find('[data-testid="outline-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="outline-panel"]').text()).toContain("Introduction");
    expect(wrapper.find('[data-testid="outline-panel"]').text()).toContain("1.1 Motivation");

    await wrapper.find('[data-testid="outline-item-2"]').trigger("click");
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("2 / 3");

    // 命名目标解析到第 3 页。
    await wrapper.find('[data-testid="outline-item-3"]').trigger("click");
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("3 / 3");

    // 常驻侧栏：点了条目以后栏还在，按钮也还亮着（不并排时的老行为不变）。
    expect(wrapper.find('[data-testid="outline-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="outline-toggle"]').classes()).toContain("is-active");
    expect(wrapper.find('[data-testid="outline-panel"]').classes()).not.toContain("is-floating");
  });

  // ---------- 五期 P5B2/D2：书签的中文译名 ----------
  /**
   * 带文字的页：标题行短（没排满 → 自成一段），下面两行正文排满到栏的右缘。
   * 书签同 docWithOutline：Introduction → 第 1 页，1.1 Motivation → 第 2 页，Related Work → 第 3 页。
   */
  function outlineDocWithText() {
    const page = (pageNumber: number, heading: string, body: string) => ({
      ...fakePage(pageNumber),
      getTextContent: async () => ({
        items: [
          {
            str: heading,
            transform: [10, 0, 0, 10, 108, 600],
            width: heading.length * 6,
            height: 10,
            hasEOL: true,
          },
          {
            str: body,
            transform: [10, 0, 0, 10, 108, 588],
            width: 396,
            height: 10,
            hasEOL: true,
          },
          {
            str: "More words follow here.",
            transform: [10, 0, 0, 10, 108, 576],
            width: 396,
            height: 10,
            hasEOL: true,
          },
        ],
      }),
    });
    const pages = [
      page(1, "1 Introduction", "We study attention in this paper."),
      page(2, "1.1 Motivation", "Because reasons matter."),
      page(3, "Related Work", "Prior work is listed here."),
    ];
    return { ...docWithOutline(), getPage: (n: number) => Promise.resolve(pages[n - 1]) };
  }

  const segment = (
    segmentIndex: number,
    sourceText: string,
    translatedText: string,
    status = "done",
  ) => ({
    paperId: 7,
    segmentIndex,
    sourceText,
    translatedText,
    status,
    model: "",
    updatedAt: "",
  });

  /** 等到条件成立（书签中文名是异步来的：读页文本、读缓存、兜底译名）。 */
  async function settleUntil(condition: () => boolean) {
    for (let round = 0; round < 200; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await flushPromises();
      if (condition()) {
        return;
      }
    }
  }

  const zhRows = (wrapper: VueWrapper) =>
    wrapper.findAll('[data-testid="outline-title-zh"]').map((el) => el.text());

  it("书签中文名：同页短段落的译文零成本配到；配不上的（没译 / 没这一段）一次批量译名；点击照常跳页", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: outlineDocWithText(),
      destroy: () => Promise.resolve(),
    }));
    // 缓存里：Introduction 那一段已译（带 markdown 井号）；Motivation 那一段还没译；Related Work 没有段。
    mocks.getPaperTranslation.mockResolvedValue([
      segment(0, "1 Introduction", "## 1 引言"),
      segment(1, "We study attention in this paper. More words follow here.", "我们研究注意力。"),
      segment(2, "1.1 Motivation", "", "pending"),
      segment(3, "Because reasons matter. More words follow here.", "因为理由重要。"),
    ]);
    outlineMocks.translateOutlineTitles.mockResolvedValue({
      "1.1 Motivation": "1.1 动机",
      "Related Work": "2 相关工作",
    });
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    // 书签栏没开：不读翻译缓存、不问批量译名（读者没要看书签就不花这一下）。
    expect(outlineMocks.translateOutlineTitles).not.toHaveBeenCalled();

    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    await settleUntil(() => zhRows(wrapper).length === 3);

    // 英文照旧在；每行下面一行中文（零成本的那条井号已清洗，编号照留）。
    const panel = wrapper.find('[data-testid="outline-panel"]');
    expect(panel.text()).toContain("Introduction");
    expect(panel.text()).toContain("Related Work");
    expect(zhRows(wrapper)).toEqual(["1 引言", "1.1 动机", "2 相关工作"]);
    const first = panel.find('[data-testid="outline-item-1"]');
    expect(first.find(".outline-title").text()).toBe("Introduction");
    expect(first.attributes("data-has-zh")).toBe("true");
    expect(first.attributes("title")).toContain("1 引言");
    // 零成本匹配只发起翻译，不发起：读的是缓存的段（getPaperTranslation）而不是 translate_paper。
    expect(mocks.translatePaper).not.toHaveBeenCalled();
    // 兜底只问配不上的两条（去重后原样），整篇一次。
    expect(outlineMocks.translateOutlineTitles).toHaveBeenCalledTimes(1);
    expect(outlineMocks.translateOutlineTitles).toHaveBeenCalledWith([
      "1.1 Motivation",
      "Related Work",
    ]);

    // 点击照常跳页（原文栏翻到第 3 页）。
    await panel.find('[data-testid="outline-item-3"]').trigger("click");
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("3 / 3");

    // 合上再开：这一趟不再问批量译名。
    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    await flushPromises();
    expect(outlineMocks.translateOutlineTitles).toHaveBeenCalledTimes(1);
    expect(zhRows(wrapper)).toEqual(["1 引言", "1.1 动机", "2 相关工作"]);
  });

  it("常驻书签栏的双语行：英文在上、中文小字在下，不带浮层的主次互换（P5B2/D2b）", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: outlineDocWithText(),
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([segment(0, "1 Introduction", "1 引言")]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    await settleUntil(() => zhRows(wrapper).length >= 1);

    // 没有并排译文：书签栏是常驻的，行的顺序照旧（英文在前），不走「中文为主」。
    const button = wrapper.find('[data-testid="outline-item-1"]').element;
    const spans = [...button.querySelectorAll("span")];
    expect(spans.map((span) => span.classList.contains("outline-title-zh"))).toEqual([false, true]);
    expect(spans.map((span) => span.textContent?.trim())).toEqual(["Introduction", "1 引言"]);
    expect(button.classList.contains("is-zh-first")).toBe(false);
  });

  it("书签全部能从译文里零成本配到：不调批量译名", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: {
        ...outlineDocWithText(),
        // 书签不带编号（Introduction / Motivation），页上的标题带（1 Introduction / 1.1 Motivation）。
        getOutline: () =>
          Promise.resolve([
            { title: "Introduction", dest: ["ref-0", { name: "XYZ" }], items: [] },
            { title: "Motivation", dest: ["ref-1", { name: "XYZ" }], items: [] },
            { title: "Related Work", dest: "named-dest", items: [] },
          ]),
      },
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([
      segment(0, "1 Introduction", "1 引言"),
      // 去编号后相等：正文标题带着编号，书签没有。
      segment(2, "1.1 Motivation", "1.1 动机"),
      segment(4, "Related Work", "相关工作"),
    ]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    await settleUntil(() => zhRows(wrapper).length === 3);

    expect(zhRows(wrapper)).toEqual(["1 引言", "1.1 动机", "相关工作"]);
    expect(outlineMocks.translateOutlineTitles).not.toHaveBeenCalled();
  });

  it("整篇还没译（没有一段缓存）：书签全部走一次批量译名", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: outlineDocWithText(),
      destroy: () => Promise.resolve(),
    }));
    outlineMocks.translateOutlineTitles.mockResolvedValue({
      Introduction: "引言",
      "1.1 Motivation": "1.1 动机",
      "Related Work": "相关工作",
    });
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    await settleUntil(() => zhRows(wrapper).length === 3);

    expect(zhRows(wrapper)).toEqual(["引言", "1.1 动机", "相关工作"]);
    expect(outlineMocks.translateOutlineTitles).toHaveBeenCalledTimes(1);
    expect(outlineMocks.translateOutlineTitles).toHaveBeenCalledWith([
      "Introduction",
      "1.1 Motivation",
      "Related Work",
    ]);
  });

  it("必须同一页：同一段原文在别的页上不算（书签指到哪一页，就在那一页上找）", async () => {
    // 书签 Related Work 指向第 2 页，可这一页上的标题是 1.1 Motivation；Related Work 那一段已译，
    // 但它在第 3 页——不拿别页的译文来配。
    mocks.loadPdf.mockImplementation(async () => ({
      doc: {
        ...outlineDocWithText(),
        getOutline: () =>
          Promise.resolve([{ title: "Related Work", dest: ["ref-1", { name: "XYZ" }], items: [] }]),
      },
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([
      segment(0, "1.1 Motivation", "1.1 动机"),
      segment(1, "Related Work", "相关工作"),
    ]);
    outlineMocks.translateOutlineTitles.mockResolvedValue({});
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    await settleUntil(() => outlineMocks.translateOutlineTitles.mock.calls.length > 0);
    await flushPromises();

    expect(zhRows(wrapper)).toEqual([]);
    // 零成本没配到，所以去问了兜底（按标题译，不看页）。
    expect(outlineMocks.translateOutlineTitles).toHaveBeenCalledWith(["Related Work"]);
  });

  it("兜底也没译出来的书签：这一趟里合上再开不重复问（一篇一趟只取一次）", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: outlineDocWithText(),
      destroy: () => Promise.resolve(),
    }));
    // Related Work 这一条模型没给译名：兜底的返回里没有它。
    outlineMocks.translateOutlineTitles.mockResolvedValue({ "1.1 Motivation": "1.1 动机" });
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    await settleUntil(() => outlineMocks.translateOutlineTitles.mock.calls.length > 0);
    await flushPromises();
    expect(zhRows(wrapper)).toEqual(["1.1 动机"]);
    expect(wrapper.find('[data-testid="outline-panel"]').text()).toContain("Related Work");

    for (let round = 0; round < 2; round += 1) {
      await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
      await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
      await flushPromises();
    }
    expect(outlineMocks.translateOutlineTitles).toHaveBeenCalledTimes(1);
    expect(zhRows(wrapper)).toEqual(["1.1 动机"]);
  });

  /** 第 3 页的文字要等到 `release()` 才抽得出来（全文抽取卡在最后一页上）。 */
  function slowOutlineDoc() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const doc = outlineDocWithText();
    const getPage = doc.getPage;
    return {
      doc: {
        ...doc,
        getPage: async (n: number) => {
          const page = await getPage(n);
          if (n !== 3) {
            return page;
          }
          return {
            ...page,
            getTextContent: async () => {
              await gate;
              return page.getTextContent();
            },
          };
        },
      },
      release,
    };
  }

  it("全文还在抽的时候就开了书签栏：等抽完、读完缓存再配，中文名随后出现，不提前去问兜底", async () => {
    const slow = slowOutlineDoc();
    mocks.loadPdf.mockImplementation(async () => ({
      doc: slow.doc,
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([
      segment(0, "1 Introduction", "1 引言"),
      segment(2, "1.1 Motivation", "1.1 动机"),
      segment(4, "Related Work", "相关工作"),
    ]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();

    // 页文本还没抽完（判不了「同一页」）：书签栏先只有英文。
    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-panel"]').text()).toContain("Related Work");
    expect(zhRows(wrapper)).toEqual([]);
    // 没因为「暂时配不上」就去问批量译名。
    expect(outlineMocks.translateOutlineTitles).not.toHaveBeenCalled();

    slow.release();
    await settleUntil(() => zhRows(wrapper).length === 3);
    expect(zhRows(wrapper)).toEqual(["1 引言", "1.1 动机", "相关工作"]);
    expect(outlineMocks.translateOutlineTitles).not.toHaveBeenCalled();
  });

  it("翻译缓存这一回读失败、可之前开着译文时已经读过：页文本抽完照样配得上", async () => {
    const slow = slowOutlineDoc();
    mocks.loadPdf.mockImplementation(async () => ({
      doc: slow.doc,
      destroy: () => Promise.resolve(),
    }));
    const rows = [
      segment(0, "1 Introduction", "1 引言"),
      segment(2, "1.1 Motivation", "1.1 动机"),
      segment(4, "Related Work", "相关工作"),
    ];
    // 译文开着的那一回读到了缓存（段进了 store）；之后收起译文、这一回读缓存失败。
    mocks.getPaperTranslation.mockResolvedValueOnce(rows);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    mocks.getPaperTranslation.mockRejectedValue(new Error("数据库正忙，请稍后重试。"));

    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    await flushPromises();
    expect(zhRows(wrapper)).toEqual([]);

    slow.release();
    // 没有新的缓存可读（读失败了）：页文本就绪这件事要自己让译名表重算。
    await settleUntil(() => zhRows(wrapper).length === 3);
    expect(zhRows(wrapper)).toEqual(["1 引言", "1.1 动机", "相关工作"]);
    expect(outlineMocks.translateOutlineTitles).not.toHaveBeenCalled();
  });

  it("批量译名失败（没配模型）：书签只显示英文、不报错；合上再开一次会重试，成功了就出中文", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: outlineDocWithText(),
      destroy: () => Promise.resolve(),
    }));
    outlineMocks.translateOutlineTitles.mockRejectedValue(new Error("没有启用中的模型配置"));
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    await settleUntil(() => outlineMocks.translateOutlineTitles.mock.calls.length > 0);
    await flushPromises();

    const panel = wrapper.find('[data-testid="outline-panel"]');
    expect(zhRows(wrapper)).toEqual([]);
    expect(panel.text()).toContain("Introduction");
    expect(panel.find('[data-testid="outline-item-1"]').attributes("data-has-zh")).toBe("false");
    expect(panel.find('[data-testid="outline-item-1"]').attributes("title")).toBe("跳到第 1 页");
    // 英文行照样能点。
    await panel.find('[data-testid="outline-item-2"]').trigger("click");
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("2 / 3");

    // 再开一次：重试；这回成了。
    outlineMocks.translateOutlineTitles.mockResolvedValue({ Introduction: "引言" });
    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    await settleUntil(() => zhRows(wrapper).length === 1);
    expect(outlineMocks.translateOutlineTitles).toHaveBeenCalledTimes(2);
    expect(zhRows(wrapper)).toEqual(["引言"]);
  });

  it("同一个标题出现两次只问一次，两行都拿到中文名；目标页解析不出来的书签也走兜底", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: {
        ...outlineDocWithText(),
        getOutline: () =>
          Promise.resolve([
            { title: "Related Work", dest: ["ref-2", { name: "XYZ" }], items: [] },
            { title: "Related Work", dest: "nowhere", items: [] },
          ]),
        getDestination: () => Promise.resolve(null),
      },
      destroy: () => Promise.resolve(),
    }));
    outlineMocks.translateOutlineTitles.mockResolvedValue({ "Related Work": "相关工作" });
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    await settleUntil(() => zhRows(wrapper).length === 2);

    expect(outlineMocks.translateOutlineTitles).toHaveBeenCalledTimes(1);
    expect(outlineMocks.translateOutlineTitles).toHaveBeenCalledWith(["Related Work"]);
    expect(zhRows(wrapper)).toEqual(["相关工作", "相关工作"]);
    // 解析不出页码的那一行照旧不可点。
    expect(wrapper.find('[data-testid="outline-item-x"]').attributes("disabled")).toBeDefined();
  });

  it("并排译文开着时书签栏也在，且是浮层；点一条跳页后浮层保持打开（v0.4.3/A1，覆盖 A3 的点完收起）", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: docWithOutline(),
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    const panel = () => wrapper.find('[data-testid="outline-panel"]');

    // 先开常驻的书签栏，再开并排译文：同一栏就地改成浮层，不用关了重开。
    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    expect(panel().classes()).not.toContain("is-floating");
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-pane"]').exists()).toBe(true);
    expect(panel().exists(), "并排时书签栏也该在").toBe(true);
    expect(panel().classes()).toContain("is-floating");
    expect(panel().text()).toContain("Introduction");
    expect(panel().text()).toContain("1.1 Motivation");

    // 点一条：翻页；浮层保持打开、按钮还亮着（一串书签之间来回跳，不再每点一次收一次）；
    // 译文栏照旧开着。
    await wrapper.find('[data-testid="outline-item-2"]').trigger("click");
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("2 / 3");
    expect(panel().exists()).toBe(true);
    expect(panel().classes()).toContain("is-floating");
    expect(wrapper.find('[data-testid="outline-toggle"]').classes()).toContain("is-active");
    expect(wrapper.find('[data-testid="translate-pane"]').exists()).toBe(true);

    // 再点一条：还在，继续跳。
    await wrapper.find('[data-testid="outline-item-3"]').trigger("click");
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("3 / 3");
    expect(panel().exists()).toBe(true);

    // 手动收起照旧：再点一下工具箱里的「书签」钮。
    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    expect(panel().exists()).toBe(false);
    expect(wrapper.find('[data-testid="outline-toggle"]').classes()).not.toContain("is-active");

    // 再点开：浮层回来；收起译文：书签栏回到常驻侧栏（还在，不再是浮层）。
    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    expect(panel().classes()).toContain("is-floating");
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-pane"]').exists()).toBe(false);
    expect(panel().exists()).toBe(true);
    expect(panel().classes()).not.toContain("is-floating");
  });

  it("并排译文已经开着时点「书签」：浮层出来；点一条跳页后也保持打开（v0.4.3/A1）", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: docWithOutline(),
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-panel"]').exists()).toBe(false);

    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    const panel = wrapper.find('[data-testid="outline-panel"]');
    expect(panel.exists()).toBe(true);
    expect(panel.classes()).toContain("is-floating");

    // 浮层里点一条：翻页，浮层留着。
    await wrapper.find('[data-testid="outline-item-3"]').trigger("click");
    expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("3 / 3");
    expect(wrapper.find('[data-testid="outline-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="outline-panel"]').classes()).toContain("is-floating");
  });

  it("无书签：入口隐藏（并排译文开着时也一样）", async () => {
    const doc = fakeDoc(3);
    mocks.loadPdf.mockImplementation(async () => ({
      doc: { ...doc, getOutline: () => Promise.resolve(null) },
      destroy: () => Promise.resolve(),
    }));
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();

    expect(wrapper.find('[data-testid="outline-toggle"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="outline-panel"]').exists()).toBe(false);

    mocks.getPaperTranslation.mockResolvedValue([]);
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-toggle"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="outline-panel"]').exists()).toBe(false);
  });
  // 并排浮层里中文为主：要 A3 的浮层在 main 上才可达（分支 rebase 到 main 05ac09e 之后补进这里）。
  it("浮层里中文为主（P5B2/D2b）：并排时点「书签」，行里中文在上、英文小字在下；收起译文回到常驻后英文在上", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: outlineDocWithText(),
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([segment(0, "1 Introduction", "1 引言")]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="outline-toggle"]').trigger("click");
    await settleUntil(() => zhRows(wrapper).length >= 1);

    const spansOf = (testid: string) =>
      [...wrapper.find(`[data-testid="${testid}"]`).element.querySelectorAll("span")].map(
        (span) => ({
          zh: span.classList.contains("outline-title-zh"),
          text: span.textContent?.trim(),
        }),
      );
    // 浮层：中文行在前，按钮带主次互换的类。
    expect(wrapper.find('[data-testid="outline-panel"]').classes()).toContain("is-floating");
    expect(spansOf("outline-item-1")).toEqual([
      { zh: true, text: "1 引言" },
      { zh: false, text: "Introduction" },
    ]);
    expect(wrapper.find('[data-testid="outline-item-1"]').classes()).toContain("is-zh-first");

    // 收起译文：同一栏回到常驻，行序跟着回去。
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-panel"]').classes()).not.toContain("is-floating");
    expect(spansOf("outline-item-1")).toEqual([
      { zh: false, text: "Introduction" },
      { zh: true, text: "1 引言" },
    ]);
    expect(wrapper.find('[data-testid="outline-item-1"]').classes()).not.toContain("is-zh-first");
  });
});

describe("PdfReader T4.4：阅读进度防抖保存", () => {
  it("翻页后 2s 防抖保存一次，连续翻页只存最后一页", async () => {
    vi.useFakeTimers();
    try {
      mount(PdfReader, { props: { paper: paper({}) } });
      await flushPromises();
      expect(mocks.updateReadingProgress).not.toHaveBeenCalled();

      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
      await flushPromises();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
      await flushPromises();
      // 未到防抖窗口不保存。
      expect(mocks.updateReadingProgress).not.toHaveBeenCalled();

      vi.advanceTimersByTime(2100);
      await flushPromises();
      expect(mocks.updateReadingProgress).toHaveBeenCalledTimes(1);
      expect(mocks.updateReadingProgress).toHaveBeenCalledWith(7, 3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("卸载时冲刷未保存的进度", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    await flushPromises();
    expect(mocks.updateReadingProgress).not.toHaveBeenCalled();

    wrapper.unmount();
    await flushPromises();
    expect(mocks.updateReadingProgress).toHaveBeenCalledWith(7, 2);
  });

  it("dev 通道（devSourceUrl）不保存进度", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
      }),
    );
    const wrapper = mount(PdfReader, {
      props: { paper: paper({}), devSourceUrl: "/tmp-perf/x.pdf" },
    });
    await flushPromises();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    await flushPromises();
    wrapper.unmount();
    await flushPromises();
    expect(mocks.updateReadingProgress).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe("PdfReader T4.5：文本层", () => {
  it("PdfPage 渲染 textLayer（streamTextContent 可用时）", async () => {
    const page = {
      ...fakePage(1),
      streamTextContent: () => new ReadableStream(),
    };
    mount(PdfPageComponent, {
      props: { getPage: () => Promise.resolve(page as never), pageNumber: 1, scale: 1 },
    });
    await flushPromises();
    await new Promise((r) => setTimeout(r, 0));

    expect(mocks.textLayerClass).toHaveBeenCalledTimes(1);
  });
});

import PdfPageComponent from "../PdfPage.vue";

describe("PdfReader M5：划选动作只经右键菜单（T6.1 / T6.2；R5-B/B6 浮条退役）", () => {
  const layerOf = (wrapper: VueWrapper) =>
    wrapper.find('[data-testid="pdf-page-2"] .textLayer').element;

  async function openWithLayer() {
    mocks.textLayerHtml.mockReturnValue(LAYER_HTML);
    mocks.loadPdf.mockImplementation(async () => ({
      doc: layeredDoc(3),
      destroy: () => Promise.resolve(),
    }));
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    return wrapper;
  }

  /** 在第 2 页的文本层里选中 [start, end)，右键出菜单（jsdom 不排版，框由这里给）。 */
  async function selectAndRightClick(wrapper: VueWrapper, start: number, end: number) {
    document.getSelection = realGetSelection;
    const root = layerOf(wrapper);
    const from = pointOfOffset(root, start);
    const to = pointOfOffset(root, end);
    if (!from || !to) {
      throw new Error("测试里的选区超出了文本层");
    }
    const range = document.createRange();
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset);
    const box = {
      left: 200,
      top: 300,
      right: 500,
      bottom: 320,
      width: 300,
      height: 20,
    } as DOMRect;
    range.getBoundingClientRect = () => box;
    range.getClientRects = () => ({ ...[box], item: () => box }) as unknown as DOMRectList;
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    root.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 640,
        clientY: 410,
      }),
    );
    await nextTick();
    return wrapper.find('[data-testid="selection-context-menu"]');
  }

  it("选中文字不再弹浮条（R5-B/B6）：只有右键菜单", async () => {
    const wrapper = await openWithLayer();
    await selectAndRightClick(wrapper, 9, 29);
    expect(wrapper.find('[data-testid="selection-context-menu"]').exists()).toBe(true);
    // 浮条组件已删：选中之后任何地方都不再有它。
    expect(wrapper.find('[data-testid="selection-toolbar"]').exists()).toBe(false);
  });

  it("「翻译」：流式译文出现在贴着选区的浮层里，不进对话", async () => {
    mocks.streamTranslation.mockImplementation(async (_text: string, handlers: StreamHandlers) => {
      handlers.onDelta("注意力就是");
      return { content: "注意力就是你所需要的一切。", reasoning: "", finishReason: "stop" };
    });
    const wrapper = await openWithLayer();
    await selectAndRightClick(wrapper, 9, 29);

    await wrapper.find('[data-testid="ctx-translate"]').trigger("click");
    await flushPromises();

    const overlay = wrapper.find('[data-testid="translate-overlay"]');
    expect(overlay.exists()).toBe(true);
    // 版面断行接回：文本层里是「R-GCNs<br>to two tasks.」，送去翻译的是连续文字。
    expect(mocks.streamTranslation.mock.calls[0]?.[0]).toBe("R-GCNs to two tasks.");
    await settleOverlay(wrapper);
    expect(wrapper.find('[data-testid="translate-overlay"] .md').text()).toBe(
      "注意力就是你所需要的一切。",
    );
    expect(chat.messages).toEqual([]);
  });

  it("「解释」：预填右栏输入框，带上选中文字与页码标记，并把 AI 栏拉开", async () => {
    const wrapper = await openWithLayer();
    panelOpen.value = false;
    await selectAndRightClick(wrapper, 9, 29);

    await wrapper.find('[data-testid="ctx-explain"]').trigger("click");

    expect(chat.draft).toBe(`请解释第 2 页的这段内容：\n\n> R-GCNs to two tasks.`);
    expect(panelOpen.value).toBe(true);
    expect(wrapper.find('[data-testid="translate-overlay"]').exists()).toBe(false);
  });

  it("「问 AI」：选中内容作为上下文，问题留给出读者接着写", async () => {
    const wrapper = await openWithLayer();
    await selectAndRightClick(wrapper, 9, 29);

    await wrapper.find('[data-testid="ctx-ask"]').trigger("click");

    expect(chat.draft).toBe(
      `请结合第 2 页的这段内容回答下面的问题：\n\n> R-GCNs to two tasks.\n\n`,
    );
  });

  it("滚动阅读区时关掉翻译浮层，晚到的译文不再出现", async () => {
    let resolve!: (outcome: { content: string; reasoning: string; finishReason: string }) => void;
    mocks.streamTranslation.mockImplementation(() => new Promise((r) => (resolve = r)));
    const wrapper = await openWithLayer();
    await selectAndRightClick(wrapper, 9, 29);

    await wrapper.find('[data-testid="ctx-translate"]').trigger("click");
    await flushPromises();
    expect(selection.open).toBe(true);

    await wrapper.find('[data-testid="reader-scroll"]').trigger("scroll");
    expect(wrapper.find('[data-testid="translate-overlay"]').exists()).toBe(false);

    resolve({ content: "晚到的译文", reasoning: "", finishReason: "stop" });
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-overlay"]').exists()).toBe(false);
    expect(selection.content).toBe("");
  });
});

describe("PdfReader M5：给 AI 的文本（对话上下文 / 补充全文）", () => {
  const PAGE_ONE = [
    "Knowledge graph completion aims to infer missing entities.",
    "Existing embedding methods map entities into a vector space.",
    "We propose a contrastive objective for this task.",
  ];
  const PAGE_TWO = ["Experiments show consistent improvements on three benchmarks."];
  /** 一轮正常结束的权威结果（与 Rust 端 TurnOutcome 对应）。 */
  const answered = (): TurnOutcome => ({
    stop: "stop",
    content: "答",
    reasoning: "",
    model: "qwen",
    backend: "direct",
    degraded: false,
    usage: null,
    error: null,
  });

  function docWithText() {
    const pages = [textPage(1, PAGE_ONE), textPage(2, PAGE_TWO), fakePage(3)];
    return {
      numPages: pages.length,
      getPage: (n: number) => Promise.resolve(pages[n - 1]),
      destroy: () => Promise.resolve(),
    };
  }

  it("对话带上当前页的页码与页文本（R0/F3 之后请求里没有全文字段）", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: docWithText(),
      destroy: () => Promise.resolve(),
    }));
    mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    // 翻到第 2 页再提问。
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    await flushPromises();
    agentMocks.agentSend.mockResolvedValue(answered());
    await openConversation(7);

    chat.draft = "这一页讲了什么？";
    await send();
    const input = agentMocks.agentSend.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(input).toMatchObject({
      pageNumber: 2,
      pageText: "Experiments show consistent improvements on three benchmarks.",
    });
    expect(input).not.toHaveProperty("fullText");
  });

  it("阅读器卸载后不再提供页文本", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: docWithText(),
      destroy: () => Promise.resolve(),
    }));
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    wrapper.unmount();

    agentMocks.agentSend.mockResolvedValue(answered());
    await openConversation(7);
    chat.draft = "问题";
    await send();
    expect(agentMocks.agentSend.mock.calls[0]?.[0]).toMatchObject({
      pageNumber: 1,
      pageText: "",
    });
  });

  it("页对象取不到文字时不影响提问", async () => {
    // 默认的假页没有 getTextContent。
    mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    agentMocks.agentSend.mockResolvedValue(answered());
    await openConversation(7);
    chat.draft = "问题";
    await send();
    expect(agentMocks.agentSend.mock.calls[0]?.[0]).toMatchObject({
      pageNumber: 1,
      pageText: "",
    });
  });
});

describe("PdfReader M5→R5-B：全文翻译的入口（并排双栏，R5-B/B4 起唯一呈现）", () => {
  it("点「全文翻译」打开并排双栏（工具条 + 分割条 + 右栏译文页）；工具栏再点一下收起", async () => {
    mocks.getPaperTranslation.mockResolvedValue([]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-pane"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="translate-inplace-bar"]').exists()).toBe(false);

    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-toggle"]').text()).toBe("收起译文");
    expect(wrapper.find('[data-testid="translate-toggle"]').classes()).toContain("is-active");
    expect(wrapper.find('[data-testid="translate-inplace-bar"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="translate-pane-divider"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="translate-pane"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="reader-scroll"]').isVisible()).toBe(true);

    // 列表对照已经删了（R5-B/B4）：入口不存在。
    expect(wrapper.find('[data-testid="translate-view-switch"]').exists()).toBe(false);

    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    expect(wrapper.find('[data-testid="translate-inplace-bar"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="translate-pane"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="translate-toggle"]').text()).toBe("全文翻译");
  });

  it("行菜单的「全文翻译」：一打开就是并排译文并弹确认（v0.4.6/#8），确认才开始；收起后再展开不会重新发起", async () => {
    mocks.getPaperTranslation.mockResolvedValue([]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    let finish: (segments: unknown[]) => void = () => undefined;
    mocks.translatePaper.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const wrapper = mount(PdfReader, {
      props: { paper: paper({}), translateOnOpen: true },
      attachTo: document.body,
    });
    await flushPromises();
    // 先弹确认浮层：贴着译文条的「翻译全文」，不发请求；默认焦点在「取消」。
    expect(mocks.translatePaper).not.toHaveBeenCalled();
    const ask = document.body.querySelector('[data-testid="translate-confirm"]');
    expect(ask).not.toBeNull();
    expect(
      document.body.querySelector('[data-testid="translate-confirm-title"]')?.textContent,
    ).toBe("翻译全文？");
    expect(document.activeElement).toBe(
      document.body.querySelector('[data-testid="translate-confirm-cancel"]'),
    );
    await confirmTranslate();
    await vi.waitFor(() => expect(mocks.translatePaper).toHaveBeenCalledTimes(1));
    // PDF 还在（左栏），右栏是译文页。
    expect(wrapper.find('[data-testid="reader-scroll"]').isVisible()).toBe(true);
    expect(wrapper.find('[data-testid="translate-inplace-bar"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="translate-layer-1"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="translate-start"]').text()).toBe("翻译中…·取消");
    expect(wrapper.find('[data-testid="translate-retry"]').text()).toBe("重新翻译");
    expect(wrapper.find('[data-testid="translate-retry"]').attributes("disabled")).toBeDefined();
    // 工具条上只留一个「翻译中…」状态标签（v0.4.5 验收修正 7：并发 2 时原来出两个）。
    const translatingLabels = wrapper
      .find('[data-testid="translate-inplace-bar"]')
      .findAll("*")
      .filter((node) => node.text().includes("翻译中"));
    expect(translatingLabels).toHaveLength(1);

    // 这一轮翻译结束。
    finish([]);
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-start"]').text()).toBe("翻译全文");
    expect(wrapper.find('[data-testid="translate-retry"]').text()).toBe("重新翻译");
    expect(wrapper.find('[data-testid="translate-retry"]').attributes("disabled")).toBeUndefined();

    // 收起、再从工具栏展开：只是看译文，不会重新发起。
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    expect(wrapper.find('[data-testid="translate-inplace-bar"]').exists()).toBe(false);
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-inplace-bar"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="translate-layer-1"]').exists()).toBe(true);
    expect(mocks.translatePaper).toHaveBeenCalledTimes(1);
  });

  it("没有说 translateOnOpen：打开阅读器不展开译文栏", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-pane"]').exists()).toBe(false);
    expect(mocks.translatePaper).not.toHaveBeenCalled();
  });

  it("译文条上的「翻译全文」：先弹按钮旁确认，报页数词数预计耗时；连点确认只发一次（v0.4.6/#8）", async () => {
    mocks.getPaperTranslation.mockResolvedValue([]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    let finish: (segments: unknown[]) => void = () => undefined;
    mocks.translatePaper.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="translate-start"]').trigger("click");
    await flushPromises();

    // 确认之前一个请求都不发；默认焦点在「取消」。
    expect(mocks.translatePaper).not.toHaveBeenCalled();
    expect(
      document.body.querySelector('[data-testid="translate-confirm-title"]')?.textContent,
    ).toBe("翻译全文？");
    const message =
      document.body.querySelector('[data-testid="translate-confirm-message"]')?.textContent ?? "";
    expect(message).toContain("页");
    expect(message).toContain("词");
    expect(message).toContain("预计");
    expect(document.activeElement).toBe(
      document.body.querySelector('[data-testid="translate-confirm-cancel"]'),
    );

    // 连点确认两下：只发一次。
    const ok = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="translate-confirm-ok"]',
    );
    expect(ok).not.toBeNull();
    ok!.click();
    ok!.click();
    await vi.waitFor(() => expect(mocks.translatePaper).toHaveBeenCalledTimes(1));
    expect(wrapper.find('[data-testid="translate-start"]').text()).toBe("翻译中…·取消");
    expect(document.body.querySelector('[data-testid="translate-confirm"]')).toBeNull();

    finish([]);
    await flushPromises();
  });

  it("确认浮层上点「取消」：请求一个都不发，浮层收起", async () => {
    mocks.getPaperTranslation.mockResolvedValue([]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="translate-start"]').trigger("click");
    await flushPromises();
    await document
      .querySelector<HTMLButtonElement>('[data-testid="translate-confirm-cancel"]')!
      .click();
    await flushPromises();

    expect(mocks.translatePaper).not.toHaveBeenCalled();
    expect(document.body.querySelector('[data-testid="translate-confirm"]')).toBeNull();
    expect(wrapper.find('[data-testid="translate-inplace-bar"]').exists()).toBe(true);
  });

  it("「重新翻译」的确认提醒会覆盖旧译文；取消就不发", async () => {
    mocks.getPaperTranslation.mockResolvedValue([
      {
        paperId: 7,
        segmentIndex: 0,
        sourceText: "第一段",
        translatedText: "旧译文",
        status: "done" as const,
        model: "fake-model",
        updatedAt: "",
      },
    ]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="translate-retry"]').trigger("click");
    await flushPromises();

    expect(mocks.translatePaper).not.toHaveBeenCalled();
    expect(
      document.body.querySelector('[data-testid="translate-confirm-warning"]')?.textContent,
    ).toContain("覆盖");
    await document
      .querySelector<HTMLButtonElement>('[data-testid="translate-confirm-cancel"]')!
      .click();
    await flushPromises();
    expect(mocks.translatePaper).not.toHaveBeenCalled();
  });

  it("没配模型：不问「翻译全文？」，直接换成「去设置」", async () => {
    providerMocks.hasActiveModelProvider.mockResolvedValue(false);
    mocks.getPaperTranslation.mockResolvedValue([]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="translate-start"]').trigger("click");
    await flushPromises();

    expect(mocks.translatePaper).not.toHaveBeenCalled();
    expect(
      document.body.querySelector('[data-testid="translate-confirm-title"]')?.textContent,
    ).toBe("尚未配置模型服务");
    const ok = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="translate-confirm-ok"]',
    );
    expect(ok?.textContent).toBe("去设置");
    ok!.click();
    await flushPromises();
    expect(wrapper.emitted("open-settings")).toHaveLength(1);
    expect(mocks.translatePaper).not.toHaveBeenCalled();
  });

  it("确认后按钮变「翻译中43%·取消」：点一下取消、保留已译页，且已有任务不并发", async () => {
    mocks.getPaperTranslation.mockResolvedValue([]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    let push: ((update: unknown) => void) | null = null;
    let finish: (segments: unknown[]) => void = () => undefined;
    mocks.translatePaper.mockImplementation(
      (_paperId: number, _fullText: string, onProgress: (update: unknown) => void) => {
        push = onProgress;
        return new Promise<unknown[]>((resolve) => {
          finish = resolve;
        });
      },
    );
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="translate-start"]').trigger("click");
    await confirmTranslate();
    await vi.waitFor(() => expect(mocks.translatePaper).toHaveBeenCalledTimes(1));

    push!({
      done: 43,
      total: 100,
      segmentIndex: 42,
      started: false,
      ok: true,
      error: null,
      translated: "译文",
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-start"]').text()).toBe("翻译中43%·取消");

    // 已经在跑：再点「重新翻译」不会弹第二个确认，也不会再发一条。
    await wrapper.find('[data-testid="translate-retry"]').trigger("click");
    await flushPromises();
    expect(document.body.querySelector('[data-testid="translate-confirm"]')).toBeNull();
    expect(mocks.translatePaper).toHaveBeenCalledTimes(1);

    // 点这颗按钮是取消，不是再发一次。
    await wrapper.find('[data-testid="translate-start"]').trigger("click");
    await flushPromises();
    expect(mocks.cancelTranslatePaper).toHaveBeenCalledWith(7);
    expect(wrapper.find('[data-testid="translate-start"]').text()).toBe("正在取消…");
    expect(mocks.translatePaper).toHaveBeenCalledTimes(1);

    // 后端收尾：已译的段保留，按钮恢复。
    finish([]);
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-start"]').text()).toBe("翻译全文");
  });

  it("已译完的旧缓存对不上现在的切段（P5B2/C1）：打开译文时对账，对不上就把差的段译掉", async () => {
    const done = (index: number, text: string) => ({
      paperId: 7,
      segmentIndex: index,
      sourceText: `段落 ${index}`,
      translatedText: text,
      status: "done" as const,
      model: "fake-model",
      updatedAt: "",
    });
    // 接段之前的缓存：页尾那截和下一页的续排各成一段，都译完了（按钮是「已全部译完」）。
    mocks.getPaperTranslation.mockResolvedValue([
      done(0, "基于图的 RAG：若干基于图的方"),
      done(1, "基于图的 RAG：若干基于图的方法通过在上下文窗口中检索相关子图。"),
    ]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    mocks.translationNeedsResync.mockResolvedValue(true);
    mocks.translatePaper.mockResolvedValue([
      done(
        0,
        "基于图的 RAG：若干基于图的方法通过在上下文窗口中检索相关子图，为 LLM 提供事实依据。",
      ),
    ]);
    const wrapper = mount(PdfReader, {
      props: { paper: paper({}) },
      attachTo: document.body,
    });
    await flushPromises();

    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await vi.waitFor(() => expect(mocks.translatePaper).toHaveBeenCalledTimes(1));
    // 送去对账的和送去翻译的是同一份全文。
    expect(mocks.translationNeedsResync).toHaveBeenCalledWith(7, expect.any(String));
    expect(mocks.translatePaper).toHaveBeenCalledWith(7, expect.any(String), expect.any(Function), {
      overwrite: false,
    });
    expect(mocks.translatePaper.mock.calls[0]?.[1]).toBe(
      mocks.translationNeedsResync.mock.calls[0]?.[1],
    );
    await vi.waitFor(() =>
      expect(wrapper.find('[data-testid="translate-start"]').text()).toBe("已全部译完"),
    );

    // 对得上：另一篇缓存就是按现在的切法存的，打开译文只是看，不发起翻译。
    mocks.getPaperTranslation.mockResolvedValue([done(0, "第一段")]);
    mocks.translationNeedsResync.mockResolvedValue(false);
    const other = mount(PdfReader, {
      props: { paper: paper({ id: 8 }) },
      attachTo: document.body,
    });
    await flushPromises();
    await other.find('[data-testid="translate-toggle"]').trigger("click");
    await vi.waitFor(() => expect(mocks.translationNeedsResync).toHaveBeenCalledTimes(2));
    await flushPromises();
    expect(mocks.translatePaper).toHaveBeenCalledTimes(1);
  });
});

// ---------- M6：页内备注（T7.1 / T7.2） ----------

/** 假后端里的备注表：接口与 api/annotations 一致，行为照 Rust 端 note.rs（按页、创建顺序返回）。 */
let noteTable: NoteRecord[] = [];
let nextNoteId = 100;

function resetNotes() {
  noteTable = [];
  nextNoteId = 100;
  noteStore.byPaper = {};
  noteStore.loading = {};
  noteStore.error = "";
  annotationMocks.listNotes.mockImplementation(async (paperId: number) =>
    noteTable
      .filter((note) => note.paperId === paperId)
      .sort((a, b) => a.page - b.page || a.id - b.id),
  );
  // 照 Rust 端 note.rs：给了文字偏移就是文字锚（不占位置），否则是位置锚；没给颜色 = 无色；
  // 没给来源 = 原文（五期 P5B2/D1）。
  annotationMocks.createNote.mockImplementation(async (paperId: number, input) => {
    const created: NoteRecord = {
      id: nextNoteId++,
      paperId,
      anchorType: input.textStart !== undefined ? "text" : "position",
      posX: 0,
      posY: 0,
      color: "",
      textStart: null,
      textEnd: null,
      textQuote: "",
      side: "original",
      createdAt: "2026-12-25 08:00:00",
      ...input,
    };
    noteTable.push(created);
    return { ...created };
  });
  annotationMocks.updateNote.mockImplementation(async (id: number, input) => {
    const index = noteTable.findIndex((note) => note.id === id);
    if (index < 0) {
      throw new Error("备注不存在，可能已被删除。");
    }
    noteTable[index] = { ...noteTable[index], ...input };
    return { ...noteTable[index] };
  });
  annotationMocks.deleteNote.mockImplementation(async (id: number) => {
    noteTable = noteTable.filter((note) => note.id !== id);
  });
}

function seedNotes(...notes: Array<Pick<NoteRecord, "id" | "page"> & Partial<NoteRecord>>): void {
  noteTable.push(
    ...notes.map((note): NoteRecord => ({
      paperId: 7,
      anchorType: "position" as const,
      posX: 0.25,
      posY: 0.1,
      color: "#ffd54a",
      content: "",
      textStart: null,
      textEnd: null,
      textQuote: "",
      side: "original",
      createdAt: "2026-12-25 08:00:00",
      ...note,
    })),
  );
}

type RectSpec = { left?: number; top?: number; width?: number; height?: number };

/**
 * 给指定 testid 的元素指定几何位置（其余元素仍是 jsdom 的全 0）。
 * 传函数时每次读取都重新取值，用来模拟滚动、缩放过程中位置的变化。
 */
function stubRects(rects: Record<string, RectSpec> | (() => Record<string, RectSpec>)) {
  return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const table = typeof rects === "function" ? rects() : rects;
    const spec = table[this.getAttribute("data-testid") ?? ""];
    const left = spec?.left ?? 0;
    const top = spec?.top ?? 0;
    const width = spec?.width ?? 0;
    const height = spec?.height ?? 0;
    return {
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
      x: left,
      y: top,
      toJSON: () => ({}),
    } as DOMRect;
  });
}

/** 滚动区 860px 高；三页各 900px 高、间隔 12px，第一页顶端在 firstTop。中线 430px。 */
function stackedPages(firstTop: number): Record<string, RectSpec> {
  return {
    "reader-scroll": { top: 0, height: 860 },
    "pdf-page-1": { top: firstTop, height: 900 },
    "pdf-page-2": { top: firstTop + 912, height: 900 },
    "pdf-page-3": { top: firstTop + 1824, height: 900 },
  };
}

const pointerEvent = (type: string, x: number, y: number) =>
  new MouseEvent(type, { clientX: x, clientY: y, bubbles: true });

/** 假后端里的底色表：接口与 api/highlights 一致，行为照 Rust 端 highlight.rs（按页、选区顺序）。 */
let highlightTable: HighlightRecord[] = [];
let nextHighlightId = 500;

function resetHighlights() {
  highlightTable = [];
  nextHighlightId = 500;
  highlightStore.byPaper = {};
  highlightStore.loading = {};
  highlightStore.error = "";
  highlightMocks.listHighlights.mockImplementation(async (paperId: number) =>
    highlightTable
      .filter((mark) => mark.paperId === paperId)
      .sort((a, b) => a.page - b.page || a.textStart - b.textStart)
      .map((mark) => ({ ...mark })),
  );
  highlightMocks.createHighlight.mockImplementation(async (paperId: number, input) => {
    const created: HighlightRecord = {
      id: nextHighlightId++,
      paperId,
      textQuote: "",
      createdAt: "",
      updatedAt: "",
      ...input,
    };
    highlightTable.push(created);
    return { ...created };
  });
  highlightMocks.setHighlightColor.mockImplementation(async (id: number, color) => {
    const mark = highlightTable.find((item) => item.id === id);
    if (!mark) {
      throw new Error("底色不存在，可能已被清除。");
    }
    mark.color = color;
    return { ...mark };
  });
  highlightMocks.deleteHighlight.mockImplementation(async (id: number) => {
    highlightTable = highlightTable.filter((mark) => mark.id !== id);
  });
}

function seedHighlight(note: Pick<HighlightRecord, "page"> & Partial<HighlightRecord>): void {
  highlightTable.push({
    id: nextHighlightId++,
    paperId: 7,
    color: "yellow",
    textStart: 0,
    textEnd: 0,
    textQuote: "",
    createdAt: "",
    updatedAt: "",
    ...note,
  } as HighlightRecord);
}

/** 测试用的 pdf.js 风格文本层：三个片段，中间一个换行（页文本 "We apply R-GCNs to two tasks."）。 */
const LAYER_HTML = "<span>We apply </span><span>R-GCNs</span><br><span> to two tasks.</span>";

describe("PdfReader 页内备注（T7.1 / T7.2；三期 R4/T5 起位置备注是图钉 + 输入浮层）", () => {
  const indicator = (wrapper: VueWrapper) => wrapper.find('[data-testid="page-indicator"]').text();
  const pinOf = (wrapper: VueWrapper, id: number) => wrapper.find(`[data-testid="note-pin-${id}"]`);
  const pinButton = (wrapper: VueWrapper, id: number) =>
    wrapper.find(`[data-testid="note-pin-${id}"] [data-testid="note-pin-button"]`);
  const layer = (wrapper: VueWrapper, page: number) =>
    wrapper.find(`[data-testid="annotation-layer-${page}"]`);
  const editor = (wrapper: VueWrapper, page: number) =>
    wrapper.find(`[data-testid="annotation-layer-${page}"] [data-testid="note-input-pop"]`);
  const editorText = (wrapper: VueWrapper, page: number) =>
    wrapper.find(`[data-testid="annotation-layer-${page}"] [data-testid="note-text"]`);

  async function openReader(attach = false) {
    const wrapper = mount(PdfReader, {
      props: { paper: paper({}) },
      ...(attach ? { attachTo: document.body } : {}),
    });
    await flushPromises();
    return wrapper;
  }

  /** 放置模式：进入，再在第 page 页的 (clientX, clientY) 处点一下（那里钉上一枚图钉）。 */
  async function placeAt(wrapper: VueWrapper, page: number, x: number, y: number) {
    await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");
    await layer(wrapper, page).trigger("click", { clientX: x, clientY: y });
    await nextTick();
  }

  it("打开时读入这篇文献的备注与底色：工具栏显示条数，位置备注是钉在各自页上的图钉（锚点是比例）", async () => {
    seedNotes(
      { id: 31, page: 3, posX: 0.6, posY: 0.8, color: "#90caf9", content: "第三页的备注" },
      { id: 11, page: 1, color: "", content: "第一页的备注" },
      { id: 32, page: 3, color: "", content: "" },
    );
    const wrapper = await openReader();

    expect(annotationMocks.listNotes).toHaveBeenCalledWith(7);
    expect(highlightMocks.listHighlights).toHaveBeenCalledWith(7);
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注 3");

    // 图钉渲染在它所在那一页的备注图层里，锚点是相对页面的比例。
    const pin = pinOf(wrapper, 31);
    expect(pin.element.parentElement?.getAttribute("data-testid")).toBe("annotation-layer-3");
    expect(pin.attributes("data-anchor")).toBe("0.6,0.8");
    // R4 之前建的备注带着颜色：图钉用对应的底色；新备注无色（中性的图钉）。
    expect(pinButton(wrapper, 31).classes()).toContain("hl-blue");
    expect(pinButton(wrapper, 11).classes()).not.toContain("hl-yellow");
    // 页面上只有图钉；内容在悬停预览卡里。
    expect(pin.find('[data-testid="note-pop-pin"]').exists()).toBe(true);
    expect(pin.find('[data-testid="note-pop-text"]').text()).toBe("第三页的备注");
    expect(pinOf(wrapper, 11).element.parentElement?.getAttribute("data-testid")).toBe(
      "annotation-layer-1",
    );
    expect(pinOf(wrapper, 32).find('[data-testid="note-pop-text"]').text()).toBe("（空备注）");
    expect(pinButton(wrapper, 32).classes()).toContain("is-empty");
    // 第 2 页没有备注，也就没有图钉。
    expect(
      wrapper.find('[data-testid="annotation-layer-2"] [data-testid^="note-pin-"]').exists(),
    ).toBe(false);
  });

  it("工具箱备注面板点了某条（noteUi 信号）：切到备注所在页，把图钉滚到视口中间，滚动停下后闪一下", async () => {
    const note = {
      id: 21,
      paperId: 7,
      page: 2,
      anchorType: "position" as const,
      textStart: null,
      textEnd: null,
      textQuote: "",
      side: "original" as const,
      posX: 0.5,
      posY: 0.5,
      color: "",
      content: "第二页",
      createdAt: "2026-12-25 10:00:00",
    };
    seedNotes(note);
    const wrapper = await openReader();
    // jsdom 没有 scrollIntoView：记下「滚的是哪个元素、用什么参数」。
    const scrolled: Element[] = [];
    const scrollOptions: unknown[] = [];
    (Element.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView = function (
      this: Element,
      options?: unknown,
    ) {
      scrolled.push(this);
      scrollOptions.push(options);
    };
    try {
      vi.useFakeTimers();
      requestNoteJump(note);
      await nextTick();
      expect(indicator(wrapper)).toBe("2 / 3");
      expect(scrolled).toEqual([pinOf(wrapper, 21).element]);
      expect(scrollOptions).toEqual([{ block: "center", behavior: "smooth" }]);
      // 平滑滚动要一两秒：现在还没停，不闪（否则半路上就闪完了）。
      expect(pinOf(wrapper, 21).classes()).not.toContain("is-highlight");

      wrapper.find('[data-testid="reader-scroll"]').element.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(150);
      expect(pinOf(wrapper, 21).classes()).not.toContain("is-highlight");
      // 最后一次滚动之后 180ms 算停下：这时闪。
      vi.advanceTimersByTime(100);
      await nextTick();
      expect(pinOf(wrapper, 21).classes()).toContain("is-highlight");
      expect(indicator(wrapper)).toBe("2 / 3");
      vi.advanceTimersByTime(1700);
      await nextTick();
      expect(pinOf(wrapper, 21).classes()).not.toContain("is-highlight");
    } finally {
      delete (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it("跳转的滚动途中，路过的页面改不了页码；停下后是备注所在页", async () => {
    const note = {
      id: 21,
      paperId: 7,
      page: 2,
      anchorType: "position" as const,
      textStart: null,
      textEnd: null,
      textQuote: "",
      side: "original" as const,
      posX: 0.5,
      posY: 0.5,
      color: "",
      content: "第二页",
      createdAt: "2026-12-25 10:00:00",
    };
    seedNotes(note);
    // 中线先在第 1 页；平滑滚动一路往下，中线依次经过第 2、3 页。
    let layout = stackedPages(0);
    stubRects(() => layout);
    const wrapper = await openReader();
    const scroller = wrapper.find('[data-testid="reader-scroll"]').element as HTMLElement;
    Object.defineProperty(scroller, "clientHeight", { value: 860, configurable: true });
    vi.useFakeTimers();
    requestNoteJump(note);
    await nextTick();
    expect(indicator(wrapper)).toBe("2 / 3");

    for (const firstTop of [0, -912, -1824]) {
      layout = stackedPages(firstTop);
      scroller.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(50);
      await nextTick();
      expect(indicator(wrapper)).toBe("2 / 3");
    }

    // 停下来时第 2 页在视口里：页码是它。
    layout = stackedPages(-912);
    vi.advanceTimersByTime(200);
    expect(indicator(wrapper)).toBe("2 / 3");

    // 到位以后，滚动照常按中线更新页码。
    layout = stackedPages(0);
    scroller.dispatchEvent(new Event("scroll"));
    await nextTick();
    expect(indicator(wrapper)).toBe("1 / 3");
  });

  it("没等滚动停就自己滚走了：停下后按视口中线所在的页算，不硬改回目标页", async () => {
    const note = {
      id: 21,
      paperId: 7,
      page: 2,
      anchorType: "position" as const,
      textStart: null,
      textEnd: null,
      textQuote: "",
      side: "original" as const,
      posX: 0.5,
      posY: 0.5,
      color: "",
      content: "第二页",
      createdAt: "2026-12-25 10:00:00",
    };
    seedNotes(note);
    // 第 2 页在视口上方很远；第 3 页占着滚动区 100–1000px，中线 430px 落在它里面。
    stubRects({
      "reader-scroll": { top: 0, height: 860 },
      "pdf-page-2": { top: -2000, height: 900 },
      "pdf-page-3": { top: 100, height: 900 },
    });
    const wrapper = await openReader();
    const scroller = wrapper.find('[data-testid="reader-scroll"]').element as HTMLElement;
    Object.defineProperty(scroller, "clientHeight", { value: 860, configurable: true });

    vi.useFakeTimers();
    requestNoteJump(note);
    await nextTick();
    expect(indicator(wrapper)).toBe("2 / 3");
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(250);
    await nextTick();
    expect(indicator(wrapper)).toBe("3 / 3");
  });

  it("点工具栏「备注」进入放置模式；点页面后那个位置钉上一枚图钉、旁边打开输入浮层并聚焦（这时还没建备注）", async () => {
    stubRects({
      "annotation-layer-1": { left: 0, top: 0, width: 800, height: 1000 },
      "annotation-layer-2": { left: 100, top: 200, width: 800, height: 1000 },
    });
    const wrapper = await openReader(true);
    // 页面 800×1000：算浮层朝向要用（jsdom 的 clientWidth / clientHeight 是 0）。
    for (const page of [1, 2]) {
      const placeholder = wrapper.find(`[data-testid="pdf-page-${page}"] .page-placeholder`)
        .element as HTMLElement;
      Object.defineProperty(placeholder, "clientWidth", { value: 800, configurable: true });
      Object.defineProperty(placeholder, "clientHeight", { value: 1000, configurable: true });
    }
    await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");

    // 放置模式：页面接住点击（光标是十字），顶部提示条说明怎么用。
    expect(layer(wrapper, 1).classes()).toContain("inserting");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("点页面放备注…");
    expect(wrapper.find('[data-testid="annotations-hint"]').text()).toContain("Esc");

    // 点在页面的 (200, 250)px 处 → 比例 (0.25, 0.25)。
    await layer(wrapper, 2).trigger("click", { clientX: 300, clientY: 450 });
    await nextTick();
    // 这时还没有存库：页面上是草稿图钉 + 输入浮层，焦点就在浮层里。
    expect(annotationMocks.createNote).not.toHaveBeenCalled();
    const draft = wrapper.find('[data-testid="annotation-layer-2"] [data-testid="note-pin--1"]');
    expect(draft.exists()).toBe(true);
    expect(draft.attributes("data-anchor")).toBe("0.25,0.25");
    expect(draft.attributes("style")).toContain("left: 25%");
    expect(draft.attributes("style")).toContain("top: 25%");
    // 浮层挂在同一个位置（图钉中心），标着是位置备注。
    const anchor = wrapper.find(
      '[data-testid="annotation-layer-2"] [data-testid="note-editor-anchor"]',
    );
    expect(anchor.attributes("style")).toContain("left: 25%");
    expect(editor(wrapper, 2).find(".np-title").text()).toBe("添加备注 · 第 2 页 · 位置");
    // 浮层离页顶够远：放图钉上面；图钉离左缘只有 200px，320 宽的浮层放不下：左缘对齐。
    expect(editor(wrapper, 2).classes()).toContain("is-above");
    expect(editor(wrapper, 2).classes()).toContain("is-left");
    // v0.4.3/B：浮层里有预设色板行（无色 + 六色）；默认选中「无色」。
    expect(editor(wrapper, 2).find('[data-testid="note-colors"]').exists()).toBe(true);
    expect(editor(wrapper, 2).find('[data-testid="note-color-none"]').classes()).toContain("is-on");
    expect(document.activeElement).toBe(editorText(wrapper, 2).element);
    expect(wrapper.find('[data-testid="annotations-draft-hint"]').exists()).toBe(true);

    // 放完就退出放置模式：页面上接着点的位置不会再冒出输入框。
    expect(layer(wrapper, 1).classes()).not.toContain("inserting");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注");
    await layer(wrapper, 1).trigger("click", { clientX: 100, clientY: 100 });
    expect(wrapper.findAll('[data-testid="note-pin--1"]')).toHaveLength(1);
    // 开着浮层的那一页图层浮到最上面（浮层伸到相邻页上也不被盖住）。
    expect(layer(wrapper, 2).classes()).toContain("has-editor");
    expect(layer(wrapper, 1).classes()).not.toContain("has-editor");

    // 钉在页顶附近（y = 50px）：上面放不下，浮层放图钉下面；离左缘够远：右缘对齐（原型的图钉摆法）。
    await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");
    await layer(wrapper, 1).trigger("click", { clientX: 400, clientY: 50 });
    await nextTick();
    const topEditor = wrapper.find(
      '[data-testid="annotation-layer-1"] [data-testid="note-input-pop"]',
    );
    expect(topEditor.classes()).toContain("is-below");
    expect(topEditor.classes()).toContain("is-right");
  });

  it("保存（按钮 / Enter / 写了字点别处）：位置与正文一起存库（无色），草稿收起成一枚图钉", async () => {
    stubRects({
      "annotation-layer-1": { left: 0, top: 0, width: 1000, height: 1000 },
      "annotation-layer-2": { left: 100, top: 200, width: 800, height: 1000 },
    });
    const wrapper = await openReader(true);
    await placeAt(wrapper, 2, 300, 450);

    await editorText(wrapper, 2).setValue("这里要回头再看");
    await editor(wrapper, 2).find('[data-testid="note-save"]').trigger("click");
    await flushPromises();

    expect(annotationMocks.createNote).toHaveBeenCalledWith(7, {
      page: 2,
      posX: 0.25,
      posY: 0.25,
      color: "",
      content: "这里要回头再看",
    });
    expect(editor(wrapper, 2).exists()).toBe(false);
    // 存好的备注落在同一个位置：一枚显示态的图钉，悬停卡里有内容。
    const pin = pinOf(wrapper, 100);
    expect(pin.attributes("data-anchor")).toBe("0.25,0.25");
    expect(pin.find('[data-testid="note-pop-text"]').text()).toBe("这里要回头再看");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注 1");
    expect(wrapper.find('[data-testid="annotations-draft-hint"]').exists()).toBe(false);

    // 写了字点别处：同样存。
    await placeAt(wrapper, 1, 300, 400);
    await editorText(wrapper, 1).setValue("点别处保存");
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await flushPromises();
    expect(annotationMocks.createNote).toHaveBeenLastCalledWith(7, {
      page: 1,
      posX: 0.3,
      posY: 0.4,
      color: "",
      content: "点别处保存",
    });
    expect(editor(wrapper, 1).exists()).toBe(false);
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注 2");
  });

  it("添加备注时选预设色（v0.4.3/B）：色存进备注，图钉带色；编辑同一枚备注（B3）：色板带入现色、换色可存", async () => {
    stubRects({
      "annotation-layer-1": { left: 0, top: 0, width: 1000, height: 1000 },
    });
    const wrapper = await openReader(true);
    await placeAt(wrapper, 1, 300, 400);

    await editor(wrapper, 1).find('[data-testid="note-color-nc-orange"]').trigger("click");
    await editorText(wrapper, 1).setValue("带色的位置备注");
    await editor(wrapper, 1).find('[data-testid="note-save"]').trigger("click");
    await flushPromises();

    expect(annotationMocks.createNote).toHaveBeenLastCalledWith(7, {
      page: 1,
      posX: 0.3,
      posY: 0.4,
      color: "#ffab76",
      content: "带色的位置备注",
    });
    // 图钉跟着色：has-color 类 + 内联色值（jsdom 把色值序列化成 rgb()）；不是旧四色的 hl-*。
    const pin = pinButton(wrapper, 100);
    expect(pin.classes()).toContain("has-color");
    expect(pin.attributes("style")).toContain("background: rgb(255, 171, 118)");
    expect(pin.classes()).not.toContain("hl-yellow");

    // 编辑这条备注（v0.4.3/B3）：浮层带同款色板行，橙色（现色）选中；换蓝色保存，
    // updateNote 带上新色，图钉跟着变。
    await pin.trigger("click");
    await nextTick();
    expect(editor(wrapper, 1).exists()).toBe(true);
    expect(editor(wrapper, 1).find('[data-testid="note-colors"]').exists()).toBe(true);
    const orange = editor(wrapper, 1).find('[data-testid="note-color-nc-orange"]');
    expect(orange.classes()).toContain("is-on");
    await editor(wrapper, 1).find('[data-testid="note-color-nc-blue"]').trigger("click");
    await editor(wrapper, 1).find('[data-testid="note-save"]').trigger("click");
    await flushPromises();
    expect(annotationMocks.updateNote).toHaveBeenLastCalledWith(100, {
      content: "带色的位置备注",
      color: "#8cb8f2",
    });
    expect(pin.attributes("style")).toContain("background: rgb(140, 184, 242)");
    await pin.trigger("click");
    await nextTick();
    expect(editor(wrapper, 1).find('[data-testid="note-color-nc-blue"]').classes()).toContain(
      "is-on",
    );
    await editor(wrapper, 1).find('[data-testid="note-cancel"]').trigger("click");
  });

  it("Enter 保存、Esc 取消；没写内容时保存 / Enter / 点别处都只是收起，不建空备注；输入法组字时的回车是上屏", async () => {
    stubRects({ "annotation-layer-1": { left: 0, top: 0, width: 1000, height: 1000 } });
    const wrapper = await openReader(true);
    const input = (x: number, y: number, content: string) => ({
      page: 1,
      posX: x,
      posY: y,
      color: "",
      content,
    });

    await placeAt(wrapper, 1, 200, 300);
    await editorText(wrapper, 1).setValue("回车保存");
    await editorText(wrapper, 1).trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(annotationMocks.createNote).toHaveBeenLastCalledWith(7, input(0.2, 0.3, "回车保存"));

    // Shift+Enter 是换行，不保存。
    await placeAt(wrapper, 1, 400, 500);
    await editorText(wrapper, 1).setValue("第一行");
    await editorText(wrapper, 1).trigger("keydown", { key: "Enter", shiftKey: true });
    expect(editor(wrapper, 1).exists()).toBe(true);
    expect(annotationMocks.createNote).toHaveBeenCalledTimes(1);

    // Esc 是取消：写了字也不存，浮层收起。
    await editorText(wrapper, 1).trigger("keydown", { key: "Escape" });
    await nextTick();
    expect(editor(wrapper, 1).exists()).toBe(false);
    expect(wrapper.find('[data-testid="note-pin--1"]').exists()).toBe(false);
    expect(annotationMocks.createNote).toHaveBeenCalledTimes(1);

    // 什么都没写：保存按钮 / Enter / 点别处都只是收起，不建备注。
    await placeAt(wrapper, 1, 500, 500);
    await editor(wrapper, 1).find('[data-testid="note-save"]').trigger("click");
    await nextTick();
    expect(wrapper.find('[data-testid="note-pin--1"]').exists()).toBe(false);
    await placeAt(wrapper, 1, 500, 500);
    await editorText(wrapper, 1).trigger("keydown", { key: "Enter" });
    await nextTick();
    expect(wrapper.find('[data-testid="note-pin--1"]').exists()).toBe(false);
    await placeAt(wrapper, 1, 500, 500);
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await nextTick();
    expect(wrapper.find('[data-testid="note-pin--1"]').exists()).toBe(false);
    expect(annotationMocks.createNote).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注 1");

    // 输入法组字中的回车是「上屏」（WebKit 只留 keyCode 229）：浮层还在，接着写。
    await placeAt(wrapper, 1, 100, 100);
    await editorText(wrapper, 1).setValue("zhong wen");
    await editorText(wrapper, 1).trigger("keydown", { key: "Enter", isComposing: true });
    await editorText(wrapper, 1).trigger("keydown", { key: "Enter", keyCode: 229 });
    await nextTick();
    expect(editor(wrapper, 1).exists()).toBe(true);
    // 「取消」按钮：丢弃草稿，页面上不留图钉，也不调后端。
    await editor(wrapper, 1).find('[data-testid="note-cancel"]').trigger("click");
    await nextTick();
    expect(editor(wrapper, 1).exists()).toBe(false);
    expect(wrapper.find('[data-testid="note-pin--1"]').exists()).toBe(false);
    expect(annotationMocks.createNote).toHaveBeenCalledTimes(1);
    expect(annotationMocks.deleteNote).not.toHaveBeenCalled();
  });

  it("不在放置模式时点页面不会建备注；Esc 或再点工具栏退出放置", async () => {
    const wrapper = await openReader();
    // 点击落在标注层上，位置也算得出来（平时靠样式把点击挡在标注层外面；这里是里面那道保险）。
    stubRects({ "annotation-layer-1": { left: 0, top: 0, width: 1000, height: 1400 } });
    await layer(wrapper, 1).trigger("click", { clientX: 200, clientY: 300 });
    await nextTick();
    expect(annotationMocks.createNote).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="note-pin--1"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid^="note-pin-"]').exists()).toBe(false);

    await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");
    expect(layer(wrapper, 1).classes()).toContain("inserting");
    // Esc 退出放置。
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await nextTick();
    expect(layer(wrapper, 1).classes()).not.toContain("inserting");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注");

    // 再点工具栏重新进入；放置中点工具栏是「退出放置」。
    await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");
    expect(layer(wrapper, 1).classes()).toContain("inserting");
    await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");
    await nextTick();
    expect(layer(wrapper, 1).classes()).not.toContain("inserting");
  });

  it("图钉的编辑、拖动、删除都写回后端", async () => {
    stubRects({ "annotation-layer-1": { left: 0, top: 0, width: 1000, height: 500 } });
    seedNotes({ id: 11, page: 1, posX: 0.25, posY: 0.2, color: "", content: "旧内容" });
    const wrapper = await openReader();
    const inPin = (selector: string) => wrapper.find(`[data-testid="note-pin-11"] ${selector}`);

    // 编辑：点图钉 → 浮层里是原内容 → 改 → Enter。
    await inPin('[data-testid="note-pin-button"]').trigger("click");
    const textarea = editorText(wrapper, 1);
    expect((textarea.element as HTMLTextAreaElement).value).toBe("旧内容");
    expect(editor(wrapper, 1).find(".np-title").text()).toBe("添加备注 · 第 1 页 · 位置");
    // 浮层开着时不叠预览卡。
    expect(inPin('[data-testid="note-pop"]').exists()).toBe(false);
    await textarea.setValue("新内容");
    await textarea.trigger("keydown", { key: "Enter" });
    await flushPromises();
    // v0.4.3/B3：编辑浮层的保存带上色板的选择（这条备注无色，保持空串）。
    expect(annotationMocks.updateNote).toHaveBeenLastCalledWith(11, {
      content: "新内容",
      color: "",
    });
    expect(editor(wrapper, 1).exists()).toBe(false);
    expect(inPin('[data-testid="note-pop-text"]').text()).toBe("新内容");

    // Esc 取消：改了一半也不存。
    await inPin('[data-testid="note-pin-button"]').trigger("click");
    await editorText(wrapper, 1).setValue("不想改了");
    await editorText(wrapper, 1).trigger("keydown", { key: "Escape" });
    await nextTick();
    expect(editor(wrapper, 1).exists()).toBe(false);
    expect(annotationMocks.updateNote).toHaveBeenCalledTimes(1);
    expect(inPin('[data-testid="note-pop-text"]').text()).toBe("新内容");

    // 拖动：按住图钉从 (100,100) 到 (200,150)。拖动中只是预览，松手才保存。
    inPin('[data-testid="note-pin-button"]').element.dispatchEvent(
      pointerEvent("pointerdown", 100, 100),
    );
    window.dispatchEvent(pointerEvent("pointermove", 200, 150));
    await nextTick();
    expect(pinOf(wrapper, 11).attributes("data-anchor")).toBe("0.35,0.3");
    expect(annotationMocks.updateNote).toHaveBeenCalledTimes(1);
    window.dispatchEvent(pointerEvent("pointerup", 200, 150));
    await flushPromises();
    expect(annotationMocks.updateNote).toHaveBeenLastCalledWith(11, {
      posX: 0.35,
      posY: 0.3,
    });
    expect(pinOf(wrapper, 11).attributes("data-anchor")).toBe("0.35,0.3");
    // 拖完那一下 click 不当成「点一下编辑」。
    await inPin('[data-testid="note-pin-button"]').trigger("click");
    expect(editor(wrapper, 1).exists()).toBe(false);

    // 删除要点两下：第一下只是变成「确认删除」。
    await inPin('[data-testid="note-pop-delete"]').trigger("click");
    await flushPromises();
    expect(annotationMocks.deleteNote).not.toHaveBeenCalled();
    expect(inPin('[data-testid="note-pop-delete"]').text()).toBe("确认删除");
    expect(pinOf(wrapper, 11).exists()).toBe(true);
    await inPin('[data-testid="note-pop-delete"]').trigger("click");
    await flushPromises();
    expect(annotationMocks.deleteNote).toHaveBeenCalledWith(11);
    expect(pinOf(wrapper, 11).exists()).toBe(false);
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注");
  });

  it("后端出错时顶部提示条给出原因（可以关掉）；草稿带着写好的字留在页面上，再存一次就成了", async () => {
    stubRects({ "annotation-layer-1": { left: 0, top: 0, width: 1000, height: 1000 } });
    const wrapper = await openReader(true);
    const error = () => wrapper.find('[data-testid="annotations-error"]');

    await placeAt(wrapper, 1, 200, 300);
    annotationMocks.createNote.mockRejectedValueOnce(new Error("database is locked"));
    await editorText(wrapper, 1).setValue("写好的字不能丢");
    await editorText(wrapper, 1).trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(error().text()).toContain("添加备注失败");
    expect(error().text()).toContain("database is locked");
    // 存不进去：浮层还在，字也还在。
    expect(editorText(wrapper, 1).exists()).toBe(true);
    expect((editorText(wrapper, 1).element as HTMLTextAreaElement).value).toBe("写好的字不能丢");
    // 存的那一下按钮是「保存中」，存完失败恢复成「保存」。
    expect(editor(wrapper, 1).find('[data-testid="note-save"]').text()).toBe("保存");

    await wrapper.find(".annotation-error-close").trigger("click");
    expect(error().exists()).toBe(false);

    // 再存一次（这次成功）：浮层收起，错误提示没有再冒出来。
    await editorText(wrapper, 1).trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(editor(wrapper, 1).exists()).toBe(false);
    expect(pinOf(wrapper, 100).find('[data-testid="note-pop-text"]').text()).toBe("写好的字不能丢");
    expect(error().exists()).toBe(false);
  });

  it("读不出备注 / 底色时顶部提示条给出原因", async () => {
    annotationMocks.listNotes.mockRejectedValue(new Error("no ipc"));
    highlightMocks.listHighlights.mockRejectedValue(new Error("no ipc either"));
    const wrapper = await openReader();
    await flushPromises();
    const message = wrapper.find('[data-testid="annotations-error"]').text();
    expect(message).toContain("读取备注失败：no ipc");
    expect(message).toContain("读取底色失败：no ipc either");
  });

  it("单页模式只渲染当前页的备注；从工具箱备注面板跳到别的页，图钉出现在新页上并闪一下", async () => {
    const note31 = {
      id: 31,
      paperId: 7,
      page: 3,
      anchorType: "position" as const,
      textStart: null,
      textEnd: null,
      textQuote: "",
      side: "original" as const,
      posX: 0.5,
      posY: 0.5,
      color: "",
      content: "第三页",
      createdAt: "2026-12-25 10:00:00",
    };
    seedNotes({ id: 11, page: 1, content: "第一页" }, note31);
    const wrapper = await openReader();
    await wrapper.find('[data-testid="mode-toggle"]').trigger("click");
    expect(pinOf(wrapper, 11).exists()).toBe(true);
    expect(pinOf(wrapper, 31).exists()).toBe(false);

    vi.useFakeTimers();
    requestNoteJump(note31);
    await nextTick();
    expect(indicator(wrapper)).toBe("3 / 3");
    expect(pinOf(wrapper, 11).exists()).toBe(false);
    expect(pinOf(wrapper, 31).exists()).toBe(true);
    expect(pinOf(wrapper, 31).classes()).not.toContain("is-highlight");
    vi.advanceTimersByTime(200);
    await nextTick();
    expect(pinOf(wrapper, 31).classes()).toContain("is-highlight");
  });

  it("缩放改变的是页面像素，图钉的锚点比例和内联定位都不变", async () => {
    seedNotes({ id: 11, page: 1, posX: 0.6, posY: 0.8, color: "", content: "靠右下" });
    const wrapper = await openReader();
    const styleBefore = pinOf(wrapper, 11).attributes("style");

    await wrapper.find('[data-testid="zoom-in"]').trigger("click");
    await wrapper.find('[data-testid="zoom-in"]').trigger("click");
    expect(wrapper.find('[data-testid="zoom-indicator"]').text()).toBe("160%");
    expect(pinOf(wrapper, 11).attributes("data-anchor")).toBe("0.6,0.8");
    expect(pinOf(wrapper, 11).attributes("style")).toBe(styleBefore);

    await wrapper.find('[data-testid="zoom-out"]').trigger("click");
    expect(wrapper.find('[data-testid="zoom-indicator"]').text()).toBe("140%");
    expect(pinOf(wrapper, 11).attributes("data-anchor")).toBe("0.6,0.8");
  });

  it("打开译文面板时退出放置模式", async () => {
    mocks.getPaperTranslation.mockResolvedValue([]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    const wrapper = await openReader();
    await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("点页面放备注…");

    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-toggle"]').text()).toBe("收起译文");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注");
  });
});

describe("PdfReader 三期 R4/T5：文字备注的行尾角标、底色与选区右键菜单", () => {
  const layerOf = (wrapper: VueWrapper, page: number) =>
    wrapper.find(`[data-testid="pdf-page-${page}"] .textLayer`).element;
  const flagOf = (wrapper: VueWrapper, id: number) =>
    wrapper.find(`[data-testid="note-flag-${id}"]`);
  const editor = (wrapper: VueWrapper, page: number) =>
    wrapper.find(`[data-testid="annotation-layer-${page}"] [data-testid="note-input-pop"]`);
  const editorText = (wrapper: VueWrapper, page: number) =>
    wrapper.find(`[data-testid="annotation-layer-${page}"] [data-testid="note-text"]`);

  beforeEach(() => {
    document.getSelection = realGetSelection;
  });

  async function openReader() {
    mocks.textLayerHtml.mockReturnValue(LAYER_HTML);
    mocks.loadPdf.mockImplementation(async () => ({
      doc: layeredDoc(3),
      destroy: () => Promise.resolve(),
    }));
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    return wrapper;
  }

  /** 在第 page 页的文本层里选中 [start, end)（真实的 Range；jsdom 不排版，框由这里给）。 */
  function selectInLayer(wrapper: VueWrapper, page: number, start: number, end: number) {
    const root = layerOf(wrapper, page);
    const from = pointOfOffset(root, start);
    const to = pointOfOffset(root, end);
    if (!from || !to) {
      throw new Error("测试里的选区超出了文本层");
    }
    const range = document.createRange();
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset);
    const box = {
      left: 200,
      top: 300,
      right: 500,
      bottom: 320,
      width: 300,
      height: 20,
      x: 200,
      y: 300,
      toJSON: () => ({}),
    } as DOMRect;
    Object.defineProperty(range, "getBoundingClientRect", { value: () => box });
    Object.defineProperty(range, "getClientRects", { value: () => [box] });
    realGetSelection()?.removeAllRanges();
    realGetSelection()?.addRange(range);
    return range;
  }

  /** 在第 page 页的文本层里右键（选区已经选好）。 */
  async function rightClick(wrapper: VueWrapper, page: number) {
    const event = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 640,
      clientY: 410,
    });
    layerOf(wrapper, page).dispatchEvent(event);
    await nextTick();
    return event;
  }

  const wrapped = (wrapper: VueWrapper, page: number, selector: string) =>
    wrapper.findAll(`[data-testid="pdf-page-${page}"] .textLayer ${selector}`);
  /** 包裹里的原文（不能用 .text()：它会把首尾空格 trim 掉）。 */
  const textOf = (item: { element: Element }) => item.element.textContent;

  it("文字备注：选中的文字包着、行尾出角标；缩放后文本层重画，标记重打一遍（不叠加）", async () => {
    seedNotes({
      id: 41,
      page: 2,
      anchorType: "text",
      textStart: 3,
      textEnd: 15,
      textQuote: "apply R-GCNs",
      side: "original",
      content: "这两个任务的定义",
    });
    const wrapper = await openReader();

    // 画在文本层里：两段包裹（跨了两个片段）+ 选区末尾的零宽锚点；文字本身一字没变。
    const wraps = wrapped(wrapper, 2, '.note-hl[data-note-id="41"]');
    expect(wraps.map(textOf)).toEqual(["apply ", "R-GCNs"]);
    expect(wrapped(wrapper, 2, '[data-text-mark="anchor"][data-note-id="41"]')).toHaveLength(1);
    expect(wraps[1].element.nextElementSibling?.getAttribute("data-note-id")).toBe("41");
    expect(layerOf(wrapper, 2).textContent).toBe("We apply R-GCNs to two tasks.");
    // 别的页没有这条备注的痕迹。
    expect(wrapped(wrapper, 1, ".note-hl")).toHaveLength(0);
    // 角标画在那一页的备注图层里，悬停卡里有内容。
    const flag = flagOf(wrapper, 41);
    expect(flag.element.parentElement?.getAttribute("data-testid")).toBe("annotation-layer-2");
    expect(flag.find('[data-testid="note-pop-text"]').text()).toBe("这两个任务的定义");
    expect(flag.find('[data-testid="note-pop-pin"]').exists()).toBe(false);

    // 点角标：备注面板里那一条要亮着（noteUi.focus 信号）。
    expect(noteUi.focus).toBeNull();
    await flag.find('[data-testid="note-flag-button"]').trigger("click");
    expect(noteUi.focus).toEqual({ noteId: 41, nonce: 1 });

    // 点角标旁的「编辑」：浮层打开，标题不带「位置」。
    await flag.find('[data-testid="note-pop-edit"]').trigger("click");
    expect(editor(wrapper, 2).find(".np-title").text()).toBe("添加备注 · 第 2 页");
    expect((editorText(wrapper, 2).element as HTMLTextAreaElement).value).toBe("这两个任务的定义");
    await editor(wrapper, 2).find('[data-testid="note-cancel"]').trigger("click");
    expect(editor(wrapper, 2).exists()).toBe(false);

    // 缩放：文本层重新生成，标记重打——还是两段包裹、一个锚点、一枚角标。
    await wrapper.find('[data-testid="zoom-in"]').trigger("click");
    await flushPromises();
    expect(wrapped(wrapper, 2, ".note-hl")).toHaveLength(2);
    expect(wrapped(wrapper, 2, '[data-text-mark="anchor"]')).toHaveLength(1);
    expect(wrapper.findAll('[data-testid="note-flag-41"]')).toHaveLength(1);
    expect(layerOf(wrapper, 2).textContent).toBe("We apply R-GCNs to two tasks.");
  });

  it("存下来的偏移对不上当前的文本层时，拿引文兜底找回落点", async () => {
    seedNotes({
      id: 42,
      page: 2,
      anchorType: "text",
      textStart: 1,
      textEnd: 5,
      textQuote: "tasks",
      side: "original",
      content: "按引文找到",
    });
    const wrapper = await openReader();
    expect(wrapped(wrapper, 2, '.note-hl[data-note-id="42"]').map(textOf)).toEqual(["tasks"]);
    expect(flagOf(wrapper, 42).exists()).toBe(true);
  });

  it("底色：highlights 画成带色的包裹；换色、清除后跟着变（与备注无关）", async () => {
    seedHighlight({
      id: 61,
      page: 2,
      color: "yellow",
      textStart: 0,
      textEnd: 9,
      textQuote: "We apply ",
    });
    const wrapper = await openReader();
    expect(wrapped(wrapper, 2, '.hl-yellow[data-highlight-id="61"]').map(textOf)).toEqual([
      "We apply ",
    ]);
    expect(layerOf(wrapper, 2).textContent).toBe("We apply R-GCNs to two tasks.");

    // 换色：旧的包裹撤掉，换成新的颜色（不叠加）。
    const mark = highlightStore.byPaper[7][0];
    highlightStore.byPaper[7] = [{ ...mark, color: "green" }];
    await nextTick();
    expect(wrapped(wrapper, 2, ".hl-yellow")).toHaveLength(0);
    expect(wrapped(wrapper, 2, '.hl-green[data-highlight-id="61"]')).toHaveLength(1);

    // 清除：包裹撤掉，文字还原成一个文字节点。
    highlightStore.byPaper[7] = [];
    await nextTick();
    expect(wrapped(wrapper, 2, "[data-text-mark]")).toHaveLength(0);
    expect(layerOf(wrapper, 2).querySelector("span")?.childNodes).toHaveLength(1);
    expect(layerOf(wrapper, 2).textContent).toBe("We apply R-GCNs to two tasks.");
  });

  it("右键选区出自己的菜单（翻译 / 复制 / 添加备注 / 添加底色）；选色后建底色并画上", async () => {
    const wrapper = await openReader();
    selectInLayer(wrapper, 2, 0, 24);

    const event = await rightClick(wrapper, 2);
    expect(event.defaultPrevented).toBe(true);
    const menu = () => wrapper.find('[data-testid="selection-context-menu"]');
    expect(menu().exists()).toBe(true);
    expect(
      menu()
        .findAll(".ctx-item")
        .map((item) => item.text()),
    ).toEqual(["翻译", "解释", "问 AI", "复制", "添加备注", "添加底色"]);

    // 「添加底色」：旁边弹出四色色板（一次只开这一个弹层）。
    expect(wrapper.find('[data-testid="highlight-palette"]').exists()).toBe(false);
    await wrapper.find('[data-testid="ctx-color"]').trigger("click");
    const palette = wrapper.findAll('[data-testid="highlight-palette"] .swatch');
    expect(palette.map((swatch) => swatch.attributes("data-hl"))).toEqual([
      "yellow",
      "green",
      "blue",
      "pink",
    ]);

    await wrapper.find('[data-testid="hl-green"]').trigger("click");
    await flushPromises();
    expect(highlightMocks.createHighlight).toHaveBeenCalledWith(7, {
      page: 2,
      color: "green",
      textStart: 0,
      textEnd: 24,
      textQuote: "We apply R-GCNs to two t",
    });
    // 菜单与色板都关了；底色画上了（跨三个片段，各包一段）。
    expect(menu().exists()).toBe(false);
    expect(wrapper.find('[data-testid="highlight-palette"]').exists()).toBe(false);
    expect(wrapped(wrapper, 2, '.hl-green[data-highlight-id="500"]').map(textOf)).toEqual([
      "We apply ",
      "R-GCNs",
      " to two t",
    ]);
    expect(layerOf(wrapper, 2).textContent).toBe("We apply R-GCNs to two tasks.");
  });

  it("选区已经被一条底色盖住：再选一色是给那条换色，不叠新的", async () => {
    seedHighlight({
      id: 61,
      page: 2,
      color: "yellow",
      textStart: 0,
      textEnd: 24,
      textQuote: "We apply R-GCNs to two t",
    });
    const wrapper = await openReader();
    selectInLayer(wrapper, 2, 3, 9);
    await rightClick(wrapper, 2);
    await wrapper.find('[data-testid="ctx-color"]').trigger("click");
    await wrapper.find('[data-testid="hl-pink"]').trigger("click");
    await flushPromises();

    expect(highlightMocks.createHighlight).not.toHaveBeenCalled();
    expect(highlightMocks.setHighlightColor).toHaveBeenCalledWith(61, "pink");
    expect(wrapped(wrapper, 2, '.hl-pink[data-highlight-id="61"]')).toHaveLength(3);
    expect(wrapped(wrapper, 2, ".hl-yellow")).toHaveLength(0);
  });

  it("选区压到了已有的底色：菜单多一项「清除底色」，点了就把有交集的底色清掉", async () => {
    seedHighlight({
      id: 61,
      page: 2,
      color: "blue",
      textStart: 10,
      textEnd: 16,
      textQuote: "R-GCNs",
    });
    const wrapper = await openReader();
    expect(wrapped(wrapper, 2, ".hl-blue")).toHaveLength(1);

    // 没压到底色的选区：没有这一项。
    selectInLayer(wrapper, 2, 16, 29);
    await rightClick(wrapper, 2);
    expect(wrapper.find('[data-testid="ctx-clear-highlight"]').exists()).toBe(false);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await nextTick();

    selectInLayer(wrapper, 2, 12, 20);
    await rightClick(wrapper, 2);
    const clear = wrapper.find('[data-testid="ctx-clear-highlight"]');
    expect(clear.exists()).toBe(true);
    expect(clear.text()).toBe("清除底色");
    await clear.trigger("click");
    await flushPromises();
    expect(highlightMocks.deleteHighlight).toHaveBeenCalledWith(61);
    expect(wrapper.find('[data-testid="selection-context-menu"]').exists()).toBe(false);
    expect(wrapped(wrapper, 2, "[data-text-mark]")).toHaveLength(0);
  });

  it("复制：把选中的文字写进剪贴板（拿不到剪贴板也不报错）", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const wrapper = await openReader();
    selectInLayer(wrapper, 2, 0, 24);
    await rightClick(wrapper, 2);
    await wrapper.find('[data-testid="ctx-copy"]').trigger("click");
    // 和原生复制一样：行尾带换行（之前行尾和下一行行首是粘在一起的）。
    // 第三个片段自己带着行首的空格（pdf.js 有时这样放），照抄。
    expect(writeText).toHaveBeenCalledWith("We apply R-GCNs\n to two t");
    expect(wrapper.find('[data-testid="selection-context-menu"]').exists()).toBe(false);

    // 没有剪贴板 API：菜单照常关掉，不抛错。
    vi.stubGlobal("navigator", { ...navigator, clipboard: undefined });
    selectInLayer(wrapper, 2, 0, 4);
    await rightClick(wrapper, 2);
    await wrapper.find('[data-testid="ctx-copy"]').trigger("click");
    expect(wrapper.find('[data-testid="selection-context-menu"]').exists()).toBe(false);
  });

  it("翻译：走划选翻译（流式译文贴着选区），不进对话", async () => {
    mocks.streamTranslation.mockImplementation(async (_text: string, handlers: StreamHandlers) => {
      handlers.onDelta("译文");
      return { content: "译文", reasoning: "", finishReason: "stop" };
    });
    const wrapper = await openReader();
    selectInLayer(wrapper, 2, 0, 9);
    await rightClick(wrapper, 2);
    await wrapper.find('[data-testid="ctx-translate"]').trigger("click");
    await flushPromises();
    // 划选翻译会先把选区文字规整（首尾空白去掉）。
    expect(mocks.streamTranslation.mock.calls[0]?.[0]).toBe("We apply");
    expect(selection.open).toBe(true);
    expect(wrapper.find('[data-testid="selection-context-menu"]').exists()).toBe(false);
    // 划词翻译照旧一键（v0.4.6/#8 只给整篇翻译加确认）：确认浮层不该出现。
    expect(document.body.querySelector('[data-testid="translate-confirm"]')).toBeNull();
  });

  it("R7/F3：文字备注的浮层默认往右伸；行尾离页右缘不到 320px 时右缘对齐、往左伸（不出页）", async () => {
    const wrapper = await openReader();
    const placeholder = wrapper.find('[data-testid="pdf-page-2"] .page-placeholder')
      .element as HTMLElement;
    const setPageWidth = (width: number) =>
      Object.defineProperty(placeholder, "clientWidth", { value: width, configurable: true });
    const openTextDraft = async () => {
      selectInLayer(wrapper, 2, 3, 15);
      await rightClick(wrapper, 2);
      await wrapper.find('[data-testid="ctx-note"]').trigger("click");
      await nextTick();
    };

    // 行尾（x = 500）离页右缘（560）只有 60：320 宽的浮层往右伸就出页——右缘对齐行尾、往左伸。
    // 修前是反的（左缘挂在行尾上、往右伸）：真窗口里浮层伸进右边的译文栏 260px。
    setPageWidth(560);
    await openTextDraft();
    expect(
      wrapper
        .find('[data-testid="annotation-layer-2"] [data-testid="note-editor-anchor"]')
        .attributes("style"),
    ).toContain("left: 500px");
    expect(editor(wrapper, 2).classes()).toContain("is-right");
    await editor(wrapper, 2).find('[data-testid="note-cancel"]').trigger("click");
    await nextTick();

    // 页够宽（900）：左缘对齐行尾、往右伸。
    setPageWidth(900);
    await openTextDraft();
    expect(editor(wrapper, 2).classes()).toContain("is-left");
  });

  it("添加备注：选区行尾打开输入浮层；保存后建文字锚备注，出行尾角标", async () => {
    const wrapper = await openReader();
    selectInLayer(wrapper, 2, 3, 15);
    await rightClick(wrapper, 2);
    await wrapper.find('[data-testid="ctx-note"]').trigger("click");
    await nextTick();

    // 浮层落在选区行尾（选区框的右端 500、竖向居中上提 8）。
    const anchor = wrapper.find(
      '[data-testid="annotation-layer-2"] [data-testid="note-editor-anchor"]',
    );
    expect(anchor.attributes("style")).toContain("left: 500px");
    expect(anchor.attributes("style")).toContain("top: 302px");
    expect(editor(wrapper, 2).find(".np-title").text()).toBe("添加备注 · 第 2 页");
    expect(document.activeElement).toBe(editorText(wrapper, 2).element);

    await editorText(wrapper, 2).setValue("这两个任务的定义");
    await editor(wrapper, 2).find('[data-testid="note-save"]').trigger("click");
    await flushPromises();

    // 存的是文字锚：偏移 + 引文，不带位置；来源记「原文」（五期 P5B2/D1）；没选色 = 无色。
    expect(annotationMocks.createNote).toHaveBeenCalledWith(7, {
      page: 2,
      textStart: 3,
      textEnd: 15,
      textQuote: "apply R-GCNs",
      content: "这两个任务的定义",
      side: "original",
      color: "",
    });
    expect(editor(wrapper, 2).exists()).toBe(false);
    expect(wrapped(wrapper, 2, '.note-hl[data-note-id="100"]').map(textOf)).toEqual([
      "apply ",
      "R-GCNs",
    ]);
    expect(flagOf(wrapper, 100).find('[data-testid="note-pop-text"]').text()).toBe(
      "这两个任务的定义",
    );
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注 1");
  });

  it("添加备注时选预设色（v0.4.3/B）：色存进备注，行尾角标带色", async () => {
    const wrapper = await openReader();
    selectInLayer(wrapper, 2, 3, 15);
    await rightClick(wrapper, 2);
    await wrapper.find('[data-testid="ctx-note"]').trigger("click");
    await nextTick();

    // 点青色色块再保存：色值跟着一起存。
    await wrapper.find('[data-testid="note-color-nc-teal"]').trigger("click");
    await editorText(wrapper, 2).setValue("带色的文字备注");
    await editor(wrapper, 2).find('[data-testid="note-save"]').trigger("click");
    await flushPromises();

    expect(annotationMocks.createNote).toHaveBeenCalledWith(7, {
      page: 2,
      textStart: 3,
      textEnd: 15,
      textQuote: "apply R-GCNs",
      content: "带色的文字备注",
      side: "original",
      color: "#6fd3c2",
    });
    // 角标跟着色：has-color 类 + 内联色值（jsdom 把色值序列化成 rgb()）；包裹与锚点照旧。
    const flagButton = flagOf(wrapper, 100).find('[data-testid="note-flag-button"]');
    expect(flagButton.classes()).toContain("has-color");
    expect(flagButton.attributes("style")).toContain("background: rgb(111, 211, 194)");
    expect(wrapped(wrapper, 2, '.note-hl[data-note-id="100"]').map(textOf)).toEqual([
      "apply ",
      "R-GCNs",
    ]);
  });

  it("没选文字、或选的不是阅读器文本层里的文字：不出菜单，交给系统", async () => {
    const wrapper = await openReader();
    realGetSelection()?.removeAllRanges();
    const bare = await rightClick(wrapper, 2);
    expect(bare.defaultPrevented).toBe(false);
    expect(wrapper.find('[data-testid="selection-context-menu"]').exists()).toBe(false);

    // 选中的是普通界面文字（工具栏按钮上的字）。
    const title = wrapper.find('[data-testid="mode-toggle"]').element;
    const range = document.createRange();
    range.selectNodeContents(title);
    realGetSelection()?.removeAllRanges();
    realGetSelection()?.addRange(range);
    const outside = await rightClick(wrapper, 2);
    expect(outside.defaultPrevented).toBe(false);
    expect(wrapper.find('[data-testid="selection-context-menu"]').exists()).toBe(false);
  });

  it("点菜单外面 / Esc / 正文滚动：菜单关掉", async () => {
    const wrapper = await openReader();
    const menu = () => wrapper.find('[data-testid="selection-context-menu"]');

    selectInLayer(wrapper, 2, 0, 9);
    await rightClick(wrapper, 2);
    expect(menu().exists()).toBe(true);
    // 点在菜单里（「添加底色」）不算点外面。
    await wrapper.find('[data-testid="ctx-color"]').trigger("click");
    expect(menu().exists()).toBe(true);
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await nextTick();
    expect(menu().exists()).toBe(false);

    selectInLayer(wrapper, 2, 0, 9);
    await rightClick(wrapper, 2);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await nextTick();
    expect(menu().exists()).toBe(false);

    selectInLayer(wrapper, 2, 0, 9);
    await rightClick(wrapper, 2);
    wrapper.find('[data-testid="reader-scroll"]').element.dispatchEvent(new Event("scroll"));
    await nextTick();
    expect(menu().exists()).toBe(false);
  });

  it("菜单里的「添加备注」：在选区行尾打开输入浮层", async () => {
    const wrapper = await openReader();
    selectInLayer(wrapper, 2, 3, 15);
    await rightClick(wrapper, 2);
    await wrapper.find('[data-testid="ctx-note"]').trigger("click");
    await nextTick();
    expect(editor(wrapper, 2).exists()).toBe(true);
  });
});

describe("PdfReader 三期 R4/T6：工具条与文档内搜索", () => {
  beforeEach(() => {
    document.getSelection = realGetSelection;
  });

  async function openReader() {
    mocks.textLayerHtml.mockReturnValue(LAYER_HTML);
    mocks.loadPdf.mockImplementation(async () => ({
      doc: layeredDoc(3),
      destroy: () => Promise.resolve(),
    }));
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    return wrapper;
  }

  const layerOf = (wrapper: VueWrapper, page: number) =>
    wrapper.find(`[data-testid="pdf-page-${page}"] .textLayer`).element;
  const count = (wrapper: VueWrapper) => wrapper.find('[data-testid="search-count"]').text();
  const input = (wrapper: VueWrapper) => wrapper.find('[data-testid="search-input"]');
  const indicator = (wrapper: VueWrapper) => wrapper.find('[data-testid="page-indicator"]').text();
  const marksOn = (wrapper: VueWrapper, page: number) =>
    wrapper.findAll(`[data-testid="pdf-page-${page}"] .textLayer mark.search-hit`);
  /** 打开查找栏。 */
  async function openSearch(wrapper: VueWrapper) {
    await wrapper.find('[data-testid="search-toggle"]').trigger("click");
  }
  /** 在查找栏里输入，等防抖（200ms）过去、检索跑完。 */
  async function typeQuery(wrapper: VueWrapper, text: string) {
    await input(wrapper).setValue(text);
    await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 150));
    await flushPromises();
  }

  it("工具条：搜索钮打开查找栏（钮高亮、焦点在输入框里），再点关掉；⌘F 也开；焦点不在输入框时按 Esc 关掉", async () => {
    const wrapper = await openReader();
    const toggle = () => wrapper.find('[data-testid="search-toggle"]');
    expect(wrapper.find('[data-testid="search-bar"]').exists()).toBe(false);
    expect(toggle().attributes("aria-pressed")).toBe("false");

    await toggle().trigger("click");
    expect(wrapper.find('[data-testid="search-bar"]').exists()).toBe(true);
    expect(toggle().classes()).toContain("is-active");
    expect(toggle().attributes("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(input(wrapper).element);
    expect(count(wrapper)).toBe("0/0");

    await toggle().trigger("click");
    expect(wrapper.find('[data-testid="search-bar"]').exists()).toBe(false);

    // ⌘F（Ctrl+F 同理）：焦点在别的输入框里也照开。
    await wrapper.find('[data-testid="page-indicator"]').trigger("click");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true }));
    await flushPromises();
    expect(wrapper.find('[data-testid="search-bar"]').exists()).toBe(true);
    expect(document.activeElement).toBe(input(wrapper).element);

    // 焦点回到页面上再按 Esc：关掉查找栏。
    (document.activeElement as HTMLElement | null)?.blur?.();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await nextTick();
    expect(wrapper.find('[data-testid="search-bar"]').exists()).toBe(false);
    expect(toggle().classes()).not.toContain("is-active");
  });

  it("页码：点指示器换成输入框（预填当前页码）；提交跳页并回到指示器；Esc 取消；失焦收起", async () => {
    const wrapper = await openReader();
    const pageIndicator = () => wrapper.find('[data-testid="page-indicator"]');
    const pageInput = () => wrapper.find('[data-testid="page-input"]');
    expect(pageIndicator().text()).toBe("1 / 3");
    expect(pageIndicator().isVisible()).toBe(true);
    expect(pageInput().isVisible()).toBe(false);

    await pageIndicator().trigger("click");
    await nextTick();
    expect(pageIndicator().isVisible()).toBe(false);
    expect(pageInput().isVisible()).toBe(true);
    expect((pageInput().element as HTMLInputElement).value).toBe("1");
    expect(document.activeElement).toBe(pageInput().element);

    await pageInput().setValue("3");
    await wrapper.find(".page-jump").trigger("submit");
    await flushPromises();
    expect(pageIndicator().text()).toBe("3 / 3");
    expect(pageIndicator().isVisible()).toBe(true);

    // Esc：不动页码，回到指示器。
    await pageIndicator().trigger("click");
    await pageInput().setValue("2");
    await pageInput().trigger("keydown", { key: "Escape" });
    await nextTick();
    expect(pageIndicator().text()).toBe("3 / 3");
    expect(pageIndicator().isVisible()).toBe(true);

    // 失焦：收起。
    await pageIndicator().trigger("click");
    await pageInput().trigger("blur");
    expect(pageIndicator().isVisible()).toBe(true);
  });

  it("工具条按原型排：返回 ‖ ‹ 页码 › ‖ 搜索 ‖ 缩放，右边一排 seg-btn（全文翻译 / 备注 / 阅读模式），按钮上写当前模式", async () => {
    const wrapper = await openReader();
    const ids = wrapper
      .findAll(".reader-toolbar > *")
      .map((el) => el.attributes("data-testid") ?? el.classes().join(","));
    expect(ids).toEqual([
      "reader-close",
      "tb-divider",
      "page-group",
      "tb-divider",
      "search-toggle",
      "tb-divider",
      "zoom-group",
      "tb-spacer",
      "translate-toggle",
      "annotations-toggle",
      "mode-toggle",
    ]);
    // 文献标题不在工具条里（挪到窗口标题上）；「连续滚动」四个字不出现（二期 M7 F7）。
    expect(wrapper.find(".reader-title").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("连续滚动");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注");
    expect(wrapper.find('[data-testid="translate-toggle"]').text()).toBe("全文翻译");
  });

  it("输入后自动检索：整篇计数，命中画成 mark（第一条是当前）；大小写不敏感；全篇文字只读一遍", async () => {
    const wrapper = await openReader();
    await openSearch(wrapper);
    const readsBefore = getTextContent.mock.calls.length;

    await typeQuery(wrapper, "two");
    expect(count(wrapper)).toBe("1/3");
    for (const page of [1, 2, 3]) {
      const marks = marksOn(wrapper, page);
      expect(marks.map((mark) => mark.element.textContent)).toEqual(["two"]);
      expect(marks[0].element.tagName).toBe("MARK");
      expect(marks[0].classes()).toEqual(
        page === 1 ? ["search-hit", "is-current"] : ["search-hit"],
      );
    }
    // 页文本一字没变。
    expect(layerOf(wrapper, 2).textContent).toBe("We apply R-GCNs to two tasks.");
    expect(getTextContent.mock.calls.length - readsBefore).toBe(3);

    // 再查一次：索引复用。
    await typeQuery(wrapper, "WE APPLY");
    expect(count(wrapper)).toBe("1/3");
    expect(marksOn(wrapper, 1).map((mark) => mark.element.textContent)).toEqual(["We apply"]); // 命中到「apply」为止（查询里没有尾随空格）
    expect(getTextContent.mock.calls.length - readsBefore).toBe(3);
  });

  it("跨片段、跨行的命中：每个文字节点里各包一段（行尾换行不占文字）", async () => {
    const wrapper = await openReader();
    await openSearch(wrapper);
    await typeQuery(wrapper, "gcns to two");
    expect(count(wrapper)).toBe("1/3");
    expect(marksOn(wrapper, 2).map((mark) => mark.element.textContent)).toEqual([
      "GCNs",
      " to two",
    ]);
    expect(layerOf(wrapper, 2).textContent).toBe("We apply R-GCNs to two tasks.");
  });

  it("Enter / 下一个：循环往后走，页码跟到命中所在页；Shift+Enter / 上一个；首尾循环", async () => {
    const wrapper = await openReader();
    await openSearch(wrapper);
    await typeQuery(wrapper, "two");
    expect(count(wrapper)).toBe("1/3");

    await input(wrapper).trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(count(wrapper)).toBe("2/3");
    expect(marksOn(wrapper, 2)[0].classes()).toContain("is-current");
    expect(marksOn(wrapper, 1)[0].classes()).not.toContain("is-current");
    // 连续模式：把命中滚到视口中间，滚动停下后页码是命中所在页。
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(indicator(wrapper)).toBe("2 / 3");

    await wrapper.find('[data-testid="search-next"]').trigger("click");
    expect(count(wrapper)).toBe("3/3");
    await wrapper.find('[data-testid="search-next"]').trigger("click");
    expect(count(wrapper)).toBe("1/3");
    await wrapper.find('[data-testid="search-prev"]').trigger("click");
    expect(count(wrapper)).toBe("3/3");
    await input(wrapper).trigger("keydown", { key: "Enter", shiftKey: true });
    expect(count(wrapper)).toBe("2/3");
  });

  it("「高亮全部」关掉：滚动区带 search-all-off（正文里只留当前这一条的底色），标记还在；再点恢复", async () => {
    const wrapper = await openReader();
    await openSearch(wrapper);
    await typeQuery(wrapper, "two");
    const all = wrapper.find('[data-testid="search-all"]');
    expect(all.classes()).toContain("is-active");
    expect(all.attributes("aria-pressed")).toBe("true");

    await all.trigger("click");
    expect(all.classes()).not.toContain("is-active");
    expect(all.attributes("aria-pressed")).toBe("false");
    expect(wrapper.find('[data-testid="reader-scroll"]').classes()).toContain("search-all-off");
    expect(marksOn(wrapper, 3)).toHaveLength(1);

    await all.trigger("click");
    expect(wrapper.find('[data-testid="reader-scroll"]').classes()).not.toContain("search-all-off");
  });

  it("Esc 关掉查找栏：命中清空、正文里的高亮撤掉、文字还原；再打开是空的", async () => {
    const wrapper = await openReader();
    await openSearch(wrapper);
    await typeQuery(wrapper, "two");
    expect(marksOn(wrapper, 2)).toHaveLength(1);

    await input(wrapper).trigger("keydown", { key: "Escape" });
    await nextTick();
    expect(wrapper.find('[data-testid="search-bar"]').exists()).toBe(false);
    expect(marksOn(wrapper, 1)).toHaveLength(0);
    expect(layerOf(wrapper, 1).querySelector("span")?.childNodes).toHaveLength(1);
    expect(layerOf(wrapper, 1).textContent).toBe("We apply R-GCNs to two tasks.");

    await openSearch(wrapper);
    expect((input(wrapper).element as HTMLInputElement).value).toBe("");
    expect(count(wrapper)).toBe("0/0");
  });

  it("查询清空：计数 0/0、高亮撤掉", async () => {
    const wrapper = await openReader();
    await openSearch(wrapper);
    await typeQuery(wrapper, "two");
    await typeQuery(wrapper, "");
    expect(count(wrapper)).toBe("0/0");
    expect(marksOn(wrapper, 2)).toHaveLength(0);
    expect(wrapper.find('[data-testid="search-bar"]').exists()).toBe(true);
  });

  it("搜索命中与底色叠在一起：重画谁都不丢谁；关掉搜索底色还在", async () => {
    seedHighlight({
      id: 61,
      page: 2,
      color: "yellow",
      textStart: 0,
      textEnd: 9,
      textQuote: "We apply ",
    });
    const wrapper = await openReader();
    await openSearch(wrapper);
    await typeQuery(wrapper, "apply");
    expect(layerOf(wrapper, 2).querySelector(".hl-yellow mark.search-hit")?.textContent).toBe(
      "apply",
    );

    // 底色换色 → 重画：搜索命中还在（画在底色的里层）。
    const mark = highlightStore.byPaper[7][0];
    highlightStore.byPaper[7] = [{ ...mark, color: "green" }];
    await nextTick();
    expect(layerOf(wrapper, 2).querySelector(".hl-green mark.search-hit")?.textContent).toBe(
      "apply",
    );
    expect(layerOf(wrapper, 2).querySelectorAll("mark.search-hit")).toHaveLength(1);

    // 关掉搜索：底色还在，命中撤掉。
    await input(wrapper).trigger("keydown", { key: "Escape" });
    await nextTick();
    expect(layerOf(wrapper, 2).querySelectorAll(".hl-green")).toHaveLength(1);
    expect(marksOn(wrapper, 2)).toHaveLength(0);
    expect(layerOf(wrapper, 2).textContent).toBe("We apply R-GCNs to two tasks.");
  });

  it("一次一页：翻到别的页上的命中时先翻页，命中出现在新页上", async () => {
    const wrapper = await openReader();
    await wrapper.find('[data-testid="mode-toggle"]').trigger("click");
    await flushPromises();
    await openSearch(wrapper);
    await typeQuery(wrapper, "two");
    expect(marksOn(wrapper, 1)).toHaveLength(1);
    expect(marksOn(wrapper, 2)).toHaveLength(0);

    await input(wrapper).trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(indicator(wrapper)).toBe("2 / 3");
    expect(count(wrapper)).toBe("2/3");
    expect(marksOn(wrapper, 2)[0].classes()).toContain("is-current");
    expect(marksOn(wrapper, 1)).toHaveLength(0);
  });
});

// ---------- 适宽、当前页、比例变化时的阅读位置 ----------
// 这三样以前只在 jsdom 里测过（没有 ResizeObserver / IntersectionObserver，也没有排版），
// 真机上「适宽」其实一直没生效。下面用假的观察器和手写的几何位置把这几条走通。

/** 假的 IntersectionObserver：测试自己决定哪一页露在滚动区里。 */
function fakeIntersectionObserver() {
  const observed: Array<{ target: Element; notify: (isIntersecting: boolean) => void }> = [];
  class FakeIntersectionObserver {
    private readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void;
    constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
      this.callback = callback;
    }
    observe(target: Element) {
      observed.push({
        target,
        notify: (isIntersecting) => this.callback([{ isIntersecting }]),
      });
    }
    disconnect() {}
    unobserve() {}
  }
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  return {
    observed,
    /** 让第 pageNumber 页进入 / 离开滚动区。并排译文（R5-B/B1）起同一页有左右两份
        （原文栏 + 译文栏），各自有自己的观察器：两边都通知。 */
    show(pageNumber: number, isIntersecting: boolean) {
      observed
        .filter((item) => item.target.getAttribute("data-page-number") === String(pageNumber))
        .forEach((item) => item.notify(isIntersecting));
    },
  };
}

describe("PdfReader：适宽、当前页与阅读位置", () => {
  const zoom = (wrapper: VueWrapper) => wrapper.find('[data-testid="zoom-indicator"]').text();
  const indicator = (wrapper: VueWrapper) => wrapper.find('[data-testid="page-indicator"]').text();

  async function openReader() {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    const scroller = wrapper.find('[data-testid="reader-scroll"]').element as HTMLElement;
    return { wrapper, scroller };
  }

  it("适宽：观察器挂在滚动区上，页面比例跟着滚动区宽度走", async () => {
    const observers: Array<() => void> = [];
    const targets: Element[] = [];
    class FakeResizeObserver {
      constructor(callback: () => void) {
        observers.push(callback);
      }
      observe(target: Element) {
        targets.push(target);
      }
      disconnect() {
        targets.length = 0;
      }
      unobserve() {}
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    let width = 0;
    const { wrapper, scroller } = await openReader();
    Object.defineProperty(scroller, "clientWidth", { get: () => width, configurable: true });

    // 观察器挂上了（以前挂在 onMounted 里，那时滚动区还不存在，从来没挂上）。
    expect(targets).toEqual([scroller]);
    expect(observers).toHaveLength(1);
    expect(zoom(wrapper)).toBe("120%");

    // 假页面宽 600：滚动区 652px → (652 − 32) / 600 = 103%。
    width = 652;
    observers[0]?.();
    await nextTick();
    expect(zoom(wrapper)).toBe("103%");
    expect(wrapper.find('[data-testid="fit-width"]').classes()).toContain("is-active");

    // 侧栏打开、滚动区变窄。
    width = 432;
    observers[0]?.();
    await nextTick();
    expect(zoom(wrapper)).toBe("67%");

    // 对照视图把滚动区藏起来：报上来的宽度是 0，不是真的变窄，比例不动。
    width = 0;
    observers[0]?.();
    await nextTick();
    expect(zoom(wrapper)).toBe("67%");

    // 手动缩放会关掉适宽，此后不再跟宽度走。
    await wrapper.find('[data-testid="zoom-in"]').trigger("click");
    expect(zoom(wrapper)).toBe("87%");
    width = 832;
    observers[0]?.();
    await nextTick();
    expect(zoom(wrapper)).toBe("87%");
    expect(wrapper.find('[data-testid="fit-width"]').classes()).not.toContain("is-active");
  });

  it("当前页是滚动区中线所在的那一页：只露一个页头的邻页不抢页码，和滚动方向无关", async () => {
    let layout = stackedPages(0);
    stubRects(() => layout);
    const { wrapper, scroller } = await openReader();
    Object.defineProperty(scroller, "clientHeight", { value: 860, configurable: true });

    // 往下滚：第 3 页的页头露在滚动区底部（722–860），中线 430 仍在第 2 页里。
    layout = stackedPages(-1102);
    scroller.dispatchEvent(new Event("scroll"));
    await nextTick();
    expect(indicator(wrapper)).toBe("2 / 3");

    // 往回滚一点：第 1 页的页尾在顶部露头（−812–88），中线仍在第 2 页里。
    layout = stackedPages(-812);
    scroller.dispatchEvent(new Event("scroll"));
    await nextTick();
    expect(indicator(wrapper)).toBe("2 / 3");

    // 滚到中线进了第 3 页（第 3 页从 400 开始）才算翻页。
    layout = stackedPages(-1424);
    scroller.dispatchEvent(new Event("scroll"));
    await nextTick();
    expect(indicator(wrapper)).toBe("3 / 3");

    // 中线正好落在页间空隙上（412–424）：算下面那一页。
    layout = {
      "reader-scroll": { top: 0, height: 860 },
      "pdf-page-1": { top: -1000, height: 900 },
      "pdf-page-2": { top: -88, height: 500 },
      "pdf-page-3": { top: 424, height: 900 },
    };
    scroller.dispatchEvent(new Event("scroll"));
    await nextTick();
    expect(indicator(wrapper)).toBe("3 / 3");
  });

  it("比例变化（侧栏开关、缩放）后，滚动区顶端仍落在原来那一页的同一个位置", async () => {
    // 假页面宽 600、高 800：120% 时每页 960px 高、间隔 12px。滚动区顶端在第 2 页 40% 处。
    let scrollTop = 972 + 0.4 * 960;
    let root: HTMLElement | null = null;
    // 页面的几何位置直接跟着 DOM 里占位块的高度走（PdfPage 在 scale 监听里同步更新占位尺寸）：
    // 锚定依赖的正是「比例一变，占位先变，再把阅读位置放回去」这个先后。
    const layout = () => {
      const pages: Record<string, RectSpec> = { "reader-scroll": { top: 0, height: 860 } };
      let docTop = 0;
      for (const n of [1, 2, 3]) {
        const placeholder = root?.querySelector<HTMLElement>(
          `[data-testid="pdf-page-${n}"] .page-placeholder`,
        );
        const height = Number.parseFloat(placeholder?.style.height ?? "") || 0;
        pages[`pdf-page-${n}`] = { top: docTop - scrollTop, height };
        docTop += height + 12;
      }
      return pages;
    };
    stubRects(layout);
    const { wrapper, scroller } = await openReader();
    root = wrapper.element as HTMLElement;
    Object.defineProperty(scroller, "scrollTop", {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
      configurable: true,
    });
    Object.defineProperty(scroller, "clientHeight", { value: 860, configurable: true });
    const start = scrollTop;
    expect(indicator(wrapper)).toBe("1 / 3");

    // 放大到 140%：每页 1120px。第 2 页顶端从 972 挪到 1132，页面里 40% 的那一点从 384 变成 448。
    await wrapper.find('[data-testid="zoom-in"]').trigger("click");
    await flushPromises();
    expect(zoom(wrapper)).toBe("140%");
    expect(scrollTop).toBeCloseTo(1132 + 0.4 * 1120, 6);

    // 「把位置放回去」的这一次滚动不算翻页：页码没变。
    scroller.dispatchEvent(new Event("scroll"));
    await nextTick();
    expect(indicator(wrapper)).toBe("1 / 3");

    // 缩回去，回到原来的位置。
    await wrapper.find('[data-testid="zoom-out"]').trigger("click");
    await flushPromises();
    expect(scrollTop).toBeCloseTo(start, 6);
  });

  it("缩放时只重画看得见的页；滚出视口的页先收掉旧图，滚回来再按新比例画", async () => {
    const view = fakeIntersectionObserver();
    const renders = new Map<number, number>();
    const pages = [1, 2, 3].map((n) => ({
      ...fakePage(n),
      render: () => {
        renders.set(n, (renders.get(n) ?? 0) + 1);
        return { promise: Promise.resolve() };
      },
    }));
    mocks.loadPdf.mockImplementation(async () => ({
      doc: {
        numPages: 3,
        getPage: (n: number) => Promise.resolve(pages[n - 1]),
        destroy: () => Promise.resolve(),
      },
      destroy: () => Promise.resolve(),
    }));
    const { wrapper } = await openReader();
    const onScreen = () =>
      wrapper
        .findAll('[data-testid^="pdf-page-"][data-rendered="true"]')
        .map((el) => el.attributes("data-page-number"));

    // 没有页面进入滚动区：都不出图。
    expect(renders.size).toBe(0);
    view.show(1, true);
    view.show(2, true);
    await flushPromises();
    expect([...renders.entries()]).toEqual([
      [1, 1],
      [2, 1],
    ]);

    // 第 1 页滚出滚动区，第 2 页还在；这时缩放。
    view.show(1, false);
    await wrapper.find('[data-testid="zoom-in"]').trigger("click");
    await flushPromises();
    // 只有第 2 页重画；第 1 页只是收掉旧图（以前是整篇文档所有页一起重画）。
    expect(renders.get(2)).toBe(2);
    expect(renders.get(1)).toBe(1);
    expect(renders.get(3)).toBeUndefined();
    expect(onScreen()).toEqual(["2"]);

    // 第 1 页滚回来：按新比例画。
    view.show(1, true);
    await flushPromises();
    expect(renders.get(1)).toBe(2);
    expect(onScreen()).toEqual(["1", "2"]);
  });

  it("画的过程中缩放又变了：按旧比例画的那张不亮出来，接着按新比例重画", async () => {
    const view = fakeIntersectionObserver();
    let calls = 0;
    // 第一次画挂在手里，等测试说了才画完。
    const firstPaint: { finish: () => void } = { finish: () => undefined };
    const pages = [1, 2, 3].map((n) => ({
      ...fakePage(n),
      render: () => {
        if (n !== 2) {
          return { promise: Promise.resolve() };
        }
        calls += 1;
        return {
          promise:
            calls === 1
              ? new Promise<void>((resolve) => {
                  firstPaint.finish = resolve;
                })
              : Promise.resolve(),
        };
      },
    }));
    mocks.loadPdf.mockImplementation(async () => ({
      doc: {
        numPages: 3,
        getPage: (n: number) => Promise.resolve(pages[n - 1]),
        destroy: () => Promise.resolve(),
      },
      destroy: () => Promise.resolve(),
    }));
    const { wrapper } = await openReader();
    view.show(2, true);
    await flushPromises();
    expect(calls).toBe(1);

    await wrapper.find('[data-testid="zoom-in"]').trigger("click");
    await flushPromises();
    firstPaint.finish();
    await flushPromises();
    expect(calls).toBe(2);
    expect(wrapper.find('[data-testid="pdf-page-2"]').attributes("data-rendered")).toBe("true");
  });

  it("滚动区比页面高（两页同屏）时，中线过了页界才翻页", async () => {
    let layout = stackedPages(0);
    stubRects(() => layout);
    const { wrapper, scroller } = await openReader();
    Object.defineProperty(scroller, "clientHeight", { value: 1300, configurable: true });
    // 第 1 页 0–900、第 2 页 912–1812 都露在 1300px 高的滚动区里；中线 650 在第 1 页。
    scroller.dispatchEvent(new Event("scroll"));
    await nextTick();
    expect(indicator(wrapper)).toBe("1 / 3");

    layout = stackedPages(-300);
    scroller.dispatchEvent(new Event("scroll"));
    await nextTick();
    // 第 2 页的页头早就露出来了，但中线 650 这时才进第 2 页。
    expect(indicator(wrapper)).toBe("2 / 3");
  });
});

// ---------- 三期 R3/T1：排版保真视图的数据接线 ----------

describe("PdfReader R3/T1：排版保真视图的数据", () => {
  /** 一页两段：两个自然段（行距 40 拉开了段落间距）。 */
  function twoParagraphDoc() {
    return {
      numPages: 1,
      getPage: () =>
        Promise.resolve({
          ...fakePage(1),
          getTextContent: async () => ({
            items: [
              {
                str: "First paragraph words here.",
                transform: [10, 0, 0, 10, 108, 700],
                width: 300,
                height: 10,
                hasEOL: true,
              },
              {
                str: "Second paragraph words here.",
                transform: [10, 0, 0, 10, 108, 660],
                width: 300,
                height: 10,
                hasEOL: true,
              },
            ],
          }),
        }),
      destroy: () => Promise.resolve(),
    };
  }

  const row = (overrides: Partial<Record<string, unknown>> & { segmentIndex: number }) => ({
    paperId: 7,
    sourceText: "",
    translatedText: "",
    status: "done" as const,
    model: "",
    updatedAt: "",
    ...overrides,
  });

  it("覆盖层跟着缓存走：已译块出清洗后的译文，待译块挂角标不遮白；进度事件把新译的段顶上屏", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: twoParagraphDoc(),
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([
      row({
        segmentIndex: 0,
        sourceText: "First paragraph words here.",
        translatedText: "**第一段**的【1 行 / 共 2 行】译文。",
        status: "done",
      }),
      row({
        segmentIndex: 1,
        sourceText: "Second paragraph words here.",
        status: "pending",
      }),
    ]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    let push: ((update: unknown) => void) | null = null;
    let finish: (segments: unknown[]) => void = () => undefined;
    mocks.translatePaper.mockImplementation(
      (_paperId: number, _fullText: string, onProgress: (update: unknown) => void) => {
        push = onProgress;
        // 这一轮先挂着不结束：进度事件是在翻译进行中到达的。
        return new Promise<unknown[]>((resolve) => {
          finish = resolve;
        });
      },
    );
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();

    // 已译块：清洗后的译文上屏，遮白跟着出。
    expect(wrapper.find('[data-block="1-0-0"]').text()).toBe("第一段的译文。");
    expect(wrapper.findAll(".translate-mask")).toHaveLength(1);
    // 待译块：原文不遮白（没有自己的遮白），挂「待译」角标。
    expect(wrapper.find('[data-testid="translate-badge-pending"]').exists()).toBe(true);
    expect(wrapper.find('[data-block="1-1-0"]').exists()).toBe(false);

    // 点「翻译剩余 1 段」跑一轮：进度事件把第二段顶上屏，角标消失。
    await wrapper.find('[data-testid="translate-start"]').trigger("click");
    await confirmTranslate();
    await flushPromises();
    expect(push).not.toBeNull();
    push!({
      done: 1,
      total: 1,
      segmentIndex: 1,
      started: false,
      ok: true,
      error: null,
      translated: "第二段译好了。",
    });
    await flushPromises();
    expect(wrapper.find('[data-block="1-1-0"]').text()).toContain("第二段译好了。");
    expect(wrapper.find('[data-testid="translate-badge-pending"]').exists()).toBe(false);
    expect(wrapper.findAll(".translate-mask")).toHaveLength(2);

    // 这一轮结束：以后端返回的完整列表为准。
    finish([
      row({
        segmentIndex: 0,
        sourceText: "First paragraph words here.",
        translatedText: "**第一段**的【1 行 / 共 2 行】译文。",
      }),
      row({
        segmentIndex: 1,
        sourceText: "Second paragraph words here.",
        translatedText: "第二段译好了。",
      }),
    ]);
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-start"]').text()).toBe("已全部译完");
    expect(wrapper.find('[data-block="1-1-0"]').text()).toContain("第二段译好了。");
  });

  it("覆盖层只在页面露出来时挂：还没滚到的页不挂，滚进来再挂，滚出去就收掉", async () => {
    // 假观察器不主动报告：页面打开、版面算好之后，这一页仍算没露在滚动区里。
    const view = fakeIntersectionObserver();
    mocks.loadPdf.mockImplementation(async () => ({
      doc: twoParagraphDoc(),
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([
      row({
        segmentIndex: 0,
        sourceText: "First paragraph words here.",
        translatedText: "第一段的译文。",
      }),
      row({
        segmentIndex: 1,
        sourceText: "Second paragraph words here.",
        translatedText: "第二段的译文。",
      }),
    ]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    const layer = () => wrapper.find('[data-testid="translate-layer-1"]').exists();
    expect(layer()).toBe(false);

    view.show(1, true);
    await flushPromises();
    expect(layer()).toBe(true);
    expect(wrapper.find('[data-block="1-0-0"]').text()).toBe("第一段的译文。");

    view.show(1, false);
    await flushPromises();
    expect(layer()).toBe(false);
  });

  it("文献还在加载就点「全文翻译」：全文等加载完再抽，排版保真照常出块", async () => {
    // 回归：这时按 0 页抽出一个空串、还被 fullTextOf 记住，这一趟里再也画不出版面，
    // 页级缓存写下去的也是空的。
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.loadPdf.mockImplementation(async () => {
      await gate;
      return { doc: twoParagraphDoc(), destroy: () => Promise.resolve() };
    });
    mocks.getPaperTranslation.mockResolvedValue([
      row({
        segmentIndex: 0,
        sourceText: "First paragraph words here.",
        translatedText: "第一段的译文。",
      }),
      row({
        segmentIndex: 1,
        sourceText: "Second paragraph words here.",
        translatedText: "第二段的译文。",
      }),
    ]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    // 工具栏在加载中就点得到。
    expect(wrapper.find('[data-testid="reader-loading"]').exists()).toBe(true);
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-layer-1"]').exists()).toBe(false);

    release();
    await flushPromises();
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-layer-1"]').exists()).toBe(true);
    expect(wrapper.find('[data-block="1-0-0"]').text()).toBe("第一段的译文。");
    // 页级缓存写下去的是真的页文本（不是空的）。
    expect(mocks.savePageTexts).toHaveBeenCalledWith(
      7,
      expect.arrayContaining([
        expect.objectContaining({ pageNo: 1, text: expect.stringContaining("First paragraph") }),
      ]),
    );
  });

  it("开发直连源没有页级缓存那一步：加载中要全文的那一次调用自己等加载完", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
      }),
    );
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.loadPdf.mockImplementation(async () => {
      await gate;
      return { doc: twoParagraphDoc(), destroy: () => Promise.resolve() };
    });
    mocks.getPaperTranslation.mockResolvedValue([
      row({
        segmentIndex: 0,
        sourceText: "First paragraph words here.",
        translatedText: "第一段的译文。",
      }),
      row({
        segmentIndex: 1,
        sourceText: "Second paragraph words here.",
        translatedText: "第二段的译文。",
      }),
    ]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    const wrapper = mount(PdfReader, {
      props: { paper: paper({}), devSourceUrl: "/tmp-perf/x.pdf" },
      attachTo: document.body,
    });
    await flushPromises();
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-layer-1"]').exists()).toBe(false);

    // 这条路上加载完以后没有别的地方再要全文：只靠刚才那一次调用。
    release();
    await flushPromises();
    await flushPromises();
    expect(mocks.savePageTexts).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="translate-layer-1"]').exists()).toBe(true);
    expect(wrapper.find('[data-block="1-0-0"]').text()).toBe("第一段的译文。");
  });
});

describe("PdfReader 三期 R4/T7：划线翻译卡与对照栏", () => {
  const layerOf = (wrapper: VueWrapper, page: number) =>
    wrapper.find(`[data-testid="pdf-page-${page}"] .textLayer`).element;
  const marks = (wrapper: VueWrapper, page: number) =>
    wrapper.findAll(`[data-testid="pdf-page-${page}"] .textLayer .pin-mark`);
  const textOf = (item: { element: Element }) => item.element.textContent;
  const card = (wrapper: VueWrapper) => wrapper.find('[data-testid="translate-overlay"]');
  const railDsts = (wrapper: VueWrapper) =>
    wrapper.findAll('[data-testid="translation-pin-rail"] .pin-seg .trans-dst .md');

  /** 对照栏里的译文也是异步组件渲染的：等够 n 条出现。 */
  async function settleRail(wrapper: VueWrapper, n: number) {
    for (let round = 0; round < 200; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await flushPromises();
      if (railDsts(wrapper).length >= n) {
        return;
      }
    }
  }

  beforeEach(() => {
    document.getSelection = realGetSelection;
    closeSelectionTranslation();
    useSelectionTranslations(null);
    mocks.streamTranslation.mockReset();
    mocks.textLayerHtml.mockReturnValue(LAYER_HTML);
    mocks.loadPdf.mockImplementation(async () => ({
      doc: layeredDoc(3),
      destroy: () => Promise.resolve(),
    }));
  });

  /** 在第 2 页的文本层里选中 [start, end)，右键 → 翻译。 */
  async function translateInLayer(wrapper: VueWrapper, start: number, end: number) {
    const root = layerOf(wrapper, 2);
    const from = pointOfOffset(root, start);
    const to = pointOfOffset(root, end);
    if (!from || !to) {
      throw new Error("测试里的选区超出了文本层");
    }
    const range = document.createRange();
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset);
    const box = {
      left: 200,
      top: 300,
      right: 500,
      bottom: 320,
      width: 300,
      height: 20,
      x: 200,
      y: 300,
      toJSON: () => ({}),
    } as DOMRect;
    Object.defineProperty(range, "getBoundingClientRect", { value: () => box });
    Object.defineProperty(range, "getClientRects", { value: () => [box] });
    realGetSelection()?.removeAllRanges();
    realGetSelection()?.addRange(range);
    layerOf(wrapper, 2).dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 640,
        clientY: 410,
      }),
    );
    await nextTick();
    await wrapper.find('[data-testid="ctx-translate"]').trigger("click");
    await flushPromises();
  }

  it("卡片贴着选区、左缘对齐选区起点，原文在上译文在下", async () => {
    mocks.streamTranslation.mockImplementation(async (text: string, handlers: StreamHandlers) => {
      handlers.onDelta(`译 ${text}`);
      return { content: `译 ${text}`, reasoning: "", finishReason: "stop" };
    });
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();

    await translateInLayer(wrapper, 9, 15);

    expect(mocks.streamTranslation.mock.calls[0]?.[0]).toBe("R-GCNs");
    expect(card(wrapper).find(".eyebrow").text()).toBe("划线翻译");
    expect(card(wrapper).find('[data-testid="translate-overlay-source"]').text()).toBe("R-GCNs");
    await settleOverlay(wrapper);
    expect(card(wrapper).find(".trans-dst .md").text()).toBe("译 R-GCNs");
    // 选区框的左缘是 200：卡片左缘对齐它，放在选区下面（320 + 8）。
    const style = card(wrapper).attributes("style") ?? "";
    expect(style).toContain("left: 200px");
    expect(style).toContain("top: 328px");
  });

  it("固定的译文进对照栏（多条堆叠、单条可关），正文上画标记；点标记重新打开卡片", async () => {
    mocks.streamTranslation.mockImplementation(async (text: string, handlers: StreamHandlers) => {
      handlers.onDelta(`译 ${text}`);
      return { content: `译 ${text}`, reasoning: "", finishReason: "stop" };
    });
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    expect(wrapper.find('[data-testid="translation-pin-rail"]').exists()).toBe(false);

    // 第一段：R-GCNs
    await translateInLayer(wrapper, 9, 15);
    await settleOverlay(wrapper);
    const pinButton = card(wrapper).find('[data-testid="translate-overlay-pin"]');
    expect(pinButton.attributes("aria-pressed")).toBe("false");
    await pinButton.trigger("click");
    expect(pinButton.attributes("aria-pressed")).toBe("true");
    expect(pinButton.classes()).toContain("is-active");
    let rail = wrapper.find('[data-testid="translation-pin-rail"]');
    expect(rail.exists()).toBe(true);
    expect(rail.find('[data-testid="translation-pin-count"]').text()).toBe("已固定 1 段");
    expect(rail.find(".pin-seg .trans-src").text()).toBe("R-GCNs");
    await settleRail(wrapper, 1);
    expect(railDsts(wrapper).map((item) => item.text())).toEqual(["译 R-GCNs"]);
    expect(marks(wrapper, 2).map(textOf)).toEqual(["R-GCNs"]);

    // 卡片关掉：对照栏和正文上的标记都还在。
    await card(wrapper).find('[data-testid="translate-overlay-close"]').trigger("click");
    expect(card(wrapper).exists()).toBe(false);
    expect(wrapper.find('[data-testid="translation-pin-count"]').text()).toBe("已固定 1 段");
    expect(marks(wrapper, 2)).toHaveLength(1);

    // 第二段：two tasks
    await translateInLayer(wrapper, 19, 28);
    await settleOverlay(wrapper);
    await card(wrapper).find('[data-testid="translate-overlay-pin"]').trigger("click");
    rail = wrapper.find('[data-testid="translation-pin-rail"]');
    expect(rail.find('[data-testid="translation-pin-count"]').text()).toBe("已固定 2 段");
    expect(rail.findAll(".pin-seg").map((item) => item.find(".trans-src").text())).toEqual([
      "R-GCNs",
      "two tasks",
    ]);
    await settleRail(wrapper, 2);
    expect(railDsts(wrapper).map((item) => item.text())).toEqual(["译 R-GCNs", "译 two tasks"]);
    expect(marks(wrapper, 2).map(textOf)).toEqual(["R-GCNs", "two tasks"]);

    // 对照栏里关掉第一条：计数、正文上的标记跟着少。
    await rail.findAll('[data-testid="translation-pin-close"]')[0]!.trigger("click");
    expect(wrapper.find('[data-testid="translation-pin-count"]').text()).toBe("已固定 1 段");
    expect(marks(wrapper, 2).map(textOf)).toEqual(["two tasks"]);
    // 文字本身一字没变。
    expect(layerOf(wrapper, 2).textContent).toBe("We apply R-GCNs to two tasks.");

    // 先把卡片关掉，再点正文上的标记：那一条重新打开成卡片，固定钮是按下状态。
    await card(wrapper).find('[data-testid="translate-overlay-close"]').trigger("click");
    expect(card(wrapper).exists()).toBe(false);
    marks(wrapper, 2)[0]!.element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushPromises();
    expect(card(wrapper).exists()).toBe(true);
    expect(card(wrapper).find('[data-testid="translate-overlay-source"]').text()).toBe("two tasks");
    expect(
      card(wrapper).find('[data-testid="translate-overlay-pin"]').attributes("aria-pressed"),
    ).toBe("true");
    // 卡片上取消固定：对照栏空了就收起，正文上的标记撤掉。
    await card(wrapper).find('[data-testid="translate-overlay-pin"]').trigger("click");
    expect(wrapper.find('[data-testid="translation-pin-rail"]').exists()).toBe(false);
    expect(marks(wrapper, 2)).toHaveLength(0);
    expect(layerOf(wrapper, 2).textContent).toBe("We apply R-GCNs to two tasks.");

    // 同一段再划一次：固定过的那一条直接打开，不重新调模型。
    await translateInLayer(wrapper, 19, 28);
    expect(mocks.streamTranslation).toHaveBeenCalledTimes(2);
    await card(wrapper).find('[data-testid="translate-overlay-pin"]').trigger("click");
    await translateInLayer(wrapper, 19, 28);
    expect(mocks.streamTranslation).toHaveBeenCalledTimes(2);
    expect(
      card(wrapper).find('[data-testid="translate-overlay-pin"]').attributes("aria-pressed"),
    ).toBe("true");
  });

  it("换了一篇文献：对照栏和正文上的标记都清空", async () => {
    mocks.streamTranslation.mockResolvedValue({
      content: "译文",
      reasoning: "",
      finishReason: "stop",
    });
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await translateInLayer(wrapper, 9, 15);
    await settleOverlay(wrapper);
    await card(wrapper).find('[data-testid="translate-overlay-pin"]').trigger("click");
    expect(marks(wrapper, 2)).toHaveLength(1);

    // 卸载后卡片关掉（状态是模块级的，不能带到下一篇）。
    wrapper.unmount();
    expect(selection.open).toBe(false);
    mount(PdfReader, { props: { paper: paper({ id: 99 }) }, attachTo: document.body });
    await flushPromises();
    expect(selectionPins.items).toHaveLength(0);
    expect(selectionPins.paperId).toBe(99);
  });

  /** 在第 2 页的文本层里选中 [start, end)（框由这里给：jsdom 不排版）。 */
  function selectInPage(wrapper: VueWrapper, start: number, end: number) {
    const root = layerOf(wrapper, 2);
    const from = pointOfOffset(root, start);
    const to = pointOfOffset(root, end);
    if (!from || !to) {
      throw new Error("测试里的选区超出了文本层");
    }
    const range = document.createRange();
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset);
    const box = {
      left: 200,
      top: 300,
      right: 500,
      bottom: 320,
      width: 300,
      height: 20,
      x: 200,
      y: 300,
      toJSON: () => ({}),
    } as DOMRect;
    Object.defineProperty(range, "getBoundingClientRect", { value: () => box });
    Object.defineProperty(range, "getClientRects", { value: () => [box] });
    realGetSelection()?.removeAllRanges();
    realGetSelection()?.addRange(range);
  }

  /** 在第 2 页的文本层里选中 [start, end)，右键。 */
  async function selectAndRightClick(wrapper: VueWrapper, start: number, end: number) {
    selectInPage(wrapper, start, end);
    layerOf(wrapper, 2).dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 640,
        clientY: 410,
      }),
    );
    await nextTick();
  }

  it("浮条上的「翻译」也带着选区落点：固定后正文上画得出标记", async () => {
    mocks.textLayerHtml.mockReturnValue(
      "<span>We apply optimiza-</span><br><span>tion to two tasks.</span>",
    );
    mocks.streamTranslation.mockResolvedValue({
      content: "译文",
      reasoning: "",
      finishReason: "stop",
    });
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();

    await selectAndRightClick(wrapper, 9, 25);
    await wrapper.find('[data-testid="ctx-translate"]').trigger("click");
    await flushPromises();
    expect(mocks.streamTranslation.mock.calls[0]?.[0]).toBe("optimization to");
    await settleOverlay(wrapper);
    await card(wrapper).find('[data-testid="translate-overlay-pin"]').trigger("click");
    expect(marks(wrapper, 2).map(textOf)).toEqual(["optimiza-", "tion to"]);
  });

  it("跨行又断在连字符上的选区：送去翻译的词已接回；固定后的标记、底色都找得到落点", async () => {
    resetHighlights();
    mocks.textLayerHtml.mockReturnValue(
      "<span>We apply optimiza-</span><br><span>tion to two tasks.</span>",
    );
    mocks.streamTranslation.mockResolvedValue({
      content: "译文",
      reasoning: "",
      finishReason: "stop",
    });
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();

    // 翻译：optimiza- / tion 接回成 optimization（选区文字按版面带着行尾的换行，才接得回去）。
    await translateInLayer(wrapper, 9, 25);
    expect(mocks.streamTranslation.mock.calls[0]?.[0]).toBe("optimization to");
    await settleOverlay(wrapper);
    await card(wrapper).find('[data-testid="translate-overlay-pin"]').trigger("click");
    // 标记按页文本里的原文照抄找落点（规整过的 optimization 在文本层里没有）。
    expect(marks(wrapper, 2).map(textOf)).toEqual(["optimiza-", "tion to"]);

    // 底色：引文同样按原文照抄存，标记照样画得出来。
    await card(wrapper).find('[data-testid="translate-overlay-close"]').trigger("click");
    await selectAndRightClick(wrapper, 9, 25);
    await wrapper.find('[data-testid="ctx-color"]').trigger("click");
    await wrapper.find('[data-testid="hl-yellow"]').trigger("click");
    await flushPromises();
    expect(highlightTable[0]?.textQuote).toBe("optimiza-tion to");
    expect(wrapper.findAll('[data-testid="pdf-page-2"] .textLayer .hl-yellow').map(textOf)).toEqual(
      ["optimiza-", "tion to"],
    );
    expect(layerOf(wrapper, 2).textContent).toBe("We apply optimiza-tion to two tasks.");
  });
});

// ---------- R5-B/B1：全文翻译并排双栏（左原文右译文，同步翻页，分割条可拖） ----------

describe("PdfReader R5-B/B1：并排译文栏", () => {
  /**
   * 三页文档：getTextContent 给带坐标的正文片段（全文提取 / 排版保真要真坐标），
   * streamTextContent 让左栏照常画 pdf.js 文本层（假的 TextLayer 类，内容由用例给）。
   */
  function sideBySideDoc() {
    const pages = Array.from({ length: 3 }, (_, i) => ({
      ...fakePage(i + 1),
      streamTextContent: () => null,
      getTextContent: async () => ({
        items: [
          {
            str: `Page ${i + 1} first paragraph words here.`,
            transform: [10, 0, 0, 10, 108, 700],
            width: 300,
            height: 10,
            hasEOL: true,
          },
          {
            str: "Second paragraph words here.",
            transform: [10, 0, 0, 10, 108, 660],
            width: 300,
            height: 10,
            hasEOL: true,
          },
        ],
      }),
    }));
    return {
      numPages: 3,
      getPage: (n: number) => Promise.resolve(pages[n - 1]!),
      destroy: () => Promise.resolve(),
    };
  }

  async function openTranslate(wrapper: VueWrapper) {
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
  }

  it("打开全文翻译：左=原文页、右=排版保真译文页；译文层只在右栏，右栏不带文本层", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: sideBySideDoc(),
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();

    // 没开译文：没有右栏、没有分割条。
    expect(wrapper.find('[data-testid="translate-pane"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="translate-pane-divider"]').exists()).toBe(false);

    await openTranslate(wrapper);
    // 左右两栏都出来了：右栏是自己的页堆（同样的页码），分割条夹在中间。
    const pane = wrapper.find('[data-testid="translate-pane"]');
    expect(pane.exists()).toBe(true);
    expect(wrapper.find('[data-testid="translate-pane-divider"]').exists()).toBe(true);
    expect(pane.findAll('[data-testid^="pdf-page-"]')).toHaveLength(3);
    // 译文覆盖层挂在右栏的页里（左栏只放备注层）。
    expect(wrapper.findAll('[data-testid^="translate-layer-"]')).toHaveLength(3);
    expect(
      wrapper.findAll('[data-testid="reader-scroll"] [data-testid^="translate-layer-"]'),
    ).toHaveLength(0);
    // 右栏的页不带 pdf.js 文本层（左栏照常有）。
    expect(pane.findAll(".textLayer")).toHaveLength(0);
    expect(wrapper.find('[data-testid="reader-scroll"] .textLayer').exists()).toBe(true);
  });

  it("收起原文（UX1/G1）：译文全宽、分割条没了、左栏藏起来但布局还在，再点恢复比例不丢", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: sideBySideDoc(),
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    localStorage.removeItem("paper-reader.translate-original-collapsed");
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await openTranslate(wrapper);

    const leftStyle = () =>
      (wrapper.find('[data-testid="reader-scroll"]').element as HTMLElement).style.cssText;
    expect(leftStyle()).toContain("flex: 0 0");
    expect(wrapper.find('[data-testid="reader-scroll"]').isVisible()).toBe(true);
    expect(wrapper.find('[data-testid="zoom-in"]').attributes("disabled")).toBeUndefined();

    // 收起：左栏移出文档流、不可见，宽度仍是分割比例（布局不变，滚动位置才有意义）；
    // 分割条不渲染、开关文案翻转；缩放三钮置灰（它们只管原文栏，点了也看不见效果）。
    await wrapper.find('[data-testid="translate-original-toggle"]').trigger("click");
    const collapsedStyle = leftStyle();
    expect(collapsedStyle).toContain("visibility: hidden");
    expect(collapsedStyle).toContain("position: absolute");
    expect(collapsedStyle).toContain("width: 50%");
    expect(collapsedStyle).not.toContain("flex");
    expect(wrapper.find('[data-testid="reader-scroll"]').isVisible()).toBe(false);
    expect(wrapper.find('[data-testid="translate-pane-divider"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="translate-original-toggle"]').text()).toContain("显示原文");
    for (const id of ["zoom-in", "zoom-out", "fit-width"]) {
      expect(wrapper.find(`[data-testid="${id}"]`).attributes("disabled"), id).toBeDefined();
    }
    // 右栏还在（译文全宽）。
    expect(wrapper.find('[data-testid="translate-pane"]').exists()).toBe(true);

    // 记在本地：重新挂载还是收着的。
    wrapper.unmount();
    const second = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await openTranslate(second);
    expect(
      (second.find('[data-testid="reader-scroll"]').element as HTMLElement).style.cssText,
    ).toContain("visibility: hidden");
    expect(second.find('[data-testid="translate-pane-divider"]').exists()).toBe(false);

    // 恢复：比例回到默认一半，左栏可见，分割条与缩放钮回来。
    await second.find('[data-testid="translate-original-toggle"]').trigger("click");
    const restoredStyle = (second.find('[data-testid="reader-scroll"]').element as HTMLElement)
      .style.cssText;
    expect(restoredStyle).toContain("flex: 0 0 50%");
    expect(restoredStyle).not.toContain("visibility: hidden");
    expect(second.find('[data-testid="reader-scroll"]').isVisible()).toBe(true);
    expect(second.find('[data-testid="translate-pane-divider"]').exists()).toBe(true);
    expect(second.find('[data-testid="zoom-in"]').attributes("disabled")).toBeUndefined();
    localStorage.removeItem("paper-reader.translate-original-collapsed");
  });

  it("收起原文时同步照常：译文栏滚到哪，藏着的左栏跟到哪；左栏被跳页带走时右栏也跟", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: sideBySideDoc(),
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([]);
    localStorage.removeItem("paper-reader.translate-original-collapsed");
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await openTranslate(wrapper);
    await wrapper.find('[data-testid="translate-original-toggle"]').trigger("click");

    const left = wrapper.find('[data-testid="reader-scroll"]');
    const right = wrapper.find('[data-testid="translate-pane"]');
    const leftEl = left.element as HTMLElement;
    const rightEl = right.element as HTMLElement;
    // 左栏可滚 1500、右栏可滚 3000（jsdom 里量不到，直接给定）。
    Object.defineProperty(leftEl, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(leftEl, "clientHeight", { value: 500, configurable: true });
    Object.defineProperty(rightEl, "scrollHeight", { value: 3500, configurable: true });
    Object.defineProperty(rightEl, "clientHeight", { value: 500, configurable: true });

    // 读者在译文栏滚到一半：藏着的左栏跟到一半（页码跟踪、进度保存都靠左栏的位置）。
    rightEl.scrollTop = 1500;
    await right.trigger("scroll");
    expect(leftEl.scrollTop).toBe(750);

    // 反方向：工具条跳页 / 上下页走的是左栏，右栏照旧跟着。
    await new Promise((resolve) => setTimeout(resolve, 80));
    leftEl.scrollTop = 300;
    await left.trigger("scroll");
    expect(rightEl.scrollTop).toBe(600);
    localStorage.removeItem("paper-reader.translate-original-collapsed");
  });

  it("同步翻页以左为主：单页模式两栏同页，翻页跟着走", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: sideBySideDoc(),
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await openTranslate(wrapper);

    // 切到一次一页：两栏都只剩当前页（第 1 页）。
    await wrapper.find('[data-testid="mode-toggle"]').trigger("click");
    await nextTick();
    expect(
      wrapper
        .find('[data-testid="reader-scroll"]')
        .findAll('[data-testid^="pdf-page-"]')
        .map((page) => page.attributes("data-page-number")),
    ).toEqual(["1"]);
    expect(
      wrapper
        .find('[data-testid="translate-pane"]')
        .findAll('[data-testid^="pdf-page-"]')
        .map((page) => page.attributes("data-page-number")),
    ).toEqual(["1"]);

    // 翻到第 2 页：右栏跟着翻。
    await wrapper.find('[data-testid="next-page"]').trigger("click");
    await nextTick();
    expect(
      wrapper
        .find('[data-testid="translate-pane"]')
        .findAll('[data-testid^="pdf-page-"]')
        .map((page) => page.attributes("data-page-number")),
    ).toEqual(["2"]);
  });

  it("同步滚动（R6-B/D1 双向）：左滚右跟、右滚左跟，各按比例", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: sideBySideDoc(),
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await openTranslate(wrapper);

    const left = wrapper.find('[data-testid="reader-scroll"]').element as HTMLElement;
    const right = wrapper.find('[data-testid="translate-pane"]').element as HTMLElement;
    // 两栏的页面各自适宽：左栏可滚 1500、右栏可滚 3000（jsdom 里量不到，直接给定）。
    Object.defineProperty(left, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(left, "clientHeight", { value: 500, configurable: true });
    Object.defineProperty(right, "scrollHeight", { value: 3500, configurable: true });
    Object.defineProperty(right, "clientHeight", { value: 500, configurable: true });

    // 左滚一半：右跟到一半。
    left.scrollTop = 750;
    await wrapper.find('[data-testid="reader-scroll"]').trigger("scroll");
    expect(right.scrollTop).toBe(1500);

    // 右栏刚被程序带动，回声窗口（60ms）里读者改滚右栏会被当成回声：等窗口过去再滚。
    await new Promise((resolve) => setTimeout(resolve, 80));
    // 右滚到四分之一：左跟到四分之一（owner 意见 1：原来右栏滚左栏不动）。
    right.scrollTop = 750;
    await wrapper.find('[data-testid="translate-pane"]').trigger("scroll");
    expect(left.scrollTop).toBe(375);
  });

  it("迟到的回声不算读者滚动：右栏被程序带到目标后、晚于时间窗冒出的同值滚动事件不回带左栏（五期 P5B2/D2 真窗口撞到）", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: sideBySideDoc(),
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await openTranslate(wrapper);

    const left = wrapper.find('[data-testid="reader-scroll"]').element as HTMLElement;
    const right = wrapper.find('[data-testid="translate-pane"]').element as HTMLElement;
    Object.defineProperty(left, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(left, "clientHeight", { value: 500, configurable: true });
    Object.defineProperty(right, "scrollHeight", { value: 3500, configurable: true });
    Object.defineProperty(right, "clientHeight", { value: 500, configurable: true });

    // 左栏滚到 750（像跳页途中的平滑滚动）：程序把右栏带到 1500。
    left.scrollTop = 750;
    await wrapper.find('[data-testid="reader-scroll"]').trigger("scroll");
    expect(right.scrollTop).toBe(1500);

    // 80ms 之后（过了 60ms 的回声时间窗）：左栏已经滚到 1200（它这一拍的事件还没处理），
    // 右栏那次赋值带出来的滚动事件这时才冒出来，scrollTop 还是程序给的那个值（1500）。
    // 这是回声，不是读者滚了右栏：不按值认它的话，会按右栏的 1500 把左栏拽回 750。
    await new Promise((resolve) => setTimeout(resolve, 80));
    left.scrollTop = 1200;
    await wrapper.find('[data-testid="translate-pane"]').trigger("scroll");
    expect(right.scrollTop).toBe(1500);
    expect(left.scrollTop).toBe(1200);

    // 读者真的滚了右栏（滚到别的值）：照常联动左栏（按进度 1800/3000 = 0.6 → 900）。
    right.scrollTop = 1800;
    await wrapper.find('[data-testid="translate-pane"]').trigger("scroll");
    expect(left.scrollTop).toBe(900);
  });

  it("同步按页对齐：两栏页高差一倍时（原文收着、译文全宽）同一页的页首对页首", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: sideBySideDoc(),
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await openTranslate(wrapper);

    const leftEl = wrapper.find('[data-testid="reader-scroll"]').element as HTMLElement;
    const rightEl = wrapper.find('[data-testid="translate-pane"]').element as HTMLElement;
    // 左栏页高 385、右栏页高 825（原文收着时译文全宽就是这样），页间距 16 是不随比例缩放的
    // 定值。jsdom 量不到布局，按这份几何直接给定（容器的 rect 保持全 0，滚动原点就是 0）。
    const lay = (container: HTMLElement, pageHeight: number) => {
      const pages = [...container.querySelectorAll<HTMLElement>('[data-testid^="pdf-page-"]')];
      pages.forEach((page, index) => {
        // 页在屏幕上的位置：随滚动往上走（容器自己的 rect 保持全 0）。
        page.getBoundingClientRect = () => {
          const top = 16 + index * (pageHeight + 16) - container.scrollTop;
          return { top, bottom: top + pageHeight, height: pageHeight } as DOMRect;
        };
      });
      Object.defineProperty(container, "scrollHeight", {
        value: 16 + pages.length * (pageHeight + 16),
        configurable: true,
      });
      Object.defineProperty(container, "clientHeight", { value: 500, configurable: true });
    };
    lay(leftEl, 385);
    lay(rightEl, 825);
    // 左栏页首：16 / 417 / 818；右栏页首：16 / 857 / 1698。

    // 左栏摆到第 2 页页首：右栏也在它的第 2 页页首（按进度比例会落到 417/719×2039≈1183，偏 326px）。
    leftEl.scrollTop = 417;
    await wrapper.find('[data-testid="reader-scroll"]').trigger("scroll");
    expect(rightEl.scrollTop).toBe(857);

    await new Promise((resolve) => setTimeout(resolve, 80));
    // 反方向：右栏在第 3 页页首往下半页 → 左栏也在第 3 页页首往下半页（页内按比例：192.5px）。
    rightEl.scrollTop = 1698 + 825 / 2;
    await wrapper.find('[data-testid="translate-pane"]').trigger("scroll");
    expect(leftEl.scrollTop).toBeCloseTo(818 + 385 / 2, 5);
  });

  it("同步不回环：被带动那一侧冒出的滚动事件是回声，不再反向联动；窗口过了才重新联动", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: sideBySideDoc(),
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await openTranslate(wrapper);

    const left = wrapper.find('[data-testid="reader-scroll"]');
    const right = wrapper.find('[data-testid="translate-pane"]');
    const leftEl = left.element as HTMLElement;
    const rightEl = right.element as HTMLElement;
    Object.defineProperty(leftEl, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(leftEl, "clientHeight", { value: 500, configurable: true });
    Object.defineProperty(rightEl, "scrollHeight", { value: 3500, configurable: true });
    Object.defineProperty(rightEl, "clientHeight", { value: 500, configurable: true });

    // 读者在左栏滚到一半：右栏被带到 1500。
    leftEl.scrollTop = 750;
    await left.trigger("scroll");
    expect(rightEl.scrollTop).toBe(1500);
    // 右栏被程序带动后自己冒出的滚动事件（回声）：不能把左栏拉走。
    await right.trigger("scroll");
    expect(leftEl.scrollTop).toBe(750);
    // 回声窗口内右栏又冒一下（长滚动停不干净）：仍然不动左栏。
    await right.trigger("scroll");
    expect(leftEl.scrollTop).toBe(750);

    // 窗口过去（程序赋值之后 60ms）：读者再滚右栏，左栏正常跟。
    await new Promise((resolve) => setTimeout(resolve, 80));
    rightEl.scrollTop = 1500; // 一半。
    await right.trigger("scroll");
    expect(leftEl.scrollTop).toBe(750);
    // 反方向同理：左栏被带动后的回声不动右栏。
    await left.trigger("scroll");
    expect(rightEl.scrollTop).toBe(1500);
  });

  it("分割条可拖：默认一半，两边都夹在 30%", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: sideBySideDoc(),
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await openTranslate(wrapper);

    const leftStyle = () =>
      (wrapper.find('[data-testid="reader-scroll"]').element as HTMLElement).style.flex;
    // 默认 50/50。
    expect(leftStyle()).toBe("0 0 50%");

    // jsdom 里量不到 reader-body 的宽：直接给定（left=0、宽 1000）。
    const body = wrapper.find(".reader-body").element as HTMLElement;
    body.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600 }) as DOMRect;

    const divider = wrapper.find('[data-testid="translate-pane-divider"]');
    await divider.trigger("pointerdown", { pointerId: 1, clientX: 500 });
    expect(divider.classes()).toContain("dragging");
    // 拖到 10%：夹回 30%。
    await divider.trigger("pointermove", { pointerId: 1, clientX: 100 });
    expect(leftStyle()).toBe("0 0 30%");
    // 拖到 90%：夹回 70%。
    await divider.trigger("pointermove", { pointerId: 1, clientX: 900 });
    expect(leftStyle()).toBe("0 0 70%");
    // 松手：回到 55%。
    await divider.trigger("pointerup", { pointerId: 1 });
    expect(divider.classes()).not.toContain("dragging");
    await divider.trigger("pointerdown", { pointerId: 1, clientX: 500 });
    await divider.trigger("pointermove", { pointerId: 1, clientX: 550 });
    expect(leftStyle()).toBe("0 0 55%");
  });
});

// ---------- 表格永远不译、题注翻译（v0.4.5 验收修正 9） ----------

describe("PdfReader：表格不译、题注翻译", () => {
  /** 一页：表题 + 两行数据 + 一行正文。 */
  function tableDoc() {
    return {
      numPages: 1,
      getPage: () =>
        Promise.resolve({
          ...fakePage(1),
          getTextContent: async () => ({
            items: [
              {
                str: "Table 1: Dataset Statistics",
                transform: [10, 0, 0, 10, 54, 740],
                width: 120,
                height: 10,
                hasEOL: true,
              },
              {
                str: "Entities 8,285 52,269 45,055 12,905",
                transform: [10, 0, 0, 10, 100, 716],
                width: 190,
                height: 10,
                hasEOL: true,
              },
              {
                str: "Relations 45 23 103 133",
                transform: [10, 0, 0, 10, 100, 704],
                width: 160,
                height: 10,
                hasEOL: true,
              },
              {
                str: "We use the datasets listed above for all of the following experiments.",
                transform: [10, 0, 0, 10, 54, 690],
                width: 504,
                height: 10,
                hasEOL: true,
              },
            ],
          }),
        }),
      destroy: () => Promise.resolve(),
    };
  }

  const row = (overrides: Partial<Record<string, unknown>> & { segmentIndex: number }) => ({
    paperId: 7,
    sourceText: "",
    translatedText: "这一块的译文。",
    status: "done" as const,
    model: "",
    updatedAt: "",
    ...overrides,
  });

  it("表格行不出块，表题照常译；缓存里的表格译文原样留着，界面上没有「包含表格翻译」开关", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: tableDoc(),
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([
      row({ segmentIndex: 0, sourceText: "Table 1: Dataset Statistics" }),
      row({
        segmentIndex: 1,
        sourceText: "Entities 8,285 52,269 45,055 12,905",
        translatedText: "实体数 8,285 52,269 45,055 12,905",
      }),
      row({
        segmentIndex: 2,
        sourceText: "Relations 45 23 103 133",
        translatedText: "关系数 45 23 103 133",
      }),
      row({
        segmentIndex: 3,
        sourceText: "We use the datasets listed above for all of the following experiments.",
      }),
    ]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();

    const blocks = () =>
      wrapper
        .find('[data-testid="translate-pane"]')
        .findAll(".translate-block")
        .map((block) => block.text());
    // 表题与正文各一块；两行表格数据不出块（原样保留原文）。
    expect(blocks()).toEqual(["这一块的译文。", "这一块的译文。"]);
    // 开关已经移除：工具条上只有「收起原文」这一个复选框样式的钮。
    expect(wrapper.find('[data-testid="translate-tables-toggle"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="translate-original-toggle"]').exists()).toBe(true);
    // 历史已翻译的表格数据不动：段落缓存照旧读出来，只是版面不给它们出块。
    const job = jobOf(paper({}).id);
    expect(job.segments.map((segment) => segment.translatedText)).toEqual([
      "这一块的译文。",
      "实体数 8,285 52,269 45,055 12,905",
      "关系数 45 23 103 133",
      "这一块的译文。",
    ]);
  });

  it("送译的全文：表格段不产生翻译请求，表题照常送译", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: tableDoc(),
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([]);
    const sentTexts: string[] = [];
    mocks.translatePaper.mockImplementation((_paperId: number, fullText: string) => {
      sentTexts.push(fullText);
      // 后端按全文空行切段、逐段发请求：这里回空段落列表即可再触发下一轮。
      return Promise.resolve([]);
    });
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();

    // 点「翻译全文」——送出去的全文里没有表格数据行，这些段不会请求模型；表题照常送译。
    await wrapper.find('[data-testid="translate-start"]').trigger("click");
    await confirmTranslate();
    await flushPromises();
    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0]).toContain("We use the datasets listed above");
    expect(sentTexts[0]).toContain("Table 1: Dataset Statistics");
    expect(sentTexts[0]).not.toContain("Entities 8,285 52,269 45,055 12,905");
    expect(sentTexts[0]).not.toContain("Relations 45 23 103 133");
  });
});

// ---------- R5-B/B3：译文可选文字（选中、复制、右键菜单） ----------

describe("PdfReader R5-B/B3：译文栏里选字", () => {
  const row = (overrides: Partial<Record<string, unknown>> & { segmentIndex: number }) => ({
    paperId: 7,
    sourceText: "",
    translatedText: "这一块的译文。",
    status: "done" as const,
    model: "",
    updatedAt: "",
    ...overrides,
  });

  async function openTranslated(wrapper: VueWrapper) {
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
  }

  it("译文块里选中文字右键：只给「复制 / 问 AI」；复制走剪贴板，问 AI 预填输入框", async () => {
    const page = {
      ...fakePage(1),
      streamTextContent: () => null,
      getTextContent: async () => ({
        items: [
          {
            str: "We apply R-GCNs to two tasks.",
            transform: [10, 0, 0, 10, 108, 700],
            width: 300,
            height: 10,
            hasEOL: true,
          },
        ],
      }),
    };
    mocks.loadPdf.mockImplementation(async () => ({
      doc: {
        numPages: 1,
        getPage: () => Promise.resolve(page),
        destroy: () => Promise.resolve(),
      },
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([
      row({ segmentIndex: 0, sourceText: "We apply R-GCNs to two tasks." }),
    ]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await openTranslated(wrapper);

    // 译文块里的文字可选（user-select），在它上面选一段。
    const block = wrapper.find('[data-testid="translate-pane"] .translate-block');
    expect(block.exists()).toBe(true);
    const selection = realGetSelection()!;
    const range = document.createRange();
    range.selectNodeContents(block.element);
    selection.removeAllRanges();
    selection.addRange(range);

    const contextEvent = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 320,
      clientY: 300,
    });
    wrapper.find('[data-testid="translate-pane"]').element.dispatchEvent(contextEvent);
    await nextTick();
    expect(contextEvent.defaultPrevented).toBe(true);
    const menu = () => wrapper.find('[data-testid="selection-context-menu"]');
    expect(menu().exists()).toBe(true);
    expect(
      menu()
        .findAll(".ctx-item")
        .map((item) => item.text()),
    ).toEqual(["问 AI", "复制"]);

    // 复制：选中的译文写进剪贴板。
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    await menu().find('[data-testid="ctx-copy"]').trigger("click");
    expect(writeText).toHaveBeenCalledWith("这一块的译文。");

    // 问 AI：译文带着页码预填进 AI 栏的输入框。
    selection.removeAllRanges();
    range.selectNodeContents(block.element);
    selection.addRange(range);
    wrapper.find('[data-testid="translate-pane"]').element.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 320,
        clientY: 300,
      }),
    );
    await nextTick();
    await menu().find('[data-testid="ctx-ask"]').trigger("click");
    expect(chat.draft).toContain("这一块的译文。");
    expect(panelOpen.value).toBe(true);
  });

  it("R6-B/D3：锚到原文时菜单是完整的一套；备注浮在译文栏里、存的是原文锚；底色同样落在原文上", async () => {
    // 文本层里有这一段的原文：译文块 → 原文段的锚定找得到落点。
    mocks.textLayerHtml.mockReturnValue("<span>We apply R-GCNs to two tasks.</span>");
    const page = {
      ...fakePage(1),
      streamTextContent: () => null,
      getTextContent: async () => ({
        items: [
          {
            str: "We apply R-GCNs to two tasks.",
            transform: [10, 0, 0, 10, 108, 700],
            width: 300,
            height: 10,
            hasEOL: true,
          },
        ],
      }),
    };
    mocks.loadPdf.mockImplementation(async () => ({
      doc: {
        numPages: 1,
        getPage: () => Promise.resolve(page),
        destroy: () => Promise.resolve(),
      },
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([
      row({ segmentIndex: 0, sourceText: "We apply R-GCNs to two tasks." }),
    ]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await openTranslated(wrapper);

    const pane = wrapper.find('[data-testid="translate-pane"]');
    const block = pane.find(".translate-block");
    expect(block.exists()).toBe(true);
    const selectBlock = () => {
      const selection = realGetSelection()!;
      const range = document.createRange();
      range.selectNodeContents(block.element);
      selection.removeAllRanges();
      selection.addRange(range);
    };
    const rightClick = () => {
      pane.element.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 320,
          clientY: 300,
        }),
      );
      return nextTick();
    };
    const menu = () => wrapper.find('[data-testid="selection-context-menu"]');

    selectBlock();
    await rightClick();
    // 锚到了原文：完整四项（没有翻译 / 解释——译文已是中文）。
    expect(
      menu()
        .findAll(".ctx-item")
        .map((item) => item.text()),
    ).toEqual(["问 AI", "复制", "添加备注", "添加底色"]);

    // 添加备注：浮层开在译文栏里（布局不切换，左栏还亮着）。
    await menu().find('[data-testid="ctx-note"]').trigger("click");
    await nextTick();
    const editorPop = pane.find('[data-testid="note-input-pop"]');
    expect(editorPop.exists()).toBe(true);
    expect(wrapper.find('[data-testid="reader-scroll"]').isVisible()).toBe(true);
    await editorPop.find('[data-testid="note-text"]').setValue("这一段的中文备注。");
    await editorPop.find('[data-testid="note-save"]').trigger("click");
    await flushPromises();
    // 存的是原文锚：这一段原文在原文文本层里的偏移与引文；来源记「译文」（五期 P5B2/D1）。
    expect(annotationMocks.createNote).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        page: 1,
        textStart: 0,
        textEnd: "We apply R-GCNs to two tasks.".length,
        textQuote: "We apply R-GCNs to two tasks.",
        content: "这一段的中文备注。",
        side: "translated",
      }),
    );
    // 原文栏画出了备注高亮；译文块的角标也挂上了。
    expect(wrapper.find('[data-testid="pdf-page-1"] .textLayer .note-hl').exists()).toBe(true);
    await flushPromises();
    expect(pane.find('[data-testid="translate-note-1-0-0"]').exists()).toBe(true);

    // 添加底色：锚到同一段原文。
    selectBlock();
    await rightClick();
    await menu().find('[data-testid="ctx-color"]').trigger("click");
    await nextTick();
    // 色板是菜单旁边的兄弟浮层（不在 .ctx-menu 里）。
    await wrapper.find('[data-testid="hl-blue"]').trigger("click");
    await flushPromises();
    expect(highlightMocks.createHighlight).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        page: 1,
        textStart: 0,
        textEnd: "We apply R-GCNs to two tasks.".length,
        color: "blue",
      }),
    );
    // 原文栏着了色；译文侧整块都被选中 → 整块译文包成行内 mark、染上淡蓝（块本身不再铺底，P5B2/C2）。
    expect(wrapper.find('[data-testid="pdf-page-1"] .textLayer .hl-blue').exists()).toBe(true);
    expect(block.classes().some((name) => name.startsWith("tint-"))).toBe(false);
    const marks = block.findAll("mark.translate-tint");
    expect(marks).toHaveLength(1);
    expect(marks[0]!.text()).toBe("这一块的译文。");
    expect(marks[0]!.classes()).toContain("tint-blue");

    // 选区压到了底色：菜单里多一项「清除底色」，清的是原文上的那一条。
    selectBlock();
    await rightClick();
    expect(
      menu()
        .findAll(".ctx-item")
        .map((item) => item.text()),
    ).toContain("清除底色");
    await menu().find('[data-testid="ctx-clear-highlight"]').trigger("click");
    await flushPromises();
    expect(highlightMocks.deleteHighlight).toHaveBeenCalled();
    expect(wrapper.find('[data-testid="pdf-page-1"] .textLayer .hl-blue').exists()).toBe(false);
  });

  it("R7/F3：多行段落也锚得到原文（文本层里行尾没空格）；备注浮层开在右键的那一块上", async () => {
    // owner 的 Grounding 论文第 2 页的样子：段落两行，文本层是 pdf.js 片段的原样拼接——
    // 上一行行尾没有空格，和下一行粘在一起（"…retain" + "every…"）；段落原文（拼行）中间有空格。
    const first = "Our main contributions are as follows.";
    const line1 =
      "the observed evidence must make the same decision in both worlds. It cannot simultaneously retain";
    const line2 = "every false unsupported trajectory.";
    const paragraph = `${line1} ${line2}`;
    const pageText = `${first}${line1}${line2}`;
    mocks.textLayerHtml.mockReturnValue(
      `<span>${first}</span><br><span>${line1}</span><br><span>${line2}</span>`,
    );
    const page = {
      ...fakePage(1),
      streamTextContent: () => null,
      getTextContent: async () => ({
        items: [
          { str: first, transform: [10, 0, 0, 10, 108, 600], width: 190, height: 10, hasEOL: true },
          { str: line1, transform: [10, 0, 0, 10, 108, 572], width: 396, height: 10, hasEOL: true },
          { str: line2, transform: [10, 0, 0, 10, 108, 560], width: 190, height: 10, hasEOL: true },
        ],
      }),
    };
    mocks.loadPdf.mockImplementation(async () => ({
      doc: {
        numPages: 1,
        getPage: () => Promise.resolve(page),
        destroy: () => Promise.resolve(),
      },
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([
      row({ segmentIndex: 0, sourceText: first, translatedText: "我们的主要贡献如下。" }),
      row({
        segmentIndex: 1,
        sourceText: paragraph,
        translatedText: "观察到的证据必须在两个世界中做出相同的判定。",
      }),
    ]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await openTranslated(wrapper);

    const pane = wrapper.find('[data-testid="translate-pane"]');
    const block = pane.find('.translate-block[data-block="1-1-0"]');
    expect(block.exists()).toBe(true);
    expect(pane.find('.translate-block[data-block="1-0-0"]').exists()).toBe(true);
    // jsdom 没有排版：给两块各报一个页内横坐标，看浮层挂在哪一块上。
    Object.defineProperty(pane.find('.translate-block[data-block="1-0-0"]').element, "offsetLeft", {
      value: 111,
      configurable: true,
    });
    Object.defineProperty(block.element, "offsetLeft", { value: 222, configurable: true });

    const selectBlock = () => {
      const selection = realGetSelection()!;
      const range = document.createRange();
      range.selectNodeContents(block.element);
      selection.removeAllRanges();
      selection.addRange(range);
    };
    const rightClick = () => {
      pane.element.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 320,
          clientY: 300,
        }),
      );
      return nextTick();
    };
    const menu = () => wrapper.find('[data-testid="selection-context-menu"]');

    // 修前：这一块锚不到原文，菜单里只有「问 AI / 复制」。
    selectBlock();
    await rightClick();
    expect(
      menu()
        .findAll(".ctx-item")
        .map((item) => item.text()),
    ).toEqual(["问 AI", "复制", "添加备注", "添加底色"]);

    // 添加备注：浮层在译文栏里，挂在右键的这一块（第二块）上，不是这一页的第一块；
    // 页够宽：左缘对齐块左缘、往右伸（修前左右反了，浮层伸到译文页外面）。
    Object.defineProperty(block.element, "offsetWidth", { value: 120, configurable: true });
    const panePage = pane.find('[data-testid="pdf-page-1"] .page-placeholder').element;
    Object.defineProperty(panePage, "clientWidth", { value: 900, configurable: true });
    await menu().find('[data-testid="ctx-note"]').trigger("click");
    await nextTick();
    const anchor = pane.find('[data-testid="note-editor-anchor"]');
    expect(anchor.exists()).toBe(true);
    expect(anchor.attributes("style")).toContain("left: 222px");
    expect(pane.find('[data-testid="note-input-pop"]').classes()).toContain("is-left");
    await pane.find('[data-testid="note-cancel"]').trigger("click");
    await nextTick();
    // 这一块离译文页右缘不到 320px：右缘对齐块的右缘、往左伸，浮层不出页。
    Object.defineProperty(panePage, "clientWidth", { value: 400, configurable: true });
    selectBlock();
    await rightClick();
    await menu().find('[data-testid="ctx-note"]').trigger("click");
    await nextTick();
    expect(pane.find('[data-testid="note-editor-anchor"]').attributes("style")).toContain(
      "left: 342px",
    );
    expect(pane.find('[data-testid="note-input-pop"]').classes()).toContain("is-right");
    const editorPop = pane.find('[data-testid="note-input-pop"]');
    await editorPop.find('[data-testid="note-text"]').setValue("多行段落的备注。");
    await editorPop.find('[data-testid="note-save"]').trigger("click");
    await flushPromises();
    // 存的锚是文本层里的原样：两行粘在一起，落点盖住整段。
    const start = pageText.indexOf(line1);
    expect(annotationMocks.createNote).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        page: 1,
        textStart: start,
        textEnd: pageText.length,
        textQuote: pageText.slice(start),
        content: "多行段落的备注。",
        side: "translated",
      }),
    );
    // 高亮跨两个文本节点（两行各包一段），合起来是整段。
    const marked = (selector: string) =>
      wrapper
        .findAll(`[data-testid="pdf-page-1"] .textLayer ${selector}`)
        .map((node) => node.text())
        .join("");
    expect(marked(".note-hl")).toBe(`${line1}${line2}`);
    await flushPromises();
    expect(pane.find('[data-testid="translate-note-1-1-0"]').exists()).toBe(true);

    // 添加底色：同样落在这一段原文上。
    selectBlock();
    await rightClick();
    await menu().find('[data-testid="ctx-color"]').trigger("click");
    await nextTick();
    await wrapper.find('[data-testid="hl-yellow"]').trigger("click");
    await flushPromises();
    expect(highlightMocks.createHighlight).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        page: 1,
        textStart: start,
        textEnd: pageText.length,
        color: "yellow",
      }),
    );
    expect(marked(".hl-yellow")).toBe(`${line1}${line2}`);
    // 译文侧整块都被选中：整段译文包成行内 mark，块上不再铺淡底（P5B2/C2）。
    const marks = block.findAll("mark.translate-tint");
    expect(marks).toHaveLength(1);
    expect(marks[0]!.text()).toBe("观察到的证据必须在两个世界中做出相同的判定。");
    expect(marks[0]!.classes()).toContain("tint-yellow");
  });

  /**
   * 一段在页面上占两行、译文是两句的版面（文本层里行尾没空格，同 R7/F3 那一条）。版面把这一段
   * 切成两块（1-1-0、1-1-1），译文按句分给两块；译文里原样保留的词（contributions、unsupported）
   * 是对齐层的锚点，落点可以手推。
   */
  async function openSplitParagraph() {
    const first = "Our main contributions are as follows.";
    const line1 =
      "the observed evidence must make the same decision in both worlds. It cannot simultaneously retain";
    const line2 = "every false unsupported trajectory.";
    const paragraph = `${line1} ${line2}`;
    const pageText = `${first}${line1}${line2}`;
    mocks.textLayerHtml.mockReturnValue(
      `<span>${first}</span><br><span>${line1}</span><br><span>${line2}</span>`,
    );
    const page = {
      ...fakePage(1),
      streamTextContent: () => null,
      getTextContent: async () => ({
        items: [
          { str: first, transform: [10, 0, 0, 10, 108, 600], width: 190, height: 10, hasEOL: true },
          { str: line1, transform: [10, 0, 0, 10, 108, 572], width: 396, height: 10, hasEOL: true },
          { str: line2, transform: [10, 0, 0, 10, 108, 560], width: 190, height: 10, hasEOL: true },
        ],
      }),
    };
    mocks.loadPdf.mockImplementation(async () => ({
      doc: {
        numPages: 1,
        getPage: () => Promise.resolve(page),
        destroy: () => Promise.resolve(),
      },
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([
      row({
        segmentIndex: 0,
        sourceText: first,
        translatedText: "我们的主要 contributions 如下。",
      }),
      row({
        segmentIndex: 1,
        sourceText: paragraph,
        translatedText:
          "观察到的 evidence 必须在两个世界中做出相同的判定。它无法同时保留每一条虚假的 unsupported 轨迹。",
      }),
    ]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await openTranslated(wrapper);

    const pane = wrapper.find('[data-testid="translate-pane"]');
    const upper = pane.find('.translate-block[data-block="1-0-0"]');
    const middle = pane.find('.translate-block[data-block="1-1-0"]');
    const lower = pane.find('.translate-block[data-block="1-1-1"]');
    expect([upper.text(), middle.text(), lower.text()]).toEqual([
      "我们的主要 contributions 如下。",
      "观察到的 evidence 必须在两个世界中做出相同的判定。",
      "它无法同时保留每一条虚假的 unsupported 轨迹。",
    ]);
    /** 从 `head` 块里的 `headNeedle` 选到 `tail` 块里的 `tailNeedle` 为止；返回选中的文字。 */
    const select = (
      head: BaseWrapper<Element>,
      headNeedle: string,
      tail: BaseWrapper<Element>,
      tailNeedle: string,
    ) => {
      const nodeOf = (block: BaseWrapper<Element>, needle: string): Node => {
        const walker = document.createTreeWalker(block.element, NodeFilter.SHOW_TEXT);
        for (let current = walker.nextNode(); current; current = walker.nextNode()) {
          if ((current.textContent ?? "").includes(needle)) {
            return current;
          }
        }
        throw new Error(`块里找不到：${needle}`);
      };
      const headNode = nodeOf(head, headNeedle);
      const tailNode = nodeOf(tail, tailNeedle);
      const range = document.createRange();
      range.setStart(headNode, (headNode.textContent ?? "").indexOf(headNeedle));
      range.setEnd(tailNode, (tailNode.textContent ?? "").indexOf(tailNeedle) + tailNeedle.length);
      const selection = realGetSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return selection.toString();
    };
    /** 在译文栏里右键，返回弹出来的菜单。 */
    const rightClick = async () => {
      pane.element.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 320,
          clientY: 300,
        }),
      );
      await nextTick();
      return wrapper.find('[data-testid="selection-context-menu"]');
    };
    /** 右键 → 添加底色 → 色板里点 `color`；返回这时菜单里的项。 */
    const addColor = async (color: string) => {
      const menu = await rightClick();
      const items = menu.findAll(".ctx-item").map((item) => item.text());
      await menu.find('[data-testid="ctx-color"]').trigger("click");
      await nextTick();
      await wrapper.find(`[data-testid="hl-${color}"]`).trigger("click");
      await flushPromises();
      return items;
    };
    /** 右键 → 清除底色（选区压着的那几条）。 */
    const clearTints = async () => {
      const menu = await rightClick();
      await menu.find('[data-testid="ctx-clear-highlight"]').trigger("click");
      await flushPromises();
    };
    /** 原文栏里染了 `color` 的文字。 */
    const marked = (color: string) =>
      wrapper
        .findAll(`[data-testid="pdf-page-1"] .textLayer .hl-${color}`)
        .map((node) => node.text())
        .join("");
    /** 译文块里带 `color` 底色的文字（不给颜色就是全部带底的）。 */
    const tinted = (block: BaseWrapper<Element>, color = "") =>
      block
        .findAll(`mark.translate-tint${color ? `.tint-${color}` : ""}`)
        .map((mark) => mark.text())
        .join("");
    return { pageText, line1, upper, middle, lower, select, addColor, clearTints, marked, tinted };
  }

  it("选区跨译文块（P5B2/C2）：各块各映各的，合成原文上的一个范围；每一块里只染选中的那一段", async () => {
    const { pageText, line1, upper, middle, lower, select, addColor, marked, tinted } =
      await openSplitParagraph();
    // 从第一块中间的「contributions」选起，整块穿过第二块，到第三块中间的「unsupported」为止。
    const headNeedle = "contributions 如下。";
    const tailNeedle = "它无法同时保留每一条虚假的 unsupported";
    expect(select(upper, headNeedle, lower, tailNeedle)).toBe(
      `${headNeedle}${middle.text()}${tailNeedle}`,
    );
    // 选区不落在同一块里也锚得到原文：完整四项（只有单块选区能锚的那一版里是「问 AI / 复制」）。
    expect(await addColor("pink")).toEqual(["问 AI", "复制", "添加备注", "添加底色"]);

    // 原文侧：三块各按锚点映（contributions ↔ contributions、unsupported ↔ unsupported），
    // 合成从第一句的「contributions」到第三块里的「unsupported」为止的一个范围，中间一整段算进来。
    const expectedQuote = `contributions are as follows.${line1}every false unsupported`;
    const expectedStart = pageText.indexOf("contributions are as follows.");
    expect(expectedStart).toBeGreaterThan(0);
    expect(pageText.indexOf(expectedQuote)).toBe(expectedStart);
    expect(highlightMocks.createHighlight).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        page: 1,
        textStart: expectedStart,
        textEnd: expectedStart + expectedQuote.length,
        textQuote: expectedQuote,
        color: "pink",
      }),
    );
    expect(marked("pink")).toBe(expectedQuote);
    // 译文侧：每一块里只有选中的那一段带底（中间一块整块被选中）。
    expect(tinted(upper)).toBe(headNeedle);
    expect(tinted(middle)).toBe(middle.text());
    expect(tinted(lower)).toBe(tailNeedle);
  });

  it("同一段被切成两块（P5B2/C2）：一块里的选区只对位自己那一截译文对应的原文，不是整段的开头", async () => {
    const { pageText, line1, middle, lower, select, addColor, clearTints, marked, tinted } =
      await openSplitParagraph();
    const menuItems = ["问 AI", "复制", "添加备注", "添加底色"];

    // 只选前一块（整块）：落在第一句上（不是整段）；末一块一个字也不染。
    expect(select(middle, middle.text(), middle, middle.text())).toBe(middle.text());
    expect(await addColor("pink")).toEqual(menuItems);
    const firstSentence = line1.slice(0, line1.indexOf(" It cannot"));
    expect(firstSentence).toBe("the observed evidence must make the same decision in both worlds.");
    expect(highlightMocks.createHighlight).toHaveBeenLastCalledWith(
      7,
      expect.objectContaining({
        page: 1,
        textStart: pageText.indexOf(firstSentence),
        textEnd: pageText.indexOf(firstSentence) + firstSentence.length,
        textQuote: firstSentence,
        color: "pink",
      }),
    );
    expect(marked("pink")).toBe(firstSentence);
    expect(tinted(middle)).toBe(middle.text());
    expect(tinted(lower)).toBe("");
    // 清掉粉底：下一幕不叠色（叠了色，另一块上多染的一个字会被盖住看不见）。
    expect(select(middle, middle.text(), middle, middle.text())).toBe(middle.text());
    await clearTints();
    expect(marked("pink")).toBe("");
    expect(tinted(middle)).toBe("");

    // 只在末一块里选：从块首选到锚点 unsupported 之前。两块的原文是同一段——按整段对位会落到第一句上。
    const needle = "它无法同时保留每一条虚假的";
    expect(select(lower, needle, lower, needle)).toBe(needle);
    expect(await addColor("green")).toEqual(menuItems);
    // 原文落点是文本层的原样：断行处没有空格（"retain" 与 "every" 粘在一起）。
    const expected = "It cannot simultaneously retainevery false";
    expect(pageText.indexOf(expected)).toBeGreaterThan(0);
    expect(highlightMocks.createHighlight).toHaveBeenLastCalledWith(
      7,
      expect.objectContaining({
        page: 1,
        textStart: pageText.indexOf(expected),
        textEnd: pageText.indexOf(expected) + expected.length,
        textQuote: expected,
        color: "green",
      }),
    );
    expect(marked("green")).toBe(expected);
    // 译文侧：末一块里只有选中的那一截带绿底；同一段的前一块一个字也不染。
    expect(tinted(lower, "green")).toBe(needle);
    expect(tinted(lower)).toBe(needle);
    expect(tinted(middle)).toBe("");
  });

  it("选 10 个字只落对应原文范围（P5B2/C2）：原文侧画子范围、译文侧只染那 10 个字；选区在公式后面也不偏", async () => {
    const source = "We apply R-GCNs to two real datasets.";
    mocks.textLayerHtml.mockReturnValue(`<span>${source}</span>`);
    const page = {
      ...fakePage(1),
      streamTextContent: () => null,
      getTextContent: async () => ({
        items: [
          {
            str: source,
            transform: [10, 0, 0, 10, 108, 700],
            width: 300,
            height: 10,
            hasEOL: true,
          },
        ],
      }),
    };
    mocks.loadPdf.mockImplementation(async () => ({
      doc: {
        numPages: 1,
        getPage: () => Promise.resolve(page),
        destroy: () => Promise.resolve(),
      },
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue([
      row({
        segmentIndex: 0,
        sourceText: source,
        translatedText: "我们把 $x$ 个 R-GCNs 应用于真实数据集上的两项任务。",
      }),
    ]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await openTranslated(wrapper);

    const pane = wrapper.find('[data-testid="translate-pane"]');
    const block = pane.find(".translate-block");
    expect(block.exists()).toBe(true);
    // 译文里的行内公式排成一个 .math 片段（记号存在 data-tex 里），正文文字在它前后的文字节点里。
    expect(block.find(".math").attributes("data-tex")).toBe("x");
    // 在译文块的正文文字节点里选中锚点 R-GCNs 后面的 10 个字（公式片段在它们前面）。
    const needle = "应用于真实数据集上的";
    expect([...needle].length).toBe(10);
    // 底色画上之后块里的文字节点会按 mark 切开重排：每次都现找那一段文字所在的节点。
    const findNeedle = (): [Node, number] => {
      const walker = document.createTreeWalker(block.element, NodeFilter.SHOW_TEXT);
      for (let current = walker.nextNode(); current; current = walker.nextNode()) {
        if (current.parentElement?.closest(".math")) continue;
        const found = current.textContent?.indexOf(needle) ?? -1;
        if (found >= 0) {
          return [current, found];
        }
      }
      throw new Error(`译文块里找不到：${needle}`);
    };
    const selection = realGetSelection()!;
    const selectNeedle = () => {
      const [node, at] = findNeedle();
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + needle.length);
      selection.removeAllRanges();
      selection.addRange(range);
    };
    const rightClick = () => {
      pane.element.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 320,
          clientY: 300,
        }),
      );
      return nextTick();
    };
    const menu = () => wrapper.find('[data-testid="selection-context-menu"]');

    selectNeedle();
    expect(selection.toString()).toBe(needle);
    await rightClick();
    await menu().find('[data-testid="ctx-color"]').trigger("click");
    await nextTick();
    await wrapper.find('[data-testid="hl-blue"]').trigger("click");
    await flushPromises();

    // 原文侧落的是对应的一截原文（子范围，不是整块原文）：在 R-GCNs 后面、不到段尾。
    const input = (
      highlightMocks.createHighlight.mock.calls[0] as [
        number,
        { textStart: number; textEnd: number; textQuote: string; color: string },
      ]
    )[1];
    const anchorEnd = source.indexOf("R-GCNs") + "R-GCNs".length;
    expect(input.color).toBe("blue");
    // 选区紧跟在锚点 R-GCNs 后面，公式在它前面隔着一段正文：公式按 `$…$` 记号的长度计，选区在译文里
    // 的偏移没有被它带偏——落点从原文 R-GCNs 后面那个词起。再往后没有共同锚点，按比例：锚点之后的
    // 译文是 15 个字（应用于真实数据集上的两项任务。），选区占前 10 个；原文锚点之后是 18 个非空白字符
    // （to two real datasets.），对应前 12 个字符（手推：to two real dat）。
    const expected = "to two real dat";
    expect(input.textStart).toBe(source.indexOf(expected));
    expect(input.textEnd).toBe(source.indexOf(expected) + expected.length);
    expect(anchorEnd).toBeLessThan(input.textStart);
    expect(input.textEnd).toBeLessThan(source.length);
    expect(input.textEnd).toBeGreaterThan(input.textStart);
    expect(input.textQuote).toBe(source.slice(input.textStart, input.textEnd));
    expect(input.textQuote).toBe(expected);
    // 原文栏画的是这一截（不是整段）。
    const hl = wrapper
      .findAll('[data-testid="pdf-page-1"] .textLayer .hl-blue')
      .map((el) => el.text())
      .join("");
    expect(hl).toBe(input.textQuote);
    expect(hl.length).toBeLessThan(source.length);
    // 译文侧：只有选中的那 10 个字包成 mark（不是整块淡底）。
    const marks = block.findAll("mark.translate-tint");
    expect(marks.map((el) => el.text())).toEqual([needle]);
    expect(marks[0]!.classes()).toContain("tint-blue");
    expect(block.classes().some((name) => name.startsWith("tint-"))).toBe(false);

    // 选区压着底色：菜单多「清除底色」；清掉后译文侧的 mark 消失、文字还原。
    selectNeedle();
    await rightClick();
    expect(
      menu()
        .findAll(".ctx-item")
        .map((item) => item.text()),
    ).toContain("清除底色");
    await menu().find('[data-testid="ctx-clear-highlight"]').trigger("click");
    await flushPromises();
    expect(block.findAll("mark.translate-tint")).toHaveLength(0);
    // 文字还原：公式后面那段正文又是一个完整的文字节点（没有被 mark 切开过）。
    const translated = "我们把 $x$ 个 R-GCNs 应用于真实数据集上的两项任务。";
    expect(findNeedle()[0].textContent).toBe(translated.slice(translated.indexOf("$x$") + 3));
  });

  /**
   * 来回一趟（P5B2/C2）：译文里枚举所有 10 字选区，每一段映到原文（落库的底色）再映回译文
   * （译文块上的行内底色），都只能盖回这 10 个字。文本层是 pdf.js 片段的原样拼接，与拼行后的
   * 段落原文长度不一样（行尾连字符还在 / 行与行之间没有空格），折算不能靠比例。
   */
  async function expectRoundTrip(lines: string[], translation: string) {
    mocks.textLayerHtml.mockReturnValue(lines.map((line) => `<span>${line}</span>`).join("<br>"));
    const page = {
      ...fakePage(1),
      streamTextContent: () => null,
      getTextContent: async () => ({
        items: lines.map((line, index) => ({
          str: line,
          transform: [10, 0, 0, 10, 108, 600 - index * 12],
          width: 396,
          height: 10,
          hasEOL: true,
        })),
      }),
    };
    mocks.loadPdf.mockImplementation(async () => ({
      doc: {
        numPages: 1,
        getPage: () => Promise.resolve(page),
        destroy: () => Promise.resolve(),
      },
      destroy: () => Promise.resolve(),
    }));
    // 段落原文 = 各行拼行：行尾「字母-」+ 下一行小写起头就去掉连字符，其余补一个空格。
    const source = lines.reduce((joined, line) => {
      if (joined === "") {
        return line;
      }
      return /[A-Za-z]-$/u.test(joined) && /^[a-z]/u.test(line)
        ? `${joined.slice(0, -1)}${line}`
        : `${joined} ${line}`;
    }, "");
    mocks.getPaperTranslation.mockResolvedValue([
      row({ segmentIndex: 0, sourceText: source, translatedText: translation }),
    ]);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    await openTranslated(wrapper);

    const pane = wrapper.find('[data-testid="translate-pane"]');
    const block = pane.find(".translate-block");
    expect(block.exists()).toBe(true);
    expect(block.text()).toBe(translation);
    const selection = realGetSelection()!;
    const menu = () => wrapper.find('[data-testid="selection-context-menu"]');
    /** 译文里第 `offset` 个字所在的文字节点与节点内偏移（底色会把文字节点切开，按字数现找）。 */
    const pointAt = (offset: number): [Node, number] => {
      const walker = document.createTreeWalker(block.element, NodeFilter.SHOW_TEXT);
      let consumed = 0;
      for (let current = walker.nextNode(); current; current = walker.nextNode()) {
        const length = (current.textContent ?? "").length;
        if (offset <= consumed + length) {
          return [current, offset - consumed];
        }
        consumed += length;
      }
      throw new Error(`偏移超出译文块：${offset}`);
    };
    const failures: string[] = [];
    for (let at = 0; at + 10 <= translation.length; at += 1) {
      const needle = translation.slice(at, at + 10);
      const range = document.createRange();
      const [startNode, startOffset] = pointAt(at);
      const [endNode, endOffset] = pointAt(at + 10);
      range.setStart(startNode, startOffset);
      range.setEnd(endNode, endOffset);
      selection.removeAllRanges();
      selection.addRange(range);
      pane.element.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 320,
          clientY: 300,
        }),
      );
      await nextTick();
      await menu().find('[data-testid="ctx-color"]').trigger("click");
      await nextTick();
      await wrapper.find('[data-testid="hl-green"]').trigger("click");
      await flushPromises();
      const tinted = block
        .findAll("mark.translate-tint")
        .map((mark) => mark.text())
        .join("");
      // 原文侧画出来的是段落原文里的一截（不是空、也不是整段）。
      const marked = wrapper
        .findAll('[data-testid="pdf-page-1"] .textLayer .hl-green')
        .map((mark) => mark.text())
        .join("");
      if (tinted !== needle || marked === "" || marked.length >= source.length) {
        failures.push(`选「${needle}」→ 原文「${marked}」→ 译文「${tinted}」`);
      }
      // 清掉这一条，下一段从干净的块开始。
      highlightTable = [];
      highlightStore.byPaper = {};
      await flushPromises();
    }
    expect(failures).toEqual([]);
  }

  it("来回一趟落回原选区：两行的段落，行尾断词（文本层里连字符还在）", async () => {
    await expectRoundTrip(
      [
        "We reduce hallucination by supply-",
        "ing external context and keep the rest of this sentence long enough to tell.",
      ],
      "我们通过提供外部上下文来减少幻觉，并保持这句话的其余部分足够长以便分辨。",
    );
  });

  it("来回一趟落回原选区：五行都排满的段落（文本层里行与行之间没有空格，比段落原文短）", async () => {
    await expectRoundTrip(
      [
        "We reduce hallucination by supplying",
        "external context in claim verification",
        "and keep the rest of this long running",
        "sentence going so that the mapping of",
        "every selected window has room to show.",
      ],
      "我们通过提供外部上下文来减少声明验证中的幻觉，并让这句话余下的部分足够长，以便每一段选区都看得出对应关系。",
    );
  });
});

// ── 知识跳转的落点（五期第 3 批 E 线 P5B3/E2；五期 UX2/A 重做底色定位）────────────
describe("PdfReader 知识跳转的落点（P5B3/E2、UX2/A）", () => {
  /** 第 2 页有文本层也有文字内容（版面里有一块 "We apply R-GCNs to two tasks."），其余页是空壳。 */
  function landingDoc() {
    return {
      numPages: 3,
      getPage: (n: number) =>
        Promise.resolve(
          n === 2
            ? { ...textPage(2, ["We apply R-GCNs to two tasks."]), streamTextContent: () => null }
            : fakePage(n),
        ),
      destroy: () => Promise.resolve(),
    };
  }

  /** 打开一篇（挂在文档上：文本层要 isConnected 才算现挂着的），等页级缓存那趟跑完（版面建好）。 */
  async function openForLanding(layerHtml: string = LAYER_HTML) {
    mocks.textLayerHtml.mockReturnValue(layerHtml);
    mocks.loadPdf.mockImplementation(async () => ({
      doc: landingDoc(),
      destroy: () => Promise.resolve(),
    }));
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    for (let round = 0; round < 40 && mocks.savePageTexts.mock.calls.length === 0; round += 1) {
      await flushPromises();
    }
    expect(mocks.savePageTexts).toHaveBeenCalled();
    return wrapper;
  }

  /** jsdom 没有 scrollIntoView：记下「滚的是哪个元素、用什么参数」。 */
  function trackScroll() {
    const scrolled: Element[] = [];
    const options: unknown[] = [];
    (Element.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView = function (
      this: Element,
      option?: unknown,
    ) {
      scrolled.push(this);
      options.push(option);
    };
    return { scrolled, options };
  }

  const pageOf = (wrapper: VueWrapper, page: number) =>
    wrapper.find(`[data-testid="pdf-page-${page}"]`).element;

  /** 把挂起的微任务放完（知识跳转从总线到滚动之间只隔微任务，不隔计时器）。 */
  async function flushMicrotasks() {
    for (let round = 0; round < 40; round += 1) {
      await Promise.resolve();
    }
  }

  /** 等真实时间过去（挂载那一段要用真计时器：flushPromises 自己靠计时器）。 */
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /** 给文字范围一个固定的框（jsdom 不排版）：hit 档的底色按它量。 */
  const HIT_BOX = {
    left: 200,
    top: 300,
    right: 260,
    bottom: 314,
    width: 60,
    height: 14,
  } as DOMRect;
  function mockRangeBox(box: DOMRect) {
    (Range.prototype as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect =
      () => box;
  }
  function unmockRangeBox() {
    delete (Range.prototype as unknown as { getBoundingClientRect?: unknown })
      .getBoundingClientRect;
  }

  const landingLayer = (wrapper: VueWrapper, page = 2) =>
    wrapper.find(`[data-testid="pdf-page-${page}"] [data-testid="kg-landing"]`);
  const frames = (wrapper: VueWrapper) => wrapper.findAll('[data-testid="kg-frame"]');
  const tints = (wrapper: VueWrapper) => wrapper.findAll('[data-testid="kg-tint"]');
  const tagOf = (wrapper: VueWrapper) =>
    wrapper.find('[data-testid="kg-frame-tag"]').exists()
      ? wrapper.find('[data-testid="kg-frame-tag"]').text()
      : "";

  afterEach(() => {
    unmockRangeBox();
    delete (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it("文本层里找到命中：先把命中滚到视口中间，停稳了才亮（蓝框 + 一行一个底色）；一直留着，Esc 才收", async () => {
    const wrapper = await openForLanding();
    const scroll = trackScroll();
    mockRangeBox(HIT_BOX);
    try {
      vi.useFakeTimers();
      requestKnowledgeJump(7, 2, "R-GCNs");
      // 接下了就从总线上摘掉（换篇后阅读器重新挂载时不重放）。
      await flushMicrotasks();
      expect(knowledgeJump.value).toBeNull();

      // 隐形的滚动目标先摆好：滚的是它，滚到视口中间；这时框和底色都在，但整层没亮。
      expect(scroll.scrolled).toHaveLength(1);
      expect((scroll.scrolled[0] as HTMLElement | undefined)?.dataset.testid).toBe("kg-probe");
      expect(scroll.scrolled[0]?.closest(".pdf-page")).toBe(pageOf(wrapper, 2));
      expect(scroll.options[0]).toEqual({ block: "center", behavior: "smooth" });
      expect(landingLayer(wrapper).exists()).toBe(true);
      expect(landingLayer(wrapper).classes()).not.toContain("is-shown");
      expect(landingLayer(wrapper).attributes("data-tier")).toBe("hit");
      // 底色按命中的文字范围量（这里是 jsdom 给的固定框）：页内像素。
      expect(tints(wrapper).length).toBe(1);
      expect((tints(wrapper)[0]!.element as HTMLElement).style.left).toBe("200px");
      // 蓝框取自排版保真的版面（这一页那一块的矩形 + 内边距），与底色在同一个页盒里。
      expect(frames(wrapper)).toHaveLength(1);
      const frame = frames(wrapper)[0]!.element as HTMLElement;
      expect(frame.parentElement).toBe(landingLayer(wrapper).element);
      expect(tagOf(wrapper)).toBe("");

      // 滚动停稳（至少等 180ms）：亮起来。
      await vi.advanceTimersByTimeAsync(240);
      expect(landingLayer(wrapper).classes()).toContain("is-shown");
      // 只滚了一次：框跟着底色走，不再滚第二回。
      expect(scroll.scrolled).toHaveLength(1);

      // 一直留着：3 秒后还在（不再闪一下就收）。
      await vi.advanceTimersByTimeAsync(3000);
      expect(landingLayer(wrapper).exists()).toBe(true);
      expect(landingLayer(wrapper).classes()).toContain("is-shown");

      // Esc：收掉。
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      await nextTick();
      expect(landingLayer(wrapper).exists()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("点正文空白收掉；点在字上（文本层的片段）不算空白，不收", async () => {
    const wrapper = await openForLanding();
    trackScroll();
    try {
      vi.useFakeTimers();
      requestKnowledgeJump(7, 2, "R-GCNs");
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(240);
      expect(landingLayer(wrapper).classes()).toContain("is-shown");

      // 点在滚动区自己的底上：空白，收。
      await wrapper.find('[data-testid="reader-scroll"]').trigger("click");
      expect(landingLayer(wrapper).exists()).toBe(false);

      // 再落一次；点在文本层的字上：不是空白，不收。
      requestKnowledgeJump(7, 2, "tasks");
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(240);
      expect(landingLayer(wrapper).classes()).toContain("is-shown");
      await wrapper.find('[data-testid="pdf-page-2"] .textLayer span').trigger("click");
      expect(landingLayer(wrapper).exists()).toBe(true);
      expect(landingLayer(wrapper).classes()).toContain("is-shown");
    } finally {
      vi.useRealTimers();
    }
  });

  it("文本层里没有、缓存页文本里认出了段：只画蓝框，标「定位到段」，没有底色", async () => {
    const wrapper = await openForLanding("<span>nothing to see here</span>");
    const scroll = trackScroll();
    try {
      vi.useFakeTimers();
      requestKnowledgeJump(7, 2, "R-GCNs");
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(240);
      const layer = landingLayer(wrapper);
      expect(layer.exists()).toBe(true);
      expect(layer.attributes("data-tier")).toBe("paragraph");
      expect(layer.classes()).toContain("is-shown");
      expect(frames(wrapper)).toHaveLength(1);
      expect(tints(wrapper)).toHaveLength(0);
      expect(tagOf(wrapper)).toBe("定位到段");
      // 滚的是框（段落块）本身，滚到视口中间。
      expect((scroll.scrolled[0] as HTMLElement | undefined)?.dataset.testid).toBe("kg-probe");
      expect(scroll.options[0]).toEqual({ block: "center", behavior: "smooth" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("只知道页（没给文字 / 这一页上找不到）：框页首块、标「定位到页」，页顶滚到视口顶", async () => {
    const wrapper = await openForLanding();
    const scroll = trackScroll();
    try {
      vi.useFakeTimers();
      requestKnowledgeJump(7, 2, "");
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(240);
      expect(scroll.scrolled[0]).toBe(pageOf(wrapper, 2));
      expect(scroll.options[0]).toEqual({ block: "start", behavior: "smooth" });
      expect(landingLayer(wrapper).attributes("data-tier")).toBe("page");
      expect(tagOf(wrapper)).toBe("定位到页");
      expect(tints(wrapper)).toHaveLength(0);
      expect(frames(wrapper)).toHaveLength(1);
      // 给了文字、但这一页上哪里都没有：一样只剩页。
      requestKnowledgeJump(7, 2, "zzz-not-on-this-page");
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(240);
      expect(landingLayer(wrapper).attributes("data-tier")).toBe("page");
      expect(tagOf(wrapper)).toBe("定位到页");
    } finally {
      vi.useRealTimers();
    }
  });

  it("要点 / 数据 / 结果的原文只是段头（scope paragraph）：盖不住整段就只画框、标「定位到段」；整段都在才染底色", async () => {
    const wrapper = await openForLanding();
    trackScroll();
    mockRangeBox(HIT_BOX);
    try {
      vi.useFakeTimers();
      // 版面里那一块是 "We apply R-GCNs to two tasks."：段头 "R-GCNs" 盖不住它，不拿段头
      // 冒充要点说的那一句（v0.4.5 验收第 3 条）。
      requestKnowledgeJump(7, 2, "R-GCNs", "paragraph");
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(240);
      expect(landingLayer(wrapper).attributes("data-tier")).toBe("paragraph");
      expect(landingLayer(wrapper).classes()).toContain("is-shown");
      expect(tagOf(wrapper)).toBe("定位到段");
      expect(frames(wrapper)).toHaveLength(1);
      expect(tints(wrapper)).toHaveLength(0);
      // 整段都在：照旧 hit，底色一行一个。
      requestKnowledgeJump(7, 2, "We apply R-GCNs to two tasks.", "paragraph");
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(240);
      expect(landingLayer(wrapper).attributes("data-tier")).toBe("hit");
      expect(tagOf(wrapper)).toBe("");
      expect(tints(wrapper).length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("那一页连版面块都没有（空壳页）：只翻页，什么都不画，提示「未找到出处」", async () => {
    const wrapper = await openForLanding();
    const scroll = trackScroll();
    try {
      vi.useFakeTimers();
      // 第 3 页是空壳页（没有文本层、没有版面块）：跳过去只翻页（页顶滚到视口顶）。
      requestKnowledgeJump(7, 3, "R-GCNs");
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(8000);
      expect(scroll.scrolled[0]).toBe(pageOf(wrapper, 3));
      expect(scroll.options[0]).toEqual({ block: "start", behavior: "smooth" });
      expect(wrapper.find('[data-testid="page-indicator"]').text()).toBe("3 / 3");
      expect(wrapper.find('[data-testid="kg-landing"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="landing-notice"]').text()).toBe("未找到出处");
      // 提示几秒后自己收。
      await vi.advanceTimersByTimeAsync(3500);
      expect(wrapper.find('[data-testid="landing-notice"]').exists()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("连点不叠框：新的一跳刚开始旧高亮就没了；停稳后整份文档里只有一层、一个框", async () => {
    const wrapper = await openForLanding();
    trackScroll();
    mockRangeBox(HIT_BOX);
    try {
      vi.useFakeTimers();
      requestKnowledgeJump(7, 2, "R-GCNs");
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(240);
      expect(landingLayer(wrapper).classes()).toContain("is-shown");

      requestKnowledgeJump(7, 2, "tasks");
      await flushMicrotasks();
      // 旧高亮立刻清：新的一跳还没停稳，整层不亮。
      expect(landingLayer(wrapper).classes()).not.toContain("is-shown");
      await vi.advanceTimersByTimeAsync(240);
      expect(document.querySelectorAll('[data-testid="kg-landing"]')).toHaveLength(1);
      expect(frames(wrapper)).toHaveLength(1);
      expect(landingLayer(wrapper).classes()).toContain("is-shown");
      // 底色是这一次的命中（"tasks"）。
      expect(tints(wrapper).length).toBeGreaterThanOrEqual(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("缩放后：旧文本层上的落点先收，新的一层画好再按它重量（不存像素坐标）", async () => {
    const wrapper = await openForLanding();
    trackScroll();
    mockRangeBox(HIT_BOX);
    try {
      requestKnowledgeJump(7, 2, "R-GCNs");
      await flushMicrotasks();
      await wait(400);
      expect(landingLayer(wrapper).classes()).toContain("is-shown");
      const before = (frames(wrapper)[0]!.element as HTMLElement).style.cssText;

      // 缩放：页面按新比例重排，旧层上的落点先收。
      await wrapper.find('[data-testid="zoom-in"]').trigger("click");
      await nextTick();
      expect(landingLayer(wrapper).exists()).toBe(false);

      // 新的文本层画好（PdfPage 重画后报 textlayer）：按它重量，框的位置按新比例算过。
      await flushPromises();
      await wait(200);
      expect(landingLayer(wrapper).exists()).toBe(true);
      expect(landingLayer(wrapper).classes()).toContain("is-shown");
      expect(landingLayer(wrapper).attributes("data-tier")).toBe("hit");
      expect(tints(wrapper).length).toBe(1);
      expect((frames(wrapper)[0]!.element as HTMLElement).style.cssText).not.toBe(before);
    } finally {
      // 还原成手动缩放之前的比例无所谓：用例之间各自挂载。
    }
  });

  it("请求先于阅读器发出（从科研大脑跳到另一篇）：阅读器挂载那一刻接住，不丢也不重放", async () => {
    const scroll = trackScroll();
    // 这一条用真实计时器（挂载那一段里 flushPromises 自己靠计时器）。
    const landed = () =>
      scroll.scrolled.filter((el) => (el as HTMLElement).dataset.testid === "kg-probe");
    try {
      // 换篇时 App 先发请求、再挂阅读器：请求在总线上等着。
      knowledgeJump.value = { paperId: 7, page: 2, text: "R-GCNs", nonce: 41 };
      mocks.textLayerHtml.mockReturnValue(LAYER_HTML);
      mocks.loadPdf.mockImplementation(async () => ({
        doc: landingDoc(),
        destroy: () => Promise.resolve(),
      }));
      const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
      await flushPromises();
      // 挂载那一刻就接下了（不等「变化」）：总线上的请求已摘掉。
      expect(knowledgeJump.value).toBeNull();
      await wait(500);
      expect(landed()).toHaveLength(1);
      expect(landed()[0]?.closest(".pdf-page")).toBe(pageOf(wrapper, 2));
      expect(wrapper.find('[data-testid="kg-frame"]').exists()).toBe(true);
      wrapper.unmount();

      // 收起这篇再打开：总线上已经没有请求，不再重放。
      const before = scroll.scrolled.length;
      const again = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
      await flushPromises();
      await wait(300);
      expect(scroll.scrolled.length).toBe(before);
      expect(again.find('[data-testid="kg-frame"]').exists()).toBe(false);
    } finally {
      // scrollIntoView 由 afterEach 还原。
    }
  });

  it("落地还在等加载时缩放变了（阅读器刚挂载那一下适宽）：只收浮层，落地照常", async () => {
    // 真窗口里抓到的：没有开着文献时从科研大脑跳过来，阅读器挂载途中适宽比例变了一次，
    // 「缩放后收浮层」的 watch 把等待的计时器一起清掉，落地永远挂着、落点不出现。
    const scroll = trackScroll();
    const landed = () =>
      scroll.scrolled.filter((el) => (el as HTMLElement).dataset.testid === "kg-probe");
    try {
      knowledgeJump.value = { paperId: 7, page: 2, text: "R-GCNs", nonce: 43 };
      mocks.textLayerHtml.mockReturnValue(LAYER_HTML);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      mocks.loadPdf.mockImplementation(async () => {
        await gate;
        return { doc: landingDoc(), destroy: () => Promise.resolve() };
      });
      const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
      await flushMicrotasks();
      // 挂载那一刻接下请求，落地开始等加载。
      expect(knowledgeJump.value).toBeNull();
      expect(wrapper.find('[data-testid="reader-loading"]').exists()).toBe(true);

      // 加载还没完，缩放变了一次。
      await wrapper.find('[data-testid="zoom-in"]').trigger("click");
      await nextTick();

      release();
      await flushPromises();
      await wait(900);
      expect(landed()).toHaveLength(1);
      expect(landed()[0]?.closest(".pdf-page")).toBe(pageOf(wrapper, 2));
      expect(wrapper.find('[data-testid="kg-frame"]').exists()).toBe(true);
    } finally {
      // scrollIntoView 由 afterEach 还原。
    }
  });

  it("别的文献的请求不接；留在总线上等那篇的阅读器", async () => {
    const wrapper = await openForLanding();
    requestKnowledgeJump(8, 2, "R-GCNs");
    await nextTick();
    expect(knowledgeJump.value?.paperId).toBe(8);
    expect(wrapper.find('[data-testid="kg-landing"]').exists()).toBe(false);
    knowledgeJump.value = null;
  });
});

// ── 阅读器报给「脉络」的读数（P5B3/E1、E3）：书签树、总页数、当前页 ──────────────
describe("PdfReader 把书签树、总页数、当前页报给「脉络」（P5B3/E1、E3）", () => {
  function docWithOutline() {
    return {
      ...fakeDoc(3),
      getOutline: async () => [{ title: "Method", dest: "method-dest", items: [] }],
      getDestination: async () => [{ ref: "page-2" }, { name: "XYZ" }],
      getPageIndex: async () => 1,
    };
  }

  it("挂载即报一次（文档还没加载完）；加载完报总页数；没有书签报空树；卸载时收走", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    expect(readerNav).toMatchObject({ paperId: 7, pageCount: 0, page: 1, outline: [] });
    await flushPromises();
    expect(readerNav).toMatchObject({ paperId: 7, pageCount: 3, page: 1 });
    expect(readerNav.outline).toEqual([]);
    wrapper.unmount();
    expect(readerNav).toMatchObject({ paperId: null, pageCount: 0 });
  });

  it("有书签的文档：解析好的书签树（带页码）原样报出去", async () => {
    mocks.loadPdf.mockImplementation(async () => ({
      doc: docWithOutline(),
      destroy: () => Promise.resolve(),
    }));
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    expect(readerNav).toMatchObject({ paperId: 7, pageCount: 3 });
    expect(readerNav.outline).toEqual([{ title: "Method", pageNumber: 2, children: [] }]);
    wrapper.unmount();
    expect(readerNav.outline).toEqual([]);
  });

  it("翻页后当前页跟着报（脉络一侧的当前节高亮靠它）", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    await wrapper.find('[data-testid="next-page"]').trigger("click");
    await nextTick();
    expect(readerNav.page).toBe(2);
  });
});
