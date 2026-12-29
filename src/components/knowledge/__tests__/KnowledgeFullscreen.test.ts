import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import KnowledgeFullscreen from "../KnowledgeFullscreen.vue";
import BrainGlobe from "../BrainGlobe.vue";
import type { Subgraph } from "../../../api/brain";

const mocks = vi.hoisted(() => ({ kgPaperSubgraph: vi.fn() }));

vi.mock("../../../api/brain", () => ({ kgPaperSubgraph: mocks.kgPaperSubgraph }));

enableAutoUnmount(afterEach);

function subgraph(): Subgraph {
  return {
    paperId: 8,
    nodes: [
      { id: 1, name: "R-GCN", nameZh: "关系图卷积网络", mentionCount: 9, firstSeenSegment: 1 },
      { id: 2, name: "message passing", nameZh: "消息传递", mentionCount: 5, firstSeenSegment: 2 },
      { id: 3, name: "FB15k-237", nameZh: "", mentionCount: 3, firstSeenSegment: 3 },
      { id: 4, name: "PubHealth", nameZh: "PubHealth", mentionCount: 2, firstSeenSegment: 4 },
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

function globeEngineOf(wrapper: ReturnType<typeof mount>): { ignite: (query: string) => void } {
  const vm = wrapper.findComponent(BrainGlobe).vm as unknown as {
    engine?: () => { ignite: (query: string) => void } | null;
    exposed?: { engine?: () => { ignite: (query: string) => void } | null };
  };
  const engine = vm.engine?.() ?? vm.exposed?.engine?.();
  expect(engine, "球体引擎应当已经建好").toBeTruthy();
  return engine as { ignite: (query: string) => void };
}

describe("KnowledgeFullscreen（四期 M2 建，五期 v0.4 R2 重做：地球情报网式球体）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("载入子图后球体状态行报节点与边数", async () => {
    const wrapper = await open();
    expect(wrapper.find('[data-testid="knowledge-fullscreen-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="knowledge-globe-status"]').text()).toContain(
      "节点 4 · 边 1 · 自动旋转中",
    );
  });

  it("悬停卡片：双语名 + 出处篇名 + 相关边表；移开隐藏", async () => {
    const wrapper = await open();
    const globe = wrapper.findComponent(BrainGlobe);
    const node: { key: string; name: string; nameZh?: string; mentionCount: number } = {
      key: "1",
      name: "R-GCN",
      nameZh: "关系图卷积网络",
      mentionCount: 9,
    };
    globe.vm.$emit("hover", node, 40, 30);
    await flushPromises();
    const card = wrapper.find(".kf-card");
    expect((card.element as HTMLElement).hidden).toBe(false);
    expect(card.find("h3").text()).toBe("R-GCN · 关系图卷积网络");
    expect(card.text()).toContain("Grounding · 提及 9 次 · 度 1");
    expect(card.text()).toContain("message passing");
    expect(card.text()).toContain("采用");

    globe.vm.$emit("hover", null, 0, 0);
    await flushPromises();
    expect((card.element as HTMLElement).hidden).toBe(true);
  });

  it("搜索点亮透传给引擎；重置按钮在", async () => {
    const wrapper = await open();
    const engine = globeEngineOf(wrapper);
    const ignite = vi.spyOn(engine, "ignite");
    await wrapper.find('[data-testid="knowledge-fullscreen-search"]').setValue("graph-rag");
    await wrapper.find('[data-testid="knowledge-fullscreen-ignite"]').trigger("click");
    expect(ignite).toHaveBeenCalledWith("graph-rag");
    expect(wrapper.find('[data-testid="knowledge-fullscreen-reset"]').exists()).toBe(true);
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
});
