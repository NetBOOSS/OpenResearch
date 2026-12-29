// @vitest-environment node
/**
 * 真浏览器里的几把版面量尺（五期第 1 批速修 · A 线，P5B1/A1）。
 *
 * 不量溢出（那是 overflow.test.ts 的活），量几条具体的版面契约——都是 owner 在真机上碰到、
 * jsdom 里看不见的排版问题：
 *
 * - A1 设置弹窗里「获取」拉到的模型列表：行不被压缩。列表是纵向 flex 加限高，行没写 flex: none 时，
 *   模型超过 5 个就被压扁（13 个时每行 10px，字只剩上面一条边）。
 *
 * 运行环境与 overflow.test.ts 相同（Vite 开发服务器 + 本机 Google Chrome + 假后端），进门禁。
 * 只跑假后端。设了 OVERFLOW_OUT_DIR 就把截图和读数落盘（取证用）。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  BRIDGE,
  OUT_DIR,
  VIEWPORT,
  launchBrowser,
  openApp,
  shot,
  startVite,
  waitFor,
} from "./harness";
import { formatFindings, measureOverflow, type OverflowReport } from "./measure";
import { fakeInitScript } from "./fakeBackend";
import { openView, type ThemeName } from "./views";

const THEMES: ThemeName[] = ["dark", "light"];
const tid = (id: string) => `[data-testid="${id}"]`;

/** 排版读数之间的容差：同一套布局前后两次读数只允许有亚像素的舍入差。 */
const EPSILON = 0.02;

const browser: Browser | null = await launchBrowser();
if (browser === null) {
  console.warn("[版面量尺] 跳过：本机没有可用的 Google Chrome（playwright-core 不自带浏览器）。");
}

/** 模型名样本：13 个与 30 个（都短，放得进一行——长名字的省略号是设计，不在这里量）。 */
function modelNames(count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) => `demo-model-${String(index + 1).padStart(2, "0")}`,
  );
}

/**
 * 模型列表的行与列表本身（整段送进页面执行，不引用模块里的东西）。
 * 自然高度 = 临时解除列表限高后每行的高度；限高只该让列表出滚动条，不该把行压矮。
 */
