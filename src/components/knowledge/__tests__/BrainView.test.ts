import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import BrainView from "../BrainView.vue";
import type { BrainStatus, LibraryGraph } from "../../../api/brain";

const mocks = vi.hoisted(() => ({
  kgLibraryGraph: vi.fn(),
  kgBrainStatus: vi.fn(),
  kgRetryFailedExtractions: vi.fn(),
  listPapers: vi.fn(),
}));

vi.mock("../../../api/brain", () => ({
  kgLibraryGraph: mocks.kgLibraryGraph,
  kgBrainStatus: mocks.kgBrainStatus,
  kgRetryFailedExtractions: mocks.kgRetryFailedExtractions,
}));

vi.mock("../../../api/library", () => ({
  listPapers: mocks.listPapers,
}));

enableAutoUnmount(afterEach);

function graph(): LibraryGraph {
  return {
    nodes: [
      { key: "attention", name: "Attention", papers: [1], mentionCount: 9, degree: 3 },
      { key: "bert", name: "BERT", papers: [2], mentionCount: 6, degree: 2 },
      { key: "transformer", name: "Transformer", papers: [1, 2], mentionCount: 12, degree: 4 },
    ],
    links: [
      {
        source: "attention",
        target: "transformer",
        predicate: "基于",
        predicateNorm: "基于",
        count: 3,
        papers: [1],
        confidence: 0.9,
      },
    ],
    totalNodes: 3,
    totalLinks: 1,
    omittedNodes: 0,
    omittedLinks: 0,
    nodeCap: 2000,
  };
}

function status(partial: Partial<BrainStatus>): BrainStatus {
  return {
    pending: 1,
    running: 0,
    done: 3,
    failed: 0,
    notEnqueued: 0,
    current: null,
    failedPapers: [],
    totalTriples: 934,
    totalPromptTokens: 52919,
    totalCompletionTokens: 22189,
    ...partial,
  };
}

function papers() {
  return [
    { id: 1, title: "Attention Is All You Need" },
    { id: 2, title: "BERT" },
  ];
}

async function open(state: Partial<BrainStatus> = {}, library: LibraryGraph | null = null) {
  mocks.kgLibraryGraph.mockResolvedValue(library ?? graph());
  mocks.kgBrainStatus.mockResolvedValue(status(state));
  mocks.listPapers.mockResolvedValue(papers());
  const wrapper = mount(BrainView, { attachTo: document.body });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.kgRetryFailedExtractions.mockResolvedValue(2);
});

describe("BrainView（四期 M3：科研大脑全库视图）", () => {
  it("总览条：已抽 X/Y、排队中、三元组总数；抽完闲下来就没有排队一段", async () => {
    const wrapper = await open();
    expect(wrapper.find('[data-testid="brain-status-text"]').text()).toBe(
      "已抽 3 / 4 篇 · 排队中 1 · 共 934 条三元组",
    );
    expect(wrapper.find('[data-testid="brain-retry-failed"]').exists()).toBe(false);

    const idle = await open({ pending: 0, done: 4 });
    expect(idle.find('[data-testid="brain-status-text"]').text()).toBe(
      "已抽 4 / 4 篇 · 共 934 条三元组",
    );
  });

  it("失败时总览条带失败数与「失败重抽全部」按钮，点了刷状态", async () => {
    const wrapper = await open({ failed: 2, done: 2 });
    expect(wrapper.find('[data-testid="brain-status-text"]').text()).toContain("失败 2");
    const retry = wrapper.find('[data-testid="brain-retry-failed"]');
    expect(retry.exists()).toBe(true);

    // 重抽后的下一拍总览：全好了。
    mocks.kgBrainStatus.mockResolvedValueOnce(status({ failed: 0, done: 4, pending: 0 }));
    await retry.trigger("click");
    await flushPromises();
    expect(mocks.kgRetryFailedExtractions).toHaveBeenCalled();
    expect(wrapper.find('[data-testid="brain-status-text"]').text()).toBe(
      "已抽 4 / 4 篇 · 共 934 条三元组",
    );
  });

  it("超上限的省略数如实展示", async () => {
    const capped = graph();
    capped.omittedNodes = 12;
    capped.omittedLinks = 30;
    const wrapper = await open({}, capped);
    expect(wrapper.find('[data-testid="brain-omitted"]').text()).toContain("省略 12 节点 / 30 边");
  });

  it("Esc 与 ✕ 都向上发 close", async () => {
    const wrapper = await open();
    await wrapper.find('[data-testid="brain-close"]').trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);

    const second = await open();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(second.emitted("close")).toHaveLength(1);
  });

  it("图起不来（jsdom 无 WebGL）时错误行可见，总览条照常", async () => {
    const wrapper = await open();
    expect(wrapper.find('[data-testid="brain-error"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="brain-status-text"]').text()).toContain("已抽 3 / 4 篇");
  });
});
