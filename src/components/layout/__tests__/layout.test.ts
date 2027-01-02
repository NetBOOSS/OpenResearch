import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { type DOMWrapper, enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import App from "../../../App.vue";
import ToolDock from "../ToolDock.vue";
import LibrarySidebar from "../LibrarySidebar.vue";
import HomeView from "../HomeView.vue";
import PdfReader from "../../reader/PdfReader.vue";
import PaperLibrary from "../../library/PaperLibrary.vue";
import { chat, panelOpen } from "../../../ai/store";
import * as aiStore from "../../../ai/store";
import { permissionDefault } from "../../../ai/permissionLevels";
import { toolbox } from "../toolboxStore";
import { requestOpenPaper } from "../../../ai/refs";
import { resetUpdater } from "../../../updater/store";
import { BUILD_VERSION } from "../../../api/updater";
import type { ChatSession } from "../../../api/chat";

enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({
  startModelWarmUp: vi.fn(),
  listCollections: vi.fn(),
  listPapers: vi.fn(),
  isDebugBuild: vi.fn(),
  checkForUpdate: vi.fn(),
  setChatSessionPermission: vi.fn(),
}));

// 换会话权限档（三期 R5-A/A4）要走库：这里只记下换了哪一档、哪个会话。
vi.mock("../../../api/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/chat")>();
  return { ...actual, setChatSessionPermission: mocks.setChatSessionPermission };
});

// 预热会真的去请求本地模型：这里只关心「应用什么时候开始保温、什么时候停」。
vi.mock("../../../ai/warm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../ai/warm")>()),
  startModelWarmUp: mocks.startModelWarmUp,
}));

// 目录树要读目录：给一棵固定的树（没有 Tauri IPC 时 invoke 会直接失败）。
vi.mock("../../../api/collections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/collections")>();
  const tree = [
    { id: 1, name: "机器学习", parentId: null },
    { id: 2, name: "Transformer", parentId: 1 },
  ];
  mocks.listCollections.mockImplementation(async () => tree);
  return { ...actual, listCollections: mocks.listCollections };
});
const { listCollections } = mocks;

// 文献列表要读列表：默认是空列表，要显示文献的用例自己给。
vi.mock("../../../api/library", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/library")>();
  mocks.listPapers.mockResolvedValue([]);
  return { ...actual, listPapers: mocks.listPapers };
});

// 工具箱的收起状态与标签记在模块级 store、持久化在本地：每个用例都从「展开 + AI 标签」
// 开始，别沾上一个用例留下的值。
const TOOLBOX_KEY = "paper-reader.toolbox-collapsed";

// 更新检查（三期 R2/T3）：App 一启动就会在后台问一次有没有新版本。
// 默认当成调试构建（跳过检查）且没有新版本；要验证这条链的用例自己改这两个 mock。
vi.mock("../../../api/updater", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../api/updater")>()),
  isDebugBuild: mocks.isDebugBuild,
  checkForUpdate: mocks.checkForUpdate,
}));

beforeEach(() => {
  panelOpen.value = true;
  chat.permission = null;
  localStorage.removeItem(TOOLBOX_KEY);
  localStorage.removeItem("paper-reader.toolbox-tab");
  localStorage.removeItem("paper-reader.toolbox-width");
  toolbox.collapsed = false;
  toolbox.tab = "ai";
  toolbox.width = 340;
  mocks.isDebugBuild.mockResolvedValue(true);
  mocks.checkForUpdate.mockResolvedValue(null);
  mocks.setChatSessionPermission.mockResolvedValue(undefined);
  permissionDefault.level = "ask";
  chat.session = null;
  resetUpdater();
});

