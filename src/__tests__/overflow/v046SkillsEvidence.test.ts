// @vitest-environment node
/**
 * v0.4.6 验收修正 1 取证（开发自查；不是门禁）：AI 助手「技能」条不再截断。
 *
 * 修前：技能条单行横滚（flex-wrap: nowrap + 滚动条藏起），右栏 260 / 340 档的内容宽只有
 * 215 / 295px，五枚技能名合计约 400px——不管滚到哪，总有一枚在边上被切一半；滚动条又看不见，
 * 验收看到的就是「最后一项被截断」。修后：放不下就折行，每一枚整张可见；横滚只留兜底
 * （单片比栏还宽），滚到底整枚可见。
 *
 * 读数：
 * - 真目录五枚：右栏 260 / 340 / 470 / 560 × 1280×800（Tauri 窗口尺寸）+ 960×600 最小窗口 × 260：
   每枚片整张落在条的内容盒里、文字矩形落在片里、条不横滚（maxScroll = 0）；AI 面板其他区域
 *   （消息区、作用域行、输入区、发送钮）都在窗口里，溢出量尺 0 条。
 * - 兜底：目录里塞一枚 30 字的长名（单片比栏宽）→ 条出横滚，滚到底长名整枚可见，右侧留内边距。
 *
 * 跑法（设了 OVERFLOW_OUT_DIR 才跑、才存图；默认 Chrome，OVERFLOW_BROWSER=webkit 换引擎）：
 *   OVERFLOW_OUT_DIR=/tmp/v046 npx vitest run src/__tests__/overflow/v046SkillsEvidence.test.ts
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Page } from "playwright-core";
import { launchBrowser, openApp, OUT_DIR, startVite, waitFor } from "./harness";
import { fakeInitScript } from "./fakeBackend";
import { measureOverflow, formatFindings, type OverflowReport } from "./measure";
import { goHome, openPaper, selectToolboxTab } from "./views";

const OUT: Record<string, unknown> = {};
/** 设了 OVERFLOW_OUT_DIR 才跑（与 v046Evidence 同一个约定；平时门禁跳过）。 */
const RUN = OUT_DIR !== "";
const ENGINE = process.env.OVERFLOW_BROWSER === "webkit" ? "webkit" : "chrome";
/** 右栏四档：下限 260 / 默认 340 / 验收机上的 470 / 上限 560。 */
const DOCK_WIDTHS = [260, 340, 470, 560];
const WINDOW = { width: 1280, height: 800 };
const MIN_WINDOW = { width: 960, height: 600 };

/** 30 字的长名：单片约 350px，比 260 / 340 档的内容宽都宽——兜底横滚只在这种情况下出现。 */
const LONG_NAME = "这是一个特别长的技能名字，用来确认横向滚动到底时整枚都能看见不被截断";

interface Rect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

interface ChipReading {
  text: string;
  left: number;
  right: number;
  top: number;
  /** 整枚（含边框）落在条的内容盒里：左右都没被条切。 */
  insideRow: boolean;
  /** 文字矩形落在片里（片自己不截字）。 */
  textInsideChip: boolean;
}

interface RowReading {
  win: { w: number; h: number };
  dockWidth: number;
  row: {
    left: number;
    right: number;
    clientWidth: number;
    scrollWidth: number;
    maxScroll: number;
    scrollLeft: number;
    height: number;
    /** 片占了几行（按 top 去重）。 */
    lines: number;
    padLeft: number;
    padRight: number;
    flexWrap: string;
    scrollbarWidth: string;
    hScrollbar: number;
  };
  chips: ChipReading[];
  panel: {
    chatScrollHeight: number;
    scopeRow: Rect;
    composer: Rect;
    send: Rect;
    sendInsideWindow: boolean;
    composerInsideWindow: boolean;
  };
}

