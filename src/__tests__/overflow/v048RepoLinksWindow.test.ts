// @vitest-environment node
/**
 * v0.4.8「项目仓库」真窗口（Tauri / WebKit）取证：不是门禁的一部分。
 *
 * 应用由外面起，这里只做三件事：
 * 1. 起一个驱动服务（18010）：页面里的 devDrive 来取步骤、送结果；
 * 2. 走场景：打开设置页、读 GitHub / Gitee 两行、深浅两套主题、窄中间区；
 * 3. 按窗口号截图（screencapture -l），读数落 JSON。
 *
 * 只在同时设了 V048_WINDOW=1、OVERFLOW_OUT_DIR、V048_PID（应用进程号，找窗口用）时跑。
 *
 * 怎么起（屏幕要开着：锁屏时 WKWebView 是 hidden，不渲染、rAF 不跑、screencapture 全黑）：
 *   1. 隔离数据目录：identifier 用 `com.netboss.paper-reader.v048repo`，首次启动是空库；
 *   2. 临时把 devDrive 挂到 index.html：`<script type="module" src="/src/__tests__/overflow/devDrive.ts">`
 *      （拍完 `git checkout index.html`）；
 *   3. `pnpm tauri dev --config '{"identifier":"com.netboss.paper-reader.v048repo"}'`；
 *   4. 窗口号：`swiftc /tmp/v047-windows.swift -o /tmp/v047-windows`；
 *   5. `V048_WINDOW=1 V048_PID=<pid> OVERFLOW_OUT_DIR=... npx vitest run 本文件`。
 *
 * opener 调用证据：点地址 / 「打开」时真的走 `window.__TAURI_INTERNALS__.invoke`，这里在页面里
 * 把 `plugin:opener|open_url` 截下来记读数（不真开浏览器，免得取证时弹系统浏览器）。
 * 复制同理：截 `navigator.clipboard.writeText`，读回写进去的地址与「✓ 已复制」。
 */
import { createServer, type Server } from "node:http";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OUT_DIR } from "./harness";

const RUN = process.env.V048_WINDOW === "1" && OUT_DIR !== "" && process.env.V048_PID !== undefined;
const PID = Number(process.env.V048_PID ?? 0);
const PORT = 18010;
const WINDOWS = "/tmp/v047-windows";

interface Step {
  act: string;
  seq: number;
  [key: string]: unknown;
}

let server: Server | null = null;
const queue: Step[] = [];
// 页面里的 devDrive 把 seq 记在模块里，重开测试不会归零；用时间戳当起点。
let nextSeq = Date.now();
let pending: {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  seq: number;
} | null = null;
const waiters: Array<{ since: number; res: import("node:http").ServerResponse }> = [];

function startDrive() {
  server = createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "content-type");
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === "/next") {
      const since = Number(url.searchParams.get("since") ?? "0");
      const ready = queue.find((step) => step.seq > since);
      if (ready) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(ready));
        return;
      }
      const waiter = { since, res };
      waiters.push(waiter);
      setTimeout(() => {
        const at = waiters.indexOf(waiter);
        if (at >= 0) {
          waiters.splice(at, 1);
          res.writeHead(200, { "content-type": "application/json" }).end("null");
        }
      }, 20_000);
      return;
    }
    if (url.pathname === "/result" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const payload = JSON.parse(body) as { seq: number; result: unknown; error?: string };
        if (pending && pending.seq === payload.seq) {
          const { resolve, reject } = pending;
          pending = null;
          if (payload.error) {
            reject(new Error(payload.error));
          } else {
            resolve(payload.result);
          }
        }
        res.writeHead(200).end("ok");
      });
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise<void>((resolve) => server!.listen(PORT, "127.0.0.1", resolve));
}

