import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseRules } from "../../../testUtils/cssRules";
import CollectionTreeNode from "../CollectionTreeNode.vue";
import LibrarySidebar from "../../layout/LibrarySidebar.vue";
import { buildCollectionTree, type Collection, type PaperScope } from "../../../api/collections";
import type { PaperRecord } from "../../../api/library";
import { attachPapers, papersByCollection } from "../tree";
import { clearToasts, toasts } from "../../../toast";
import { fileDrag } from "../../../fileDrop";

// 聚焦类用例会把组件挂到真实文档上（不挂在文档里 focus() 不生效），用完必须摘掉。
enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({
  listCollections: vi.fn(),
  createCollection: vi.fn(),
  renameCollection: vi.fn(),
  deleteCollectionPreview: vi.fn(),
  deleteCollection: vi.fn(),
  movePaper: vi.fn(),
  listPapers: vi.fn(),
  importPdfs: vi.fn(),
  pickPdfFiles: vi.fn(),
}));

vi.mock("../../../api/library", () => ({
  movePaper: mocks.movePaper,
  listPapers: mocks.listPapers,
  importPdfs: mocks.importPdfs,
  pickPdfFiles: mocks.pickPdfFiles,
  filterPdfPaths: (paths: string[]) => paths.filter((p) => p.toLowerCase().endsWith(".pdf")),
}));

// 左栏的「科研对话」分组（三期 R4/T3）在 R5-A/A2 移到了右栏 AI 助手的历史会话区；
// 左栏不再读 ai/store（相关用例已删，见 P3R5A 验收报告）。

vi.mock("../../../api/collections", () => ({
  listCollections: mocks.listCollections,
  createCollection: mocks.createCollection,
  renameCollection: mocks.renameCollection,
  deleteCollectionPreview: mocks.deleteCollectionPreview,
  deleteCollection: mocks.deleteCollection,
  buildCollectionTree: (collections: Collection[]) => {
    // 用真实实现（本模块内联同样逻辑，避免 mock 掉组树函数）
    const childrenOf = new Map<number | null, Collection[]>();
    for (const c of collections) {
      const bucket = childrenOf.get(c.parentId) ?? [];
      bucket.push(c);
      childrenOf.set(c.parentId, bucket);
    }
    const build = (parentId: number | null): { id: number; name: string; children: unknown[] }[] =>
      (childrenOf.get(parentId) ?? []).map((n) => ({
        id: n.id,
        name: n.name,
        children: build(n.id),
      }));
    return build(null);
  },
}));

const treeFixture = [
  { id: 1, name: "机器学习", parentId: null },
  { id: 2, name: "Transformer", parentId: 1 },
  { id: 3, name: "GAN", parentId: 1 },
  { id: 4, name: "密码学", parentId: null },
];

beforeEach(() => {
  // resetAllMocks 而不是 clearAllMocks：上一个用例没消费完的 mockResolvedValueOnce 会串到下一个用例，
  // 一处失败会连带后面全红、看不出真正的问题。
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.listCollections.mockResolvedValue(treeFixture);
  mocks.listPapers.mockResolvedValue([]);
  clearToasts();
  fileDrag.active = false;
  fileDrag.collectionId = null;
});

describe("buildCollectionTree（纯函数）", () => {
  it("把平铺列表组装成嵌套树，孤儿节点丢弃", () => {
    const withOrphan = [...treeFixture, { id: 99, name: "孤儿", parentId: 404 }];
    const tree = buildCollectionTree(withOrphan);
    expect(tree.map((n) => n.name)).toEqual(["机器学习", "密码学"]);
    const ml = tree[0];
    expect(ml.children.map((c) => c.name)).toEqual(["Transformer", "GAN"]);
    expect(ml.children[0].children).toEqual([]);
  });
});

describe("混排树的拼装（R6-A/E2 纯函数）", () => {
  const paper = (id: number, collectionId: number | null): PaperRecord => ({
    id,
    collectionId,
    title: `文献${id}`,
    authors: "",
    year: 2020,
    journal: "",
    remarks: "",
    filePath: `papers/${id}.pdf`,
    currentPage: 1,
    totalPages: null,
    progressPercent: null,
    createdAt: "2026-12-24 12:00:00",
  });

  it("每个目录挂上直属文献（子目录里的不算）；未分组的留在根层", () => {
    const papers = [paper(9, 1), paper(10, 2), paper(11, 2), paper(12, null)];
    const buckets = papersByCollection(papers);
    const tree = attachPapers(buildCollectionTree(treeFixture), buckets);
    expect(tree.map((node) => node.id)).toEqual([1, 4]);
    expect(tree[0].papers.map((p) => p.id)).toEqual([9]);
    expect(tree[0].children[0].papers.map((p) => p.id)).toEqual([10, 11]);
    expect(tree[1].papers).toEqual([]);
    // 未分组的不进任何桶（左栏单独排根层）。
    expect(buckets.has(0) || buckets.keys().next().value === null).toBe(false);
  });
});

