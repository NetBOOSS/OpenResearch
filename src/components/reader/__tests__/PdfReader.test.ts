import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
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
  send,
} from "../../../ai/store";
import { loadNotes, noteStore } from "../../../reader/annotationStore";

// 每个用例结束后自动卸载组件（清理全局 keydown 监听，避免用例间串扰）。
enableAutoUnmount(afterEach);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const mocks = vi.hoisted(() => ({
  readPaper: vi.fn(),
  loadPdf: vi.fn(),
  updateReadingProgress: vi.fn(),
  savePageTexts: vi.fn(),
  textLayerClass: vi.fn(),
  listChatSessions: vi.fn(),
  createChatSession: vi.fn(),
  listChatMessages: vi.fn(),
  clearChat: vi.fn(),
  streamTranslation: vi.fn(),
  getPaperTranslation: vi.fn(),
  getTranslationConcurrency: vi.fn(),
  translatePaper: vi.fn(),
  retryTranslationSegment: vi.fn(),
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
}));

vi.mock("../../../api/annotations", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/annotations")>();
  return { ...actual, ...annotationMocks };
});

vi.mock("../../../api/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/chat")>();
  return { ...actual, ...mocks };
});

vi.mock("../../../api/translation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/translation")>();
  return { ...actual, ...mocks };
});

