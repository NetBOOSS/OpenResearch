import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import PdfReader from "../PdfReader.vue";
import type { PaperRecord } from "../../../api/library";
import type { NoteRecord } from "../../../api/annotations";
import type { StreamHandlers } from "../../../api/chat";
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
  vi.restoreAllMocks();
});

const mocks = vi.hoisted(() => ({
  readPaper: vi.fn(),
  loadPdf: vi.fn(),
  updateReadingProgress: vi.fn(),
  textLayerClass: vi.fn(),
  listChatMessages: vi.fn(),
  clearChat: vi.fn(),
  streamChat: vi.fn(),
  streamTranslation: vi.fn(),
  getPaperTranslation: vi.fn(),
  getTranslationConcurrency: vi.fn(),
  translatePaper: vi.fn(),
  retryTranslationSegment: vi.fn(),
  setTranslationConcurrency: vi.fn(),
}));

const annotationMocks = vi.hoisted(() => ({
  listNotes: vi.fn(),
  createNote: vi.fn(),
  updateNote: vi.fn(),
  deleteNote: vi.fn(),
}));

vi.mock("../../../api/library", () => ({
  readPaper: mocks.readPaper,
  updateReadingProgress: mocks.updateReadingProgress,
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

beforeEach(async () => {
  vi.clearAllMocks();
  // AI 状态是全局单例：每个用例从「没有会话、没有浮层、AI 栏展开」开始。
  await openConversation(null);
  closeSelectionTranslation();
  panelOpen.value = true;
  mocks.readPaper.mockResolvedValue(new ArrayBuffer(8));
  mocks.updateReadingProgress.mockResolvedValue(undefined);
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
    vi.unstubAllGlobals();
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
    mocks.streamChat.mockResolvedValue({ content: "答", reasoning: "", finishReason: "stop" });
    await openConversation(7);

    chat.draft = "这一页讲了什么？";
    await send();
    expect(mocks.streamChat.mock.calls[0]?.[0]).toMatchObject({
      pageNumber: 2,
      pageText: "Experiments show consistent improvements on three benchmarks.",
      fullText: null,
    });

    chat.attachFullText = true;
    chat.draft = "全文的方法是什么？";
    await send();
    expect(mocks.streamChat.mock.calls[1]?.[0].fullText).toBe(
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

    mocks.streamChat.mockResolvedValue({ content: "答", reasoning: "", finishReason: "stop" });
    await openConversation(7);
    chat.attachFullText = true;
    chat.draft = "问题";
    await send();
    expect(mocks.streamChat.mock.calls[0]?.[0]).toMatchObject({
      pageNumber: 1,
      pageText: "",
      fullText: null,
    });
  });

  it("页对象取不到文字时不影响提问", async () => {
    // 默认的假页没有 getTextContent。
    mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    mocks.streamChat.mockResolvedValue({ content: "答", reasoning: "", finishReason: "stop" });
    await openConversation(7);
    chat.attachFullText = true;
    chat.draft = "问题";
    await send();
    expect(mocks.streamChat.mock.calls[0]?.[0]).toMatchObject({
      pageNumber: 1,
      pageText: "",
      fullText: "",
    });
  });
});

describe("PdfReader M5：对照翻译入口（T6.5）", () => {
  it("点「对照翻译」切到对照视图：PDF 滚动区只是隐藏、原样保留；再点切回来", async () => {
    mocks.getPaperTranslation.mockResolvedValue([]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    const wrapper = mount(PdfReader, { props: { paper: paper({}) }, attachTo: document.body });
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-view"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="reader-scroll"]').isVisible()).toBe(true);

    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="translate-toggle"]').text()).toBe("看原文");
    expect(wrapper.find('[data-testid="translate-view"]').exists()).toBe(true);
    const scroll = wrapper.find('[data-testid="reader-scroll"]');
    expect(scroll.exists()).toBe(true);
    expect(scroll.isVisible()).toBe(false);

    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    expect(wrapper.find('[data-testid="translate-view"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="reader-scroll"]').isVisible()).toBe(true);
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

/** 给指定 testid 的元素指定几何位置（其余元素仍是 jsdom 的全 0）。 */
function stubRects(rects: Record<string, RectSpec>) {
  return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const spec = rects[this.getAttribute("data-testid") ?? ""];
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

  it("跳转的滚动途中，路过的页面和露头的下一页都改不了页码；停下后是备注所在页", async () => {
    seedNotes({ id: 21, page: 2, content: "第二页" });
    const wrapper = await openReader();
    await openPanel(wrapper);
    vi.useFakeTimers();
    await wrapper.find('[data-testid="annotation-item-21"]').trigger("click");
    expect(indicator(wrapper)).toBe("2 / 3");

    // 真机上实测：往下滚到第 7 页靠下的备注时，第 8 页的页头最后进入视口，页码会显示成 8。
    const pages = wrapper.findAllComponents(PdfPageComponent);
    pages[0].vm.$emit("visible", 1);
    pages[1].vm.$emit("visible", 2);
    pages[2].vm.$emit("visible", 3);
    await nextTick();
    expect(indicator(wrapper)).toBe("2 / 3");

    wrapper.find('[data-testid="reader-scroll"]').element.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(150);
    pages[2].vm.$emit("visible", 3);
    await nextTick();
    expect(indicator(wrapper)).toBe("2 / 3");

    vi.advanceTimersByTime(100);
    // 到位以后，页面进出视口照常更新页码。
    pages[0].vm.$emit("visible", 1);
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

  it("在页面上添加：进入插入模式后点页面，按点击位置的比例建一条备注并直接进入编辑", async () => {
    stubRects({ "annotation-layer-2": { left: 100, top: 200, width: 800, height: 1000 } });
    const wrapper = await openReader(true);
    await openPanel(wrapper);
    await wrapper.find('[data-testid="annotation-add"]').trigger("click");

    const layer = wrapper.find('[data-testid="annotation-layer-2"]');
    expect(layer.classes()).toContain("inserting");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("添加备注中…");
    // 侧栏保持打开，并说明怎么退出。
    expect(wrapper.find('[data-testid="annotations-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="annotations-hint"]').text()).toContain("Esc");
    expect(wrapper.find('[data-testid="annotation-add"]').text()).toBe("完成添加");

    // 点在页面的 (200, 250)px 处 → 比例 (0.25, 0.25)。
    await layer.trigger("click", { clientX: 300, clientY: 450 });
    await flushPromises();
    expect(annotationMocks.createNote).toHaveBeenCalledWith(7, {
      page: 2,
      posX: 0.25,
      posY: 0.25,
      color: "#ffd54a",
      content: "",
    });
    const box = wrapper.find('[data-testid="annotation-layer-2"] [data-testid="note-box-100"]');
    expect(box.exists()).toBe(true);
    expect(box.attributes("data-anchor")).toBe("0.25,0.25");
    const textarea = box.find('[data-testid="note-text"]');
    expect(textarea.exists()).toBe(true);
    expect(document.activeElement).toBe(textarea.element);

    // 插入模式保持开启，可以接着加；侧栏的条目跟着出现。
    expect(wrapper.find('[data-testid="annotation-layer-2"]').classes()).toContain("inserting");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("添加备注中…");
    expect(wrapper.find('[data-testid="annotation-item-100"]').text()).toBe("（空备注）");

    // 写完按 Enter：内容存库，框和侧栏同步。
    await textarea.setValue("这里要回头再看");
    await textarea.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(annotationMocks.updateNote).toHaveBeenCalledWith(100, { content: "这里要回头再看" });
    expect(box.text()).toContain("这里要回头再看");
    expect(wrapper.find('[data-testid="annotation-item-100"]').text()).toBe("这里要回头再看");

    // 点「完成添加」退出插入模式：工具栏显示条数。
    await wrapper.find('[data-testid="annotation-add"]').trigger("click");
    expect(wrapper.find('[data-testid="annotation-layer-2"]').classes()).not.toContain("inserting");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注 1");
    expect(wrapper.find('[data-testid="annotations-hint"]').exists()).toBe(false);
  });

  it("同一个点连点两下只插一条；换个点再点是另一条", async () => {
    stubRects({ "annotation-layer-1": { left: 0, top: 0, width: 1000, height: 1000 } });
    const wrapper = await openReader();
    await openPanel(wrapper);
    await wrapper.find('[data-testid="annotation-add"]').trigger("click");
    const layer = wrapper.find('[data-testid="annotation-layer-1"]');

    await layer.trigger("click", { clientX: 200, clientY: 300 });
    await layer.trigger("click", { clientX: 202, clientY: 299 });
    await flushPromises();
    expect(annotationMocks.createNote).toHaveBeenCalledTimes(1);

    await layer.trigger("click", { clientX: 600, clientY: 300 });
    await flushPromises();
    expect(annotationMocks.createNote).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await nextTick();
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注 2");
  });

  it("不在插入模式时点页面不会建备注；Esc 或再点工具栏退出插入模式", async () => {
    const wrapper = await openReader();
    await wrapper
      .find('[data-testid="annotation-layer-1"]')
      .trigger("click", { clientX: 200, clientY: 300 });
    await flushPromises();
    expect(annotationMocks.createNote).not.toHaveBeenCalled();

    await openPanel(wrapper);
    await wrapper.find('[data-testid="annotation-add"]').trigger("click");
    expect(wrapper.find('[data-testid="annotation-layer-1"]').classes()).toContain("inserting");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await nextTick();
    expect(wrapper.find('[data-testid="annotation-layer-1"]').classes()).not.toContain("inserting");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注");
    expect(wrapper.find('[data-testid="annotations-panel"]').exists()).toBe(true);

    // 插入模式中点工具栏是「退出插入」，不是收侧栏。
    await wrapper.find('[data-testid="annotation-add"]').trigger("click");
    await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");
    await nextTick();
    expect(wrapper.find('[data-testid="annotation-layer-1"]').classes()).not.toContain("inserting");
    expect(wrapper.find('[data-testid="annotations-panel"]').exists()).toBe(true);

    // 再点一次才是收侧栏。
    await wrapper.find('[data-testid="annotations-toggle"]').trigger("click");
    expect(wrapper.find('[data-testid="annotations-panel"]').exists()).toBe(false);
  });

  it("备注框上的编辑、换色、拖动、删除都写回后端，侧栏同步", async () => {
    stubRects({ "annotation-layer-1": { left: 0, top: 0, width: 1000, height: 500 } });
    seedNotes({ id: 11, page: 1, posX: 0.25, posY: 0.2, content: "旧内容" });
    const wrapper = await openReader();
    await openPanel(wrapper);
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

  it("后端出错时侧栏给出原因（可以关掉），下一次成功后清掉", async () => {
    stubRects({ "annotation-layer-1": { left: 0, top: 0, width: 1000, height: 1000 } });
    const wrapper = await openReader();
    await openPanel(wrapper);
    await wrapper.find('[data-testid="annotation-add"]').trigger("click");
    const layer = wrapper.find('[data-testid="annotation-layer-1"]');
    const error = () => wrapper.find('[data-testid="annotations-error"]');

    annotationMocks.createNote.mockRejectedValueOnce(new Error("database is locked"));
    await layer.trigger("click", { clientX: 200, clientY: 300 });
    await flushPromises();
    expect(error().text()).toContain("添加备注失败");
    expect(error().text()).toContain("database is locked");
    // 失败的插入不会在页面上留下框。
    expect(
      wrapper.find('[data-testid="annotation-layer-1"] [data-testid^="note-box-"]').exists(),
    ).toBe(false);

    await wrapper.find(".annotation-error-close").trigger("click");
    expect(error().exists()).toBe(false);

    annotationMocks.createNote.mockRejectedValueOnce(new Error("database is locked"));
    await layer.trigger("click", { clientX: 300, clientY: 300 });
    await flushPromises();
    expect(error().exists()).toBe(true);
    await layer.trigger("click", { clientX: 600, clientY: 300 });
    await flushPromises();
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

  it("切到对照视图时退出插入模式", async () => {
    mocks.getPaperTranslation.mockResolvedValue([]);
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    const wrapper = await openReader();
    await openPanel(wrapper);
    await wrapper.find('[data-testid="annotation-add"]').trigger("click");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("添加备注中…");

    await wrapper.find('[data-testid="translate-toggle"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="translate-toggle"]').text()).toBe("看原文");
    expect(wrapper.find('[data-testid="annotations-toggle"]').text()).toBe("备注");
  });
});