describe("CollectionTreeNode", () => {
  const node = () => ({
    id: 1,
    name: "机器学习",
    papers: [] as PaperRecord[],
    children: [
      { id: 2, name: "Transformer", papers: [] as PaperRecord[], children: [] },
      { id: 3, name: "GAN", papers: [] as PaperRecord[], children: [] },
    ],
  });

  it("递归渲染子节点，点击行 emit select", async () => {
    const wrapper = mount(CollectionTreeNode, {
      props: { node: node(), selected: { kind: "all" } },
    });
    expect(wrapper.find('[data-testid="collection-node-1"]').text()).toContain("机器学习");
    expect(wrapper.find('[data-testid="collection-node-2"]').text()).toContain("Transformer");
    expect(wrapper.find('[data-testid="collection-node-3"]').exists()).toBe(true);

    await wrapper.find('[data-testid="collection-node-2"]').trigger("click");
    expect(wrapper.emitted("select")?.[0]).toEqual([{ kind: "collection", id: 2 }]);
  });

  it("选中目录高亮", () => {
    const wrapper = mount(CollectionTreeNode, {
      props: { node: node(), selected: { kind: "collection", id: 3 } },
    });
    const row = wrapper.find('[data-testid="collection-node-3"]');
    expect(row.classes()).toContain("selected");
  });

  it("新建子目录：点 + 输入回车 emit create-child", async () => {
    const wrapper = mountNode();
    await wrapper.find('[data-testid="collection-add-1"]').trigger("click");
    // 一出现焦点就在输入框里：不用先点进去就能打字
    expect(document.activeElement).toBe(wrapper.find('[data-testid="collection-input-1"]').element);
    await wrapper.find('[data-testid="collection-input-1"]').setValue("新方向");
    await wrapper.find('[data-testid="collection-input-1"]').trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("create-child")?.[0]).toEqual([1, "新方向"]);
  });

  it("重命名：预填旧名并全选，回车 emit rename；ESC 取消", async () => {
    const wrapper = mountNode();
    await wrapper.find('[data-testid="collection-rename-1"]').trigger("click");
    const input = wrapper.find('[data-testid="collection-rename-input-1"]');
    expect((input.element as HTMLInputElement).value).toBe("机器学习");
    expect((input.element as HTMLInputElement).selectionStart).toBe(0);
    expect((input.element as HTMLInputElement).selectionEnd).toBe("机器学习".length);
    await input.setValue("改个名");
    await input.trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("rename")?.[0]).toEqual([1, "改个名"]);

    // ESC 取消不发事件
    await wrapper.find('[data-testid="collection-rename-1"]').trigger("click");
    const input2 = wrapper.find('[data-testid="collection-rename-input-1"]');
    await input2.setValue("再改");
    await input2.trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("rename")).toHaveLength(1);
    expect(wrapper.find('[data-testid="collection-rename-input-1"]').exists()).toBe(false);
  });

  it("删除按钮 emit delete-request", async () => {
    const wrapper = mountNode();
    await wrapper.find('[data-testid="collection-delete-1"]').trigger("click");
    expect(wrapper.emitted("delete-request")?.[0]).toEqual([1]);
  });

  it("v0.4.7：行内「导入文献到此目录」按钮 28×28，点击 emit import-request", async () => {
    const wrapper = mountNode();
    const button = wrapper.find('[data-testid="collection-import-1"]');
    expect(button.exists()).toBe(true);
    expect(button.attributes("title")).toBe("导入文献到此目录");
    expect(button.element.className).toContain("import-action");

    await button.trigger("click");
    expect(wrapper.emitted("import-request")?.[0]).toEqual([1]);
  });

  it("v0.4.7：右键菜单有「导入文献到此目录…」，选它 emit import-request", async () => {
    const wrapper = mountNode();
    await wrapper.find('[data-testid="collection-node-1"]').trigger("contextmenu", {
      clientX: 120,
      clientY: 80,
    });
    const item = wrapper.find('[data-testid="collection-menu-1-import"]');
    expect(item.exists()).toBe(true);
    expect(item.text()).toContain("导入文献到此目录");
    await item.trigger("click");
    expect(wrapper.emitted("import-request")?.[0]).toEqual([1]);
  });

  it("v0.4.7：系统文件拖到目录行时按 fileDrag 高亮该行", async () => {
    const wrapper = mountNode();
    const row = wrapper.find('[data-testid="collection-node-1"]');
    expect(row.classes()).not.toContain("drop-hover");

    fileDrag.active = true;
    fileDrag.collectionId = 1;
    await flushPromises();
    expect(row.classes()).toContain("drop-hover");
  });

  it("v0.4.6 #5：双击 / F2 / 右键「重命名」都能开始；没有叉号、不新增行", async () => {
    const wrapper = mountNode();
    const row = wrapper.find('[data-testid="collection-node-1"]');
    // 行里本来只有名字，没有输入框、没有叉号。
    expect(wrapper.find('[data-testid="collection-rename-input-1"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="collection-rename-input-1-cancel"]').exists()).toBe(false);

    await row.trigger("dblclick");
    expect(wrapper.find('[data-testid="collection-rename-input-1"]').exists()).toBe(true);
    // 原位：输入框就是行里名字那一块（在行内），不是行外另起一行。
    expect(
      wrapper
        .find('[data-testid="collection-node-1"] [data-testid="collection-rename-input-1"]')
        .exists(),
    ).toBe(true);
    expect(wrapper.find('[data-testid="collection-rename-input-1-cancel"]').exists()).toBe(false);
    await wrapper.find('[data-testid="collection-rename-input-1"]').trigger("keydown", {
      key: "Escape",
    });
    expect(wrapper.find('[data-testid="collection-rename-input-1"]').exists()).toBe(false);

    await row.trigger("keydown", { key: "F2" });
    expect(wrapper.find('[data-testid="collection-rename-input-1"]').exists()).toBe(true);
    await wrapper.find('[data-testid="collection-rename-input-1"]').trigger("keydown", {
      key: "Escape",
    });

    await row.trigger("contextmenu", { clientX: 120, clientY: 80 });
    expect(wrapper.find('[data-testid="collection-menu-1"]').exists()).toBe(true);
    await wrapper.find('[data-testid="collection-menu-1-rename"]').trigger("click");
    expect(wrapper.find('[data-testid="collection-rename-input-1"]').exists()).toBe(true);
  });

  it("v0.4.6 #5：空名 / 同名 / 非法字符还原 + toast（回车留着改，失焦关掉还原）", async () => {
    const validate = (name: string) =>
      name === ""
        ? "名称不能为空"
        : name === "Transformer"
          ? "已有同名目录"
          : name.includes("/")
            ? '名称不能包含 / \\ : * ? " < > |'
            : "";
    const wrapper = mount(CollectionTreeNode, {
      props: {
        node: {
          id: 1,
          name: "机器学习",
          papers: [],
          children: [{ id: 2, name: "Transformer", papers: [], children: [] }],
        },
        selected: { kind: "all" } as PaperScope,
        validateRename: validate,
      },
      attachTo: document.body,
    });
    const input = () => wrapper.find('[data-testid="collection-rename-input-1"]');
    await wrapper.find('[data-testid="collection-node-1"]').trigger("dblclick");

    await input().setValue("   ");
    await input().trigger("keydown", { key: "Enter" });
    // 回车：留在输入框里改，红框 + 名字还原成旧名；toast 说原因。
    expect(input().exists()).toBe(true);
    expect(input().attributes("aria-invalid")).toBe("true");
    expect((input().element as HTMLInputElement).value).toBe("机器学习");
    expect(toasts.items.map((item) => item.message)).toContain("名称不能为空");

    await input().setValue("Transformer");
    await input().trigger("keydown", { key: "Enter" });
    expect(toasts.items.map((item) => item.message)).toContain("已有同名目录");
    expect(wrapper.emitted("rename")).toBeUndefined();

    await input().setValue("a/b");
    await input().trigger("keydown", { key: "Enter" });
    expect(toasts.items.map((item) => item.message).join("\n")).toContain("/");

    // 失焦：关掉还原，名字还是旧的。
    await input().trigger("blur");
    expect(input().exists()).toBe(false);
    expect(wrapper.emitted("rename")).toBeUndefined();
    expect(wrapper.find('[data-testid="collection-node-1"]').text()).toContain("机器学习");
  });

  it("v0.4.6 #5：Tab 提交；输入法组字时的 Enter 不提交", async () => {
    const wrapper = mountNode();
    await wrapper.find('[data-testid="collection-rename-1"]').trigger("click");
    const input = wrapper.find('[data-testid="collection-rename-input-1"]');
    await input.setValue("Tab 改名");
    await input.trigger("keydown", { key: "Tab" });
    expect(wrapper.emitted("rename")?.[0]).toEqual([1, "Tab 改名"]);

    await wrapper.find('[data-testid="collection-rename-1"]').trigger("click");
    const input2 = wrapper.find('[data-testid="collection-rename-input-1"]');
    await input2.setValue("中文");
    await input2.trigger("keydown", { key: "Enter", isComposing: true });
    expect(wrapper.emitted("rename")).toHaveLength(1);
    // WebKit 组字结束那一下不带 isComposing，只留 keyCode 229：也不提交。
    await input2.trigger("keydown", { key: "Enter", keyCode: 229 });
    expect(wrapper.emitted("rename")).toHaveLength(1);
    await input2.trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("rename")?.[1]).toEqual([1, "中文"]);
  });
});

