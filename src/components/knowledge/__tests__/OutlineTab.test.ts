import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import OutlineTab from "../OutlineTab.vue";
import { outlineSide } from "../outlineSide";
import type { PaperExtraction, Subgraph } from "../../../api/brain";
import type { PaperRecord } from "../../../api/library";
import { readerNav } from "../../../reader/readerNav";

const mocks = vi.hoisted(() => ({
  kgPaperSubgraph: vi.fn(),
  kgPaperExtraction: vi.fn(),
  kgUpdateTriple: vi.fn(),
  kgDeleteTriple: vi.fn(),
  kgExtractPaperNow: vi.fn(),
  kgReextractPaper: vi.fn(),
  getPageTexts: vi.fn(),
}));

vi.mock("../../../api/brain", () => ({
  kgPaperSubgraph: mocks.kgPaperSubgraph,
  kgPaperExtraction: mocks.kgPaperExtraction,
  kgUpdateTriple: mocks.kgUpdateTriple,
  kgDeleteTriple: mocks.kgDeleteTriple,
  kgExtractPaperNow: mocks.kgExtractPaperNow,
  kgReextractPaper: mocks.kgReextractPaper,
}));

vi.mock("../../../api/library", () => ({
  getPageTexts: mocks.getPageTexts,
}));

enableAutoUnmount(afterEach);

const paper = {
  id: 8,
  title: "Grounding LLM Reasoning",
  filePath: "papers/8.pdf",
  currentPage: 1,
  createdAt: "2026-12-27 10:00:00",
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
        sourcePage: 3,
        edited: false,
      },
    ],
  };
}

const extraction = (): PaperExtraction => ({
  paperId: 8,
  status: "done",
  segmentsDone: 12,
  segmentsTotal: 12,
  triples: 1,
  promptTokens: 100,
  completionTokens: 50,
  model: "test-model",
  providerName: "测试",
  finishedAt: null,
  lastError: "",
});

async function open() {
  mocks.kgPaperSubgraph.mockResolvedValue(subgraph());
  mocks.kgPaperExtraction.mockResolvedValue(extraction());
  mocks.getPageTexts.mockResolvedValue([]);
  const wrapper = mount(OutlineTab, { props: { paper } });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  outlineSide.value = "outline";
  readerNav.paperId = null;
  readerNav.outline = [];
  readerNav.pageCount = 0;
  readerNav.page = 1;
});

afterEach(() => {
  outlineSide.value = "outline";
  readerNav.paperId = null;
});

describe("OutlineTab：右栏「知识」标签的壳（P5B3/E4；口径修正 P5E2/F0）", () => {
  it("默认落在脉络一侧：是节目录，图谱那一侧的东西不在", async () => {
    readerNav.paperId = 8;
    readerNav.outline = [{ title: "Introduction", pageNumber: 1, children: [] }];
    readerNav.pageCount = 26;
    const wrapper = await open();
    expect(wrapper.find('[data-testid="outline-side-outline"]').attributes("aria-selected")).toBe(
      "true",
    );
    expect(wrapper.find('[data-testid="outline-pane"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="outline-item-0"]').exists()).toBe(true);
    // 图谱侧的知识面板没挂：不去读子图。
    expect(wrapper.find('[data-testid="knowledge-pane"]').exists()).toBe(false);
    expect(mocks.kgPaperSubgraph).not.toHaveBeenCalled();
  });

  it("切到图谱一侧：原知识面板原样在（2D 小图、三元组列表、编辑 / 删除 / 跳出处入口）", async () => {
    readerNav.paperId = 8;
    readerNav.pageCount = 26;
    const wrapper = await open();
    await wrapper.find('[data-testid="outline-side-graph"]').trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="outline-side-graph"]').attributes("aria-selected")).toBe(
      "true",
    );
    expect(wrapper.find('[data-testid="outline-pane"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="knowledge-pane"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="knowledge-status"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="knowledge-expand"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="knowledge-row-11"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="knowledge-jump-11"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="knowledge-edit-btn-11"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="knowledge-delete-btn-11"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="knowledge-filter"]').exists()).toBe(true);
    // 行上的读数与原来一样（出处页 / 段 / 置信度）。
    expect(wrapper.find('[data-testid="knowledge-row-11"]').text()).toContain("P3 · 段2 · 0.92");
  });

  it("图谱侧的「3D 全屏」原路向上发 expand", async () => {
    readerNav.paperId = 8;
    readerNav.pageCount = 26;
    const wrapper = await open();
    await wrapper.find('[data-testid="outline-side-graph"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="knowledge-expand"]').trigger("click");
    expect(wrapper.emitted("expand")).toHaveLength(1);
  });

  it("停在哪一侧本次运行内记着：切去别的标签再回来、换一篇文献都还在图谱侧；不写本地存储（P5E2/F0）", async () => {
    readerNav.paperId = 8;
    readerNav.pageCount = 26;
    const first = await open();
    await first.find('[data-testid="outline-side-graph"]').trigger("click");
    expect(localStorage.getItem("paper-reader.outline-side")).toBeNull();
    first.unmount();

    // 再点进这枚标签 = 重新挂载。
    const second = mount(OutlineTab, { props: { paper } });
    await flushPromises();
    expect(second.find('[data-testid="outline-side-graph"]').attributes("aria-selected")).toBe(
      "true",
    );
    expect(second.find('[data-testid="knowledge-pane"]').exists()).toBe(true);
    second.unmount();

    // 换一篇文献也还在图谱侧。
    const other = mount(OutlineTab, { props: { paper: { ...paper, id: 9 } as PaperRecord } });
    await flushPromises();
    expect(other.find('[data-testid="outline-side-graph"]').attributes("aria-selected")).toBe(
      "true",
    );
    other.unmount();

    // 重启应用 = 模块状态回到默认：脉络一侧。
    outlineSide.value = "outline";
    const third = mount(OutlineTab, { props: { paper } });
    await flushPromises();
    expect(third.find('[data-testid="outline-side-outline"]').attributes("aria-selected")).toBe(
      "true",
    );
  });

  it("两侧都只对这一篇：换篇后脉络侧等新阅读器的读数", async () => {
    readerNav.paperId = 8;
    readerNav.outline = [{ title: "Introduction", pageNumber: 1, children: [] }];
    readerNav.pageCount = 26;
    const wrapper = await open();
    expect(wrapper.find('[data-testid="outline-item-0"]').exists()).toBe(true);
    await wrapper.setProps({ paper: { ...paper, id: 9 } as PaperRecord });
    expect(wrapper.find('[data-testid="outline-list"]').exists()).toBe(false);
  });
});
