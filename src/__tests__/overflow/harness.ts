/**
 * 双主题溢出护栏的运行环境（三期 R4 收尾轮 / 验收 3）：在真浏览器里把整套前端跑起来。
 *
 * jsdom 没有真实排版，量不了「字被截、盒子伸出滚动容器」这类问题；这套用例用本机的
 * Google Chrome（Playwright core 驱动，不下载浏览器）加载**同一套前端源码**（vitest 里
 * 起一个 Vite 开发服务器），再在页面里跑量尺（measure.ts）。
 *
 * 两种后端：
 * - fake（默认，进门禁）：页面里装一层假的 __TAURI_INTERNALS__（fakeBackend.ts），数据是
 *   写死的样本，不依赖 Rust、不联网。
 * - bridge（PAPER_READER_BRIDGE=http://127.0.0.1:18002 时）：走 smoke-bridge.html 垫片，
 *   命令发给本地联调桥（src-tauri/examples/m5_ui_bridge.rs）——真实命令本体 + 临时库。
 *   验收取证用（同一套导航、同一把量尺、顺带截图），平时不跑。
 * - OVERFLOW_WIDTH / OVERFLOW_HEIGHT：换窗口尺寸（不设是 1440 × 900）。
 */

import { createServer, type ViteDevServer } from "vite";
import { chromium, webkit, type Browser, type BrowserContext, type Page } from "playwright-core";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** 仓库根（本文件在 src/__tests__/overflow/ 下）。 */
export const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** 关键视图的窗口尺寸：与原型截图（prototype/screenshots/*.png）同尺寸。 */
export const VIEWPORT = { width: 1440, height: 900 };

export type Backend = "fake" | "bridge";

/** 联调桥的地址；设了才跑 bridge 那一组。 */
export const BRIDGE = process.env.PAPER_READER_BRIDGE ?? "";

/**
 * 截图落盘目录；设了才存图（验收取证用，平时不写文件）。目录不存在就建：取证脚本不必先 mkdir
 * （收尾轮第二轮取证时目录是新的，第一个用例落盘就 ENOENT 了）。
 */
export const OUT_DIR = process.env.OVERFLOW_OUT_DIR ?? "";
if (OUT_DIR) {
  mkdirSync(OUT_DIR, { recursive: true });
}

/**
 * 右栏工具箱的宽度（px）：设了就先写进本地存储再打开应用。五期 E-2 的验收要右栏 260 / 340 / 560
 * 三档宽度各量一遍（P5E2），每跑一遍换一个值；不设就是应用平时的宽度（340）。
 */
export const TOOLBOX_WIDTH = process.env.OVERFLOW_TOOLBOX_WIDTH ?? "";

/**
 * 用哪个引擎：默认本机的 Google Chrome（门禁）；设 OVERFLOW_BROWSER=webkit 用 Playwright 的 WebKit
 * （与 Tauri 窗口的 WKWebView 同一族引擎——取证在它上面也跑一遍，mix-blend-mode、Range 的行矩形
 * 这些引擎相关的东西才量得到）。WebKit 的构建要 `npx playwright install webkit` 装过。
 */
export const BROWSER_ENGINE = process.env.OVERFLOW_BROWSER === "webkit" ? "webkit" : "chrome";

export interface Harness {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  /** Vite 开发服务器的地址（带尾斜杠）。 */
  base: string;
}

/**
 * 起浏览器。本机没有 Google Chrome（或起不来）时返回 null——调用方据此把用例标成跳过，
 * 而不是让门禁红灯。
 */
export async function launchBrowser(): Promise<Browser | null> {
  try {
    return BROWSER_ENGINE === "webkit"
      ? await webkit.launch({ headless: true })
      : await chromium.launch({ channel: "chrome", headless: true });
  } catch {
    return null;
  }
}

/** 起一个只听本机的 Vite 开发服务器（端口让 Vite 自己挑一个空着的）。 */
export async function startVite(): Promise<{ server: ViteDevServer; base: string }> {
  const server = await createServer({
    configFile: path.join(ROOT, "vite.config.ts"),
    root: ROOT,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 24631, strictPort: false, hmr: false },
  });
  await server.listen();
  const local = server.resolvedUrls?.local[0];
  if (!local) {
    await server.close();
    throw new Error("Vite 开发服务器没有报出地址");
  }
  return { server, base: local };
}

/**
 * 打开应用。fake：装上假后端再加载 index.html；bridge：加载垫片页，命令转给联调桥。
 * 每个用例开一个新的浏览器上下文（localStorage、主题缓存互不串）。viewport 不给是原型尺寸。
 */
export async function openApp(
  browser: Browser,
  base: string,
  backend: Backend,
  initScript?: { content: string },
  viewport: { width: number; height: number } = VIEWPORT,
): Promise<Harness> {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    locale: "zh-CN",
  });
  const page = await context.newPage();
  if (TOOLBOX_WIDTH) {
    await page.addInitScript({
      content: `localStorage.setItem("paper-reader.toolbox-width", ${JSON.stringify(TOOLBOX_WIDTH)});`,
    });
  }
  if (initScript) {
    await page.addInitScript(initScript);
  }
  const url =
    backend === "bridge" ? `${base}smoke-bridge.html?bridge=${encodeURIComponent(BRIDGE)}` : base;
  await page.goto(url, { waitUntil: "load" });
  return { browser, context, page, base };
}

/**
 * 等页面里的条件成立（每 50 ms 问一次），超时抛错并带上说明。
 * condition 整段送进页面执行，不能引用模块里的变量；要传值用 arg。
 */
export async function waitFor<A>(
  page: Page,
  what: string,
  condition: (arg: A) => unknown,
  options: { arg?: A; timeout?: number } = {},
): Promise<void> {
  const timeout = options.timeout ?? 15_000;
  const deadline = Date.now() + timeout;
  for (;;) {
    let ok = false;
    try {
      ok = Boolean(await page.evaluate(condition as () => unknown, options.arg));
    } catch {
      // 页面正在跳转 / 上下文已销毁：当成没成立，继续等到超时。
      ok = false;
    }
    if (ok) return;
    if (Date.now() > deadline) {
      throw new Error(`等「${what}」超时（${timeout} ms）`);
    }
    await page.waitForTimeout(50);
  }
}

/** 存图（设了 OVERFLOW_OUT_DIR 才存）。返回落盘路径，没存返回空串。 */
export async function shot(page: Page, file: string): Promise<string> {
  if (!OUT_DIR) return "";
  await page.screenshot({ path: path.join(OUT_DIR, file) });
  return path.join(OUT_DIR, file);
}