function mountNode() {
  return mount(CollectionTreeNode, {
    props: {
      node: {
        id: 1,
        name: "机器学习",
        papers: [],
        children: [
          { id: 2, name: "Transformer", papers: [], children: [] },
          { id: 3, name: "GAN", papers: [], children: [] },
        ],
      },
      selected: { kind: "all" } as PaperScope,
    },
    attachTo: document.body,
  });
}

describe("M7 F2：新建目录的输入框可以取消", () => {
  const inputOf = (wrapper: ReturnType<typeof mountNode>) =>
    wrapper.find('[data-testid="collection-input-1"]');

  it("子目录：× 关掉输入框，不建目录；下次打开是空的", async () => {
    const wrapper = mountNode();
    await wrapper.find('[data-testid="collection-add-1"]').trigger("click");
    await inputOf(wrapper).setValue("敲了一半");

    await wrapper.find('[data-testid="collection-input-1-cancel"]').trigger("click");
    expect(wrapper.emitted("create-child")).toBeUndefined();
    expect(inputOf(wrapper).exists()).toBe(false);

    await wrapper.find('[data-testid="collection-add-1"]').trigger("click");
    expect((inputOf(wrapper).element as HTMLInputElement).value).toBe("");
  });

  it("子目录：Esc 取消（输入框出现时没点进去也行）", async () => {
    const wrapper = mountNode();
    await wrapper.find('[data-testid="collection-add-1"]').trigger("click");
    await inputOf(wrapper).trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("create-child")).toBeUndefined();
    expect(inputOf(wrapper).exists()).toBe(false);
  });

  it("子目录：点外面（失焦）取消，敲了名字也不建", async () => {
    const wrapper = mountNode();
    await wrapper.find('[data-testid="collection-add-1"]').trigger("click");
    await inputOf(wrapper).setValue("点外面之前敲的");
    await inputOf(wrapper).trigger("blur");
    expect(wrapper.emitted("create-child")).toBeUndefined();
    expect(inputOf(wrapper).exists()).toBe(false);
  });

  it("子目录：什么都没输就回车，只关掉输入框", async () => {
    const wrapper = mountNode();
    await wrapper.find('[data-testid="collection-add-1"]').trigger("click");
    await inputOf(wrapper).trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("create-child")).toBeUndefined();
    expect(inputOf(wrapper).exists()).toBe(false);
  });

  it("重命名：点外面算确认；Esc 还原（原位输入框没有叉号）", async () => {
    const wrapper = mountNode();
    await wrapper.find('[data-testid="collection-rename-1"]').trigger("click");
    const renameInput = wrapper.find('[data-testid="collection-rename-input-1"]');
    await renameInput.setValue("点外面确认");
    await renameInput.trigger("blur");
    expect(wrapper.emitted("rename")?.[0]).toEqual([1, "点外面确认"]);

    await wrapper.find('[data-testid="collection-rename-1"]').trigger("click");
    const again = wrapper.find('[data-testid="collection-rename-input-1"]');
    await again.setValue("按 Esc 取消");
    await again.trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("rename")).toHaveLength(1);
    expect(wrapper.find('[data-testid="collection-rename-input-1"]').exists()).toBe(false);
  });

  it("根目录：× / Esc / 点外面都不调新建接口，再打开不带旧草稿", async () => {
    const wrapper = mount(LibrarySidebar, {
      props: { selected: { kind: "all" } },
      attachTo: document.body,
    });
    await flushPromises();
    const input = () => wrapper.find('[data-testid="root-collection-input"]');
    const open = async () => {
      await wrapper.find('[data-testid="create-root-collection"]').trigger("click");
      expect(document.activeElement).toBe(input().element);
    };

    await open();
    await input().setValue("草稿一");
    await wrapper.find('[data-testid="root-collection-input-cancel"]').trigger("click");
    expect(input().exists()).toBe(false);

    await open();
    expect((input().element as HTMLInputElement).value).toBe("");
    await input().trigger("keydown", { key: "Escape" });
    expect(input().exists()).toBe(false);

    await open();
    await input().setValue("草稿三");
    await input().trigger("blur");
    expect(input().exists()).toBe(false);

    expect(mocks.createCollection).not.toHaveBeenCalled();
  });
});

