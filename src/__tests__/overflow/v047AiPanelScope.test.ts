// @vitest-environment node
/**
 * v0.4.7 验收修复（AI 面板 lane）取证：技能条、阅读态作用域、目录树回归。
 *
 * 三条验收：
 * 1. 技能名不再横向截断：技能区上下加高，名字在片内完整换行；不靠横滚兜底。
 * 2. 阅读态默认「文档级」；当前文档没有历史会话就停在空态，不跳到目录级 / 软件级历史。
 * 3. 阅读态里目录级科研助手整个去掉，只留文档级与软件级。
 *
 * 跑法（设了 OVERFLOW_OUT_DIR 才跑、才存图；默认 Chrome，OVERFLOW_BROWSER=webkit 换引擎）：
 *   OVERFLOW_OUT_DIR=/tmp/v047ai npx vitest run src/__tests__/overflow/v047AiPanelScope.test.ts
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Page } from "playwright-core";
import { launchBrowser, openApp, OUT_DIR, startVite, waitFor } from "./harness";
import { fakeInitScript } from "./fakeBackend";
import { formatFindings, measureOverflow, type OverflowReport } from "./measure";
import { goHome, openPaper, selectToolboxTab } from "./views";

const OUT: Record<string, unknown> = {};
/** 设了 OVERFLOW_OUT_DIR 才跑（与 v046SkillsEvidence 同一个约定；平时门禁跳过）。 */
const RUN = OUT_DIR !== "";
const ENGINE = process.env.OVERFLOW_BROWSER === "webkit" ? "webkit" : "chrome";
/** 右栏四档：下限 260 / 默认 340 / 验收机上的 470 / 上限 560。 */
const DOCK_WIDTHS = [260, 340, 470, 560];
const WINDOW = { width: 1280, height: 800 };

/** 30 字的长名：单片比 260 / 340 档的内容宽都宽——名字要在片内折行，条不横滚。 */
const LONG_NAME = "这是一个特别长的技能名字，用来确认名字在片内换行而不是横向截断";

interface Rect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

interface SkillChipReading {
  text: string;
  left: number;
  right: number;
  top: number;
  height: number;
  /** 整枚（含边框）落在条的内容盒里：左右都没被条切。 */
  insideRow: boolean;
  /** 文字矩形落在片里（片自己不截字）。 */
  textInsideChip: boolean;
  /** 文字占了几行（Range 的行矩形数）。 */
  textLines: number;
}

interface SkillRowReading {
  win: { w: number; h: number };
  dockWidth: number;
  row: {
    left: number;
    right: number;
    clientWidth: number;
    scrollWidth: number;
    maxScroll: number;
    height: number;
    lines: number;
    paddingTop: number;
    paddingBottom: number;
    flexWrap: string;
  };
  chips: SkillChipReading[];
  panel: {
    chatScrollHeight: number;
    scopeRow: Rect;
    composer: Rect;
    send: Rect;
    sendInsideWindow: boolean;
    composerInsideWindow: boolean;
  };
}

interface ScopeReading {
  chip: string;
  options: string[];
  sessionNames: string[];
  sessionTags: string[];
  currentSession: string;
  emptyDocument: string;
  userMessages: number;
  assistantMessages: number;
}

