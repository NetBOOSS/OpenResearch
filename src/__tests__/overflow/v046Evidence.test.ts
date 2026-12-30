// @vitest-environment node
/**
 * v0.4.6 第 2 轮取证的逐条读数（开发自查；不是门禁）：
 * - #2 科研助手头部：三档容器查询（400 / 340 / 300 / 240）、标题单行高度、按钮 28×28、
 *   tooltip / aria-label、空闲态没有「就绪」、「更多」里收进去的项、权限菜单从紧凑钮打开。
 * - #5 文献夹 / 文献原位重命名：行高前后一致（±0）、输入框在行内、没有叉号、预填全选、
 *   Esc 还原、右键菜单 / F2 / 双击三个入口、空名 toast + 红框、输入法组字 Enter 不提交。
 *
 * 跑法（设了 OVERFLOW_OUT_DIR 才存图；默认 Chrome，OVERFLOW_BROWSER=webkit 换引擎）：
 *   OVERFLOW_OUT_DIR=/tmp/v046 npx vitest run src/__tests__/overflow/v046Evidence.test.ts
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { launchBrowser, openApp, OUT_DIR, startVite } from "./harness";
import { fakeInitScript } from "./fakeBackend";
import { goHome, openPaper } from "./views";

const OUT: Record<string, unknown> = {};
/** 设了 OVERFLOW_OUT_DIR 才跑（与 P5UX2 取证同一个约定；平时门禁跳过）。 */
const RUN = OUT_DIR !== "";

function record(key: string, value: unknown): void {
  OUT[key] = value;
}

/** 把右栏硬设成某一档宽度（store 夹在 260–560，<260 那一档只能这样量）。 */
async function setDockWidth(page: import("playwright-core").Page, width: number): Promise<void> {
  await page.evaluate((value) => {
    const dock = document.querySelector('[data-testid="tool-dock"]') as HTMLElement | null;
    if (dock) {
      dock.style.setProperty("width", `${value}px`, "important");
      dock.style.setProperty("flex", `0 0 ${value}px`, "important");
    }
  }, width);
  await page.waitForTimeout(300);
}