describe("App 三栏布局壳", () => {
  it("应用一启动就预热本地模型（赶在第一次划选之前），卸载时停掉保温", () => {
    const stop = vi.fn();
    mocks.startModelWarmUp.mockReset();
    mocks.startModelWarmUp.mockReturnValue(stop);
    const wrapper = mount(App);
    expect(mocks.startModelWarmUp).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    wrapper.unmount();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("渲染文献库侧栏、阅读区与右侧工具箱三个区域", () => {
    const wrapper = mount(App);
    expect(wrapper.find('[data-testid="library-sidebar"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="reader-pane"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="tool-dock"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(true);
  });

  it("应用一启动就在后台静默检查更新；调试构建（tauri dev）里跳过（R2/T3）", async () => {
    mount(App);
    await flushPromises();
    expect(mocks.isDebugBuild).toHaveBeenCalledTimes(1);
    expect(mocks.checkForUpdate).not.toHaveBeenCalled();

    mocks.isDebugBuild.mockResolvedValue(false);
    mount(App);
    await flushPromises();
    expect(mocks.checkForUpdate).toHaveBeenCalledTimes(1);
  });

  it("静默检查发现新版本：右下角出现提示条；已是最新时什么都不弹（R2/T3）", async () => {
    mocks.isDebugBuild.mockResolvedValue(false);
    mocks.checkForUpdate.mockResolvedValue(null);
    const quiet = mount(App);
    await flushPromises();
    expect(quiet.find('[data-testid="update-toast"]').exists()).toBe(false);

    mocks.checkForUpdate.mockResolvedValue({
      version: "0.2.0",
      currentVersion: BUILD_VERSION,
      notes: "",
      install: vi.fn(),
    });
    const wrapper = mount(App);
    await flushPromises();
    expect(wrapper.find('[data-testid="update-toast"]').text()).toContain("发现新版本 0.2.0");
  });

  it("侧栏固定 260px（宽度回到静态 CSS，不再随分栏变宽），阅读区占剩余宽度", () => {
    const wrapper = mount(App);
    const sidebar = wrapper.find('[data-testid="library-sidebar"]');
    // R6-A/E2 撤掉分栏后宽度不再动态：没有内联宽度，260px 写在组件样式里。
    expect(sidebar.attributes("style")).toBeUndefined();
    const source = readFileSync("src/components/layout/LibrarySidebar.vue", "utf8");
    expect(source).toContain("flex: 0 0 260px");
    expect(source).not.toContain("50vw");
    const reader = wrapper.find('[data-testid="reader-pane"]');
    expect(reader.attributes("style")).toContain("flex: 1 1 auto");
    expect(reader.attributes("style")).toContain("min-width: 0");
  });

  it("左栏顶部有「一起科研吧」常驻按钮，点了回首页（R7/F7，owner 意见 7）", async () => {
    mocks.listPapers.mockResolvedValue([
      {
        id: 1,
        collectionId: null,
        title: "一篇文献",
        authors: "",
        year: null,
        journal: "",
        remarks: "",
        filePath: "papers/a.pdf",
        currentPage: 1,
        totalPages: null,
        progressPercent: null,
        createdAt: "2026-12-24 12:00:00",
      },
    ]);
    const wrapper = mount(App);
    await flushPromises();
    // 从首页进文献库（默认落地页是首页）。
    await wrapper.find('[data-testid="scope-all"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="paper-table"]').exists()).toBe(true);
    // 点「一起科研吧」：回到首页，其他入口不受影响。
    await wrapper.find('[data-testid="sidebar-home-entry"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="home-view"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="paper-table"]').exists()).toBe(false);
    // 首页自己的入口照旧：再点一次「全部文献」还回得去。
    await wrapper.find('[data-testid="scope-all"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="paper-table"]').exists()).toBe(true);
  });

  it("设置 / 主题钉在左栏底部（R7/F2，owner 意见 2）：sidebar-main 是占满整栏的弹性竖排，树长了在树里滚", () => {
    const wrapper = mount(App);
    const sidebar = wrapper.find('[data-testid="library-sidebar"]');
    // 根因（R6-A/E2 弄丢的规则）：sidebar-main 不是弹性竖排时，树长高会把底部设置钮
    // 顶出栏外（栏 overflow: hidden 直接裁掉）。规则本体在 CSS 钉子里守（下面读源码）。
    expect(sidebar.exists()).toBe(true);
    const source = readFileSync("src/components/layout/LibrarySidebar.vue", "utf8");
    const rule = source.match(/\.sidebar-main \{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toContain("display: flex");
    expect(rule).toContain("flex-direction: column");
    expect(rule).toContain("min-height: 0");
    expect(rule).toContain("flex: 1 1 auto");
    // 树自己滚：底部不被树顶走的前提。
    const tree = source.match(/\.tree-body \{([^}]*)\}/)?.[1] ?? "";
    expect(tree).toContain("overflow-y: auto");
  });

  it("文献列表增删后左栏的混排树跟着重读（R6-A/E2）：PaperLibrary 发 changed → LibrarySidebar 重读目录与文献", async () => {
    const wrapper = mount(App);
    await flushPromises();
    // 进文献库（默认落在首页），文献列表挂上。
    await wrapper.find('[data-testid="scope-all"]').trigger("click");
    await flushPromises();
    const callsBefore = {
      collections: mocks.listCollections.mock.calls.length,
      papers: mocks.listPapers.mock.calls.length,
    };
    wrapper.findComponent(PaperLibrary).vm.$emit("changed");
    await flushPromises();
    expect(mocks.listCollections.mock.calls.length).toBeGreaterThan(callsBefore.collections);
    // 重读的是全部文献（树要按目录分桶）。
    expect(mocks.listPapers).toHaveBeenLastCalledWith({ kind: "all" });
    expect(mocks.listPapers.mock.calls.length).toBeGreaterThan(callsBefore.papers);
  });

  it("工具箱默认展开且固定 340px", () => {
    const wrapper = mount(App);
    const dock = wrapper.find('[data-testid="tool-dock"]');
    expect(dock.attributes("style")).toContain("340px");
  });

  it("点击收起按钮折叠工具箱，出现窄竖栏入口", async () => {
    const wrapper = mount(App);
    await wrapper.find('[data-testid="tool-dock-collapse"]').trigger("click");
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="tool-dock-rail"]').exists()).toBe(true);
  });

  it("点击展开按钮恢复工具箱", async () => {
    const wrapper = mount(App);
    await wrapper.find('[data-testid="tool-dock-collapse"]').trigger("click");
    await wrapper.find('[data-testid="tool-dock-expand"]').trigger("click");
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="tool-dock-rail"]').exists()).toBe(false);
  });

  it("收起状态记在本地：重启（重新挂载）后还是收着的（R1 验收 3）", async () => {
    const first = mount(App);
    await first.find('[data-testid="tool-dock-collapse"]').trigger("click");
    expect(localStorage.getItem(TOOLBOX_KEY)).toBe("1");
    first.unmount();

    // 模拟退出应用再打开：右栏是收着的窄竖栏；展开后记回「展开」。
    const second = mount(App);
    expect(second.find('[data-testid="tool-dock-rail"]').exists()).toBe(true);
    await second.find('[data-testid="tool-dock-expand"]').trigger("click");
    expect(localStorage.getItem(TOOLBOX_KEY)).toBe("0");
    second.unmount();

    const third = mount(App);
    expect(third.find('[data-testid="tool-dock"]').exists()).toBe(true);
  });

  it("工具箱收着的时候别处把它拉开（划选「解释 / 提问」），界面跟着展开", async () => {
    toolbox.collapsed = true;
    panelOpen.value = false;
    const wrapper = mount(App);
    expect(wrapper.find('[data-testid="tool-dock-rail"]').exists()).toBe(true);

    panelOpen.value = true;
    await Promise.resolve();
    expect(wrapper.find('[data-testid="tool-dock"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="tool-dock-rail"]').exists()).toBe(false);
  });

  it("窗口拉窄时右栏优先收起，不把中间区挤死（R1 验收 4）；拉回宽窗口不自动展开", async () => {
    const wrapper = mount(App);
    expect(wrapper.find('[data-testid="tool-dock"]').exists()).toBe(true);

    const originalWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      value: 900,
      configurable: true,
      writable: true,
    });
    window.dispatchEvent(new Event("resize"));
    await Promise.resolve();
    expect(wrapper.find('[data-testid="tool-dock-rail"]').exists()).toBe(true);

    // 拉回宽窗口：不自动展开（用户手动展开要尊重），本地状态记着「收起」。
    Object.defineProperty(window, "innerWidth", {
      value: 1600,
      configurable: true,
      writable: true,
    });
    window.dispatchEvent(new Event("resize"));
    await Promise.resolve();
    expect(wrapper.find('[data-testid="tool-dock-rail"]').exists()).toBe(true);
    expect(localStorage.getItem(TOOLBOX_KEY)).toBe("1");
    Object.defineProperty(window, "innerWidth", {
      value: originalWidth,
      configurable: true,
      writable: true,
    });
  });

  it("没有打开文献时 AI 栏是工作台会话：对话面板在，会话列表的范围是工作台", async () => {
    const wrapper = mount(App);
    await flushPromises();
    // R4/T4 起「范围」一句没了：工作台上下文里作用域芯片只有软件级一项。
    expect(wrapper.find('[data-testid="scope-chip"]').text()).toContain("软件级");
    expect(wrapper.find('[data-testid="chat-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="chat-empty-workspace"]').exists()).toBe(true);
  });

  it("没开文献、正在看首页建的目录级会话：芯片如实显示「目录级 · 本目录」（锁定）", async () => {
    const wrapper = mount(App);
    await flushPromises();
    chat.paperId = null;
    chat.session = {
      id: 41,
      paperId: null,
      kind: "workspace",
      title: "帮我梳理知识图谱补全的最新方法",
      backend: "auto",
      agentSessionId: "",
      scope: "directory",
      collectionId: 5,
      createdAt: "",
      updatedAt: "",
    };
    await flushPromises();
    const chip = wrapper.find('[data-testid="scope-chip"]');
    expect(chip.text()).toContain("目录级 · 本目录");
    expect(chip.text()).not.toContain("软件级");
    expect(chip.attributes("title")).toBe("作用域由当前流程决定");
  });

  it("首页发送后进聊天视图（R5-A/A1）：导入结果那句话在聊天视图顶部显示一次，可关掉", async () => {
    const wrapper = mount(App);
    await flushPromises();
    const home = wrapper.findComponent(HomeView);
    expect(home.exists()).toBe(true);
    expect(wrapper.find('[data-testid="chat-view"]').exists()).toBe(false);

    home.vm.$emit(
      "sent",
      "目录「知识图谱补全综述」已建，导入 2 篇，重复跳过 1 篇；提问已发给科研助手",
    );
    await flushPromises();

    // 首页被聊天视图换掉；那句话跟着过去，显示一次（owner 意见 1b：发送完像聊天框）。
    expect(wrapper.find('[data-testid="home-view"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="chat-view"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="chat-banner"]').text()).toContain("导入 2 篇");
    // 聊天视图模式下右侧工具箱整体隐藏（owner 意见 10a）。
    expect(wrapper.find('[data-testid="tool-dock"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="tool-dock-rail"]').exists()).toBe(false);
    // 提示条能关掉；关掉再进（重发）会带新的来。
    await wrapper.find('[data-testid="chat-banner-close"]').trigger("click");
    expect(wrapper.find('[data-testid="chat-banner"]').exists()).toBe(false);
  });

  it("首页不带话（头脑风暴）发送：同样进聊天视图，没有提示条；退出回首页", async () => {
    const wrapper = mount(App);
    await flushPromises();
    wrapper.findComponent(HomeView).vm.$emit("sent", "");
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-view"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="chat-banner"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="tool-dock"]').exists()).toBe(false);

    // 没开文献时退出聊天视图回首页（进来之前的视图）。
    await wrapper.find('[data-testid="chat-back"]').trigger("click");
    expect(wrapper.find('[data-testid="chat-view"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="home-view"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="tool-dock"]').exists()).toBe(true);
  });
});

