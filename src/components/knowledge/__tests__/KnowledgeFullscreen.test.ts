import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import KnowledgeFullscreen from "../KnowledgeFullscreen.vue";
import GraphCanvas2d from "../GraphCanvas2d.vue";
import { knowledgeJump } from "../../../reader/knowledgeStore";
import type { Subgraph } from "../../../api/brain";

const mocks = vi.hoisted(() => ({ kgPaperSubgraph: vi.fn() }));

vi.mock("../../../api/brain", () => ({ kgPaperSubgraph: mocks.kgPaperSubgraph }));

enableAutoUnmount(afterEach);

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
    ],
  };
}

async function open(reject = false) {
  if (reject) {
    mocks.kgPaperSubgraph.mockRejectedValue(new Error("子图查询失败"));
  } else {
    mocks.kgPaperSubgraph.mockResolvedValue(subgraph());
  }
  const wrapper = mount(KnowledgeFullscreen, {
    props: { paperId: 8, paperTitle: "Grounding" },
    attachTo: document.body,
  });
  await flushPromises();
  return wrapper;
}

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

describe("KnowledgeFullscreen（四期 M2 建，五期 v0.4 R2 重做，v0.4.6 改 2D）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("载入子图后 2D 状态行报节点与边数", async () => {
    const wrapper = await open();
    expect(wrapper.find('[data-testid="knowledge-fullscreen-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="knowledge-globe-status"]').text()).toContain(
      "节点 4 · 边 1 · 拖动平移 · 滚轮缩放 · 点边看谓词",
    );
  });

  it("悬停卡片：双语名 + 出处篇名 + 相关边表；移开隐藏", async () => {
    const wrapper = await open();
    const graph = wrapper.findComponent(GraphCanvas2d);
    const node: { key: string; name: string; nameZh?: string; mentionCount: number } = {
      key: "1",
      name: "R-GCN",
      nameZh: "关系图卷积网络",
      mentionCount: 9,
    };
    graph.vm.$emit("hover", node, 40, 30);
    await flushPromises();
    const card = wrapper.find(".kf-card");
    expect((card.element as HTMLElement).hidden).toBe(false);
    expect(card.find("h3").text()).toBe("R-GCN · 关系图卷积网络");
    expect(card.text()).toContain("Grounding · 提及 9 次 · 度 1");
    expect(card.text()).toContain("message passing");
    expect(card.text()).toContain("采用");

    graph.vm.$emit("hover", null, 0, 0);
    await flushPromises();
    expect((card.element as HTMLElement).hidden).toBe(true);
  });

  it("搜索点亮透传给引擎；重置按钮在", async () => {
    const wrapper = await open();
    const engine = graphEngineOf(wrapper);
    const ignite = vi.spyOn(engine, "ignite");
    await wrapper.find('[data-testid="knowledge-fullscreen-search"]').setValue("graph-rag");
    await wrapper.find('[data-testid="knowledge-fullscreen-ignite"]').trigger("click");
    expect(ignite).toHaveBeenCalledWith("graph-rag");
    expect(wrapper.find('[data-testid="knowledge-fullscreen-reset"]').exists()).toBe(true);
  });

  it("点 2D 节点开详情面板（v0.4 R2/T2）：按谓词分组；聚焦走引擎；跳出处退出全屏并翻页", async () => {
    const wrapper = await open();
    const graph = wrapper.findComponent(GraphCanvas2d);
    const engine = graphEngineOf(wrapper);
    const focus = vi.spyOn(engine, "focusNode");
    graph.vm.$emit("select", {
      key: "1",
      name: "R-GCN",
      nameZh: "关系图卷积网络",
      mentionCount: 9,
    });
    await flushPromises();
    const panel = wrapper.find('[data-testid="knowledge-detail"]');
    expect(panel.classes()).toContain("is-open");
    expect(panel.find('[data-testid="knowledge-detail-title"]').text()).toBe("R-GCN");
    const rows = panel.findAll('[data-testid="knowledge-detail-row"]');
    expect(rows.length).toBe(1);
    expect(rows[0].text()).toContain("message passing");

    // 聚焦：透传给引擎，面板收起（留在全屏里看点亮）。
    await panel.find('[data-testid="knowledge-detail-focus"]').trigger("click");
    expect(focus).toHaveBeenCalledWith("1");
    expect(panel.classes()).not.toContain("is-open");

    // 再开一次，跳出处：退出全屏，翻到来源页并闪实体原文。
    graph.vm.$emit("select", {
      key: "1",
      name: "R-GCN",
      nameZh: "关系图卷积网络",
      mentionCount: 9,
    });
    await flushPromises();
    await panel.find(".kd-jump").trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
    expect(knowledgeJump.value?.paperId).toBe(8);
    expect(knowledgeJump.value?.page).toBe(1);
    expect(knowledgeJump.value?.text).toBe("R-GCN");
  });

  it("点边打开谓词浮层：显示谓词、两端实体与按篇可编辑提示", async () => {
    const wrapper = await open();
    const canvas = wrapper.findComponent(GraphCanvas2d);
    const anchor = (
      canvas.vm as unknown as { edgeAnchor: (key: string) => { x: number; y: number } | null }
    ).edgeAnchor("11");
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
    expect(popover.find('[data-testid="graph-edge-predicate"]').text()).toBe("采用");
    expect(popover.find('[data-testid="graph-edge-endpoints"]').text()).toContain(
      "R-GCN · 关系图卷积网络 → message passing · 消息传递",
    );
    expect(popover.text()).toContain("关系 #11");
    expect(popover.text()).not.toContain("全库合并边 · 只读");
  });

  it("真实指针点按节点：打开实体详情", async () => {
    const wrapper = await open();
    const canvas = wrapper.findComponent(GraphCanvas2d);
    const anchor = (
      canvas.vm as unknown as { screenPosition: (key: string) => { x: number; y: number } | null }
    ).screenPosition("1");
    expect(anchor).not.toBeNull();
    const host = wrapper.find('[data-testid="graph-2d"]').element;
    host.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 2,
        button: 0,
        clientX: anchor!.x,
        clientY: anchor!.y,
        bubbles: true,
      }),
    );
    host.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 2,
        button: 0,
        clientX: anchor!.x,
        clientY: anchor!.y,
        bubbles: true,
      }),
    );
    await flushPromises();
    expect(wrapper.find('[data-testid="knowledge-detail"]').classes()).toContain("is-open");
  });

  it("API 失败错误行可见；Esc 向上发 close", async () => {
    const wrapper = await open(true);
    expect(wrapper.find('[data-testid="knowledge-fullscreen-error"]').text()).toContain(
      "子图查询失败",
    );
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("Esc 分层（五期 B1）：镜头不在原位时先退回原位、不退全屏；再按一次才退", async () => {
    const wrapper = await open();
    const host = wrapper.find('[data-testid="graph-2d"]').element;
    // 滚轮放大一格（jsdom 里宿主没有尺寸：缩放照改，平移被夹成 0），镜头离开原位。
    host.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: -100,
        clientX: 10,
        clientY: 10,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(graphEngineOf(wrapper).isDefaultView()).toBe(false);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(wrapper.emitted("close"), "第一次 Esc 不退全屏").toBeUndefined();
    expect(graphEngineOf(wrapper).isDefaultView(), "镜头回到原位").toBe(true);
    expect(wrapper.find('[data-testid="knowledge-globe-status"]').text()).toContain("点边看谓词");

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
    await wrapper.find('[data-testid="knowledge-fullscreen-reset"]').trigger("click");
    expect(graphEngineOf(wrapper).isDefaultView()).toBe(true);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(wrapper.emitted("close"), "镜头在原位时 Esc 退全屏").toHaveLength(1);
  });
});
