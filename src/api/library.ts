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
  | {
      status: "added";
      paperId: number;
      /** 文件确实是 PDF，但标题 / 作者都没读出来（照常入库，给一句 warn）。 */
      metadataMissing?: boolean;
    }
  | {
      status: "duplicate";
      existingId: number;
      /** 已有那篇所在的目录（null = 未分组）。 */
      collectionId?: number | null;
      /** 目录名快照（null = 未分组）。 */
      collectionName?: string | null;
    }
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

/** 前端回传的一页文本（与 Rust 端 PageTextInput 对应） */
export interface PageTextInput {
  pageNo: number;
  text: string;
}

/** 一次落库的结果（与 Rust 端 SaveOutcome 对应） */
export interface SaveOutcome {
  written: number;
  skipped: number;
}

/** 缓存里的一页文本（与 Rust 端 PageTextRecord 对应） */
export interface PageTextRecord {
  pageNo: number;
  text: string;
}

/**
 * 打开文献时把 pdf.js 抽取、规整好的每页文本回传 Rust 落库（页级文本缓存）。
 * 同页内容没变的服务端直接跳过；失败不该打断阅读，调用方自行吞掉。
 */
export function savePageTexts(paperId: number, pages: PageTextInput[]): Promise<SaveOutcome> {
  return invoke<SaveOutcome>("save_page_texts", { paperId, pages });
}

/** 按页码范围（含两端）取缓存的页文本；没缓存的页不出现在结果里 */
export function getPageTexts(
  paperId: number,
  fromPage: number,
  toPage: number,
): Promise<PageTextRecord[]> {
  return invoke<PageTextRecord[]>("get_page_texts", { paperId, fromPage, toPage });
}

/** 批量补齐的报告（与 Rust 端 BackfillReport 对应） */
export interface BackfillReport {
  attempted: number;
  filled: number;
  failed: Array<{ paperId: number; title: string; reason: string }>;
}

/** 手动批量补齐「从未打开过的文献」的页文本（不自动跑；接线留给阶段 D） */
export function backfillPageTexts(limit?: number): Promise<BackfillReport> {
  return invoke<BackfillReport>("backfill_page_texts", { limit: limit ?? null });
}

/**
 * 还没有任何页文本缓存的文献（二期 E0）：前端隐藏渲染的补齐任务挑活用。
 * 文本由前端用 pdf.js 抽（与打开文献同一条管线），不走 Rust 侧的 pdf-extract。
 */
export function papersMissingPageTexts(limit?: number): Promise<PaperRecord[]> {
  return invoke<PaperRecord[]>("papers_missing_page_texts", { limit: limit ?? null });
}

/** MinerU basic ONNX 解析结果与 paper_pages 落库报告。 */
export interface MineruParseOutcome {
  pages: PageTextInput[];
  cache: SaveOutcome;
  elapsedMs: number;
  source: "mineru-basic-onnx";
}

/** 用内置 MinerU basic ONNX 解析一篇文献并写页文本缓存。 */
export function parsePaperWithMinerU(paperId: number): Promise<MineruParseOutcome> {
  return invoke<MineruParseOutcome>("mineru_parse_paper", { paperId });
}

/** 把拖拽进来的路径过滤成 PDF 列表（大小写不敏感） */
export function filterPdfPaths(paths: string[]): string[] {
  return paths.filter((p) => p.toLowerCase().endsWith(".pdf"));
}