function readModelList(expected: number) {
  const list = document.querySelector(
    '[data-testid="provider-model-options"]',
  ) as HTMLElement | null;
  if (!list) return null;
  const rows = [...list.querySelectorAll('[data-testid="provider-model-option"]')] as HTMLElement[];
  if (rows.length !== expected) return null;
  const round = (n: number) => Math.round(n * 100) / 100;
  const textRect = (row: HTMLElement) => {
    const range = document.createRange();
    range.selectNodeContents(row);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
    if (rects.length === 0) return null;
    return {
      left: Math.min(...rects.map((r) => r.left)),
      top: Math.min(...rects.map((r) => r.top)),
      right: Math.max(...rects.map((r) => r.right)),
      bottom: Math.max(...rects.map((r) => r.bottom)),
    };
  };
  const readRows = () =>
    rows.map((row) => {
      const box = row.getBoundingClientRect();
      const text = textRect(row);
      return {
        height: round(box.height),
        textHeight: text ? round(text.bottom - text.top) : 0,
        // 文字整段落在行盒里：竖向没被裁掉，横向也没被省略号截掉。
        textInside:
          text !== null &&
          text.left >= box.left &&
          text.right <= box.right + 0.01 &&
          text.top >= box.top &&
          text.bottom <= box.bottom + 0.01,
      };
    });
  const limited = readRows();
  const savedMaxHeight = list.style.maxHeight;
  list.style.maxHeight = "none";
  const natural = readRows().map((row) => row.height);
  list.style.maxHeight = savedMaxHeight;

  // 首行在列表滚到顶时看得见、末行在滚到底时看得见——都整个落在列表的可视范围里。
  const listBox = list.getBoundingClientRect();
  const clientTop = listBox.top + list.clientTop;
  const clientBottom = clientTop + list.clientHeight;
  const insideViewport = (row: HTMLElement) => {
    const box = row.getBoundingClientRect();
    return box.top >= clientTop - 0.5 && box.bottom <= clientBottom + 0.5;
  };
  list.scrollTop = 0;
  const firstVisible = insideViewport(rows[0]!);
  list.scrollTop = list.scrollHeight;
  const lastVisible = insideViewport(rows[rows.length - 1]!);
  const scrolledTo = list.scrollTop;
  list.scrollTop = 0;

  // 「名称 / BaseURL / APIKEY / 默认模型名」四个字段：标签的中心与输入框的中心是不是一样高。
  const fields = [...document.querySelectorAll(".modal-dialog .mfield")].map((field) => {
    const label = field.querySelector("label");
    const input = field.querySelector("input");
    if (!label || !input) return null;
    const labelBox = label.getBoundingClientRect();
    const inputBox = input.getBoundingClientRect();
    return {
      // 多行标签拿第一行对齐（第一行的中心；算上标签自己的上内边距）。
      firstLineCenter:
        labelBox.top +
        parseFloat(getComputedStyle(label).paddingTop || "0") +
        parseFloat(getComputedStyle(label).lineHeight || "18") / 2,
      inputCenter: inputBox.top + inputBox.height / 2,
    };
  });
  const fieldOffsets = fields.map((item) =>
    item ? Math.round((item.firstLineCenter - item.inputCenter) * 100) / 100 : null,
  );
  return {
    count: rows.length,
    heights: limited.map((row) => row.height),
    natural,
    first: limited[0]!,
    last: limited[limited.length - 1]!,
    scrollable: list.scrollHeight > list.clientHeight,
    clientHeight: list.clientHeight,
    scrollHeight: list.scrollHeight,
    scrolledTo,
    firstVisible,
    lastVisible,
    flexShrink: getComputedStyle(rows[0]!).flexShrink,
    fieldOffsets,
  };
}
type ModelListReading = NonNullable<ReturnType<typeof readModelList>>;