describe("App：阅读时点目录在树里原地展开（R6-A/E2，替代 R5/C1 分栏）", () => {
  it("阅读器开着时点目录树：不切回文献列表，树里原地展开 / 收起；点树里的文献换过去", async () => {
    const first = {
      id: 1,
      collectionId: 1,
      title: "第一篇",
      authors: "",
      year: 2017,
      journal: "",
      remarks: "",
      filePath: "papers/a.pdf",
      currentPage: 1,
      totalPages: 15,
      progressPercent: null,
      createdAt: "2026-12-24 12:00:00",
    };
    const second = { ...first, id: 2, collectionId: 1, title: "第二篇", filePath: "papers/b.pdf" };
    mocks.listPapers.mockResolvedValue([first, second]);
    const wrapper = mount(App);
    await flushPromises();
    // R4/T3 起应用默认落在首页；进文献库要先点一次「全部文献」。
    await wrapper.find('[data-testid="scope-all"]').trigger("click");
    await flushPromises();

    await wrapper.find('[data-testid="paper-row-1"]').trigger("click");
    expect(wrapper.findComponent(PdfReader).props("paper").id).toBe(1);

    // 阅读中点目录：不出列表、不出设置页，阅读器还在；正在读的那篇在树里亮着
    // （目录链高亮已按 owner 意见 7 删掉，UX1/G2）；点目录行 = 树里原地收起（不再有分栏 / 小浮层）。
    expect(wrapper.find('[data-testid="tree-paper-1"]').classes()).toContain("selected");
    expect(wrapper.find('[data-testid="collection-node-1"]').classes()).not.toContain(
      "highlighted",
    );
    await wrapper.find('[data-testid="collection-node-1"]').trigger("click");
    await flushPromises();
    expect(wrapper.findComponent(PdfReader).exists()).toBe(true);
    expect(wrapper.find('[data-testid="collection-popover"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="finder-columns"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="tree-paper-2"]').exists()).toBe(false);

    // 再点一次：树里展开回来；点树里的另一篇：阅读器整篇换掉（不回列表）。
    await wrapper.find('[data-testid="collection-node-1"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="tree-paper-2"]').exists()).toBe(true);
    await wrapper.find('[data-testid="tree-paper-2"]').trigger("click");
    await flushPromises();
    expect(wrapper.findComponent(PdfReader).props("paper").id).toBe(2);
    expect(wrapper.find('[data-testid="tree-paper-2"]').classes()).toContain("selected");
  });
});

