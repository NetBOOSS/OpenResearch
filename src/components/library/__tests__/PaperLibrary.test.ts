import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import PaperLibrary from "../PaperLibrary.vue";
import type { PaperRecord } from "../../../api/library";

const mocks = vi.hoisted(() => ({
  importPdfs: vi.fn(),
  listPapers: vi.fn(),
  pickPdfFiles: vi.fn(),
}));

vi.mock("../../../api/library", () => ({
  importPdfs: mocks.importPdfs,
  listPapers: mocks.listPapers,
  pickPdfFiles: mocks.pickPdfFiles,
  filterPdfPaths: (paths: string[]) => paths.filter((p) => p.toLowerCase().endsWith(".pdf")),
}));

function paper(overrides: Partial<PaperRecord>): PaperRecord {
  return {
    id: 1,
    title: "",
    authors: "",
    year: null,
    journal: "",
    remarks: "",
    filePath: "papers/x.pdf",
    currentPage: 1,
    totalPages: null,
    createdAt: "2026-12-24 12:00:00",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listPapers.mockResolvedValue([]);
});

describe("PaperLibrary", () => {
  it("无文献时显示空状态", async () => {
    const wrapper = mount(PaperLibrary);
    await flushPromises();
    expect(wrapper.find('[data-testid="library-empty"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="paper-table"]').exists()).toBe(false);
  });

  it("展示文献列表，空标题显示（未命名）占位", async () => {
    mocks.listPapers.mockResolvedValue([
      paper({ id: 1, title: "Attention Is All You Need", authors: "Vaswani et al.", year: 2017 }),
      paper({ id: 2, title: "", year: 2020 }),
    ]);
    const wrapper = mount(PaperLibrary);
    await flushPromises();

    expect(wrapper.find('[data-testid="paper-table"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="paper-row-1"]').text()).toContain(
      "Attention Is All You Need",
    );
    expect(wrapper.find('[data-testid="paper-row-1"]').text()).toContain("2017");
    expect(wrapper.find('[data-testid="paper-row-2"]').text()).toContain("（未命名）");
  });

  it("点击导入按钮：选文件 → 调导入 → 显示成功提示并刷新列表", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/p1.pdf", "/a/p2.pdf", "/a/p3.pdf"]);
    mocks.importPdfs.mockResolvedValue([
      { status: "added", paperId: 1 },
      { status: "added", paperId: 2 },
      { status: "added", paperId: 3 },
    ]);
    mocks.listPapers
      .mockResolvedValueOnce([]) // 初始加载
      .mockResolvedValueOnce([
        paper({ id: 1, title: "P1" }),
        paper({ id: 2, title: "P2" }),
        paper({ id: 3, title: "P3" }),
      ]); // 导入后刷新

    const wrapper = mount(PaperLibrary);
    await flushPromises();

    await wrapper.find('[data-testid="import-button"]').trigger("click");
    await flushPromises();

    expect(mocks.importPdfs).toHaveBeenCalledWith(["/a/p1.pdf", "/a/p2.pdf", "/a/p3.pdf"]);
    const notices = wrapper.findAll('[data-testid="import-notice"]');
    expect(notices).toHaveLength(3);
    expect(notices[0].text()).toBe("导入成功");
    expect(wrapper.find('[data-testid="paper-row-3"]').exists()).toBe(true);
  });

  it("重复导入同一文件显示「文件已存在」", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/dup.pdf"]);
    mocks.importPdfs.mockResolvedValue([{ status: "duplicate", existingId: 1 }]);

    const wrapper = mount(PaperLibrary);
    await flushPromises();
    await wrapper.find('[data-testid="import-button"]').trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="import-notice"]').text()).toContain("已存在");
  });

  it("导入失败显示原因", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/bad.pdf"]);
    mocks.importPdfs.mockResolvedValue([{ status: "failed", message: "x.pdf：不是可读的文件" }]);

    const wrapper = mount(PaperLibrary);
    await flushPromises();
    await wrapper.find('[data-testid="import-button"]').trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="import-notice"]').text()).toContain("导入失败");
  });

  it("拖入路径只保留 PDF，非 PDF 不发起导入", async () => {
    mocks.pickPdfFiles.mockResolvedValue(null);
    // 通过组件暴露的行为验证：直接调按钮但选择里混入非 PDF
    mocks.pickPdfFiles.mockResolvedValue(["/a/notes.txt", "/a/paper.PDF"]);
    mocks.importPdfs.mockResolvedValue([{ status: "added", paperId: 9 }]);

    const wrapper = mount(PaperLibrary);
    await flushPromises();
    await wrapper.find('[data-testid="import-button"]').trigger("click");
    await flushPromises();

    expect(mocks.importPdfs).toHaveBeenCalledWith(["/a/paper.PDF"]);
  });

  it("取消文件选择时不调用导入", async () => {
    mocks.pickPdfFiles.mockResolvedValue(null);
    const wrapper = mount(PaperLibrary);
    await flushPromises();
    await wrapper.find('[data-testid="import-button"]').trigger("click");
    await flushPromises();
    expect(mocks.importPdfs).not.toHaveBeenCalled();
  });
});
