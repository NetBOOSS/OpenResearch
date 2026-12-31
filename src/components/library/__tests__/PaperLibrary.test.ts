import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import PaperLibrary from "../PaperLibrary.vue";
import type { PaperRecord } from "../../../api/library";
import type { SearchHit } from "../../../api/search";

// 添加时间的展示测的是时区转换：固定时区让断言在任何机器上都一致。
process.env.TZ = "Asia/Shanghai";

const mocks = vi.hoisted(() => ({
  importPdfs: vi.fn(),
  listPapers: vi.fn(),
  pickPdfFiles: vi.fn(),
  updatePaper: vi.fn(),
  deletePaper: vi.fn(),
  movePaper: vi.fn(),
}));

vi.mock("../../../api/library", () => ({
  importPdfs: mocks.importPdfs,
  listPapers: mocks.listPapers,
  pickPdfFiles: mocks.pickPdfFiles,
  updatePaper: mocks.updatePaper,
  deletePaper: mocks.deletePaper,
  movePaper: mocks.movePaper,
  filterPdfPaths: (paths: string[]) => paths.filter((p) => p.toLowerCase().endsWith(".pdf")),
}));

// 二期 E0：检索走 fts_search。默认实现给「空命中」，老用例不经意触发检索也不受影响。
const ftsMocks = vi.hoisted(() => ({
  ftsSearch: vi.fn((): Promise<SearchHit[]> => Promise.resolve([])),
}));
vi.mock("../../../api/search", () => ({ ftsSearch: ftsMocks.ftsSearch }));

function paper(overrides: Partial<PaperRecord>): PaperRecord {
  return {
    id: 1,
    collectionId: null,
    title: "",
    authors: "",
    year: null,
    journal: "",
    remarks: "",
    filePath: "papers/x.pdf",
    currentPage: 1,
    totalPages: null,
    progressPercent: null,
    createdAt: "2026-12-24 12:00:00",
    ...overrides,
  };
}

// 菜单类用例要把组件挂在真实文档上（焦点、点外面）：用完清掉。
afterEach(() => {
  document.body.innerHTML = "";
});

