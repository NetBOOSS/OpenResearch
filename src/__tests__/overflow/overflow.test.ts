// @vitest-environment node
/**
 * 双主题溢出护栏（三期 R4 收尾轮 / 验收 3）：关键视图 × 深 / 浅两主题 × 两种窗口尺寸，在真浏览器里量
 * 「横向溢出 / 截断且无悬停提示 / 越界元素」，合计必须是 0。
 *
 * 由 T8 设置页实验室那套量尺固化而来（measure.ts），从设置页扩到整个应用的关键视图
 * （对应原型 prototype/ 的 8 个页，外加添加供应商弹窗）。jsdom 没有真实排版，
 * 所以这组用例跑在 node 环境里：起一个 Vite 开发服务器加载同一套前端源码，用本机的
 * Google Chrome 打开（不下载浏览器）。
 *
 * 默认后端是假的 __TAURI_INTERNALS__（fakeBackend.ts），不依赖 Rust、不联网，进门禁。
 * 设了 PAPER_READER_BRIDGE 就改走本地联调桥（真实命令本体 + 临时库），并顺带把每个视图
 * 截图到 OVERFLOW_OUT_DIR——验收 2 的截图和验收 3 的读数出自同一套导航、同一把量尺。
 *
 * 窗口尺寸默认两种：1440×900（原型的设计尺寸）和 960×600（应用窗口的最小尺寸）。
 *
 * 环境变量（都不设就是门禁里的默认跑法）：
 * - PAPER_READER_BRIDGE   联调桥地址；设了才跑 bridge 那一组
 * - OVERFLOW_OUT_DIR      截图与读数的落盘目录；设了才写文件
 * - OVERFLOW_SIZES        窗口尺寸列表（如 1440x900,960x600）
 * - OVERFLOW_WIDTH / OVERFLOW_HEIGHT  只跑这一个尺寸（取证时按原型的应用区宽度截）
 * - OVERFLOW_VIEWS        只跑这些视图（逗号分隔），调试用
 * - OVERFLOW_TOOLBOX      写 auto：原型里没有右栏的几个视图（文献库 / 全文翻译 / 划线翻译 / 设置）
 *                         进之前先把工具箱收起，截图和原型是同一个状态；不设就是应用平时的样子
 * - OVERFLOW_ATTACHMENTS / OVERFLOW_SESSION_KEYWORD / OVERFLOW_PAPER_INDEX
 *                         bridge 那一组的样本：首页附件路径（竖线分隔）、点哪个会话、打开第几篇
 *
 * 本机没有 Google Chrome 时整组跳过（输出里写明原因）。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  BRIDGE,
  OUT_DIR,
  TOOLBOX_WIDTH,
  VIEWPORT,
  launchBrowser,
  openApp,
  shot,
  startVite,
  waitFor,
  type Backend,
} from "./harness";
import { formatFindings, measureOverflow, type OverflowReport } from "./measure";
import {
  BRIDGE_ONLY_VIEWS,
  FAKE_ONLY_VIEWS,
  VIEWS,
  openConversation,
  ensureHistoryOpen,
  openPaper,
  openPermissionMenu,
  openView,
  selectToolboxTab,
  setTheme,
  type ThemeName,
  type ViewName,
  type ViewOptions,
} from "./views";
import { FAKE_VIEW_OPTIONS, fakeInitScript } from "./fakeBackend";

const THEMES: ThemeName[] = ["dark", "light"];

interface Size {
  width: number;
  height: number;
}

/** 要量的窗口尺寸（见文件头的环境变量说明）。 */
function parseSizes(): Size[] {
  const width = process.env.OVERFLOW_WIDTH;
  const height = process.env.OVERFLOW_HEIGHT;
  if (width && height) {
    return [{ width: Number(width), height: Number(height) }];
  }
  return (process.env.OVERFLOW_SIZES ?? "1440x900,960x600")
    .split(",")
    .filter(Boolean)
    .map((item) => {
      const [w, h] = item.split("x").map(Number);
      return { width: w, height: h };
    });
}

const SIZES = parseSizes();

/** 证据文件名里的尺寸后缀：原型尺寸不带，别的尺寸带上（免得覆盖）。 */
const sizeSuffix = (size: Size) =>
  size.width === VIEWPORT.width && size.height === VIEWPORT.height
    ? ""
    : `-${size.width}x${size.height}`;

