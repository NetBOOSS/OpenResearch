import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import KnowledgePanel from "../KnowledgePanel.vue";
import MiniGraph2d from "../MiniGraph2d.vue";
import type { PaperExtraction, Subgraph } from "../../../api/brain";
import type { PaperRecord } from "../../../api/library";

const mocks = vi.hoisted(() => ({
  kgPaperSubgraph: vi.fn(),
  kgPaperExtraction: vi.fn(),
  kgUpdateTriple: vi.fn(),
  kgDeleteTriple: vi.fn(),
  kgExtractPaperNow: vi.fn(),
  kgReextractPaper: vi.fn(),
  requestKnowledgeJump: vi.fn(),
  requestOpenPaper: vi.fn(),
  requestKnowledgeFocus: vi.fn(),
}));

vi.mock("../../../api/brain", () => ({
  kgPaperSubgraph: mocks.kgPaperSubgraph,
  kgPaperExtraction: mocks.kgPaperExtraction,
  kgUpdateTriple: mocks.kgUpdateTriple,
  kgDeleteTriple: mocks.kgDeleteTriple,
  kgExtractPaperNow: mocks.kgExtractPaperNow,
  kgReextractPaper: mocks.kgReextractPaper,
}));

vi.mock("../../../reader/knowledgeStore", () => ({
  requestKnowledgeJump: mocks.requestKnowledgeJump,
  requestKnowledgeFocus: mocks.requestKnowledgeFocus,
  knowledgeJump: { value: null },
  knowledgeFocus: { value: null },
}));

vi.mock("../../../ai/refs", () => ({
  requestOpenPaper: mocks.requestOpenPaper,
  openRequest: { value: null },
  paperTitles: { value: new Map() },
  titleVersion: { value: 0 },
}));

enableAutoUnmount(afterEach);

const paper: PaperRecord = {
  id: 8,
  collectionId: 3,
  title: "Grounding LLM Reasoning",
  authors: "",
  year: null,
  journal: "",
  remarks: "",
  createdAt: "2026-12-27 10:00:00",
  updatedAt: "2026-12-27 10:00:00",
  currentPage: 1,
  totalPages: 26,
  filePath: "papers/8.pdf",
  fileSize: 1,
} as unknown as PaperRecord;

function subgraph(): Subgraph {
  return {
    paperId: 8,
    nodes: [
      {
        id: 1,
        name: "R-GCN",
        nameZh: "关系图卷积网络",
        entityType: "method",
        mentionCount: 9,
        firstSeenSegment: 1,
        firstSeenPage: 1,
      },
      {
        id: 2,
        name: "message passing",
        nameZh: "消息传递",
        entityType: "concept",
        mentionCount: 5,
        firstSeenSegment: 2,
        firstSeenPage: 1,
      },
      {
        id: 3,
        name: "FB15k-237",
        nameZh: "",
        entityType: "dataset",
        mentionCount: 3,
        firstSeenSegment: 3,
        firstSeenPage: 2,
      },
      // 自身翻译（模型按原样返回的标识名）不该显示成「PubHealth · PubHealth」。
      {
        id: 4,
        name: "PubHealth",
        nameZh: "PubHealth",
        entityType: "",
        mentionCount: 2,
        firstSeenSegment: 4,
        firstSeenPage: 2,
      },
    ],
    edges: [
      {
        id: 11,
        subjectId: 1,
        objectId: 2,
        predicate: "采用",
        predicateNorm: "使用",
        confidence: 0.92,
        sourceSegment: 2,
        sourcePage: 1,
        edited: false,
      },
      {
        id: 12,
        subjectId: 1,
        objectId: 3,
        predicate: "评估于",
        predicateNorm: "评估于",
        confidence: 0.81,
        sourceSegment: 3,
        sourcePage: 5,
        edited: false,
      },
      {
        id: 13,
        subjectId: 4,
        objectId: 1,
        predicate: "对比",
        predicateNorm: "对比",
        confidence: 0.5,
        sourceSegment: 4,
        sourcePage: 6,
        edited: true,
      },
    ],
  };
}

function extraction(partial: Partial<PaperExtraction>): PaperExtraction {
  return {
    paperId: 8,
    status: "done",
    segmentsDone: 3,
    segmentsTotal: 3,
    triples: 2,
    promptTokens: 1200,
    completionTokens: 300,
    model: "deepseek-flash",
    providerName: "DeepSeek",
    finishedAt: "2026-12-27 04:51:30",
    lastError: "",
    manual: true,
    autoExtract: false,
    ...partial,
  };
}