describe("PaperLibrary v0.4.7：目录导入的进度、停止、重试与重复", () => {
  it("工具条按钮的 tooltip 写明落点：全部文献 / 未分组 → 未分组", async () => {
    const wrapper = mount(PaperLibrary);
    await flushPromises();
    expect(wrapper.find('[data-testid="import-button"]').attributes("title")).toBe("导入到未分组");
  });

  it("工具条按钮的 tooltip 写明落点：目录范围内 → 目录名", async () => {
    const wrapper = mount(PaperLibrary, { props: { scope: { kind: "collection", id: 3 } } });
    await flushPromises();
    expect(wrapper.find('[data-testid="import-button"]').attributes("title")).toContain("导入到「");
  });

  it("选中的全是非 PDF：不发起导入，提示并列出被拒文件名", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/notes.txt", "/a/cover.png"]);
    const wrapper = mount(PaperLibrary);
    await flushPromises();

    await wrapper.find('[data-testid="import-button"]').trigger("click");
    await flushPromises();

    expect(mocks.importPdfs).not.toHaveBeenCalled();
    const rejected = wrapper.find('[data-testid="import-rejected"]');
    expect(rejected.text()).toContain("notes.txt");
    expect(rejected.text()).toContain("cover.png");
  });

  it("混传：非 PDF 只提示，PDF 逐个调用 importPdfs", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/p1.pdf", "/a/notes.txt", "/a/p2.pdf"]);
    mocks.importPdfs.mockResolvedValue({ status: "added", paperId: 1 });
    const wrapper = mount(PaperLibrary);
    await flushPromises();

    await wrapper.find('[data-testid="import-button"]').trigger("click");
    await flushPromises();

    expect(mocks.importPdfs).toHaveBeenCalledTimes(2);
    expect(mocks.importPdfs).toHaveBeenNthCalledWith(1, ["/a/p1.pdf"], null);
    expect(mocks.importPdfs).toHaveBeenNthCalledWith(2, ["/a/p2.pdf"], null);
    expect(wrapper.find('[data-testid="import-rejected"]').text()).toContain("notes.txt");
  });

  it("停止只停剩余：当前文件处理完收尾，已入库的不回滚", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/p1.pdf", "/a/p2.pdf", "/a/p3.pdf"]);
    let releaseFirst: (value: unknown) => void = () => {};
    mocks.importPdfs.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFirst = resolve;
        }),
    );
    mocks.importPdfs.mockResolvedValue({ status: "added", paperId: 2 });
    const wrapper = mount(PaperLibrary);
    await flushPromises();

    await wrapper.find('[data-testid="import-button"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="import-current"]').text()).toContain("p1.pdf");

    await wrapper.find('[data-testid="import-stop"]').trigger("click");
    releaseFirst([{ status: "added", paperId: 1 }]);
    await flushPromises();

    expect(mocks.importPdfs).toHaveBeenCalledTimes(1);
    const summary = wrapper.find('[data-testid="import-summary"]').text();
    expect(summary).toContain("成功 1");
    expect(summary).toContain("未处理 2");
  });

  it("单篇失败重试：只重试那一篇，成功后汇总更新", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/bad.pdf"]);
    mocks.importPdfs.mockResolvedValueOnce([
      { status: "failed", message: "/a/bad.pdf：不是有效的 PDF 文件" },
    ]);
    mocks.importPdfs.mockResolvedValueOnce([{ status: "added", paperId: 5 }]);
    const wrapper = mount(PaperLibrary);
    await flushPromises();

    await wrapper.find('[data-testid="import-button"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="import-file-row"]').text()).toContain("不是有效的 PDF 文件");

    await wrapper.find('[data-testid="import-retry-one"]').trigger("click");
    await flushPromises();

    expect(mocks.importPdfs).toHaveBeenCalledTimes(2);
    expect(mocks.importPdfs).toHaveBeenLastCalledWith(["/a/bad.pdf"], null);
    expect(wrapper.find('[data-testid="import-summary"]').text()).toContain("成功 1");
  });

  it("重复项提示所在目录，并给「移动到本目录」动作（只调 move_paper）", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/dup.pdf"]);
    mocks.importPdfs.mockResolvedValue([
      {
        status: "duplicate",
        existingId: 7,
        collectionId: 3,
        collectionName: "知识图谱",
      },
    ]);
    const wrapper = mount(PaperLibrary);
    await flushPromises();

    await wrapper.find('[data-testid="import-button"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="import-file-row"]').text()).toContain("知识图谱");

    await wrapper.find('[data-testid="import-move-to-target"]').trigger("click");
    await flushPromises();
    expect(mocks.movePaper).toHaveBeenCalledWith(7, null);
    expect(wrapper.find('[data-testid="import-move-to-target"]').exists()).toBe(false);
  });

  it("重复项已在本目录时不显示「移动到本目录」", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/dup.pdf"]);
    mocks.importPdfs.mockResolvedValue([
      {
        status: "duplicate",
        existingId: 7,
        collectionId: 3,
        collectionName: "知识图谱",
      },
    ]);
    const wrapper = mount(PaperLibrary, { props: { scope: { kind: "collection", id: 3 } } });
    await flushPromises();

    await wrapper.find('[data-testid="import-button"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="import-move-to-target"]').exists()).toBe(false);
  });

  it("目录被删：失败原因原样显示「目标目录不存在」", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/late.pdf"]);
    mocks.importPdfs.mockResolvedValue([
      { status: "failed", message: "/a/late.pdf：目标目录不存在（id=3），可能已被删除" },
    ]);
    const wrapper = mount(PaperLibrary, { props: { scope: { kind: "collection", id: 3 } } });
    await flushPromises();

    await wrapper.find('[data-testid="import-button"]').trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="import-file-row"]').text()).toContain("目标目录不存在");
    expect(wrapper.find('[data-testid="import-summary"]').text()).toContain("失败 1");
  });

  it("确是 PDF 但元数据读不出：照常入库并给 warn 文案", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/bare.pdf"]);
    mocks.importPdfs.mockResolvedValue([{ status: "added", paperId: 6, metadataMissing: true }]);
    const wrapper = mount(PaperLibrary);
    await flushPromises();

    await wrapper.find('[data-testid="import-button"]').trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="import-summary"]').text()).toContain("成功 1");
    expect(wrapper.find('[data-testid="import-file-row"]').text()).toContain(
      "已导入，但未能读取标题/作者",
    );
  });
});

