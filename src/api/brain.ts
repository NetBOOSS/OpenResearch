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
  /** 译名回填（五期 UX1/G3）：开关开着吗、还剩多少个名字没译、上一次停下的话。 */
  zhRunning: boolean;
  zhPending: number;
  zhNote: string;
  /**
   * 译名回填这一轮的进度（五期 B1/B2）：总数、已完成数、批数，以及已经开翻到第几批
   * （后端每取一批记一步；前一批有名字没翻出来时，拿已完成数折算会落后一拍）。
   */
  zhTotal: number;
  zhDone: number;
  zhBatches: number;
  zhBatch: number;
  /**
   * 「自动生成要点」开关开着吗（五期 E-2/F6）：设置页上那个勾选框读它。
   * v0.4.7 起缺省关：脉络要点默认不自动生成，读者点「立即抽取」的那一篇才生成。
   */
  autoDigest: boolean;
  /**
   * 「自动抽取新文献」开关开着吗（四期 M1）：设置页上那个勾选框读它。v0.4.7 起缺省关：
   * 知识图谱默认不自动抽取，导入 / 打开过的文献不再自动排队。
   */
  autoExtract: boolean;
}

/** 一篇文献的子图（M2「知识」标签页的数据源）。 */
export interface Subgraph {
  paperId: number;
  nodes: {
    id: number;
    name: string;
    /** 中文译名（没有为空串）。 */
    nameZh: string;
    /** 实体类型（method / dataset / metric / concept / task / other，可为空串）。 */
    entityType: string;
    mentionCount: number;
    firstSeenSegment: number;
    /** 首次出现的页码（1 起；P5B3/E5）。 */
    firstSeenPage: number;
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
    /** 人工编辑过：重新抽取按篇替换上一轮时保留。 */
    edited: boolean;
  }[];
}

/** 「知识」标签页状态条：这篇的抽取进度与摘要。 */
export interface PaperExtraction {
  paperId: number;
  /** 队列状态：pending / running / done / failed；null = 还没进过队列。 */
  status: string | null;
  segmentsDone: number;
  segmentsTotal: number;
  triples: number;
  promptTokens: number;
  completionTokens: number;
  model: string;
  providerName: string;
  finishedAt: string | null;
  lastError: string;
  /** 读者手动入的队吗（「立即抽取」「重新抽取」「失败重抽全部」）：自动抽取关着时只有这些篇会跑。 */
  manual: boolean;
  /** 「自动抽取新文献」开关开着吗（缺省关）：排队中的篇据此说清楚是等谁。 */
  autoExtract: boolean;
}

/** 全库合并图（M3 软件级 3D 视图的数据源）。 */
export interface LibraryGraph {
  nodes: {
    key: string;
    name: string;
    nameZh: string;
    /** 实体类型（可为空串；多篇取第一个非空的）。 */
    entityType: string;
    papers: number[];
    /** 各文献的出处页 / 段与提及数（P5B3/E5）。 */
    origins?: { paperId: number; page: number; segment: number; mentions: number }[];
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
    /** 各文献里这条关系的出处页 / 段（P5B3/E5）。 */
    origins?: { paperId: number; page: number; segment: number }[];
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

/** M2：这篇的抽取状态（状态条数据源）。 */
export function kgPaperExtraction(paperId: number): Promise<PaperExtraction> {
  return invoke<PaperExtraction>("kg_paper_extraction", { paperId });
}

/** M2：就地编辑一条三元组（主/谓/宾写回 M1 表并重算归一）。 */
export function kgUpdateTriple(
  relationId: number,
  subject: string,
  predicate: string,
  object: string,
): Promise<void> {
  return invoke("kg_update_triple", { relationId, subject, predicate, object });
}

/** M2：删除一条三元组（前端先二次确认）。 */
export function kgDeleteTriple(relationId: number): Promise<void> {
  return invoke("kg_delete_triple", { relationId });
}

/** M2：强制重抽本文（顶掉当前指纹的完整批次并手动入队置顶）。 */
export function kgReextractPaper(paperId: number): Promise<void> {
  return invoke("kg_reextract_paper", { paperId });
}

/**
 * 五期 UX1/G3：开 / 关译名回填（存量实体的中文译名）。后台 worker 一批一批翻，
 * 进度看 `kgBrainStatus` 的 zhPending；关 = 暂停，正在翻的那批跑完才停。
 */
export function kgSetBrainBackfillZh(on: boolean): Promise<void> {
  return invoke("kg_set_brain_backfill_zh", { on });
}

/**
 * 五期 E-2/F6：开 / 关「自动生成要点」（脉络页每一节的小结与要点）。与自动抽取同一类的
 * worker 开关，缺省关（v0.4.7）；关 = 后台只认领读者点过的篇 / 节（「立即抽取」、某一节「重试」），
 * 正在生成的那一节跑完才停，已有的要点照常显示。
 */
export function kgSetBrainAutoDigest(on: boolean): Promise<void> {
  return invoke("kg_set_brain_auto_digest", { on });
}
