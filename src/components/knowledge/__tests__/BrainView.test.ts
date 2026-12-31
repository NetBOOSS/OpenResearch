import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import BrainView from "../BrainView.vue";
import GraphCanvas2d from "../GraphCanvas2d.vue";
import { openRequest } from "../../../ai/refs";
import { knowledgeJump } from "../../../reader/knowledgeStore";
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
      {
        key: "attention",
        name: "Attention",
        nameZh: "注意力",
        entityType: "method",
        papers: [1],
        origins: [{ paperId: 1, page: 2, segment: 5, mentions: 9 }],
        mentionCount: 9,
        degree: 3,
      },
      {
        key: "bert",
        name: "BERT",
        nameZh: "",
        entityType: "model",
        papers: [2],
        origins: [{ paperId: 2, page: 1, segment: 1, mentions: 6 }],
        mentionCount: 6,
        degree: 2,
      },
      {
        key: "transformer",
        name: "Transformer",
        nameZh: "变换器",
        entityType: "method",
        papers: [1, 2],
        origins: [
          { paperId: 1, page: 3, segment: 8, mentions: 5 },
          { paperId: 2, page: 1, segment: 2, mentions: 7 },
        ],
        mentionCount: 12,
        degree: 4,
      },
    ],
    links: [
      {
        source: "attention",
        target: "transformer",
        predicate: "基于",
        predicateNorm: "基于",
        count: 3,
        papers: [1],
        origins: [{ paperId: 1, page: 2, segment: 5 }],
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
    zhRunning: false,
    zhPending: 0,
    zhNote: "",
    zhTotal: 0,
    zhDone: 0,
    zhBatches: 0,
    zhBatch: 0,
    autoDigest: true,
    autoExtract: false,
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

/** 拿 GraphCanvas2d 里那台真引擎（script setup 的 expose 在 VTU 的 vm / exposed 两处都可能）。 */
function graphEngineOf(wrapper: ReturnType<typeof mount>): {
  ignite: (query: string) => void;
  focusNode: (key: string) => void;
  isDefaultView: () => boolean;
} {
  const vm = wrapper.findComponent(GraphCanvas2d).vm as unknown as {
    engine?: () => { ignite: (query: string) => void } | null;
    exposed?: { engine?: () => { ignite: (query: string) => void } | null };
  };
  const engine = vm.engine?.() ?? vm.exposed?.engine?.();
  expect(engine, "2D 引擎应当已经建好").toBeTruthy();
  return engine as {
    ignite: (query: string) => void;
    focusNode: (key: string) => void;
    isDefaultView: () => boolean;
  };
}

describe("BrainView（四期 M3 建，五期 v0.4 R2 重做，v0.4.6 改 2D）", () => {
  it("总览条：已抽 X/Y、三元组总数；排队 / 失败走彩色状态点", async () => {
    const wrapper = await open();
    expect(wrapper.find('[data-testid="brain-status-text"]').text()).toBe(
      "已抽 3 / 4 篇 · 共 934 条三元组",
    );
    // 彩色状态点（v0.4 R2/T3）：绿 = 已抽，黄 = 排队，红 = 失败。
    const chips = wrapper.findAll(".dot-stat");
    expect(chips.map((chip) => chip.text())).toEqual(["3", "1", "0"]);
    expect(wrapper.find('[data-testid="brain-retry-failed"]').exists()).toBe(false);

    const idle = await open({ pending: 0, done: 4 });
    expect(idle.find('[data-testid="brain-status-text"]').text()).toBe(
      "已抽 4 / 4 篇 · 共 934 条三元组",
    );
  });

  it("失败时总览条带红色计数与「失败重抽全部」按钮，点了刷状态", async () => {
    const wrapper = await open({ failed: 2, done: 2, pending: 0 });
    const chips = wrapper.findAll(".dot-stat");
    expect(chips.map((chip) => chip.text())).toEqual(["2", "0", "2"]);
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

  it("Esc 分层（五期 B1）：镜头不在原位时先退回原位、不关视图；再按一次才关", async () => {
    const wrapper = await open();
    const host = wrapper.find('[data-testid="graph-2d"]').element;
    // 滚轮放大一格（jsdom 里宿主没有尺寸：缩放照改，平移被夹成 0），镜头离开原位；
    // 顺手点亮一下：Esc 退镜头时点亮也该一并清掉。
    host.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: -100,
        clientX: 10,
        clientY: 10,
        bubbles: true,
        cancelable: true,
      }),
    );
    graphEngineOf(wrapper).ignite("transformer");
    expect(graphEngineOf(wrapper).isDefaultView()).toBe(false);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(wrapper.emitted("close"), "第一次 Esc 不关视图").toBeUndefined();
    expect(graphEngineOf(wrapper).isDefaultView(), "镜头回到原位").toBe(true);
    expect(wrapper.find('[data-testid="brain-globe-status"]').text()).toContain("点边看谓词");

    // 「重置」钮同样回原位。
    host.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: -100,
        clientX: 10,
        clientY: 10,
        bubbles: true,
        cancelable: true,
      }),
    );
    await wrapper.find('[data-testid="brain-reset"]').trigger("click");
    expect(graphEngineOf(wrapper).isDefaultView()).toBe(true);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(wrapper.emitted("close"), "镜头在原位时 Esc 关视图").toHaveLength(1);
  });

  it("载入后 2D 引擎拿到图谱，状态行报节点与边数；搜索点亮走引擎", async () => {
    const wrapper = await open();
    const canvas = wrapper.findComponent(GraphCanvas2d);
    expect(canvas.exists()).toBe(true);
    // 引擎的状态行（jsdom 里 canvas 判空早退，布局与文案照常算）。
    expect(wrapper.find('[data-testid="brain-globe-status"]').text()).toContain(
      "节点 3 · 边 1 · 拖动平移 · 滚轮缩放 · 点边看谓词",
    );

    // 搜索「点亮」：查询透传给引擎的 ignite。
    const engine = graphEngineOf(wrapper);
    const ignite = vi.spyOn(engine, "ignite");
    await wrapper.find('[data-testid="brain-search"]').setValue("transformer");
    await wrapper.find('[data-testid="brain-ignite"]').trigger("click");
    expect(ignite).toHaveBeenCalledWith("transformer");
    await wrapper.find('[data-testid="brain-search"]').setValue("不存在的词");
    await wrapper.find('[data-testid="brain-search"]').trigger("keydown.enter");
    expect(ignite).toHaveBeenCalledWith("不存在的词");
  });

  it("手势提示：「拖动平移 · 滚轮缩放 · 点边看谓词」", async () => {
    const wrapper = await open();
    expect(wrapper.find('[data-testid="graph-2d-hint"]').text()).toBe(
      "拖动平移 · 滚轮缩放 · 点边看谓词",
    );
  });

  it("悬停节点：卡片显示双语名、来源文献与度数；移开隐藏", async () => {
    const wrapper = await open();
    const canvas = wrapper.findComponent(GraphCanvas2d);
    const node = graph().nodes[0]!;
    canvas.vm.$emit("hover", node, 40, 30);
    await flushPromises();
    const card = wrapper.find(".bv-card");
    expect((card.element as HTMLElement).hidden).toBe(false);
    expect(card.text()).toContain("Attention · 注意力");
    expect(card.text()).toContain("Attention Is All You Need");
    expect(card.text()).toContain("度 3");

    canvas.vm.$emit("hover", null, 0, 0);
    await flushPromises();
    expect((card.element as HTMLElement).hidden).toBe(true);
  });

  it("点 2D 节点开详情面板（v0.4 R2/T2，全库级）：分组、来源文献行带页码与跳出处；聚焦走引擎；来源行退出、开文献到页并落点", async () => {
    const wrapper = await open();
    const canvas = wrapper.findComponent(GraphCanvas2d);
    const engine = graphEngineOf(wrapper);
    const focus = vi.spyOn(engine, "focusNode");
    canvas.vm.$emit("select", {
      key: "attention",
      name: "Attention",
      nameZh: "注意力",
      mentionCount: 9,
    });
    await flushPromises();
    const panel = wrapper.find('[data-testid="knowledge-detail"]');
    expect(panel.classes()).toContain("is-open");
    expect(panel.find('[data-testid="knowledge-detail-title"]').text()).toBe("Attention");
    expect(panel.find('[data-testid="knowledge-detail-sub"]').text()).toContain("注意力");
    expect(panel.findAll('[data-testid="knowledge-detail-row"]')).toHaveLength(1);
    expect(panel.text()).toContain("Attention Is All You Need");
    // 全库级的边没有页码出处：行上没有「跳出处」。
    expect(panel.find(".kd-jump").exists()).toBe(false);

    // 来源文献行（P5B3/E5）：带 origins 的出处页 p.N 与「跳出处」标签。
    const sourceRow = panel.find('[data-testid="knowledge-detail-source"]');
    expect(sourceRow.text()).toContain("Attention Is All You Need");
    expect(sourceRow.text()).toContain("p.2");
    expect(sourceRow.find(".kd-src-jump").text()).toBe("跳出处");

    // 聚焦：透传给引擎，面板收起。
    await panel.find('[data-testid="knowledge-detail-focus"]').trigger("click");
    expect(focus).toHaveBeenCalledWith("attention");
    expect(panel.classes()).not.toContain("is-open");

    // 再开一次，来源文献行：退出大脑视图，打开那篇文献到出处页，并请求落进正文那一段。
    canvas.vm.$emit("select", {
      key: "attention",
      name: "Attention",
      nameZh: "注意力",
      mentionCount: 9,
    });
    await flushPromises();
    await panel.find('[data-testid="knowledge-detail-source"]').trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
    expect(openRequest.value?.paperId).toBe(1);
    expect(openRequest.value?.page).toBe(2);
    expect(knowledgeJump.value).toMatchObject({
      paperId: 1,
      page: 2,
      text: "Attention",
    });
  });

  it("点全库合并边：谓词浮层只读，不显示 relationId", async () => {
    const wrapper = await open();
    const canvas = wrapper.findComponent(GraphCanvas2d);
    const anchor = (
      canvas.vm as unknown as { edgeAnchor: (key: string) => { x: number; y: number } | null }
    ).edgeAnchor("attention|基于|transformer");
    expect(anchor).not.toBeNull();
    const host = wrapper.find('[data-testid="graph-2d"]').element;
    host.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 1,
        button: 0,
        clientX: anchor!.x,
        clientY: anchor!.y,
        bubbles: true,
      }),
    );
    host.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 1,
        button: 0,
        clientX: anchor!.x,
        clientY: anchor!.y,
        bubbles: true,
      }),
    );
    await flushPromises();
    const popover = wrapper.find('[data-testid="graph-edge-detail"]');
    expect(popover.exists()).toBe(true);
    expect(popover.find('[data-testid="graph-edge-predicate"]').text()).toBe("基于");
    expect(popover.text()).toContain("全库合并边 · 只读");
    expect(popover.text()).not.toContain("关系 #");
  });

  it("多篇来源按 origins 分行，各自带页码；没有 origins 时退回 papers 不带页码", async () => {
    const multi = graph();
    multi.links = [];
    // Transformer 在两篇里：各一条来源行（文献 1 p.3、文献 2 p.1）。
    multi.nodes[2]!.papers = [1, 2];
    const wrapper = await open({}, multi);
    const canvas = wrapper.findComponent(GraphCanvas2d);
    canvas.vm.$emit("select", {
      key: "transformer",
      name: "Transformer",
      nameZh: "变换器",
      mentionCount: 12,
    });
    await flushPromises();
    const rows = wrapper.findAll('[data-testid="knowledge-detail-source"]');
    expect(rows.map((row) => row.text().replace(/\s+/g, " "))).toEqual([
      expect.stringContaining("p.3"),
      expect.stringContaining("p.1"),
    ]);
    expect(rows[0]!.text()).toContain("Attention Is All You Need");
    expect(rows[1]!.text()).toContain("BERT");
    await rows[1]!.trigger("click");
    expect(openRequest.value).toMatchObject({ paperId: 2, page: 1 });
    expect(knowledgeJump.value).toMatchObject({ paperId: 2, page: 1, text: "Transformer" });

    // 旧后端（没有 origins）：只有文献行、没有页码与「跳出处」，点了只开文献到第 1 页。
    knowledgeJump.value = null;
    const legacy = graph();
    delete legacy.nodes[0]!.origins;
    const old = await open({}, legacy);
    old.findComponent(GraphCanvas2d).vm.$emit("select", {
      key: "attention",
      name: "Attention",
      nameZh: "注意力",
      mentionCount: 9,
    });
    await flushPromises();
    const legacyRow = old.find('[data-testid="knowledge-detail-source"]');
    expect(legacyRow.text()).toContain("Attention Is All You Need");
    expect(legacyRow.find(".kd-src-page").exists()).toBe(false);
    expect(legacyRow.find(".kd-src-jump").exists()).toBe(false);
    await legacyRow.trigger("click");
    expect(openRequest.value).toMatchObject({ paperId: 1, page: 1 });
    expect(knowledgeJump.value).toBeNull();
  });

  it("API 失败：错误行可见", async () => {
    // open() 会塞默认的实现，用 Once 排在前面才能真拒绝。
    mocks.kgLibraryGraph.mockRejectedValueOnce(new Error("图谱查询失败"));
    const wrapper = await open();
    expect(wrapper.find('[data-testid="brain-error"]').text()).toContain("图谱查询失败");
    expect(wrapper.find('[data-testid="brain-status-text"]').text()).toBe("");
  });
});