// 每个用例之后把挂过的组件卸掉。「检索框」那几条用真定时器打了检索词就走，组件不卸载的话
// 250ms 的检索防抖还挂在进程里，会落到后面的用例头上——「FTS 不可用」那一条要数 fts_search 的
// 调用次数，收尾轮提交门禁时就被这样落下来的一次调用弄红过（三期 R4 收尾轮）。
enableAutoUnmount(afterEach);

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

  it("作者列单行截断：完整作者名放在 title 提示里（三期 R0/F1）", async () => {
    const authors = "Ashish Vaswani, Noam Shazeer, Niki Parmar, Jakob Uszkoreit, Llion Jones";
    mocks.listPapers.mockResolvedValue([
      paper({ id: 1, title: "Attention Is All You Need", authors }),
    ]);
    const wrapper = mount(PaperLibrary);
    await flushPromises();

    const cell = wrapper.find('[data-testid="paper-row-1"] .col-authors');
    expect(cell.exists()).toBe(true);
    // 悬停提示是完整的作者名，正文照旧（检索高亮的分段渲染不受影响）。
    expect(cell.attributes("title")).toBe(authors);
    expect(cell.text()).toBe(authors);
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

    // 逐文件调用（一次一个路径）：数据库锁从整批缩到单文件。
    expect(mocks.importPdfs).toHaveBeenNthCalledWith(1, ["/a/p1.pdf"], null);
    expect(mocks.importPdfs).toHaveBeenNthCalledWith(2, ["/a/p2.pdf"], null);
    expect(mocks.importPdfs).toHaveBeenNthCalledWith(3, ["/a/p3.pdf"], null);
    expect(wrapper.find('[data-testid="import-summary"]').text()).toContain("成功 3");
    expect(wrapper.findAll('[data-testid="import-file-row"]')).toHaveLength(3);
    expect(wrapper.find('[data-testid="import-file-row"]').text()).toContain("导入成功");
    expect(wrapper.find('[data-testid="paper-row-3"]').exists()).toBe(true);
    // 导入有增删后发 changed（R6-A/E2）：左栏的混排树里有文献行，App 据此刷新左栏。
    expect(wrapper.emitted("changed")).toHaveLength(1);
  });

  it("重复导入同一文件显示「文件已存在」", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/dup.pdf"]);
    mocks.importPdfs.mockResolvedValue([{ status: "duplicate", existingId: 1 }]);

    const wrapper = mount(PaperLibrary);
    await flushPromises();
    await wrapper.find('[data-testid="import-button"]').trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="import-summary"]').text()).toContain("重复 1");
    expect(wrapper.find('[data-testid="import-file-row"]').text()).toContain("已跳过");
  });

  it("导入失败显示原因", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/bad.pdf"]);
    mocks.importPdfs.mockResolvedValue([{ status: "failed", message: "x.pdf：不是可读的文件" }]);

    const wrapper = mount(PaperLibrary);
    await flushPromises();
    await wrapper.find('[data-testid="import-button"]').trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="import-summary"]').text()).toContain("失败 1");
    expect(wrapper.find('[data-testid="import-file-row"]').text()).toContain("不是可读的文件");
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

    expect(mocks.importPdfs).toHaveBeenCalledWith(["/a/paper.PDF"], null);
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

