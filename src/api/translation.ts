/**
 * 整篇翻译（T6.4 / T6.5）：对 Tauri 命令的薄封装（便于测试 mock）。
 */

import { Channel, invoke } from "@tauri-apps/api/core";

/** 一段的缓存状态（与 Rust 端 TranslationSegment 对应） */
export interface TranslationSegment {
  paperId: number;
  segmentIndex: number;
  sourceText: string;
  /** 还没译出来时为空串 */
  translatedText: string;
  status: "pending" | "running" | "done" | "failed";
  model: string;
  updatedAt: string;
}

/**
 * 翻译进度事件（与 Rust 端 TranslationProgress 对应）。
 * 开场事件（段落刚切好、还没开始译）的 segmentIndex 是 -1。
 */
export interface TranslationProgress {
  done: number;
  total: number;
  segmentIndex: number;
  /**
   * 这一段刚开始翻译、还没有结果（T7.4）：界面据此把它标成「翻译中」，
   * 和还在排队的段区分开。完成事件里是 false。
   */
  started: boolean;
  ok: boolean;
  /** 失败时的简短原因 */
  error: string | null;
  /** 成功时这一段的译文 */
  translated: string | null;
}

/** 设置表里的并发度键（与 Rust 端 SETTING_CONCURRENCY 一致）。 */
const SETTING_CONCURRENCY = "translation_concurrency";

/** 默认同时翻译的段数（与 Rust 端 DEFAULT_CONCURRENCY 一致）。 */
export const DEFAULT_CONCURRENCY = 2;

/** 界面上可选的并发段数。 */
export const CONCURRENCY_CHOICES = [1, 2, 3, 4];

/** 读出整篇翻译的缓存（按段序升序）；还没有翻译过时为空数组 */
export function getPaperTranslation(paperId: number): Promise<TranslationSegment[]> {
  return invoke<TranslationSegment[]>("get_paper_translation", { paperId });
}

/**
 * 整篇翻译：后端按段落切分，只译缓存里没有的、原文变了的和上次失败的段。
 * 每段完成经 `onProgress` 通知一次（这一段的译文随事件一起到达）。开始前先发一条
 * segmentIndex 为 -1 的开场事件：收到它时缓存里已经是这一轮的段落列表（待译状态）。
 * resolve 全部段落（含缓存）。
 */
export function translatePaper(
  paperId: number,
  fullText: string,
  onProgress: (progress: TranslationProgress) => void,
  options: { overwrite?: boolean } = {},
): Promise<TranslationSegment[]> {
  const channel = new Channel<TranslationProgress>();
  channel.onmessage = onProgress;
  return invoke<TranslationSegment[]>("translate_paper", {
    paperId,
    fullText,
    overwrite: options.overwrite ?? false,
    onProgress: channel,
  });
}

/**
 * 取消这一篇正在跑的整篇翻译（v0.4.6/#8「翻译中 · 取消」）。
 *
 * 后端掐掉在飞的请求、不再派后面的段；已经译完的段逐段落过库，所以留在缓存里
 * （「保留已译页」）。没有在跑的那一轮时返回 false。
 */
export function cancelTranslatePaper(paperId: number): Promise<boolean> {
  return invoke<boolean>("cancel_translate_paper", { paperId });
}

/**
 * 打开译文时的对账（P5B2/C1；后端只读、不写库）：按现在的切段规则把全文切一遍、与缓存配对，
 * 缓存里的段都译完了、却有段对不上时返回 true。切段规则改了（被页界、公式切断的半句现在接成
 * 一段），译完的旧缓存不会自己重切，界面据此接着把差的那几段译掉。
 */
export function translationNeedsResync(paperId: number, fullText: string): Promise<boolean> {
  return invoke<boolean>("translation_needs_resync", { paperId, fullText });
}

/** 同时翻译的段数（读不到或设置非法时用默认值）。 */
export async function getTranslationConcurrency(): Promise<number> {
  const value = await invoke<string | null>("get_setting", { key: SETTING_CONCURRENCY });
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 8 ? parsed : DEFAULT_CONCURRENCY;
}

/** 保存同时翻译的段数。 */
export function setTranslationConcurrency(value: number): Promise<void> {
  return invoke("set_setting", { key: SETTING_CONCURRENCY, value: String(value) });
}

/** 设置表里的「包含表格翻译」键（R5-B/B2）。 */
const SETTING_INCLUDE_TABLES = "translation_include_tables";

/** 表格也翻译吗（读不到时关：默认只译正文，表格原样保留）。 */
export async function getTranslationIncludeTables(): Promise<boolean> {
  const value = await invoke<string | null>("get_setting", { key: SETTING_INCLUDE_TABLES });
  return value === "1";
}

/** 保存「包含表格翻译」。 */
export function setTranslationIncludeTables(value: boolean): Promise<void> {
  return invoke("set_setting", { key: SETTING_INCLUDE_TABLES, value: value ? "1" : "0" });
}
