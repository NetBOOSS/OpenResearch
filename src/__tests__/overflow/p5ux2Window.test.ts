// @vitest-environment node
/**
 * 五期 UX2 真窗口（Tauri / WebKit）取证：不是门禁的一部分。
 *
 * 应用由外面起，这里只做三件事：
 * 1. 起一个驱动服务（18010）：页面里的 devDrive 来取步骤、送结果；
 * 2. 走场景：点脉络条目、读落点、滚 / 缩放、段锚点降级、页锚点、未找到出处、连点；右栏深浅两套主题；
 * 3. 按窗口号截图（screencapture -l），读数落 JSON。
 *
 * 只在同时设了 P5UX2_WINDOW=1、OVERFLOW_OUT_DIR、P5UX2_PID（应用进程号，找窗口用）时跑。
 *
 * 怎么起（屏幕要开着：锁屏时 WKWebView 是 hidden，不渲染、rAF 不跑、screencapture 全黑）：
 *   1. 隔离数据目录：`~/Library/Application Support/com.netboss.paper-reader.p5ux2/`（library.db +
      library/ 从真实库只读备份一份、Key 清空；要量「未找到出处」就把 blank-page.pdf 放进 library/papers
 *      并在 papers 表里加一行）；
 *   2. 临时把 devDrive 挂到 index.html：`<script type="module" src="/src/__tests__/overflow/devDrive.ts">`
 *      （拍完 `git checkout index.html`）；
 *   3. `pnpm tauri dev --config '{"identifier":"com.netboss.paper-reader.p5ux2"}'`；
 *   4. 窗口号：`swiftc /tmp/windows.swift -o /tmp/p5ux2-windows && /tmp/p5ux2-windows`（按 pid 找那一行）；
 *   5. `P5UX2_WINDOW=1 P5UX2_PID=<pid> OVERFLOW_OUT_DIR=/tmp/p5ux2-win npx vitest run 本文件`。
 */

import { createServer, type Server } from "node:http";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OUT_DIR } from "./harness";
import {
  hitRectsInPage,
  installSampler,
  jumpFromPage,
  measureContrast,
  misalignment,
  readLanding,
  readSamples,
  readTypography,
  removeTextLayer,
  skeleton,
  textUnderRects,
  setGrayscale,
  union,
  type LandingReading,
  type Sample,
} from "./p5ux2PageFns";
import { measureOverflow } from "./measure";

const RUN =
  process.env.P5UX2_WINDOW === "1" && OUT_DIR !== "" && process.env.P5UX2_PID !== undefined;
const PID = Number(process.env.P5UX2_PID ?? 0);
const KEYWORD = process.env.P5UX2_PAPER_KEYWORD ?? "Evidential Graph Reasoning";
const PORT = 18010;
const WINDOWS = "/tmp/p5ux2-windows";

interface Step {
  act: string;
  seq: number;
  [key: string]: unknown;
}

let server: Server | null = null;
const queue: Step[] = [];
let nextSeq = 0;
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
      // 长轮询：最多挂 20 秒。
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

/** 送一步进页面，等结果。 */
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
const waitFor = (fn: (...args: never[]) => unknown, arg?: unknown, timeoutMs = 20_000) =>
  drive({ act: "wait", code: code(fn, arg), timeoutMs });
const sleep = (ms: number) => drive({ act: "sleep", ms });
const click = (what: { testid?: string; selector?: string; text?: string; nth?: number }) =>
  drive({ act: "click", ...what });
const settle = async (): Promise<LandingReading> => {
  await waitFor(
    () =>
      (document.querySelector('[data-testid="kg-landing"]')?.classList.contains("is-shown") ??
        false) ||
      !!document.querySelector('[data-testid="landing-notice"]'),
    undefined,
    20_000,
  );
  await sleep(400);
  return evalPage(readLanding);
};

/** 找到应用的那扇窗（按进程号），按窗口号截图。 */
function shot(name: string): string {
  const file = path.join(OUT_DIR, name);
  const list = execFileSync(WINDOWS).toString("utf8");
  const line = list.split("\n").find((item) => item.startsWith(`${PID}\t`));
  if (!line) {
    throw new Error(`找不到进程 ${PID} 的窗口：\n${list}`);
  }
  const windowId = line.split("\t")[1]!;
  execFileSync("screencapture", [`-l${windowId}`, "-x", file]);
  return file;
}