async function open(state: Partial<PaperExtraction> = {}, graph: Subgraph | null = null) {
  mocks.kgPaperSubgraph.mockResolvedValue(graph ?? subgraph());
  mocks.kgPaperExtraction.mockResolvedValue(extraction(state));
  const wrapper = mount(KnowledgePanel, { props: { paper }, attachTo: document.body });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.kgUpdateTriple.mockResolvedValue(undefined);
  mocks.kgDeleteTriple.mockResolvedValue(undefined);
  mocks.kgExtractPaperNow.mockResolvedValue(undefined);
  mocks.kgReextractPaper.mockResolvedValue(undefined);
});

describe("KnowledgePanel（四期 M2「知识」标签页）", () => {
  it("已完成态：状态条带摘要读数、子图与三元组列表都渲染，行内容对得上", async () => {
    const wrapper = await open();
    expect(wrapper.find('[data-testid="knowledge-status-text"]').text()).toContain(
      "已抽取 2 条三元组（DeepSeek / deepseek-flash · 1,500 tokens）",
    );
    expect(wrapper.find('[data-testid="kg-mini-graph"]').exists()).toBe(true);
    // 彩色状态点（v0.4 R2/T3）：抽取完成是绿的。
    expect(wrapper.find('[data-testid="knowledge-status-dot"]').classes()).toContain("dot-green");
    const rows = wrapper.findAll('[data-testid^="knowledge-row-"]');
    expect(rows.length).toBe(3);
    // 默认按置信度排序：0.92 的「采用」在前；实体显示双名（UX1/G3）。
    expect(rows[0].text()).toContain("R-GCN · 关系图卷积网络");
    expect(rows[0].text()).toContain("message passing · 消息传递");
    // 第二行（评估于 FB15k-237）里，无译名的实体照旧单名显示。
    expect(rows[1].text()).toContain("FB15k-237");
    // 第三行：身翻译不拼双名（不会出现「PubHealth · PubHealth」）。
    expect(rows[2].text()).toContain("PubHealth");
    expect(rows[2].text()).not.toContain("PubHealth · PubHealth");
    // 第三行是人工编辑过的：标「已编辑」，不再显示置信度（重新抽取时它会保留）。
    expect(rows[2].text()).toContain("P6 · 段4");
    expect(rows[2].text()).toContain("已编辑");
    expect(rows[2].text()).not.toContain("0.50");
    expect(rows[0].text()).toContain("—采用→");
    expect(rows[0].text()).toContain("message passing");
    expect(rows[0].text()).toContain("P1 · 段2");
    expect(rows[0].text()).toContain("0.92");
  });

  it("知识详情面板（v0.4 R2/T2）：点三元组行的主语打开，按谓词分组、可跳出处、可聚焦", async () => {
    const wrapper = await open();
    // 点第一行的主语（R-GCN）：面板滑出，标题双语、类型、按谓词分组。
    await wrapper.find('[data-testid="triple-subject"]').trigger("click");
    const panel = wrapper.find('[data-testid="knowledge-detail"]');
    expect(panel.classes()).toContain("is-open");
    expect(panel.find('[data-testid="knowledge-detail-title"]').text()).toBe("R-GCN");
    expect(panel.find('[data-testid="knowledge-detail-sub"]').text()).toBe(
      "关系图卷积网络 · method",
    );
    const rows = panel.findAll('[data-testid="knowledge-detail-row"]');
    // R-GCN 相关的三条：采用 + 评估于 + ←对比（PubHealth 发）。
    expect(rows.length).toBe(3);
    expect(rows[0].text()).toContain("message passing · 消息传递");
    expect(rows[0].text()).toContain("跳出处");
    expect(rows[2].text()).toContain("PubHealth");
    expect(rows[2].text()).toContain("←");

    // 跳出处：翻页 + 高亮走总线（面板留着，读者可以回来）。
    await rows[0].find(".kd-jump").trigger("click");
    expect(mocks.requestKnowledgeJump).toHaveBeenLastCalledWith(8, 1, "R-GCN");
    expect(panel.classes()).toContain("is-open");

    // 来源文献行：本文 + 最早出现页。
    const source = panel.find('[data-testid="knowledge-detail-source"]');
    expect(source.text()).toContain("Grounding LLM Reasoning");
    expect(source.text()).toContain("p.1");

    // 在图谱中聚焦：发总线请求 + 向上发 expand（开 2D 全屏），面板收起。
    await panel.find('[data-testid="knowledge-detail-focus"]').trigger("click");
    expect(mocks.requestKnowledgeFocus).toHaveBeenLastCalledWith("1");
    expect(wrapper.emitted("expand")).toHaveLength(1);
    expect(panel.classes()).not.toContain("is-open");

    // 关闭按钮也收面板。
    await wrapper.find('[data-testid="triple-subject"]').trigger("click");
    await wrapper.find('[data-testid="knowledge-detail-close"]').trigger("click");
    expect(panel.classes()).not.toContain("is-open");
  });

  it("2D 小图点节点也开详情面板（v0.4 R2/T2）", async () => {
    const wrapper = await open();
    (
      wrapper.findComponent(MiniGraph2d).vm as unknown as {
        $emit: (event: string, id: number) => void;
      }
    ).$emit("select", 2);
    await flushPromises();
    expect(wrapper.find('[data-testid="knowledge-detail"]').classes()).toContain("is-open");
    expect(wrapper.find('[data-testid="knowledge-detail-title"]').text()).toBe("message passing");
    expect(wrapper.find('[data-testid="knowledge-detail-sub"]').text()).toContain("concept");
  });

  it("谓词筛选与排序切换", async () => {
    const wrapper = await open();
    await wrapper.find('[data-testid="knowledge-filter"]').setValue("评估于");
    expect(wrapper.findAll('[data-testid^="knowledge-row-"]').length).toBe(1);
    expect(wrapper.find('[data-testid="knowledge-row-12"]').exists()).toBe(true);

    await wrapper.find('[data-testid="knowledge-filter"]').setValue("");
    await wrapper.find('[data-testid="knowledge-sort"]').trigger("click");
    expect(wrapper.find('[data-testid="knowledge-sort"]').text()).toBe("按主语");
  });

  it("未抽取态：状态条引导、立即抽取走 M1 队列；抽取中显示段进度", async () => {
    // 这一篇还没有子图：抽取状态与子图是两回事，空图时给「先抽取一次」的引导。
    const wrapper = await open({ status: null, triples: 0 }, { paperId: 8, nodes: [], edges: [] });
    expect(wrapper.find('[data-testid="knowledge-status-text"]').text()).toContain("还没抽取过");
    // 还没抽取：灰点。
    expect(wrapper.find('[data-testid="knowledge-status-dot"]').classes()).toContain("dot-grey");
    expect(wrapper.find('[data-testid="knowledge-graph-empty"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="knowledge-expand"]').attributes("disabled")).toBeDefined();

    await wrapper.find('[data-testid="knowledge-extract-now"]').trigger("click");
    await flushPromises();
    expect(mocks.kgExtractPaperNow).toHaveBeenCalledWith(8);

    const running = await open({
      status: "running",
      segmentsDone: 12,
      segmentsTotal: 37,
    });
    expect(running.find('[data-testid="knowledge-status-text"]').text()).toContain(
      "抽取中：第 12/37 段",
    );
  });

  it("排队中（v0.4.7）：自动抽取关着、也不是读者点的篇——状态条点明入口；读者点的篇照旧", async () => {
    const stale = await open({ status: "pending", manual: false, autoExtract: false });
    expect(stale.find('[data-testid="knowledge-status-text"]').text()).toBe(
      "排队中，但自动抽取已关：点「立即抽取」开始。",
    );
    expect(stale.find('[data-testid="knowledge-status-dot"]').classes()).toContain("dot-yellow");
    expect(stale.find('[data-testid="knowledge-extract-now"]').text()).toBe("立即抽取");
    expect(stale.find('[data-testid="knowledge-extract-now"]').attributes("title")).toContain(
      "手动触发：不点不会自动跑",
    );
    stale.unmount();

    const manual = await open({ status: "pending", manual: true, autoExtract: false });
    expect(manual.find('[data-testid="knowledge-status-text"]').text()).toBe(
      "排队中，等前面的文献抽完。",
    );
    manual.unmount();

    const autoOn = await open({ status: "pending", manual: false, autoExtract: true });
    expect(autoOn.find('[data-testid="knowledge-status-text"]').text()).toBe(
      "排队中，等前面的文献抽完。",
    );
  });

  it("失败态：错误可见、按钮文案变「重试抽取」；完成态的重抽在菜单里", async () => {
    const failed = await open({ status: "failed", lastError: "段 3 两次调用都失败：超时" });
    expect(failed.find('[data-testid="knowledge-status-text"]').text()).toContain("抽取失败");
    // 抽取失败：红点。
    expect(failed.find('[data-testid="knowledge-status-dot"]').classes()).toContain("dot-red");
    expect(failed.find('[data-testid="knowledge-extract-now"]').text()).toBe("重试抽取");

    const done = await open();
    expect(done.find('[data-testid="knowledge-extract-now"]').exists()).toBe(false);
    await done.find('[data-testid="knowledge-menu"]').trigger("click");
    await done.find('[data-testid="knowledge-reextract"]').trigger("click");
    await flushPromises();
    expect(mocks.kgReextractPaper).toHaveBeenCalledWith(8);
  });

  it("跳到出处：翻页走 openRequest 总线，高亮请求带主语实体", async () => {
    const wrapper = await open();
    await wrapper.find('[data-testid="knowledge-jump-12"]').trigger("click");
    expect(mocks.requestKnowledgeJump).toHaveBeenCalledWith(8, 5, "R-GCN");
    expect(mocks.requestOpenPaper).toHaveBeenCalledWith(8, 5);
  });

  it("编辑：就地三格改完保存走 kg_update_triple，之后整块刷新", async () => {
    const wrapper = await open();
    await wrapper.find('[data-testid="knowledge-edit-btn-11"]').trigger("click");
    const edit = wrapper.find('[data-testid="knowledge-edit-11"]');
    expect(edit.exists()).toBe(true);
    const inputs = edit.findAll("input");
    expect(inputs.length).toBe(3);
    await inputs[1].setValue("使用");
    await inputs[2].setValue("FB15k-237");
    await wrapper.find('[data-testid="knowledge-save-11"]').trigger("click");
    await flushPromises();
    expect(mocks.kgUpdateTriple).toHaveBeenCalledWith(11, "R-GCN", "使用", "FB15k-237");
    expect(mocks.kgPaperSubgraph.mock.calls.length).toBeGreaterThanOrEqual(2);
    // 出错（撞键）原样展示，编辑框不消失。
    mocks.kgUpdateTriple.mockRejectedValue(
      new Error("库里已有同一条（主语·谓词·宾语都相同）的三元组"),
    );
    await wrapper.find('[data-testid="knowledge-edit-btn-11"]').trigger("click");
    await wrapper.find('[data-testid="knowledge-save-11"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="knowledge-error"]').text()).toContain("已有同一条");
  });

  it("删除：二次确认后才发命令，取消不发", async () => {
    const wrapper = await open();
    await wrapper.find('[data-testid="knowledge-delete-btn-11"]').trigger("click");
    expect(mocks.kgDeleteTriple).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="knowledge-confirm-11"]').exists()).toBe(true);

    await wrapper.find('[data-testid="knowledge-delete-no-11"]').trigger("click");
    expect(mocks.kgDeleteTriple).not.toHaveBeenCalled();

    await wrapper.find('[data-testid="knowledge-delete-btn-11"]').trigger("click");
    await wrapper.find('[data-testid="knowledge-delete-yes-11"]').trigger("click");
    await flushPromises();
    expect(mocks.kgDeleteTriple).toHaveBeenCalledWith(11);
  });

  it("「2D 全屏」按钮：有子图时可点并向上发 expand", async () => {
    const wrapper = await open();
    expect(wrapper.find('[data-testid="knowledge-expand"]').attributes("disabled")).toBeUndefined();
    await wrapper.find('[data-testid="knowledge-expand"]').trigger("click");
    expect(wrapper.emitted("expand")).toHaveLength(1);
  });

  it("命令不可用：错误行展示且不再轮询", async () => {
    mocks.kgPaperSubgraph.mockRejectedValue(new Error("invoke 只在应用里可用"));
    mocks.kgPaperExtraction.mockRejectedValue(new Error("invoke 只在应用里可用"));
    const wrapper = mount(KnowledgePanel, { props: { paper } });
    await flushPromises();
    expect(wrapper.find('[data-testid="knowledge-error"]').text()).toContain(
      "invoke 只在应用里可用",
    );
  });
});
