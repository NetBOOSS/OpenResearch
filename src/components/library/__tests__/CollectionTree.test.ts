import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import CollectionTreeNode from "../CollectionTreeNode.vue";
import LibrarySidebar from "../../layout/LibrarySidebar.vue";
import { buildCollectionTree, type Collection } from "../../../api/collections";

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
}));

vi.mock("../../../api/library", () => ({
  movePaper: mocks.movePaper,
  listPapers: mocks.listPapers,
}));

// 左栏「科研对话」分组（三期 R4/T3）读 ai/store：这里换成可控的替身。
const chatMocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  conversations: {
    sessions: [
      { id: 11, title: "知识图谱补全方法梳理", kind: "workspace", scope: "software" },
      { id: 12, title: "目录会话", kind: "workspace", scope: "directory" },
    ] as Array<Record<string, unknown>>,
    loaded: true,
  },
  chat: { turnSessionId: 11 },
}));

vi.mock("../../../ai/store", () => ({
  refreshWorkspaceConversations: chatMocks.refresh,
  workspaceConversations: chatMocks.conversations,
  chat: chatMocks.chat,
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
  // resetAllMocks 而不是 clearAllMocks：上一个用例没消费完的 mockResolvedValueOnce 会串到下一个用例，
  // 一处失败会连带后面全红、看不出真正的问题。
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.listCollections.mockResolvedValue(treeFixture);
  mocks.listPapers.mockResolvedValue([]);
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
    const wrapper = mountNode();
    await wrapper.find('[data-testid="collection-add-1"]').trigger("click");
    // 一出现焦点就在输入框里：不用先点进去就能打字
    expect(document.activeElement).toBe(wrapper.find('[data-testid="collection-input-1"]').element);
    await wrapper.find('[data-testid="collection-input-1"]').setValue("新方向");
    await wrapper.find('[data-testid="collection-input-1"]').trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("create-child")?.[0]).toEqual([1, "新方向"]);
  });

  it("重命名：预填旧名，回车 emit rename；ESC 取消", async () => {
    const wrapper = mountNode();
    await wrapper.find('[data-testid="collection-rename-1"]').trigger("click");
    const input = wrapper.find('[data-testid="collection-input-1"]');
    expect((input.element as HTMLInputElement).value).toBe("机器学习");
    await input.setValue("改个名");
    await input.trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("rename")?.[0]).toEqual([1, "改个名"]);

    // ESC 取消不发事件
    await wrapper.find('[data-testid="collection-rename-1"]').trigger("click");
    const input2 = wrapper.find('[data-testid="collection-input-1"]');
    await input2.setValue("再改");
    await input2.trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("rename")).toHaveLength(1);
    expect(wrapper.find('[data-testid="collection-input-1"]').exists()).toBe(false);
  });

  it("删除按钮 emit delete-request", async () => {
    const wrapper = mountNode();
    await wrapper.find('[data-testid="collection-delete-1"]').trigger("click");
    expect(wrapper.emitted("delete-request")?.[0]).toEqual([1]);
  });
});

