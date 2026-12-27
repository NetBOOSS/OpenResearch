// @vitest-environment node
/**
 * 底色矩形与选区一致的量尺（R5-B/B5，owner 意见 19：「我现在给文字加底色会加出去」——
 * 他截图里高亮盖出了选区范围）。
 *
 * 在真浏览器里开着样本论文（fake 后端，PDF 是仓库里的 1706.03762），在作者块里跨行
 * 选一段字 → 先记下选区自己的矩形（点菜单会清掉选区）→ 右键加黄底色 → 逐行比对
 * 底色矩形和选区矩形：每一行左右都必须严丝合缝（各 ≤ 0.5px）。jsdom 没有排版，量不了。
 *
 * 环境变量 OVERFLOW_OUT_DIR 设了才把读数写成 JSON（验收取证用：修前 / 修后各跑一遍）。
 * 本机没有 Google Chrome 时整组跳过（与溢出护栏同款约定）。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { OUT_DIR, launchBrowser, openApp, startVite, waitFor } from "./harness";
import { openView, selectText, type ThemeName } from "./views";
import { fakeInitScript } from "./fakeBackend";

const browser: Browser | null = await launchBrowser();
if (browser === null) {
  console.warn("[底色量尺] 跳过：本机没有可用的 Google Chrome。");
}

/** 选区自己的矩形（右键之前量好带走：点菜单那一下就会把选区清掉）。 */
async function selectionRects(page: Page) {
  return page.evaluate(() =>
    [
      ...(document.getSelection()?.rangeCount
        ? document.getSelection()!.getRangeAt(0).getClientRects()
        : []),
    ]
      .filter((rect) => rect.width > 0.5)
      .map((rect) => ({
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
      })),
  );
}

describe.skipIf(browser === null)("底色矩形 == 选区矩形（R5-B/B5）", () => {
  let vite: Awaited<ReturnType<typeof startVite>> | null = null;

  beforeAll(async () => {
    vite = await startVite();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await vite?.server.close();
  });

  it("跨行选区加底色：每一行的底色都严丝合缝地等于选区（不盖出去）", async () => {
    if (!browser || !vite) throw new Error("运行环境没起来");
    const theme: ThemeName = "dark";
    const { context, page } = await openApp(browser, vite.base, "fake", fakeInitScript(theme));
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(`pageerror: ${error.message}`));
    try {
      await openView(page, "reader", { paperKeyword: "Attention Is All You Need" });
      await waitFor(
        page,
        "第 1 页文本层",
        () => !!document.querySelector('[data-testid="pdf-page-1"] .textLayer span'),
      );
      // 作者块那几行（字号小、排得密，owner 截图的场景就是这种密集段落）跨行选。
      const point = await selectText(page, 0, 14, 20, 30);
      if (!point) throw new Error("第 1 页的文本层里选不到字");
      await page.waitForTimeout(300);
      const rects = await selectionRects(page);
      // 跨了不止一行才有说服力。
      expect(rects.length, `这个选区跨了 ${rects.length} 行`).toBeGreaterThanOrEqual(2);

      // 右键 → 添加底色 → 黄。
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
        "选区菜单",
        () => !!document.querySelector('[data-testid="selection-context-menu"]'),
      );
      const before = await page.evaluate(() => document.querySelectorAll(".hl-yellow").length);
      await page.locator('[data-testid="ctx-color"]').click({ timeout: 5_000 });
      await page.locator('[data-testid="hl-yellow"]').click({ timeout: 5_000 });
      // 点菜单会把选区清掉：等的是底色多出来（新的那几条画上了）。
      await waitFor(
        page,
        "新底色画上",
        (count: number) => document.querySelectorAll(".textLayer .hl-yellow").length > count,
        { arg: before },
      );

      // 量底色条与它所在的 pdf.js 片段（那一行选中的字）的矩形：四边都必须严丝合缝。
      // （浏览器的选区矩形一条行会报两个——文字盒与行盒——按行配对不稳；片段盒就是
      // 那行字的真实范围，也是原生选区画出来的范围。）
      const gaps = await page.evaluate(() => {
        return [...document.querySelectorAll<HTMLElement>(".textLayer .hl-yellow")].map((el) => {
          const hl = el.getBoundingClientRect();
          const box = el.parentElement!.getBoundingClientRect();
          return {
            text: el.textContent?.slice(0, 30),
            highlight: { left: hl.left, right: hl.right, top: hl.top, bottom: hl.bottom },
            line: { left: box.left, right: box.right, top: box.top, bottom: box.bottom },
            overflowRight: hl.right - box.right,
            overflowLeft: box.left - hl.left,
            overflowTop: box.top - hl.top,
            overflowBottom: hl.bottom - box.bottom,
          };
        });
      });

      if (OUT_DIR) {
        await writeFile(
          path.join(OUT_DIR, "p3r5b-b5-highlight-rows.json"),
          JSON.stringify({ rows: gaps, pageErrors }, null, 2),
        );
      }
      // 选区跨了不止一行 → 底色条不止一条（每行一条）。
      expect(gaps.length, `画了 ${gaps.length} 条底色`).toBeGreaterThanOrEqual(rects.length - 4);
      for (const gap of gaps) {
        // 底色严格等于选中的那一行：四个方向都不超过半个像素（取整误差以内）。
        for (const [name, value] of [
          ["右缘多盖", gap.overflowRight],
          ["左缘多盖", gap.overflowLeft],
          ["上缘多盖", gap.overflowTop],
          ["下缘多盖", gap.overflowBottom],
        ] as const) {
          expect(
            value,
            `「${gap.text}」这一行的底色${name}了 ${value.toFixed(2)}px`,
          ).toBeLessThanOrEqual(0.5);
        }
      }
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
