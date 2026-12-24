// @vitest-environment node
/**
 * 真实论文验证（M3 补充任务）：用 owner 的真实数据集验证字号线索
 * 能修复 M2 留下的"跨行大写续行标题截断"问题。
 * 数据目录不存在时（CI/其他机器）整体跳过。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pickTitleFromTextItems, shouldRefine, type TextItem } from "../title-refine";

const REAL_DIR = "/Users/netboss/Documents/paper";

describe.skipIf(!existsSync(REAL_DIR))("标题修正 · 真实论文验证", () => {
  it("跨行大写续行的截断标题被字号线索修复", async () => {
    const file = join(
      REAL_DIR,
      "A Benchmark and Comprehensive Survey on Knowledge Graph Entity Alignment via Representation Learning.pdf",
    );
    const bytes = readFileSync(file);

    // Node 环境用 legacy build（fake worker 走主线程，文本提取不需要 canvas）。
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
    const page = await doc.getPage(1);
    const content = await page.getTextContent();
    const items = (content.items as TextItem[]).filter(
      (item) => typeof item.str === "string" && Array.isArray(item.transform),
    );

    const title = pickTitleFromTextItems(items);
    expect(title).toBe(
      "A Benchmark and Comprehensive Survey on Knowledge Graph Entity Alignment via Representation Learning",
    );

    // M2 的纯文本启发式在这篇上截断为前半段——恰好是完整标题的前缀。
    const truncated = "A Benchmark and Comprehensive Survey on Knowledge";
    expect(shouldRefine(truncated, title!)).toBe(true);
  });
});
