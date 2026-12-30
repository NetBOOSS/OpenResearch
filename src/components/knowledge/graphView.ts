/**
 * 2D 图谱视图的共享数据形状与纯函数（v0.4.6 科研大脑 3D→2D）。
 *
 * 后端接口与 `Subgraph` / `LibraryGraph` 类型保持不动；这里只做视图映射、详情分组、
 * 搜索与邻域计算。`GraphCanvas2d` 只吃 `GraphViewData`，不 import Tauri API、不访问数据库。
 */
import type { LibraryGraph, Subgraph } from "../../api/brain";
import type { DetailGroup, DetailRow } from "./KnowledgeDetail.vue";

/** 实体类型 → 画布颜色分类。空类型与未知类型归到 other，图例只列实际出现的分类。 */
export const GRAPH_CATEGORIES = [
  "method",
  "model",
  "dataset",
  "metric",
  "concept",
  "task",
  "other",
] as const;

export type GraphCategory = (typeof GRAPH_CATEGORIES)[number];

/** 画布消费的节点：不要求后端字段，视图层先把两份后端形状映射成这一份。 */
export interface GraphViewNode {
  key: string;
  name: string;
  nameZh: string;
  entityType: string;
  category: GraphCategory;
  papers: number[];
  mentionCount: number;
  degree: number;
  origins?: { paperId: number; page: number; segment: number; mentions?: number }[];
}

/** 画布消费的边：按篇有 relationId 可编辑；全库合并边没有 relationId，只能只读。 */
export interface GraphViewEdge {
  key: string;
  source: string;
  target: string;
  predicate: string;
  predicateNorm?: string;
  confidence?: number;
  relationId?: number;
  edited?: boolean;
  page?: number;
  segment?: number;
  origins?: { paperId: number; page: number; segment: number }[];
}

export interface GraphViewData {
  scope: "paper" | "library";
  nodes: GraphViewNode[];
  links: GraphViewEdge[];
}

/** 分类颜色：画布与图例共用这一份，避免“图例说蓝、画布画绿”。 */
export const GRAPH_CATEGORY_COLORS: Record<GraphCategory, string> = {
  method: "#60a5fa",
  model: "#a78bfa",
  dataset: "#34d399",
  metric: "#fbbf24",
  concept: "#f472b6",
  task: "#22d3ee",
  other: "#94a3b8",
};

export const GRAPH_CATEGORY_LABELS: Record<GraphCategory, string> = {
  method: "方法",
  model: "模型",
  dataset: "数据集",
  metric: "指标",
  concept: "概念",
  task: "任务",
  other: "其他",
};

export function categoryOf(entityType: string): GraphCategory {
  const normalized = entityType.trim().toLowerCase();
  return (GRAPH_CATEGORIES as readonly string[]).includes(normalized)
    ? (normalized as GraphCategory)
    : "other";
}

export function dualName(node: GraphViewNode): string {
  return node.nameZh && node.nameZh !== node.name ? `${node.name} · ${node.nameZh}` : node.name;
}

/** 按篇子图 → 2D 视图数据。节点键是实体 id 的字符串形式，边键是 relationId。 */
export function subgraphToView(graph: Subgraph): GraphViewData {
  const degree = new Map<string, number>();
  for (const edge of graph.edges) {
    const source = String(edge.subjectId);
    const target = String(edge.objectId);
    degree.set(source, (degree.get(source) ?? 0) + 1);
    degree.set(target, (degree.get(target) ?? 0) + 1);
  }
  return {
    scope: "paper",
    nodes: graph.nodes.map((node) => ({
      key: String(node.id),
      name: node.name,
      nameZh: node.nameZh,
      entityType: node.entityType,
      category: categoryOf(node.entityType),
      papers: [graph.paperId],
      mentionCount: node.mentionCount,
      degree: degree.get(String(node.id)) ?? 0,
    })),
    links: graph.edges.map((edge) => ({
      key: String(edge.id),
      source: String(edge.subjectId),
      target: String(edge.objectId),
      predicate: edge.predicate,
      predicateNorm: edge.predicateNorm,
      confidence: edge.confidence,
      relationId: edge.id,
      edited: edge.edited,
      page: edge.sourcePage,
      segment: edge.sourceSegment,
    })),
  };
}