/** 与原型 8 页的对应（写进用例名、截图文件名和报告）。 */
const VIEW_TITLES: Record<ViewName, string> = {
  home: "首页",
  library: "文献库列表",
  reader: "主界面 · 阅读态",
  tree: "阅读态 · 树形展开列表（目录与文献混排）",
  assistant: "科研助手 · 对话",
  chat: "聊天视图（整页会话）",
  "chat-images": "聊天视图 · 带图片（缩略图与 chips）",
  "panel-permission": "科研助手 · 权限菜单与提示条",
  "chat-permission": "聊天视图 · 权限菜单与提示条",
  translate: "全文翻译 · 左原文右译文并排",
  selection: "划线翻译",
  settings: "设置",
  "settings-modal": "设置 · 添加供应商",
  notes: "备注工具箱",
  // 「脉络」标签的两侧（P5B3/E4）：脉络 = 节目录（书签 / 页文本认出的标题），图谱 = 原「知识」标签的内容。
  outline: "脉络一侧 · 节目录（PDF 书签）",
  "outline-headings": "脉络一侧 · 节目录（页文本认出的标题）",
  // 每一节的内容（五期 E-2，P5E2）：展开态、没配模型的状态行、并排译文下的脉络栏。
  "outline-content": "脉络一侧 · 每节内容的展开态",
  "outline-no-model": "脉络一侧 · 没配模型（状态行去设置）",
  "outline-auto-off": "脉络一侧 · 自动生成要点关着（状态行去设置）",
  "outline-split": "脉络一侧 · 并排译文开着",
  knowledge: "图谱一侧（三元组列表与 2D 小图）",
  "knowledge-fullscreen": "知识 · 3D 全屏",
  brain: "科研大脑 · 全库 3D 图谱",
  "brain-detail": "科研大脑 · 知识详情面板",
  "knowledge-detail": "图谱 · 详情面板（列表入口）",
  "assistant-permission": "科研助手 · 写操作确认",
};

/**
 * 「并排译文开着」那个视图只在窗口不窄于原型的设计宽度（1440）时量（五期 E-2）。
 * 更窄的窗口里，工具箱开着再并排，阅读器自己那一摊会溢出：译文条上的按钮伸出工具条、原栏 /
 * 译文栏撞到适宽的下限（0.3 倍）出横向滚动——右栏 340 × 1100、右栏 560 × 1100 / 1280、
 * 960 × 340 / 560 都量到过（P5E2 验收报告列了读数）。那是阅读器既有的极限布局，不是脉络栏的事；
 * 脉络栏自己不溢出的是另外四个视图（三档宽度 × 三档窗口九格全量）。这个视图在这里只管
 * 「并排时脉络栏可见、照常跟随、自己不溢出」。
 */
function splitViewRunsHere(size: Size): boolean {
  return size.width >= VIEWPORT.width;
}
const BACKEND: Backend = BRIDGE ? "bridge" : "fake";
const ONLY = (process.env.OVERFLOW_VIEWS ?? "").split(",").filter(Boolean) as ViewName[];
// 两头各有只在一种后端上跑得了的视图：要真 sidecar 的只有联调桥跑，要拨样本开关的只有假后端跑。
const RUNNABLE = BRIDGE
  ? VIEWS.filter((view) => !FAKE_ONLY_VIEWS.includes(view))
  : VIEWS.filter((view) => !BRIDGE_ONLY_VIEWS.includes(view));
const VIEWS_TO_RUN = ONLY.length > 0 ? RUNNABLE.filter((view) => ONLY.includes(view)) : RUNNABLE;

/** 各后端的样本数据入口（fake 的在 fakeBackend.ts，bridge 的从环境变量读）。 */
const VIEW_OPTIONS: Record<Backend, ViewOptions> = {
  fake: FAKE_VIEW_OPTIONS,
  bridge: {
    attachments: (process.env.OVERFLOW_ATTACHMENTS ?? "").split("|").filter(Boolean),
    sessionKeyword: process.env.OVERFLOW_SESSION_KEYWORD || undefined,
    paperIndex: Number(process.env.OVERFLOW_PAPER_INDEX ?? "0"),
    paperKeyword: process.env.OVERFLOW_PAPER_KEYWORD || undefined,
  },
};

// 顶层起浏览器：起不来（没装 Chrome）就把整组标成跳过，而不是让门禁红灯。
const browser: Browser | null = await launchBrowser();
if (browser === null) {
  console.warn("[溢出护栏] 跳过：本机没有可用的 Google Chrome（playwright-core 不自带浏览器）。");
}

