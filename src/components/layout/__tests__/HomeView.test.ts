import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import HomeView from "../HomeView.vue";
import { fileDrag } from "../../../fileDrop";

const mocks = vi.hoisted(() => ({
  suggestCollectionName: vi.fn(),
  createCollection: vi.fn(),
  pickPdfFiles: vi.fn(),
  importPdfs: vi.fn(),
  sendFromHome: vi.fn(),
  openConversation: vi.fn(),
  selectSession: vi.fn(),
  renameSession: vi.fn(),
  deleteSession: vi.fn(),
  createSession: vi.fn(),
  chatState: {
    error: "",
    sessions: [] as unknown[],
    session: null as unknown,
  },
}));

vi.mock("../../../api/collections", () => ({
  suggestCollectionName: mocks.suggestCollectionName,
  createCollection: mocks.createCollection,
}));

vi.mock("../../../api/library", () => ({
  pickPdfFiles: mocks.pickPdfFiles,
  importPdfs: mocks.importPdfs,
  filterPdfPaths: (paths: string[]) => paths.filter((p) => p.toLowerCase().endsWith(".pdf")),
}));

vi.mock("../../../ai/store", () => ({
  sendFromHome: mocks.sendFromHome,
  chat: mocks.chatState,
  openConversation: mocks.openConversation,
  selectSession: mocks.selectSession,
  renameSession: mocks.renameSession,
  deleteSession: mocks.deleteSession,
  createSession: mocks.createSession,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sendFromHome.mockResolvedValue(11);
  mocks.suggestCollectionName.mockResolvedValue("知识图谱补全");
  mocks.createCollection.mockResolvedValue({ id: 3, name: "知识图谱补全", parentId: null });
  mocks.importPdfs.mockResolvedValue([
    { status: "added", paperId: 1 },
    { status: "added", paperId: 2 },
    { status: "duplicate", existingId: 1 },
  ]);
  mocks.pickPdfFiles.mockResolvedValue(null);
  mocks.chatState.error = "";
  mocks.chatState.sessions = [];
  mocks.chatState.session = null;
});

afterEach(() => {
  document.body.innerHTML = "";
  fileDrag.active = false;
  fileDrag.zone = null;
  fileDrag.collectionId = null;
});

async function mounted() {
  const wrapper = mount(HomeView);
  await flushPromises();
  return wrapper;
}

describe("HomeView 首页（三期 R4/T3）", () => {
  it("输入框下方有历史会话区（v0.4 R1/T5）：挂载时刷一次会话列表，点一条只在右栏切过去；限高内滚", async () => {
    mocks.chatState.sessions = [
      {
        id: 7,
        paperId: null,
        kind: "workspace",
        title: "上一轮的头脑风暴",
        backend: "auto",
        agentSessionId: "",
        scope: "software",
        collectionId: null,
        createdAt: "2026-12-28 10:00:00",
        updatedAt: "2026-12-28 10:00:00",
      },
    ];
    const wrapper = await mounted();

    const block = wrapper.find('[data-testid="home-history"]');
    expect(block.exists()).toBe(true);
    expect(block.text()).toContain("上一轮的头脑风暴");
    // 挂载时刷了会话列表（工作台口径，不挑开任何一个）。
    expect(mocks.openConversation).toHaveBeenCalledWith(null);
    // 点一条：只在右栏切过去（R6-A/E1 的语义），不发任何视图切换。
    await wrapper.find('[data-testid="session-select"]').trigger("click");
    expect(mocks.selectSession).toHaveBeenCalledWith(7);
    // 限高内滚的壳子。
    expect(wrapper.find('[data-testid="home-history"] .home-hist-body').classes()).toContain(
      "home-hist-body",
    );
  });

  it("空输入、无附件时发送不发起任何流程", async () => {
    const wrapper = await mounted();
    await wrapper.find('[data-testid="home-send"]').trigger("click");
    expect(mocks.sendFromHome).not.toHaveBeenCalled();
    expect(mocks.suggestCollectionName).not.toHaveBeenCalled();
  });

  it("不带附件发送：软件级头脑风暴会话，交给 App 进聊天视图（R5-A/A1）", async () => {
    const wrapper = await mounted();
    await wrapper.find('[data-testid="home-input"]').setValue("帮我梳理知识图谱补全的方法");
    await wrapper.find('[data-testid="home-composer"]').trigger("submit");

    expect(mocks.sendFromHome).toHaveBeenCalledWith({
      text: "帮我梳理知识图谱补全的方法",
      scope: "software",
    });
    expect(mocks.suggestCollectionName).not.toHaveBeenCalled();
    expect((wrapper.find('[data-testid="home-input"]').element as HTMLTextAreaElement).value).toBe(
      "",
    );
    // 发送成功就通知 App（进聊天视图），首页自己不再留一句状态。
    expect(wrapper.emitted("sent")).toEqual([[""]]);
    expect(wrapper.find('[data-testid="home-status"]').exists()).toBe(false);
  });

  it("附件显示为可移除的 chips；作用域自动变目录级", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/综述.pdf", "/a/R-GCN.pdf"]);
    const wrapper = await mounted();
    await wrapper.find('[data-testid="home-attach"]').trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="attach-chips"]').text()).toContain("综述.pdf");
    expect(wrapper.find('[data-testid="home-scope"]').text()).toBe("目录级 · 本目录");

    await wrapper.find('[data-testid="chip-x-综述.pdf"]').trigger("click");
    expect(wrapper.find('[data-testid="attach-chips"]').text()).not.toContain("综述.pdf");
    // 还剩一篇附件，仍是目录级；全移除才回到软件级。
    expect(wrapper.find('[data-testid="home-scope"]').text()).toBe("目录级 · 本目录");
    await wrapper.find('[data-testid="chip-x-R-GCN.pdf"]').trigger("click");
    expect(wrapper.find('[data-testid="home-scope"]').text()).toBe("软件级 · 全部文献");
  });

  it("带附件发送：模型起名 → 可编辑确认框；取消则整单取消（目录、导入、会话都不发）", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/综述.pdf"]);
    const wrapper = await mounted();
    await wrapper.find('[data-testid="home-attach"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="home-input"]').setValue("梳理这个方向");
    await wrapper.find('[data-testid="home-composer"]').trigger("submit");
    await flushPromises();

    expect(mocks.suggestCollectionName).toHaveBeenCalledWith("梳理这个方向");
    const confirm = wrapper.find('[data-testid="home-name-confirm"]');
    expect(confirm.exists()).toBe(true);
    expect((wrapper.find('[data-testid="home-dir-name"]').element as HTMLInputElement).value).toBe(
      "知识图谱补全",
    );

    await wrapper.find('[data-testid="home-dir-cancel"]').trigger("click");
    expect(mocks.createCollection).not.toHaveBeenCalled();
    expect(mocks.importPdfs).not.toHaveBeenCalled();
    expect(mocks.sendFromHome).not.toHaveBeenCalled();
    // 整单取消：输入与附件都留在原地。
    expect((wrapper.find('[data-testid="home-input"]').element as HTMLTextAreaElement).value).toBe(
      "梳理这个方向",
    );
    expect(wrapper.find('[data-testid="attach-chips"]').text()).toContain("综述.pdf");
  });

  it("确认目录名：建目录 → 文件导入该目录 → 目录级会话 → 交给 App 进聊天视图（R5-A/A1）", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/综述.pdf", "/a/R-GCN.pdf"]);
    const wrapper = await mounted();
    await wrapper.find('[data-testid="home-attach"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="home-input"]').setValue("梳理这个方向");
    await wrapper.find('[data-testid="home-composer"]').trigger("submit");
    await flushPromises();

    // 名字可编辑：改了就用改过的。
    await wrapper.find('[data-testid="home-dir-name"]').setValue("图神经网络");
    await wrapper.find('[data-testid="home-dir-ok"]').trigger("click");
    await flushPromises();

    expect(mocks.createCollection).toHaveBeenCalledWith(null, "图神经网络");
    expect(mocks.importPdfs).toHaveBeenCalledWith(["/a/综述.pdf", "/a/R-GCN.pdf"], 3);
    expect(mocks.sendFromHome).toHaveBeenCalledWith({
      text: "梳理这个方向",
      scope: "directory",
      collectionId: 3,
    });
    // 发送成功：那句话交给 App（进聊天视图，在视图顶部显示一次），首页自己不再显示。
    expect(wrapper.emitted("sent")).toEqual([
      ["目录「图神经网络」已建，导入 2 篇，重复跳过 1 篇；提问已发给科研助手"],
    ]);
    expect(wrapper.find('[data-testid="home-status"]').exists()).toBe(false);
    // 发送完成：输入与附件清空。
    expect((wrapper.find('[data-testid="home-input"]').element as HTMLTextAreaElement).value).toBe(
      "",
    );
    expect(wrapper.find('[data-testid="attach-chips"]').exists()).toBe(false);
  });

  it("起名调用失败：用兜底名继续，流程不拦", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/x.pdf"]);
    mocks.suggestCollectionName.mockRejectedValue(new Error("no ipc"));
    const wrapper = await mounted();
    await wrapper.find('[data-testid="home-attach"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="home-input"]').setValue("方向");
    await wrapper.find('[data-testid="home-composer"]').trigger("submit");
    await flushPromises();

    expect((wrapper.find('[data-testid="home-dir-name"]').element as HTMLInputElement).value).toBe(
      "新建目录",
    );
  });

  it("会话没起来（还有一轮在回答）：目录建了、状态说明原因，不切目录", async () => {
    mocks.pickPdfFiles.mockResolvedValue(["/a/x.pdf"]);
    mocks.sendFromHome.mockResolvedValue(null);
    mocks.chatState.error = "另一个会话还在回答，结束或停止之后才能发送。";
    const wrapper = await mounted();
    await wrapper.find('[data-testid="home-attach"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="home-input"]').setValue("方向");
    await wrapper.find('[data-testid="home-composer"]').trigger("submit");
    await flushPromises();
    await wrapper.find('[data-testid="home-dir-ok"]').trigger("click");
    await flushPromises();

    expect(wrapper.emitted("open-collection")).toBeUndefined();
    expect(wrapper.find('[data-testid="home-status"]').text()).toContain("另一个会话还在回答");
  });
});

