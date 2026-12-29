// @vitest-environment node
/**
 * 五期 E-2 验收取证（P5E2/F5 质量快照、F4 当前节、要点出处核对）。不是门禁的一部分。
 *
 * 走联调桥：真实的 Rust 命令本体、owner 启用中的模型、隔离副本库（只带要量的那一篇）；
 * 在无头 Chrome 里把这一篇打开一遍，读数从页面里那一份真实状态上取（readerNav，见
 * p5e2Readings.ts）。只在同时设了下面三个环境变量时跑，平时是跳过的：
 * - PAPER_READER_BRIDGE    联调桥地址（联调桥要用 PAPER_READER_BRIDGE_DIGEST=1 起，才有人生成要点）
 * - OVERFLOW_OUT_DIR       读数与截图的落盘目录
 * - P5E2_PAPER_KEYWORD     打开哪一篇（按标题里的关键字找）
 * 另有两个可选的：
 * - P5E2_ISO_DB            隔离副本库的路径（读 outline_digest 一张表的输入段落，只读打开）
 * - P5E2_CASES             只跑这几项（digest / positions / points / split，逗号分隔）；不设全跑
 *
 * 不查、不打印任何 Key：模型配置是联调桥进程在运行时自己读的。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BRIDGE, OUT_DIR, launchBrowser, openApp, shot, startVite, waitFor } from "./harness";
import { openPaperBesideToolbox, selectToolboxTab, setTheme } from "./views";
import {
  digestStatus,
  expectedCurrent,
  labelOf,
  lineOf,
  paneReading,
  readCurrentKey,
  readSnapshot,
  readingLine,
  ratioOf,
  scrollLineTo,
  titlePageOf,
  titleTopOf,
  type Snapshot,
} from "./p5e2Readings";

const KEYWORD = process.env.P5E2_PAPER_KEYWORD ?? "";
const ISO_DB = process.env.P5E2_ISO_DB ?? "";
const CASES = (process.env.P5E2_CASES ?? "digest,positions,points,split")
  .split(",")
  .filter(Boolean);
const RUN = BRIDGE !== "" && OUT_DIR !== "" && KEYWORD !== "";
const VIEWPORT = { width: 1440, height: 900 };
const browser: Browser | null = RUN ? await launchBrowser() : null;

interface InputRow {
  key: string;
  title: string;
  status: string;
  paragraphs: string[];
  summary: string;
  attempts: number;
  model: string;
  createdAt: string;
  updatedAt: string;
}

/** 隔离副本库里每一节的输入（只读 outline_digest 一张表，别的表不碰）。 */
async function readInputs(dbPath: string, paperId: number): Promise<Record<string, InputRow>> {
  // 动态引入：node:sqlite 只在跑取证时才需要。
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT section_key, title, status, paragraphs_json, summary, attempts, model, created_at, updated_at FROM outline_digest WHERE paper_id = ? ORDER BY position, id",
      )
      .all(paperId) as Array<Record<string, unknown>>;
    const inputs: Record<string, InputRow> = {};
    for (const row of rows) {
      inputs[row.section_key as string] = {
        key: row.section_key as string,
        title: row.title as string,
        status: row.status as string,
        paragraphs: JSON.parse(row.paragraphs_json as string) as string[],
        summary: row.summary as string,
        attempts: row.attempts as number,
        model: row.model as string,
        createdAt: row.created_at as string,
        updatedAt: row.updated_at as string,
      };
    }
    return inputs;
  } finally {
    db.close();
  }
}

const excerpt = (text: string, max = 90): string => {
  const flat = text.replace(/\s+/gu, " ").trim();
  return [...flat].length > max ? `${[...flat].slice(0, max).join("")}…` : flat;
};

