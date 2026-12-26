/**
 * 独立的文字底色（三期 R4/T2 建表、T5 接 UI）：只给选区上持久底色，与备注彻底解耦。
 * 选区偏移与文字锚备注同一口径：该页文本层里的字符偏移。
 */

import { invoke } from "@tauri-apps/api/core";

/** 右键菜单「添加底色」的色板四色（与原型 01 页一致）。 */
export const HIGHLIGHT_COLORS = ["yellow", "green", "blue", "pink"] as const;

export type HighlightColor = (typeof HIGHLIGHT_COLORS)[number];

/** 一条底色（与 Rust 端 HighlightRecord 对应） */
export interface HighlightRecord {
  id: number;
  paperId: number;
  /** 所在页（1 起） */
  page: number;
  color: HighlightColor;
  textStart: number;
  textEnd: number;
  /** 选区原文（偏移对不上时的兜底线索） */
  textQuote: string;
  createdAt: string;
  updatedAt: string;
}

/** 插入一条底色时的输入 */
export interface HighlightInput {
  page: number;
  color: HighlightColor;
  textStart: number;
  textEnd: number;
  textQuote?: string;
}

/** 某篇文献的全部底色（按页、选区顺序） */
export function listHighlights(paperId: number): Promise<HighlightRecord[]> {
  return invoke<HighlightRecord[]>("list_highlights", { paperId });
}

/** 给一段选区上底色 */
export function createHighlight(paperId: number, input: HighlightInput): Promise<HighlightRecord> {
  return invoke<HighlightRecord>("create_highlight", { paperId, input });
}

/** 已着色的选区改色（右键菜单再选一色） */
export function setHighlightColor(id: number, color: HighlightColor): Promise<HighlightRecord> {
  return invoke<HighlightRecord>("set_highlight_color", { id, color });
}

/** 清除一条底色（重复清同一个 id 也不报错） */
export function deleteHighlight(id: number): Promise<void> {
  return invoke("delete_highlight", { id });
}