vi.mock("../../../reader/pdfjs", () => ({
  loadPdf: mocks.loadPdf,
  pdfjsLib: {
    TextLayer: class {
      constructor(params: unknown) {
        mocks.textLayerClass(params);
      }
      render() {
        return Promise.resolve();
      }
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

/** 文本层里的一个选区（第 pageNumber 页）。 */
function stubSelection(text: string, pageNumber: string | null = "2") {
  const layer = {
    closest: (selector: string) =>
      selector === "[data-page-number]" && pageNumber !== null
        ? { getAttribute: () => pageNumber }
        : null,
  };
  document.getSelection = () =>
    ({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: {
        parentElement: {
          closest: (selector: string) => (selector === ".textLayer" ? layer : null),
        },
      },
      toString: () => text,
      getRangeAt: () => ({
        getBoundingClientRect: () => ({ top: 300, bottom: 320, left: 200, width: 240 }),
      }),
    }) as unknown as ReturnType<typeof document.getSelection>;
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

function fakeDoc(numPages: number) {
  const pages = Array.from({ length: numPages }, (_, i) => fakePage(i + 1));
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
  mocks.loadPdf.mockImplementation(async () => ({
    doc: fakeDoc(3),
    destroy: () => Promise.resolve(),
  }));
  resetNotes();
});

describe("PdfReader T4.1", () => {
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

  it("返回按钮 emit close", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    await wrapper.find('[data-testid="reader-close"]').trigger("click");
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
    expect(wrapper.find('[data-testid="fit-width"]').classes()).not.toContain("active");

    await wrapper.find('[data-testid="fit-width"]').trigger("click");
    expect(wrapper.find('[data-testid="fit-width"]').classes()).toContain("active");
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
  });

  it("无书签：入口隐藏", async () => {
    const doc = fakeDoc(3);
    mocks.loadPdf.mockImplementation(async () => ({
      doc: { ...doc, getOutline: () => Promise.resolve(null) },
      destroy: () => Promise.resolve(),
    }));
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();

    expect(wrapper.find('[data-testid="outline-toggle"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="outline-panel"]').exists()).toBe(false);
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

describe("PdfReader M5：划选动作（T6.1 / T6.2）", () => {
  const SELECTED = "attention is all you need";

  /** 挂载阅读器并在文本层里选中一段文字，浮条弹出。 */
  async function mountWithSelection(
    text = SELECTED,
    pageNumber: string | null = "2",
  ): Promise<VueWrapper> {
    stubSelection(text, pageNumber);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    document.dispatchEvent(new MouseEvent("mouseup"));
    await flushPromises();
    expect(wrapper.find('[data-testid="selection-toolbar"]').exists()).toBe(true);
    return wrapper;
  }

  it("「翻译」：流式译文出现在贴着选区的浮层里，不进对话", async () => {
    mocks.streamTranslation.mockImplementation(async (_text: string, handlers: StreamHandlers) => {
      handlers.onDelta("注意力就是");
      return { content: "注意力就是你所需要的一切。", reasoning: "", finishReason: "stop" };
    });
    const wrapper = await mountWithSelection();

    await wrapper.find('[data-testid="selection-translate"]').trigger("click");
    await flushPromises();

    const overlay = wrapper.find('[data-testid="translate-overlay"]');
    expect(overlay.exists()).toBe(true);
    expect(wrapper.find('[data-testid="translate-overlay-source"]').text()).toBe(SELECTED);
    expect(mocks.streamTranslation.mock.calls[0]?.[0]).toBe(SELECTED);
    // 贴着选区放：选区（y 300–320）在视口中上部、上方放不下，浮层放在选区正下方。
    expect(overlay.attributes("style")).toContain("top: 328px");

    await settleOverlay(wrapper);
    expect(wrapper.find('[data-testid="translate-overlay"] .md').text()).toBe(
      "注意力就是你所需要的一切。",
    );
    expect(chat.messages).toEqual([]);
  });

  it("「解释」：预填右栏输入框，带上选中文字与页码标记，并把 AI 栏拉开", async () => {
    const wrapper = await mountWithSelection();
    panelOpen.value = false;

    await wrapper.find('[data-testid="selection-explain"]').trigger("click");

    expect(chat.draft).toBe(`请解释第 2 页的这段内容：\n\n> ${SELECTED}`);
    expect(panelOpen.value).toBe(true);
    expect(wrapper.find('[data-testid="translate-overlay"]').exists()).toBe(false);
  });

  it("「提问」：选中内容作为上下文，问题留给出读者接着写", async () => {
    const wrapper = await mountWithSelection();

    await wrapper.find('[data-testid="selection-ask"]').trigger("click");

    expect(chat.draft).toBe(`请结合第 2 页的这段内容回答下面的问题：\n\n> ${SELECTED}\n\n`);
  });

  it("选区是按版面断开的几行时，先接回成连续文字", async () => {
    const wrapper = await mountWithSelection("the optimiza-\ntion of attention\nmechanisms");
    mocks.streamTranslation.mockResolvedValue({
      content: "注意力机制的优化",
      reasoning: "",
      finishReason: "stop",
    });

    await wrapper.find('[data-testid="selection-translate"]').trigger("click");
    await flushPromises();

    expect(mocks.streamTranslation.mock.calls[0]?.[0]).toBe(
      "the optimization of attention mechanisms",
    );
    expect(wrapper.find('[data-testid="translate-overlay-source"]').text()).toBe(
      "the optimization of attention mechanisms",
    );
  });

  it("不知道选区在哪一页时写「当前页」", async () => {
    const wrapper = await mountWithSelection(SELECTED, null);

    await wrapper.find('[data-testid="selection-explain"]').trigger("click");

    expect(chat.draft).toBe(`请解释当前页的这段内容：\n\n> ${SELECTED}`);
  });

  it("滚动阅读区时关掉翻译浮层，晚到的译文不再出现", async () => {
    let resolve!: (outcome: { content: string; reasoning: string; finishReason: string }) => void;
    mocks.streamTranslation.mockImplementation(() => new Promise((r) => (resolve = r)));
    const wrapper = await mountWithSelection();

    await wrapper.find('[data-testid="selection-translate"]').trigger("click");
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

  it("对话带上当前页的页码与页文本；点「补充全文」时带全文", async () => {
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
    expect(agentMocks.agentSend.mock.calls[0]?.[0]).toMatchObject({
      pageNumber: 2,
      pageText: "Experiments show consistent improvements on three benchmarks.",
      fullText: null,
    });

    chat.attachFullText = true;
    chat.draft = "全文的方法是什么？";
    await send();
    expect(agentMocks.agentSend.mock.calls[1]?.[0].fullText).toBe(
      `${PAGE_ONE.join(" ")}\n\n${PAGE_TWO.join(" ")}`,
    );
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
    chat.attachFullText = true;
    chat.draft = "问题";
    await send();
    expect(agentMocks.agentSend.mock.calls[0]?.[0]).toMatchObject({
      pageNumber: 1,
      pageText: "",
      fullText: null,
    });
  });

  it("页对象取不到文字时不影响提问", async () => {
    // 默认的假页没有 getTextContent。
    mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    agentMocks.agentSend.mockResolvedValue(answered());
    await openConversation(7);
    chat.attachFullText = true;
    chat.draft = "问题";
    await send();
    expect(agentMocks.agentSend.mock.calls[0]?.[0]).toMatchObject({
      pageNumber: 1,
      pageText: "",
      fullText: "",
    });
  });
});

describe("PdfReader M5：对照翻译入口（T6.5）", () => {
  it("点「对照翻译」：PDF 在左、译文在右的分栏；「只看译文」藏起 PDF；工具栏和面板上的 × 都能收起", async () => {
    mocks.getPaperTranslation.mockResolvedValue([]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-view"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="reader-scroll"]').isVisible()).toBe(true);

    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-toggle"]').text()).toBe("收起译文");
    expect(wrapper.find('[data-testid="translate-toggle"]').classes()).toContain("active");
    expect(wrapper.find('[data-testid="translate-view"]').exists()).toBe(true);
    // PDF 还在左边，没有被藏起来。
    expect(wrapper.find('[data-testid="reader-scroll"]').isVisible()).toBe(true);

    // 只看译文：PDF 藏起来，译文占满。
    await wrapper.find('[data-testid="translate-only"]').trigger("click");
    await nextTick();
    expect(wrapper.find('[data-testid="reader-scroll"]').isVisible()).toBe(false);
    expect(wrapper.find('[data-testid="translate-view"]').classes()).toContain("full");
    await wrapper.find('[data-testid="translate-only"]').trigger("click");
    await nextTick();
    expect(wrapper.find('[data-testid="reader-scroll"]').isVisible()).toBe(true);

    // 面板上的 × 收起。
    await wrapper.find('[data-testid="translate-close"]').trigger("click");
    expect(wrapper.find('[data-testid="translate-view"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="translate-toggle"]').text()).toBe("对照翻译");
    expect(wrapper.find('[data-testid="reader-scroll"]').isVisible()).toBe(true);

    // 再打开，这回用工具栏收起。
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-view"]').exists()).toBe(true);
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    expect(wrapper.find('[data-testid="translate-view"]').exists()).toBe(false);
  });

  /**
   * 三页、一共四段的文档（全文 "One\n\nTwo\n\nThree\n\nFour"），配四段已译好的译文。
   * 页面 600×800（PDF 用户空间）；缩放 120% → 每页 960px 高、间隔 12px。
   * 每段在页面上的上沿：One 710、Two 510、Three 710（第 2 页）、Four 610（第 3 页）。
   */
  function locatedDoc() {
    const page = (pageNumber: number, paragraphs: Array<[string, number]>) => ({
      ...fakePage(pageNumber),
      getTextContent: async () => ({
        items: paragraphs.map(([text, y]) => ({
          str: text,
          transform: [10, 0, 0, 10, 108, y],
          width: 300,
          height: 10,
          hasEOL: true,
        })),
      }),
    });
    return {
      numPages: 3,
      getPage: (n: number) =>
        Promise.resolve(
          [
            page(1, [
              ["One", 700],
              ["Two", 500],
            ]),
            page(2, [["Three", 700]]),
            page(3, [["Four", 600]]),
          ][n - 1],
        ),
      destroy: () => Promise.resolve(),
    };
  }

  const translated = (texts = ["One", "Two", "Three", "Four"]) =>
    texts.map((sourceText, i) => ({
      paperId: 7,
      segmentIndex: i,
      sourceText,
      translatedText: `第 ${i} 段的译文。`,
      status: "done" as const,
      model: "",
      updatedAt: "",
    }));

  /** 一页的文档：每行自成一段。[文字, 基线 y, 行首 x（默认 108）]。 */
  function linesDoc(lines: Array<[string, number, number?]>) {
    return {
      numPages: 1,
      getPage: () =>
        Promise.resolve({
          ...fakePage(1),
          getTextContent: async () => ({
            items: lines.map(([text, y, x = 108]) => ({
              str: text,
              transform: [10, 0, 0, 10, x, y],
              width: 300,
              height: 10,
              hasEOL: true,
            })),
          }),
        }),
      destroy: () => Promise.resolve(),
    };
  }

  /** 滚动区 860px 高；三页各 960px、间隔 12px，第一页顶端在 firstTop。 */
  const stacked = (firstTop: number): Record<string, RectSpec> => ({
    "reader-scroll": { top: 0, height: 860 },
    "pdf-page-1": { top: firstTop, height: 960 },
    "pdf-page-2": { top: firstTop + 972, height: 960 },
    "pdf-page-3": { top: firstTop + 1944, height: 960 },
  });

  /**
   * 打开分栏（已有译文的缓存）。页面位置跟着记下来的 scrollTop 走；override 可以临时改。
   * 默认是三页四段的那份文档，也可以换一份文档和它的段落。
   */
  async function openSplit(
    scrollTop = 0,
    doc = locatedDoc(),
    texts = ["One", "Two", "Three", "Four"],
  ) {
    mocks.loadPdf.mockImplementation(async () => ({
      doc,
      destroy: () => Promise.resolve(),
    }));
    mocks.getPaperTranslation.mockResolvedValue(translated(texts));
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    const state = { top: scrollTop };
    let override: Record<string, RectSpec> | null = null;
    stubRects(() => override ?? stacked(-state.top));
    const wrapper = mount(PdfReader, {
      props: { paper: paper({}) },
      attachTo: document.body,
    });
    await flushPromises();
    const scroller = wrapper.find('[data-testid="reader-scroll"]').element as HTMLElement;
    Object.defineProperty(scroller, "clientHeight", { value: 860, configurable: true });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => state.top,
      set: (value: number) => {
        state.top = value;
      },
    });
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    return {
      wrapper,
      scroller,
      state,
      setLayout: (layout: Record<string, RectSpec> | null) => {
        override = layout;
      },
      activeRow: () => wrapper.find(".segment-row.active").attributes("data-segment"),
      panel: () => wrapper.findComponent({ name: "TranslateView" }),
      indicator: () => wrapper.find('[data-testid="page-indicator"]').text(),
    };
  }

  /** 等联动停稳（220ms）和跳转滚动停下（180ms），再把排队的渲染落完。 */
  async function settleSync() {
    await new Promise((resolve) => setTimeout(resolve, 260));
    await flushPromises();
  }

  it("打开分栏：按 PDF 当前读到的位置把译文面板对齐到那一段", async () => {
    const view = await openSplit();
    expect(view.activeRow()).toBe("0");

    // PDF 停在第 2 页的 Three 那一段上
    const second = await openSplit(972);
    expect(second.activeRow()).toBe("2");
  });

  it("PDF 滚到哪一段，译文面板就跟着对齐到那一段（只换段的时候动）", async () => {
    const view = await openSplit();
    await settleSync();

    // 读者在 PDF 上滚到第 2 页。
    view.state.top = 972;
    view.scroller.dispatchEvent(new Event("scroll"));
    await flushPromises();
    expect(view.activeRow()).toBe("2");

    // 还在这一段里挪：不变。
    await settleSync();
    view.state.top = 1000;
    view.scroller.dispatchEvent(new Event("scroll"));
    await flushPromises();
    expect(view.activeRow()).toBe("2");

    // 翻到第 3 页。
    await settleSync();
    view.state.top = 1944 + 300;
    view.scroller.dispatchEvent(new Event("scroll"));
    await flushPromises();
    expect(view.activeRow()).toBe("3");
  });

  it("译文面板读到第几段（viewing）：PDF 滚到那一段的开头，页码跟着走", async () => {
    const view = await openSplit();
    await settleSync();
    // 第 1 段 Two 在第 1 页上沿往下 (800 − 510) × 1.2 = 348px 处，离滚动区顶端留 24px。
    view.panel().vm.$emit("viewing", 1);
    await nextTick();
    expect(view.state.top).toBe(324);
    expect(view.activeRow()).toBe("1");
    // 跳转的滚动停下（180ms）后页码才落到第 1 页。
    await settleSync();
    expect(view.indicator()).toBe("1 / 3");

    // 第 2 段 Three 在第 2 页：972 + 90 × 1.2 − 24。
    view.panel().vm.$emit("viewing", 2);
    await nextTick();
    expect(view.state.top).toBe(1056);
    await settleSync();
    expect(view.indicator()).toBe("2 / 3");
  });

  it("联动不回环：被带着滚的那一侧冒出来的滚动事件，停下来之前不反过来再联动", async () => {
    const view = await openSplit();
    await settleSync();

    // PDF 滚到第 2 页 → 译文面板对齐到第 2 段。
    view.state.top = 972;
    view.scroller.dispatchEvent(new Event("scroll"));
    await flushPromises();
    expect(view.activeRow()).toBe("2");
    // 面板跟着滚，自己冒出的 viewing 不再把 PDF 拉走。
    view.panel().vm.$emit("viewing", 2);
    await nextTick();
    expect(view.state.top).toBe(972);
    // 停下来之后读者接着在面板里读：PDF 这才跟着走（第 0 段 One 在第 1 页：90 × 1.2 − 24）。
    await settleSync();
    view.panel().vm.$emit("viewing", 0);
    await nextTick();
    expect(view.state.top).toBe(84);
    expect(view.activeRow()).toBe("0");

    // 反过来：PDF 是被译文带着滚的，它一路冒出的滚动事件（这里假装路过第 2 页）不改面板的对齐。
    view.setLayout(stacked(-972));
    view.scroller.dispatchEvent(new Event("scroll"));
    await flushPromises();
    expect(view.activeRow()).toBe("0");
    view.setLayout(null);
    // 停下来之后，PDF 上的滚动才重新带着面板走。
    await settleSync();
    view.state.top = 972;
    view.scroller.dispatchEvent(new Event("scroll"));
    await flushPromises();
    expect(view.activeRow()).toBe("2");
  });

  it("只看译文：PDF 藏着，面板读到哪一段只记页码；切回分栏时 PDF 滚到那一段", async () => {
    const view = await openSplit();
    await settleSync();
    view.panel().vm.$emit("update:translationOnly", true);
    await nextTick();
    expect(view.wrapper.find('[data-testid="reader-scroll"]').isVisible()).toBe(false);

    view.panel().vm.$emit("viewing", 3);
    await nextTick();
    expect(view.state.top).toBe(0);
    expect(view.indicator()).toBe("3 / 3");

    view.panel().vm.$emit("update:translationOnly", false);
    await nextTick();
    await nextTick();
    expect(view.wrapper.find('[data-testid="reader-scroll"]').isVisible()).toBe(true);
    // 第 3 段 Four 在第 3 页：1944 + 190 × 1.2 − 24。
    expect(view.state.top).toBe(2148);
  });

  it("一次一页：面板读到别的页上的段，先翻到那一页，再滚到这一段", async () => {
    const view = await openSplit();
    await settleSync();
    await view.wrapper.find('[data-testid="mode-toggle"]').trigger("click");
    expect(view.indicator()).toBe("1 / 3");

    // 单页模式：滚动区顶端 40px，当前这一页紧贴着它。
    view.setLayout({
      "reader-scroll": { top: 40, height: 860 },
      "pdf-page-3": { top: 40, height: 960 },
    });
    view.panel().vm.$emit("viewing", 3);
    await nextTick();
    expect(view.indicator()).toBe("3 / 3");
    // 换页时先把滚动位置归零，等新页挂出来再滚：40 + 190 × 1.2 − 24 − 40。
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(view.state.top).toBe(204);
  });

  it("点译文里的某一段（seek）：PDF 滚到这一段", async () => {
    vi.useFakeTimers();
    const view = await openSplit();
    view.panel().vm.$emit("seek", 1);
    await nextTick();
    expect(view.state.top).toBe(324);
  });

  /** 滚到某个位置并触发一次滚动事件。 */
  async function scrollTo(view: Awaited<ReturnType<typeof openSplit>>, top: number) {
    await settleSync();
    view.state.top = top;
    view.scroller.dispatchEvent(new Event("scroll"));
    await flushPromises();
  }

  it("面板刚把 PDF 对到某一段：后面几段的起点也在参考线上面，面板不跳走；真往下读了才跟着走", async () => {
    // 第 1 页四段，每段一行：One（700）、Two（500）、Two and a half（440）、Three（300）。
    const texts = ["One", "Two", "Two and a half", "Three"];
    const view = await openSplit(
      0,
      linesDoc([
        ["One", 700],
        ["Two", 500],
        ["Two and a half", 440],
        ["Three", 300],
      ]),
      texts,
    );
    await settleSync();
    // 点第 1 段 Two：PDF 滚到它的开头（离页首 348px），留 24px。
    view.panel().vm.$emit("seek", 1);
    await nextTick();
    expect(view.state.top).toBe(324);
    expect(view.activeRow()).toBe("1");
    // 滚动事件晚了几帧才到，跳转停下来（180ms 后）时防回环的窗口（220ms）已经过去：
    // 停下后的那次对齐也不能把面板拉走——参考线（离滚动区顶端 172px）此时在 Two and a half 的起点
    // （离页首 432px）下面。
    await new Promise((resolve) => setTimeout(resolve, 150));
    view.scroller.dispatchEvent(new Event("scroll"));
    await settleSync();
    expect(view.activeRow()).toBe("1");
    // 随后的缩放重排、轻轻碰一下滚动条冒出的滚动事件：面板也不动。
    await scrollTo(view, 324);
    expect(view.activeRow()).toBe("1");
    await scrollTo(view, 324 + 20);
    expect(view.activeRow()).toBe("1");
    // 真往下读：Two 的开头滚出了滚动区顶部，才跟着走到参考线上的那一段。
    await scrollTo(view, 324 + 60);
    expect(view.activeRow()).toBe("2");
  });

  it("PDF 自己带着面板走的时候没有滞后：参考线一进下一段，面板就跟着走", async () => {
    const texts = ["One", "Two", "Two and a half", "Three"];
    const view = await openSplit(
      0,
      linesDoc([
        ["One", 700],
        ["Two", 500],
        ["Two and a half", 440],
        ["Three", 300],
      ]),
      texts,
    );
    await settleSync();
    // 从上面一路滚下来（不是面板对过去的）：先读到 Two。
    await scrollTo(view, 200);
    expect(view.activeRow()).toBe("1");
    // 再往下 100px：Two 的开头还在滚动区顶部往下 48px 的地方，可参考线已经进了下一段。保持窗口只管
    // 「面板刚把 PDF 对过去」的那一次，这时照样跟着走。
    await scrollTo(view, 300);
    expect(view.activeRow()).toBe("2");
  });

  it("双栏页面：点了右栏的一段之后，上下滚动 PDF 都跟着右栏走，不窜回同一高度的左栏", async () => {
    // 左栏 Left one–three（行首 54，基线 600 / 500 / 400），右栏 Right one–two（行首 310，基线 600 / 500）。
    const texts = ["Left one", "Left two", "Left three", "Right one", "Right two"];
    const view = await openSplit(
      0,
      linesDoc([
        ["Left one", 600, 54],
        ["Left two", 500, 54],
        ["Left three", 400, 54],
        ["Right one", 600, 310],
        ["Right two", 500, 310],
      ]),
      texts,
    );
    await settleSync();
    // 点右栏的 Right two（第 4 段）：PDF 滚到 348 − 24。
    view.panel().vm.$emit("seek", 4);
    await nextTick();
    expect(view.state.top).toBe(324);
    await settleSync();
    expect(view.activeRow()).toBe("4");

    // 往下滚一点（参考线在离页首 420px 处，PDF 用户空间的 450）。左栏的 Left three 还在参考线下面才开始：
    // 按阅读顺序从头数会数到 Left two；顺着右栏走，读完了就停在右栏最后一段。
    await scrollTo(view, 248);
    expect(view.activeRow()).toBe("4");

    // 往上滚（参考线落在 Right one 和 Right two 之间的空白里：算前一段）。
    await scrollTo(view, 116);
    expect(view.activeRow()).toBe("3");

    // 再往上，参考线比右栏第一段的起点还高：回到左栏的页首那一段。
    await scrollTo(view, 8);
    expect(view.activeRow()).toBe("0");
  });

  it("行菜单的「全文翻译」：一打开就是分栏并直接开始翻译；面板收起后再展开不会重新发起", async () => {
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
    await vi.waitFor(() => expect(mocks.translatePaper).toHaveBeenCalledTimes(1));
    // PDF 还在左边，没有让位给译文。
    expect(wrapper.find('[data-testid="reader-scroll"]').isVisible()).toBe(true);
    expect(wrapper.find('[data-testid="translate-view"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="translate-start"]').text()).toBe("翻译中…");

    // 这一轮翻译结束。
    finish([]);
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-start"]').text()).toBe("翻译全文");

    // 收起、再从工具栏展开：只是看译文，不会重新发起。
    await wrapper.find('[data-testid="translate-close"]').trigger("click");
    expect(wrapper.find('[data-testid="translate-view"]').exists()).toBe(false);
    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-view"]').exists()).toBe(true);
    expect(mocks.translatePaper).toHaveBeenCalledTimes(1);
  });

  it("没有说 translateOnOpen：打开阅读器不展开译文面板", async () => {
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-view"]').exists()).toBe(false);
    expect(mocks.translatePaper).not.toHaveBeenCalled();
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
  annotationMocks.createNote.mockImplementation(async (paperId: number, input) => {
    const created: NoteRecord = { id: nextNoteId++, paperId, ...input, createdAt: "" };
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
    ...notes.map((note) => ({
      paperId: 7,
      posX: 0.25,
      posY: 0.1,
      color: "#ffd54a",
      content: "",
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

describe("PdfReader M6：页内备注（T7.1 / T7.2）", () => {
  const indicator = (wrapper: VueWrapper) => wrapper.find('[data-testid="page-indicator"]').text();
  const boxOf = (wrapper: VueWrapper, id: number) => wrapper.find(`[data-testid="note-box-${id}"]`);

  async function openReader(attach = false) {
    const wrapper = mount(PdfReader, {
      props: { paper: paper({}) },
      ...(attach ? { attachTo: document.body } : {}),
    });
    await flushPromises();
    return wrapper;
  }

  async function openPanel(wrapper: VueWrapper) {
    await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");
  }

  it("打开时读入这篇文献的备注：工具栏显示条数，框按比例落在各自的页上，侧栏按页分组", async () => {
    seedNotes(
      { id: 31, page: 3, posX: 0.6, posY: 0.8, color: "#90caf9", content: "第三页的备注" },
      { id: 11, page: 1, content: "第一页的备注" },
      { id: 32, page: 3, content: "" },
    );
    const wrapper = await openReader();

    expect(annotationMocks.listNotes).toHaveBeenCalledWith(7);
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注 3");
    expect(wrapper.find('[data-testid="annotations-panel"]').exists()).toBe(false);

    // 框渲染在它所在那一页的备注图层里，锚点是相对页面的比例。
    const box = boxOf(wrapper, 31);
    expect(box.element.parentElement?.getAttribute("data-testid")).toBe("annotation-layer-3");
    expect(box.attributes("data-anchor")).toBe("0.6,0.8");
    expect(box.text()).toContain("第三页的备注");
    expect(boxOf(wrapper, 11).element.parentElement?.getAttribute("data-testid")).toBe(
      "annotation-layer-1",
    );
    expect(boxOf(wrapper, 32).text()).toContain("（空备注）");
    // 第 2 页没有备注，也就没有框。
    expect(
      wrapper.find('[data-testid="annotation-layer-2"] [data-testid^="note-box-"]').exists(),
    ).toBe(false);

    await openPanel(wrapper);
    const panel = wrapper.find('[data-testid="annotations-panel"]');
    expect(panel.text()).toContain("备注（3）");
    expect(wrapper.findAll(".annotations-page").map((el) => el.text())).toEqual([
      "第 1 页",
      "第 3 页",
    ]);
    expect(wrapper.findAll(".annotation-item").map((el) => el.attributes("data-testid"))).toEqual([
      "annotation-item-11",
      "annotation-item-31",
      "annotation-item-32",
    ]);
    expect(wrapper.find('[data-testid="annotation-item-31"]').text()).toBe("第三页的备注");
    expect(wrapper.find('[data-testid="annotation-item-32"]').text()).toBe("（空备注）");
  });

  it("没有备注时侧栏说明怎么加；长备注只显示开头一行", async () => {
    const wrapper = await openReader();
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注");
    await openPanel(wrapper);
    expect(wrapper.find('[data-testid="annotations-empty"]').text()).toContain("在页面上添加");

    seedNotes(
      { id: 12, page: 1, content: `${"很长的备注".repeat(20)}\n第二行` },
      { id: 13, page: 2, content: "  \n  缩进的一行" },
    );
    await loadNotes(7);
    await nextTick();
    const snippet = wrapper.find('[data-testid="annotation-item-12"]').text();
    expect(snippet).toHaveLength(41);
    expect(snippet.endsWith("…")).toBe(true);
    expect(wrapper.find('[data-testid="annotations-item-does-not-exist"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="annotation-item-13"]').text()).toBe("缩进的一行");
    expect(wrapper.find('[data-testid="annotations-empty"]').exists()).toBe(false);
  });

  it("点侧栏条目：切到备注所在页，把框滚到视口中间，滚动停下后闪一下", async () => {
    seedNotes({ id: 21, page: 2, content: "第二页" });
    const wrapper = await openReader();
    await openPanel(wrapper);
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
      await wrapper.find('[data-testid="annotation-item-21"]').trigger("click");
      expect(indicator(wrapper)).toBe("2 / 3");
      expect(scrolled).toEqual([boxOf(wrapper, 21).element]);
      expect(scrollOptions).toEqual([{ block: "center", behavior: "smooth" }]);
      // 平滑滚动要一两秒：现在还没停，不闪（否则半路上就闪完了）。
      expect(boxOf(wrapper, 21).classes()).not.toContain("highlight");

      wrapper.find('[data-testid="reader-scroll"]').element.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(150);
      expect(boxOf(wrapper, 21).classes()).not.toContain("highlight");
      // 最后一次滚动之后 180ms 算停下：这时闪。
      vi.advanceTimersByTime(100);
      await nextTick();
      expect(boxOf(wrapper, 21).classes()).toContain("highlight");
      expect(indicator(wrapper)).toBe("2 / 3");
      vi.advanceTimersByTime(1700);
      await nextTick();
      expect(boxOf(wrapper, 21).classes()).not.toContain("highlight");
    } finally {
      delete (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it("跳转的滚动途中，路过的页面改不了页码；停下后是备注所在页", async () => {
    seedNotes({ id: 21, page: 2, content: "第二页" });
    // 中线先在第 1 页；平滑滚动一路往下，中线依次经过第 2、3 页。
    let layout = stackedPages(0);
    stubRects(() => layout);
    const wrapper = await openReader();
    const scroller = wrapper.find('[data-testid="reader-scroll"]').element as HTMLElement;
    Object.defineProperty(scroller, "clientHeight", { value: 860, configurable: true });
    await openPanel(wrapper);
    vi.useFakeTimers();
    await wrapper.find('[data-testid="annotation-item-21"]').trigger("click");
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
    seedNotes({ id: 21, page: 2, content: "第二页" });
    // 第 2 页在视口上方很远；第 3 页占着滚动区 100–1000px，中线 430px 落在它里面。
    stubRects({
      "reader-scroll": { top: 0, height: 860 },
      "pdf-page-2": { top: -2000, height: 900 },
      "pdf-page-3": { top: 100, height: 900 },
    });
    const wrapper = await openReader();
    const scroller = wrapper.find('[data-testid="reader-scroll"]').element as HTMLElement;
    Object.defineProperty(scroller, "clientHeight", { value: 860, configurable: true });
    await openPanel(wrapper);

    vi.useFakeTimers();
    await wrapper.find('[data-testid="annotation-item-21"]').trigger("click");
    expect(indicator(wrapper)).toBe("2 / 3");
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(250);
    await nextTick();
    expect(indicator(wrapper)).toBe("3 / 3");
  });

  it("点工具栏「备注」进入放置模式；点页面后那个位置出现输入框并聚焦（这时还没建备注）", async () => {
    stubRects({ "annotation-layer-2": { left: 100, top: 200, width: 800, height: 1000 } });
    const wrapper = await openReader(true);
    await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");

    // 放置模式：页面接住点击（光标是十字），侧栏打开并说明怎么用。
    expect(wrapper.find('[data-testid="annotation-layer-1"]').classes()).toContain("inserting");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("点页面放备注…");
    expect(wrapper.find('[data-testid="annotations-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="annotations-hint"]').text()).toContain("Esc");

    // 点在页面的 (200, 250)px 处 → 比例 (0.25, 0.25)。
    await wrapper
      .find('[data-testid="annotation-layer-2"]')
      .trigger("click", { clientX: 300, clientY: 450 });
    await nextTick();
    // 这时还没有存库：先出现的是草稿输入框，焦点就在里面。
    expect(annotationMocks.createNote).not.toHaveBeenCalled();
    const draft = wrapper.find('[data-testid="annotation-layer-2"] [data-testid="note-box--1"]');
    expect(draft.exists()).toBe(true);
    expect(draft.attributes("data-anchor")).toBe("0.25,0.25");
    const textarea = draft.find('[data-testid="note-text"]');
    expect(document.activeElement).toBe(textarea.element);
    expect(wrapper.find('[data-testid="annotations-draft-hint"]').exists()).toBe(true);

    // 放完就退出放置模式：页面上接着点的位置不会再冒出输入框。
    expect(wrapper.find('[data-testid="annotation-layer-1"]').classes()).not.toContain("inserting");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注");
    await wrapper.find('[data-testid="annotation-layer-1"]').trigger("click", {
      clientX: 100,
      clientY: 100,
    });
    expect(wrapper.findAll('[data-testid="note-box--1"]')).toHaveLength(1);
  });

  it("写完点别处（失焦）：位置、颜色、正文一起存库，草稿收起成一条显示态的备注", async () => {
    stubRects({ "annotation-layer-2": { left: 100, top: 200, width: 800, height: 1000 } });
    const wrapper = await openReader(true);
    await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");
    await wrapper
      .find('[data-testid="annotation-layer-2"]')
      .trigger("click", { clientX: 300, clientY: 450 });
    await nextTick();
    const draft = () => wrapper.find('[data-testid="note-box--1"]');

    await draft().find('[data-testid="note-color-#90caf9"]').trigger("click");
    await draft().find('[data-testid="note-text"]').setValue("这里要回头再看");
    // 点别处 = 输入框失焦
    await draft().find('[data-testid="note-text"]').trigger("blur");
    await flushPromises();

    expect(annotationMocks.createNote).toHaveBeenCalledWith(7, {
      page: 2,
      posX: 0.25,
      posY: 0.25,
      color: "#90caf9",
      content: "这里要回头再看",
    });
    expect(draft().exists()).toBe(false);
    // 存好的备注落在同一个位置，是显示态；侧栏同步。
    const box = boxOf(wrapper, 100);
    expect(box.attributes("data-anchor")).toBe("0.25,0.25");
    expect(box.attributes("style")).toContain("--note-color: #90caf9");
    expect(box.text()).toContain("这里要回头再看");
    expect(box.find('[data-testid="note-text"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="annotation-item-100"]').text()).toBe("这里要回头再看");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注 1");
    expect(wrapper.find('[data-testid="annotations-draft-hint"]').exists()).toBe(false);
  });

  it("Enter 和 Esc 同样保存；没写内容就收起，不建空备注；输入法组字时的回车是上屏", async () => {
    stubRects({ "annotation-layer-1": { left: 0, top: 0, width: 1000, height: 1000 } });
    const wrapper = await openReader(true);
    const layer = () => wrapper.find('[data-testid="annotation-layer-1"]');
    const draftText = () => wrapper.find('[data-testid="note-box--1"] [data-testid="note-text"]');
    const placeAt = async (x: number, y: number) => {
      await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");
      await layer().trigger("click", { clientX: x, clientY: y });
      await nextTick();
    };
    const input = (page: number, x: number, y: number, content: string) => ({
      page,
      posX: x,
      posY: y,
      color: "#ffd54a",
      content,
    });

    await placeAt(200, 300);
    await draftText().setValue("回车保存");
    await draftText().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(annotationMocks.createNote).toHaveBeenLastCalledWith(7, input(1, 0.2, 0.3, "回车保存"));

    await placeAt(300, 400);
    await draftText().setValue("Esc 保存");
    await draftText().trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(annotationMocks.createNote).toHaveBeenLastCalledWith(7, input(1, 0.3, 0.4, "Esc 保存"));

    // 什么都没写：Enter / Esc / 点别处都只是收起，不建备注。
    for (const leave of ["Enter", "Escape", "blur"]) {
      await placeAt(500, 500);
      await draftText().trigger(leave === "blur" ? "blur" : "keydown", { key: leave });
      await nextTick();
      expect(wrapper.find('[data-testid="note-box--1"]').exists()).toBe(false);
    }
    expect(annotationMocks.createNote).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注 2");

    // 输入法组字中的回车是「上屏」（WebKit 只留 keyCode 229）：框还在，接着写。
    await placeAt(100, 100);
    await draftText().setValue("zhong wen");
    await draftText().trigger("keydown", { key: "Enter", isComposing: true });
    await draftText().trigger("keydown", { key: "Enter", keyCode: 229 });
    await nextTick();
    expect(wrapper.find('[data-testid="note-box--1"]').exists()).toBe(true);
    await draftText().trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(annotationMocks.createNote).toHaveBeenCalledTimes(3);
  });

  it("草稿框上的 × 是丢弃：页面上不留框，也不调后端", async () => {
    stubRects({ "annotation-layer-1": { left: 0, top: 0, width: 1000, height: 1000 } });
    const wrapper = await openReader();
    await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");
    await wrapper
      .find('[data-testid="annotation-layer-1"]')
      .trigger("click", { clientX: 200, clientY: 300 });
    await nextTick();
    await wrapper
      .find('[data-testid="note-box--1"] [data-testid="note-text"]')
      .setValue("不想要了");

    // 和已有备注一样要点两下：第一下只是变红提示。
    const remove = wrapper.find('[data-testid="note-box--1"] [data-testid="note-delete"]');
    await remove.trigger("click");
    expect(wrapper.find('[data-testid="note-box--1"]').exists()).toBe(true);
    await remove.trigger("click");
    await nextTick();
    expect(wrapper.find('[data-testid="note-box--1"]').exists()).toBe(false);
    expect(annotationMocks.createNote).not.toHaveBeenCalled();
    expect(annotationMocks.deleteNote).not.toHaveBeenCalled();
  });

  it("不在放置模式时点页面不会建备注；Esc 或再点工具栏退出放置；侧栏用 × 收起", async () => {
    const wrapper = await openReader();
    // 点击落在标注层上，位置也算得出来（平时靠样式把点击挡在标注层外面；这里是里面那道保险）。
    stubRects({ "annotation-layer-1": { left: 0, top: 0, width: 1000, height: 1400 } });
    await wrapper
      .find('[data-testid="annotation-layer-1"]')
      .trigger("click", { clientX: 200, clientY: 300 });
    await nextTick();
    expect(annotationMocks.createNote).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="note-box--1"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid^="note-box-"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="annotations-panel"]').exists()).toBe(false);

    await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");
    expect(wrapper.find('[data-testid="annotation-layer-1"]').classes()).toContain("inserting");
    // Esc 退出放置，侧栏还开着。
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await nextTick();
    expect(wrapper.find('[data-testid="annotation-layer-1"]').classes()).not.toContain("inserting");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注");
    expect(wrapper.find('[data-testid="annotations-panel"]').exists()).toBe(true);

    // 侧栏开着时再点工具栏：重新进入放置。
    await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");
    expect(wrapper.find('[data-testid="annotation-layer-1"]').classes()).toContain("inserting");
    // 放置中点工具栏是「退出放置」，不是收侧栏。
    await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");
    await nextTick();
    expect(wrapper.find('[data-testid="annotation-layer-1"]').classes()).not.toContain("inserting");
    expect(wrapper.find('[data-testid="annotations-panel"]').exists()).toBe(true);

    // 侧栏里的「在页面上添加」是放置模式的第二个入口。
    await wrapper.find('[data-testid="annotation-add"]').trigger("click");
    expect(wrapper.find('[data-testid="annotation-layer-1"]').classes()).toContain("inserting");
    expect(wrapper.find('[data-testid="annotation-add"]').text()).toBe("退出放置");
    await wrapper.find('[data-testid="annotation-add"]').trigger("click");
    expect(wrapper.find('[data-testid="annotation-layer-1"]').classes()).not.toContain("inserting");

    // 侧栏标题栏上的 × 才是收侧栏（顺带退出放置）。
    await wrapper.find('[data-testid="annotation-add"]').trigger("click");
    await wrapper.find('[data-testid="annotations-close"]').trigger("click");
    expect(wrapper.find('[data-testid="annotations-panel"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="annotation-layer-1"]').classes()).not.toContain("inserting");
  });

  it("备注框上的编辑、换色、拖动、删除都写回后端，侧栏同步", async () => {
    stubRects({ "annotation-layer-1": { left: 0, top: 0, width: 1000, height: 500 } });
    seedNotes({ id: 11, page: 1, posX: 0.25, posY: 0.2, content: "旧内容" });
    const wrapper = await openReader();
    await openPanel(wrapper);
    // 这条用例只动已有的备注：先退出放置模式（工具栏点开侧栏时是顺带进入的）。
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await nextTick();
    const inBox = (selector: string) => wrapper.find(`[data-testid="note-box-11"] ${selector}`);

    // 编辑：点正文 → 改 → Enter。
    await inBox('[data-testid="note-body"]').trigger("click");
    const textarea = inBox('[data-testid="note-text"]');
    expect((textarea.element as HTMLTextAreaElement).value).toBe("旧内容");
    await textarea.setValue("新内容");
    await textarea.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(annotationMocks.updateNote).toHaveBeenLastCalledWith(11, { content: "新内容" });
    expect(inBox('[data-testid="note-body"]').text()).toContain("新内容");
    expect(wrapper.find('[data-testid="annotation-item-11"]').text()).toBe("新内容");

    // 换色。
    await inBox('[data-testid="note-body"]').trigger("click");
    await inBox('[data-testid="note-color-#90caf9"]').trigger("click");
    await flushPromises();
    expect(annotationMocks.updateNote).toHaveBeenLastCalledWith(11, { color: "#90caf9" });
    expect(boxOf(wrapper, 11).attributes("style")).toContain("--note-color: #90caf9");
    // 换色不会结束编辑：内容没改时按 Enter 只结束编辑、不发保存。
    await inBox('[data-testid="note-text"]').trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(inBox('[data-testid="note-text"]').exists()).toBe(false);
    expect(annotationMocks.updateNote).toHaveBeenCalledTimes(2);

    // Esc 取消同样要结束编辑（哪怕正文改了一半）。
    await inBox('[data-testid="note-body"]').trigger("click");
    await inBox('[data-testid="note-text"]').setValue("不想改了");
    await inBox('[data-testid="note-text"]').trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(inBox('[data-testid="note-text"]').exists()).toBe(false);
    expect(annotationMocks.updateNote).toHaveBeenCalledTimes(2);
    expect(inBox('[data-testid="note-body"]').text()).toContain("新内容");

    // 拖动：按住头部从 (100,100) 到 (200,150)。拖动中只是预览，松手才保存。
    inBox('[data-testid="note-head"]').element.dispatchEvent(pointerEvent("pointerdown", 100, 100));
    window.dispatchEvent(pointerEvent("pointermove", 200, 150));
    await nextTick();
    expect(boxOf(wrapper, 11).attributes("data-anchor")).toBe("0.35,0.3");
    expect(annotationMocks.updateNote).toHaveBeenCalledTimes(2);
    window.dispatchEvent(pointerEvent("pointerup", 200, 150));
    await flushPromises();
    expect(annotationMocks.updateNote).toHaveBeenLastCalledWith(11, { posX: 0.35, posY: 0.3 });
    expect(boxOf(wrapper, 11).attributes("data-anchor")).toBe("0.35,0.3");

    // 删除要点两下：第一下只是提示。
    await inBox('[data-testid="note-delete"]').trigger("click");
    await flushPromises();
    expect(annotationMocks.deleteNote).not.toHaveBeenCalled();
    expect(boxOf(wrapper, 11).exists()).toBe(true);
    await inBox('[data-testid="note-delete"]').trigger("click");
    await flushPromises();
    expect(annotationMocks.deleteNote).toHaveBeenCalledWith(11);
    expect(boxOf(wrapper, 11).exists()).toBe(false);
    expect(wrapper.find('[data-testid="annotations-empty"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注");
  });

  it("后端出错时侧栏给出原因（可以关掉）；草稿带着写好的字留在页面上，再存一次就成了", async () => {
    stubRects({ "annotation-layer-1": { left: 0, top: 0, width: 1000, height: 1000 } });
    const wrapper = await openReader(true);
    const layer = () => wrapper.find('[data-testid="annotation-layer-1"]');
    const error = () => wrapper.find('[data-testid="annotations-error"]');
    const draftText = () => wrapper.find('[data-testid="note-box--1"] [data-testid="note-text"]');

    await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");
    await layer().trigger("click", { clientX: 200, clientY: 300 });
    await nextTick();
    annotationMocks.createNote.mockRejectedValueOnce(new Error("database is locked"));
    await draftText().setValue("写好的字不能丢");
    await draftText().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(error().text()).toContain("添加备注失败");
    expect(error().text()).toContain("database is locked");
    // 存不进去：草稿还在，字也还在。
    expect(draftText().exists()).toBe(true);
    expect((draftText().element as HTMLTextAreaElement).value).toBe("写好的字不能丢");

    await wrapper.find(".annotation-error-close").trigger("click");
    expect(error().exists()).toBe(false);

    // 再存一次（这次成功）：草稿收起，错误提示没有再冒出来。
    await draftText().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(draftText().exists()).toBe(false);
    expect(boxOf(wrapper, 100).text()).toContain("写好的字不能丢");
    expect(error().exists()).toBe(false);
  });

  it("读不出备注时侧栏给出原因", async () => {
    annotationMocks.listNotes.mockRejectedValue(new Error("no ipc"));
    const wrapper = await openReader();
    await openPanel(wrapper);
    expect(wrapper.find('[data-testid="annotations-error"]').text()).toContain("读取备注失败");
  });

  it("单页模式只渲染当前页的备注；从侧栏跳到别的页，备注出现在新页上并闪一下", async () => {
    seedNotes({ id: 11, page: 1, content: "第一页" }, { id: 31, page: 3, content: "第三页" });
    const wrapper = await openReader();
    await wrapper.find('[data-testid="mode-toggle"]').trigger("click");
    expect(boxOf(wrapper, 11).exists()).toBe(true);
    expect(boxOf(wrapper, 31).exists()).toBe(false);

    await openPanel(wrapper);
    vi.useFakeTimers();
    await wrapper.find('[data-testid="annotation-item-31"]').trigger("click");
    expect(indicator(wrapper)).toBe("3 / 3");
    expect(boxOf(wrapper, 11).exists()).toBe(false);
    expect(boxOf(wrapper, 31).exists()).toBe(true);
    expect(boxOf(wrapper, 31).classes()).not.toContain("highlight");
    vi.advanceTimersByTime(200);
    await nextTick();
    expect(boxOf(wrapper, 31).classes()).toContain("highlight");
  });

  it("缩放改变的是页面像素，备注的锚点比例和内联定位都不变", async () => {
    seedNotes({ id: 11, page: 1, posX: 0.6, posY: 0.8, content: "靠右下" });
    const wrapper = await openReader();
    const styleBefore = boxOf(wrapper, 11).attributes("style");

    await wrapper.find('[data-testid="zoom-in"]').trigger("click");
    await wrapper.find('[data-testid="zoom-in"]').trigger("click");
    expect(wrapper.find('[data-testid="zoom-indicator"]').text()).toBe("160%");
    expect(boxOf(wrapper, 11).attributes("data-anchor")).toBe("0.6,0.8");
    expect(boxOf(wrapper, 11).attributes("style")).toBe(styleBefore);

    await wrapper.find('[data-testid="zoom-out"]').trigger("click");
    expect(wrapper.find('[data-testid="zoom-indicator"]').text()).toBe("140%");
    expect(boxOf(wrapper, 11).attributes("data-anchor")).toBe("0.6,0.8");
  });

  it("打开译文面板时退出放置模式", async () => {
    mocks.getPaperTranslation.mockResolvedValue([]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    const wrapper = await openReader();
    await openPanel(wrapper);
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("点页面放备注…");

    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-toggle"]').text()).toBe("收起译文");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注");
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
    /** 让第 pageNumber 页进入 / 离开滚动区。 */
    show(pageNumber: number, isIntersecting: boolean) {
      observed
        .find((item) => item.target.getAttribute("data-page-number") === String(pageNumber))
        ?.notify(isIntersecting);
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
    expect(wrapper.find('[data-testid="fit-width"]').classes()).toContain("active");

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
    expect(wrapper.find('[data-testid="fit-width"]').classes()).not.toContain("active");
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