describe("App 设置页（R1/T4）", () => {
  it("左下角设置按钮打开独立设置页（主区域切换，不是弹窗）；✕ 回到文献库", async () => {
    const wrapper = mount(App);
    await flushPromises();
    expect(wrapper.find('[data-testid="settings-page"]').exists()).toBe(false);

    await wrapper.find('[data-testid="app-settings-open"]').trigger("click");
    expect(wrapper.find('[data-testid="settings-page"]').exists()).toBe(true);
    // 文献列表被设置页换掉了（主区域只有一个视图）。
    expect(wrapper.find('[data-testid="paper-table"]').exists()).toBe(false);

    await wrapper.find('[data-testid="settings-page-close"]').trigger("click");
    expect(wrapper.find('[data-testid="settings-page"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="reader-pane"]').exists()).toBe(true);
  });

  it("左下角设置按钮打开同一个设置页；点目录树也会回到文献库", async () => {
    const wrapper = mount(App);
    await flushPromises();

    await wrapper.find('[data-testid="app-settings-open"]').trigger("click");
    expect(wrapper.find('[data-testid="settings-page"]').exists()).toBe(true);

    await wrapper.find('[data-testid="scope-all"]').trigger("click");
    expect(wrapper.find('[data-testid="settings-page"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="paper-library"]')).toBeTruthy();
  });

  it("阅读中打开设置页：阅读器只是被盖住、不卸载（同一个实例）；✕ 回来原样还在", async () => {
    const only = {
      id: 1,
      collectionId: 1,
      title: "第一篇",
      authors: "",
      year: 2017,
      journal: "",
      remarks: "",
      filePath: "papers/a.pdf",
      currentPage: 1,
      totalPages: 15,
      progressPercent: null,
      createdAt: "2026-12-24 12:00:00",
    };
    mocks.listPapers.mockResolvedValue([only]);
    const wrapper = mount(App);
    await flushPromises();
    // R4/T3 起应用默认落在首页；进文献库要先点一次「全部文献」。
    await wrapper.find('[data-testid="scope-all"]').trigger("click");
    await flushPromises();

    await wrapper.find('[data-testid="paper-row-1"]').trigger("click");
    const reader = wrapper.findComponent(PdfReader);
    expect(reader.exists()).toBe(true);
    // 根元素是同一个 DOM 节点 = 没有卸载重建。
    const readerElement = reader.element;

    // 左下角设置钮打开设置页：页盖在中间区上，阅读器实例还是那一个（卸载重建会丢阅读位置、
    // 重载 PDF、把译文面板收起来），只是标成被盖住。
    await wrapper.find('[data-testid="app-settings-open"]').trigger("click");
    expect(wrapper.find('[data-testid="settings-page"]').exists()).toBe(true);
    expect(wrapper.findComponent(PdfReader).element).toBe(readerElement);
    expect(wrapper.findComponent(PdfReader).props("covered")).toBe(true);
    expect(wrapper.find(".pdf-reader").classes()).toContain("covered");

    await wrapper.find('[data-testid="settings-page-close"]').trigger("click");
    expect(wrapper.find('[data-testid="settings-page"]').exists()).toBe(false);
    expect(wrapper.findComponent(PdfReader).element).toBe(readerElement);
    // 收尾轮：从阅读器进的设置页，✕ 回到阅读器——揭掉盖在上面的那一页，实例还是同一个。
    // （R4/T3 时这里一律回首页：阅读器被首页盖住、自己的 ✕ 也够不着，正读着的文献就不见了。）
    expect(wrapper.find('[data-testid="home-view"]').exists()).toBe(false);
    expect(wrapper.findComponent(PdfReader).props("covered")).toBe(false);
    expect(wrapper.find(".pdf-reader").classes()).not.toContain("covered");
  });

  /** 一条工作台会话（R5-A/A2 起会话列表只在右栏，这里直接摆进面板的列表）。 */
  const WORKSPACE_SESSION_7: ChatSession = {
    id: 7,
    paperId: null,
    kind: "workspace",
    title: "帮我梳理知识图谱补全的最新方法",
    backend: "auto",
    agentSessionId: "",
    scope: "software",
    collectionId: null,
    createdAt: "2026-12-27 09:00:00",
    updatedAt: "2026-12-27 09:00:00",
  };

  /** 右栏 AI 助手「历史会话」里的某一行（A2：应用里唯一的会话列表）。 */
  const panelRow = (wrapper: { find(selector: string): DOMWrapper<Element> }, sessionId: number) =>
    wrapper.find(
      `[data-testid="ai-panel"] [data-session-id="${sessionId}"] [data-testid="session-select"]`,
    );

  /** 历史会话默认收起（v0.4.3/A2）：要动面板里的会话行，先点头部展开（没展开才点）。 */
  const expandPanelHistory = async (wrapper: { find(selector: string): DOMWrapper<Element> }) => {
    if (!wrapper.find('[data-testid="ai-panel"] [data-testid="session-body"]').exists()) {
      await wrapper
        .find('[data-testid="ai-panel"] [data-testid="session-toggle"]')
        .trigger("click");
    }
  };

  it("阅读中点右栏历史会话里的一条：只在右栏加载，阅读器不动（R6-A/E1）；「放大」进聊天视图，退出回阅读器", async () => {
    const only = {
      id: 1,
      collectionId: 1,
      title: "第一篇",
      authors: "",
      year: 2017,
      journal: "",
      remarks: "",
      filePath: "papers/a.pdf",
      currentPage: 1,
      totalPages: 15,
      progressPercent: null,
      createdAt: "2026-12-24 12:00:00",
    };
    mocks.listPapers.mockResolvedValue([only]);
    const wrapper = mount(App);
    await flushPromises();
    await wrapper.find('[data-testid="scope-all"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="paper-row-1"]').trigger("click");
    const readerElement = wrapper.findComponent(PdfReader).element;
    expect(wrapper.findComponent(PdfReader).props("covered")).toBe(false);

    // A2：左栏没有「科研对话」分组了，会话列表只在右栏 AI 助手的历史会话区。
    expect(wrapper.find('[data-testid="chat-group"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="library-sidebar"]').text()).not.toContain("科研对话");
    // 面板开着文献时列「这篇文献的会话 + 工作台会话」：读历史要走库，这里只记下点了哪一条。
    chat.sessions = [WORKSPACE_SESSION_7];
    const select = vi.spyOn(aiStore, "selectSession").mockResolvedValue(undefined);
    await flushPromises();
    await expandPanelHistory(wrapper);
    expect(panelRow(wrapper, 7).exists()).toBe(true);

    // 点右栏历史会话里的一条（R6-A/E1，owner 意见 2）：只在右栏加载，中间区不动——
    // 阅读器还露着、没被聊天视图盖住，工具箱也还在。
    await panelRow(wrapper, 7).trigger("click");
    await flushPromises();
    expect(select).toHaveBeenCalledWith(7);
    expect(wrapper.find('[data-testid="chat-view"]').exists()).toBe(false);
    expect(wrapper.findComponent(PdfReader).props("covered")).toBe(false);
    expect(wrapper.findComponent(PdfReader).element).toBe(readerElement);
    expect(wrapper.find('[data-testid="tool-dock"]').exists()).toBe(true);

    // 对话面板顶部的「放大」钮：聊天视图盖到阅读器上，阅读器只是被盖住。
    await wrapper.find('[data-testid="ai-panel"] [data-testid="chat-expand"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-view"]').exists()).toBe(true);
    expect(wrapper.findComponent(PdfReader).props("covered")).toBe(true);
    expect(wrapper.findComponent(PdfReader).element).toBe(readerElement);
    // 聊天视图模式下工具箱整体隐藏（owner 意见 10a）。
    expect(wrapper.find('[data-testid="tool-dock"]').exists()).toBe(false);

    // 退出聊天视图：回到进来之前的视图——阅读器露出来，实例还是同一个，右栏也回来。
    await wrapper.find('[data-testid="chat-back"]').trigger("click");
    expect(wrapper.find('[data-testid="chat-view"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="tool-dock"]').exists()).toBe(true);
    expect(wrapper.findComponent(PdfReader).props("covered")).toBe(false);
    expect(wrapper.findComponent(PdfReader).element).toBe(readerElement);

    // 聊天视图里从左栏进设置页再 ✕：回的是聊天视图（对话不丢），阅读器照旧只是被盖着。
    await wrapper.find('[data-testid="ai-panel"] [data-testid="chat-expand"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-view"]').exists()).toBe(true);
    await wrapper.find('[data-testid="app-settings-open"]').trigger("click");
    expect(wrapper.find('[data-testid="settings-page"]').exists()).toBe(true);
    await wrapper.find('[data-testid="settings-page-close"]').trigger("click");
    expect(wrapper.find('[data-testid="settings-page"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="chat-view"]').exists()).toBe(true);
    expect(wrapper.findComponent(PdfReader).props("covered")).toBe(true);
    select.mockRestore();

    // 回到文献的路：阅读中（哪怕被聊天视图盖着）点目录树只是原地展开 / 收起（R6-A/E2），
    // 不揭盖、不发范围切换；点树里那一篇才揭盖——聊天视图退掉，阅读器露出来。
    await wrapper.find('[data-testid="collection-node-2"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-view"]').exists()).toBe(true);
    expect(wrapper.findComponent(PdfReader).props("covered")).toBe(true);
    await wrapper.find('[data-testid="tree-paper-1"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-view"]').exists()).toBe(false);
    expect(wrapper.findComponent(PdfReader).props("covered")).toBe(false);
    expect(wrapper.findComponent(PdfReader).element).toBe(readerElement);

    // 关掉文献才回首页并卸载阅读器。
    wrapper.findComponent(PdfReader).vm.$emit("close");
    await flushPromises();
    expect(wrapper.findComponent(PdfReader).exists()).toBe(false);
    expect(wrapper.find('[data-testid="home-view"]').exists()).toBe(true);
  });

  it("没开文献时在首页点右栏历史会话里的一条：只在右栏加载、还停在首页（R6-A/E1）；「放大」进聊天视图，退出回首页", async () => {
    const wrapper = mount(App);
    await flushPromises();
    expect(wrapper.find('[data-testid="home-view"]').exists()).toBe(true);
    // 没开文献：右栏列的是工作台会话（软件级 + 目录级都在）。
    chat.sessions = [WORKSPACE_SESSION_7];
    const select = vi.spyOn(aiStore, "selectSession").mockResolvedValue(undefined);
    await flushPromises();
    await expandPanelHistory(wrapper);
    expect(panelRow(wrapper, 7).text()).toContain("帮我梳理知识图谱补全");
    expect(panelRow(wrapper, 7).text()).toContain("软件级");

    await panelRow(wrapper, 7).trigger("click");
    await flushPromises();
    expect(select).toHaveBeenCalledWith(7);
    select.mockRestore();
    // 中间区不动：还停在首页（R6-A/E1，owner 意见 2）。
    expect(wrapper.find('[data-testid="home-view"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="chat-view"]').exists()).toBe(false);

    // 「放大」才进聊天视图；退出回首页。
    await wrapper.find('[data-testid="ai-panel"] [data-testid="chat-expand"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="home-view"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="chat-view"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="tool-dock"]').exists()).toBe(false);

    await wrapper.find('[data-testid="chat-back"]').trigger("click");
    expect(wrapper.find('[data-testid="chat-view"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="home-view"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="tool-dock"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(true);
  });

  it("权限菜单与清空当前对话：右栏一组、聊天视图一组，同一时刻只有一组（R5-A/A4；R5-C 交接）", async () => {
    permissionDefault.level = "ask";
    const wrapper = mount(App);
    await flushPromises();
    /** 这些节点里落在某个容器（右栏 / 聊天视图）里面的那几个。 */
    const inside = (testId: string, container: string) =>
      wrapper
        .findAll(`[data-testid="${testId}"]`)
        .filter((node) => node.element.closest(`[data-testid="${container}"]`) !== null);
    // 首页 + 右栏：两个控件都在右栏里（权限菜单在科研助手那一行，清空钮在对话面板的作用域行）。
    expect(wrapper.findAll('[data-testid="permission-menu-toggle"]')).toHaveLength(1);
    expect(inside("permission-menu-toggle", "tool-dock")).toHaveLength(1);
    expect(wrapper.find('.assistant-head [data-testid="permission-menu-toggle"]').exists()).toBe(
      true,
    );
    expect(wrapper.findAll('[data-testid="chat-clear"]')).toHaveLength(1);
    expect(inside("chat-clear", "tool-dock")).toHaveLength(1);
    expect(wrapper.find('[data-testid="chat-panel"] [data-testid="chat-clear"]').exists()).toBe(
      true,
    );
    // 还没有会话：两个都灰着；请求批准档没有提示条。
    expect(
      wrapper.find('[data-testid="permission-menu-toggle"]').attributes("disabled"),
    ).toBeDefined();
    expect(wrapper.find('[data-testid="chat-clear"]').attributes("disabled")).toBeDefined();
    expect(wrapper.find('[data-testid="permission-banner"]').exists()).toBe(false);

    // 会话有了：右栏选上它，再用「放大」进聊天视图（工具箱不挂载）：同一组控件换到聊天视图头部。
    chat.sessions = [WORKSPACE_SESSION_7];
    chat.session = { ...WORKSPACE_SESSION_7 };
    const select = vi.spyOn(aiStore, "selectSession").mockResolvedValue(undefined);
    await flushPromises();
    await expandPanelHistory(wrapper);
    await panelRow(wrapper, 7).trigger("click");
    await flushPromises();
    select.mockRestore();
    await wrapper.find('[data-testid="ai-panel"] [data-testid="chat-expand"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="tool-dock"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-testid="permission-menu-toggle"]')).toHaveLength(1);
    expect(inside("permission-menu-toggle", "chat-view")).toHaveLength(1);
    expect(wrapper.findAll('[data-testid="chat-clear"]')).toHaveLength(1);
    expect(inside("chat-clear", "chat-view")).toHaveLength(1);
    expect(
      wrapper
        .find('[data-testid="chat-view"] .header-right [data-testid="chat-model-status"]')
        .exists(),
    ).toBe(true);
    expect(wrapper.find('[data-testid="chat-model-status"]').text()).toContain("科研助手");
    // 有会话了：能点。
    expect(
      wrapper.find('[data-testid="permission-menu-toggle"]').attributes("disabled"),
    ).toBeUndefined();
    expect(wrapper.find('[data-testid="chat-clear"]').attributes("disabled")).toBeUndefined();

    // 换档走的是会话（接口收到会话 id）；自动通过档在输入框上方挂提示条，「收回」退回请求批准。
    await wrapper.find('[data-testid="permission-menu-toggle"]').trigger("click");
    expect(wrapper.findAll('[data-testid="permission-menu"]')).toHaveLength(1);
    await wrapper.find('[data-testid="permission-option-approve_for_me"]').trigger("click");
    await flushPromises();
    expect(mocks.setChatSessionPermission).toHaveBeenCalledWith(7, "approve_for_me");
    expect(wrapper.find('[data-testid="permission-current"]').text()).toBe("替我批准");
    expect(wrapper.find('[data-testid="permission-banner"]').exists()).toBe(true);
    expect(inside("permission-banner", "chat-view")).toHaveLength(1);

    await wrapper.find('[data-testid="permission-revoke"]').trigger("click");
    await flushPromises();
    expect(mocks.setChatSessionPermission).toHaveBeenLastCalledWith(7, "ask");
    expect(wrapper.find('[data-testid="permission-banner"]').exists()).toBe(false);

    // 退出聊天视图：右栏那一组回来（请求批准档，没有提示条）。
    await wrapper.find('[data-testid="chat-back"]').trigger("click");
    expect(wrapper.find('[data-testid="chat-view"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-testid="permission-menu-toggle"]')).toHaveLength(1);
    expect(inside("permission-menu-toggle", "tool-dock")).toHaveLength(1);
    expect(wrapper.find('[data-testid="permission-current"]').text()).toBe("请求批准");
    expect(wrapper.findAll('[data-testid="chat-clear"]')).toHaveLength(1);
    permissionDefault.level = "ask";
    // 会话状态是全局单例：别留给后面的用例。
    chat.session = null;
    chat.sessions = [];
  });

  it("左栏不再有「科研对话」分组：目录树里只列目录（R5-A/A2）", async () => {
    const wrapper = mount(App);
    await flushPromises();
    const sidebar = wrapper.find('[data-testid="library-sidebar"]');
    expect(sidebar.find('[data-testid="chat-group"]').exists()).toBe(false);
    expect(sidebar.text()).not.toContain("科研对话");
    expect(sidebar.text()).toContain("机器学习");
  });
});

