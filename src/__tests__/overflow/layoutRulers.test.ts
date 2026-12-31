// @vitest-environment node
/**
 * 真浏览器里的几把版面量尺（五期第 1 批速修 · A 线，P5B1/A1–A3）。
 *
 * 不量溢出（那是 overflow.test.ts 的活），量几条具体的版面契约——都是 owner 在真机上碰到、
 * jsdom 里看不见的排版问题：
 *
 * - A1 设置弹窗里「获取」拉到的模型列表：行不被压缩。列表是纵向 flex 加限高，行没写 flex: none 时，
 *   模型超过 5 个就被压扁（13 个时每行 10px，字只剩上面一条边）。
 * - A2 左栏目录行悬停：行高、名字宽度、下一行的 y 都不变。操作钮原先悬停才进文档流，22px 的钮把
 *   行高从 31.5 撑到 34px、名字让出 77px、下面的行整体下移。
 * - A3 并排译文时书签栏是浮层：不占两栏的宽度。原先并排时整栏不渲染，点「书签」没反应。
 * - A4 开着文献点左栏「一起科研吧」：首页铺满中间区、盖住阅读器，输入框在视口里。原先首页
 *   是 flex 子项，和被盖住（visibility: hidden、照旧占位）的阅读器分高度，只剩标题那一截
 *   （v0.4.5 验收第 10 条）。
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
import { FAKE_VIEW_OPTIONS, fakeInitScript } from "./fakeBackend";
import { goHome, openView, type ThemeName } from "./views";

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

/** 左栏树里每个目录行的读数（整段送进页面执行）。下一行 = 整棵树里紧挨着的那个可见行。 */
function readTreeRows() {
  const ROWS = '[data-testid^="collection-node-"], [data-testid^="tree-paper-"]';
  const round = (n: number) => Math.round(n * 100) / 100;
  const all = [...document.querySelectorAll(ROWS)].filter(
    (row) => row.getBoundingClientRect().height > 0,
  );
  return all
    .map((row, index) => {
      const next = all[index + 1] ?? null;
      const isDir =
        row.hasAttribute("data-testid") &&
        row.getAttribute("data-testid")!.startsWith("collection-node-");
      const name = row.querySelector(".node-name");
      const count = row.querySelector(".node-count");
      const actions = row.querySelector(".node-actions");
      const box = row.getBoundingClientRect();
      const reading = {
        testid: row.getAttribute("data-testid")!,
        isDir,
        hovered: row.matches(":hover"),
        selected: row.classList.contains("selected"),
        height: round(box.height),
        y: round(box.top),
        nameWidth: name ? round(name.getBoundingClientRect().width) : null,
        countX: count ? round(count.getBoundingClientRect().left) : null,
        nextTestid: next ? next.getAttribute("data-testid") : null,
        nextY: next ? round(next.getBoundingClientRect().top) : null,
        actions: null as null | {
          visible: boolean;
          position: string;
          opacity: string;
          pointerEvents: string;
          buttons: number;
          buttonsInsideRow: boolean;
          buttonWidth: number;
          buttonHeight: number;
        },
      };
      if (actions) {
        const style = getComputedStyle(actions);
        const buttons = [...actions.querySelectorAll("button")];
        const boxes = buttons.map((button) => button.getBoundingClientRect());
        reading.actions = {
          visible: style.display !== "none" && Number(style.opacity) > 0,
          position: style.position,
          opacity: style.opacity,
          // 容器故意是 click-through（v0.4.7：垫层不挡行点击），可点的是里面的钮。
          pointerEvents: buttons[0]
            ? getComputedStyle(buttons[0]).pointerEvents
            : style.pointerEvents,
          buttons: buttons.length,
          buttonsInsideRow:
            boxes.length > 0 &&
            boxes.every(
              (r) =>
                r.width > 0 &&
                r.height > 0 &&
                r.top >= box.top - 0.01 &&
                r.bottom <= box.bottom + 0.01,
            ),
          buttonWidth: boxes[0] ? round(boxes[0].width) : 0,
          buttonHeight: boxes[0] ? round(boxes[0].height) : 0,
        };
      }
      return reading;
    })
    .filter((row) => row.isDir);
}
type TreeRowReading = ReturnType<typeof readTreeRows>[number];

