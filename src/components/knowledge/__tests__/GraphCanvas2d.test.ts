import { afterEach, describe, expect, it } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import GraphCanvas2d from "../GraphCanvas2d.vue";
import { subgraphToView } from "../graphView";
import type { Subgraph } from "../../../api/brain";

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
        name: "FB15k-237",
        nameZh: "",
        entityType: "dataset",
        mentionCount: 3,
        firstSeenSegment: 2,
        firstSeenPage: 1,
      },
    ],
    edges: [
      {
        id: 11,
        subjectId: 1,
        objectId: 2,
        predicate: "评估于",
        predicateNorm: "评估于",
        confidence: 0.9,
        sourceSegment: 2,
        sourcePage: 1,
        edited: false,
      },
    ],
  };
}

describe("GraphCanvas2d", () => {
  it("按实际实体类型画图例，图例文案与分类一致", async () => {
    const wrapper = mount(GraphCanvas2d, {
      props: { graph: subgraphToView(subgraph()) },
      attachTo: document.body,
    });
    await flushPromises();
    const legend = wrapper.find('[data-testid="graph-legend"]');
    expect(legend.exists()).toBe(true);
    expect(legend.text()).toContain("方法");
    expect(legend.text()).toContain("数据集");
    expect(legend.text()).not.toContain("模型");
  });

  it("状态行报节点与边数，并给出点边提示", async () => {
    const wrapper = mount(GraphCanvas2d, {
      props: { graph: subgraphToView(subgraph()) },
      attachTo: document.body,
    });
    await flushPromises();
    expect(wrapper.emitted("status")?.[0]?.[0]).toContain("节点 2 · 边 1");
    expect(wrapper.emitted("status")?.[0]?.[0]).toContain("点边看谓词");
  });
});
