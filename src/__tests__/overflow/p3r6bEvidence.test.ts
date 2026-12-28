// @vitest-environment node
/**
 * R6-B 验收取证（owner v0.2.0 复验意见 1/3/4/5/8/9）：D1–D4 的实际界面各截一张、
 * 读数落一份 JSON。只在设了 OVERFLOW_OUT_DIR 时跑；假后端、仓库里的真实 PDF 样本，
 * 不联网、不碰真实库。D5 的截断对比另由 p3r6b-d5-truncation-*.json 承担。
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

/** 读数汇总（写成 p3r6b-readings.json）。 */
const readings: Record<string, unknown> = {};

/** 在译文块里选中文字并右键；块可以指定（取证挑锚得到原文的那一块）。 */
async function selectTranslatedAndRightClick(
  page: Page,
  at: "block-start" | "pane-right-edge",
  blockIndex = 0,
): Promise<void> {
  await page.evaluate(
    ({ where, index }) => {
      const block = document.querySelectorAll<HTMLElement>(".translate-block")[index];
      if (!block) throw new Error("没有译文块");
      const selection = document.getSelection();
      if (!selection) throw new Error("没有选区");
      const range = document.createRange();
      range.selectNodeContents(block);
      selection.removeAllRanges();
      selection.addRange(range);
      const rect = block.getBoundingClientRect();
      const x = where === "pane-right-edge" ? window.innerWidth - 30 : rect.left + 30;
      const y = rect.top + rect.height / 2;
      // 事件发给块自己（听着的是译文栏）：点位上若压着翻译卡之类的浮层，elementFromPoint
      // 会拿到栏外的元素，事件就到不了译文栏的监听。
      block.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }),
      );
    },
    { where: at, index: blockIndex },
  );
  await waitFor(
    page,
    "选区菜单",
    () => !!document.querySelector('[data-testid="selection-context-menu"]'),
  );
}

/** 两栏各自的滚动进度（0–1）。 */
async function paneProgress(page: Page) {
  return page.evaluate(() => {
    const read = (sel: string) => {
      const el = document.querySelector<HTMLElement>(sel);
      if (!el) return null;
      const max = el.scrollHeight - el.clientHeight;
      return { top: Math.round(el.scrollTop), max, ratio: max <= 0 ? 0 : el.scrollTop / max };
    };
    return {
      left: read('[data-testid="reader-scroll"]'),
      right: read('[data-testid="translate-pane"]'),
    };
  });
}