/** 书签栏与并排两栏的盒子（整段送进页面执行）。 */
function readOutlineLayout() {
  const box = (selector: string) => {
    const el = document.querySelector(selector);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      left: Math.round(r.left * 100) / 100,
      top: Math.round(r.top * 100) / 100,
      right: Math.round(r.right * 100) / 100,
      bottom: Math.round(r.bottom * 100) / 100,
      width: Math.round(r.width * 100) / 100,
      height: Math.round(r.height * 100) / 100,
    };
  };
  const panel = document.querySelector('[data-testid="outline-panel"]');
  const panelBox = panel ? box('[data-testid="outline-panel"]') : null;
  const style = panel ? getComputedStyle(panel) : null;
  const firstItem = panel?.querySelector(".outline-link") as HTMLElement | null;
  return {
    body: box(".reader-body"),
    left: box('[data-testid="reader-scroll"]'),
    right: box('[data-testid="translate-pane"]'),
    // 先把盒子收窄成非空再展开：直接展开「盒子 | null」会把每个坐标变成可选的。
    panel:
      panel && panelBox && style
        ? {
            ...panelBox,
            position: style.position,
            zIndex: style.zIndex,
            backgroundColor: style.backgroundColor,
            classes: panel.className,
          }
        : null,
    toggleActive:
      document.querySelector('[data-testid="outline-toggle"]')?.classList.contains("is-active") ??
      null,
    firstItemTestid: firstItem?.getAttribute("data-testid") ?? null,
    page: document.querySelector('[data-testid="page-indicator"]')?.textContent?.trim() ?? null,
  };
}
type OutlineReading = ReturnType<typeof readOutlineLayout>;