function mountNode() {
  return mount(CollectionTreeNode, {
    props: {
      node: {
        id: 1,
        name: "机器学习",
        children: [
          { id: 2, name: "Transformer", children: [] },
          { id: 3, name: "GAN", children: [] },
        ],
      },
      selected: { kind: "all" },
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

  it("重命名：点外面算确认，× 才是取消", async () => {
    const wrapper = mountNode();
    await wrapper.find('[data-testid="collection-rename-1"]').trigger("click");
    await inputOf(wrapper).setValue("点外面确认");
    await inputOf(wrapper).trigger("blur");
    expect(wrapper.emitted("rename")?.[0]).toEqual([1, "点外面确认"]);

    await wrapper.find('[data-testid="collection-rename-1"]').trigger("click");
    await inputOf(wrapper).setValue("按 × 取消");
    await wrapper.find('[data-testid="collection-input-1-cancel"]').trigger("click");
    expect(wrapper.emitted("rename")).toHaveLength(1);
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
    await wrapper
      .find('[data-testid="root-collection-input"]')
      .trigger("keydown", { key: "Enter" });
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

describe("R5/C1：正在看 PDF 时点目录在栏内水平分栏展开（替代 R1/T5 的小浮层）", () => {
  const record = (id: number, title: string, overrides = {}) => ({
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

  it("阅读中点目录：不发 select（不切走），栏内展开该目录的内容列（子目录 + 文献），链头在树上亮着", async () => {
    mocks.listPapers.mockResolvedValue([record(9, "Attention Is All You Need")]);
    const wrapper = mount(LibrarySidebar, {
      props: { selected: { kind: "all" }, reading: true },
    });
    await flushPromises();

    await wrapper.find('[data-testid="collection-node-1"]').trigger("click");
    expect(wrapper.emitted("select")).toBeUndefined();

    await flushPromises();
    expect(mocks.listPapers).toHaveBeenCalledWith({ kind: "collection", id: 1 });
    const columns = wrapper.find('[data-testid="finder-columns"]');
    expect(columns.exists()).toBe(true);
    expect(wrapper.find('[data-testid="finder-column-0"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="finder-count-0"]').text()).toBe("3 项");
    // 内容列里有该目录的子目录（Transformer / GAN）与文献。
    expect(wrapper.find('[data-testid="finder-dir-2"]').text()).toContain("Transformer");
    expect(wrapper.find('[data-testid="finder-paper-9"]').text()).toContain(
      "Attention Is All You Need",
    );
    // 高亮链的第一环：树上点开的那个目录亮着。
    expect(wrapper.find('[data-testid="collection-node-1"]').classes()).toContain("highlighted");
    // 左栏整条随之变宽（每列 180px，封顶不超过半个窗口）。
    expect(wrapper.find('[data-testid="library-sidebar"]').attributes("style")).toContain(
      "min(440px, 50vw)",
    );
  });

  it("点内容列里的子目录：继续往右展开一列，链上的那一项亮着", async () => {
    mocks.listPapers.mockResolvedValue([]);
    const wrapper = mount(LibrarySidebar, {
      props: { selected: { kind: "all" }, reading: true },
    });
    await flushPromises();

    await wrapper.find('[data-testid="collection-node-1"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="finder-dir-2"]').trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="finder-column-1"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="finder-column-1"]').text()).toContain("Transformer");
    // 链上那一项（第一列里的 Transformer）亮着。
    expect(wrapper.find('[data-testid="finder-dir-2"]').classes()).toContain("finder-active");
    // 再点同一层的另一个子目录：第二列换内容，不叠第三列。
    await wrapper.find('[data-testid="finder-dir-3"]').trigger("click");
    await flushPromises();
    expect(wrapper.findAll('[data-testid^="finder-column-"]')).toHaveLength(2);
    expect(wrapper.find('[data-testid="finder-column-1"]').text()).toContain("GAN");
  });

  it("点内容列里的一篇：发 open-paper（换文献），分栏还开着可以继续翻", async () => {
    const target = record(9, "Attention Is All You Need");
    mocks.listPapers.mockResolvedValue([target]);
    const wrapper = mount(LibrarySidebar, {
      props: { selected: { kind: "all" }, reading: true },
    });
    await flushPromises();
    await wrapper.find('[data-testid="collection-node-1"]').trigger("click");
    await flushPromises();

    await wrapper.find('[data-testid="finder-paper-9"]').trigger("click");
    expect(wrapper.emitted("open-paper")?.[0]).toEqual([target]);
    expect(wrapper.emitted("select")).toBeUndefined();
    expect(wrapper.find('[data-testid="finder-columns"]').exists()).toBe(true);
  });

  it("Esc / ✕ / 再点一次链头目录收起分栏；空目录给占位提示", async () => {
    mocks.listPapers.mockResolvedValue([]);
    const wrapper = mount(LibrarySidebar, {
      props: { selected: { kind: "all" }, reading: true },
    });
    await flushPromises();
    await wrapper.find('[data-testid="collection-node-4"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="finder-empty-0"]').text()).toContain("还没有内容");

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(wrapper.find('[data-testid="finder-columns"]').exists()).toBe(false);

    await wrapper.find('[data-testid="collection-node-4"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="finder-close"]').trigger("click");
    expect(wrapper.find('[data-testid="finder-columns"]').exists()).toBe(false);

    await wrapper.find('[data-testid="collection-node-4"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="collection-node-4"]').trigger("click");
    expect(wrapper.find('[data-testid="finder-columns"]').exists()).toBe(false);
    // 收起后左栏回到 260px。
    expect(wrapper.find('[data-testid="library-sidebar"]').attributes("style")).toContain("260px");
  });

  it("阅读中点固定项（全部文献 / 未分组）同样展开内容列，按对应范围读", async () => {
    mocks.listPapers.mockResolvedValue([]);
    const wrapper = mount(LibrarySidebar, {
      props: { selected: { kind: "all" }, reading: true },
    });
    await flushPromises();

    await wrapper.find('[data-testid="scope-unassigned"]').trigger("click");
    await flushPromises();
    expect(mocks.listPapers).toHaveBeenCalledWith({ kind: "unassigned" });
    // 未分组没有子目录：内容列是空的占位。
    expect(wrapper.find('[data-testid="finder-empty-0"]').exists()).toBe(true);
  });

  it("不在阅读状态时点目录照旧切范围；停止阅读时分栏自己收起", async () => {
    mocks.listPapers.mockResolvedValue([record(9, "有的一篇")]);
    const wrapper = mount(LibrarySidebar, {
      props: { selected: { kind: "all" }, reading: true },
    });
    await flushPromises();
    await wrapper.find('[data-testid="collection-node-1"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="finder-columns"]').exists()).toBe(true);

    // 不在阅读状态：行为回到原来的切范围。
    await wrapper.setProps({ reading: false });
    expect(wrapper.find('[data-testid="finder-columns"]').exists()).toBe(false);
    await wrapper.find('[data-testid="collection-node-4"]').trigger("click");
    expect(wrapper.emitted("select")?.[0]).toEqual([{ kind: "collection", id: 4 }]);
  });
});

describe("左栏「科研对话」分组（三期 R4/T3）", () => {
  function mountSidebar() {
    return mount(LibrarySidebar, { props: { selected: { kind: "all" } } });
  }

  it("列出工作台会话（带计数），点一条向上发 open-session", async () => {
    const wrapper = mountSidebar();
    await flushPromises();

    const group = wrapper.find('[data-testid="chat-group"]');
    expect(group.exists()).toBe(true);
    expect(group.find('[data-testid="chat-group-count"]').text()).toBe("2");
    expect(wrapper.find('[data-testid="chat-session-11"]').text()).toContain(
      "知识图谱补全方法梳理",
    );
    // 正在回答的那个会话条目上有提示。
    expect(wrapper.find('[data-testid="chat-session-11"]').text()).toContain("回答中");
    expect(wrapper.find('[data-testid="chat-session-12"]').text()).not.toContain("回答中");

    await wrapper.find('[data-testid="chat-session-12"]').trigger("click");
    expect(wrapper.emitted("open-session")).toEqual([[12]]);
  });

  it("还没有对话时分组显示提示，不渲染条目", async () => {
    chatMocks.conversations.sessions = [];
    const wrapper = mountSidebar();
    await flushPromises();

    expect(wrapper.find('[data-testid="chat-group-count"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="chat-session-11"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="chat-group"]').text()).toContain("还没有对话");
  });
});
