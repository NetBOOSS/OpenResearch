import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import PdfReader from "../PdfReader.vue";
import type { PaperRecord } from "../../../api/library";

// 每个用例结束后自动卸载组件（清理全局 keydown 监听，避免用例间串扰）。
enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({
  readPaper: vi.fn(),
  loadPdf: vi.fn(),
  updateReadingProgress: vi.fn(),
  textLayerClass: vi.fn(),
}));

vi.mock("../../../api/library", () => ({
  readPaper: mocks.readPaper,
  updateReadingProgress: mocks.updateReadingProgress,
}));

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
    }),
    render: () => ({ promise: Promise.resolve() }),
    cleanup: () => {},
  };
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

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readPaper.mockResolvedValue(new ArrayBuffer(8));
  mocks.updateReadingProgress.mockResolvedValue(undefined);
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

describe("PdfReader T4.5：选择浮条占位提示", () => {
  it("浮条动作显示 M5 占位通知", async () => {
    const original = document.getSelection.bind(document);
    document.getSelection = () =>
      ({
        isCollapsed: false,
        rangeCount: 1,
        anchorNode: { parentElement: { closest: () => ({}) } },
        toString: () => "attention is all you need",
        getRangeAt: () => ({
          getBoundingClientRect: () => ({ top: 100, bottom: 120, left: 50, width: 200 }),
        }),
      }) as unknown as ReturnType<typeof document.getSelection>;

    try {
      const wrapper = mount(PdfReader, { props: { paper: paper({}) } });
      await flushPromises();
      document.dispatchEvent(new MouseEvent("mouseup"));
      await flushPromises();

      expect(wrapper.find('[data-testid="selection-toolbar"]').exists()).toBe(true);
      await wrapper.find('[data-testid="selection-translate"]').trigger("click");
      expect(wrapper.find('[data-testid="selection-notice"]').text()).toContain("M5");
      expect(wrapper.find('[data-testid="selection-notice"]').text()).toContain("25 字");
    } finally {
      document.getSelection = original;
    }
  });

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
