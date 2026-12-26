import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import PaperLibrary from "../PaperLibrary.vue";
import PaperEditDialog from "../PaperEditDialog.vue";
import type { PaperRecord } from "../../../api/library";

const mocks = vi.hoisted(() => ({
  importPdfs: vi.fn(),
  listPapers: vi.fn(),
  pickPdfFiles: vi.fn(),
  updatePaper: vi.fn(),
}));

vi.mock("../../../api/library", () => ({
  importPdfs: mocks.importPdfs,
  listPapers: mocks.listPapers,
  pickPdfFiles: mocks.pickPdfFiles,
  updatePaper: mocks.updatePaper,
  filterPdfPaths: (paths: string[]) => paths.filter((p) => p.toLowerCase().endsWith(".pdf")),
}));

const sample: PaperRecord = {
  id: 7,
  collectionId: null,
  title: "Attention Is All You Need",
  authors: "Vaswani et al.",
  year: 2017,
  journal: "NeurIPS",
  remarks: "",
  filePath: "papers/attention.pdf",
  currentPage: 1,
  totalPages: 15,
  progressPercent: 7,
  createdAt: "2026-12-24 12:00:00",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listPapers.mockResolvedValue([]);
});

describe("PaperEditDialog", () => {
  it("paper=null 时不渲染对话框", () => {
    const wrapper = mount(PaperEditDialog, { props: { paper: null } });
    expect(wrapper.find('[data-testid="edit-dialog"]').exists()).toBe(false);
  });

  it("打开时预填当前文献数据", () => {
    const wrapper = mount(PaperEditDialog, { props: { paper: sample } });
    expect((wrapper.find('[data-testid="edit-title"]').element as HTMLInputElement).value).toBe(
      "Attention Is All You Need",
    );
    expect((wrapper.find('[data-testid="edit-year"]').element as HTMLInputElement).value).toBe(
      "2017",
    );
    expect((wrapper.find('[data-testid="edit-journal"]').element as HTMLInputElement).value).toBe(
      "NeurIPS",
    );
  });

  it("空标题：显示错误并禁用保存，不发出 save", async () => {
    const wrapper = mount(PaperEditDialog, { props: { paper: sample } });
    await wrapper.find('[data-testid="edit-title"]').setValue("   ");
    expect(wrapper.find('[data-testid="title-error"]').text()).toContain("标题不能为空");
    const save = wrapper.find('[data-testid="edit-save"]');
    expect((save.element as HTMLButtonElement).disabled).toBe(true);
    await save.trigger("click");
    expect(wrapper.emitted("save")).toBeUndefined();
  });

  it("填写完整后保存发出裁剪过的字段", async () => {
    const wrapper = mount(PaperEditDialog, { props: { paper: sample } });
    await wrapper.find('[data-testid="edit-title"]').setValue("  New Title  ");
    await wrapper.find('[data-testid="edit-authors"]').setValue(" Author A ");
    await wrapper.find('[data-testid="edit-year"]').setValue("2024");
    await wrapper.find('[data-testid="edit-journal"]').setValue(" Nature ");
    await wrapper.find('[data-testid="edit-remarks"]').setValue(" 重点阅读 ");
    await wrapper.find('[data-testid="edit-save"]').trigger("click");

    expect(wrapper.emitted("save")?.[0]).toEqual([
      {
        title: "New Title",
        authors: "Author A",
        year: 2024,
        journal: "Nature",
        remarks: "重点阅读",
      },
    ]);
  });

  it("年份留空保存为 null，点取消发出 close", async () => {
    const wrapper = mount(PaperEditDialog, { props: { paper: sample } });
    await wrapper.find('[data-testid="edit-year"]').setValue("");
    await wrapper.find('[data-testid="edit-save"]').trigger("click");
    expect((wrapper.emitted("save")?.[0]?.[0] as { year: number | null }).year).toBeNull();

    await wrapper.find('[data-testid="edit-cancel"]').trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
  });
});

describe("PaperLibrary 编辑流程", () => {
  it("点编辑打开对话框，保存后列表刷新为新数据", async () => {
    mocks.updatePaper.mockResolvedValue(undefined);
    mocks.listPapers
      .mockResolvedValueOnce([sample]) // 初始
      .mockResolvedValueOnce([{ ...sample, title: "Updated Title", year: 2024 }]); // 保存后

    const wrapper = mount(PaperLibrary, { attachTo: document.body });
    await flushPromises();

    await wrapper.find('[data-testid="row-menu-7-trigger"]').trigger("click");
    await wrapper.find('[data-testid="row-menu-7-edit"]').trigger("click");
    const dialog = wrapper.find('[data-testid="edit-dialog"]');
    expect(dialog.exists()).toBe(true);
    expect((dialog.find('[data-testid="edit-title"]').element as HTMLInputElement).value).toBe(
      "Attention Is All You Need",
    );

    await dialog.find('[data-testid="edit-title"]').setValue("Updated Title");
    await dialog.find('[data-testid="edit-year"]').setValue("2024");
    await dialog.find('[data-testid="edit-save"]').trigger("click");
    await flushPromises();

    expect(mocks.updatePaper).toHaveBeenCalledWith(7, {
      title: "Updated Title",
      authors: "Vaswani et al.",
      year: 2024,
      journal: "NeurIPS",
      remarks: "",
    });
    expect(wrapper.find('[data-testid="edit-dialog"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="paper-row-7"]').text()).toContain("Updated Title");
    expect(wrapper.find('[data-testid="paper-row-7"]').text()).toContain("2024");
  });

  it("保存失败时显示错误提示且对话框保持打开", async () => {
    mocks.updatePaper.mockRejectedValue("标题不能为空");
    mocks.listPapers.mockResolvedValue([sample]);

    const wrapper = mount(PaperLibrary);
    await flushPromises();
    await wrapper.find('[data-testid="row-menu-7-trigger"]').trigger("click");
    await wrapper.find('[data-testid="row-menu-7-edit"]').trigger("click");
    await wrapper.find('[data-testid="edit-save"]').trigger("click");
    await flushPromises();

    const notices = wrapper.findAll('[data-testid="import-notice"]');
    expect(notices.some((n) => n.text().includes("保存失败"))).toBe(true);
    expect(wrapper.find('[data-testid="edit-dialog"]').exists()).toBe(true);
  });

  it("取消编辑不调用后端", async () => {
    mocks.listPapers.mockResolvedValue([sample]);
    const wrapper = mount(PaperLibrary);
    await flushPromises();
    await wrapper.find('[data-testid="row-menu-7-trigger"]').trigger("click");
    await wrapper.find('[data-testid="row-menu-7-edit"]').trigger("click");
    await wrapper.find('[data-testid="edit-cancel"]').trigger("click");
    await flushPromises();
    expect(mocks.updatePaper).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="edit-dialog"]').exists()).toBe(false);
  });
});