describe("M7 F3：左侧目录栏可以收起", () => {
  const KEY = "paper-reader.sidebar-collapsed";

  beforeEach(() => {
    localStorage.removeItem(KEY);
  });

  it("点收起：目录栏换成一条窄栏，阅读区让出位置；再点展开恢复", async () => {
    const wrapper = mount(App);
    expect(wrapper.find('[data-testid="library-sidebar"]').exists()).toBe(true);

    await wrapper.find('[data-testid="library-sidebar-collapse"]').trigger("click");
    expect(wrapper.find('[data-testid="library-sidebar"]').exists()).toBe(false);
    const rail = wrapper.find('[data-testid="library-sidebar-rail"]');
    expect(rail.exists()).toBe(true);
    expect(rail.attributes("style")).toContain("36px");

    await wrapper.find('[data-testid="library-sidebar-expand"]').trigger("click");
    expect(wrapper.find('[data-testid="library-sidebar"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="library-sidebar-rail"]').exists()).toBe(false);
  });

  it("收起状态记在本地：下次打开应用还是收着的，展开后也记得", async () => {
    const first = mount(App);
    await first.find('[data-testid="library-sidebar-collapse"]').trigger("click");
    expect(localStorage.getItem(KEY)).toBe("1");
    first.unmount();

    // 模拟退出应用再打开
    const second = mount(App);
    expect(second.find('[data-testid="library-sidebar-rail"]').exists()).toBe(true);
    await second.find('[data-testid="library-sidebar-expand"]').trigger("click");
    expect(localStorage.getItem(KEY)).toBe("0");
    second.unmount();

    const third = mount(App);
    expect(third.find('[data-testid="library-sidebar"]').exists()).toBe(true);
  });

  it("收起再展开，目录树还在；展开不会再去读一遍目录", async () => {
    const wrapper = mount(LibrarySidebar, {
      props: { selected: { kind: "collection", id: 2 }, collapsed: false },
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="collection-node-2"]').classes()).toContain("selected");

    await wrapper.setProps({ collapsed: true });
    expect(wrapper.find('[data-testid="library-sidebar"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="library-sidebar-rail"]').exists()).toBe(true);
    await wrapper.setProps({ collapsed: false });

    // 上一次选中的目录还是高亮的，列表范围也就没变
    expect(wrapper.find('[data-testid="collection-node-2"]').classes()).toContain("selected");
    expect(listCollections).toHaveBeenCalledTimes(1);
  });

  it("左栏顶部两枚一级入口并排一对、完全同规格；当前视图对应按钮亮边框（v0.4 R1/T2，owner 意见 1）", async () => {
    const wrapper = mount(LibrarySidebar, {
      props: { selected: { kind: "all" }, activeEntry: "home" },
    });
    await flushPromises();

    expect(wrapper.find(".sidebar-main > .app-logo").exists()).toBe(true);
    // 并排一对：同一对容器里的两枚按钮，同一副类名（同宽同高同底色同圆角都来自它）。
    const pair = wrapper.find(".twin-actions");
    expect(pair.exists()).toBe(true);
    const buttons = pair.findAll("button");
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button.classes().filter((name) => name !== "is-active")).toEqual(["twin-btn"]);
      expect(button.find("svg").exists()).toBe(true);
    }
    expect(buttons[0].text()).toContain("一起科研吧");
    expect(buttons[1].text()).toContain("科研大脑");

    // 当前视图对应的那枚亮边框（is-active），另一枚不亮。
    expect(buttons[0].classes().join(" ")).toContain("is-active");
    expect(buttons[1].classes()).not.toContain("is-active");

    // 换到科研大脑：亮的那枚跟着换。
    await wrapper.setProps({ activeEntry: "brain" });
    const pairAgain = wrapper.find(".twin-actions").findAll("button");
    expect(pairAgain[1].classes().join(" ")).toContain("is-active");
    expect(pairAgain[0].classes()).not.toContain("is-active");

    // 其余视图（阅读 / 文献库 / 设置）：两枚都不亮。
    await wrapper.setProps({ activeEntry: null });
    for (const button of wrapper.find(".twin-actions").findAll("button")) {
      expect(button.classes()).not.toContain("is-active");
    }

    // 点了各发各的事件。
    await buttons[0].trigger("click");
    await buttons[1].trigger("click");
    expect(wrapper.emitted("open-home")).toHaveLength(1);
    expect(wrapper.emitted("open-brain")).toHaveLength(1);
  });

  it("科研大脑入口（四期 M3 案 A）：展开态在文献库头上方、收起态在窄栏里，点击都发 open-brain", async () => {
    const wrapper = mount(LibrarySidebar, {
      props: { selected: { kind: "all" }, collapsed: false },
    });
    await flushPromises();
    const entry = wrapper.find('[data-testid="brain-open"]');
    expect(entry.exists()).toBe(true);
    expect(entry.text()).toContain("科研大脑");
    // 脑形图标在按钮里（线性描边件，svg.od-icon）。
    expect(entry.find("svg.od-icon").exists()).toBe(true);
    await entry.trigger("click");
    expect(wrapper.emitted("open-brain")).toHaveLength(1);

    await wrapper.setProps({ collapsed: true });
    const rail = wrapper.find('[data-testid="brain-open-rail"]');
    expect(rail.exists()).toBe(true);
    await rail.trigger("click");
    expect(wrapper.emitted("open-brain")).toHaveLength(2);
  });

  it("收起态：设置 + 主题两钮还是图标态、固定在窄栏最底部（R5/C3，owner 意见 15）", async () => {
    const wrapper = mount(LibrarySidebar, {
      props: { selected: { kind: "all" }, collapsed: true },
    });
    const rail = wrapper.find('[data-testid="library-sidebar-rail"]');
    expect(rail.exists()).toBe(true);
    expect(rail.find(".app-logo-rail").exists()).toBe(true);
    // 两颗钮都还在（图标态），收在底部的 rail-foot 一组里（margin-top:auto 顶到最下面）。
    const foot = rail.find('[data-testid="library-rail-foot"]');
    expect(foot.exists()).toBe(true);
    expect(foot.find('[data-testid="app-settings-open"]').exists()).toBe(true);
    expect(foot.find('[data-testid="theme-toggle-rail"]').exists()).toBe(true);
    // rail-foot 是窄栏的最后一个孩子：展开钮在上面、设置和主题在下面。
    const children = rail.element.children;
    expect(children[children.length - 1]).toBe(foot.element);
    expect(rail.find('[data-testid="library-sidebar-expand"]').exists()).toBe(true);
  });
});

