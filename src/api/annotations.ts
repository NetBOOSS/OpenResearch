/**
 * 页内原位备注（T7.1 / T7.2）：对 Tauri 命令的薄封装（便于测试 mock）。
 *
 * 位置（posX / posY）是相对页面宽高的比例（0..1），由后端收进边界并校验调色板。
 */

import { invoke } from "@tauri-apps/api/core";

/** 一条备注（与 Rust 端 NoteRecord 对应） */
export interface NoteRecord {
  id: number;
  paperId: number;
  /** 所在页（1 起） */
  page: number;
  /** 相对页面宽度的横向位置（框的左上角），0..1 */
  posX: number;
  /** 相对页面高度的纵向位置（框的左上角），0..1 */
  posY: number;
  /** 调色板里的十六进制颜色 */
  color: string;
  /** 正文；允许为空串 */
  content: string;
  createdAt: string;
}

/** 插入一条备注时的输入 */
export interface NoteInput {
  page: number;
  posX: number;
  posY: number;
  color: string;
  content: string;
}

/** 编辑一条备注时的输入：只改给出的字段 */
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
