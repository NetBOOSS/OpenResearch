// @vitest-environment node
/**
 * R5-B 验收取证（owner 意见 3/4/6/7/19/20）：把六项改造的实际界面各截一张、读数落一份 JSON。
 * 只在设了 OVERFLOW_OUT_DIR 时跑（平时门禁不跑取证）；假后端、仓库里的真实 PDF 样本，
 * 不联网、不碰真实库。B2 的「修前修后」全文对照另由夹具单测与 assets 里的文本证据承担。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { OUT_DIR, launchBrowser, openApp, shot, startVite, waitFor } from "./harness";
import { openPaper, setTheme, translateWholePaper } from "./views";
import { fakeInitScript } from "./fakeBackend";

const RUN = OUT_DIR !== "";
const browser: Browser | null = RUN ? await launchBrowser() : null;

/** 读数汇总（写成 p3r5b-readings.json）。 */
const readings: Record<string, unknown> = {};

describe.skipIf(browser === null)("R5-B 取证", () => {
  let vite: Awaited<ReturnType<typeof startVite>> | null = null;

  beforeAll(async () => {
    vite = await startVite();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await vite?.server.close();
    if (OUT_DIR) {
      await writeFile(path.join(OUT_DIR, "p3r5b-readings.json"), JSON.stringify(readings, null, 2));
    }
  });

  async function openRgcn(page: Page, theme: "dark" | "light") {
    await setTheme(page, theme);
    await openPaper(page, 0, "RotatE");
    await translateWholePaper(page);
  }

  it(
    "B1 并排双栏（深浅各一张）+ B6 原文右键菜单无浮条 + B3 译文选字与右键",
    { timeout: 180_000 },
    async () => {
      if (!browser || !vite) throw new Error("运行环境没起来");
      const { context, page } = await openApp(browser, vite.base, "fake", fakeInitScript("dark"));
      try {
        await openRgcn(page, "dark");
        await page.evaluate(() =>
          document.querySelector('[data-testid="reader-scroll"]')?.scrollTo({ top: 0 }),
        );
        await page.waitForTimeout(600);
        // B1：左原文右译文并排（R-GCN 第 1 页，双栏论文）。
        await shot(page, "p3r5b-b1-side-by-side-dark.png");
        const panes = await page.evaluate(() => ({
          left: !!document.querySelector('[data-testid="reader-scroll"]'),
          right: !!document.querySelector('[data-testid="translate-pane"]'),
          divider: !!document.querySelector('[data-testid="translate-pane-divider"]'),
          leftLayer: document.querySelectorAll(
            '[data-testid="reader-scroll"] [data-testid^="translate-layer-"]',
          ).length,
          rightBlocks: document.querySelectorAll('[data-testid="translate-pane"] .translate-block')
            .length,
        }));
        readings.b1 = panes;

        await setTheme(page, "light");
        await shot(page, "p3r5b-b1-side-by-side-light.png");

        // B6：原文里跨行选字 → 右键：只有菜单，没有浮条。
        await selectOriginal(page);
        const menuItems = await page.evaluate(() =>
          [...document.querySelectorAll('[data-testid="selection-context-menu"] .ctx-item')].map(
            (item) => item.textContent?.trim(),
          ),
        );
        readings.b6 = {
          menuItems,
          floatbar: await page.evaluate(
            () => !!document.querySelector('[data-testid="selection-toolbar"]'),
          ),
        };
        await shot(page, "p3r5b-b6-menu-no-floatbar.png");
        await page.keyboard.press("Escape");

        // B3：译文块里选字 → 右键只有「问 AI / 复制」。
        const translated = await selectTranslated(page);
        readings.b3 = {
          translatedSelected: translated,
          menuItems: await page.evaluate(() =>
            [...document.querySelectorAll('[data-testid="selection-context-menu"] .ctx-item')].map(
              (item) => item.textContent?.trim(),
            ),
          ),
        };
        await shot(page, "p3r5b-b3-translated-select.png");
        expect(String((readings.b3 as { translatedSelected: string }).translatedSelected)).not.toBe(
          "",
        );
      } finally {
        await context.close();
      }
    },
  );

  it("B2 表格不译对照（开关前后各一张）", { timeout: 180_000 }, async () => {
    if (!browser || !vite) throw new Error("运行环境没起来");
    const { context, page } = await openApp(browser, vite.base, "fake", fakeInitScript("dark"));
    try {
      await openRgcn(page, "dark");
      // RotatE 第 5 页有数据表（Family/Wikidata/YAGO 那些数字行）：滚过去等文本层排出来。
      const tablePage = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="pdf-page-5"]');
        el?.scrollIntoView({ block: "start" });
        return el ? 5 : null;
      });
      if (tablePage !== null) {
        await waitFor(
          page,
          "第 5 页文本层",
          () =>
            (document.querySelector('[data-testid="pdf-page-5"] .textLayer span') ?? null) !== null,
          { timeout: 15_000 },
        );
      }
      await page.waitForTimeout(800);
      await shot(page, "p3r5b-b2-tables-off.png");
      const before = await countTableBlocks(page);

      // 打开「包含表格」：表格行也出块。
      await page.locator('[data-testid="translate-tables-toggle"]').click();
      await waitFor(
        page,
        "表格块出现",
        (beforeCount: number) => {
          const blocks = document.querySelectorAll(
            '[data-testid="translate-layer-5"] .translate-block',
          ).length;
          return blocks > beforeCount;
        },
        { arg: before, timeout: 10_000 },
      ).catch(() => undefined);
      await page.waitForTimeout(600);
      await shot(page, "p3r5b-b2-tables-on.png");
      const after = await countTableBlocks(page);
      readings.b2 = { tablePage, blocksWithTablesOff: before, blocksWithTablesOn: after };
      expect(after).toBeGreaterThan(before);
    } finally {
      await context.close();
    }
  });

  it("B5 跨行选区加底色（修后状态）", { timeout: 120_000 }, async () => {
    if (!browser || !vite) throw new Error("运行环境没起来");
    const { context, page } = await openApp(browser, vite.base, "fake", fakeInitScript("dark"));
    try {
      await setTheme(page, "dark");
      await openPaper(page, 0, "Attention Is All You Need");
      await waitFor(
        page,
        "文本层",
        () => !!document.querySelector('[data-testid="pdf-page-1"] .textLayer span'),
      );
      const point = await selectLeafSpans(page, 14, 20, 30);
      if (!point) throw new Error("选不到字");
      await page.waitForTimeout(300);
      await page.evaluate(({ x, y }) => {
        const target = document.elementFromPoint(x, y);
        target?.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y,
          }),
        );
      }, point);
      await waitFor(
        page,
        "菜单",
        () => !!document.querySelector('[data-testid="selection-context-menu"]'),
      );
      await page.locator('[data-testid="ctx-color"]').click();
      await page.locator('[data-testid="hl-yellow"]').click();
      await waitFor(
        page,
        "底色",
        () => document.querySelectorAll(".textLayer .hl-yellow").length > 0,
      );
      await page.waitForTimeout(300);
      await shot(page, "p3r5b-b5-highlight.png");
      readings.b5 = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>(".textLayer .hl-yellow")].map((el) => {
          const hl = el.getBoundingClientRect();
          const box = el.parentElement!.getBoundingClientRect();
          const round = (v: number) => Math.round(v * 100) / 100;
          return {
            text: el.textContent?.slice(0, 24),
            overflow: {
              top: round(box.top - hl.top),
              bottom: round(hl.bottom - box.bottom),
              left: round(box.left - hl.left),
              right: round(hl.right - box.right),
            },
          };
        }),
      );
    } finally {
      await context.close();
    }
  });
});