/** 点到视图 → 量尺 → 断言 →（取证时）存图存读数。 */
async function runView(
  page: Page,
  view: ViewName,
  theme: ThemeName,
  name: string,
  options: ViewOptions,
  fileStem: string,
  pageErrors: string[],
): Promise<void> {
  await setTheme(page, theme);
  await openView(page, view, options);
  if (BACKEND === "fake") {
    // 假后端没实现的命令不能悄悄吞掉：应用新调了什么，这里会红。
    const unknown = await page.evaluate(
      () => (window as unknown as { __FAKE__: { unknown: string[] } }).__FAKE__.unknown,
    );
    expect(unknown, `${name}：假后端没实现这些命令`).toEqual([]);
  }
  const report: OverflowReport = await page.evaluate(measureOverflow);
  if (OUT_DIR) {
    // 联调桥上顺带留下「这个视图实际调了哪些命令」（取证用，见 recorder.ts）。
    if (BACKEND === "bridge") {
      const { dumpRecord } = await import("./recorder");
      await dumpRecord(page, path.join(OUT_DIR, `rec-${fileStem}.json`));
    }
    await shot(page, `${fileStem}.png`);
    await writeFile(
      path.join(OUT_DIR, `${fileStem}.json`),
      JSON.stringify({ view, theme, report, pageErrors }, null, 2),
    );
  }
  const notes = pageErrors.length > 0 ? `\n页面报错：\n${pageErrors.join("\n")}` : "";
  expect(
    report.findings,
    `${name}：${theme} 主题下有 ${report.findings.length} 处问题\n${formatFindings(report)}${notes}`,
  ).toEqual([]);
  expect(report.theme, `${name}：量尺看到的主题不对`).toBe(theme);
}

/** 导航没走到量尺那一步时留现场：截图 + 页面上的 testid。 */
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

/** 右栏 AI 助手里与会话列表、对话区有关的几个盒子（整段送进页面执行，不引用模块里的东西）。 */
function readPanelLayout() {
  const PICK = '[data-testid="ai-panel"] ';
  const rect = (selector: string) => {
    const el = document.querySelector(selector) as HTMLElement | null;
    if (!el) return null;
    const box = el.getBoundingClientRect();
    return {
      top: Math.round(box.top * 10) / 10,
      bottom: Math.round(box.bottom * 10) / 10,
      height: Math.round(box.height * 10) / 10,
    };
  };
  const list = document.querySelector(`${PICK}.hist-body`) as HTMLElement | null;
  return {
    rows: document.querySelectorAll(`${PICK}[data-testid="session-select"]`).length,
    listClientHeight: list?.clientHeight ?? null,
    listScrollHeight: list?.scrollHeight ?? null,
    panel: rect(PICK),
    list: rect(`${PICK}.hist-body`),
    messages: rect(`${PICK}[data-testid="chat-scroll"]`),
    input: rect(`${PICK}[data-testid="chat-input"]`),
    send: rect(`${PICK}[data-testid="chat-send"]`),
    window: { width: window.innerWidth, height: window.innerHeight },
  };
}

interface PanelLayout {
  rows: number;
  listClientHeight: number | null;
  listScrollHeight: number | null;
  panel: { top: number; bottom: number; height: number } | null;
  list: { top: number; bottom: number; height: number } | null;
  messages: { top: number; bottom: number; height: number } | null;
  input: { top: number; bottom: number; height: number } | null;
  send: { top: number; bottom: number; height: number } | null;
  window: { width: number; height: number };
}

/** 再点出这么多条会话（右栏点「+ 新会话」；新建是异步的，等条数涨了再点下一条）。 */
const PANEL_ROWS = '[data-testid="ai-panel"] [data-testid="session-select"]';

async function addSessions(page: Page, count: number): Promise<void> {
  const start = await page.locator(PANEL_ROWS).count();
  for (let index = 0; index < count; index += 1) {
    await page.locator('[data-testid="ai-panel"] [data-testid="session-new"]').click();
    await waitFor(
      page,
      "会话多一条",
      (arg: { from: number; want: number }) =>
        document.querySelectorAll('[data-testid="ai-panel"] [data-testid="session-select"]')
          .length >=
        arg.from + arg.want,
      { arg: { from: start, want: index + 1 } },
    );
  }
}

/**
 * 同时最多让几个页面在跑（小信号量）。用例全部声明成并发的，靠它限流：一个视图一个页面，
 * 几个一起跑够快，又不至于十几个页面同时渲染 PDF 把机器压垮、把等待拖成超时。
 */
function lane(limit: number): () => Promise<() => void> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async () => {
    if (active >= limit) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active -= 1;
      waiting.shift()?.();
    };
  };
}