async function drive(step: Record<string, unknown>, timeoutMs = 90_000): Promise<unknown> {
  nextSeq += 1;
  const full = { ...step, seq: nextSeq } as Step;
  queue.push(full);
  for (const waiter of waiters.splice(0)) {
    const ready = queue.find((item) => item.seq > waiter.since);
    if (ready) {
      waiter.res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(ready));
    } else {
      waiters.push(waiter);
    }
  }
  return new Promise((resolve, reject) => {
    pending = { resolve, reject, seq: nextSeq };
    setTimeout(() => {
      if (pending && pending.seq === nextSeq) {
        pending = null;
        reject(new Error(`步骤超时：${JSON.stringify(step).slice(0, 120)}`));
      }
    }, timeoutMs);
  });
}

const code = (fn: (...args: never[]) => unknown, arg?: unknown) =>
  `return (${fn.toString()})(${arg === undefined ? "" : JSON.stringify(arg)})`;
const evalPage = <T>(fn: (...args: never[]) => T, arg?: unknown) =>
  drive({ act: "eval", code: code(fn, arg) }) as Promise<T>;
const waitFor = (fn: (...args: never[]) => unknown, arg?: unknown, timeoutMs = 30_000) =>
  drive({ act: "wait", code: code(fn, arg), timeoutMs });
const sleep = (ms: number) => drive({ act: "sleep", ms });
const click = (what: { testid?: string; selector?: string; text?: string; nth?: number }) =>
  drive({ act: "click", ...what });

/** 找到应用的那扇窗（按进程号），按窗口号截图。 */
function shot(name: string): string {
  const file = path.join(OUT_DIR, name);
  const list = execFileSync(WINDOWS, [String(PID)]).toString("utf8");
  const line = list.split("\n").find((item) => item.startsWith(`${PID}\t`));
  if (!line) {
    throw new Error(`找不到进程 ${PID} 的窗口：\n${list}`);
  }
  const windowId = line.split("\t")[1]!;
  execFileSync("screencapture", [`-l${windowId}`, "-x", file]);
  return file;
}

interface RepoRowReading {
  key: string;
  name: string;
  note: string;
  url: string;
  title: string;
  ariaLabel: string;
  urlColor: string;
  urlFontSize: string;
  urlContrast: number;
  noteContrast: number;
  urlLines: number;
  rowClientWidth: number;
  rowScrollWidth: number;
  urlClientWidth: number;
  urlScrollWidth: number;
  urlInsideRow: boolean;
  rowInsideSection: boolean;
}

interface RepoReading {
  theme: string;
  pageTitle: string;
  desc: string;
  scrollClientWidth: number;
  scrollScrollWidth: number;
  pageScrollWidth: number;
  innerWidth: number;
  innerHeight: number;
  rows: RepoRowReading[];
}