describe("LibrarySidebar", () => {
  it("渲染固定项与目录树，点击切换范围；「未分组」伪目录删了（v0.4 R1/T3）", async () => {
    const wrapper = mount(LibrarySidebar, { props: { selected: { kind: "all" } } });
    await flushPromises();

    expect(wrapper.find('[data-testid="scope-all"]').exists()).toBe(true);
    // 无归属文献直接排根层（R6-A/E2），「未分组」伪目录删了（v0.4 R1/T3）。
    expect(wrapper.find('[data-testid="scope-unassigned"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain("未分组");
    expect(wrapper.find('[data-testid="collection-node-2"]').text()).toContain("Transformer");

    await wrapper.find('[data-testid="collection-node-4"]').trigger("click");
    expect(wrapper.emitted("select")?.[0]).toEqual([{ kind: "collection", id: 4 }]);
  });

  it("根级新建目录：输入回车调 API 并刷新树", async () => {
    mocks.createCollection.mockResolvedValue({ id: 5, name: "新根", parentId: null });
    mocks.listCollections
      .mockResolvedValueOnce(treeFixture)
      .mockResolvedValueOnce([...treeFixture, { id: 5, name: "新根", parentId: null }]);

    const wrapper = mount(LibrarySidebar, { props: { selected: { kind: "all" } } });
    await flushPromises();

    await wrapper.find('[data-testid="create-root-collection"]').trigger("click");
    await wrapper.find('[data-testid="root-collection-input"]').setValue("新根");
    await wrapper
      .find('[data-testid="root-collection-input"]')
      .trigger("keydown", { key: "Enter" });
    await flushPromises();

    expect(mocks.createCollection).toHaveBeenCalledWith(null, "新根");
    expect(wrapper.find('[data-testid="collection-node-5"]').text()).toContain("新根");
    expect(wrapper.emitted("changed")).toHaveLength(1);
  });

  it("v0.4.7：目录行的导入入口选文件后，逐文件导入到该目录并刷新树", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/paper.pdf"]);
    mocks.importPdfs.mockResolvedValue([{ status: "added", paperId: 9 }]);
    const wrapper = mount(LibrarySidebar, { props: { selected: { kind: "all" } } });
    await flushPromises();

    await wrapper.find('[data-testid="collection-import-1"]').trigger("click");
    await flushPromises();

    expect(mocks.importPdfs).toHaveBeenCalledWith(["/a/paper.pdf"], 1);
    // 导入成功后树重读（文献数要变）。
    expect(mocks.listCollections).toHaveBeenCalled();
  });

  it("删除目录：级联提示含子目录与文献数，确认后调用删除并刷新", async () => {
    mocks.deleteCollectionPreview.mockResolvedValue({ subdirectoryCount: 2, paperCount: 3 });
    mocks.deleteCollection.mockResolvedValue(undefined);
    mocks.listCollections
      .mockResolvedValueOnce(treeFixture)
      .mockResolvedValueOnce([treeFixture[3]]); // 机器学习子树没了

    const wrapper = mount(LibrarySidebar, { props: { selected: { kind: "all" } } });
    await flushPromises();

    await wrapper.find('[data-testid="collection-delete-1"]').trigger("click");
    await flushPromises();

    const dialog = wrapper.find('[data-testid="confirm-dialog"]');
    expect(dialog.exists()).toBe(true);
    expect(dialog.text()).toContain("机器学习");
    expect(dialog.text()).toContain("2 个子目录");
    expect(dialog.text()).toContain("3 篇文献");

    await wrapper.find('[data-testid="confirm-ok"]').trigger("click");
    await flushPromises();

    expect(mocks.deleteCollection).toHaveBeenCalledWith(1);
    expect(wrapper.find('[data-testid="collection-node-1"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="collection-node-4"]').exists()).toBe(true);
    expect(wrapper.emitted("changed")).toHaveLength(1);
  });

  it("删除当前选中的目录后退回全部文献", async () => {
    mocks.deleteCollectionPreview.mockResolvedValue({ subdirectoryCount: 0, paperCount: 0 });
    mocks.deleteCollection.mockResolvedValue(undefined);
    mocks.listCollections
      .mockResolvedValueOnce(treeFixture)
      .mockResolvedValueOnce([treeFixture[3]]);

    const wrapper = mount(LibrarySidebar, {
      props: { selected: { kind: "collection", id: 1 } },
    });
    await flushPromises();

    await wrapper.find('[data-testid="collection-delete-1"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="confirm-ok"]').trigger("click");
    await flushPromises();

    const selects = wrapper.emitted("select");
    expect(selectes(selects)).toEqual([{ kind: "all" }]);
  });

  it("取消删除不调用 API", async () => {
    mocks.deleteCollectionPreview.mockResolvedValue({ subdirectoryCount: 0, paperCount: 0 });
    const wrapper = mount(LibrarySidebar, { props: { selected: { kind: "all" } } });
    await flushPromises();

    await wrapper.find('[data-testid="collection-delete-4"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="confirm-cancel"]').trigger("click");

    expect(mocks.deleteCollection).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="confirm-dialog"]').exists()).toBe(false);
  });
});