describe("PaperLibrary T3.2：范围、进度、排序、删除", () => {
  it("按当前 scope 拉取列表，scope 变化时重新拉取", async () => {
    mocks.listPapers.mockResolvedValue([]);
    const wrapper = mount(PaperLibrary, { props: { scope: { kind: "collection", id: 3 } } });
    await flushPromises();
    expect(mocks.listPapers).toHaveBeenCalledWith({ kind: "collection", id: 3 });

    await wrapper.setProps({ scope: { kind: "unassigned" } });
    await flushPromises();
    expect(mocks.listPapers).toHaveBeenLastCalledWith({ kind: "unassigned" });
  });

  it("显示阅读进度百分比，无页数显示 —", async () => {
    mocks.listPapers.mockResolvedValue([
      paper({ id: 1, progressPercent: 42 }),
      paper({ id: 2, progressPercent: null }),
    ]);
    const wrapper = mount(PaperLibrary);
    await flushPromises();
    expect(wrapper.find('[data-testid="paper-row-1"]').text()).toContain("42%");
    expect(wrapper.find('[data-testid="paper-row-2"]').text()).toContain("—");
  });

  it("点击年份列头升序再点降序，空年份恒排最后，同年份保持稳定顺序", async () => {
    // b 和 c 同为 2020：升序时应保持列表里的原相对顺序（b 在 c 前）。
    mocks.listPapers.mockResolvedValue([
      paper({ id: 1, title: "a", year: 2021 }),
      paper({ id: 2, title: "b", year: 2020 }),
      paper({ id: 3, title: "c", year: 2020 }),
      paper({ id: 4, title: "d", year: null }),
    ]);
    const wrapper = mount(PaperLibrary);
    await flushPromises();

    await wrapper.find('[data-testid="sort-year"]').trigger("click");
    let order = wrapper.findAll('[data-testid^="paper-row-"]').map((row) => row.text().slice(0, 1));
    expect(order).toEqual(["b", "c", "a", "d"]);

    await wrapper.find('[data-testid="sort-year"]').trigger("click");
    order = wrapper.findAll('[data-testid^="paper-row-"]').map((row) => row.text().slice(0, 1));
    expect(order).toEqual(["a", "b", "c", "d"]);
  });

  it("按标题排序忽略大小写；按进度排序", async () => {
    mocks.listPapers.mockResolvedValue([
      paper({ id: 1, title: "banana", progressPercent: 80 }),
      paper({ id: 2, title: "Apple", progressPercent: 20 }),
      paper({ id: 3, title: "cherry", progressPercent: null }),
    ]);
    const wrapper = mount(PaperLibrary);
    await flushPromises();

    await wrapper.find('[data-testid="sort-title"]').trigger("click");
    const byTitle = wrapper
      .findAll('[data-testid^="paper-row-"]')
      .map((row) => row.text().slice(0, 1));
    expect(byTitle).toEqual(["A", "b", "c"]);

    await wrapper.find('[data-testid="sort-progress"]').trigger("click");
    const byProgress = wrapper
      .findAll('[data-testid^="paper-row-"]')
      .map((row) => row.text().slice(0, 1));
    // 20% 在前，80% 其次，无进度（—）恒排最后。
    expect(byProgress).toEqual(["A", "b", "c"]);
  });

  it("删除文献：确认框提示连备注与文件，确认后调 API 并刷新", async () => {
    mocks.deletePaper.mockResolvedValue(undefined);
    mocks.listPapers
      .mockResolvedValueOnce([paper({ id: 7, title: "Attention" })])
      .mockResolvedValueOnce([]);
    const wrapper = mount(PaperLibrary, { attachTo: document.body });
    await flushPromises();

    await wrapper.find('[data-testid="row-menu-7-trigger"]').trigger("click");
    await wrapper.find('[data-testid="row-menu-7-delete"]').trigger("click");
    const dialog = wrapper.find('[data-testid="confirm-dialog"]');
    expect(dialog.exists()).toBe(true);
    expect(dialog.text()).toContain("Attention");
    expect(dialog.text()).toContain("PDF 文件与全部备注");

    await wrapper.find('[data-testid="confirm-ok"]').trigger("click");
    await flushPromises();

    expect(mocks.deletePaper).toHaveBeenCalledWith(7);
    expect(wrapper.find('[data-testid="paper-row-7"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="library-empty"]').exists()).toBe(true);
  });

  it("取消删除不调 API", async () => {
    mocks.listPapers.mockResolvedValue([paper({ id: 7, title: "Keep" })]);
    const wrapper = mount(PaperLibrary, { attachTo: document.body });
    await flushPromises();

    await wrapper.find('[data-testid="row-menu-7-trigger"]').trigger("click");
    await wrapper.find('[data-testid="row-menu-7-delete"]').trigger("click");
    await wrapper.find('[data-testid="confirm-cancel"]').trigger("click");
    await flushPromises();

    expect(mocks.deletePaper).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="paper-row-7"]').exists()).toBe(true);
  });
});

