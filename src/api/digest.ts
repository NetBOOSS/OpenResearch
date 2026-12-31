/**
 * 脉络页每一节内容的前端 API（五期 E-2，P5E2/F1、F3）。
 *
 * 后端在 src-tauri/src/brain/digest.rs（要点缓存、防编造校验）与 extract.rs（分段范围）；
 * 要点由后台 worker 一节一节地生成，这里的命令只报节目录、补送输入、读状态、重试。
 */
import { invoke } from "@tauri-apps/api/core";
import type { DigestNode, DigestParagraphs } from "../reader/sectionDigest";

/** 一个抽取段在页文本里的范围（与 extract.rs 的 SegmentSpan 同构）：脉络页把关系归到节里用。 */
export interface SegmentSpan {
  no: number;
  page: number;
  /** 起止都是这一页缓存页文本里的字节下标，end 不含。 */
  start: number;
  end: number;
}

/** 一条要点：文字与来源段号（1 起）。 */
export interface DigestPoint {
  text: string;
  source: number;
}

/** 这一节明确用到的数据集：名称照原文 + 所引段落（v0.4.3 C 线第 5 条）。 */
export interface DigestDataset {
  name: string;
  source: number;
}

/** 一条实验结果：指标名 + 数值 + 所引段落。 */
export interface DigestResult {
  metric: string;
  value: string;
  source: number;
}

/** 一个节此刻的要点状态（与 digest.rs 的 DigestState 同构）。 */
export interface DigestState {
  key: string;
  status: "todo" | "queued" | "running" | "done" | "failed";
  summary: string;
  points: DigestPoint[];
  datasets: DigestDataset[];
  results: DigestResult[];
  attempts: number;
  error: string;
}

export interface DigestStatus {
  /** 有没有启用中的模型配置：没有时要点生成不了（术语、标记、关系照常）。 */
  modelConfigured: boolean;
  /**
   * 设置里的「自动生成要点」开着吗（五期 E-2/F6；v0.4.7 起缺省关）：关着时后台只生成读者
   * 点过的篇 / 节（「立即抽取」、某一节「重试」），其余排队的节等着，已有的要点照常显示。
   */
  autoDigest: boolean;
  /**
   * 读者点过、还在排队 / 正在生成的节数（v0.4.7）：开关关着时也有人在做，状态行据此报进度。
   */
  manualPending: number;
  items: DigestState[];
}

/** 报节目录后的回执：各状态的节数，以及还缺输入的节。 */
export interface SyncReport {
  modelConfigured: boolean;
  total: number;
  todo: number;
  queued: number;
  running: number;
  done: number;
  failed: number;
  missingInput: string[];
}

/** 这一篇的分段范围（页缓存还没有时是空数组）。 */
export function kgSegmentSpans(paperId: number): Promise<SegmentSpan[]> {
  return invoke<SegmentSpan[]>("kg_segment_spans", { paperId });
}

/** 报这一篇的节目录和每节的输入指纹；当前所在的节（currentKey）排在队列最前面。 */
export function outlineDigestSync(
  paperId: number,
  items: DigestNode[],
  currentKey: string | null,
): Promise<SyncReport> {
  return invoke<SyncReport>("outline_digest_sync", { paperId, items, currentKey });
}

/** 补送节的输入（编号段落）；后台 worker 一节一节地生成。 */
export function outlineDigestPutInputs(
  paperId: number,
  inputs: DigestParagraphs[],
): Promise<number> {
  // 每段的锚只在前端用（点击要点落出处），不送后端。
  const sent = inputs.map(({ key, fingerprint, paragraphs }) => ({ key, fingerprint, paragraphs }));
  return invoke<number>("outline_digest_put_inputs", { paperId, inputs: sent });
}

/** 这一篇各节此刻的要点状态（按目录顺序）。 */
export function outlineDigestStatus(paperId: number): Promise<DigestStatus> {
  return invoke<DigestStatus>("outline_digest_status", { paperId });
}

/** 读者对失败的节点了「重试」。 */
export function outlineDigestRetry(paperId: number, key: string): Promise<void> {
  return invoke("outline_digest_retry", { paperId, key });
}

/** 当前所在的节换了：它（如果还在排队）排到最前面。 */
export function outlineDigestFocus(paperId: number, key: string): Promise<void> {
  return invoke("outline_digest_focus", { paperId, key });
}
