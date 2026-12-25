/**
 * 文献库前端 API：对 Tauri 命令的薄封装（便于测试 mock）。
 */

import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type { PaperScope } from "./collections";

/** 文献记录（与 Rust 端 PaperRecord 对应，字段 camelCase） */
export interface PaperRecord {
  id: number;
  collectionId: number | null;
  title: string;
  authors: string;
  year: number | null;
  journal: string;
  remarks: string;
  filePath: string;
  currentPage: number;
  totalPages: number | null;
  /** 阅读进度百分比（无页数信息时为 null） */
  progressPercent: number | null;
  createdAt: string;
}

/** 单个文件的导入结果（与 Rust 端 ImportOutcome 对应） */
export type ImportOutcome =
  | { status: "added"; paperId: number }
  | { status: "duplicate"; existingId: number }
  | { status: "failed"; message: string };

/**
 * 批量导入 PDF，返回与输入顺序一致的逐文件结果。
 * targetCollectionId：落点目录（null = 未分组；拖拽时传当前选中的目录范围）。
 */
export function importPdfs(
  paths: string[],
  targetCollectionId: number | null,
): Promise<ImportOutcome[]> {
  return invoke<ImportOutcome[]>("import_pdfs", { paths, targetCollection: targetCollectionId });
}

/** 按范围列文献（全部/某目录/未分组，默认按添加时间倒序） */
export function listPapers(scope: PaperScope): Promise<PaperRecord[]> {
  return invoke<PaperRecord[]>("list_papers", { scope });
}

/** 删除文献（连同库内文件与备注） */
export function deletePaper(id: number): Promise<void> {
  return invoke("delete_paper", { id });
}

/** 移动文献到目录（targetCollectionId 为 null = 未分组） */
export function movePaper(paperId: number, targetCollectionId: number | null): Promise<void> {
  return invoke("move_paper", { paperId, targetCollection: targetCollectionId });
}

/** 读取文献 PDF 原始字节（pdf.js 渲染用，走原始 IPC 通道） */
export function readPaper(paperId: number): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>("read_paper", { paperId });
}

/** 保存阅读进度（当前页） */
export function updateReadingProgress(paperId: number, currentPage: number): Promise<void> {
  return invoke("update_reading_progress", { paperId, currentPage });
}

/** 编辑表单可修改的字段 */
export interface PaperUpdateInput {
  title: string;
  authors: string;
  year: number | null;
  journal: string;
  remarks: string;
}

/** 保存文献元数据修改（标题为空会被后端拒绝） */
export function updatePaper(id: number, input: PaperUpdateInput): Promise<void> {
  return invoke("update_paper", { id, ...input });
}

/** 弹出系统文件选择框，选 PDF（可多选）；取消返回 null */
export async function pickPdfFiles(): Promise<string[] | null> {
  const picked = await open({
    multiple: true,
    directory: false,
    filters: [{ name: "PDF 文档", extensions: ["pdf"] }],
  });
  return picked;
}

/** 把拖拽进来的路径过滤成 PDF 列表（大小写不敏感） */
export function filterPdfPaths(paths: string[]): string[] {
  return paths.filter((p) => p.toLowerCase().endsWith(".pdf"));
}