describe("PaperLibrary T3.3：行拖拽", () => {
  it("dragstart 把文献 id 写入 dataTransfer", async () => {
    mocks.listPapers.mockResolvedValue([paper({ id: 7, title: "Drag me" })]);
    const carry: Record<string, string> = {};
    const wrapper = mount(PaperLibrary);
    await flushPromises();

    await wrapper.find('[data-testid="paper-row-7"]').trigger("dragstart", {
      dataTransfer: {
        setData: (type: string, value: string) => {
          carry[type] = value;
        },
        effectAllowed: "",
      },
    });

    expect(carry["application/x-paper-id"]).toBe("7");
  });
});

describe("PaperLibrary T3.4：检索框", () => {
  const fixtures = () => [
    paper({ id: 1, title: "Attention Is All You Need", authors: "Vaswani et al.", year: 2017 }),
    paper({
      id: 2,
      title: "Deep Residual Learning for Image Recognition",
      authors: "Kaiming He",
      year: 2015,
    }),
    paper({ id: 3, title: "知识图谱综述", authors: "张三", year: 2023 }),
    paper({ id: 4, title: "", authors: "", year: null }),
  ];

  async function mounted() {
    mocks.listPapers.mockResolvedValue(fixtures());
    const wrapper = mount(PaperLibrary);
    await flushPromises();
    return wrapper;
  }

  it("占位文字如实写着检索覆盖的字段（二期 E0：不再只写标题 / 作者 / 年份）", async () => {
    const wrapper = await mounted();
    // 二期 E0 换成 fts_search 之后还写着「标题 / 作者 / 年份」，读者不知道笔记也搜得到。
    expect(wrapper.find('[data-testid="search-input"]').attributes("placeholder")).toBe(
      "检索：标题 / 作者 / 期刊 / 备注 / 笔记",
    );
  });

  it("按标题关键词即时过滤（大小写不敏感）并显示匹配数", async () => {
    const wrapper = await mounted();
    await wrapper.find('[data-testid="search-input"]').setValue("ATTENTION");
    expect(wrapper.find('[data-testid="paper-row-1"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="paper-row-2"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="search-count"]').text()).toContain("1 / 4");
  });

  it("按作者与年份过滤", async () => {
    const wrapper = await mounted();
    await wrapper.find('[data-testid="search-input"]').setValue("kaiming");
    expect(wrapper.find('[data-testid="paper-row-2"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="paper-row-1"]').exists()).toBe(false);

    await wrapper.find('[data-testid="search-input"]').setValue("2023");
    expect(wrapper.find('[data-testid="paper-row-3"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="paper-row-1"]').exists()).toBe(false);
  });

  it("无匹配时显示提示；清空恢复全量并隐藏计数", async () => {
    const wrapper = await mounted();
    await wrapper.find('[data-testid="search-input"]').setValue("不存在的关键词");
    expect(wrapper.find('[data-testid="no-match"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="paper-table"]').exists()).toBe(false);

    await wrapper.find('[data-testid="search-input"]').setValue("");
    expect(wrapper.find('[data-testid="no-match"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="search-count"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-testid^="paper-row-"]').length).toBe(4);
  });

  it("检索与排序叠加", async () => {
    const wrapper = await mounted();
    await wrapper.find('[data-testid="search-input"]').setValue("e");
    await wrapper.find('[data-testid="sort-year"]').trigger("click");
    const rows = wrapper.findAll('[data-testid^="paper-row-"]');
    // 匹配 "e" 的：Attention(2017)、Deep Residual(2015)；按年份升序 2015 在前。
    expect(rows.length).toBe(2);
    const first = rows[0].text();
    expect(first).toContain("2015");
  });
});

