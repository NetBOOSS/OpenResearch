// @vitest-environment node
/**
 * 双主题溢出护栏（三期 R4 收尾轮 / 验收 3）：关键视图 × 深 / 浅两主题 × 两种窗口尺寸，在真浏览器里量
 * 「横向溢出 / 截断且无悬停提示 / 越界元素」，合计必须是 0。
 *
 * 由 T8 设置页实验室那套量尺固化而来（measure.ts），从设置页扩到整个应用的关键视图
 * （对应原型 prototype/ 的 8 个页，外加列表对照译文、添加供应商弹窗）。jsdom 没有真实排版，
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
  VIEWS,
  openView,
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
  finder: "阅读态 · 目录分栏（访达式）",
  assistant: "科研助手 · 对话",
  translate: "全文翻译 · 排版保真",
  "translate-list": "全文翻译 · 列表对照",
  selection: "划线翻译",
  settings: "设置",
  "settings-modal": "设置 · 添加供应商",
  notes: "备注工具箱",
  "assistant-permission": "科研助手 · 写操作确认",
};

const BACKEND: Backend = BRIDGE ? "bridge" : "fake";
const ONLY = (process.env.OVERFLOW_VIEWS ?? "").split(",").filter(Boolean) as ViewName[];
const RUNNABLE = BRIDGE ? VIEWS : VIEWS.filter((view) => !BRIDGE_ONLY_VIEWS.includes(view));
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
        it.concurrent(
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
                  ? fakeInitScript(theme)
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
});