/** 技能条与 AI 面板其他区域的读数（整段送进页面跑，不引用模块里的变量）。 */
function readSkillRow(): Omit<SkillRowReading, "overflow"> {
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
      height: round(chipBox.height),
      insideRow:
        chipBox.left >= box.left + padLeft - 0.5 && chipBox.right <= box.right - padRight + 0.5,
      textInsideChip:
        textBox.left >= chipBox.left - 0.5 &&
        textBox.right <= chipBox.right + 0.5 &&
        textBox.top >= chipBox.top - 0.5 &&
        textBox.bottom <= chipBox.bottom + 0.5,
      textLines: range.getClientRects().length,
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
      height: round(box.height),
      lines: new Set(chipReadings.map((chip) => chip.top)).size,
      paddingTop: parseFloat(style.paddingTop),
      paddingBottom: parseFloat(style.paddingBottom),
      flexWrap: style.flexWrap,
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

/** 阅读态的作用域与历史会话读数（整段送进页面跑）。 */
function readScope(): ScopeReading {
  const text = (selector: string) => document.querySelector(selector)?.textContent?.trim() ?? "";
  const sessionRows = Array.from(
    document.querySelectorAll('[data-testid="session-list"] > li[data-session-id]'),
  );
  const current = document.querySelector(
    '[data-testid="session-list"] [aria-current="true"] .session-name',
  );
  return {
    chip: text('[data-testid="scope-chip"]'),
    options: Array.from(document.querySelectorAll(".scope-opt")).map((option) =>
      option.textContent?.replace(/\s+/g, " ").trim(),
    ),
    sessionNames: sessionRows.map((row) => row.querySelector(".session-name")?.textContent ?? ""),
    sessionTags: sessionRows.map((row) => row.querySelector(".session-tag")?.textContent ?? ""),
    currentSession: current?.textContent?.trim() ?? "",
    emptyDocument: text('[data-testid="chat-empty-document"]'),
    userMessages: document.querySelectorAll('[data-testid="chat-message-user"]').length,
    assistantMessages: document.querySelectorAll('[data-testid="chat-message-assistant"]').length,
  };
}

/** 把右栏硬设成某一档宽度（与 v046SkillsEvidence 同一做法；store 夹在 260–560）。 */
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

/** 展开右栏历史会话（默认收起）。 */
async function expandHistory(page: Page): Promise<void> {
  if ((await page.locator('[data-testid="session-body"]').count()) === 0) {
    await page.locator('[data-testid="session-toggle"]').click();
    await page.waitForTimeout(250);
  }
}

/** 进到右栏 AI 助手标签、等技能条出来。 */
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

/** 打开一篇文献并切到 AI 助手（技能条与阅读态都在这里看）。 */
async function openReadingAssistant(page: Page, keyword: string): Promise<void> {
  await openPaper(page, 0, keyword);
  await openAssistantWithSkills(page);
  await expandHistory(page);
}

async function readAll(page: Page): Promise<SkillRowReading & { overflow: OverflowReport }> {
  const reading = await page.evaluate(readSkillRow);
  const overflow = await page.evaluate(measureOverflow);
  return { ...reading, overflow };
}

async function shotPanel(page: Page, file: string): Promise<void> {
  if (!OUT_DIR) {
    return;
  }
  const panel = page.locator('[data-testid="ai-panel"]');
  await panel.screenshot({ path: path.join(OUT_DIR, file) });
}

describe.skipIf(!RUN)("v0.4.7 验收修复：AI 面板（技能 / 作用域 / 目录树）", () => {
  it(
    "技能区上下加高：四档右栏 + 长名，名字在片内完整换行、条不横滚、面板其他区域不坏",
    { timeout: 120_000 },
    async () => {
      const browser = await launchBrowser();
      if (!browser) {
        return;
      }
      const { server, base } = await startVite();
      const readings: Array<SkillRowReading & { overflow: OverflowReport; label: string }> = [];
      try {
        {
          const { page, context } = await openApp(
            browser,
            base,
            "fake",
            fakeInitScript("dark"),
            WINDOW,
          );
          try {
            await goHome(page);
            await openReadingAssistant(page, "Attention");
            for (const dockWidth of DOCK_WIDTHS) {
              await setDockWidth(page, dockWidth);
              const label = `${ENGINE} ${WINDOW.width}×${WINDOW.height} 右栏 ${dockWidth}`;
              const reading = await readAll(page);
              readings.push({ ...reading, label });
              console.log(
                `[${label}] maxScroll=${reading.row.maxScroll} lines=${reading.row.lines} ` +
                  `rowHeight=${reading.row.height} pad=${reading.row.paddingTop}/${reading.row.paddingBottom} ` +
                  `chips=${reading.chips.map((chip) => `${chip.text}:${chip.insideRow ? "整" : "切"}/${chip.textInsideChip ? "字全" : "字切"}/x${chip.textLines}`).join(" ")} ` +
                  `chat=${reading.panel.chatScrollHeight} send=${reading.panel.sendInsideWindow ? "在窗口里" : "出窗口"} ` +
                  `overflow=${JSON.stringify(reading.overflow.counts)}`,
              );
              await shotPanel(page, `v047-ai-skill-${ENGINE}-${dockWidth}.png`);
              if (dockWidth === 260 || dockWidth === 340) {
                await page.screenshot({
                  path: path.join(OUT_DIR, `v047-ai-full-${ENGINE}-${dockWidth}.png`),
                });
              }
            }
          } finally {
            await context.close();
          }
        }

        // 长名兜底：名字比栏还宽时在片内折行，条仍不横滚（不再靠横滚兜底）。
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
          { id: "long-skill", name: ${JSON.stringify(LONG_NAME)}, description: "长名用例", entry: "long-skill/SKILL.md" },
        ])
      : original(cmd, args, options);
})();`,
        };
        const { page, context } = await openApp(browser, base, "fake", patched, WINDOW);
        try {
          await goHome(page);
          await openReadingAssistant(page, "Attention");
          await setDockWidth(page, 260);
          await waitFor(
            page,
            "长名技能片",
            () => !!document.querySelector('[data-testid="skill-long-skill"]'),
          );
          const longReading = await readAll(page);
          const longChip = longReading.chips.find((chip) => chip.text === LONG_NAME);
          OUT.longName = { longReading, longChip };
          console.log(
            `[${ENGINE} 长名 260] maxScroll=${longReading.row.maxScroll} ` +
              `chipHeight=${longChip?.height} textLines=${longChip?.textLines} ` +
              `textInsideChip=${longChip?.textInsideChip} rowHeight=${longReading.row.height}`,
          );
          await shotPanel(page, `v047-ai-skill-long-${ENGINE}-260.png`);

          expect(longChip).toBeDefined();
          expect(longReading.row.maxScroll).toBe(0);
          expect(longChip?.textInsideChip).toBe(true);
          expect(longChip?.insideRow).toBe(true);
          expect(longChip?.textLines ?? 0).toBeGreaterThan(1);
          expect(longChip?.height ?? 0).toBeGreaterThan(30);
        } finally {
          await context.close();
        }
      } finally {
        await browser.close();
        await server.close();
      }

      OUT.catalog = readings;
      writeFileSync(
        path.join(OUT_DIR, `v047-ai-skill-readings-${ENGINE}.json`),
        JSON.stringify(OUT, null, 2),
      );

      expect(readings).toHaveLength(DOCK_WIDTHS.length);
      for (const reading of readings) {
        expect(
          Math.abs(reading.dockWidth - Number(reading.label.split(" ").pop())),
        ).toBeLessThanOrEqual(1);
        // 五枚都在，每一枚整张落在条的内容盒里、文字落在片里。
        expect(reading.chips).toHaveLength(5);
        for (const chip of reading.chips) {
          expect(chip.insideRow, `${reading.label}：「${chip.text}」被条切了`).toBe(true);
          expect(chip.textInsideChip, `${reading.label}：「${chip.text}」被片切了`).toBe(true);
        }
        // 技能区上下加高；名字在片内换行，条不横滚。
        expect(reading.row.paddingTop).toBe(8);
        expect(reading.row.paddingBottom).toBe(8);
        expect(reading.row.flexWrap).toBe("wrap");
        expect(reading.row.maxScroll, `${reading.label}：条还能横滚`).toBe(0);
        // 面板其他区域：消息区有高度，作用域行 / 输入区 / 发送钮都在窗口里。
        expect(reading.panel.chatScrollHeight).toBeGreaterThan(120);
        expect(reading.panel.sendInsideWindow, `${reading.label}：发送钮出窗口`).toBe(true);
        expect(reading.panel.composerInsideWindow, `${reading.label}：输入区出窗口`).toBe(true);
        expect(
          reading.overflow.findings,
          `${reading.label}：\n${formatFindings(reading.overflow)}`,
        ).toEqual([]);
      }
    },
  );

  it(
    "阅读态默认文档级：目录级选项整个去掉；没有文档会话时停在空态，不跳目录级 / 软件级历史",
    { timeout: 120_000 },
    async () => {
      const browser = await launchBrowser();
      if (!browser) {
        return;
      }
      const { server, base } = await startVite();
      try {
        const { page, context } = await openApp(
          browser,
          base,
          "fake",
          fakeInitScript("dark"),
          WINDOW,
        );
        try {
          // 有文档会话的文献：打开的就是这篇的文档会话，目录级会话被滤掉。
          await goHome(page);
          await openReadingAssistant(page, "Attention Is All You Need");
          const before = await page.evaluate(readScope);
          await page.locator('[data-testid="scope-chip"]').click();
          await page.waitForTimeout(150);
          const withMenu = await page.evaluate(readScope);
          await page.keyboard.press("Escape");
          OUT.attention = { before, withMenu };
          console.log(
            `[${ENGINE} Attention] chip=${before.chip} current=${before.currentSession} ` +
              `sessions=${before.sessionNames.join("|")} tags=${before.sessionTags.join("|")} ` +
              `options=${withMenu.options.join(" / ")} messages=${before.userMessages}/${before.assistantMessages}`,
          );
          await page.screenshot({
            path: path.join(OUT_DIR, `v047-ai-reading-attention-${ENGINE}.png`),
          });

          expect(before.chip).toContain("文档级");
          expect(before.options).toEqual([]);
          expect(withMenu.options).toHaveLength(2);
          expect(withMenu.options[0]).toContain("文档级 · 本文件");
          expect(withMenu.options[1]).toContain("软件级 · 全部文献");
          expect(withMenu.options.join(" ")).not.toContain("目录级");
          expect(before.currentSession).toContain("这篇论文的核心贡献");
          expect(before.sessionNames).toContain("头脑风暴：长序列建模怎么往下做");
          expect(before.sessionNames.some((name) => name.includes("目录级会话"))).toBe(false);
          expect(before.userMessages).toBeGreaterThan(0);

          // 没有文档会话的文献：空态；软件级会话还在列表里，但不自动打开。
          await goHome(page);
          await openReadingAssistant(page, "Blank Page Sample");
          const empty = await page.evaluate(readScope);
          OUT.blank = { empty };
          console.log(
            `[${ENGINE} Blank] chip=${empty.chip} current=${empty.currentSession} ` +
              `empty="${empty.emptyDocument}" sessions=${empty.sessionNames.join("|")} ` +
              `tags=${empty.sessionTags.join("|")} messages=${empty.userMessages}/${empty.assistantMessages}`,
          );
          await page.screenshot({
            path: path.join(OUT_DIR, `v047-ai-reading-empty-${ENGINE}.png`),
          });

          expect(empty.chip).toContain("文档级");
          expect(empty.emptyDocument).toContain("这篇文献还没有会话");
          expect(empty.currentSession).toBe("");
          expect(empty.userMessages).toBe(0);
          expect(empty.sessionNames).toContain("头脑风暴：长序列建模怎么往下做");
          expect(empty.sessionNames.some((name) => name.includes("目录级会话"))).toBe(false);

          // 软件级仍然保留：点列表里的软件级会话，芯片如实显示软件级。
          const softwareRow = page
            .locator('[data-testid="session-list"] > li[data-session-id]')
            .filter({ hasText: "头脑风暴" })
            .first();
          await softwareRow.locator('[data-testid="session-select"]').click();
          await page.waitForTimeout(400);
          const software = await page.evaluate(readScope);
          OUT.software = { software };
          console.log(
            `[${ENGINE} Software] chip=${software.chip} current=${software.currentSession} ` +
              `tags=${software.sessionTags.join("|")}`,
          );
          await page.screenshot({
            path: path.join(OUT_DIR, `v047-ai-reading-software-${ENGINE}.png`),
          });
          expect(software.chip).toContain("软件级");
          expect(software.currentSession).toContain("头脑风暴");
        } finally {
          await context.close();
        }
      } finally {
        await browser.close();
        await server.close();
      }

      writeFileSync(
        path.join(OUT_DIR, `v047-ai-scope-readings-${ENGINE}.json`),
        JSON.stringify(
          { attention: OUT.attention, blank: OUT.blank, software: OUT.software },
          null,
          2,
        ),
      );
    },
  );

  it("目录树回归：首页树还在、点目录行能切换范围，阅读态树也在", { timeout: 90_000 }, async () => {
    const browser = await launchBrowser();
    if (!browser) {
      return;
    }
    const { server, base } = await startVite();
    try {
      const { page, context } = await openApp(
        browser,
        base,
        "fake",
        fakeInitScript("dark"),
        WINDOW,
      );
      try {
        await goHome(page);
        await waitFor(
          page,
          "目录树",
          () => document.querySelectorAll('[data-testid^="collection-node-"]').length >= 3,
        );
        const names = await page.evaluate(() =>
          Array.from(document.querySelectorAll('[data-testid^="collection-node-"] .node-name')).map(
            (node) => node.textContent?.trim() ?? "",
          ),
        );
        await page.locator('[data-testid="collection-node-1"]').click();
        await page.waitForTimeout(300);
        const afterClick = await page.evaluate(() => ({
          tree: document.querySelectorAll('[data-testid^="collection-node-"]').length,
          selected: document.querySelectorAll('[data-testid^="tree-paper-"]').length,
        }));
        await page.locator('[data-testid="scope-all"]').click();
        await page.waitForTimeout(300);
        await page.screenshot({
          path: path.join(OUT_DIR, `v047-ai-tree-home-${ENGINE}.png`),
        });

        await openReadingAssistant(page, "Attention");
        const readingTree = await page.evaluate(() => ({
          tree: document.querySelectorAll('[data-testid^="collection-node-"]').length,
          papers: document.querySelectorAll('[data-testid^="tree-paper-"]').length,
        }));
        await page.screenshot({
          path: path.join(OUT_DIR, `v047-ai-tree-reading-${ENGINE}.png`),
        });
        OUT.tree = { names, afterClick, readingTree };
        console.log(
          `[${ENGINE} Tree] names=${names.join("|")} afterClick=${JSON.stringify(afterClick)} ` +
            `reading=${JSON.stringify(readingTree)}`,
        );

        expect(names.length).toBeGreaterThanOrEqual(3);
        expect(names).toContain("注意力机制");
        expect(afterClick.tree).toBeGreaterThanOrEqual(2);
        expect(afterClick.selected).toBeGreaterThan(0);
        expect(readingTree.tree).toBeGreaterThanOrEqual(2);
        expect(readingTree.papers).toBeGreaterThan(0);
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
      await server.close();
    }
  });
});
