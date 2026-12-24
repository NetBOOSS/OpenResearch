/**
 * 字号线索的标题修正（M3 补充任务，开关式）。
 *
 * 背景：M2 的纯文本启发式在"跨行标题的续行以大写名词开头"时会截断
 * （如 "...Survey on Knowledge / Graph Entity Alignment..."）。pdf.js 的
 * 文本层带字号信息，首页最大字号的连续文本就是真实标题。
 *
 * 保守策略：仅当现有标题为空、或现有标题是候选标题的前缀（截断特征）
 * 时才修正，避免误覆盖正确标题。开关存 settings 表，默认开。
 */

import { readPaper, updatePaper, type PaperRecord } from "../api/library";
import { invoke } from "@tauri-apps/api/core";
import { loadPdf } from "./pdfjs";

/** pdf.js 文本项（结构子集）。 */
export interface TextItem {
  str: string;
  /** 变换矩阵 [a, b, c, d, e, f]；字号 ≈ |d|（transform[3]）。 */
  transform: number[];
}

/** 从首页文本项里挑标题：取最大字号（需显著大于正文中位数字号）的行并合并。 */
export function pickTitleFromTextItems(items: TextItem[]): string | null {
  const meaningful = items.filter((item) => item.str.trim() !== "" && item.transform.length >= 6);
  if (meaningful.length === 0) {
    return null;
  }
  const sizes = meaningful.map((i) => Math.abs(i.transform[3])).sort((a, b) => a - b);
  // 正文基准取 25 分位（中位数在标题项占多数的小样本里会失真；
  // 分位数对少量更小字号的脚注也不敏感）。
  const bodySize = sizes[Math.floor(sizes.length * 0.25)];
  const maxSize = sizes[sizes.length - 1];
  // 标题字号需显著大于正文（1.25 倍），否则视作无字号线索。
  if (bodySize <= 0 || maxSize < bodySize * 1.25) {
    return null;
  }

  const titleItems = meaningful.filter((i) => Math.abs(i.transform[3]) >= bodySize * 1.25);

  // 按 y（transform[5]）分行（容差 = 字号的一半），行内按 x（transform[4]）排序。
  const lines = new Map<number, TextItem[]>();
  for (const item of titleItems) {
    const y = Math.round(item.transform[5]);
    const key = [...lines.keys()].find((existing) => Math.abs(existing - y) < bodySize / 2) ?? y;
    lines.set(key, [...(lines.get(key) ?? []), item]);
  }
  const sortedLines = [...lines.entries()]
    .sort((a, b) => b[0] - a[0]) // y 大的在上
    .map(([, line]) =>
      line
        .sort((a, b) => a.transform[4] - b.transform[4])
        .map((i) => i.str)
        .join("")
        .trim(),
    )
    .filter((line) => line !== "");

  if (sortedLines.length === 0 || sortedLines.length > 3) {
    return null;
  }
  const title = sortedLines.join(" ").replace(/\s+/g, " ").trim();
  if (title.length < 8 || title.length > 200) {
    return null;
  }
  return title;
}

/** 是否应该用候选标题替换现有标题（保守：空标题或截断前缀）。 */
export function shouldRefine(currentTitle: string, candidate: string): boolean {
  const current = currentTitle.trim().toLowerCase();
  const cand = candidate.trim().toLowerCase();
  if (cand === "" || current === cand) {
    return false;
  }
  return current === "" || cand.startsWith(current);
}

/** 读取标题修正开关（settings 表，默认开）。 */
export async function isTitleRefineEnabled(): Promise<boolean> {
  try {
    const value = await invoke<string | null>("get_setting", {
      key: "refine_title_with_font_size",
    });
    return value !== "off";
  } catch {
    return true; // 读不到设置按默认开处理。
  }
}

/**
 * 对一篇文献做标题修正（其他字段原样回写，不会被清空）。返回是否发生了修改。
 * 任何一步失败都静默返回 false（修正只是增强，不阻塞导入）。
 */
export async function refinePaperTitle(paper: PaperRecord): Promise<boolean> {
  try {
    if (!(await isTitleRefineEnabled())) {
      return false;
    }
    const bytes = await readPaper(paper.id);
    const loaded = await loadPdf(bytes);
    try {
      const page = await loaded.doc.getPage(1);
      const content = await page.getTextContent();
      const items = (content.items as TextItem[]).filter(
        (item) => typeof item.str === "string" && Array.isArray(item.transform),
      );
      const candidate = pickTitleFromTextItems(items);
      if (candidate === null || !shouldRefine(paper.title, candidate)) {
        return false;
      }
      await updatePaper(paper.id, {
        title: candidate,
        authors: paper.authors,
        year: paper.year,
        journal: paper.journal,
        remarks: paper.remarks,
      });
      return true;
    } finally {
      await loaded.destroy();
    }
  } catch {
    return false;
  }
}