describe.skipIf(browser === null || BRIDGE !== "")("版面量尺（P5B1/A1–A3）· fake", () => {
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

  /**
   * A2：目录行悬停不形变。视图 tree（阅读态的左栏混排树，样本里有三个目录，其中一个名字很长）里
   * 逐个目录行用真鼠标悬停：这一行的行高、名字宽度、下一行的 y 与没悬停时一模一样，树里别的行
   * 也一格没动；操作钮看得见、整个落在行盒里。选中态、键盘焦点落在钮上（:focus-within）同样量。
   */
  describe("A2 左栏目录行：悬停不形变", () => {
    for (const theme of THEMES) {
      const fileStem = `p5b1a-a2-tree-hover-${theme}`;
      it(`${theme === "dark" ? "深色" : "浅色"}：逐行悬停，行高 / 名字宽 / 下一行 y 前后差为 0，钮可见`, async () => {
        const { context, page, pageErrors } = await openPage(theme);
        const hover = async (selector: string) => {
          const target = (await page.locator(selector).first().boundingBox())!;
          await page.mouse.move(
            target.x + Math.min(24, target.width / 2),
            target.y + target.height / 2,
          );
          await page.waitForTimeout(200);
        };
        try {
          await openView(page, "tree", FAKE_VIEW_OPTIONS);
          await page.mouse.move(2, 2);
          await page.waitForTimeout(250);
          const before = await page.evaluate(readTreeRows);
          const dirIds = before.map((row) => row.testid);
          expect(new Set(dirIds), "样本树里该有三个目录行").toEqual(
            new Set(["collection-node-1", "collection-node-3", "collection-node-2"]),
          );
          expect(dirIds.length).toBe(3);
          expect(
            before.every((row) => !row.hovered),
            "鼠标不在树上，起步不该有行亮着",
          ).toBe(true);

          /** 这一行自己的四项（导入 / 新建 / 重命名 / 删除）+ 别的行的位置，都要和没悬停时一样。 */
          const expectUndeformed = (
            stage: string,
            during: TreeRowReading[],
            baseline: TreeRowReading[],
          ) => {
            for (const row of during) {
              const was = baseline.find((item) => item.testid === row.testid)!;
              expect(row.height, `${stage}：${row.testid} 行高（没悬停 ${was.height}）`).toBe(
                was.height,
              );
              expect(
                row.nameWidth,
                `${stage}：${row.testid} 名字宽（没悬停 ${was.nameWidth}）`,
              ).toBe(was.nameWidth);
              expect(row.countX, `${stage}：${row.testid} 计数位置（没悬停 ${was.countX}）`).toBe(
                was.countX,
              );
              expect(row.y, `${stage}：${row.testid} 的 y（没悬停 ${was.y}）`).toBe(was.y);
              expect(row.nextTestid, `${stage}：${row.testid} 的下一行变了`).toBe(was.nextTestid);
              expect(row.nextY, `${stage}：${row.testid} 下一行的 y（没悬停 ${was.nextY}）`).toBe(
                was.nextY,
              );
            }
          };
          /** 操作钮看得见、在文档流外、整个落在行盒里。 */
          const expectActionsShown = (stage: string, row: TreeRowReading) => {
            expect(row.actions, `${stage}：这一行没有操作钮`).not.toBeNull();
            expect(
              row.actions!.visible,
              `${stage}：钮没显形（opacity ${row.actions!.opacity}）`,
            ).toBe(true);
            expect(row.actions!.pointerEvents, `${stage}：钮看得见却点不着`).toBe("auto");
            expect(row.actions!.position, `${stage}：钮还在文档流里，会撑行高`).toBe("absolute");
            expect(row.actions!.buttons).toBe(4);
            expect(row.actions!.buttonsInsideRow, `${stage}：钮伸出行盒`).toBe(true);
          };

          const hovered: Array<{ testid: string; reading: TreeRowReading }> = [];
          for (const id of dirIds) {
            await hover(`[data-testid="${id}"] .node-name`);
            const during = await page.evaluate(readTreeRows);
            expect(
              during.filter((row) => row.hovered).map((row) => row.testid),
              "悬停的该只有这一行",
            ).toEqual([id]);
            expectUndeformed(`悬停 ${id}`, during, before);
            expectActionsShown(
              `悬停 ${id}`,
              during.find((row) => row.testid === id)!,
            );
            hovered.push({ testid: id, reading: during.find((row) => row.testid === id)! });
          }

          // 键盘走到钮上（焦点在钮上 = :focus-within）：钮显形，行照样不变形。
          await page.mouse.move(2, 2);
          await page.waitForTimeout(250);
          expect((await page.evaluate(readTreeRows)).every((row) => !row.hovered)).toBe(true);
          const focusTarget = before.find((row) => !row.selected) ?? before[0]!;
          const focusId = Number(/collection-node-(\d+)/u.exec(focusTarget.testid)![1]);
          await page.locator(tid(`collection-add-${focusId}`)).focus();
          await page.waitForTimeout(200);
          const focused = await page.evaluate(readTreeRows);
          expect(
            focused.find((row) => row.testid === focusTarget.testid)!.actions?.visible,
            "焦点在钮上时钮没显形",
          ).toBe(true);
          expectUndeformed("焦点在钮上", focused, before);
          await page
            .locator(tid(`collection-add-${focusId}`))
            .evaluate((el) => (el as HTMLElement).blur());
          await page.waitForTimeout(150);

          // 选中态（钮常驻看得见的那一种）：阅读时点目录行不切范围，所以回到不在阅读的文献列表里点——
          // 点一下目录行 = 展开 / 收起 + 选中。收起、展开两下里这一行都不变形、钮都看得见。
          await goHome(page);
          await page.locator(tid("scope-all")).click();
          await waitFor(
            page,
            "文献列表",
            () => !!document.querySelector('[data-testid="paper-table"]'),
          );
          await page.mouse.move(2, 2);
          await page.waitForTimeout(300);
          const listBefore = await page.evaluate(readTreeRows);
          const selectTarget = listBefore.find((row) => !row.selected) ?? listBefore[0]!;
          await page.locator(tid(selectTarget.testid)).click();
          await page.waitForTimeout(300);
          const selectedCollapsed = await page.evaluate(readTreeRows);
          const selectedRow = selectedCollapsed.find((row) => row.testid === selectTarget.testid)!;
          expect(selectedRow.selected, "点一下没选中").toBe(true);
          expect(selectedRow.height).toBe(selectTarget.height);
          expect(selectedRow.nameWidth).toBe(selectTarget.nameWidth);
          expectActionsShown("选中（收起）", selectedRow);
          await page.locator(tid(selectTarget.testid)).click();
          await page.waitForTimeout(300);
          const selectedExpanded = await page.evaluate(readTreeRows);
          expectUndeformed("选中（展开）", selectedExpanded, listBefore);
          expectActionsShown(
            "选中（展开）",
            selectedExpanded.find((row) => row.testid === selectTarget.testid)!,
          );

          // 鼠标挪开、焦点移走以后：没选中的行，钮收回看不见；选中的那行常驻。
          await page.mouse.move(2, 2);
          await page.waitForTimeout(250);
          const after = await page.evaluate(readTreeRows);
          expectUndeformed("挪开以后", after, listBefore);
          for (const row of after) {
            expect(
              row.actions?.visible,
              `${row.testid} 的钮${row.selected ? "该常驻" : "没收回"}`,
            ).toBe(row.selected);
          }

          const report = await page.evaluate(measureOverflow);
          const reading = {
            before,
            hovered,
            focused: focused.map((row) => ({
              testid: row.testid,
              height: row.height,
              nameWidth: row.nameWidth,
              actions: row.actions,
            })),
            selected: selectedExpanded.map((row) => ({
              testid: row.testid,
              selected: row.selected,
              height: row.height,
              nameWidth: row.nameWidth,
              actions: row.actions,
            })),
          };
          await saveEvidence(page, fileStem, reading, report, pageErrors);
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
  });

  /**
   * A3：并排译文时书签栏是浮层。视图 translate（整篇译完、左右并排）里点「书签」：栏在、绝对定位铺在
   * 原文栏左缘、上下贴满阅读区；原文栏与译文栏的宽度一格不变。点一条书签：翻过去、浮层保持打开
   * （v0.4.3/A1，覆盖 A3 当年的「点完收起」），手动收起照旧走「书签」钮。宽度照旧。
   * 对照：不并排时书签栏是常驻侧栏（在文档流里，占 220px）。
   */
  describe("A3 并排译文时的书签栏：浮层，不占两栏宽度", () => {
    for (const theme of THEMES) {
      const fileStem = `p5b1a-a3-outline-floating-${theme}`;
      it(`${theme === "dark" ? "深色" : "浅色"}：书签栏是浮层，译文栏宽度不变；点一条后浮层保持打开（v0.4.3/A1）`, async () => {
        const { context, page, pageErrors } = await openPage(theme);
        try {
          await openView(page, "translate", FAKE_VIEW_OPTIONS);
          const closed = (await page.evaluate(readOutlineLayout)) as OutlineReading;
          expect(closed.right, "译文栏没开").not.toBeNull();
          expect(closed.panel, "没点「书签」时栏不该在").toBeNull();
          expect(closed.toggleActive).toBe(false);
          const paneWidths = [closed.left!.width, closed.right!.width];

          await page.locator(tid("outline-toggle")).click();
          await page.waitForTimeout(300);
          const floating = (await page.evaluate(readOutlineLayout)) as OutlineReading;
          expect(floating.toggleActive).toBe(true);
          expect(floating.panel, "并排时点「书签」，栏没出来").not.toBeNull();
          expect(floating.panel!.classes).toContain("is-floating");
          expect(floating.panel!.position, "并排时书签栏该是浮层").toBe("absolute");
          expect(floating.panel!.zIndex).toBe("5");
          // 铺在原文栏左缘、上下贴满阅读区。
          expect(Math.abs(floating.panel!.left - floating.body!.left)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(floating.panel!.top - floating.body!.top)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(floating.panel!.bottom - floating.body!.bottom)).toBeLessThanOrEqual(0.5);
          expect(floating.panel!.width).toBe(220);
          // 铺画布色：不透明。
          expect(
            floating.panel!.backgroundColor.startsWith("rgba") &&
              floating.panel!.backgroundColor.endsWith(", 0)"),
          ).toBe(false);
          // 两栏的宽度一格没变（浮层不占宽度）。
          expect([floating.left!.width, floating.right!.width]).toEqual(paneWidths);

          // 点一条书签（同一个页码可能有好几条书签，取第一条）：翻过去；浮层保持打开
          // （v0.4.3/A1，覆盖 A3 的「点完收起」），两栏宽度照旧。
          const item = floating.firstItemTestid;
          expect(item, "书签栏里没有条目").toBeTruthy();
          const targetPage = Number(/outline-item-(\d+)/u.exec(item!)?.[1] ?? 0);
          await page.locator(tid(item!)).first().click();
          await page.waitForTimeout(400);
          const navigated = (await page.evaluate(readOutlineLayout)) as OutlineReading;
          expect(navigated.panel, "点了书签，浮层不该收起（v0.4.3/A1）").not.toBeNull();
          expect(navigated.panel!.classes).toContain("is-floating");
          expect(navigated.toggleActive).toBe(true);
          expect([navigated.left!.width, navigated.right!.width]).toEqual(paneWidths);
          if (targetPage > 0) expect(navigated.page).toBe(`${targetPage} / 15`);

          // 手动收起照旧（「书签」钮）；再点开还在；最后关掉，溢出量的是收起后的状态。
          await page.locator(tid("outline-toggle")).click();
          await page.waitForTimeout(250);
          expect(((await page.evaluate(readOutlineLayout)) as OutlineReading).panel).toBeNull();
          await page.locator(tid("outline-toggle")).click();
          await page.waitForTimeout(250);
          expect(((await page.evaluate(readOutlineLayout)) as OutlineReading).panel).not.toBeNull();
          await page.locator(tid("outline-toggle")).click();
          await page.waitForTimeout(250);

          const report = await page.evaluate(measureOverflow);
          await saveEvidence(page, fileStem, { closed, floating, navigated }, report, pageErrors);
          expect(
            report.findings,
            `${theme} 主题下有 ${report.findings.length} 处问题\n${formatFindings(report)}`,
          ).toEqual([]);
          expect(pageErrors).toEqual([]);

          // 对照：不并排时书签栏是常驻侧栏——在文档流里，占掉 220px。
          await openView(page, "reader", FAKE_VIEW_OPTIONS);
          const noTranslate = (await page.evaluate(readOutlineLayout)) as OutlineReading;
          expect(noTranslate.right).toBeNull();
          await page.locator(tid("outline-toggle")).click();
          await page.waitForTimeout(300);
          const docked = (await page.evaluate(readOutlineLayout)) as OutlineReading;
          expect(docked.panel, "不并排时点「书签」，栏没出来").not.toBeNull();
          expect(docked.panel!.classes ?? "").not.toContain("is-floating");
          expect(docked.panel!.position).toBe("static");
          expect(docked.left!.width).toBeCloseTo(noTranslate.left!.width - 220, 0);
        } catch (error) {
          await saveFailureState(page, fileStem, error);
          throw error;
        } finally {
          await context.close();
        }
      }, 180_000);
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

  /**
   * 开着文献时点「一起科研吧」之后的版面（整段送进页面执行，不引用模块里的东西）：
   * 首页与中栏的盒子、被盖住的阅读器、输入框与历史会话区的盒子。
   */
  function readHomeCover() {
    const rect = (el: Element | null) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        right: r.right,
        bottom: r.bottom,
      };
    };
    const home = document.querySelector('[data-testid="home-view"]');
    const pane = document.querySelector('[data-testid="reader-pane"]');
    const reader = document.querySelector(".pdf-reader");
    const style = home ? getComputedStyle(home) : null;
    return {
      home: rect(home),
      pane: rect(pane),
      reader: rect(reader),
      readerCovered: reader?.classList.contains("covered") ?? null,
      readerVisibility: reader ? getComputedStyle(reader).visibility : null,
      title: document.querySelector(".home-title")?.textContent ?? "",
      composer: rect(document.querySelector('[data-testid="home-composer"]')),
      input: rect(document.querySelector('[data-testid="home-input"]')),
      history: rect(document.querySelector('[data-testid="home-history"]')),
      position: style?.position ?? null,
      zIndex: style?.zIndex ?? null,
      backgroundColor: style?.backgroundColor ?? null,
      clientHeight: home?.clientHeight ?? 0,
      scrollHeight: home?.scrollHeight ?? 0,
    };
  }

  describe("A4 开着文献点「一起科研吧」：首页铺满中间区、盖住阅读器（v0.4.5 验收第 10 条）", () => {
    for (const theme of THEMES) {
      const fileStem = `v045r-a4-home-cover-${theme}`;
      it(`${theme === "dark" ? "深色" : "浅色"}：首页与中栏一样大，输入框 / 历史会话在视口里；阅读器被盖住仍挂着，回列表后原样露出`, async () => {
        const { context, page, pageErrors } = await openPage(theme);
        try {
          await openView(page, "reader", FAKE_VIEW_OPTIONS);
          const readerBefore = (await page.evaluate(readHomeCover)).reader;
          expect(readerBefore, "阅读器没开").not.toBeNull();
          await page.locator(tid("sidebar-home-entry")).click();
          await waitFor(page, "首页", () => !!document.querySelector('[data-testid="home-view"]'));
          await page.waitForTimeout(300);
          const cover = (await page.evaluate(readHomeCover)) as ReturnType<typeof readHomeCover>;
          // 首页是盖住中栏的整页视图：铺满中栏、不透明、压在阅读器上。
          expect(cover.position).toBe("absolute");
          expect(cover.zIndex).toBe("2");
          const background = cover.backgroundColor ?? "";
          expect(
            background === "" ||
              background === "transparent" ||
              (background.startsWith("rgba") && background.endsWith(", 0)")),
            "首页底色要不透明，不然被盖住的阅读器透出来",
          ).toBe(false);
          expect(cover.home).not.toBeNull();
          expect(cover.pane).not.toBeNull();
          expect(Math.abs(cover.home!.height - cover.pane!.height)).toBeLessThanOrEqual(1);
          expect(Math.abs(cover.home!.top - cover.pane!.top)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(cover.home!.left - cover.pane!.left)).toBeLessThanOrEqual(0.5);
          expect(
            cover.clientHeight,
            "首页自己不被压矮（原先只剩标题那一截 84px）",
          ).toBeGreaterThanOrEqual(cover.pane!.height - 1);
          // 标题、输入框、历史会话区都在首页的盒子里、都在视口里。
          expect(cover.title).toContain("一起科研吧");
          for (const [name, box] of [
            ["输入框", cover.composer],
            ["输入区", cover.input],
            ["历史会话", cover.history],
          ] as const) {
            expect(box, `${name}没渲染`).not.toBeNull();
            expect(box!.height, `${name}被压扁`).toBeGreaterThan(20);
            expect(box!.top, `${name}伸出首页顶`).toBeGreaterThanOrEqual(cover.home!.top);
            expect(box!.bottom, `${name}伸出首页底`).toBeLessThanOrEqual(cover.home!.bottom);
          }
          // 阅读器只是被盖住（visibility: hidden），没有卸载。
          expect(cover.readerCovered).toBe(true);
          expect(cover.readerVisibility).toBe("hidden");
          expect(
            Math.abs((cover.reader?.height ?? 0) - (readerBefore?.height ?? 0)),
          ).toBeLessThanOrEqual(1);

          const report = await page.evaluate(measureOverflow);
          await saveEvidence(page, fileStem, { cover, report }, report, pageErrors);
          expect(
            report.findings,
            `${theme} 主题下有 ${report.findings.length} 处问题\n${formatFindings(report)}`,
          ).toEqual([]);
          expect(pageErrors).toEqual([]);

          // 点左栏树里正在读的那一篇（阅读时范围钮不切视图）：阅读器原样露出（盖住时没卸载、没重建）。
          await page.locator(tid("tree-paper-1")).click();
          await waitFor(
            page,
            "阅读器露出",
            () =>
              !!document.querySelector(".pdf-reader") &&
              !document.querySelector(".pdf-reader")!.classList.contains("covered"),
          );
          await page.waitForTimeout(300);
          const back = (await page.evaluate(readHomeCover)) as ReturnType<typeof readHomeCover>;
          expect(back.home, "回阅读器后首页该撤掉").toBeNull();
          expect(back.readerCovered).toBe(false);
          expect(back.readerVisibility).toBe("visible");
          expect(back.reader?.height, "阅读器还是原来那么大").toBeCloseTo(readerBefore!.height, 0);
        } catch (error) {
          await saveFailureState(page, fileStem, error);
          throw error;
        } finally {
          await context.close();
        }
      }, 180_000);
    }
  });
});