/** 质量快照（给主理人看的）：每节的小结和全部要点（前 3 条标出来），每条带来源段的开头。 */
function renderQualityReport(snapshot: Snapshot, inputs: Record<string, InputRow>): string {
  const lines: string[] = [];
  const titled = snapshot.spans.filter((span) => span.titleBlock !== null);
  const digested = snapshot.spans.filter((span) => snapshot.digest.byKey[span.key] !== undefined);
  const pointsTotal = digested.reduce(
    (sum, span) => sum + (snapshot.digest.byKey[span.key]?.points.length ?? 0),
    0,
  );
  lines.push(`# 脉络页要点质量快照（第 ${snapshot.paperId} 篇，${KEYWORD}）`, "");
  lines.push(
    `- 目录上 ${snapshot.spans.length} 个节：落到块上的 ${titled.length} 个（标题文字 ${snapshot.located.title}、目标坐标 ${snapshot.located.dest}、页级降级 ${snapshot.located.page}、落不到位 ${snapshot.located.none}）。`,
    `- 生成要点的节 ${digested.length} 个（参考文献、致谢、没有自己正文的节不生成），要点合计 ${pointsTotal} 条。`,
    "",
  );
  digested.forEach((span, index) => {
    const state = snapshot.digest.byKey[span.key]!;
    const input = inputs[span.key];
    const anchors = snapshot.anchors.find(([key]) => key === span.key)?.[1] ?? [];
    lines.push(
      `## ${index + 1}. ${labelOf(snapshot, span.key)}（p.${span.page}，${span.located}，${span.level === 0 ? "一级节" : `${span.level + 1} 级`}）`,
    );
    lines.push("");
    lines.push(`- 小结：${state.summary || "（空）"}`);
    lines.push(
      `- 输入：${input ? `${input.paragraphs.length} 段，${input.paragraphs.reduce((sum, text) => sum + text.length, 0)} 字` : "（读不到）"}`,
    );
    lines.push(`- 要点 ${state.points.length} 条：`);
    state.points.forEach((point, at) => {
      const anchor = anchors[point.source - 1];
      const paragraph = input?.paragraphs[point.source - 1] ?? "";
      lines.push(
        `  ${at + 1}. ${at < 3 ? "**" : ""}${point.text}${at < 3 ? "**" : ""} — 来源段 ${point.source}${anchor ? `（p.${anchor.page}）` : ""}`,
      );
      lines.push(`     - 段落原文：${excerpt(paragraph, 110)}`);
    });
    lines.push("");
  });
  return lines.join("\n");
}

async function openOutline(page: Page): Promise<void> {
  await setTheme(page, "dark");
  await openPaperBesideToolbox(page, 0, KEYWORD);
  await selectToolboxTab(page, "knowledge");
  await waitFor(
    page,
    "节目录就绪",
    () => document.querySelectorAll('[data-testid="outline-list"] .op-item').length > 0,
    { timeout: 120_000 },
  );
}

/**
 * 等面板上的要点读数稳定：阅读器报过节目录（total > 0）、没有在排队 / 在生成的节了。
 * 后端生成完到面板读数跟上隔一拍（1.5 秒一读），所以不能在后端刚完的那一刻取。
 */
async function waitPaneDigest(page: Page, timeoutMs: number): Promise<Snapshot> {
  const started = Date.now();
  for (;;) {
    const snapshot = await readSnapshot(page);
    if (snapshot.digest.total > 0 && snapshot.digest.pending === 0) {
      return snapshot;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(
        `面板上的要点读数 ${Math.round(timeoutMs / 1000)} 秒没稳定：${JSON.stringify(snapshot.digest.byKey).slice(0, 300)}`,
      );
    }
    await page.waitForTimeout(700);
  }
}

