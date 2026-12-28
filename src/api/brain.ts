/**
 * 四期 M1「科研大脑」的前端 API：抽取队列的开关与总览、图谱查询。
 * 后端在 src-tauri/src/brain/（queue / pipeline / query）；worker 在应用启动时
 * 就跑着，这里的命令只改状态、读进度，不直接驱动抽取。
 */
import { invoke } from "@tauri-apps/api/core";

/** 队列总览（设置页「科研大脑」区）。 */
export interface BrainStatus {
  pending: number;
  running: number;
  done: number;
  failed: number;
  /** 还没进过队列的文献数（通常是还没有页缓存）。 */
  notEnqueued: number;
  current: {
    paperId: number;
    title: string;
    segmentsDone: number;
    segmentsTotal: number;
  } | null;
  failedPapers: { paperId: number; title: string; error: string }[];
  totalTriples: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
}

/** 一篇文献的子图（M2「知识」标签页的数据源；M1 只做命令级验证）。 */
export interface Subgraph {
  paperId: number;
  nodes: {
    id: number;
    name: string;
    mentionCount: number;
    firstSeenSegment: number;
  }[];
  edges: {
    id: number;
    subjectId: number;
    objectId: number;
    predicate: string;
    predicateNorm: string;
    confidence: number;
    sourceSegment: number;
    sourcePage: number;
  }[];
}

/** 全库合并图（M3 软件级 3D 视图的数据源）。 */
export interface LibraryGraph {
  nodes: {
    key: string;
    name: string;
    papers: number[];
    mentionCount: number;
    degree: number;
  }[];
  links: {
    source: string;
    target: string;
    predicate: string;
    predicateNorm: string;
    count: number;
    papers: number[];
    confidence: number;
  }[];
  totalNodes: number;
  totalLinks: number;
  omittedNodes: number;
  omittedLinks: number;
  nodeCap: number;
}

export function kgBrainStatus(): Promise<BrainStatus> {
  return invoke<BrainStatus>("kg_brain_status");
}

export function kgSetBrainAuto(enabled: boolean): Promise<void> {
  return invoke("kg_set_brain_auto", { enabled });
}

/** 暂停不打断正在抽的那篇，之后不认领新篇。 */
export function kgSetBrainQueuePaused(paused: boolean): Promise<void> {
  return invoke("kg_set_brain_queue_paused", { paused });
}

/** 失败的篇全部重排。返回重排的篇数。 */
export function kgRetryFailedExtractions(): Promise<number> {
  return invoke<number>("kg_retry_failed_extractions");
}

/** 手动「立即抽取本文」（内容未变时由指纹短路，不重复花钱）。 */
export function kgExtractPaperNow(paperId: number): Promise<void> {
  return invoke("kg_extract_paper_now", { paperId });
}

export function kgPaperSubgraph(paperId: number): Promise<Subgraph> {
  return invoke<Subgraph>("kg_paper_subgraph", { paperId });
}

/** `maxNodes` 缺省 2000，超出按度数裁剪并报省略数。 */
export function kgLibraryGraph(maxNodes?: number): Promise<LibraryGraph> {
  return invoke<LibraryGraph>("kg_library_graph", { maxNodes: maxNodes ?? null });
}
