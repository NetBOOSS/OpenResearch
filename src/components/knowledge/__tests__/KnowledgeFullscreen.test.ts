import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import KnowledgeFullscreen from "../KnowledgeFullscreen.vue";
import { graphFake } from "./fakeGraph";
import type { Subgraph } from "../../../api/brain";

const mocks = vi.hoisted(() => ({ kgPaperSubgraph: vi.fn() }));

vi.mock("../../../api/brain", () => ({ kgPaperSubgraph: mocks.kgPaperSubgraph }));

// 3D 图换替身：缺省「起不来」，要用图的用例让它起得来。
vi.mock("../graph3d", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../graph3d")>();
  const { graphFake } = await import("./fakeGraph");
  return { ...actual, KgGraph: graphFake.KgGraph };
});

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

async function open(graphWorks: boolean) {
  graphFake.reset(!graphWorks);
  mocks.kgPaperSubgraph.mockResolvedValue(subgraph());
  const wrapper = mount(KnowledgeFullscreen, {
    props: { paperId: 8, paperTitle: "Grounding" },
    attachTo: document.body,
  });
  await flushPromises();
  return wrapper;
}

describe("KnowledgeFullscreen（四期 M2：本文子图全屏）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("悬停卡片双名（UX1/G3）：标题「名 · 译名」，下面列相关边", async () => {
    const wrapper = await open(true);
    expect(wrapper.find('[data-testid="knowledge-fullscreen-error"]').exists()).toBe(false);
    const card = wrapper.find(".kf-card");
    const hover = graphFake.instances[0]!.onHover!;
    // 悬停回调拿到的是视图侧的节点形状（key / papers / mentionCount）。
    const node = (key: string, name: string, nameZh: string, mentionCount: number) => ({
      key,
      name,
      nameZh,
      papers: [8],
      mentionCount,
    });

    hover(node("1", "R-GCN", "关系图卷积网络", 9), 10, 10);
    expect((card.element as HTMLElement).hidden).toBe(false);
    expect(card.find("h3").text()).toBe("R-GCN · 关系图卷积网络");
    expect(card.text()).toContain("Grounding · 提及 9 次 · 度 2");
    // 相关边表（替身给的一条）。
    expect(card.find("tbody td").text()).toBe("Transformer");

    // 没译名：只写名。
    hover(node("3", "FB15k-237", "", 3), 10, 10);
    expect(card.find("h3").text()).toBe("FB15k-237");

    // 身翻译：不拼成「PubHealth · PubHealth」。
    hover(node("4", "PubHealth", "PubHealth", 2), 10, 10);
    expect(card.find("h3").text()).toBe("PubHealth");

    // 移开：卡片藏起来。
    hover(null, 0, 0);
    expect((card.element as HTMLElement).hidden).toBe(true);
  });

  it("图起不来（jsdom 无 WebGL）时错误行可见；Esc 向上发 close", async () => {
    const wrapper = await open(false);
    expect(wrapper.find('[data-testid="knowledge-fullscreen-error"]').exists()).toBe(true);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(wrapper.emitted("close")).toHaveLength(1);
  });
});