describe("ToolDock 组件", () => {
  it("展开时渲染 AI 面板内容；点收起钮把 store 切到收起", async () => {
    const wrapper = mount(ToolDock);
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(true);
    await wrapper.find('[data-testid="tool-dock-collapse"]').trigger("click");
    expect(toolbox.collapsed).toBe(true);
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(false);
  });

  it("收起时是窄竖栏；点展开钮恢复", async () => {
    toolbox.collapsed = true;
    const wrapper = mount(ToolDock);
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="tool-dock-rail"]').exists()).toBe(true);

    await wrapper.find('[data-testid="tool-dock-expand"]').trigger("click");
    expect(toolbox.collapsed).toBe(false);
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(true);
  });

  it("工具确认框挂在应用顶层（R5-A/A1）：切到备注标签它还在；聊天视图模式下工具箱藏着，它也还在、照样能答", async () => {
    chat.permission = {
      id: 4,
      kind: "append_note",
      title: "把结论存为笔记",
      body: "写进《某篇》第 2 页",
      options: [],
      args: {},
    };
    const answer = vi.fn().mockResolvedValue(undefined);
    const store = await import("../../../ai/store");
    const spy = vi.spyOn(store, "answerPermissionRequest").mockImplementation(answer);

    // 全应用只有一份确认框（挂在 App 顶层，不再属于工具箱的任何一个标签）。
    const wrapper = mount(App);
    await flushPromises();
    expect(wrapper.findAll('[data-testid="permission-dialog"]')).toHaveLength(1);

    // 工具还在主应用那头等着：切到备注标签时 AI 面板卸载了，确认框不能跟着没（R2/T4）。
    await wrapper.find('[data-testid="toolbox-tab-notes"]').trigger("click");
    expect(wrapper.find('[data-testid="ai-panel"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="notes-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="permission-dialog"]').exists()).toBe(true);

    // 聊天视图模式下整个工具箱都藏着（owner 意见 10a），确认框照样在（R5-A/A1）。
    wrapper.findComponent(HomeView).vm.$emit("sent", "");
    await flushPromises();
    expect(wrapper.find('[data-testid="tool-dock"]').exists()).toBe(false);
    const dialog = wrapper.find('[data-testid="permission-dialog"]');
    expect(dialog.exists()).toBe(true);
    // 不在工具箱里：它是应用顶层的孩子（左缘拖宽把手、顶栏、标签内容是工具箱自己的孩子）。
    expect(wrapper.find('.tool-dock [data-testid="permission-dialog"]').exists()).toBe(false);

    await dialog.find('[data-testid="permission-allow"]').trigger("click");
    expect(answer).toHaveBeenCalledWith(true, "");
    spy.mockRestore();
  });

  it("没有挂起的工具请求时，确认框不占位", async () => {
    const wrapper = mount(App);
    await flushPromises();
    expect(wrapper.find('[data-testid="permission-dialog"]').exists()).toBe(false);
    expect(wrapper.findAll(".tool-dock > *").map((node) => node.attributes("data-testid"))).toEqual(
      ["tool-dock-resizer", "tool-dock-header", "ai-panel"],
    );
  });
});

