import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import PdfReader from "../PdfReader.vue";
import type { PaperRecord } from "../../../api/library";
import type { StreamHandlers } from "../../../api/chat";
import {
  chat,
  closeSelectionTranslation,
  openConversation,
  panelOpen,
  selection,
  send,
} from "../../../ai/store";

// 每个用例结束后自动卸载组件（清理全局 keydown 监听，避免用例间串扰）。
enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({
  readPaper: vi.fn(),
  loadPdf: vi.fn(),
  updateReadingProgress: vi.fn(),
  textLayerClass: vi.fn(),
  listChatMessages: vi.fn(),
  clearChat: vi.fn(),
  warmModel: vi.fn(),
  streamChat: vi.fn(),
  streamTranslation: vi.fn(),
  getPaperTranslation: vi.fn(),
  getTranslationConcurrency: vi.fn(),
  translatePaper: vi.fn(),
  retryTranslationSegment: vi.fn(),
  setTranslationConcurrency: vi.fn(),
}));

vi.mock("../../../api/library", () => ({
  readPaper: mocks.readPaper,
  updateReadingProgress: mocks.updateReadingProgress,
}));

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
  mocks.warmModel.mockResolvedValue(undefined);
  mocks.loadPdf.mockImplementation(async () => ({
    doc: fakeDoc(3),
    destroy: () => Promise.resolve(),
  }));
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

  it("打开文献时预热本地模型；本地服务没开也不影响阅读", async () => {
    mocks.warmModel.mockRejectedValue(new Error("connection refused"));
    const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
    await flushPromises();
    expect(mocks.warmModel).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-testid="reader-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="pdf-page-1"]').exists()).toBe(true);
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