/** 整段送进页面跑：技能条与 AI 面板其他区域的读数。不引用模块里的其他东西。 */
function readSkillRow(): Omit<RowReading, "overflow"> {
  const round = (value: number) => Math.round(value * 10) / 10;
  const rect = (element: Element | null): Rect | null => {
    if (!element) {
      return null;
    }
    const box = element.getBoundingClientRect();
    return {
      top: round(box.top),
      bottom: round(box.bottom),
      left: round(box.left),
      right: round(box.right),
      width: round(box.width),
      height: round(box.height),
    };
  };
  const row = document.querySelector(
    '[data-testid="research-skill-launcher"]',
  ) as HTMLElement | null;
  if (!row) {
    throw new Error("没有技能条：researchSkills 没加载出来，或不在 AI 助手标签");
  }
  const style = getComputedStyle(row);
  const box = row.getBoundingClientRect();
  const padLeft = parseFloat(style.paddingLeft);
  const padRight = parseFloat(style.paddingRight);
  const chips = Array.from(row.querySelectorAll(".skill-chip")) as HTMLElement[];
  const chipReadings = chips.map((chip) => {
    const chipBox = chip.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(chip);
    const textBox = range.getBoundingClientRect();
    return {
      text: chip.textContent?.trim() ?? "",
      left: round(chipBox.left),
      right: round(chipBox.right),
      top: round(chipBox.top),
      insideRow:
        chipBox.left >= box.left + padLeft - 0.5 && chipBox.right <= box.right - padRight + 0.5,
      textInsideChip: textBox.left >= chipBox.left - 0.5 && textBox.right <= chipBox.right + 0.5,
    };
  });
  const chatScroll = document.querySelector('[data-testid="chat-scroll"]');
  const send = rect(document.querySelector('[data-testid="chat-send"], [data-testid="chat-stop"]'));
  const composer = rect(document.querySelector(".panel-composer"));
  const dock = document.querySelector('[data-testid="tool-dock"]');
  return {
    win: { w: window.innerWidth, h: window.innerHeight },
    dockWidth: dock ? round(dock.getBoundingClientRect().width) : 0,
    row: {
      left: round(box.left),
      right: round(box.right),
      clientWidth: row.clientWidth,
      scrollWidth: row.scrollWidth,
      maxScroll: row.scrollWidth - row.clientWidth,
      scrollLeft: round(row.scrollLeft),
      height: round(box.height),
      lines: new Set(chipReadings.map((chip) => chip.top)).size,
      padLeft,
      padRight,
      flexWrap: style.flexWrap,
      scrollbarWidth: style.scrollbarWidth,
      hScrollbar: row.offsetHeight - row.clientHeight,
    },
    chips: chipReadings,
    panel: {
      chatScrollHeight: chatScroll ? round(chatScroll.getBoundingClientRect().height) : 0,
      scopeRow: rect(document.querySelector(".scope-row")) as Rect,
      composer: composer as Rect,
      send: send as Rect,
      sendInsideWindow: send !== null && send.bottom <= window.innerHeight && send.top >= 0,
      composerInsideWindow:
        composer !== null && composer.bottom <= window.innerHeight && composer.top >= 0,
    },
  };
}

/** 把右栏硬设成某一档宽度（与 v046Evidence 同一做法；store 夹在 260–560）。 */
async function setDockWidth(page: Page, width: number): Promise<void> {
  await page.evaluate((value) => {
    const dock = document.querySelector('[data-testid="tool-dock"]') as HTMLElement | null;
    if (dock) {
      dock.style.setProperty("width", `${value}px`, "important");
      dock.style.setProperty("flex", `0 0 ${value}px`, "important");
    }
  }, width);
  await page.waitForTimeout(350);
}

/** 进到右栏 AI 助手标签、等技能条出来（首页工作台会话就有技能条，不用开文献）。 */
async function openAssistantWithSkills(page: Page): Promise<void> {
  await waitFor(
    page,
    "应用挂上",
    () => !!document.querySelector('[data-testid="tool-dock"], [data-testid="tool-dock-expand"]'),
  );
  await selectToolboxTab(page, "ai");
  await waitFor(
    page,
    "技能条",
    () =>
      document.querySelectorAll('[data-testid="research-skill-launcher"] .skill-chip').length > 0,
  );
  await page.waitForTimeout(400);
}

/** 最后一枚技能片的读数（兜底用例里就是那枚长名）。 */
function lastChip(reading: RowReading): ChipReading {
  return reading.chips[reading.chips.length - 1];
}

async function readAll(page: Page): Promise<RowReading & { overflow: OverflowReport }> {
  const reading = await page.evaluate(readSkillRow);
  const overflow = await page.evaluate(measureOverflow);
  return { ...reading, overflow };
}