/** 在原文第 1 个渲染页的文本层里跨行选一段（叶子 span from..to）。 */
async function selectOriginal(page: Page): Promise<void> {
  const point = await selectLeafSpans(page, 14, 20, 30, 0);
  if (!point) throw new Error("原文里选不到字");
  await page.waitForTimeout(200);
  await page.evaluate(({ x, y }) => {
    const target = document.elementFromPoint(x, y);
    target?.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }),
    );
  }, point);
  await waitFor(
    page,
    "菜单",
    () => !!document.querySelector('[data-testid="selection-context-menu"]'),
  );
}

/** 在译文块里选一段并右键，返回选中的文字。 */
async function selectTranslated(page: Page): Promise<string> {
  return page.evaluate(() => {
    const block = document.querySelector<HTMLElement>(".translate-block");
    if (!block || !block.firstChild) return "";
    const selection = document.getSelection();
    if (!selection) return "";
    const range = document.createRange();
    range.selectNodeContents(block);
    selection.removeAllRanges();
    selection.addRange(range);
    const rect = range.getBoundingClientRect();
    const target = document.elementFromPoint(rect.left + 8, rect.top + rect.height / 2);
    target?.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: rect.left + 8,
        clientY: rect.top + rect.height / 2,
      }),
    );
    return selection.toString().slice(0, 40);
  });
}

/** 第 4 页里的译文块数量（排版保真层上带 data-block 的，按页数）。 */
async function countTableBlocks(page: Page): Promise<number> {
  return page.evaluate(
    () => document.querySelectorAll('[data-testid="translate-layer-5"] .translate-block').length,
  );
}

/** 在第 pageIndex 个已渲染页的文本层里，从第 from 个有字的叶子 span 选到第 to 个。 */
async function selectLeafSpans(
  page: Page,
  from: number,
  to: number,
  tail: number,
  pageIndex = 0,
): Promise<{ x: number; y: number } | null> {
  return page.evaluate(
    ({ pageIndex, from, to, tail }) => {
      const pages = [
        ...document.querySelectorAll('[data-testid^="pdf-page-"][data-rendered="true"]'),
      ];
      const layer = pages[pageIndex]?.querySelector(".textLayer");
      if (!layer) return null;
      const spans = [...layer.querySelectorAll("span")].filter(
        (span) => span.children.length === 0 && (span.textContent ?? "").trim() !== "",
      );
      if (spans.length <= to) return null;
      const range = document.createRange();
      const head = spans[from].firstChild;
      const last = spans[to].firstChild;
      if (!head || !last) return null;
      range.setStart(head, 0);
      range.setEnd(last, Math.min(tail, last.textContent?.length ?? 0));
      const selection = document.getSelection();
      if (!selection) return null;
      selection.removeAllRanges();
      selection.addRange(range);
      const rect = range.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    },
    { pageIndex, from, to, tail },
  );
}