describe("PaperLibrary M7 F5：行尾的「…」菜单", () => {
  function mountList() {
    mocks.listPapers.mockResolvedValue([
      paper({ id: 1, title: "第一篇", authors: "张三" }),
      paper({ id: 2, title: "第二篇", authors: "李四" }),
    ]);
    return mount(PaperLibrary, { attachTo: document.body });
  }

  it("每行末尾有「…」；点它只是展开菜单，不会打开文献", async () => {
    const wrapper = mountList();
    await flushPromises();

    const trigger = wrapper.find('[data-testid="row-menu-2-trigger"]');
    expect(trigger.exists()).toBe(true);
    expect(wrapper.find('[data-testid="row-menu-1-trigger"]').exists()).toBe(true);
    await trigger.trigger("click");
    expect(wrapper.find('[data-testid="row-menu-2-menu"]').exists()).toBe(true);
    expect(wrapper.emitted("open")).toBeUndefined();
  });

  it("菜单里是「全文翻译 / 打开 / 编辑 / 删除」；点「打开」就是普通地打开这一篇", async () => {
    const wrapper = mountList();
    await flushPromises();

    await wrapper.find('[data-testid="row-menu-2-trigger"]').trigger("click");
    const menu = wrapper.find('[data-testid="row-menu-2-menu"]');
    expect(menu.findAll('[role="menuitem"]').map((item) => item.text())).toEqual([
      "全文翻译",
      "打开",
      "编辑",
      "删除",
    ]);
    await wrapper.find('[data-testid="row-menu-2-open"]').trigger("click");
    expect(wrapper.emitted("open")).toEqual([[expect.objectContaining({ id: 2 }), undefined]]);
    expect(wrapper.find('[data-testid="row-menu-2-menu"]').exists()).toBe(false);
  });

  it("点「全文翻译」：带着 translate 打开——进阅读器就直接开始整篇翻译", async () => {
    const wrapper = mountList();
    await flushPromises();

    await wrapper.find('[data-testid="row-menu-1-trigger"]').trigger("click");
    await wrapper.find('[data-testid="row-menu-1-translate"]').trigger("click");
    expect(wrapper.emitted("open")).toEqual([
      [expect.objectContaining({ id: 1 }), { translate: true }],
    ]);
  });

  it("点外面、Esc 收起；打开另一行的菜单时这一行的收起", async () => {
    const wrapper = mountList();
    await flushPromises();

    await wrapper.find('[data-testid="row-menu-1-trigger"]').trigger("click");
    // 点另一行的「…」：先按下（第一行的菜单收起），再点开。
    document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    await flushPromises();
    expect(wrapper.find('[data-testid="row-menu-1-menu"]').exists()).toBe(false);
    await wrapper.find('[data-testid="row-menu-2-trigger"]').trigger("click");
    expect(wrapper.find('[data-testid="row-menu-2-menu"]').exists()).toBe(true);

    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushPromises();
    expect(wrapper.find('[data-testid="row-menu-2-menu"]').exists()).toBe(false);
    // 收起菜单不等于打开文献。
    expect(wrapper.emitted("open")).toBeUndefined();
  });

  it("点行本身（不是「…」）照常打开文献", async () => {
    const wrapper = mountList();
    await flushPromises();

    await wrapper.find('[data-testid="paper-row-2"]').trigger("click");
    expect(wrapper.emitted("open")).toEqual([[expect.objectContaining({ id: 2 })]]);
  });
});