// 小工具：取 emitted("select") 的扁平载荷
function selectes(selects: unknown[][] | undefined) {
  return (selects ?? []).map((args) => args[0]);
}

describe("T3.3 拖拽移动", () => {
  function fakeDataTransfer(carry: Record<string, string>) {
    return {
      getData: (type: string) => carry[type] ?? "",
      setData: (type: string, value: string) => {
        carry[type] = value;
      },
      effectAllowed: "all",
    };
  }

  it("树节点接收 drop：读取拖拽数据并 emit drop-paper", async () => {
    const node = { id: 5, name: "目标目录", papers: [], children: [] };
    const wrapper = mount(CollectionTreeNode, {
      props: { node, selected: { kind: "all" } },
    });
    await wrapper
      .find('[data-testid="collection-node-5"]')
      .trigger("drop", { dataTransfer: fakeDataTransfer({ "application/x-paper-id": "7" }) });
    expect(wrapper.emitted("drop-paper")?.[0]).toEqual([5, 7]);
  });

  it("拖到目录节点：调用 movePaper 并 emit changed（列表刷新）", async () => {
    const wrapper = mount(LibrarySidebar, { props: { selected: { kind: "all" } } });
    await flushPromises();

    await wrapper
      .find('[data-testid="collection-node-1"]')
      .trigger("drop", { dataTransfer: fakeDataTransfer({ "application/x-paper-id": "7" }) });
    await flushPromises();

    expect(mocks.movePaper).toHaveBeenCalledWith(7, 1);
    expect(wrapper.emitted("changed")).toBeTruthy();
  });

  it("「未分组」行删了（v0.4 R1/T3）：树里没有移出目录的拖放落点，drop 非文献数据不调 movePaper", async () => {
    const wrapper = mount(LibrarySidebar, { props: { selected: { kind: "all" } } });
    await flushPromises();

    // 行没了。
    expect(wrapper.find('[data-testid="scope-unassigned"]').exists()).toBe(false);
    // 树节点上的 drop 还是老行为：非文献数据不调 movePaper（拖到目录移动的用例在上面）。
    await wrapper
      .find('[data-testid="collection-node-1"]')
      .trigger("drop", { dataTransfer: fakeDataTransfer({ "text/plain": "not a paper" }) });
    await flushPromises();

    expect(mocks.movePaper).not.toHaveBeenCalled();
  });
});