describe.skipIf(browser === null)("R6-B 取证", () => {
  let vite: Awaited<ReturnType<typeof startVite>> | null = null;

  beforeAll(async () => {
    vite = await startVite();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await vite?.server.close();
    if (OUT_DIR) {
      await writeFile(path.join(OUT_DIR, "p3r6b-readings.json"), JSON.stringify(readings, null, 2));
    }
  });

  it("D1 双向滚动 + D4 开关两态", { timeout: 180_000 }, async () => {
    if (!browser || !vite) throw new Error("运行环境没起来");
    const { context, page } = await openApp(browser, vite.base, "fake", fakeInitScript("dark"));
    try {
      await setTheme(page, "dark");
      await openPaper(page, 0, "RotatE");
      await translateWholePaper(page);

      // D1：左栏滚到 40% → 右栏跟。
      await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>('[data-testid="reader-scroll"]')!;
        el.scrollTop = (el.scrollHeight - el.clientHeight) * 0.4;
      });
      await page.waitForTimeout(500);
      const afterLeft = await paneProgress(page);
      await shot(page, "p3r6b-d1-left-drives.png");

      // D1：右栏滚到 75% → 左栏跟（owner 意见 1：原来这一向不动）。
      await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>('[data-testid="translate-pane"]')!;
        el.scrollTop = (el.scrollHeight - el.clientHeight) * 0.75;
      });
      await page.waitForTimeout(500);
      const afterRight = await paneProgress(page);
      await shot(page, "p3r6b-d1-right-drives.png");
      readings.d1 = { afterLeftScroll: afterLeft, afterRightScroll: afterRight };
      expect(afterLeft.left!.ratio).toBeGreaterThan(0.3);
      expect(afterLeft.right!.ratio).toBeGreaterThan(0.3);
      expect(afterRight.right!.ratio).toBeGreaterThan(0.6);
      expect(afterRight.left!.ratio).toBeGreaterThan(0.6);

      // D4：开关两态（关 = 灰框空框）。
      await page.evaluate(() =>
        document.querySelector('[data-testid="reader-scroll"]')?.scrollTo({ top: 0 }),
      );
      await page.waitForTimeout(400);
      await shot(page, "p3r6b-d4-toggle-off.png");
      await page.locator('[data-testid="translate-tables-toggle"]').click();
      await page.waitForTimeout(500);
      await shot(page, "p3r6b-d4-toggle-on.png");
      readings.d4 = await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>('[data-testid="translate-tables-toggle"]');
        return { className: el?.className ?? "", checked: el?.getAttribute("aria-checked") };
      });
      await page.locator('[data-testid="translate-tables-toggle"]').click();
      await page.waitForTimeout(300);
    } finally {
      await context.close();
    }
  });

  it("D2 菜单层级与贴边 + D3 译文侧注释 / 底色", { timeout: 180_000 }, async () => {
    if (!browser || !vite) throw new Error("运行环境没起来");
    const { context, page } = await openApp(browser, vite.base, "fake", fakeInitScript("dark"));
    try {
      await setTheme(page, "dark");
      await openPaper(page, 0, "RotatE");
      await translateWholePaper(page);
      await page.evaluate(() =>
        document.querySelector('[data-testid="reader-scroll"]')?.scrollTo({ top: 0 }),
      );
      await page.waitForTimeout(500);

      // D2：译文栏右缘右键——完整四项菜单收进视口、盖在一切浮层上面。
      // 块挑锚得到原文的（第一个块是标题拼行，宽松匹配对不上时往后挑）。
      let mappedIndex = 0;
      for (let i = 0; i < 8; i += 1) {
        await selectTranslatedAndRightClick(page, "block-start", i);
        const items = await page.evaluate(() =>
          [...document.querySelectorAll('[data-testid="selection-context-menu"] .ctx-item')].map(
            (el) => el.textContent?.trim(),
          ),
        );
        await page.keyboard.press("Escape");
        if (items.length === 4) {
          mappedIndex = i;
          break;
        }
      }
      await selectTranslatedAndRightClick(page, "pane-right-edge", mappedIndex);
      await page.waitForTimeout(300);
      const menuState = await page.evaluate(() => {
        const menu = document.querySelector<HTMLElement>('[data-testid="selection-context-menu"]')!;
        const rect = menu.getBoundingClientRect();
        const inside =
          rect.left >= 0 &&
          rect.right <= window.innerWidth &&
          rect.top >= 0 &&
          rect.bottom <= window.innerHeight;
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + 12);
        const describe = (el: Element | null): string => {
          if (!el) return "(none)";
          const chain: string[] = [];
          for (
            let node: Element | null = el;
            node && node !== document.body;
            node = node.parentElement
          ) {
            const style = getComputedStyle(node);
            chain.push(
              `${node.tagName.toLowerCase()}.${typeof node.className === "string" ? node.className.split(/\s+/)[0] : ""}(z=${style.zIndex},pos=${style.position})`,
            );
          }
          return chain.join(" < ");
        };
        return {
          items: [...menu.querySelectorAll(".ctx-item")].map((el) => el.textContent?.trim()),
          insideViewport: inside,
          topElementIsMenu: !!hit && menu.contains(hit),
          hitChain: describe(hit),
        };
      });
      readings.d2 = menuState;
      await shot(page, "p3r6b-d2-menu-edge.png");
      expect(menuState.items).toEqual(["问 AI", "复制", "添加备注", "添加底色"]);
      expect(menuState.insideViewport).toBe(true);
      expect(menuState.topElementIsMenu).toBe(true);
      await page.keyboard.press("Escape");

      // D2：开着划线翻译卡时右键译文——菜单要在卡（z 110）上面。
      await page.evaluate(() => {
        const layer = document.querySelector<HTMLElement>('[data-testid="pdf-page-1"] .textLayer');
        const span = layer?.querySelector<HTMLElement>("span");
        if (!span?.firstChild) throw new Error("没有原文可选");
        const selection = document.getSelection();
        const range = document.createRange();
        range.setStart(span.firstChild, 0);
        range.setEnd(span.firstChild, Math.min(30, span.firstChild.textContent?.length ?? 0));
        selection?.removeAllRanges();
        selection?.addRange(range);
        const rect = span.getBoundingClientRect();
        const target = document.elementFromPoint(rect.left + 10, rect.top + 4) ?? span;
        target.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: rect.left + 10,
            clientY: rect.top + 4,
          }),
        );
      });
      await waitFor(
        page,
        "原文菜单",
        () => !!document.querySelector('[data-testid="selection-context-menu"]'),
      );
      await page.locator('[data-testid="ctx-translate"]').click();
      await waitFor(
        page,
        "翻译卡",
        () => !!document.querySelector('[data-testid="translate-overlay"]'),
      );
      await selectTranslatedAndRightClick(page, "block-start", mappedIndex);
      await page.waitForTimeout(300);
      readings.d2overCard = await page.evaluate(() => {
        const menu = document.querySelector<HTMLElement>('[data-testid="selection-context-menu"]')!;
        const rect = menu.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + 12);
        return { topElementIsMenu: !!hit && menu.contains(hit), hit: hit?.className ?? "" };
      });
      await shot(page, "p3r6b-d2-menu-over-card.png");
      expect(readings.d2overCard).toMatchObject({ topElementIsMenu: true });
      await page.keyboard.press("Escape");

      // D3：译文上加备注——浮层在译文栏里，存的是原文锚。
      await selectTranslatedAndRightClick(page, "block-start", mappedIndex);
      await page.locator('[data-testid="ctx-note"]').click();
      await waitFor(
        page,
        "备注浮层",
        () =>
          !!document.querySelector('[data-testid="translate-pane"] [data-testid="note-input-pop"]'),
      );
      await shot(page, "p3r6b-d3-note-editor-in-pane.png");
      await page
        .locator('[data-testid="translate-pane"] [data-testid="note-text"]')
        .fill("译文侧加的备注：这一段的方法要再读一遍。");
      await page.locator('[data-testid="translate-pane"] [data-testid="note-save"]').click();
      await waitFor(
        page,
        "备注角标",
        () => !!document.querySelector('[data-testid^="translate-note-"]'),
      );
      await page.waitForTimeout(400);
      readings.d3note = await page.evaluate(() => ({
        originalPainted: document.querySelectorAll('[data-testid="pdf-page-1"] .textLayer .note-hl')
          .length,
        translatedBadges: document.querySelectorAll('[data-testid^="translate-note-"]').length,
        flagOnOriginal: document.querySelectorAll('[data-testid^="note-flag-"]').length,
      }));
      await shot(page, "p3r6b-d3-note-landed.png");

      // D3：译文上加底色——原文着色、译文块淡染。
      await selectTranslatedAndRightClick(page, "block-start", mappedIndex);
      await page.locator('[data-testid="ctx-color"]').click();
      await page.locator('[data-testid="hl-yellow"]').click();
      await waitFor(
        page,
        "原文着色",
        () =>
          document.querySelectorAll('[data-testid="pdf-page-1"] .textLayer .hl-yellow').length > 0,
      );
      await page.waitForTimeout(400);
      readings.d3highlight = await page.evaluate(() => ({
        originalPainted: document.querySelectorAll(
          '[data-testid="pdf-page-1"] .textLayer .hl-yellow',
        ).length,
        tintedBlocks: document.querySelectorAll(".translate-block.tint-yellow").length,
      }));
      await shot(page, "p3r6b-d3-highlight-landed.png");
      expect(readings.d3highlight).toMatchObject({
        originalPainted: expect.any(Number),
        tintedBlocks: 1,
      });
    } finally {
      await context.close();
    }
  });
});