describe.skipIf(!RUN)("v0.4.6 #2 / #5 逐条证据", () => {
  it("科研助手头部三档 + 原位重命名", async () => {
    const browser = await launchBrowser();
    if (!browser) {
      return;
    }
    const { server, base } = await startVite();
    const { page, context } = await openApp(browser, base, "fake", fakeInitScript("light"));
    try {
      await goHome(page);
      await openPaper(page, 0, "Attention");
      await page.waitForTimeout(600);

      // ---------- #2：三档头部 ----------
      const headerReadings: Array<Record<string, unknown>> = [];
      for (const dockWidth of [400, 340, 300, 240]) {
        await setDockWidth(page, dockWidth);
        const reading = await page.evaluate(() => {
          const head = document.querySelector(
            '[data-testid="active-provider"]',
          ) as HTMLElement | null;
          const title = document.querySelector(
            '[data-testid="agent-backend-label"] .assistant-title-full',
          ) as HTMLElement | null;
          const short = document.querySelector(
            '[data-testid="agent-backend-label"] .assistant-title-short',
          ) as HTMLElement | null;
          const rect = (element: Element | null) => {
            if (!element) {
              return null;
            }
            const box = element.getBoundingClientRect();
            return {
              w: Math.round(box.width * 10) / 10,
              h: Math.round(box.height * 10) / 10,
              top: Math.round(box.top * 10) / 10,
              left: Math.round(box.left * 10) / 10,
            };
          };
          const buttons = Array.from(head?.querySelectorAll("button") ?? []).map((button) => ({
            testid: button.getAttribute("data-testid") ?? "",
            rect: rect(button),
            display: getComputedStyle(button).display,
            title: button.getAttribute("title") ?? "",
            aria: button.getAttribute("aria-label") ?? "",
          }));
          return {
            head: rect(head),
            title: rect(title),
            titleVisible: title !== null && getComputedStyle(title).display !== "none",
            titleLines: title?.getClientRects().length ?? 0,
            visibleTitleLines:
              title !== null && getComputedStyle(title).display !== "none"
                ? title.getClientRects().length
                : (short?.getClientRects().length ?? 0),
            visibleTitleHeight:
              title !== null && getComputedStyle(title).display !== "none"
                ? Math.round(title.getBoundingClientRect().height * 10) / 10
                : short
                  ? Math.round(short.getBoundingClientRect().height * 10) / 10
                  : null,
            short: rect(short),
            shortVisible: short !== null && getComputedStyle(short).display !== "none",
            titleText: title?.textContent ?? "",
            shortText: short?.textContent ?? "",
            headText: head?.innerText ?? "",
            state:
              document.querySelector('[data-testid="agent-backend-state"]')?.textContent ?? null,
            buttons,
            modelLine: rect(document.querySelector('[data-testid="active-provider-model-line"]')),
          };
        });
        headerReadings.push({ dockWidth, ...reading });
        if (OUT_DIR) {
          await page.screenshot({ path: path.join(OUT_DIR, `v046-02-header-${dockWidth}.png`) });
        }
      }
      record("header", headerReadings);

      // 「更多」在 260–360 那一档收进「新对话」、<260 再收进「关闭」：读菜单项。
      const menuReadings: Array<Record<string, unknown>> = [];
      for (const dockWidth of [400, 340, 240]) {
        await setDockWidth(page, dockWidth);
        await page.locator('[data-testid="assistant-more-trigger"]').click();
        await page.waitForTimeout(200);
        const items = await page.evaluate(() =>
          Array.from(
            document.querySelectorAll('[data-testid^="assistant-more-"][role="menuitem"]'),
          ).map((element) => ({
            testid: element.getAttribute("data-testid"),
            text: element.textContent?.trim() ?? "",
            visible: getComputedStyle(element).display !== "none",
            disabled: (element as HTMLButtonElement).disabled,
          })),
        );
        menuReadings.push({ dockWidth, items });
        await page.keyboard.press("Escape");
        await page.waitForTimeout(120);
      }
      record("moreMenu", menuReadings);

      // 权限菜单从紧凑钮打开：四项 + 说明，选中的档带 aria-checked。
      await setDockWidth(page, 340);
      await page.locator('[data-testid="permission-menu-toggle"]').click();
      await page.waitForTimeout(200);
      record(
        "permission",
        await page.evaluate(() => ({
          options: document.querySelectorAll('[data-testid^="permission-option-"]').length,
          checked: document.querySelector('[aria-checked="true"]')?.getAttribute("data-testid"),
          caption: document.querySelector('[data-testid="permission-caption"]')?.textContent ?? "",
        })),
      );
      await page.keyboard.press("Escape");

      // ---------- #5：文献夹原位重命名 ----------
      const row = page.locator('[data-testid="collection-node-1"]');
      const rowBox = async () =>
        page.evaluate(() => {
          const element = document.querySelector(
            '[data-testid="collection-node-1"]',
          ) as HTMLElement | null;
          if (!element) {
            return null;
          }
          const box = element.getBoundingClientRect();
          return {
            h: Math.round(box.height * 100) / 100,
            top: Math.round(box.top * 100) / 100,
            bottom: Math.round(box.bottom * 100) / 100,
          };
        });
      const nameBox = async () =>
        page.evaluate(() => {
          const element = document.querySelector(
            '[data-testid="collection-node-1"] .node-name',
          ) as HTMLElement | null;
          if (!element) {
            return null;
          }
          const box = element.getBoundingClientRect();
          return {
            h: Math.round(box.height * 100) / 100,
            top: Math.round(box.top * 100) / 100,
            left: Math.round(box.left * 100) / 100,
          };
        });
      const before = { row: await rowBox(), name: await nameBox() };

      await row.locator(".node-name").dblclick();
      await page.waitForTimeout(200);
      const editing = await page.evaluate(() => {
        const rowElement = document.querySelector(
          '[data-testid="collection-node-1"]',
        ) as HTMLElement | null;
        const input = document.querySelector(
          '[data-testid="collection-rename-input-1"]',
        ) as HTMLInputElement | null;
        const box = input?.getBoundingClientRect();
        const rowRect = rowElement?.getBoundingClientRect();
        return {
          rowH: rowRect ? Math.round(rowRect.height * 100) / 100 : null,
          inputH: box ? Math.round(box.height * 100) / 100 : null,
          inputTopInRow: box && rowRect ? Math.round((box.top - rowRect.top) * 100) / 100 : null,
          inputInRow: input !== null && rowElement?.contains(input) === true,
          inputsInRow: rowElement?.querySelectorAll("input").length ?? 0,
          cancelExists:
            document.querySelector('[data-testid="collection-rename-input-1-cancel"]') !== null,
          selectionStart: input?.selectionStart ?? null,
          selectionEnd: input?.selectionEnd ?? null,
          value: input?.value ?? null,
        };
      });
      if (OUT_DIR) {
        await page.screenshot({ path: path.join(OUT_DIR, "v046-05-folder-edit.png") });
      }

      await page.keyboard.press("Escape");
      await page.waitForTimeout(150);
      const afterEsc = {
        row: await rowBox(),
        inputGone: (await page.locator('[data-testid="collection-rename-input-1"]').count()) === 0,
      };

      // F2
      await row.focus();
      await page.keyboard.press("F2");
      await page.waitForTimeout(150);
      const f2 = await page.locator('[data-testid="collection-rename-input-1"]').count();
      await page.keyboard.press("Escape");
      await page.waitForTimeout(100);

      // 右键菜单
      await row.locator(".node-name").click({ button: "right" });
      await page.waitForTimeout(200);
      const menu = await page.evaluate(() => ({
        exists: document.querySelector('[data-testid="collection-menu-1"]') !== null,
        items: Array.from(
          document.querySelectorAll('[data-testid^="collection-menu-1-"][role="menuitem"]'),
        ).map((element) => element.textContent?.trim() ?? ""),
      }));
      if (OUT_DIR) {
        await page.screenshot({ path: path.join(OUT_DIR, "v046-05-folder-menu.png") });
      }
      await page.locator('[data-testid="collection-menu-1-rename"]').click();
      await page.waitForTimeout(150);
      const fromMenu = await page.locator('[data-testid="collection-rename-input-1"]').count();

      // 空名：回车 → 红框 + toast，留在输入框；失焦 → 关掉还原
      await page.locator('[data-testid="collection-rename-input-1"]').fill("   ");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(200);
      const invalid = await page.evaluate(() => {
        const input = document.querySelector(
          '[data-testid="collection-rename-input-1"]',
        ) as HTMLInputElement | null;
        return {
          exists: input !== null,
          ariaInvalid: input?.getAttribute("aria-invalid") ?? null,
          value: input?.value ?? null,
          toast: document.querySelector('[data-testid="toast-host"]')?.textContent ?? "",
          actionsInRow:
            document.querySelector('[data-testid="collection-node-1"] .node-actions') !== null,
        };
      });
      if (OUT_DIR) {
        await page.screenshot({ path: path.join(OUT_DIR, "v046-05-folder-toast.png") });
      }
      await page.locator('[data-testid="collection-rename-input-1"]').blur();
      await page.waitForTimeout(150);
      const afterBlur = await page.locator('[data-testid="collection-rename-input-1"]').count();

      // 同名 / 非法字符：同样红框 + toast，不提交
      await row.locator(".node-name").dblclick();
      await page.waitForTimeout(150);
      await page
        .locator('[data-testid="collection-rename-input-1"]')
        .fill("图神经网络与 Transformer 在长序列建模中的效率对比研究");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(200);
      const duplicate = await page.evaluate(() => ({
        toast: document.querySelector('[data-testid="toast-host"]')?.textContent ?? "",
        ariaInvalid: document
          .querySelector('[data-testid="collection-rename-input-1"]')
          ?.getAttribute("aria-invalid"),
      }));
      await page.locator('[data-testid="collection-rename-input-1"]').fill("a/b");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(200);
      const illegal = await page.evaluate(() => ({
        toast: document.querySelector('[data-testid="toast-host"]')?.textContent ?? "",
        ariaInvalid: document
          .querySelector('[data-testid="collection-rename-input-1"]')
          ?.getAttribute("aria-invalid"),
      }));
      // 合法改名：Enter 提交（输入框关掉，接口发出去）
      await page.locator('[data-testid="collection-rename-input-1"]').fill("新研究方法");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(300);
      const committed = await page.evaluate(() => ({
        inputGone: document.querySelector('[data-testid="collection-rename-input-1"]') === null,
        renamed:
          (window as unknown as { __FAKE__?: { unknown?: string[] } }).__FAKE__?.unknown?.includes(
            "rename_collection",
          ) ?? false,
      }));

      // 输入法组字：composition 期间的 Enter 不提交
      await row.locator(".node-name").dblclick();
      await page.waitForTimeout(150);
      await page.locator('[data-testid="collection-rename-input-1"]').fill("中文目录");
      await page.evaluate(() => {
        const input = document.querySelector(
          '[data-testid="collection-rename-input-1"]',
        ) as HTMLInputElement | null;
        input?.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        input?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }),
        );
      });
      await page.waitForTimeout(150);
      const imeStillEditing = await page
        .locator('[data-testid="collection-rename-input-1"]')
        .count();
      await page.evaluate(() => {
        const input = document.querySelector(
          '[data-testid="collection-rename-input-1"]',
        ) as HTMLInputElement | null;
        input?.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      });
      await page.keyboard.press("Escape");
      await page.waitForTimeout(100);

      // 文献行：同一套交互
      await page.waitForTimeout(3000);
      const paperRow = page.locator('[data-testid="tree-paper-1"]').first();
      const paperBefore = await paperRow.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return { h: Math.round(box.height * 100) / 100 };
      });
      await paperRow.locator(".paper-name").dblclick();
      await page.waitForTimeout(200);
      const paperEditing = await page.evaluate(() => {
        const rowElement = document.querySelector(
          '[data-testid="tree-paper-1"]',
        ) as HTMLElement | null;
        const input = document.querySelector(
          '[data-testid="tree-paper-rename-input-1"]',
        ) as HTMLInputElement | null;
        return {
          rowH: rowElement
            ? Math.round(rowElement.getBoundingClientRect().height * 100) / 100
            : null,
          inputInRow: input !== null && rowElement?.contains(input) === true,
          cancelExists:
            document.querySelector('[data-testid="tree-paper-rename-input-1-cancel"]') !== null,
          value: input?.value ?? null,
          selectionEnd: input?.selectionEnd ?? null,
        };
      });
      if (OUT_DIR) {
        await page.screenshot({ path: path.join(OUT_DIR, "v046-05-paper-edit.png") });
      }
      await page.keyboard.press("Escape");
      await page.waitForTimeout(100);
      const paperAfter = await paperRow.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return { h: Math.round(box.height * 100) / 100 };
      });

      record("rename", {
        before,
        editing,
        afterEsc,
        f2,
        menu,
        fromMenu,
        invalid,
        afterBlur,
        duplicate,
        illegal,
        committed,
        imeStillEditing,
        paperBefore,
        paperEditing,
        paperAfter,
      });

      if (OUT_DIR) {
        writeFileSync(path.join(OUT_DIR, "v046-readings.json"), JSON.stringify(OUT, null, 2));
      }

      // ---------- 断言（逐条对应验收） ----------
      for (const reading of headerReadings) {
        expect(reading.titleVisible || reading.shortVisible).toBe(true);
        expect(reading.visibleTitleLines).toBe(1);
        expect(Number(reading.visibleTitleHeight ?? 999)).toBeLessThanOrEqual(20);
        expect(String(reading.headText)).not.toContain("就绪");
        expect(reading.state).toBeNull();
        for (const button of reading.buttons as Array<Record<string, unknown>>) {
          if (button.display === "none") {
            continue;
          }
          const rect = button.rect as { w?: number; h?: number } | null;
          expect(Number(rect?.w)).toBe(28);
          expect(Number(rect?.h)).toBe(28);
          expect(String(button.title)).not.toBe("");
          expect(String(button.aria)).not.toBe("");
        }
      }
      const at = (width: number) => headerReadings.find((r) => r.dockWidth === width)!;
      const buttonAt = (reading: Record<string, unknown>, testid: string) =>
        (reading.buttons as Array<Record<string, unknown>>).find((b) => b.testid === testid)!;
      expect(buttonAt(at(400), "assistant-new").display).toBe("flex");
      expect(buttonAt(at(340), "assistant-new").display).toBe("none");
      expect(buttonAt(at(340), "assistant-close").display).toBe("flex");
      expect(buttonAt(at(240), "assistant-close").display).toBe("none");
      expect(at(240).titleVisible).toBe(false);
      expect(at(240).shortVisible).toBe(true);
      expect(at(240).shortText).toBe("助手");

      expect(before.row?.h).toBe(editing.rowH);
      expect(editing.inputInRow).toBe(true);
      expect(editing.inputsInRow).toBe(1);
      expect(editing.cancelExists).toBe(false);
      expect(editing.selectionStart).toBe(0);
      expect(editing.selectionEnd).toBe("注意力机制".length);
      expect(afterEsc.row?.h).toBe(before.row?.h);
      expect(afterEsc.inputGone).toBe(true);
      expect(f2).toBe(1);
      expect(menu.exists).toBe(true);
      expect(menu.items).toContain("重命名");
      expect(fromMenu).toBe(1);
      expect(invalid.exists).toBe(true);
      expect(invalid.ariaInvalid).toBe("true");
      expect(invalid.value).toBe("注意力机制");
      expect(invalid.toast).toContain("名称不能为空");
      expect(afterBlur).toBe(0);
      expect(duplicate.toast).toContain("已有同名目录");
      expect(duplicate.ariaInvalid).toBe("true");
      expect(illegal.toast).toContain("名称不能包含");
      expect(illegal.ariaInvalid).toBe("true");
      expect(committed.inputGone).toBe(true);
      expect(committed.renamed).toBe(true);
      expect(imeStillEditing).toBe(1);
      expect(paperEditing.inputInRow).toBe(true);
      expect(paperEditing.cancelExists).toBe(false);
      expect(paperBefore.h).toBe(paperEditing.rowH);
      expect(paperAfter.h).toBe(paperBefore.h);
    } finally {
      await context.close();
      await browser.close();
      await server.close();
    }
  }, 180_000);
});
