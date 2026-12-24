import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import PdfReader from "../PdfReader.vue";
import type { PaperRecord } from "../../../api/library";

const mocks = vi.hoisted(() => ({
  readPaper: vi.fn(),
  loadPdf: vi.fn(),
}));

vi.mock("../../../api/library", () => ({
  readPaper: mocks.readPaper,
}));

vi.mock("../../../reader/pdfjs", () => ({
  loadPdf: mocks.loadPdf,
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
