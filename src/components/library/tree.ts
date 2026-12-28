import { buildCollectionTree, type CollectionTreeNodeData } from "../../api/collections";
import type { PaperRecord } from "../../api/library";

/** 左栏混排树的一个目录节点（R6-A/E2，owner 意见 6）：目录 + 它直属的文献。 */
export interface LibraryTreeNode {
  id: number;
  name: string;
  children: LibraryTreeNode[];
  /** 直属这个目录的文献（子目录里的不算——展开子目录才看得到）。 */
  papers: PaperRecord[];
}

/**
 * 把目录树与全部文献拼成左栏的混排树：每层展开后是「子目录在前、直属文献在后」。
 * 未分组的文献（collectionId 为空）不在这里，由左栏排在根层与根目录混排。
 */
export function attachPapers(
  nodes: CollectionTreeNodeData[],
  papersByCollection: Map<number, PaperRecord[]>,
): LibraryTreeNode[] {
  return nodes.map((node) => ({
    id: node.id,
    name: node.name,
    papers: papersByCollection.get(node.id) ?? [],
    children: attachPapers(node.children, papersByCollection),
  }));
}

/** 全部文献按目录分桶（未分组的跳过——左栏单独把它们排在根层）。 */
export function papersByCollection(papers: PaperRecord[]): Map<number, PaperRecord[]> {
  const buckets = new Map<number, PaperRecord[]>();
  for (const paper of papers) {
    if (paper.collectionId === null) {
      continue;
    }
    const bucket = buckets.get(paper.collectionId);
    if (bucket) {
      bucket.push(paper);
    } else {
      buckets.set(paper.collectionId, [paper]);
    }
  }
  return buckets;
}

/** 混排树测试也要用的拼装入口：目录平铺列表 + 全部文献 → 混排树。 */
export function buildLibraryTree(
  collections: Parameters<typeof buildCollectionTree>[0],
  papers: PaperRecord[],
): { tree: LibraryTreeNode[]; rootPapers: PaperRecord[] } {
  return {
    tree: attachPapers(buildCollectionTree(collections), papersByCollection(papers)),
    rootPapers: papers.filter((paper) => paper.collectionId === null),
  };
}