/** 全库合并图 → 2D 视图数据。合并边没有 relationId，不能进入按篇编辑命令。 */
export function libraryToView(graph: LibraryGraph): GraphViewData {
  return {
    scope: "library",
    nodes: graph.nodes.map((node) => ({
      key: node.key,
      name: node.name,
      nameZh: node.nameZh,
      entityType: node.entityType,
      category: categoryOf(node.entityType),
      papers: node.papers,
      mentionCount: node.mentionCount,
      degree: node.degree,
      origins: node.origins,
    })),
    links: graph.links.map((link) => ({
      key: `${link.source}|${link.predicateNorm}|${link.target}`,
      source: link.source,
      target: link.target,
      predicate: link.predicate,
      predicateNorm: link.predicateNorm,
      confidence: link.confidence,
      origins: link.origins,
    })),
  };
}

/** 实体详情：按谓词分组，组内置信度降序，组间按行数降序。 */
export function buildDetailGroups(data: GraphViewData, key: string): DetailGroup[] {
  const byKey = new Map(data.nodes.map((node) => [node.key, node]));
  const nameOf = (otherKey: string) => {
    const node = byKey.get(otherKey);
    return node ? dualName(node) : otherKey;
  };
  const groups = new Map<string, DetailRow[]>();
  for (const edge of data.links) {
    let direction: "out" | "in";
    let other: string;
    if (edge.source === key) {
      direction = "out";
      other = nameOf(edge.target);
    } else if (edge.target === key) {
      direction = "in";
      other = nameOf(edge.source);
    } else {
      continue;
    }
    const list = groups.get(edge.predicate) ?? [];
    list.push({
      other,
      direction,
      confidence: edge.confidence,
      page: edge.page,
      segment: edge.segment,
      edited: edge.edited,
    });
    groups.set(edge.predicate, list);
  }
  return [...groups.entries()]
    .map(([predicate, rows]) => ({
      predicate,
      rows: rows.sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0)),
    }))
    .sort((a, b) => b.rows.length - a.rows.length);
}

/** 搜索：原名 / 译名的大小写不敏感子串匹配。 */
export function searchGraphNodes(data: GraphViewData, query: string): GraphViewNode[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [];
  return data.nodes.filter(
    (node) =>
      node.name.toLowerCase().includes(needle) || node.nameZh.toLowerCase().includes(needle),
  );
}

/**
 * 广度分层：命中是第 0 层，沿边最多数 `maxHops` 层。返回每个 key 的层号与各层计数。
 * 计数固定四项：命中、一度、二度、三度；`maxHops` 小于 3 时后面补 0。
 */
export function graphNeighborhood(
  data: GraphViewData,
  hits: GraphViewNode[],
  maxHops = 3,
): { levels: Map<string, number>; counts: [number, number, number, number] } {
  const byKey = new Map(data.nodes.map((node) => [node.key, node]));
  const adjacency = new Map<string, string[]>();
  for (const node of data.nodes) adjacency.set(node.key, []);
  for (const edge of data.links) {
    if (!byKey.has(edge.source) || !byKey.has(edge.target) || edge.source === edge.target) continue;
    adjacency.get(edge.source)?.push(edge.target);
    adjacency.get(edge.target)?.push(edge.source);
  }
  const levels = new Map<string, number>();
  const seen = new Set<string>();
  let frontier = hits.filter((node) => byKey.has(node.key)).map((node) => node.key);
  frontier.forEach((key) => {
    levels.set(key, 0);
    seen.add(key);
  });
  let level = 0;
  while (frontier.length > 0 && level < maxHops) {
    const next: string[] = [];
    for (const key of frontier) {
      for (const neighbour of adjacency.get(key) ?? []) {
        if (!seen.has(neighbour)) {
          seen.add(neighbour);
          levels.set(neighbour, level + 1);
          next.push(neighbour);
        }
      }
    }
    frontier = next;
    level += 1;
  }
  const counts: [number, number, number, number] = [hits.length, 0, 0, 0];
  levels.forEach((value) => {
    if (value > 0 && value <= 3) counts[value] += 1;
  });
  return { levels, counts };
}

/** 图例只列实际出现的分类，顺序固定，避免每次刷新跳色。 */
export function graphCategories(data: GraphViewData): GraphCategory[] {
  const present = new Set(data.nodes.map((node) => node.category));
  return GRAPH_CATEGORIES.filter((category) => present.has(category));
}

/** 边的只读说明：全库合并边没有 relationId，不能进入按篇编辑。 */
export function edgeReadOnly(edge: GraphViewEdge): boolean {
  return edge.relationId == null;
}
