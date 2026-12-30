import { describe, expect, it } from "vitest";
import type { LibraryGraph, Subgraph } from "../../../api/brain";
import {
  buildDetailGroups,
  edgeReadOnly,
  graphCategories,
  graphNeighborhood,
  libraryToView,
  searchGraphNodes,
  subgraphToView,
} from "../graphView";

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
        sourcePage: 2,
        edited: true,
      },
    ],
  };
}

function library(): LibraryGraph {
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
        key: "transformer",
        name: "Transformer",
        nameZh: "变换器",
        entityType: "model",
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
    totalNodes: 2,
    totalLinks: 1,
    omittedNodes: 0,
    omittedLinks: 0,
    nodeCap: 2000,
  };
}

describe("graphView 共享映射", () => {
  it("按篇子图保留实体 id / relationId / 页段，边可编辑", () => {
    const view = subgraphToView(subgraph());
    expect(view.scope).toBe("paper");
    expect(view.nodes[0]).toMatchObject({
      key: "1",
      category: "method",
      degree: 2,
      papers: [8],
    });
    expect(view.links[0]).toMatchObject({
      key: "11",
      source: "1",
      target: "2",
      relationId: 11,
      page: 1,
      segment: 2,
    });
    expect(edgeReadOnly(view.links[0]!)).toBe(false);
  });

  it("全库合并图保留 origins，合并边没有 relationId 只读", () => {
    const view = libraryToView(library());
    expect(view.scope).toBe("library");
    expect(view.nodes[1]?.origins).toHaveLength(2);
    expect(view.links[0]).toMatchObject({
      origins: [{ paperId: 1, page: 2, segment: 5 }],
    });
    expect(view.links[0]?.relationId).toBeUndefined();
    expect(view.links[0]?.key).toContain("attention");
    expect(view.links[0]?.key).toContain("transformer");
    expect(edgeReadOnly(view.links[0]!)).toBe(true);
  });

  it("实体详情按谓词分组、方向正确、组内置信度降序", () => {
    const view = subgraphToView(subgraph());
    const groups = buildDetailGroups(view, "1");
    expect(groups.map((group) => group.predicate)).toEqual(["采用", "评估于"]);
    expect(groups[0]?.rows[0]).toMatchObject({
      other: "message passing · 消息传递",
      direction: "out",
      confidence: 0.92,
      page: 1,
      segment: 2,
    });
    expect(groups[1]?.rows[0]).toMatchObject({
      other: "FB15k-237",
      direction: "out",
      edited: true,
    });
  });

  it("搜索匹配原名与译名；邻域计数按命中 / 一度 / 二度 / 三度", () => {
    const view = subgraphToView(subgraph());
    expect(searchGraphNodes(view, "消息").map((node) => node.key)).toEqual(["2"]);
    const { counts } = graphNeighborhood(view, [view.nodes[0]!], 3);
    expect(counts).toEqual([1, 2, 0, 0]);
  });

  it("图例只列实际出现的分类，顺序固定", () => {
    const view = subgraphToView(subgraph());
    expect(graphCategories(view)).toEqual(["method", "dataset", "concept"]);
  });
});
