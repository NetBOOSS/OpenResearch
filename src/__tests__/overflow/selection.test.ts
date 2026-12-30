// @vitest-environment node
/**
 * 选区不越界的真浏览器护栏。
 *
 * 三种阅读模式各选一次原文：
 * 1. 单栏；
 * 2. 左原文右译文；
 * 3. 收起原文再展开。
 *
 * 每次都选中一段跨行文字，再量原生选区的每一个矩形，
 * 断言它们都落在当前 PDF 页里。`OVERFLOW_OUT_DIR` 有值时顺手留截图。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { launchBrowser, openApp, shot, startVite, waitFor } from "./harness";
import { openPaper, translateWholePaper } from "./views";
import { fakeInitScript } from "./fakeBackend";

const browser: Browser | null = await launchBrowser();

describe.skipIf(browser === null)("选区不越界（真浏览器）", () => {
  let vite: Awaited<ReturnType<typeof startVite>> | null = null;

  beforeAll(async () => {
    vite = await startVite();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await vite?.server.close();
  });

  it("单栏、并排、收起再展开：原生选区都落在当前 PDF 页里", { timeout: 240_000 }, async () => {
    if (!browser || !vite) throw new Error("浏览器环境没起来");
    const { context, page } = await openApp(browser, vite.base, "fake", fakeInitScript("dark"));
    try {
      await openPaper(page, 0, "Attention Is All You Need");
      await waitFor(
        page,
        "第 1 页文本层",
        () => !!document.querySelector('[data-page-number="1"] .textLayer span'),
      );

      const single = await selectOriginal(page);
      expect(
        await page.evaluate(() => !!document.querySelector('[data-page-number="1"] .endOfContent')),
        "官方 TextLayerBuilder 的选区边界没挂上",
      ).toBe(true);
      await shot(page, "selection-single.png");
      expect(single.text).not.toBe("");
      assertInsidePage(single, "单栏");

      await translateWholePaper(page);
      await page.evaluate(() =>
        document.querySelector('[data-testid="reader-scroll"]')?.scrollTo({ top: 0 }),
      );
      await page.waitForTimeout(600);
      const sideBySide = await selectOriginal(page);
      expect(
        await page.evaluate(() => !!document.querySelector('[data-page-number="1"] .endOfContent')),
        "并排模式下选区边界丢了",
      ).toBe(true);
      await shot(page, "selection-side-by-side.png");
      expect(sideBySide.text).not.toBe("");
      assertInsidePage(sideBySide, "并排");

      await page.locator('[data-testid="translate-original-toggle"]').click();
      await page.waitForTimeout(600);
      await page.locator('[data-testid="translate-original-toggle"]').click();
      await waitFor(
        page,
        "展开后的文本层",
        () => !!document.querySelector('[data-page-number="1"] .textLayer span'),
      );
      await page.waitForTimeout(600);
      const expanded = await selectOriginal(page);
      expect(
        await page.evaluate(() => !!document.querySelector('[data-page-number="1"] .endOfContent')),
        "收起再展开后选区边界丢了",
      ).toBe(true);
      await shot(page, "selection-expanded.png");
      expect(expanded.text).not.toBe("");
      assertInsidePage(expanded, "收起再展开");
    } finally {
      await context.close();
    }
  });
});

interface SelectionReading {
  text: string;
  page: { left: number; right: number; top: number; bottom: number };
  rects: Array<{ left: number; right: number; top: number; bottom: number }>;
}

async function selectOriginal(page: Page): Promise<SelectionReading> {
  return page.evaluate(() => {
    const layer = document.querySelector<HTMLElement>('[data-page-number="1"] .textLayer');
    if (!layer) throw new Error("找不到第 1 页文本层");
    const spans = [...layer.querySelectorAll("span")].filter(
      (span) => span.children.length === 0 && (span.textContent ?? "").trim() !== "",
    );
    if (spans.length < 19) throw new Error("第 1 页文本层片段不够");
    const selection = document.getSelection();
    if (!selection) throw new Error("浏览器没有 Selection");
    const first = spans[0].firstChild;
    const last = spans[18].firstChild;
    if (!first || !last) throw new Error("文本片段里没有文字节点");
    const range = document.createRange();
    range.setStart(first, 0);
    range.setEnd(last, last.textContent?.length ?? 0);
    selection.removeAllRanges();
    selection.addRange(range);
    const pageElement = layer.closest<HTMLElement>(".page-placeholder");
    if (!pageElement) throw new Error("找不到第 1 页页面容器");
    const pageBox = pageElement.getBoundingClientRect();
    const rects = range ? [...range.getClientRects()].filter((rect) => rect.width > 0.5) : [];
    return {
      text: selection.toString(),
      page: {
        left: pageBox.left,
        right: pageBox.right,
        top: pageBox.top,
        bottom: pageBox.bottom,
      },
      rects: rects.map((rect) => ({
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
      })),
    };
  });
}

function assertInsidePage(reading: SelectionReading, mode: string) {
  expect(reading.rects.length, `${mode}：选区跨了不止一行`).toBeGreaterThan(1);
  for (const rect of reading.rects) {
    expect(
      rect.right - reading.page.right,
      `${mode}：选区右边越出 ${rect.right - reading.page.right}px`,
    ).toBeLessThanOrEqual(0.5);
    expect(
      reading.page.left - rect.left,
      `${mode}：选区左边越出 ${reading.page.left - rect.left}px`,
    ).toBeLessThanOrEqual(0.5);
    expect(
      rect.bottom - reading.page.bottom,
      `${mode}：选区下边越出 ${rect.bottom - reading.page.bottom}px`,
    ).toBeLessThanOrEqual(0.5);
    expect(
      reading.page.top - rect.top,
      `${mode}：选区上边越出 ${reading.page.top - rect.top}px`,
    ).toBeLessThanOrEqual(0.5);
  }
}