describe.skipIf(!RUN)("P5E2 验收取证（联调桥 + 隔离副本 + 启用中的模型）", () => {
  let vite: Awaited<ReturnType<typeof startVite>> | null = null;

  beforeAll(async () => {
    vite = await startVite();
    if (OUT_DIR) mkdirSync(OUT_DIR, { recursive: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await vite?.server.close();
  });

  it.skipIf(!CASES.includes("digest"))(
    "F5：打开文献不点任何按钮，各节的小结与要点陆续生成，当前所在的节最先出",
    async () => {
      if (!browser || !vite) throw new Error("运行环境没起来");
      const { context, page } = await openApp(browser, vite.base, "bridge", undefined, VIEWPORT);
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      try {
        await openOutline(page);
        const started = Date.now();
        const timeline: Array<{ ms: number; done: string[]; currentKey: string | null }> = [];
        let lastDone = "";
        /** 翻过去看的那一节：还在排队时它应当排到最前面。 */
        let jump: { key: string; at: number; doneBefore: number } | null = null;
        for (;;) {
          const snapshot = await readSnapshot(page);
          if (snapshot.paperId === null) throw new Error("阅读器没报这一篇");
          const status = await digestStatus(page, snapshot.paperId);
          const done = status.items
            .filter((item) => item.status === "done")
            .map((item) => item.key);
          if (done.join(",") !== lastDone) {
            timeline.push({ ms: Date.now() - started, done, currentKey: snapshot.currentKey });
            lastDone = done.join(",");
          }
          // 头一节刚出、别的还在排队：把阅读线挪到目录靠后的一个一级节上（读者翻过去看）。
          // 它还在排队，应当排到最前面、紧接着就出——「当前所在的节先出」。
          if (timeline.length >= 1 && jump === null) {
            const target = snapshot.spans.find(
              (span) => span.level === 0 && (span.page ?? 0) >= 7 && span.titleBlock !== null,
            );
            if (target) {
              const block = snapshot.blocks[target.titleBlock!]!;
              const geometry = snapshot.blocks.find((item) => item.page === block.page)!;
              await scrollLineTo(
                page,
                block.page,
                (geometry.pageTop - (block.top - 60)) / geometry.pageHeight,
              );
              jump = { key: target.key, at: timeline.length, doneBefore: done.length };
            }
          }
          // 排队、在生成的都没有了才算完（失败的节也算处理完）。
          if (
            status.items.length > 0 &&
            status.items.every((item) => item.status === "done" || item.status === "failed")
          ) {
            break;
          }
          if (Date.now() - started > 24 * 60_000) {
            throw new Error("要点生成 24 分钟没完");
          }
          await page.waitForTimeout(700);
        }
        const snapshot = await waitPaneDigest(page, 30_000);
        const pane = await paneReading(page);
        await shot(page, "p5e2-f5-outline-current.png");
        // 折叠态：把当前那一节手动收起来再截一张（一级节收着时也显示两行小结）。
        await page.evaluate(() => {
          document
            .querySelector<HTMLElement>('[data-testid="outline-list"] .op-item.is-current .op-row')
            ?.click();
        });
        await page.waitForTimeout(400);
        await shot(page, "p5e2-f5-outline-collapsed.png");
        // 展开态：点开目录上第一个有要点的节。
        const firstWithPoints = snapshot.spans.find(
          (span) => (snapshot.digest.byKey[span.key]?.points.length ?? 0) > 0,
        );
        if (firstWithPoints) {
          await page.locator(`.op-item[data-key="${firstWithPoints.key}"] .op-row`).first().click();
          await page.waitForTimeout(500);
          await shot(page, "p5e2-f5-outline-expanded.png");
        }
        const inputs = ISO_DB ? await readInputs(ISO_DB, snapshot.paperId!) : {};
        writeFileSync(
          path.join(OUT_DIR, "p5e2-f5-snapshot.json"),
          JSON.stringify(
            { keyword: KEYWORD, timeline, snapshot, pane, inputs, pageErrors },
            null,
            2,
          ),
        );
        writeFileSync(path.join(OUT_DIR, "p5e2-snapshot.json"), JSON.stringify(snapshot, null, 2));
        if (Object.keys(inputs).length > 0) {
          writeFileSync(
            path.join(OUT_DIR, "p5e2-f5-quality.md"),
            renderQualityReport(snapshot, inputs),
          );
        }
        // 读数断言：节目录就绪、要点全部生成完、没有失败的、页面没报错。
        expect(snapshot.spansReady).toBe(true);
        expect(snapshot.spans.length).toBeGreaterThan(0);
        expect(snapshot.digest.total).toBeGreaterThan(0);
        expect(snapshot.digest.pending).toBe(0);
        expect(snapshot.digest.failed).toBe(0);
        expect(pageErrors).toEqual([]);
        // 当前所在的节先出：翻过去看的那一节，是挪过去之后新出的头两个里的一个（挪的时候
        // 正在生成的那一节先出完，紧接着就是它），不是按目录顺序轮到的。
        expect(jump).not.toBeNull();
        // 挪之前已经出了的（时间线上记的是累计的）不算。
        const seen = new Set<string>(timeline[jump!.at - 1]?.done ?? []);
        const orderAfterJump: string[] = [];
        for (const entry of timeline.slice(jump!.at)) {
          for (const key of entry.done) {
            if (!seen.has(key)) {
              seen.add(key);
              orderAfterJump.push(key);
            }
          }
        }
        const rank = orderAfterJump.indexOf(jump!.key);
        writeFileSync(
          path.join(OUT_DIR, "p5e2-f5-jump.json"),
          JSON.stringify(
            {
              jump,
              doneBeforeJump: timeline[jump!.at - 1]?.done ?? [],
              rank,
              orderAfterJump: orderAfterJump.slice(0, 6),
            },
            null,
            2,
          ),
        );
        expect(
          rank,
          `挪过去之后新出来的次序：${orderAfterJump.slice(0, 6).join(" → ")}`,
        ).toBeGreaterThanOrEqual(0);
        expect(rank).toBeLessThanOrEqual(1);
      } finally {
        await context.close();
      }
    },
    25 * 60_000,
  );

  it.skipIf(!CASES.includes("positions"))(
    "F4：当前节的判定——抽 10 个位置，界面高亮的节与按规则独立算出来的一致",
    async () => {
      if (!browser || !vite) throw new Error("运行环境没起来");
      const { context, page } = await openApp(browser, vite.base, "bridge", undefined, VIEWPORT);
      try {
        await openOutline(page);
        const snapshot = await readSnapshot(page);
        const titled = snapshot.spans.filter((span) => span.titleBlock !== null);
        expect(titled.length).toBeGreaterThan(3);
        const positions: Array<{ name: string; page: number; ratio: number | null }> = [];
        const below = (key: string, name: string): void => {
          const top = titleTopOf(snapshot, key);
          const at = titlePageOf(snapshot, key);
          if (top !== null && at !== null) {
            positions.push({ name, page: at, ratio: ratioOf(snapshot, at, top - 60) });
          }
        };
        const justAbove = (key: string, name: string): void => {
          const top = titleTopOf(snapshot, key);
          const at = titlePageOf(snapshot, key);
          if (top !== null && at !== null) {
            positions.push({ name, page: at, ratio: ratioOf(snapshot, at, top + 12) });
          }
        };
        // 1. 文首：阅读线还在全文第一个标题之前。
        positions.push({ name: "文首（第一个标题之前）", page: 1, ratio: 0.06 });
        // 2. 第一个标题之下。
        below(titled[0]!.key, "第一个标题之下");
        // 3–4. 同一页里先后起头的两节：两节之间取前一个，后一个标题之下取后一个。
        const byPage = new Map<number, typeof titled>();
        for (const span of titled) {
          const at = titlePageOf(snapshot, span.key)!;
          byPage.set(at, [...(byPage.get(at) ?? []), span]);
        }
        const pairPage = [...byPage.entries()].find(([, list]) => list.length >= 2);
        if (pairPage) {
          const [, list] = pairPage;
          const second = list[1]!;
          const firstTop = titleTopOf(snapshot, list[0]!.key)!;
          const secondTop = titleTopOf(snapshot, second.key)!;
          positions.push({
            name: `同页两节之间（p.${pairPage[0]}）`,
            page: pairPage[0],
            ratio: ratioOf(snapshot, pairPage[0], (firstTop + secondTop) / 2),
          });
          below(second.key, "同页第二个标题之下");
        }
        // 5–6. 一级节与它第一个子节的交界。
        const parentAt = snapshot.spans.findIndex(
          (span, at) => at > 0 && span.level > 0 && snapshot.spans[at - 1]!.level === 0,
        );
        if (parentAt > 0) {
          const child = snapshot.spans[parentAt]!;
          const parent = snapshot.spans[parentAt - 1]!;
          const childTop = titleTopOf(snapshot, child.key)!;
          const childPage = titlePageOf(snapshot, child.key)!;
          const parentTop = titleTopOf(snapshot, parent.key)!;
          if (titlePageOf(snapshot, parent.key) === childPage) {
            positions.push({
              name: "一级节与子节之间",
              page: childPage,
              ratio: ratioOf(snapshot, childPage, (parentTop + childTop) / 2),
            });
          }
          below(child.key, "子节标题之下");
          justAbove(child.key, "子节标题之上（还没到它）");
        }
        // 8. 附录。
        const appendix = titled.find((span) => /appendix/iu.test(span.title));
        if (appendix) {
          below(appendix.key, "附录标题之下");
        }
        // 9–10. 中间某一级节、末节。
        const middle = titled.filter((span) => span.level === 0)[1];
        if (middle) {
          below(middle.key, "中间某一级节之下");
        }
        below(titled[titled.length - 1]!.key, "末节标题之下");
        expect(positions.length).toBeGreaterThanOrEqual(10);

        const results: Array<Record<string, unknown>> = [];
        for (const [index, position] of positions.entries()) {
          if (position.ratio === null) {
            continue;
          }
          await scrollLineTo(page, position.page, position.ratio);
          await page.waitForTimeout(450);
          const line = lineOf(snapshot, await readingLine(page));
          const currentKey = await readCurrentKey(page);
          const pane = await paneReading(page);
          const expected = line === null ? null : expectedCurrent(snapshot, line);
          const file = `p5e2-f4-position-${String(index + 1).padStart(2, "0")}.png`;
          await shot(page, file);
          results.push({
            at: index + 1,
            name: position.name,
            line,
            expected,
            expectedLabel: expected === null ? null : labelOf(snapshot, expected),
            currentKey,
            currentLabel: pane.currentLabel,
            barKey: pane.barKey,
            barPage: pane.barPage,
            currentOpen: pane.currentOpen,
            match: expected === currentKey && pane.barKey === expected,
            screenshot: file,
          });
        }
        writeFileSync(
          path.join(OUT_DIR, "p5e2-f4-positions.json"),
          JSON.stringify(results, null, 2),
        );
        const matched = results.filter((row) => row.match).length;
        // 验收口径：10 个位置不少于 9 次对得上。
        expect(results.length).toBeGreaterThanOrEqual(10);
        expect(
          matched,
          JSON.stringify(
            results.filter((row) => !row.match),
            null,
            2,
          ),
        ).toBeGreaterThanOrEqual(Math.ceil(results.length * 0.9));
      } finally {
        await context.close();
      }
    },
    25 * 60_000,
  );

  it.skipIf(!CASES.includes("points"))(
    "要点出处：抽 20 条逐条点出处，记下落到哪一页、原文在不在那一页的文本层里",
    async () => {
      if (!browser || !vite) throw new Error("运行环境没起来");
      const { context, page } = await openApp(browser, vite.base, "bridge", undefined, VIEWPORT);
      try {
        await openOutline(page);
        // 要点可能还在生成：等面板上的读数稳定（没有在排队、在生成的节了，并且已经有读数）。
        const snapshot = await waitPaneDigest(page, 25 * 60_000);
        expect(snapshot.digest.total).toBeGreaterThan(0);
        // 按目录顺序、每节最多 3 条，凑 20 条。
        const picks: Array<{ key: string; at: number; text: string; source: number }> = [];
        for (const span of snapshot.spans) {
          const state = snapshot.digest.byKey[span.key];
          if (!state) continue;
          state.points.slice(0, 3).forEach((point, at) => {
            if (picks.length < 20) {
              picks.push({ key: span.key, at, text: point.text, source: point.source });
            }
          });
        }
        expect(picks.length).toBeGreaterThanOrEqual(20);
        const inputs = ISO_DB ? await readInputs(ISO_DB, snapshot.paperId!) : {};
        const results: Array<Record<string, unknown>> = [];
        for (const [index, pick] of picks.entries()) {
          const row = page.locator(`.op-item[data-key="${pick.key}"]`);
          if (!(await row.evaluate((node) => node.classList.contains("is-open")))) {
            await row.locator(".op-row").first().click();
            await page.waitForTimeout(250);
          }
          const anchor = snapshot.anchors.find(([key]) => key === pick.key)?.[1][pick.source - 1];
          // 上一处的落点框要收干净：它只亮 1.5 秒，不等它收掉就点下一条，等会儿看到的是上一处。
          await waitFor(
            page,
            "上一处落点框收掉",
            () => !document.querySelector('[data-testid="kg-para-frame"]'),
            { timeout: 5000 },
          );
          const clickedAt = Date.now();
          await page.locator(`[data-testid="outline-point-${pick.key}-${pick.at}"]`).click();
          // 落点框只亮 1.5 秒，跳转要滚、要等页面渲染才出：盯着等它出来、记下等了多久。
          // 定死了等 1.6 秒再去读，出得早的那几条框已经收了（rebase 后重跑的那一轮读丢过一条）。
          let frameAfterMs: number | null = null;
          for (let waited = 0; waited < 12_000; waited += 100) {
            if (
              await page.evaluate(() => !!document.querySelector('[data-testid="kg-para-frame"]'))
            ) {
              frameAfterMs = Date.now() - clickedAt;
              break;
            }
            await page.waitForTimeout(100);
          }
          // 框出来了再给文本层一点时间画完（框还要亮一秒多，来得及读）。
          await page.waitForTimeout(300);
          const landing = await page.evaluate(() => {
            const frame = document.querySelector<HTMLElement>('[data-testid="kg-para-frame"]');
            const flash = document.querySelector<HTMLElement>('[data-testid="kg-flash"]');
            const on = frame ?? flash;
            const pageNumber = on?.closest<HTMLElement>(".pdf-page")?.dataset.pageNumber ?? null;
            const layer = pageNumber
              ? document.querySelector<HTMLElement>(
                  `.pdf-page[data-page-number="${pageNumber}"] .textLayer`,
                )
              : null;
            return {
              pageNumber,
              hasFrame: frame !== null,
              hasFlash: flash !== null,
              layerText: layer?.textContent ?? "",
            };
          });
          const file = `p5e2-points-${String(index + 1).padStart(2, "0")}.png`;
          await shot(page, file);
          // 锚的原文在这一页的文本层里找不找得到（与落点同一种找法：忽略空白与连字符）。
          const found = anchor
            ? await page.evaluate(
                async ({ text, needle }) => {
                  // 同 readSnapshot：页面里取应用正在用的那个模块，不写 import()（会被 vitest 转译改写）。
                  const landing = (await new Function("u", "return import(u)")(
                    "/src/reader/knowledgeLanding.ts",
                  )) as { findTextInLayer: (pageText: string, want: string) => unknown };
                  return landing.findTextInLayer(text, needle) !== null;
                },
                { text: landing.layerText, needle: anchor.needle },
              )
            : false;
          results.push({
            at: index + 1,
            section: labelOf(snapshot, pick.key),
            point: pick.text,
            source: pick.source,
            anchor,
            landingPage: landing.pageNumber,
            hasFrame: landing.hasFrame,
            frameAfterMs,
            needleFoundInLayer: found,
            paragraph: inputs[pick.key]?.paragraphs[pick.source - 1] ?? null,
            screenshot: file,
          });
          // 收起这一节，列表回到原样。
          await row.locator(".op-row").first().click();
          await page.waitForTimeout(200);
        }
        writeFileSync(path.join(OUT_DIR, "p5e2-points.json"), JSON.stringify(results, null, 2));
        // 每一条都落到了锚所在的那一页。
        const wrongPage = results.filter(
          (row) => row.landingPage !== String((row.anchor as { page: number } | undefined)?.page),
        );
        expect(wrongPage, JSON.stringify(wrongPage, null, 2)).toEqual([]);
      } finally {
        await context.close();
      }
    },
    25 * 60_000,
  );

  it.skipIf(!CASES.includes("split"))(
    "并排译文开着：当前节照常判；点了要点，两栏一起落到来源页",
    async () => {
      if (!browser || !vite) throw new Error("运行环境没起来");
      const { context, page } = await openApp(browser, vite.base, "bridge", undefined, VIEWPORT);
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      /** 原栏（或译文栏）的阅读线落在哪一页。 */
      const linePageOf = (selector: string): Promise<number | null> =>
        page.evaluate((target) => {
          const scroller = document.querySelector<HTMLElement>(`[data-testid="${target}"]`);
          if (!scroller || scroller.clientHeight === 0) return null;
          const box = scroller.getBoundingClientRect();
          const lineY = box.top + scroller.clientHeight / 3;
          for (const element of scroller.querySelectorAll<HTMLElement>(
            '[data-testid^="pdf-page-"]',
          )) {
            const rect = element.getBoundingClientRect();
            if (rect.top <= lineY && lineY < rect.bottom) return Number(element.dataset.pageNumber);
          }
          return null;
        }, selector);
      try {
        await openOutline(page);
        await waitPaneDigest(page, 30_000);
        // 开并排：读的是缓存译文（这一篇有整篇译文缓存，不调模型）。
        await page.locator('[data-testid="translate-toggle"]').click();
        await waitFor(
          page,
          "译文栏",
          () => !!document.querySelector('[data-testid="translate-pane"]'),
          { timeout: 15_000 },
        );
        // 译文块画出来再量：两栏宽度从这一刻起不再变。
        await waitFor(
          page,
          "译文块",
          () =>
            document.querySelectorAll('[data-testid="translate-pane"] .translate-block').length > 0,
          { timeout: 30_000 },
        ).catch(() => null);
        await page.waitForTimeout(800);
        // 开并排会重排版面：节范围重读一遍，再挑同页先后起头的两节。
        const snapshot = await readSnapshot(page);
        const titled = snapshot.spans.filter((span) => span.titleBlock !== null);
        const byPage = new Map<number, typeof titled>();
        for (const span of titled) {
          const at = titlePageOf(snapshot, span.key)!;
          byPage.set(at, [...(byPage.get(at) ?? []), span]);
        }
        const pair = [...byPage.entries()].find(([, list]) => list.length >= 2);
        expect(pair, "这一篇没有同页两节").toBeDefined();
        const [pairPage, list] = pair!;
        const spots: Array<{ name: string; ratio: number | null; label: string }> = [
          // 两节之间：后一节标题上方一点点，还是前一节。
          {
            name: "同页两节之间",
            ratio: ratioOf(snapshot, pairPage, titleTopOf(snapshot, list[1]!.key)! + 12),
            label: labelOf(snapshot, list[0]!.key),
          },
          // 后一节标题之下。
          {
            name: "同页第二个标题之下",
            ratio: ratioOf(snapshot, pairPage, titleTopOf(snapshot, list[1]!.key)! - 60),
            label: labelOf(snapshot, list[1]!.key),
          },
        ];
        const positions: Array<Record<string, unknown>> = [];
        for (const spot of spots) {
          if (spot.ratio === null) continue;
          await scrollLineTo(page, pairPage, spot.ratio);
          await page.waitForTimeout(900);
          const line = await readingLine(page);
          const currentKey = await readCurrentKey(page);
          const onPaper = lineOf(snapshot, line);
          const expected = onPaper === null ? null : expectedCurrent(snapshot, onPaper);
          positions.push({
            name: spot.name,
            line,
            expected,
            currentKey,
            label: currentKey === null ? null : labelOf(snapshot, currentKey),
            match: currentKey === expected,
            translateLinePage: await linePageOf("translate-pane"),
          });
          await shot(page, `p5e2-split-${positions.length === 1 ? "between" : "below"}.png`);
        }
        // 点要点：挑一个来源在第 2 页往后、离得远一点的节，点它第一条要点的行尾页码。
        const pick = snapshot.spans.find(
          (span) =>
            (snapshot.anchors.find(([key]) => key === span.key)?.[1][0]?.page ?? 0) >= 2 &&
            (snapshot.digest.byKey[span.key]?.points.length ?? 0) > 0,
        );
        expect(pick, "没有来源在第 2 页往后的要点").toBeDefined();
        const anchor = snapshot.anchors.find(([key]) => key === pick!.key)![1][0];
        const row = page.locator(`.op-item[data-key="${pick!.key}"]`);
        if (!(await row.evaluate((node) => node.classList.contains("is-open")))) {
          await row.locator(".op-row").first().click();
          await page.waitForTimeout(250);
        }
        const leftBefore = await readingLine(page);
        const clickedAt = Date.now();
        await page.locator(`[data-testid="outline-point-${pick!.key}-0"]`).click();
        // 落点框只亮 1.5 秒；并排下两栏联动、版面重排，出得比单栏慢。盯着等它出来，记下等了多久。
        let frameAfterMs: number | null = null;
        for (let waited = 0; waited < 12_000; waited += 150) {
          if (
            await page.evaluate(() => !!document.querySelector('[data-testid="kg-para-frame"]'))
          ) {
            frameAfterMs = Date.now() - clickedAt;
            break;
          }
          await page.waitForTimeout(150);
        }
        const landing = await page.evaluate(() => {
          const frame = document.querySelector<HTMLElement>('[data-testid="kg-para-frame"]');
          return {
            hasFrame: frame !== null,
            framePage: frame?.closest<HTMLElement>(".pdf-page")?.dataset.pageNumber ?? null,
            paneOpen: !!document.querySelector('[data-testid="outline-list"]'),
            translateBlocks: document.querySelectorAll(
              '[data-testid="translate-pane"] .translate-block',
            ).length,
          };
        });
        const leftAfter = await readingLine(page);
        await shot(page, "p5e2-split-jump.png");
        const jump = {
          section: labelOf(snapshot, pick!.key),
          point: snapshot.digest.byKey[pick!.key]!.points[0]!.text,
          anchorPage: anchor.page,
          leftBefore: leftBefore.page,
          leftAfter: leftAfter.page,
          translateAfter: await linePageOf("translate-pane"),
          frameAfterMs,
          ...landing,
        };
        writeFileSync(
          path.join(OUT_DIR, "p5e2-split.json"),
          JSON.stringify({ positions, jump, pageErrors }, null, 2),
        );
        // 并排下当前节照常判：两处都对得上；译文栏的阅读线也在同一页（两栏按页对齐）。
        expect(positions.map((item) => item.match)).toEqual(positions.map(() => true));
        expect(positions.map((item) => item.translateLinePage)).toEqual(
          positions.map(() => pairPage),
        );
        // 点了要点：原栏阅读线落到锚所在的那一页，落点框在那一页，译文栏也到了那一页，面板不收。
        expect(jump.anchorPage).toBeGreaterThan(1);
        expect(jump.leftAfter).toBe(jump.anchorPage);
        expect(jump.framePage).toBe(String(jump.anchorPage));
        expect(jump.translateAfter).toBe(jump.anchorPage);
        expect(jump.paneOpen).toBe(true);
        expect(jump.translateBlocks).toBeGreaterThan(0);
        expect(pageErrors).toEqual([]);
      } finally {
        await context.close();
      }
    },
    10 * 60_000,
  );
});
