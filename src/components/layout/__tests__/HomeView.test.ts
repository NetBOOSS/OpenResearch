import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import HomeView from "../HomeView.vue";

const mocks = vi.hoisted(() => ({
  suggestCollectionName: vi.fn(),
  createCollection: vi.fn(),
  pickPdfFiles: vi.fn(),
  importPdfs: vi.fn(),
  sendFromHome: vi.fn(),
  chatState: {
    error: "",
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
});

afterEach(() => {
  document.body.innerHTML = "";
});

async function mounted() {
  const wrapper = mount(HomeView);
  await flushPromises();
  return wrapper;
}

describe("HomeView 首页（三期 R4/T3）", () => {
  it("空输入、无附件时发送不发起任何流程", async () => {
    const wrapper = await mounted();
    await wrapper.find('[data-testid="home-send"]').trigger("click");
    expect(mocks.sendFromHome).not.toHaveBeenCalled();
    expect(mocks.suggestCollectionName).not.toHaveBeenCalled();
  });

  it("不带附件发送：软件级头脑风暴会话，提示已挂入科研对话分组", async () => {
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
    expect(wrapper.find('[data-testid="home-status"]').text()).toContain("科研对话");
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

  it("确认目录名：建目录 → 文件导入该目录 → 目录级会话 → 通知 App 切到该目录", async () => {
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
    // 首页当场被文献列表换掉：导入结果这句话跟着目录号一起交给 App，由列表显示。
    expect(wrapper.emitted("open-collection")).toEqual([
      [3, "目录「图神经网络」已建，导入 2 篇，重复跳过 1 篇；提问已发给科研助手"],
    ]);
    expect(wrapper.find('[data-testid="home-status"]').text()).toContain("图神经网络");
    expect(wrapper.find('[data-testid="home-status"]').text()).toContain("导入 2 篇");
    expect(wrapper.find('[data-testid="home-status"]').text()).toContain("重复跳过 1 篇");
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