/** 两行仓库的读数（整段送进页面跑）。 */
function readRepo(): RepoReading {
  const round = (value: number) => Math.round(value * 100) / 100;
  const contrastOnPage = (color: string) => {
    const page = document.querySelector('[data-testid="settings-page"]') as HTMLElement | null;
    const bgRaw = page ? getComputedStyle(page).backgroundColor : "rgb(31, 34, 40)";
    const parse = (value: string) => {
      const parts = value
        .match(/rgba?\(([^)]+)\)/)?.[1]
        ?.split(",")
        .map((item) => parseFloat(item));
      return parts && parts.length >= 3 ? parts : [0, 0, 0, 1];
    };
    const bg = parse(bgRaw);
    const fg = parse(color);
    const alpha = fg[3] ?? 1;
    const blended = [0, 1, 2].map((at) => Math.round(fg[at]! * alpha + bg[at]! * (1 - alpha)));
    const lum = (rgb: number[]) => {
      const [red, green, blue] = rgb.map((value) => {
        const scaled = value / 255;
        return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
      }) as [number, number, number];
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    };
    const first = lum(blended);
    const second = lum(bg);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
  };
  const section = document.querySelector(
    '[data-testid="settings-section-repos"]',
  ) as HTMLElement | null;
  if (!section) {
    throw new Error("设置页里没有「项目仓库」分区");
  }
  const scroll = document.querySelector(".set-scroll") as HTMLElement;
  const sectionBox = section.getBoundingClientRect();
  const rows = ["github", "gitee"].map((key) => {
    const row = document.querySelector(`[data-testid="repo-row-${key}"]`) as HTMLElement;
    const url = document.querySelector(`[data-testid="repo-url-${key}"]`) as HTMLElement;
    const name = row.querySelector(".repo-name") as HTMLElement;
    const note = row.querySelector(".repo-note") as HTMLElement;
    const rowBox = row.getBoundingClientRect();
    const urlBox = url.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(url);
    return {
      key,
      name: name.textContent?.trim() ?? "",
      note: note.textContent?.trim() ?? "",
      url: url.textContent?.trim() ?? "",
      title: url.getAttribute("title") ?? "",
      ariaLabel: url.getAttribute("aria-label") ?? "",
      urlColor: getComputedStyle(url).color,
      urlFontSize: getComputedStyle(url).fontSize,
      urlContrast: round(contrastOnPage(getComputedStyle(url).color)),
      noteContrast: round(contrastOnPage(getComputedStyle(note).color)),
      urlLines: range.getClientRects().length,
      rowClientWidth: row.clientWidth,
      rowScrollWidth: row.scrollWidth,
      urlClientWidth: url.clientWidth,
      urlScrollWidth: url.scrollWidth,
      urlInsideRow: urlBox.left >= rowBox.left - 0.5 && urlBox.right <= rowBox.right + 0.5,
      rowInsideSection:
        rowBox.left >= sectionBox.left - 0.5 && rowBox.right <= sectionBox.right + 0.5,
    };
  });
  return {
    theme: document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark",
    pageTitle: section.querySelector("h3")?.textContent?.trim() ?? "",
    desc: section.querySelector(".repo-desc")?.textContent?.trim() ?? "",
    scrollClientWidth: scroll.clientWidth,
    scrollScrollWidth: scroll.scrollWidth,
    pageScrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    rows,
  };
}

/** 窄中间区（340px，跨过 519px 的窄版断点）：把设置滚动区钉成这个宽度再量。 */
function setScrollWidth(width: number): void {
  const scroll = document.querySelector(".set-scroll") as HTMLElement | null;
  if (!scroll) {
    throw new Error("没有 .set-scroll");
  }
  if (width === 0) {
    scroll.style.removeProperty("flex");
    scroll.style.removeProperty("width");
    return;
  }
  scroll.style.setProperty("flex", `0 0 ${width}px`, "important");
  scroll.style.setProperty("width", `${width}px`, "important");
}

/**
 * 截下 opener 与剪贴板的调用（都替身掉，不真开浏览器 / 不真写系统剪贴板）。
 * Tauri 的 `__TAURI_INTERNALS__.invoke` 是 defineProperty 的不可写属性，改不动；它底层走
 * `fetch` 到 ipc 协议，所以在 fetch 上拦 `plugin:opener|open_url`。
 */
function installCapture(): void {
  const captured = window as typeof window & {
    __v048OpenCalls: Array<{ cmd: string; url: string }>;
    __v048CopyCalls: string[];
  };
  captured.__v048OpenCalls = [];
  captured.__v048CopyCalls = [];
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const target =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (target.includes("opener") && target.includes("open_url")) {
      const body = init?.body;
      const text =
        typeof body === "string"
          ? body
          : body instanceof ArrayBuffer
            ? new TextDecoder().decode(body)
            : "";
      let url = "";
      try {
        url = String((JSON.parse(text) as { url?: string }).url ?? "");
      } catch {
        // 读不出 payload 也照记一条空地址，断言会红。
      }
      captured.__v048OpenCalls.push({ cmd: "plugin:opener|open_url", url });
      return new Response(JSON.stringify(null), {
        status: 200,
        headers: { "Content-Type": "application/json", "Tauri-Response": "ok" },
      });
    }
    return originalFetch(input, init);
  };
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: (text: string) => {
        captured.__v048CopyCalls.push(text);
        return Promise.resolve();
      },
    },
  });
}