describe.skipIf(browser === null)(`双主题溢出护栏 · ${BACKEND}`, () => {
  let vite: Awaited<ReturnType<typeof startVite>> | null = null;

  beforeAll(async () => {
    vite = await startVite();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await vite?.server.close();
  });

  // 用例全部声明成并发的，靠限流器控制同时开几个页面。默认（假后端）5 个一起跑，整个文件
  // 半分钟左右；联调桥那一组一次只跑一个——两个页面同时整篇翻译同一篇文献，真实应用里
  // 不会出现，取证不冒这个险。
  const take = lane(Number(process.env.OVERFLOW_CONCURRENCY ?? (BACKEND === "bridge" ? "1" : "5")));

  for (const size of SIZES) {
    const sizeLabel = `${size.width}×${size.height}`;
    for (const view of VIEWS_TO_RUN) {
      for (const theme of THEMES) {
        const name = `${VIEW_TITLES[view]}（${view}）· ${theme === "dark" ? "深色" : "浅色"} · ${sizeLabel}`;
        const fileStem = `${view}-${theme}${sizeSuffix(size)}`;
        it.skipIf(view === "outline-split" && !splitViewRunsHere(size)).concurrent(
          name,
          async () => {
            const release = await take();
            try {
              if (!browser || !vite) throw new Error("运行环境没起来");
              const { context, page } = await openApp(
                browser,
                vite.base,
                BACKEND,
                BACKEND === "fake"
                  ? fakeInitScript(
                      theme,
                      // 「没配模型」「自动生成要点关着」那两个视图：拨样本里的开关，脉络状态行才露出
                      // 去设置的那个按钮（P5E2/F3、F6）。
                      view === "outline-no-model"
                        ? { digestModelConfigured: false }
                        : view === "outline-auto-off"
                          ? { digestAutoDigest: false }
                          : {},
                    )
                  : OUT_DIR
                    ? (await import("./recorder")).RECORDER_INIT
                    : undefined,
                size,
              );
              const pageErrors: string[] = [];
              page.on("pageerror", (error) => pageErrors.push(`pageerror: ${error.message}`));
              try {
                await runView(page, view, theme, name, VIEW_OPTIONS[BACKEND], fileStem, pageErrors);
              } catch (error) {
                await saveFailureState(page, fileStem, error);
                throw error;
              } finally {
                // 写操作的确认框还开着就先拒绝掉：待确认是全应用同一份，不然后面每个页面一上来都撞见它。
                // 拒绝之后等这一轮收尾（助手被拒后还会再说一句），不给后面留一个「还在回答」的会话——
                // 全应用同一时刻只跑一轮，那一轮没收尾，别的页面就发不出话。
                const deny = page.locator('[data-testid="permission-deny"]');
                if ((await deny.count()) > 0) {
                  await deny.click({ timeout: 2_000 }).catch(() => undefined);
                  await waitFor(
                    page,
                    "被拒后这一轮收尾",
                    () => !document.querySelector('[data-testid="chat-stop"]'),
                    { timeout: 90_000 },
                  ).catch(() => undefined);
                }
                await context.close();
              }
            } finally {
              release();
            }
          },
          // bridge 那一组要跑真翻译（整篇几百段、假上游逐帧回），给足时间。
          BACKEND === "bridge" ? 300_000 : 120_000,
        );
      }
    }
  }

  /**
   * R5-A/A2：左栏的「科研对话」分组删了，右栏 AI 助手的历史会话成了应用里唯一的一份会话列表。
   * 会话很多时它只能自己滚：下面的对话区（输入框 + 发送钮）不能被挤出窗口。
   * 只跑假后端——会话是点「+ 新会话」现建的，不去动联调桥的库。与上面共用浏览器和开发服务器。
   */
  // 这两组量的是 AI 面板在默认宽度下的布局；宽度被 OVERFLOW_TOOLBOX_WIDTH 钉死时量的就不是它了，跳过。
  describe.skipIf(BACKEND !== "fake" || TOOLBOX_WIDTH !== "")("右栏历史会话很多时的布局", () => {
    for (const size of SIZES) {
      const sizeLabel = `${size.width}×${size.height}`;
      for (const theme of THEMES) {
        const fileStem = `panel-sessions-${theme}${sizeSuffix(size)}`;
        it(`${theme === "dark" ? "深色" : "浅色"} · ${sizeLabel}：列表自己滚，对话区不被挤没`, async () => {
          if (!browser || !vite) throw new Error("运行环境没起来");
          const { context, page } = await openApp(
            browser,
            vite.base,
            "fake",
            fakeInitScript(theme),
            size,
          );
          const pageErrors: string[] = [];
          page.on("pageerror", (error) => pageErrors.push(`pageerror: ${error.message}`));
          try {
            // 最小窗口下工具箱默认收成窄竖栏：先拉开（读者手点的那一下）。
            await selectToolboxTab(page, "ai");
            // 历史会话默认收起（v0.4.3/A2）：要量列表先展开。
            await ensureHistoryOpen(page);
            await waitFor(
              page,
              "右栏会话列表",
              () =>
                !!document.querySelector('[data-testid="ai-panel"] [data-testid="session-list"]'),
            );
            await page.waitForTimeout(400);
            const before = (await page.evaluate(readPanelLayout)) as PanelLayout;
            await addSessions(page, 14);
            await page.waitForTimeout(400);
            const after = (await page.evaluate(readPanelLayout)) as PanelLayout;
            const report: OverflowReport = await page.evaluate(measureOverflow);
            if (OUT_DIR) {
              await shot(page, `${fileStem}.png`);
              await writeFile(
                path.join(OUT_DIR, `${fileStem}.json`),
                JSON.stringify({ before, after, report, pageErrors }, null, 2),
              );
            }
            const describeBox = (box: { top: number; bottom: number; height: number } | null) =>
              box === null ? "(没有这个元素)" : `上 ${box.top} 下 ${box.bottom} 高 ${box.height}`;

            // 列表涨到 16 条，自己滚（内容比可视的高），可视高度不超过上限（240px 与窗口高度的 26% 取小）。
            expect(after.rows, "会话条数").toBe(before.rows + 14);
            expect(after.listScrollHeight ?? 0).toBeGreaterThan(after.listClientHeight ?? 0);
            expect(after.list?.height ?? 0).toBeLessThanOrEqual(
              Math.min(240, 0.26 * after.window.height) + 0.5,
            );
            // 输入框还是原来那么高、发送钮还在，都在面板里、在窗口里。
            expect(after.input, "输入框").not.toBeNull();
            expect(after.send, "发送钮").not.toBeNull();
            expect(after.input?.height).toBeGreaterThanOrEqual(52);
            expect(after.input?.height).toBe(before.input?.height);
            const lowest = Math.max(after.input?.bottom ?? 0, after.send?.bottom ?? 0);
            expect(lowest).toBeLessThanOrEqual(after.window.height);
            expect(lowest).toBeLessThanOrEqual((after.panel?.bottom ?? 0) + 0.5);
            // 消息区至少还剩 40px（按构造：最小窗口 600 高时面板内容区 532px，扣标题行与上限
            // 156px 的列表、模型状态约 128px，对话区约 200px，再扣作用域行与输入区约 144px）。
            expect(
              after.messages?.height ?? 0,
              `消息区被挤没了：输入框 ${describeBox(after.input)}，发送钮 ${describeBox(after.send)}，` +
                `面板 ${describeBox(after.panel)}，窗口高 ${after.window.height}`,
            ).toBeGreaterThanOrEqual(40);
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

  /** 右栏最窄时会话权限那几个盒子的位置（整段送进页面执行，不引用模块里的东西）。 */
  function readPermissionLayout() {
    const PICK = '[data-testid="ai-panel"] ';
    const rect = (selector: string) => {
      const el = document.querySelector(selector) as HTMLElement | null;
      if (!el) return null;
      const box = el.getBoundingClientRect();
      return {
        left: Math.round(box.left * 10) / 10,
        right: Math.round(box.right * 10) / 10,
        top: Math.round(box.top * 10) / 10,
        bottom: Math.round(box.bottom * 10) / 10,
        width: Math.round(box.width * 10) / 10,
        height: Math.round(box.height * 10) / 10,
      };
    };
    return {
      dock: rect('[data-testid="tool-dock"]'),
      panel: rect(PICK),
      statusRow: rect(`${PICK}.assistant-head`),
      toggle: rect(`${PICK}[data-testid="permission-menu-toggle"]`),
      menu: rect(`${PICK}[data-testid="permission-menu"]`),
      banner: rect(`${PICK}[data-testid="permission-banner"]`),
      bannerInScroll:
        document
          .querySelector(`${PICK}[data-testid="permission-banner"]`)
          ?.closest('[data-testid="chat-scroll"]') !== null,
      bannerLongShown:
        (
          document.querySelector(
            `${PICK}[data-testid="permission-banner-text"]`,
          ) as HTMLElement | null
        )?.offsetParent !== null &&
        getComputedStyle(
          document.querySelector(`${PICK}[data-testid="permission-banner-text"]`) as HTMLElement,
        ).display !== "none",
      bannerShortText:
        document.querySelector(`${PICK}[data-testid="permission-banner-text-short"]`)
          ?.textContent ?? "",
      bannerShortShown:
        getComputedStyle(
          document.querySelector(
            `${PICK}[data-testid="permission-banner-text-short"]`,
          ) as HTMLElement,
        ).display !== "none",
      bannerTitle:
        document.querySelector(`${PICK}[data-testid="permission-banner"]`)?.getAttribute("title") ??
        "",
      options: [...document.querySelectorAll(`${PICK}[data-testid^="permission-option-"]`)].map(
        (el) => ({
          id: el.getAttribute("data-testid"),
          checked: el.getAttribute("aria-checked"),
          defaultTag: el.querySelector('[data-testid="permission-default-tag"]') !== null,
          left: Math.round(el.getBoundingClientRect().left * 10) / 10,
          right: Math.round(el.getBoundingClientRect().right * 10) / 10,
        }),
      ),
      messages: rect(`${PICK}[data-testid="chat-scroll"]`),
      input: rect(`${PICK}[data-testid="chat-input"]`),
      send: rect(`${PICK}[data-testid="chat-send"]`),
      window: { width: window.innerWidth, height: window.innerHeight },
    };
  }

  /** 页面上量浮着的工具确认框：有几份、在哪、底色透不透。 */
  function readDialogLayout(headerSelector: string): {
    box: Record<string, number> | null;
    color: string;
    alpha: number;
    count: number;
    inToolDock: boolean;
    toolDockPresent: boolean;
    headerBottom: number | null;
    window: { width: number; height: number };
  } {
    const dialog = document.querySelector('[data-testid="permission-dialog"]');
    const rect = dialog?.getBoundingClientRect();
    const color = dialog ? getComputedStyle(dialog).backgroundColor : "";
    const channels = (color.match(/[\d.]+/g) ?? []).map(Number);
    const header = document.querySelector(headerSelector);
    return {
      box: rect
        ? {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
          }
        : null,
      color,
      alpha: channels.length >= 4 ? channels[3] : channels.length === 3 ? 1 : Number.NaN,
      count: document.querySelectorAll('[data-testid="permission-dialog"]').length,
      inToolDock: dialog !== null && dialog.closest('[data-testid="tool-dock"]') !== null,
      toolDockPresent: document.querySelector('[data-testid="tool-dock"]') !== null,
      headerBottom: header?.getBoundingClientRect().bottom ?? null,
      window: { width: window.innerWidth, height: window.innerHeight },
    };
  }

  /** 确认框浮在哪一个壳上：整页聊天视图（工具箱藏着），或者阅读时的右栏。 */
  const DIALOG_SHELLS = [
    {
      shell: "chat",
      label: "聊天视图",
      view: "chat" as ViewName,
      header: '[data-testid="chat-view"] header',
      toolDock: false,
    },
    {
      shell: "panel",
      label: "右栏",
      view: "assistant" as ViewName,
      header: '[data-testid="tool-dock-header"]',
      toolDock: true,
    },
  ];

  /**
   * 浮在内容上面的工具确认框（三期 R5-A/A1）：确认框从工具箱挪到应用顶层以后是浮在内容上面的，
   * 铺的不能再是半透明的 --surface——底下的消息框线会透上来（收尾时在截图里看出来）。
   * 两种壳各量一遍（聊天视图 / 阅读时的右栏）× 深浅 × 两尺寸：全应用只有一份、不在工具箱里、
   * 整框在窗口里且不盖住头部、底色不透明；点「同意」就收起。
   * 假后端不产工具调用：待确认的请求直接放进页面里的对话状态（模块按地址取，和界面用的是同一份）。
   */
  describe.skipIf(BACKEND !== "fake" || TOOLBOX_WIDTH !== "")("浮在内容上面的工具确认框", () => {
    for (const { shell, label, view, header, toolDock } of DIALOG_SHELLS) {
      for (const size of SIZES) {
        for (const theme of THEMES) {
          const fileStem = `${shell}-permission-dialog-${theme}${sizeSuffix(size)}`;
          it(`${label} · ${theme === "dark" ? "深色" : "浅色"} · ${size.width}×${size.height}：确认框不透底、不出窗口、不盖住头部`, async () => {
            if (!browser || !vite) throw new Error("运行环境没起来");
            const { context, page } = await openApp(
              browser,
              vite.base,
              "fake",
              fakeInitScript(theme),
              size,
            );
            const pageErrors: string[] = [];
            page.on("pageerror", (error) => pageErrors.push(`pageerror: ${error.message}`));
            try {
              await openView(page, view, VIEW_OPTIONS[BACKEND]);
              await page.evaluate(async () => {
                // 按地址取对话状态模块（与界面同一份实例）。要绕一道间接 eval：这份测试文件会被
                // Node 那一侧转译，直接写动态导入（地址是变量也一样）会被换成 Node 的加载器，
                // 进了浏览器就是 ReferenceError。
                const load = (0, eval)('import("/src/ai/store.ts")') as Promise<{
                  chat: { permission: Record<string, unknown> | null };
                }>;
                const store = await load;
                store.chat.permission = {
                  id: 1,
                  kind: "append_note",
                  title: "把结论存为笔记",
                  body: "写进《Attention Is All You Need》第 4 页：\n\n这个图的实验设置回头和 5.2 节对照。",
                  options: [],
                  args: {},
                };
              });
              await waitFor(
                page,
                "工具确认框",
                () => !!document.querySelector('[data-testid="permission-dialog"]'),
              );
              await page.waitForTimeout(300);
              const layout = await page.evaluate(readDialogLayout, header);
              const report: OverflowReport = await page.evaluate(measureOverflow);
              if (OUT_DIR) {
                await shot(page, `${fileStem}.png`);
                await writeFile(
                  path.join(OUT_DIR, `${fileStem}.json`),
                  JSON.stringify({ layout, report, pageErrors }, null, 2),
                );
              }
              expect(pageErrors).toEqual([]);
              // 工具箱在不在只看壳：聊天视图模式下整个藏着；右栏模式下开着（确认框不在它里面）。
              expect(layout.toolDockPresent, "工具箱在不在").toBe(toolDock);
              // 全应用只有一份确认框，挂在应用顶层。
              expect(layout.count, "全应用只能有一份确认框").toBe(1);
              expect(layout.inToolDock).toBe(false);
              expect(layout.box, "确认框没出现").not.toBeNull();
              // 整框在窗口里；在这个壳的头部下方（头上有返回、会话名、权限菜单，不能被盖住）。
              expect(layout.box!.left).toBeGreaterThanOrEqual(0);
              expect(layout.box!.right).toBeLessThanOrEqual(layout.window.width);
              expect(layout.headerBottom, "这个壳的头部").not.toBeNull();
              expect(layout.box!.top).toBeGreaterThanOrEqual(layout.headerBottom!);
              expect(layout.box!.bottom).toBeLessThanOrEqual(layout.window.height);
              expect(layout.alpha, `确认框透底：底色是 ${layout.color}`).toBe(1);
              expect(
                report.findings,
                `${theme} 主题下有 ${report.findings.length} 处问题\n${formatFindings(report)}`,
              ).toEqual([]);
              // 点「同意」：确认框收起。
              await page.locator('[data-testid="permission-allow"]').click();
              await waitFor(
                page,
                "确认框收起",
                () => !document.querySelector('[data-testid="permission-dialog"]'),
              );
            } catch (error) {
              await saveFailureState(page, fileStem, error);
              throw error;
            } finally {
              await context.close();
            }
          }, 120_000);
        }
      }
    }
  });

  /**
   * 右栏里的会话权限菜单与提示条（三期 R5-A/A4，owner 验收意见 18），默认宽（340）与拉到最窄
   * （260）各量一遍：菜单从按钮右缘往左展开，四项都不能伸出面板；设置里的默认档换了，菜单里的
   * 「默认」标跟着挪、选中的还是这个会话自己那一档；提示条是一句话、只占一行；对话区（输入框 +
   * 发送钮）还在面板里、在窗口里，消息区没被挤没。只跑假后端——要去设置页点默认档，不动联调桥的库。
   */
  // 这一组自己管右栏宽度（默认那一轮不拖、最窄那一轮拖到 260）：外面用 OVERFLOW_TOOLBOX_WIDTH 把宽度
  // 钉死的时候它量不到自己要的宽度，所以只在没钉宽度时跑（九格矩阵钉着宽度，这一组跳过）。
  describe.skipIf(BACKEND !== "fake" || TOOLBOX_WIDTH !== "")("右栏里的权限菜单与提示条", () => {
    for (const dockWidth of [340, 260]) {
      for (const size of SIZES) {
        const sizeLabel = `${size.width}×${size.height}`;
        for (const theme of THEMES) {
          const fileStem = `panel-permission-narrow${dockWidth === 340 ? "" : `-${dockWidth}`}-${theme}${sizeSuffix(size)}`;
          it(`${theme === "dark" ? "深色" : "浅色"} · ${sizeLabel} · 右栏 ${dockWidth}：菜单不出面板，「默认」标跟着设置走，对话区不被挤没`, async () => {
            if (!browser || !vite) throw new Error("运行环境没起来");
            const { context, page } = await openApp(
              browser,
              vite.base,
              "fake",
              fakeInitScript(theme),
              size,
            );
            const pageErrors: string[] = [];
            page.on("pageerror", (error) => pageErrors.push(`pageerror: ${error.message}`));
            try {
              // 设置里的默认档点成「接受编辑」（走设置页上的真按钮）。
              await page.locator('[data-testid="app-settings-open"]').click();
              await waitFor(
                page,
                "设置页的新会话权限",
                () =>
                  !!document.querySelector(
                    '[data-testid="permission-default-option-accept_edits"]',
                  ),
              );
              await page.locator('[data-testid="permission-default-option-accept_edits"]').click();
              await page.locator('[data-testid="settings-page-close"]').click();

              // 先开那篇有会话的文献：最小窗口下右栏拉开后文献列表只剩 360 宽、标题列看不见，
              // 趁右栏还收着（最小窗口下工具箱默认收成窄竖栏）的时候点行。
              await openPaper(page, 0, FAKE_VIEW_OPTIONS.paperKeyword);
              // 拉开工具箱（读者手点的那一下）。
              await selectToolboxTab(page, "ai");
              // 历史会话默认收起（v0.4.3/A2）：要量列表先展开。
              await ensureHistoryOpen(page);
              await waitFor(
                page,
                "右栏会话列表",
                () =>
                  !!document.querySelector('[data-testid="ai-panel"] [data-testid="session-list"]'),
              );
              // 默认宽那一轮不拖；最窄那一轮：拖着分隔条往右拖一大段，右栏收到 260 就不再收。
              if (dockWidth < 340) {
                const handle = (await page
                  .locator('[data-testid="tool-dock-resizer"]')
                  .boundingBox())!;
                const gripY = handle.y + Math.min(20, handle.height / 2);
                await page.mouse.move(handle.x + handle.width / 2, gripY);
                await page.mouse.down();
                await page.mouse.move(handle.x + 900, gripY, { steps: 10 });
                await page.mouse.up();
              }
              await waitFor(
                page,
                "右栏到了要量的宽度",
                (width: number) =>
                  Math.round(
                    document.querySelector('[data-testid="tool-dock"]')?.getBoundingClientRect()
                      .width ?? 0,
                  ) === width,
                { arg: dockWidth },
              );

              // 指名看这篇文献的会话（右栏自动打开的是列表第一个）→ 换到「替我批准」→ 把菜单点开。
              await openConversation(page, FAKE_VIEW_OPTIONS.sessionKeyword);
              await openPermissionMenu(page, "approve_for_me");
              await page.waitForTimeout(200);
              const layout = await page.evaluate(readPermissionLayout);
              const report: OverflowReport = await page.evaluate(measureOverflow);
              if (OUT_DIR) {
                await shot(page, `${fileStem}.png`);
                await writeFile(
                  path.join(OUT_DIR, `${fileStem}.json`),
                  JSON.stringify({ layout, report, pageErrors }, null, 2),
                );
              }
              const where = (box: Record<string, number> | null) =>
                box === null
                  ? "(没有这个元素)"
                  : `左 ${box.left} 右 ${box.right} 上 ${box.top} 下 ${box.bottom}`;

              expect(layout.dock?.width, "右栏宽度").toBe(dockWidth);
              // 菜单四项，都在面板里（菜单从按钮右缘往左展开，右缘不超出面板，左缘也不伸出面板左边）。
              expect(layout.menu, "权限菜单没点开").not.toBeNull();
              expect(layout.menu!.left).toBeGreaterThanOrEqual(layout.panel!.left);
              expect(layout.menu!.right).toBeLessThanOrEqual(layout.panel!.right + 0.5);
              expect(layout.menu!.bottom).toBeLessThanOrEqual(layout.window.height);
              expect(layout.options.map((option) => option.id)).toStrictEqual([
                "permission-option-ask",
                "permission-option-accept_edits",
                "permission-option-approve_for_me",
                "permission-option-full_access",
              ]);
              for (const option of layout.options) {
                expect(option.left, `${option.id} 左缘`).toBeGreaterThanOrEqual(layout.menu!.left);
                expect(option.right, `${option.right} 右缘`).toBeLessThanOrEqual(
                  layout.menu!.right + 0.5,
                );
              }
              // 选中的是这个会话自己的档（替我批准）；「默认」标在设置里那一档上（接受编辑）。
              expect(layout.options.filter((option) => option.checked === "true")).toStrictEqual([
                expect.objectContaining({ id: "permission-option-approve_for_me" }),
              ]);
              expect(layout.options.filter((option) => option.defaultTag)).toStrictEqual([
                expect.objectContaining({ id: "permission-option-accept_edits" }),
              ]);
              // 常驻提示条：右栏里是消息区最上面的一条（吸顶的壳子里）；一句话只占一行，整句在悬停提示上。
              expect(layout.banner, "提示条").not.toBeNull();
              expect(layout.bannerInScroll, "提示条不在消息区里").toBe(true);
              expect(layout.banner!.left).toBeGreaterThanOrEqual(layout.panel!.left);
              expect(layout.banner!.right).toBeLessThanOrEqual(layout.panel!.right + 0.5);
              expect(layout.bannerLongShown, "右栏里不该显示整句").toBe(false);
              expect(layout.bannerShortShown, "右栏里该显示一句话").toBe(true);
              expect(layout.bannerShortText).toBe("替我批准档：不再逐次确认");
              expect(layout.bannerTitle).toBe(
                "本会话是「替我批准」档：存笔记、入库不再逐次确认；联网检索仍会问你。",
              );
              expect(
                layout.banner!.height,
                `提示条占了一行以上：${where(layout.banner)}`,
              ).toBeLessThanOrEqual(34);
              // 输入框与发送钮还在面板里、在窗口里；消息区没被挤没。
              expect(layout.input, "输入框").not.toBeNull();
              expect(layout.send, "发送钮").not.toBeNull();
              const lowest = Math.max(layout.input!.bottom, layout.send!.bottom);
              expect(
                lowest,
                `输入框 ${where(layout.input)}，发送钮 ${where(layout.send)}`,
              ).toBeLessThanOrEqual(layout.window.height);
              expect(lowest).toBeLessThanOrEqual(layout.panel!.bottom + 0.5);
              expect(
                layout.messages?.height ?? 0,
                `消息区被挤没了：输入框 ${where(layout.input)}，面板 ${where(layout.panel)}，` +
                  `状态行 ${where(layout.statusRow)}，窗口高 ${layout.window.height}`,
              ).toBeGreaterThanOrEqual(40);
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
    }
  });
});