describe("PaperLibrary 一期收尾 S1：导入落点跟随选中的目录", () => {
  async function importViaButton(wrapper: ReturnType<typeof mount>) {
    mocks.pickPdfFiles.mockResolvedValue(["/a/new.pdf"]);
    mocks.importPdfs.mockResolvedValue([{ status: "added", paperId: 11 }]);
    await wrapper.find('[data-testid="import-button"]').trigger("click");
    await flushPromises();
  }

  it("选中某目录时，导入落点带上该目录 id", async () => {
    const wrapper = mount(PaperLibrary, { props: { scope: { kind: "collection", id: 3 } } });
    await flushPromises();

    await importViaButton(wrapper);

    expect(mocks.importPdfs).toHaveBeenCalledWith(["/a/new.pdf"], 3);
  });

  it("全部文献 / 未分组范围（及日后的智能视图）落点是未分组（null）", async () => {
    const wrapper = mount(PaperLibrary); // 默认 scope = 全部文献
    await flushPromises();
    await importViaButton(wrapper);
    expect(mocks.importPdfs).toHaveBeenCalledWith(["/a/new.pdf"], null);

    await wrapper.setProps({ scope: { kind: "unassigned" } });
    await flushPromises();
    await importViaButton(wrapper);
    expect(mocks.importPdfs).toHaveBeenLastCalledWith(["/a/new.pdf"], null);
  });

  it("换选别的目录后再导入，落点跟着换", async () => {
    const wrapper = mount(PaperLibrary, { props: { scope: { kind: "collection", id: 3 } } });
    await flushPromises();
    await importViaButton(wrapper);
    expect(mocks.importPdfs).toHaveBeenLastCalledWith(["/a/new.pdf"], 3);

    await wrapper.setProps({ scope: { kind: "collection", id: 8 } });
    await flushPromises();
    await importViaButton(wrapper);
    expect(mocks.importPdfs).toHaveBeenLastCalledWith(["/a/new.pdf"], 8);
  });
});

describe("PaperLibrary 一期收尾 S2：添加时间显示本地时间", () => {
  it("库里的 UTC 时间戳按本地时区显示，不再是原样的 UTC 字符串", async () => {
    mocks.listPapers.mockResolvedValue([
      paper({ id: 1, title: "TZ", createdAt: "2026-12-24 12:00:00" }),
    ]);
    const wrapper = mount(PaperLibrary);
    await flushPromises();

    const row = wrapper.find('[data-testid="paper-row-1"]');
    expect(row.text()).toContain("2026-12-24 20:00:00"); // UTC+8
    expect(row.text()).not.toContain("2026-12-24 12:00:00");
  });
});