/** 右栏截图（整条 AI 面板）。 */
async function shotPanel(page: Page, file: string): Promise<void> {
  if (!OUT_DIR) {
    return;
  }
  const panel = page.locator('[data-testid="ai-panel"]');
  await panel.screenshot({ path: path.join(OUT_DIR, file) });
}

describe.skipIf(!RUN)("v0.4.6 验收修正 1：技能条不截断", () => {
  it(
    "真目录五枚：四档右栏宽度 + 最小窗口，每枚整张可见、条不横滚、面板其他区域不坏",
    { timeout: 120_000 },
    async () => {
      const browser = await launchBrowser();
      if (!browser) {
        return;
      }
      const { server, base } = await startVite();
      const readings: Array<RowReading & { overflow: OverflowReport; label: string }> = [];
      try {
        for (const viewport of [WINDOW, MIN_WINDOW]) {
          const { page, context } = await openApp(
            browser,
            base,
            "fake",
            fakeInitScript("dark"),
            viewport,
          );
          try {
            await goHome(page);
            await openPaper(page, 0, "Attention");
            await openAssistantWithSkills(page);
            const widths = viewport === MIN_WINDOW ? [260] : DOCK_WIDTHS;
            for (const dockWidth of widths) {
              await setDockWidth(page, dockWidth);
              const label = `${ENGINE} ${viewport.width}×${viewport.height} 右栏 ${dockWidth}`;
              const reading = await readAll(page);
              readings.push({ ...reading, label });
              console.log(
                `[${label}] maxScroll=${reading.row.maxScroll} lines=${reading.row.lines} ` +
                  `rowHeight=${reading.row.height} chips=${reading.chips.map((chip) => `${chip.text}:${chip.insideRow ? "整" : "切"}`).join(" ")} ` +
                  `chat=${reading.panel.chatScrollHeight} send=${reading.panel.sendInsideWindow ? "在窗口里" : "出窗口"} ` +
                  `overflow=${JSON.stringify(reading.overflow.counts)}`,
              );
              await shotPanel(
                page,
                `v046-01-skills-${ENGINE}-${viewport.width}x${viewport.height}-${dockWidth}.png`,
              );
              // 条还能横滚时（修前的代码）把滚到底的状态也拍下来、记下来：修后这里不会进。
              if (reading.row.maxScroll > 0) {
                await page.evaluate(() => {
                  const row = document.querySelector(
                    '[data-testid="research-skill-launcher"]',
                  ) as HTMLElement;
                  row.scrollLeft = 100000;
                });
                await page.waitForTimeout(300);
                const end = await readAll(page);
                OUT[`scrollEnd-${label}`] = end;
                console.log(
                  `[${label}] 滚到底 scrollLeft=${end.row.scrollLeft} ` +
                    `chips=${end.chips.map((chip) => `${chip.text}:${chip.insideRow ? "整" : "切"}`).join(" ")}`,
                );
                await shotPanel(
                  page,
                  `v046-01-skills-${ENGINE}-${viewport.width}x${viewport.height}-${dockWidth}-scrollend.png`,
                );
                await page.evaluate(() => {
                  const row = document.querySelector(
                    '[data-testid="research-skill-launcher"]',
                  ) as HTMLElement;
                  row.scrollLeft = 0;
                });
                await page.waitForTimeout(200);
              }
              if (dockWidth === 340 || dockWidth === 260) {
                await page.screenshot({
                  path: path.join(
                    OUT_DIR,
                    `v046-01-full-${ENGINE}-${viewport.width}x${viewport.height}-${dockWidth}.png`,
                  ),
                });
              }
            }
          } finally {
            await context.close();
          }
        }
      } finally {
        await browser.close();
        await server.close();
      }

      OUT.catalog = readings;
      writeFileSync(
        path.join(OUT_DIR, `v046-01-skills-readings-${ENGINE}.json`),
        JSON.stringify(OUT, null, 2),
      );

      expect(readings.length).toBe(DOCK_WIDTHS.length + 1);
      for (const reading of readings) {
        // 右栏宽度真是那一档（没被夹回默认值）。
        expect(
          Math.abs(reading.dockWidth - Number(reading.label.split(" ").pop())),
        ).toBeLessThanOrEqual(1);
        // 五枚都在，每一枚整张落在条的内容盒里、文字落在片里。
        expect(reading.chips).toHaveLength(5);
        for (const chip of reading.chips) {
          expect(chip.insideRow, `${reading.label}：「${chip.text}」被条切了`).toBe(true);
          expect(chip.textInsideChip, `${reading.label}：「${chip.text}」被片切了`).toBe(true);
        }
        // 折行后条不横滚。
        expect(reading.row.flexWrap).toBe("wrap");
        expect(reading.row.maxScroll, `${reading.label}：条还能横滚`).toBe(0);
        // 面板其他区域：消息区有高度，作用域行 / 输入区 / 发送钮都在窗口里。
        expect(reading.panel.chatScrollHeight).toBeGreaterThan(120);
        expect(reading.panel.sendInsideWindow, `${reading.label}：发送钮出窗口`).toBe(true);
        expect(reading.panel.composerInsideWindow, `${reading.label}：输入区出窗口`).toBe(true);
        // 溢出量尺三类都是 0。
        expect(
          reading.overflow.findings,
          `${reading.label}：\n${formatFindings(reading.overflow)}`,
        ).toEqual([]);
      }
    },
  );

  it(
    "兜底：目录里有一枚比栏还宽的长名 → 条出横滚，滚到底长名整枚可见",
    { timeout: 60_000 },
    async () => {
      const browser = await launchBrowser();
      if (!browser) {
        return;
      }
      const { server, base } = await startVite();
      // 假后端之上再包一层：list_research_skills 多返回一枚长名。
      const init = fakeInitScript("dark");
      const patched = {
        content: `${init.content}
;(() => {
  const internals = window.__TAURI_INTERNALS__;
  const original = internals.invoke.bind(internals);
  internals.invoke = (cmd, args, options) =>
    cmd === "list_research_skills"
      ? original(cmd, args, options).then((list) => [
          ...list,
          { id: "long-skill", name: ${JSON.stringify(LONG_NAME)}, description: "兜底用例", entry: "long-skill/SKILL.md" },
        ])
      : original(cmd, args, options);
})();`,
      };
      const { page, context } = await openApp(browser, base, "fake", patched, WINDOW);
      try {
        await goHome(page);
        await openPaper(page, 0, "Attention");
        await openAssistantWithSkills(page);
        await setDockWidth(page, 260);
        await waitFor(
          page,
          "长名技能片",
          () => !!document.querySelector('[data-testid="skill-long-skill"]'),
        );

        const before = await readAll(page);
        await page.evaluate(() => {
          const row = document.querySelector(
            '[data-testid="research-skill-launcher"]',
          ) as HTMLElement;
          row.scrollLeft = 100000;
        });
        await page.waitForTimeout(300);
        const end = await readAll(page);
        await shotPanel(page, `v046-01-skills-long-${ENGINE}-260-end.png`);
        console.log(
          `[${ENGINE} 兜底 260] maxScroll=${before.row.maxScroll} → end scrollLeft=${end.row.scrollLeft} ` +
            `长名 right=${lastChip(end).right} 条 right=${end.row.right} padRight=${end.row.padRight} ` +
            `hScrollbar=${end.row.hScrollbar} scrollbarWidth=${end.row.scrollbarWidth}`,
        );

        OUT.fallback = { before, end };
        writeFileSync(
          path.join(OUT_DIR, `v046-01-skills-long-${ENGINE}.json`),
          JSON.stringify({ before, end }, null, 2),
        );

        expect(lastChip(before).text).toBe(LONG_NAME);
        expect(before.row.maxScroll).toBeGreaterThan(0);
        // 修前那种情况：没滚时长名右端伸到条外。
        expect(lastChip(before).insideRow).toBe(false);
        // 滚到底：长名右端正好停在右内边距上（整段名字的最后半个字也在），滚动条没藏。
        // 片比栏还宽是兜底场景的前提，所以左端必然还在条外——这里只看右端。
        expect(end.row.scrollLeft).toBe(end.row.maxScroll);
        expect(lastChip(end).textInsideChip).toBe(true);
        expect(
          Math.abs(lastChip(end).right - (end.row.right - end.row.padRight)),
        ).toBeLessThanOrEqual(0.5);
        expect(end.row.scrollbarWidth).not.toBe("none");
        expect(end.overflow.findings, formatFindings(end.overflow)).toEqual([]);
      } finally {
        await context.close();
        await browser.close();
        await server.close();
      }
    },
  );
});