describe("M7 F5：行菜单的「全文翻译」把阅读器带起来", () => {
  const record = {
    id: 1,
    collectionId: null,
    title: "Attention Is All You Need",
    authors: "",
    year: 2017,
    journal: "",
    remarks: "",
    filePath: "papers/a.pdf",
    currentPage: 1,
    totalPages: 15,
    progressPercent: null,
    createdAt: "2026-12-24 12:00:00",
  };

  it("普通点行：阅读器照常打开；菜单里点「全文翻译」：阅读器被告知一打开就开始翻译", async () => {
    mocks.listPapers.mockResolvedValue([record]);
    const wrapper = mount(App);
    await flushPromises();
    // R4/T3 起应用默认落在首页；进文献库要先点一次「全部文献」。
    await wrapper.find('[data-testid="scope-all"]').trigger("click");
    await flushPromises();

    await wrapper.find('[data-testid="paper-row-1"]').trigger("click");
    expect(wrapper.findComponent(PdfReader).props("translateOnOpen")).toBe(false);

    wrapper.findComponent(PdfReader).vm.$emit("close");
    await flushPromises();
    // 关掉文献回首页（R4/T3）：再进文献库。
    await wrapper.find('[data-testid="scope-all"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="row-menu-1-trigger"]').trigger("click");
    await wrapper.find('[data-testid="row-menu-1-translate"]').trigger("click");
    expect(wrapper.findComponent(PdfReader).props("translateOnOpen")).toBe(true);

    // 返回列表，标记清掉：下一篇不会莫名其妙开始翻译。
    wrapper.findComponent(PdfReader).vm.$emit("close");
    await flushPromises();
    // 关掉文献回首页（R4/T3）：再进文献库。
    await wrapper.find('[data-testid="scope-all"]').trigger("click");
    await flushPromises();
    expect(wrapper.findComponent(PdfReader).exists()).toBe(false);
    await wrapper.find('[data-testid="paper-row-1"]').trigger("click");
    expect(wrapper.findComponent(PdfReader).props("translateOnOpen")).toBe(false);
  });
});