function readCapture(): { openCalls: unknown; copyCalls: string[]; results: string[] } {
  const captured = window as typeof window & {
    __v048OpenCalls: unknown;
    __v048CopyCalls: string[];
  };
  return {
    openCalls: captured.__v048OpenCalls,
    copyCalls: captured.__v048CopyCalls ?? [],
    results: Array.from(document.querySelectorAll('[data-testid^="repo-copy-result-"]')).map(
      (node) => node.textContent?.trim() ?? "",
    ),
  };
}

describe.skipIf(!RUN)("v0.4.8「项目仓库」真窗口（Tauri / WebKit）", () => {
  beforeAll(async () => {
    await startDrive();
  });
  afterAll(async () => {
    server?.close();
  });

  it(
    "GitHub / Gitee 两行在深浅主题与窄中间区都完整可读，点击走 opener、复制写完整地址",
    { timeout: 180_000 },
    async () => {
      const readings: Record<string, unknown> = {};
      // 上一轮取证可能停在设置页，且「✓ 已复制」是组件内存里的状态：先把设置页关掉
      // （组件卸载，读数清零），第一张截图才是干净的初始态。
      const alreadyOpen = await evalPage(
        () => !!document.querySelector('[data-testid="settings-page"]'),
      );
      if (alreadyOpen) {
        await click({ testid: "settings-page-close" });
        await waitFor(() => !document.querySelector('[data-testid="settings-page"]'));
      }
      // 等驱动接上；从当前视图打开设置页。
      await waitFor(() => !!document.querySelector('[data-testid="app-settings-open"]'));
      await click({ testid: "app-settings-open" });
      await waitFor(() => !!document.querySelector('[data-testid="settings-page"]'));
      await sleep(500);
      // 滚到底，让「项目仓库」落在视口里。
      await evalPage(() => {
        const scroll = document.querySelector(".set-scroll") as HTMLElement | null;
        if (scroll) {
          scroll.scrollTop = scroll.scrollHeight;
        }
        return true;
      });
      await sleep(400);

      // 深色（默认）：读数 + 整窗截图。
      await click({ testid: "theme-option-dark" });
      await waitFor(() => document.documentElement.getAttribute("data-theme") !== "light");
      await sleep(400);
      const dark = await evalPage(readRepo);
      readings.dark = dark;
      shot("window-01-settings-repos-dark.png");

      // 浅色：读数 + 整窗截图（干净的初始态）。
      await click({ testid: "theme-option-light" });
      await waitFor(() => document.documentElement.getAttribute("data-theme") === "light");
      await sleep(400);
      const light = await evalPage(readRepo);
      readings.light = light;
      shot("window-02-settings-repos-light.png");

      // 回深色，点击 / 打开：截 opener 调用；复制：截剪贴板调用。
      await click({ testid: "theme-option-dark" });
      await waitFor(() => document.documentElement.getAttribute("data-theme") !== "light");
      await sleep(300);
      await evalPage(installCapture);
      await click({ testid: "repo-url-github" });
      await click({ testid: "repo-url-gitee" });
      await click({ testid: "repo-open-github" });
      await click({ testid: "repo-copy-github" });
      await click({ testid: "repo-copy-gitee" });
      await sleep(300);
      const capture = await evalPage(readCapture);
      readings.clicks = capture;
      shot("window-03-settings-repos-copied-dark.png");

      // 再切浅色，量窄中间区（340px）：地址独占一行、按钮靠右；整窗截图。
      await click({ testid: "theme-option-light" });
      await waitFor(() => document.documentElement.getAttribute("data-theme") === "light");
      await sleep(400);
      await evalPage(setScrollWidth, 340);
      await evalPage(() => {
        const scroll = document.querySelector(".set-scroll") as HTMLElement | null;
        if (scroll) {
          scroll.scrollTop = scroll.scrollHeight;
        }
        return true;
      });
      await sleep(400);
      const narrow = await evalPage(readRepo);
      readings.narrow = narrow;
      shot("window-04-settings-repos-narrow-light.png");
      await evalPage(setScrollWidth, 0);

      writeFileSync(
        path.join(OUT_DIR, "v048-repo-links-window.json"),
        JSON.stringify(readings, null, 2),
      );
      console.log(JSON.stringify(readings, null, 2));

      for (const [label, reading] of [
        ["dark", dark],
        ["light", light],
      ] as const) {
        expect(reading.pageTitle, label).toBe("项目仓库");
        expect(reading.rows, label).toHaveLength(2);
        expect(reading.rows[0]!.url, label).toBe("https://github.com/NetBOOSS/OpenResearch");
        expect(reading.rows[1]!.url, label).toBe("https://gitee.com/netboss/OpenResearch");
        expect(reading.rows[0]!.name, label).toBe("GitHub");
        expect(reading.rows[1]!.name, label).toBe("Gitee");
        expect(reading.rows[0]!.urlContrast, label).toBeGreaterThanOrEqual(4.5);
        expect(reading.rows[1]!.urlContrast, label).toBeGreaterThanOrEqual(4.5);
        expect(reading.rows[0]!.noteContrast, label).toBeGreaterThanOrEqual(4.5);
        expect(reading.rows[1]!.noteContrast, label).toBeGreaterThanOrEqual(4.5);
        expect(reading.rows[0]!.urlInsideRow, label).toBe(true);
        expect(reading.rows[1]!.urlInsideRow, label).toBe(true);
        expect(reading.rows[0]!.rowInsideSection, label).toBe(true);
        expect(reading.rows[1]!.rowInsideSection, label).toBe(true);
        expect(reading.scrollScrollWidth, label).toBeLessThanOrEqual(reading.scrollClientWidth);
        expect(reading.rows[0]!.rowScrollWidth, label).toBeLessThanOrEqual(
          reading.rows[0]!.rowClientWidth,
        );
        expect(reading.rows[1]!.rowScrollWidth, label).toBeLessThanOrEqual(
          reading.rows[1]!.rowClientWidth,
        );
      }
      expect(dark.theme).toBe("dark");
      expect(light.theme).toBe("light");

      // 点击证据：三下 opener 调用都是完整地址，且没有多调。
      expect(capture.openCalls).toEqual([
        { cmd: "plugin:opener|open_url", url: "https://github.com/NetBOOSS/OpenResearch" },
        { cmd: "plugin:opener|open_url", url: "https://gitee.com/netboss/OpenResearch" },
        { cmd: "plugin:opener|open_url", url: "https://github.com/NetBOOSS/OpenResearch" },
      ]);
      expect(capture.copyCalls).toEqual([
        "https://github.com/NetBOOSS/OpenResearch",
        "https://gitee.com/netboss/OpenResearch",
      ]);
      expect(capture.results).toEqual(["✓ 已复制", "✓ 已复制"]);

      // 窄版：两行仍不出血，地址换成多行。
      expect(narrow.rows[0]!.urlInsideRow).toBe(true);
      expect(narrow.rows[1]!.urlInsideRow).toBe(true);
      expect(narrow.rows[0]!.rowInsideSection).toBe(true);
      expect(narrow.rows[1]!.rowInsideSection).toBe(true);
      expect(narrow.rows[0]!.rowScrollWidth).toBeLessThanOrEqual(narrow.rows[0]!.rowClientWidth);
      expect(narrow.rows[1]!.rowScrollWidth).toBeLessThanOrEqual(narrow.rows[1]!.rowClientWidth);
      expect(narrow.scrollScrollWidth).toBeLessThanOrEqual(narrow.scrollClientWidth);
      expect(narrow.rows[0]!.urlLines).toBeGreaterThan(1);
      expect(narrow.rows[1]!.urlLines).toBeGreaterThan(1);
    },
  );
});
