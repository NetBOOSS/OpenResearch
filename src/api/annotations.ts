/**
 * 页内原位备注（T7.1 / T7.2；三期 R4/T2 起锚分两型）：对 Tauri 命令的薄封装。
 *
 * 位置锚（position）：相对页面宽高的比例（0..1），缩放、换窗口都钉在同一处。
 * 文字锚（text）：选区在该页文本层里的起止字符偏移 + 引文兜底（R4/T5 的行尾角标）。
 * 来源一侧（五期 P5B2/D1）：译文栏里加的备注锚仍是原文口径，另记一列 `side` 才分得出。
 */

import { invoke } from "@tauri-apps/api/core";

/** 备注来源一侧：original = 在原文上加的，translated = 在译文栏里加的（与 Rust 端 note::SIDES 一致） */
export type NoteSide = "original" | "translated";

/** 一条备注（与 Rust 端 NoteRecord 对应） */
export interface NoteRecord {
  id: number;
  paperId: number;
  /** 所在页（1 起） */
  page: number;
  /** 锚型：position = 位置锚，text = 文字锚 */
  anchorType: "position" | "text";
  /** 位置锚：相对页面宽度的横向位置（0..1）；文字锚为 0 */
  posX: number;
  /** 位置锚：相对页面高度的纵向位置（0..1）；文字锚为 0 */
  posY: number;
  /** 备注的颜色（v0.4.3 预设色或旧四色的十六进制）；空串 = 无色 / 默认 */
  color: string;
  /** 正文；允许为空串 */
  content: string;
  /** 文字锚：选区起始字符偏移 */
  textStart: number | null;
  /** 文字锚：选区结束偏移（不含） */
  textEnd: number | null;
  /** 文字锚：选区原文（偏移对不上时的兜底线索） */
  textQuote: string;
  /** 来源一侧：在原文上加的，还是在译文栏里加的（存量备注一律按原文） */
  side: NoteSide;
  createdAt: string;
}

/** 插入一条备注时的输入：位置锚给 posX/posY，文字锚给 textStart/textEnd（恰好一种）；side 不给按原文 */
export interface NoteInput {
  page: number;
  posX?: number;
  posY?: number;
  color?: string;
  content?: string;
  textStart?: number;
  textEnd?: number;
  textQuote?: string;
  side?: NoteSide;
}

/** 编辑一条备注时的输入：只改给出的字段（锚不编辑，要换锚就删了重建） */
export interface NoteUpdateInput {
  content?: string;
  color?: string;
  posX?: number;
  posY?: number;
}

/** 某篇文献的全部备注（按页、创建顺序） */
export function listNotes(paperId: number): Promise<NoteRecord[]> {
  return invoke<NoteRecord[]>("list_notes", { paperId });
}

/** 在某一页插入一条备注 */
export function createNote(paperId: number, input: NoteInput): Promise<NoteRecord> {
  return invoke<NoteRecord>("create_note", { paperId, input });
}

/** 编辑一条备注：只改给出的字段 */
export function updateNote(id: number, input: NoteUpdateInput): Promise<NoteRecord> {
  return invoke<NoteRecord>("update_note", { id, input });
}

/** 删除一条备注（重复删同一个 id 也不报错） */
export function deleteNote(id: number): Promise<void> {
  return invoke("delete_note", { id });
}
