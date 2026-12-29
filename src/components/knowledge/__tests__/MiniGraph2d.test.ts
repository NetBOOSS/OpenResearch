import { afterEach, describe, expect, it } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import MiniGraph2d from "../MiniGraph2d.vue";
import type { Subgraph } from "../../../api/brain";

enableAutoUnmount(afterEach);

function graph(): Subgraph {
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
      {
        id: 3,
        name: "FB15k-237",
        nameZh: "",
        entityType: "dataset",
        mentionCount: 3,
        firstSeenSegment: 3,
        firstSeenPage: 3,
      },
      {
        id: 4,
        name: "PubHealth",
        nameZh: "PubHealth",
        entityType: "",
        mentionCount: 2,
        firstSeenSegment: 4,
        firstSeenPage: 4,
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
        edited: false,
      },
    ],
  };
}

describe("MiniGraph2d（四期 M2：知识页的 2D 小图）", () => {
  it("点节点发 select（v0.4 R2/T2：接知识详情面板）", async () => {
    const wrapper = mount(MiniGraph2d, { props: { graph: graph() }, attachTo: document.body });
    await flushPromises();
    const canvas = wrapper.find("canvas");
    // 网格扫描找一个命中位置（有气泡冒出来 = 指针在节点上）。
    let hit: { x: number; y: number } | null = null;
    for (let y = 3; y < 220 && hit === null; y += 6) {
      for (let x = 3; x < 300 && hit === null; x += 6) {
        await canvas.trigger("pointermove", { clientX: x, clientY: y });
        if (wrapper.find(".kg-tip").exists()) {
          hit = { x, y };
        }
      }
    }
    // 扫描应当能碰到至少一个节点。
    expect(hit).not.toBeNull();
    (canvas.element as HTMLElement).dispatchEvent(
      new MouseEvent("click", { clientX: hit!.x, clientY: hit!.y, bubbles: true }),
    );
    const select = wrapper.emitted("select");
    expect(select).toHaveLength(1);
    expect([1, 2, 3, 4]).toContain(select![0][0]);
  });

  it("悬停气泡双名（UX1/G3）：「名 · 译名 · 度 N」；身翻译与没译名的只写名", async () => {
    const wrapper = mount(MiniGraph2d, { props: { graph: graph() }, attachTo: document.body });
    await flushPromises();
    const canvas = wrapper.find("canvas");
    // jsdom 里量不到布局：按组件的缺省画布 300×220 算。节点位置由 d3 力导向给出，
    // 外部拿不到——像真窗口里那样拿指针按网格扫一遍（命中半径至少 14px，步长 6 够密），
    // 收下冒出来的每一种气泡。每次 await 只走微任务，模拟的 tick 插不进来。
    const tips = new Set<string>();
    for (let y = 3; y < 220; y += 6) {
      for (let x = 3; x < 300; x += 6) {
        await canvas.trigger("pointermove", { clientX: x, clientY: y });
        const tip = wrapper.find(".kg-tip");
        if (tip.exists()) {
          tips.add(tip.text());
        }
      }
    }
    expect([...tips]).toEqual(
      expect.arrayContaining([
        "R-GCN · 关系图卷积网络 · 度 3",
        "message passing · 消息传递 · 度 1",
        "FB15k-237 · 度 1",
        "PubHealth · 度 1",
      ]),
    );
    // 身翻译（模型原样返回的标识名）不拼成「PubHealth · PubHealth」。
    expect(tips.has("PubHealth · PubHealth · 度 1")).toBe(false);

    // 指针移开：气泡收起。
    await canvas.trigger("pointerleave");
    expect(wrapper.find(".kg-tip").exists()).toBe(false);
  });
});