describe("PaperLibrary 二期 E0：检索走全文检索（fts_search）", () => {
  const fixtures = () => [
    paper({ id: 1, title: "Attention Is All You Need", authors: "Vaswani et al.", year: 2017 }),
    paper({ id: 2, title: "Deep Residual Learning", authors: "Kaiming He", year: 2015 }),
    paper({ id: 3, title: "知识图谱综述", authors: "张三", year: 2023 }),
  ];

  async function mounted() {
    mocks.listPapers.mockResolvedValue(fixtures());
    const wrapper = mount(PaperLibrary);
    await flushPromises();
    return wrapper;
  }

  /** 走完检索防抖（250ms）并让 FTS 的结果落进状态。 */
  async function settleDebounce(): Promise<void> {
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
  }

  beforeEach(() => {
    ftsMocks.ftsSearch.mockReset();
    ftsMocks.ftsSearch.mockResolvedValue([]);
  });

  it("FTS 命中的文献进列表（哪怕标题、作者里都没有这个词，比如笔记命中）", async () => {
    vi.useFakeTimers();
    const wrapper = await mounted();
    ftsMocks.ftsSearch.mockResolvedValue([
      {
        paperId: 3,
        title: "知识图谱综述",
        field: "note",
        snippet: "笔记里提到了「跨模态」",
        page: 2,
      },
    ]);

    await wrapper.find('[data-testid="search-input"]').setValue("跨模态");
    await settleDebounce();

    expect(ftsMocks.ftsSearch).toHaveBeenCalledWith("跨模态", 50);
    expect(wrapper.find('[data-testid="paper-row-3"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="paper-row-1"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="search-count"]').text()).toContain("1 / 3");
    vi.useRealTimers();
  });

  it("FTS 片段里「」包着的词在标题、作者上高亮", async () => {
    vi.useFakeTimers();
    const wrapper = await mounted();
    ftsMocks.ftsSearch.mockResolvedValue([
      {
        paperId: 1,
        title: "Attention Is All You Need",
        field: "title",
        snippet: "标题里的「attention」命中",
        page: null,
      },
    ]);

    await wrapper.find('[data-testid="search-input"]').setValue("att");
    await settleDebounce();

    const marks = wrapper.findAll('[data-testid="search-highlight"]');
    expect(marks.length).toBeGreaterThan(0);
    expect(marks[0].text().toLowerCase()).toContain("attention");
    // 没有命中词的文献不渲染 mark。
    expect(wrapper.find('[data-testid="paper-row-2"] mark').exists()).toBe(false);
    vi.useRealTimers();
  });

  it("FTS 不可用时退回本地的标题 / 作者 / 年份过滤，之后不再反复试", async () => {
    vi.useFakeTimers();
    const wrapper = await mounted();
    ftsMocks.ftsSearch.mockRejectedValue(new Error("不在 Tauri 里"));

    await wrapper.find('[data-testid="search-input"]').setValue("kaiming");
    await settleDebounce();

    expect(wrapper.find('[data-testid="paper-row-2"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="paper-row-1"]').exists()).toBe(false);

    await wrapper.find('[data-testid="search-input"]').setValue("attention");
    await settleDebounce();
    expect(ftsMocks.ftsSearch).toHaveBeenCalledTimes(1);

    // 清空之后重新可用。
    await wrapper.find('[data-testid="search-input"]').setValue("");
    await settleDebounce();
    await wrapper.find('[data-testid="search-input"]').setValue("2023");
    await settleDebounce();
    expect(ftsMocks.ftsSearch).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-testid="paper-row-3"]').exists()).toBe(true);
    vi.useRealTimers();
  });

  it("检索词清空时回到全量，防抖里在途的那次结果不生效", async () => {
    vi.useFakeTimers();
    const wrapper = await mounted();
    ftsMocks.ftsSearch.mockResolvedValue([
      { paperId: 1, title: "Attention", field: "title", snippet: "「attention」", page: null },
    ]);

    await wrapper.find('[data-testid="search-input"]').setValue("atten");
    await wrapper.find('[data-testid="search-input"]').setValue("");
    await settleDebounce();

    expect(wrapper.findAll('[data-testid^="paper-row-"]').length).toBe(3);
    expect(wrapper.find('[data-testid="search-count"]').exists()).toBe(false);
    vi.useRealTimers();
  });
});