describe("R6-A/E2：目录与文献同层混排的展开列表（替代 R5/C1 的访达式分栏）", () => {
  const record = (
    id: number,
    title: string,
    overrides: Partial<PaperRecord> = {},
  ): PaperRecord => ({
    id,
    collectionId: 1,
    title,
    authors: "",
    year: 2020,
    journal: "",
    remarks: "",
    filePath: `papers/${id}.pdf`,
    currentPage: 1,
    totalPages: null,
    progressPercent: null,
    createdAt: "2026-12-24 12:00:00",
    ...overrides,
  });

  /** 一套混排样本：机器学习直属一篇、Transformer 里两篇、根层一篇未分组。 */
  const samplePapers = () => [
    record(9, "Attention Is All You Need", { collectionId: 1, year: 2017 }),
    record(10, "FlashAttention", { collectionId: 2 }),
    record(11, "GAN 的老综述", { collectionId: 3 }),
    record(12, "未分组的散篇", { collectionId: null }),
  ];

  it("目录行内展开：子目录在前、直属文献在后，计数是直属文献数；未分组的文献排根层", async () => {
    mocks.listPapers.mockResolvedValue(samplePapers());
    const wrapper = mount(LibrarySidebar, { props: { selected: { kind: "all" } } });
    await flushPromises();

    // 目录行带着文件夹图标与直属文献数（子目录里的不算）。
    expect(wrapper.find('[data-testid="collection-node-1"]').text()).toContain("机器学习");
    expect(wrapper.find('[data-testid="collection-count-1"]').text()).toBe("1");
    expect(wrapper.find('[data-testid="collection-count-2"]').text()).toBe("1");
    // 展开后：子目录（Transformer / GAN）在前，直属文献在后。
    const names = wrapper.find('[data-testid="library-sidebar"]').text().replace(/\s+/g, " ");
    expect(names.indexOf("Transformer")).toBeLessThan(names.indexOf("Attention Is All You Need"));
    expect(wrapper.find('[data-testid="tree-paper-9"]').text()).toContain(
      "Attention Is All You Need",
    );
    expect(wrapper.find('[data-testid="tree-paper-9"]').text()).toContain("2017");
    expect(wrapper.find('[data-testid="tree-paper-10"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="tree-paper-11"]').exists()).toBe(true);
    // 未分组的文献排根层，与根目录混排。
    expect(wrapper.find('[data-testid="tree-paper-12"]').text()).toContain("未分组的散篇");
    // 空目录（密码学）没有可展开的内容：不带箭头。
    expect(wrapper.find('[data-testid="collection-chev-4"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="collection-chev-1"]').exists()).toBe(true);
  });

  it("点目录行 = 原地展开 / 收起（再点一次收起）；箭头也一样，且不发 select", async () => {
    mocks.listPapers.mockResolvedValue(samplePapers());
    const wrapper = mount(LibrarySidebar, { props: { selected: { kind: "all" } } });
    await flushPromises();

    // 箭头单独点：只收起 / 展开，不发 select。
    await wrapper.find('[data-testid="collection-chev-1"]').trigger("click");
    expect(wrapper.find('[data-testid="tree-paper-9"]').exists()).toBe(false);
    await wrapper.find('[data-testid="collection-chev-1"]').trigger("click");
    expect(wrapper.find('[data-testid="tree-paper-9"]').exists()).toBe(true);
    expect(wrapper.emitted("select")).toBeUndefined();
    // 行点击：展开 / 收起的同时发 select（不在阅读时照旧切范围，R4 的语义）。
    await wrapper.find('[data-testid="collection-node-1"]').trigger("click");
    expect(wrapper.find('[data-testid="tree-paper-9"]').exists()).toBe(false);
    expect(wrapper.emitted("select")).toEqual([[{ kind: "collection", id: 1 }]]);
    await wrapper.find('[data-testid="collection-node-1"]').trigger("click");
    expect(wrapper.find('[data-testid="tree-paper-9"]').exists()).toBe(true);
    expect(wrapper.emitted("select")).toHaveLength(2);
  });

  it("点树里的一篇：发 open-paper（换文献）；正在读的那篇亮着，所在目录不再跟着亮", async () => {
    mocks.listPapers.mockResolvedValue(samplePapers());
    const wrapper = mount(LibrarySidebar, {
      props: { selected: { kind: "all" }, reading: true, readingPaperId: 10 },
    });
    await flushPromises();

    const target = samplePapers()[1]!;
    await wrapper.find('[data-testid="tree-paper-10"]').trigger("click");
    expect(wrapper.emitted("open-paper")?.[0]).toEqual([target]);
    expect(wrapper.emitted("select")).toBeUndefined();

    // 正在读的那篇亮着（选中态保留，UX1/G2）；所在目录链不再高亮（owner 意见 7：丑，已删）。
    expect(wrapper.find('[data-testid="tree-paper-10"]').classes()).toContain("selected");
    expect(wrapper.find('[data-testid="tree-paper-9"]').classes()).not.toContain("selected");
    expect(wrapper.find('[data-testid="collection-node-1"]').classes()).not.toContain(
      "highlighted",
    );
    expect(wrapper.find('[data-testid="collection-node-2"]').classes()).not.toContain(
      "highlighted",
    );
  });

  it("阅读中点目录：不发 select（不切走），只是原地展开 / 收起；点固定项也什么都不切", async () => {
    mocks.listPapers.mockResolvedValue(samplePapers());
    const wrapper = mount(LibrarySidebar, {
      props: { selected: { kind: "all" }, reading: true, readingPaperId: 9 },
    });
    await flushPromises();

    await wrapper.find('[data-testid="collection-chev-1"]').trigger("click");
    expect(wrapper.find('[data-testid="tree-paper-9"]').exists()).toBe(false);
    await wrapper.find('[data-testid="collection-node-1"]').trigger("click");
    expect(wrapper.emitted("select")).toBeUndefined();
    expect(wrapper.find('[data-testid="tree-paper-9"]').exists()).toBe(true);

    // 固定项（全部文献）在阅读时也一样：不切范围（阅读器不动）。
    await wrapper.find('[data-testid="scope-all"]').trigger("click");
    expect(wrapper.emitted("select")).toBeUndefined();

    // 不在阅读状态：行为回到原来的切范围。
    await wrapper.setProps({ reading: false });
    await wrapper.find('[data-testid="collection-node-4"]').trigger("click");
    expect(wrapper.emitted("select")?.[0]).toEqual([{ kind: "collection", id: 4 }]);
  });

  it("超长的文献名截断显示，悬停有全名（title）", async () => {
    const longTitle =
      "这是一篇名字特别长的文献：副标题也很长，长到在两百六十像素的左栏里肯定放不下";
    mocks.listPapers.mockResolvedValue([record(21, longTitle, { collectionId: null })]);
    const wrapper = mount(LibrarySidebar, { props: { selected: { kind: "all" } } });
    await flushPromises();

    const row = wrapper.find('[data-testid="tree-paper-21"]');
    expect(row.text()).toContain("名字特别长");
    expect(row.attributes("title")).toBe(longTitle);
    // CSS 的截断（ellipsis）由溢出护栏在真浏览器里量，这里只钉住有 title。
    expect(row.classes()).not.toContain("selected");
  });

  it("正在读的那篇亮（选中态）：未分组的那篇在读时，根层行亮、目录都不亮", async () => {
    mocks.listPapers.mockResolvedValue(samplePapers());
    const wrapper = mount(LibrarySidebar, {
      props: { selected: { kind: "all" }, reading: true, readingPaperId: 12 },
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="tree-paper-12"]').classes()).toContain("selected");
    expect(wrapper.find('[data-testid="collection-node-1"]').classes()).not.toContain(
      "highlighted",
    );
  });

  it("目录或文献增删后 App 调 refresh 重读（defineExpose），未分组那篇换目录会挪位置", async () => {
    mocks.listPapers
      .mockResolvedValueOnce(samplePapers())
      .mockResolvedValueOnce(
        samplePapers().map((paper) => (paper.id === 12 ? { ...paper, collectionId: 4 } : paper)),
      );
    const wrapper = mount(LibrarySidebar, { props: { selected: { kind: "all" } } });
    await flushPromises();
    expect(wrapper.find('[data-testid="tree-paper-12"]').exists()).toBe(true);

    expect(typeof wrapper.vm.refresh).toBe("function");
    await wrapper.vm.refresh();
    await flushPromises();
    // 未分组的那篇进了「密码学」（4）：根层没有了，密码学下面有了。
    expect(wrapper.find('[data-testid="tree-paper-12"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="collection-count-4"]').text()).toBe("1");
  });
});

/** 单文件组件里全部 <style> 块的规则（与 translateLayoutCss.test.ts 同款读法）。 */
function stylesOf(file: string): Map<string, Map<string, string>> {
  const source = readFileSync(resolve(process.cwd(), file), "utf8");
  const blocks = [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((match) => match[1]);
  if (blocks.length === 0) throw new Error(`${file} 里没有 <style> 块`);
  return parseRules(blocks.join("\n")).rules;
}

/**
 * 目录行操作钮的样式护栏（P5B1/A2，owner 反馈 1）。
 *
 * 「悬停时行高、名字宽度、下一行的位置都不变」是真实排版，平时由 src/__tests__/overflow/ 里的
 * 版面量尺在真浏览器里盯着；这里用规则本身再钉一道：钮在文档流外，显隐只动 opacity 与
 * pointer-events——规则被改回「悬停才 display: inline-flex」，哪怕没浏览器也会红。
 */
describe("目录行操作钮在文档流外（样式护栏）", () => {
  const styles = stylesOf("src/components/library/CollectionTreeNode.vue");

  it("行是定位基准；钮绝对定位在行的右缘，平时透明、不接指针", () => {
    // 留在行内的话，22px 的钮会把行高从 31.5 撑到 34px、名字让出 77px、下面的行整体下移。
    expect(styles.get(".node-row")?.get("position")).toBe("relative");
    const actions = styles.get(".node-actions");
    expect(actions?.get("position")).toBe("absolute");
    expect(actions?.get("display")).toBe("inline-flex");
    expect(actions?.get("opacity")).toBe("0");
    expect(actions?.get("pointer-events")).toBe("none");
    // 规则里没有 display: none 这一手（平时也照样在文档里，键盘走得到 → :focus-within 显形）。
    expect(styles.get(".node-actions")?.get("display")).not.toBe("none");
  });

  it("悬停 / 选中 / 焦点落在钮上三种情况显形：只动 opacity，不碰排版", () => {
    for (const selector of [
      ".node-row:hover .node-actions",
      ".node-row.selected .node-actions",
      ".node-row:focus-within .node-actions",
    ]) {
      const rule = styles.get(selector);
      expect(rule, `找不到规则 ${selector}`).toBeDefined();
      expect(rule!.get("opacity")).toBe("1");
      // 容器保持 click-through：垫层不挡行点击（v0.4.7 第 4 枚 28px 导入钮让垫层更宽）。
      expect(rule!.get("pointer-events")).toBeUndefined();
      // 显形的规则里只许出现这几个属性：再多一个管排版的（display / position / flex …），行就会变形。
      expect(
        [...rule!.keys()].filter((property) => !["opacity", "background"].includes(property)),
      ).toEqual([]);
    }
  });

  it("可点的是钮本身：三种显形状态下钮的 pointer-events 都是 auto，容器仍是 none", () => {
    for (const selector of [
      ".node-row:hover .node-actions .icon-btn",
      ".node-row.selected .node-actions .icon-btn",
      ".node-row:focus-within .node-actions .icon-btn",
    ]) {
      expect(styles.get(selector)?.get("pointer-events"), selector).toBe("auto");
    }
    expect(styles.get(".node-actions")?.get("pointer-events")).toBe("none");
  });

  it("钮底下垫的渐变跟着行的底色走：行有提亮时，垫层里补同一层提亮", () => {
    const plain = styles.get(".node-actions")?.get("background");
    expect(plain).toContain("var(--panel-bg) 35%");
    expect(plain).not.toContain("var(--surface");
    // 悬停浮面 / 选中暖底都是半透明的提亮：只垫面板色的话，钮底下比行底色暗一小块。
    expect(styles.get(".node-row:hover .node-actions")?.get("background")).toContain(
      "var(--surface) 35%",
    );
    expect(styles.get(".node-row.selected .node-actions")?.get("background")).toContain(
      "var(--surface-warm) 35%",
    );
  });
});
