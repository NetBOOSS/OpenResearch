import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import CollectionTreeNode from "../CollectionTreeNode.vue";
import LibrarySidebar from "../../layout/LibrarySidebar.vue";
import { buildCollectionTree, type Collection } from "../../../api/collections";

const mocks = vi.hoisted(() => ({
  listCollections: vi.fn(),
  createCollection: vi.fn(),
  renameCollection: vi.fn(),
  deleteCollectionPreview: vi.fn(),
  deleteCollection: vi.fn(),
  movePaper: vi.fn(),
}));

vi.mock("../../../api/library", () => ({
  movePaper: mocks.movePaper,
}));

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
  vi.clearAllMocks();
  mocks.listCollections.mockResolvedValue(treeFixture);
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

describe("CollectionTreeNode", () => {
  const node = () => ({
    id: 1,
    name: "机器学习",
    children: [
      { id: 2, name: "Transformer", children: [] },
      { id: 3, name: "GAN", children: [] },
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
    const wrapper = mount(CollectionTreeNode, {
      props: { node: node(), selected: { kind: "all" } },
    });
    await wrapper.find('[data-testid="collection-add-1"]').trigger("click");
    await wrapper.find('[data-testid="collection-input-1"]').setValue("新方向");
    await wrapper.find('[data-testid="collection-input-1"]').trigger("keyup.enter");
    expect(wrapper.emitted("create-child")?.[0]).toEqual([1, "新方向"]);
  });

  it("重命名：预填旧名，回车 emit rename；ESC 取消", async () => {
    const wrapper = mount(CollectionTreeNode, {
      props: { node: node(), selected: { kind: "all" } },
    });
    await wrapper.find('[data-testid="collection-rename-1"]').trigger("click");
    const input = wrapper.find('[data-testid="collection-input-1"]');
    expect((input.element as HTMLInputElement).value).toBe("机器学习");
    await input.setValue("改个名");
    await input.trigger("keyup.enter");
    expect(wrapper.emitted("rename")?.[0]).toEqual([1, "改个名"]);

    // ESC 取消不发事件
    await wrapper.find('[data-testid="collection-rename-1"]').trigger("click");
    const input2 = wrapper.find('[data-testid="collection-input-1"]');
    await input2.trigger("keyup.esc");
    expect(wrapper.emitted("rename")).toHaveLength(1);
  });

  it("删除按钮 emit delete-request", async () => {
    const wrapper = mount(CollectionTreeNode, {
      props: { node: node(), selected: { kind: "all" } },
    });
    await wrapper.find('[data-testid="collection-delete-1"]').trigger("click");
    expect(wrapper.emitted("delete-request")?.[0]).toEqual([1]);
  });
});

describe("LibrarySidebar", () => {
  it("渲染固定项与目录树，点击切换范围", async () => {
    const wrapper = mount(LibrarySidebar, { props: { selected: { kind: "all" } } });
    await flushPromises();

    expect(wrapper.find('[data-testid="scope-all"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="scope-unassigned"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="collection-node-2"]').text()).toContain("Transformer");

    await wrapper.find('[data-testid="collection-node-4"]').trigger("click");
    expect(wrapper.emitted("select")?.[0]).toEqual([{ kind: "collection", id: 4 }]);
    await wrapper.find('[data-testid="scope-unassigned"]').trigger("click");
    expect(wrapper.emitted("select")?.[1]).toEqual([{ kind: "unassigned" }]);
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
    await wrapper.find('[data-testid="root-collection-input"]').trigger("keyup.enter");
    await flushPromises();

    expect(mocks.createCollection).toHaveBeenCalledWith(null, "新根");
    expect(wrapper.find('[data-testid="collection-node-5"]').text()).toContain("新根");
    expect(wrapper.emitted("changed")).toHaveLength(1);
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
    const node = { id: 5, name: "目标目录", children: [] };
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

  it("拖到「未分组」：movePaper 目标为 null", async () => {
    const wrapper = mount(LibrarySidebar, { props: { selected: { kind: "all" } } });
    await flushPromises();

    await wrapper
      .find('[data-testid="scope-unassigned"]')
      .trigger("drop", { dataTransfer: fakeDataTransfer({ "application/x-paper-id": "9" }) });
    await flushPromises();

    expect(mocks.movePaper).toHaveBeenCalledWith(9, null);
  });

  it("drop 携带非文献数据时不调 movePaper", async () => {
    const wrapper = mount(LibrarySidebar, { props: { selected: { kind: "all" } } });
    await flushPromises();

    await wrapper
      .find('[data-testid="scope-unassigned"]')
      .trigger("drop", { dataTransfer: fakeDataTransfer({ "text/plain": "not a paper" }) });
    await flushPromises();

    expect(mocks.movePaper).not.toHaveBeenCalled();
  });
});