describe.skipIf(browser === null || BRIDGE !== "")("版面量尺（P5B1/A1）· fake", () => {
  let vite: Awaited<ReturnType<typeof startVite>> | null = null;

  beforeAll(async () => {
    vite = await startVite();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await vite?.server.close();
  });

  async function openPage(theme: ThemeName): Promise<{
    context: Awaited<ReturnType<typeof openApp>>["context"];
    page: Page;
    pageErrors: string[];
  }> {
    if (!browser || !vite) throw new Error("运行环境没起来");
    const { context, page } = await openApp(
      browser,
      vite.base,
      "fake",
      fakeInitScript(theme),
      VIEWPORT,
    );
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(`pageerror: ${error.message}`));
    return { context, page, pageErrors };
  }

  async function saveEvidence(
    page: Page,
    fileStem: string,
    reading: unknown,
    report: OverflowReport,
    pageErrors: string[],
  ) {
    if (!OUT_DIR) return;
    await shot(page, `${fileStem}.png`);
    await writeFile(
      path.join(OUT_DIR, `${fileStem}.json`),
      JSON.stringify({ reading, report, pageErrors }, null, 2),
    );
  }

  /**
   * A1：模型列表的行不压缩。样本数据里只有 4 个模型（够 5 个以内看不出来），这里把 list_models 换成
   * 13 个与 30 个名字——只换这一个用例页面里的返回值，假后端的样本不动。
   */
  describe("A1 「获取」拉到的模型列表：行不被压缩", () => {
    for (const count of [13, 30]) {
      for (const theme of THEMES) {
        const fileStem = `p5b1a-a1-models-${count}-${theme}`;
        it(`${count} 个模型 · ${theme === "dark" ? "深色" : "浅色"}：每行不矮于自然高度，列表自己滚，首末行文字完整，标签与输入框对齐`, async () => {
          const names = modelNames(count);
          const { context, page, pageErrors } = await openPage(theme);
          try {
            await page.evaluate((names: string[]) => {
              const internals = (
                window as unknown as {
                  __TAURI_INTERNALS__: { invoke: (...args: unknown[]) => unknown };
                }
              ).__TAURI_INTERNALS__;
              const original = internals.invoke.bind(internals);
              internals.invoke = (...args: unknown[]) =>
                args[0] === "list_models" ? Promise.resolve(names) : original(...args);
            }, names);
            await openView(page, "settings");
            await page.locator(tid("provider-add")).click();
            await waitFor(
              page,
              "添加供应商弹窗",
              () => !!document.querySelector('[data-testid="provider-form"]'),
            );
            await page.locator(tid("provider-models-fetch")).click();
            await waitFor(
              page,
              `模型列表 ${count} 行`,
              (expected: number) =>
                document.querySelectorAll('[data-testid="provider-model-option"]').length ===
                expected,
              { arg: count },
            );
            await page.waitForTimeout(300);
            const reading = (await page.evaluate(readModelList, count)) as ModelListReading | null;
            expect(reading, "模型列表没出来").not.toBeNull();

            // 每一行都不矮于自己的自然高度（限高只该让列表出滚动条）。
            expect(
              reading!.natural.every((height) => height >= 20),
              `自然高度：${reading!.natural.join(", ")}`,
            ).toBe(true);
            expect(
              reading!.heights.filter(
                (height, index) => height < reading!.natural[index]! - EPSILON,
              ),
              `被压矮的行：${reading!.heights.join(", ")}（自然 ${reading!.natural[0]}）`,
            ).toEqual([]);
            expect(reading!.flexShrink, "行必须不收缩").toBe("0");
            // 多了列表自己滚：首行在顶上看得见，滚到底末行也看得见。
            expect(
              reading!.scrollable,
              `内容 ${reading!.scrollHeight} / 可视 ${reading!.clientHeight}`,
            ).toBe(true);
            expect(reading!.scrolledTo).toBeGreaterThan(0);
            expect(reading!.firstVisible, "首行不在列表的可视范围里").toBe(true);
            expect(reading!.lastVisible, "滚到底后末行不在列表的可视范围里").toBe(true);
            // 首末行的字都是完整的（没被上下裁掉）。
            expect(
              reading!.first!.textInside,
              `首行高 ${reading!.first!.height}，字高 ${reading!.first!.textHeight}`,
            ).toBe(true);
            expect(
              reading!.last!.textInside,
              `末行高 ${reading!.last!.height}，字高 ${reading!.last!.textHeight}`,
            ).toBe(true);
            // 四个字段的标签都与自己的输入框居中对齐（列表再长，标签也不落到列表旁边）。
            expect(
              reading!.fieldOffsets.every((offset) => offset !== null && Math.abs(offset) <= 1),
              `标签中心 − 输入框中心：${reading!.fieldOffsets.join(", ")}`,
            ).toBe(true);

            const report = await page.evaluate(measureOverflow);
            await saveEvidence(page, fileStem, { reading, report }, report, pageErrors);
            expect(
              report.findings,
              `${theme} 主题下有 ${report.findings.length} 处问题\n${formatFindings(report)}`,
            ).toEqual([]);
            expect(pageErrors).toEqual([]);
          } catch (error) {
            await saveFailureState(page, fileStem, error);
            throw error;
          } finally {
            await context.close();
          }
        }, 120_000);
      }
    }
  });

  /** 导航没走到量尺那一步时留现场：截图 + 页面上的 testid（与 overflow.test.ts 同款）。 */
  async function saveFailureState(page: Page, fileStem: string, error: unknown) {
    if (!OUT_DIR) return;
    await shot(page, `${fileStem}-error.png`).catch(() => undefined);
    const ids = await page
      .evaluate(() =>
        [
          ...new Set(
            [...document.querySelectorAll("[data-testid]")].map((el) =>
              el.getAttribute("data-testid"),
            ),
          ),
        ].join(" | "),
      )
      .catch(() => "(页面已关)");
    await writeFile(
      path.join(OUT_DIR, `${fileStem}-error.txt`),
      `${String(error)}\n\ntestids: ${ids}\n`,
    );
  }
});
