/**
 * 文献库前端 API：对 Tauri 命令的薄封装（便于测试 mock）。
 */

import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";

/** 文献记录（与 Rust 端 PaperListItem 对应，字段 camelCase） */
export interface PaperRecord {
  id: number;
  title: string;
  authors: string;
  year: number | null;
  journal: string;
  remarks: string;
  filePath: string;
  currentPage: number;
  totalPages: number | null;
  createdAt: string;
}

/** 单个文件的导入结果（与 Rust 端 ImportOutcome 对应） */
export type ImportOutcome =
  | { status: "added"; paperId: number }
  | { status: "duplicate"; existingId: number }
  | { status: "failed"; message: string };

/** 批量导入 PDF，返回与输入顺序一致的逐文件结果 */
export function importPdfs(paths: string[]): Promise<ImportOutcome[]> {
  return invoke<ImportOutcome[]>("import_pdfs", { paths });
}

/** 当前文献列表（按添加时间倒序） */
export function listPapers(): Promise<PaperRecord[]> {
  return invoke<PaperRecord[]>("list_papers");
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
