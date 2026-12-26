/**
 * 目录树 API 与前端数据结构。
 */

import { invoke } from "@tauri-apps/api/core";

/** 目录记录（与 Rust 端 Collection 对应） */
export interface Collection {
  id: number;
  name: string;
  parentId: number | null;
  /** 目录内文献数（Rust 端统计；老测试夹具里可以没有） */
  paperCount?: number;
}

/** 组装后的树节点 */
export interface CollectionTreeNodeData {
  id: number;
  name: string;
  children: CollectionTreeNodeData[];
  /** 目录内文献数（有就显示在行尾，等宽小字） */
  paperCount?: number;
}

/** 文献列表的范围：全部 / 某目录 / 未分组 */
export type PaperScope =
  { kind: "all" } | { kind: "collection"; id: number } | { kind: "unassigned" };

/** 全部目录（平铺，前端用 buildCollectionTree 组树） */
export function listCollections(): Promise<Collection[]> {
  return invoke<Collection[]>("list_collections");
}

/** 新建目录（parentId 为 null 建在根级） */
export function createCollection(parentId: number | null, name: string): Promise<Collection> {
  return invoke<Collection>("create_collection", { parentId, name });
}

/** 重命名目录 */
export function renameCollection(id: number, name: string): Promise<void> {
  return invoke("rename_collection", { id, name });
}

/** 删除预览（级联影响：子目录数 / 文献数） */
export interface DeletePreview {
  subdirectoryCount: number;
  paperCount: number;
}

/** 删除目录前的级联影响预览 */
export function deleteCollectionPreview(id: number): Promise<DeletePreview> {
  return invoke<DeletePreview>("delete_collection_preview", { id });
}

/** 删除目录及其子树（连带文献记录与库内文件） */
export function deleteCollection(id: number): Promise<void> {
  return invoke("delete_collection", { id });
}

/** 首页带附件发送时给目录起名（三期 R4/T2）：当前使用中的模型一次便宜调用，
 *  返回已收口的名字（≤10 字；失败时是「新建目录」）。 */
export function suggestCollectionName(prompt: string): Promise<string> {
  return invoke<string>("suggest_collection_name", { prompt });
}

/** 平铺列表组装成树（孤儿节点防御性地丢弃）。 */
export function buildCollectionTree(collections: Collection[]): CollectionTreeNodeData[] {
  const childrenOf = new Map<number | null, Collection[]>();
  for (const collection of collections) {
    const key = collection.parentId;
    const bucket = childrenOf.get(key) ?? [];
    bucket.push(collection);
    childrenOf.set(key, bucket);
  }

  const build = (parentId: number | null): CollectionTreeNodeData[] =>
    (childrenOf.get(parentId) ?? []).map((node) => ({
      id: node.id,
      name: node.name,
      children: build(node.id),
      paperCount: node.paperCount,
    }));

  return build(null);
}