describe("App：阅读器开着时跳到另一篇（引用芯片 / open_paper，二期 E1/E2）", () => {
  const first = {
    id: 1,
    title: "第一篇",
    authors: "",
    year: 2017,
    journal: "",
    remarks: "",
    filePath: "papers/a.pdf",
    currentPage: 1,
    totalPages: 15,
    progressPercent: null,
    createdAt: "2026-12-24 12:00:00",
  };
  const second = { ...first, id: 2, title: "第二篇", filePath: "papers/b.pdf" };

  beforeEach(() => {
    // 阅读器在这个壳里读不到文件（没有 Tauri IPC）：只看它拿到了哪一篇、哪一页。
    mocks.listPapers.mockResolvedValue([first, second]);
  });

  it("换一篇：阅读器整篇重建，并带着目标页", async () => {
    const wrapper = mount(App);
    await flushPromises();
    // R4/T3 起应用默认落在首页；进文献库要先点一次「全部文献」。
    await wrapper.find('[data-testid="scope-all"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="paper-row-1"]').trigger("click");
    const before = wrapper.findComponent(PdfReader);
    expect(before.props("paper").id).toBe(1);

    requestOpenPaper(2, 7);
    await flushPromises();
    await flushPromises();

    const after = wrapper.findComponent(PdfReader);
    expect(after.props("paper").id).toBe(2);
    // 实例必须是新的：不重建的话阅读器还显示上一篇的文档，只会把旧文档翻到第 7 页。
    expect(after.vm.$.uid).not.toBe(before.vm.$.uid);
    expect(after.props("jump")?.page).toBe(7);
  });

  it("同一篇：不重建，只翻页", async () => {
    const wrapper = mount(App);
    await flushPromises();
    // R4/T3 起应用默认落在首页；进文献库要先点一次「全部文献」。
    await wrapper.find('[data-testid="scope-all"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="paper-row-1"]').trigger("click");
    const before = wrapper.findComponent(PdfReader);

    requestOpenPaper(1, 5);
    await flushPromises();

    const after = wrapper.findComponent(PdfReader);
    expect(after.vm.$.uid).toBe(before.vm.$.uid);
    expect(after.props("jump")?.page).toBe(5);
  });

  it("跳过页之后从列表普通打开：不带旧的目标页", async () => {
    const wrapper = mount(App);
    await flushPromises();
    // R4/T3 起应用默认落在首页；进文献库要先点一次「全部文献」。
    await wrapper.find('[data-testid="scope-all"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="paper-row-1"]').trigger("click");
    requestOpenPaper(1, 5);
    await flushPromises();
    expect(wrapper.findComponent(PdfReader).props("jump")?.page).toBe(5);

    wrapper.findComponent(PdfReader).vm.$emit("close");
    await flushPromises();
    // 关掉文献回首页（R4/T3）：再进文献库。
    await wrapper.find('[data-testid="scope-all"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="paper-row-2"]').trigger("click");
    const reopened = wrapper.findComponent(PdfReader);
    expect(reopened.props("paper").id).toBe(2);
    expect(reopened.props("jump")).toBeNull();
  });
});