describe("HomeView v0.4.7：拖文件进首页", () => {
  it("拖到首页上高亮并提示「松开导入」", async () => {
    const wrapper = await mounted();
    fileDrag.active = true;
    fileDrag.zone = "home";
    await flushPromises();
    expect(wrapper.find('[data-testid="home-drop-overlay"]').text()).toContain("松开导入");
  });

  it("拖入 PDF：进附件并复用起名 / 建目录流程（同一条导入管线）", async () => {
    const wrapper = await mounted();
    await (
      wrapper.vm as unknown as { ingestDroppedFiles: (paths: string[]) => Promise<void> }
    ).ingestDroppedFiles(["/a/综述.pdf", "/a/R-GCN.pdf"]);
    await flushPromises();

    expect(wrapper.find('[data-testid="attach-chips"]').text()).toContain("综述.pdf");
    expect(wrapper.find('[data-testid="home-name-confirm"]').exists()).toBe(true);
  });

  it("拖入的非 PDF：一个都不进附件，提示列出被拒文件名", async () => {
    const wrapper = await mounted();
    await (
      wrapper.vm as unknown as { ingestDroppedFiles: (paths: string[]) => Promise<void> }
    ).ingestDroppedFiles(["/a/notes.txt", "/a/cover.png"]);
    await flushPromises();

    expect(wrapper.find('[data-testid="attach-chips"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="home-status"]').text()).toContain("没有可导入的 PDF");
    expect(wrapper.find('[data-testid="home-status"]').text()).toContain("notes.txt");
  });
});