describe.skipIf(!RUN)("五期 UX2 真窗口（Tauri / WebKit）取证", () => {
  beforeAll(async () => {
    await startDrive();
  });
  afterAll(async () => {
    server?.close();
  });

  it(
    "打开文献 → 脉络 → 逐条落点、滚动缩放、降级三档、连点、右栏两套主题",
    async () => {
      const readings: Record<string, unknown> = {};
      // 等驱动接上：页面里的 devDrive 开始轮询；顺手把页面报错收起来。
      await evalPage(() => {
        const win = window as unknown as { __errs: string[] };
        win.__errs ??= [];
        window.addEventListener("error", (event) => win.__errs.push(event.message));
        window.addEventListener("unhandledrejection", (event) =>
          win.__errs.push(String(event.reason)),
        );
        return document.title;
      });

      /** 打开一篇（全部文献 → 按标题找 → 点标题格）并切到「知识」标签的脉络一侧，等节目录出来。 */
      async function openPaper(keyword: string) {
        await click({ testid: "scope-all" });
        await waitFor(() => !!document.querySelector('[data-testid="paper-table"]'));
        await click({ selector: '[data-testid^="paper-row-"] .cell-title', text: keyword });
        await waitFor(
          () => !!document.querySelector('[data-testid^="pdf-page-"][data-rendered="true"]'),
          undefined,
          60_000,
        );
        await sleep(800);
        if (
          (await evalPage(() => !!document.querySelector('[data-testid="tool-dock-expand"]'))) ===
          true
        ) {
          await click({ testid: "tool-dock-expand" });
        }
        await click({ testid: "toolbox-tab-knowledge" });
        await waitFor(
          () =>
            document.querySelectorAll('[data-testid="outline-list"] [data-testid^="outline-item-"]')
              .length > 0,
          undefined,
          60_000,
        );
        await sleep(1200);
      }
      await openPaper(KEYWORD);
      // 页面里那几个模块（找命中 / 发跳转用）。
      await evalPage(async () => {
        const load = (url: string) => new Function("u", "return import(u)")(url);
        (window as unknown as { __mods: unknown }).__mods = {
          landing: await load("/src/reader/knowledgeLanding.ts"),
          marks: await load("/src/reader/textMarks.ts"),
          store: await load("/src/reader/knowledgeStore.ts"),
        };
        return true;
      });
      await sleep(1500);

      /** 目录上各节的键、页码钮、节名、落点用的原文（与面板 jumpToSection 同一口径：anchorText || title）。 */
      const readSections = () =>
        evalPage(async () => {
          const nav = (await new Function("u", "return import(u)")("/src/reader/readerNav.ts")) as {
            readerNav: {
              spans: Array<{ key: string; anchorText: string; title: string; page: number | null }>;
            };
          };
          return Array.from(
            document.querySelectorAll<HTMLElement>('[data-testid="outline-list"] .op-item'),
          ).map((item) => {
            const key = item.dataset.key ?? "";
            const span = nav.readerNav.spans.find((candidate) => candidate.key === key);
            return {
              key,
              pageTestid:
                item.querySelector<HTMLElement>('[data-testid^="outline-page-"]')?.dataset.testid ??
                "",
              label: item.querySelector(".op-label")?.textContent ?? "",
              needle: span?.anchorText || span?.title || "",
              page: span?.page ?? 1,
            };
          });
        });
      const sections = await readSections();
      const paperId = await evalPage(async () => {
        const nav = (await new Function("u", "return import(u)")("/src/reader/readerNav.ts")) as {
          readerNav: { paperId: number | null };
        };
        return nav.readerNav.paperId ?? 0;
      });
      /** 某一节第 n 条要点的锚（面板跳转用的 needle 与页）。 */
      const anchorOf = (key: string, source: number) =>
        evalPage(
          async (args: { key: string; source: number }) => {
            const nav = (await new Function("u", "return import(u)")(
              "/src/reader/readerNav.ts",
            )) as {
              readerAnchors: { value: Map<string, Array<{ page: number; needle: string }>> };
            };
            return nav.readerAnchors.value.get(args.key)?.[args.source - 1] ?? null;
          },
          { key, source },
        );
      const clickSectionPage = async (at: number) => {
        await click({ testid: sections[at]!.pageTestid });
        return settle();
      };
      const clickPoint = async (key: string, at: number) => {
        const open = await evalPage(
          (key: string) =>
            document.querySelector(`.op-item[data-key="${key}"]`)?.classList.contains("is-open") ??
            false,
          key,
        );
        if (!open) {
          await click({ selector: `.op-item[data-key="${key}"] .op-label` });
          await sleep(350);
        }
        await click({ testid: `outline-point-${key}-${at}` });
        return settle();
      };
      /** 落点读数 + 与命中行矩形的对齐 + 底色下的字。 */
      const measure = async (pick: LandingReading, needle: string, page: number) => {
        const hit = await evalPage(hitRectsInPage, { pageNumber: page, needle });
        const tinted = await evalPage(textUnderRects, {
          pageNumber: Number(pick.pageNumber),
          rects: pick.tints,
        });
        const tintUnion = union(pick.tints);
        const hitUnion = union(hit ?? []);
        return {
          tier: pick.tier,
          tag: pick.tag,
          landingPage: Number(pick.pageNumber),
          pageMatch: Number(pick.pageNumber) === page,
          count: pick.count,
          tintCount: pick.tints.length,
          hitLineCount: hit?.length ?? 0,
          tintMisalign:
            pick.tier === "hit" && tintUnion && hitUnion
              ? Math.round(misalignment(tintUnion, hitUnion) * 10) / 10
              : null,
          needleInTint: pick.tier === "hit" ? skeleton(tinted).includes(skeleton(needle)) : null,
          framePadding: pick.framePadding,
          frameBorder: pick.frameBorder,
          tintBlend: pick.tintBlend,
        };
      };

      // ── A1：逐条点（节名页码 ×2、前两节各两条要点、第一节数据 / 结果）──
      const entries: Array<Record<string, unknown>> = [];
      let landing = await clickSectionPage(0);
      entries.push({
        kind: "section",
        label: sections[0]!.label,
        needle: sections[0]!.needle.slice(0, 80),
        anchorPage: sections[0]!.page,
        ...(await measure(landing, sections[0]!.needle, sections[0]!.page)),
      });
      shot("p5ux2-win-a1-section.png");
      for (const section of sections.slice(0, 2)) {
        for (const at of [0, 1]) {
          landing = await clickPoint(section.key, at);
          const a = await anchorOf(section.key, at + 1);
          entries.push({
            kind: "point",
            label: `${section.label} #${at + 1}`,
            needle: (a?.needle ?? "").slice(0, 80),
            anchorPage: a?.page ?? null,
            ...(await measure(landing, a?.needle ?? "", a?.page ?? Number(landing.pageNumber))),
          });
          if (at === 0 && section === sections[0]) {
            shot("p5ux2-win-a1-point.png");
          }
        }
      }
      readings.entries = entries;

      // ── A2：滚动 / 缩放：每一帧只要落点亮着，底色就压在命中文字此刻的位置上 ──
      landing = await clickPoint(sections[0]!.key, 0);
      const needle = (await anchorOf(sections[0]!.key, 1))?.needle ?? "";
      const stage = async (name: string, action: () => Promise<unknown>) => {
        await evalPage(installSampler, needle);
        await action();
        await sleep(900);
        const samples = (await evalPage(readSamples)) as Sample[];
        const after = await evalPage(readLanding);
        const shown = samples.filter((s) => s.shown);
        const reading = {
          frames: samples.length,
          shownFrames: shown.length,
          maxCount: Math.max(...samples.map((s) => s.count)),
          maxFrames: Math.max(...samples.map((s) => s.frames)),
          maxMisalign: shown.length ? Math.max(...shown.map((s) => s.mis ?? 0)) : null,
          landingCount: after.count,
          shown: after.shown,
        };
        shot(`p5ux2-win-a2-${name}.png`);
        return reading;
      };
      readings.alignment = {
        needle: needle.slice(0, 80),
        first: { tier: landing.tier, tintCount: landing.tints.length },
        scroll: await stage("scroll", () =>
          evalPage(async () => {
            const scroller = document.querySelector<HTMLElement>('[data-testid="reader-scroll"]');
            scroller?.scrollBy({ top: 320, behavior: "smooth" });
            await new Promise((resolve) => setTimeout(resolve, 500));
            scroller?.scrollBy({ top: -320, behavior: "smooth" });
            return true;
          }),
        ),
        "zoom-in": await stage("zoom-in", () => click({ testid: "zoom-in" })),
        "zoom-out": await stage("zoom-out", () => click({ testid: "zoom-out" })),
      };

      // ── A3：段锚点降级（摘掉这一页的文本层再点要点）──
      const degradedPage = (await anchorOf(sections[1]!.key, 1))?.page ?? 2;
      await evalPage(removeTextLayer, degradedPage);
      landing = await clickPoint(sections[1]!.key, 0);
      shot("p5ux2-win-a3-paragraph.png");
      readings.paragraph = {
        page: degradedPage,
        tier: landing.tier,
        tag: landing.tag,
        tintCount: landing.tints.length,
        frame: landing.frame !== null,
      };

      // ── A4：页锚点（这一页上没有的字）──
      await evalPage(jumpFromPage, {
        paperId,
        page: degradedPage,
        text: "zzz-not-on-this-page-qqq",
      });
      landing = await settle();
      shot("p5ux2-win-a4-page.png");
      readings.page = {
        page: degradedPage,
        tier: landing.tier,
        tag: landing.tag,
        tintCount: landing.tints.length,
      };

      // ── A5：未找到出处（整页空白的样本，第 2 页没有版面块）──
      await click({ testid: "reader-close" });
      await waitFor(() => !!document.querySelector('[data-testid="home-view"]'));
      await openPaper("Blank Page Sample");
      const blankId = await evalPage(async () => {
        const nav = (await new Function("u", "return import(u)")("/src/reader/readerNav.ts")) as {
          readerNav: { paperId: number | null };
        };
        return nav.readerNav.paperId ?? 0;
      });
      await evalPage(jumpFromPage, { paperId: blankId, page: 2, text: "Page one has text" });
      await waitFor(
        () => !!document.querySelector('[data-testid="landing-notice"]'),
        undefined,
        20_000,
      );
      landing = await evalPage(readLanding);
      shot("p5ux2-win-a5-notfound.png");
      readings.notFound = { count: landing.count, notice: landing.notice };

      // ── A6：连点不叠框 ──
      await click({ testid: "reader-close" });
      await waitFor(() => !!document.querySelector('[data-testid="home-view"]'));
      await openPaper(KEYWORD);
      const sectionsAgain = await readSections();
      await evalPage(installSampler, (await anchorOf(sectionsAgain[0]!.key, 1))?.needle ?? "");
      for (const section of sectionsAgain.slice(0, 5)) {
        await click({ testid: section.pageTestid });
      }
      landing = await settle();
      await sleep(400);
      const rapidSamples = (await evalPage(readSamples)) as Sample[];
      shot("p5ux2-win-a6-rapid.png");
      readings.rapid = {
        clicks: sectionsAgain.slice(0, 5).map((s) => s.label),
        samples: rapidSamples.length,
        maxCount: Math.max(...rapidSamples.map((s) => s.count)),
        maxFrames: Math.max(...rapidSamples.map((s) => s.frames)),
        finalTier: landing.tier,
        finalPage: Number(landing.pageNumber),
      };

      // ── B：右栏层次，深 / 浅两套主题；灰度眯眼；溢出量尺 ──
      const layerReadings: Record<string, unknown> = {};
      const theme = async (name: "dark" | "light") => {
        if (
          (await evalPage(
            () => !!document.querySelector('[data-testid="library-sidebar-expand"]'),
          )) === true
        ) {
          await click({ testid: "library-sidebar-expand" });
        }
        await click({ testid: `theme-${name}` });
        await sleep(400);
      };
      const shotPane = async (name: string) => {
        const current = await evalPage(() => !!document.querySelector(".op-item.is-current"));
        const expanded = await evalPage(() => document.querySelectorAll(".op-item.is-open").length);
        shot(`p5ux2-win-b1-${name}.png`);
        await evalPage(setGrayscale, true);
        shot(`p5ux2-win-b1-${name}-gray.png`);
        await evalPage(setGrayscale, false);
        const typography = await evalPage(readTypography);
        const contrast = await evalPage(measureContrast);
        const overflow = await evalPage(measureOverflow);
        return {
          hasCurrent: current,
          openCards: expanded,
          typography,
          contrast,
          overflowFindings: overflow.findings,
        };
      };
      for (const name of ["dark", "light"] as const) {
        await theme(name);
        // 展开态：当前节（刚连点落在第一节的页首，阅读线在它上方——再往下滚一点让它成当前节）。
        await evalPage(() => {
          document
            .querySelector<HTMLElement>('[data-testid="reader-scroll"]')
            ?.scrollBy({ top: 240, behavior: "instant" });
          return true;
        });
        await sleep(700);
        layerReadings[name] = { expanded: await shotPane(`${name}-expanded`) };
        // 折叠态：当前节手动收起。
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const open = await evalPage(
            () =>
              document.querySelector(".op-item.is-current")?.classList.contains("is-open") ?? false,
          );
          if (!open) break;
          await click({ selector: ".op-item.is-current .op-label" });
          await sleep(300);
        }
        layerReadings[name] = {
          ...(layerReadings[name] as object),
          list: await shotPane(`${name}-list`),
        };
      }
      readings.layers = layerReadings;
      readings.pageErrors = await evalPage(
        () => (window as unknown as { __errs: string[] }).__errs ?? [],
      );
      const bounds = execFileSync(WINDOWS).toString("utf8");
      readings.window = bounds.split("\n").find((line) => line.startsWith(`${PID}\t`));
      writeFileSync(path.join(OUT_DIR, "p5ux2-win.json"), JSON.stringify(readings, null, 2));

      // 断言（读数落盘之后再判，报告里如实地有全部读数）。
      const rows = readings.entries as Array<Record<string, unknown>>;
      for (const row of rows) {
        expect(row.pageMatch, `${row.kind} ${String(row.label)}：落点页不对`).toBe(true);
        expect(row.count, `${String(row.label)}：不止一层`).toBe(1);
        if (row.tier === "hit") {
          expect(row.tintCount, `${String(row.label)}：hit 档没有底色`).toBeGreaterThan(0);
          expect(
            row.tintMisalign ?? 99,
            `${String(row.label)}：底色没压在命中文字上`,
          ).toBeLessThanOrEqual(2);
          expect(row.needleInTint, `${String(row.label)}：底色下的字不是条目指的那段`).toBe(true);
          expect(row.tintBlend).toBe("multiply");
        }
      }
      expect(rows.filter((row) => row.tier === "hit").length).toBeGreaterThanOrEqual(4);
      const alignment = readings.alignment as Record<string, Record<string, unknown>>;
      for (const [name, reading] of Object.entries(alignment)) {
        if (typeof reading !== "object" || reading === null) continue;
        expect(reading.maxCount, `${name}：不止一层`).toBe(1);
        expect(reading.shown, `${name}：做完没亮着`).toBe(true);
        expect(reading.maxMisalign ?? 99, `${name}：有残影`).toBeLessThanOrEqual(2);
      }
      expect((readings.paragraph as { tier: string }).tier).toBe("paragraph");
      expect((readings.paragraph as { tag: string }).tag).toBe("定位到段");
      expect((readings.page as { tier: string }).tier).toBe("page");
      expect((readings.page as { tag: string }).tag).toBe("定位到页");
      expect((readings.notFound as { notice: string }).notice).toBe("未找到出处");
      expect((readings.rapid as { maxCount: number }).maxCount).toBe(1);
      for (const name of ["dark", "light"]) {
        const set = (readings.layers as Record<string, Record<string, Record<string, unknown>>>)[
          name
        ]!;
        for (const part of ["expanded", "list"]) {
          const reading = set[part] as {
            contrast: { rows: Array<{ ratio: number; selector: string }> };
            overflowFindings: unknown[];
          };
          expect(
            reading.contrast.rows
              .filter((row) => row.ratio < 4.5)
              .map((row) => `${row.selector} ${row.ratio}`),
            `${name} ${part}：有字不够 4.5:1`,
          ).toEqual([]);
          expect(reading.overflowFindings, `${name} ${part}：脉络栏溢出`).toEqual([]);
        }
      }
    },
    40 * 60_000,
  );
});
