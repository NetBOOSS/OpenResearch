// @vitest-environment node
/**
 * 五期 UX2 验收取证（脉络页两条体验修复：A 底色定位、B 右栏层次）。不是门禁的一部分。
 *
 * A 组在真浏览器里逐条点脉络条目，读正文上的落点：档（hit / paragraph / page）、落在哪一页、
 * 蓝框与底色的矩形、底色的合成方式；滚动 / 缩放 / resize 的每一帧，只要落点亮着，底色就得压在
 * 命中文字此刻的行矩形上（误差 ≤ 2px）、整份文档只有一层（无残影、不叠框）；段锚点降级、
 * 页锚点、未找到出处各一镜。
 * B 组量右栏脉络栏：字号 / 字重 / 行高 / 内边距 / 边框 / 强调条的读数，双主题的对比度（≥ 4.5:1），
 * 灰度眯眼（当前卡面 vs 栏底、分组标签 vs 条目）的读数与截图。三档宽度 × 三档窗口的溢出护栏
 * 在 overflow.test.ts 里跑（OVERFLOW_VIEWS，见报告）。
 *
 * 两种后端都跑得了：fake（样本 PDF + 假图谱 / 假要点）不用联调桥；设了 PAPER_READER_BRIDGE
 * 就走真实命令本体 + 隔离副本库（A 组 20 条逐点核对要真实要点与真实锚，用 bridge）。
 * 只在设了 OVERFLOW_OUT_DIR 时跑（要落截图与读数），平时跳过。P5UX2_CASES 只跑这几项。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { BRIDGE, OUT_DIR, launchBrowser, openApp, shot, startVite, waitFor } from "./harness";
import { openPaperBesideToolbox, selectToolboxTab, setTheme } from "./views";
import { fakeInitScript } from "./fakeBackend";
import {
  readSnapshot,
  type DigestStateReading,
  type PointReading,
  type Snapshot,
} from "./p5e2Readings";

const VIEWPORT = { width: 1440, height: 900 };
const RUN = OUT_DIR !== "";
const BACKEND = BRIDGE ? "bridge" : "fake";
/** 打开哪一篇：假后端用自带书签的样本（Attention Is All You Need）；联调桥按环境变量给关键字。 */
const KEYWORD = process.env.P5UX2_PAPER_KEYWORD ?? "";
const FAKE_KEYWORD = "Attention Is All You Need";
const ONLY = (process.env.P5UX2_CASES ?? "").split(",").filter(Boolean);
const has = (name: string) => ONLY.length === 0 || ONLY.includes(name);
const browser: Browser | null = RUN ? await launchBrowser() : null;
let vite: Awaited<ReturnType<typeof startVite>> | null = null;

beforeAll(async () => {
  if (RUN) vite = await startVite();
});

afterAll(async () => {
  await vite?.server.close();
  await browser?.close();
});

import {
  readLanding as readLandingFn,
  hitRectsInPage,
  textUnderRects,
  installSampler,
  readSamples,
  jumpFromPage,
  removeTextLayer,
  setGrayscale,
  measureContrast,
  readTypography,
  excerpt,
  frameSlack,
  misalignment,
  skeleton,
  union,
  type ContrastRow,
  type LandingReading,
} from "./p5ux2PageFns";

/**
 * 页面里要用的那几个模块（knowledgeLanding / textMarks / knowledgeStore）：开发服务器上同一个 URL
 * 就是应用正在用的那个实例。不能写 import()——这个函数会被 vitest 先转一遍。
 */
async function pageModules(page: Page) {
  await page.evaluate(async () => {
    const load = (url: string) => new Function("u", "return import(u)")(url);
    (window as unknown as { __mods: unknown }).__mods = {
      landing: await load("/src/reader/knowledgeLanding.ts"),
      marks: await load("/src/reader/textMarks.ts"),
      store: await load("/src/reader/knowledgeStore.ts"),
    };
  });
}

/** 页面里的那一份落点读数（Playwright 直接送函数进去）。 */
const readLanding = readLandingFn;
// ── 导航 ────────────────────────────────────────────────────────────────────

async function openWindow(theme: "dark" | "light" = "dark", viewport = VIEWPORT) {
  if (!browser || !vite) throw new Error("运行环境没起来");
  const harness = await openApp(
    browser,
    vite.base,
    BACKEND,
    BACKEND === "fake" ? fakeInitScript(theme) : undefined,
    viewport,
  );
  // 联调桥的主题在副本库的设置里：按这一档点过去（假后端由 initScript 给了）。
  if (BACKEND !== "fake") {
    await setTheme(harness.page, theme);
  }
  return harness;
}

async function openOutline(page: Page): Promise<void> {
  await openPaperBesideToolbox(page, 0, KEYWORD || FAKE_KEYWORD);
  await selectToolboxTab(page, "knowledge");
  await waitFor(
    page,
    "节目录",
    () =>
      document.querySelectorAll('[data-testid="outline-list"] [data-testid^="outline-item-"]')
        .length > 0,
    { timeout: 30_000 },
  );
  await pageModules(page);
}

/**
 * 等落点亮起来（滚动停稳之后）或出「未找到出处」的提示，返回读数。亮了之后再稳一稳：阅读器的
 * 滚动区宽度会变一下（滚动条出没、侧栏开合），页面按新宽度重画——重画时整层先收、新文本层画好
 * 再按它重量。亮着、整份文档一层、且 350ms 内没再变，才算数。
 */
async function waitLanding(page: Page, what: string, timeout = 15_000): Promise<LandingReading> {
  const deadline = Date.now() + timeout;
  for (;;) {
    await waitFor(
      page,
      what,
      () => {
        const layer = document.querySelector('[data-testid="kg-landing"]');
        return (
          (layer?.classList.contains("is-shown") ?? false) ||
          !!document.querySelector('[data-testid="landing-notice"]')
        );
      },
      { timeout: Math.max(1_000, deadline - Date.now()) },
    );
    const before = await page.evaluate(readLanding);
    if (before.count === 0 && before.notice !== "") {
      return before;
    }
    await page.waitForTimeout(350);
    const after = await page.evaluate(readLanding);
    if ((after.shown && after.count === 1) || Date.now() > deadline) {
      return after;
    }
  }
}

interface Pick {
  kind: "section" | "point" | "data" | "result" | "relation";
  key: string;
  label: string;
  /** 要去正文里找的原文（面板发的那一个）。 */
  needle: string;
  page: number;
  testid: string;
}

/** 按目录顺序凑 20 条：每节 页码 + 前两条要点 + 第一条数据 / 结果；带关系的节再各取第一条。 */
interface RelationReading {
  subject: string;
  object: string;
  subjectZh: string;
  objectZh: string;
  sourcePage: number;
}

/** 每一节里的关系（与面板同一套归法：sectionContent.buildContentIndex）。 */
async function readRelations(
  page: Page,
  paperId: number,
): Promise<Record<string, RelationReading[]>> {
  return page.evaluate(
    async ({ paperId }) => {
      const load = (url: string) => new Function("u", "return import(u)")(url);
      const brain = await load("/src/api/brain.ts");
      const digest = await load("/src/api/digest.ts");
      const content = await load("/src/reader/sectionContent.ts");
      const nav = await load("/src/reader/readerNav.ts");
      const [subgraph, ranges] = await Promise.all([
        brain.kgPaperSubgraph(paperId),
        digest.kgSegmentSpans(paperId),
      ]);
      const index = content.buildContentIndex(
        nav.readerNav.spans,
        [...nav.readerBlocks.value],
        nav.readerPageTextOf.value,
        {
          nodes: subgraph.nodes ?? [],
          edges: subgraph.edges ?? [],
          segmentSpans: ranges ?? [],
          highlights: [],
          notes: [],
        },
      );
      const out: Record<
        string,
        Array<{
          subject: string;
          object: string;
          subjectZh: string;
          objectZh: string;
          sourcePage: number;
        }>
      > = {};
      for (const [key, item] of index.bySection) {
        out[key] = item.relations.map(
          (r: {
            subject: string;
            object: string;
            subjectZh?: string;
            objectZh?: string;
            sourcePage: number;
          }) => ({
            subject: r.subject,
            object: r.object,
            subjectZh: r.subjectZh ?? "",
            objectZh: r.objectZh ?? "",
            sourcePage: r.sourcePage,
          }),
        );
      }
      return out;
    },
    { paperId },
  );
}

async function collectPicks(
  page: Page,
  snapshot: Snapshot,
  want: number,
): Promise<{ picks: Pick[]; relationsOf: Record<string, RelationReading[]> }> {
  const picks: Pick[] = [];
  const labelOf = (key: string) =>
    snapshot.titleZh[key] ?? snapshot.spans.find((s) => s.key === key)?.title ?? key;
  const relationsOf = await readRelations(page, snapshot.paperId ?? 0);
  for (const span of snapshot.spans) {
    if (picks.length >= want) break;
    if (span.page === null) continue;
    picks.push({
      kind: "section",
      key: span.key,
      label: labelOf(span.key),
      needle: span.anchorText || span.title,
      page: span.page,
      testid: `outline-page-${span.key}`,
    });
    const state = snapshot.digest.byKey[span.key] as
      | (DigestStateReading & {
          datasets?: Array<{ name: string; source: number }>;
          results?: Array<{ metric: string; value: string; source: number }>;
        })
      | undefined;
    const anchors = snapshot.anchors.find(([key]) => key === span.key)?.[1] ?? [];
    if (state?.status === "done") {
      state.points.slice(0, 2).forEach((point: PointReading, at: number) => {
        const anchor = anchors[point.source - 1];
        if (anchor && picks.length < want) {
          picks.push({
            kind: "point",
            key: span.key,
            label: labelOf(span.key),
            needle: anchor.needle,
            page: anchor.page,
            testid: `outline-point-${span.key}-${at}`,
          });
        }
      });
      const data = state.datasets?.[0];
      if (data && anchors[data.source - 1] && picks.length < want) {
        picks.push({
          kind: "data",
          key: span.key,
          label: labelOf(span.key),
          needle: anchors[data.source - 1]!.needle,
          page: anchors[data.source - 1]!.page,
          testid: `outline-dataset-${span.key}-0`,
        });
      }
      const result = state.results?.[0];
      if (result && anchors[result.source - 1] && picks.length < want) {
        picks.push({
          kind: "result",
          key: span.key,
          label: labelOf(span.key),
          needle: anchors[result.source - 1]!.needle,
          page: anchors[result.source - 1]!.page,
          testid: `outline-result-${span.key}-0`,
        });
      }
    }
    const relation = relationsOf[span.key]?.[0];
    if (relation && picks.length < want) {
      picks.push({
        kind: "relation",
        key: span.key,
        label: labelOf(span.key),
        needle: relation.subject || relation.object,
        page: relation.sourcePage,
        testid: `relation:${span.key}`,
      });
    }
  }
  return { picks: picks.slice(0, want), relationsOf };
}

async function clickPick(page: Page, pick: Pick): Promise<void> {
  const row = page.locator(`.op-item[data-key="${pick.key}"]`);
  if (pick.kind === "section") {
    await row.locator(`[data-testid="${pick.testid}"]`).click();
    return;
  }
  if (pick.kind === "relation") {
    if (!(await row.evaluate((node) => node.classList.contains("is-open")))) {
      await row.locator(".op-row").first().click();
      await page.waitForTimeout(200);
    }
    const toggle = row.locator('[data-testid^="outline-relations-toggle-"]');
    if ((await toggle.getAttribute("aria-expanded")) !== "true") {
      await toggle.click();
      await page.waitForTimeout(150);
    }
    await row.locator(".op-rel-row").first().click();
    return;
  }
  if (!(await row.evaluate((node) => node.classList.contains("is-open")))) {
    await row.locator(".op-row").first().click();
    await page.waitForTimeout(200);
  }
  await page.locator(`[data-testid="${pick.testid}"]`).click();
}

/**
 * 关系那一行实际是哪一条：面板按谓词分组，DOM 里的第一行不一定是 relations[0]。读行上的主语
 * （中文优先）和页码，回数据里找同一条；needle = 主语原名（没有就宾语），与面板的 jumpToRelation 同一口径。
 */
async function resolveRelationPick(
  page: Page,
  pick: Pick,
  relations: Array<{
    subject: string;
    object: string;
    subjectZh: string;
    objectZh: string;
    sourcePage: number;
  }>,
): Promise<Pick> {
  const row = page.locator(`.op-item[data-key="${pick.key}"]`);
  if (!(await row.evaluate((node) => node.classList.contains("is-open")))) {
    await row.locator(".op-row").first().click();
    await page.waitForTimeout(200);
  }
  const toggle = row.locator('[data-testid^="outline-relations-toggle-"]');
  if ((await toggle.getAttribute("aria-expanded")) !== "true") {
    await toggle.click();
    await page.waitForTimeout(150);
  }
  const first = row.locator(".op-rel-row").first();
  const shown = await first.evaluate((node) => ({
    subject: node.querySelector(".op-rel-text")?.textContent?.trim() ?? "",
    page: Number((node.querySelector(".op-rel-page")?.textContent ?? "").replace(/\D/g, "")),
  }));
  const relation =
    relations.find(
      (item) =>
        item.sourcePage === shown.page && (item.subjectZh || item.subject) === shown.subject,
    ) ?? relations[0];
  return {
    ...pick,
    needle: relation?.subject || relation?.object || pick.needle,
    page: relation?.sourcePage ?? pick.page,
    testid: `relation:${pick.key}:${shown.page}:${shown.subject}`,
  };
}

describe.skipIf(!RUN)("五期 UX2 取证：底色定位（A）与右栏层次（B）", () => {
  it.skipIf(!has("smoke"))(
    "冒烟：点一节的页码，落点亮起来——蓝框框住块、底色一行一个、multiply",
    async () => {
      const { context, page } = await openWindow("dark");
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      try {
        await openOutline(page);
        const first = page
          .locator('[data-testid="outline-list"] [data-testid^="outline-page-"]')
          .first();
        const label = await first.textContent();
        await first.click();
        const landing = await waitLanding(page, "落点亮起来");
        await shot(page, "p5ux2-smoke-landing.png");
        writeFileSync(
          path.join(OUT_DIR, "p5ux2-smoke.json"),
          JSON.stringify({ backend: BACKEND, label, landing, pageErrors }, null, 2),
        );
        expect(landing.count).toBe(1);
        expect(landing.shown).toBe(true);
        expect(landing.frame).not.toBeNull();
        expect(landing.framePadding).toBe("3px");
        expect(landing.frameBorder).toBe("2px");
        expect(landing.tints.length).toBeGreaterThan(0);
        expect(landing.tintBlend).toBe("multiply");
        expect(pageErrors).toEqual([]);
      } finally {
        await context.close();
      }
    },
    3 * 60_000,
  );

  it.skipIf(!has("entries"))(
    "A1 落点 20 条逐点核对：每条落到锚所在的那一页，底色压在命中文字上、框把它框住",
    async () => {
      const { context, page } = await openWindow("dark");
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      try {
        await openOutline(page);
        // 要点可能还在生成（联调桥）：等面板上的读数稳定。
        await page.waitForTimeout(1500);
        const snapshot = await readSnapshot(page);
        const { picks, relationsOf } = await collectPicks(page, snapshot, 20);
        const results: Array<Record<string, unknown>> = [];
        for (const [index, rawPick] of picks.entries()) {
          // 关系：DOM 里分组后的第一行是哪一条，读了行上的主语和页码再定 needle / 页。
          const pick =
            rawPick.kind === "relation"
              ? await resolveRelationPick(page, rawPick, relationsOf[rawPick.key] ?? [])
              : rawPick;
          await clickPick(page, pick);
          const clickedAt = Date.now();
          const landing = await waitLanding(page, `第 ${index + 1} 条落点亮起来`, 15_000);
          const afterMs = Date.now() - clickedAt;
          const file = `p5ux2-a1-${String(index + 1).padStart(2, "0")}.png`;
          await shot(page, file);
          const hitRects = await page.evaluate(hitRectsInPage, {
            pageNumber: pick.page,
            needle: pick.needle,
          });
          // 稳一稳再量一次：落地刚停稳那一刻文本层要是还在重画，这一读数会和停稳后差一点。
          await page.waitForTimeout(400);
          const hitRectsSettled = await page.evaluate(hitRectsInPage, {
            pageNumber: pick.page,
            needle: pick.needle,
          });
          const landingSettled = await page.evaluate(readLanding);
          const tinted = await page.evaluate(textUnderRects, {
            pageNumber: Number(landingSettled.pageNumber),
            rects: landingSettled.tints,
          });
          const tintUnion = union(landingSettled.tints);
          const slack =
            landingSettled.frame && tintUnion ? frameSlack(landingSettled.frame, tintUnion) : null;
          const hitUnion = union(hitRectsSettled ?? []);
          const layerScale = await page.evaluate((pageNumber) => {
            const layer = document.querySelector<HTMLElement>(
              `.pdf-page[data-page-number="${pageNumber}"] .textLayer`,
            );
            const paper = document.querySelector<HTMLElement>(
              `.pdf-page[data-page-number="${pageNumber}"] .page-placeholder`,
            );
            return layer && paper
              ? {
                  declared: layer.style.getPropertyValue("--total-scale-factor"),
                  paperWidth: Math.round(paper.getBoundingClientRect().width * 100) / 100,
                }
              : null;
          }, pick.page);
          const row = {
            at: index + 1,
            kind: pick.kind,
            section: pick.label,
            needle: excerpt(pick.needle),
            anchorPage: pick.page,
            tier: landingSettled.tier,
            tag: landingSettled.tag,
            landingPage: Number(landingSettled.pageNumber),
            pageMatch: Number(landingSettled.pageNumber) === pick.page,
            // 底色的条数按稳下来之后的读数（WebKit 上刚亮那一拍文本层可能还在重画，先量到 0）
            tintCount: landingSettled.tints.length,
            tintCountAtShow: landing.tints.length,
            hitLineCount: hitRects?.length ?? 0,
            layerScale,
            hitRects: (hitRects ?? []).map((r) =>
              [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10),
            ),
            hitRectsSettled: (hitRectsSettled ?? []).map((r) =>
              [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10),
            ),
            tintsSettled: landingSettled.tints.map((r) =>
              [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10),
            ),
            tints: landing.tints.map((r) =>
              [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10),
            ),
            // 底色与命中行矩形的外接框差（hit 档才有）
            tintMisalign:
              landingSettled.tier === "hit" && tintUnion && hitUnion
                ? Math.round(misalignment(tintUnion, hitUnion) * 10) / 10
                : null,
            frameSlack: slack,
            needleInTint:
              landingSettled.tier === "hit"
                ? skeleton(tinted).includes(skeleton(pick.needle))
                : null,
            count: landingSettled.count,
            afterMs,
            screenshot: file,
          };
          results.push(row);
          // 收起这一节，列表回到原样（下一条从干净的开始）。
          const item = page.locator(`.op-item[data-key="${pick.key}"]`);
          if (await item.evaluate((node) => node.classList.contains("is-open"))) {
            await item.locator(".op-row").first().click();
            await page.waitForTimeout(120);
          }
        }
        writeFileSync(
          path.join(OUT_DIR, "p5ux2-a1-entries.json"),
          JSON.stringify(results, null, 2),
        );
        expect(results).toHaveLength(20);
        for (const row of results) {
          expect(row.pageMatch, `${row.at} ${row.kind} ${row.section}：落点页不对`).toBe(true);
          expect(row.count, `${row.at}：整份文档不止一层落点`).toBe(1);
          if (row.tier === "hit") {
            expect(row.tintCount, `${row.at}：hit 档没有底色`).toBeGreaterThan(0);
            expect(row.needleInTint, `${row.at}：底色下的字不是条目指的那段`).toBe(true);
            expect(row.tintMisalign ?? 99, `${row.at}：底色没压在命中文字上`).toBeLessThanOrEqual(
              2,
            );
            const slack = row.frameSlack as {
              left: number;
              top: number;
              right: number;
              bottom: number;
            };
            expect(
              Math.min(slack.left, slack.top, slack.right, slack.bottom),
              `${row.at}：框没框住底色`,
            ).toBeGreaterThanOrEqual(2);
          }
        }
        expect(pageErrors).toEqual([]);
      } finally {
        await context.close();
      }
    },
    30 * 60_000,
  );

  it.skipIf(!has("alignment"))(
    "A2 滚动 / 缩放 / resize 无残影：每一帧只要落点亮着，底色就压在命中文字此刻的位置上（≤ 2px），全程只有一层",
    async () => {
      const { context, page } = await openWindow("dark");
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      try {
        await openOutline(page);
        await page.waitForTimeout(1500);
        const snapshot = await readSnapshot(page);
        // 挑一条底色跨行的（一行一个矩形）：按原文长度排，逐条落过去试，头一条底色 ≥ 2 行的就用它。
        // v0.4.5 起要点 / 数据 / 结果的原文只是段头，盖不住整段就退到 paragraph（只画框、没有底色）：
        // 一条染底色的都挑不到时，就拿退到段的那一条量框的稳定性（读数里如实记 tier）。
        const { picks } = await collectPicks(page, snapshot, 60);
        const candidates = picks
          .filter((p) => p.kind !== "section")
          .sort((a, b) => [...b.needle].length - [...a.needle].length)
          .slice(0, 12);
        let chosen: { pick: Pick; landing: LandingReading } | null = null;
        let singleLine: { pick: Pick; landing: LandingReading } | null = null;
        let degraded: { pick: Pick; landing: LandingReading } | null = null;
        for (const candidate of candidates) {
          await clickPick(page, candidate);
          const landing = await waitLanding(page, "落点亮起来");
          if (landing.tier === "hit") {
            if (landing.tints.length >= 2) {
              chosen = { pick: candidate, landing };
              break;
            }
            singleLine ??= { pick: candidate, landing };
          } else if (landing.tier === "paragraph") {
            degraded ??= { pick: candidate, landing };
          }
        }
        // 一条跨行的都没有：退回只染一行的；染不了的都没有：退回退到段的那一条（读数里如实记 tier / tints）。
        const long = chosen?.pick ?? singleLine?.pick ?? degraded?.pick ?? candidates[0]!;
        let first = chosen?.landing ?? null;
        if (!first) {
          await clickPick(page, long);
          first = await waitLanding(page, "落点亮起来");
        }
        const tinted = first.tier === "hit";
        await shot(page, "p5ux2-a2-0-landed.png");
        const stageReadings: Record<string, unknown> = {};
        const sample = async (stage: string, action: () => Promise<void>) => {
          await page.evaluate(installSampler, long.needle);
          await action();
          await page.waitForTimeout(900);
          const samples = await page.evaluate(readSamples);
          const landing = await page.evaluate(readLanding);
          const shown = samples.filter((s) => s.shown);
          stageReadings[stage] = {
            frames: samples.length,
            shownFrames: shown.length,
            maxCount: Math.max(...samples.map((s) => s.count)),
            maxFrames: Math.max(...samples.map((s) => s.frames)),
            maxMisalign: shown.length ? Math.max(...shown.map((s) => s.mis ?? 0)) : null,
            landingCount: landing.count,
            shown: landing.shown,
            tier: landing.tier,
            tintCount: landing.tints.length,
          };
          await shot(page, `p5ux2-a2-${stage}.png`);
        };
        await sample("1-scroll", async () => {
          await page.mouse.move(600, 450);
          await page.mouse.wheel(0, 320);
          await page.waitForTimeout(500);
          await page.mouse.wheel(0, -320);
        });
        await sample("2-zoom-in", async () => {
          await page.locator('[data-testid="zoom-in"]').click();
        });
        await sample("3-zoom-out", async () => {
          await page.locator('[data-testid="zoom-out"]').click();
        });
        await sample("4-resize", async () => {
          await page.setViewportSize({ width: 1280, height: 800 });
          await page.waitForTimeout(500);
          await page.setViewportSize(VIEWPORT);
        });
        const final = await page.evaluate(readLanding);
        const hitRects = await page.evaluate(hitRectsInPage, {
          pageNumber: Number(final.pageNumber),
          needle: long.needle,
        });
        const finalMisalign =
          final.tier === "hit" && hitRects && hitRects.length > 0
            ? Math.round(misalignment(union(final.tints)!, union(hitRects)!) * 10) / 10
            : null;
        writeFileSync(
          path.join(OUT_DIR, "p5ux2-a2-alignment.json"),
          JSON.stringify(
            {
              backend: BACKEND,
              pick: {
                kind: long.kind,
                section: long.label,
                needle: excerpt(long.needle, 120),
                page: long.page,
              },
              first: {
                tier: first.tier,
                tag: first.tag,
                tintCount: first.tints.length,
                kind: long.kind,
                // 要点退到段（只画框）是 v0.4.5 起的设计：这里如实记下是不是这种情况。
                degradedPoint: first.tier === "paragraph" && long.kind !== "section",
              },
              stages: stageReadings,
              final: { ...final, misalign: finalMisalign },
              pageErrors,
            },
            null,
            2,
          ),
        );
        // 跨行：这条要点底色不止一行（一行一矩形）；样本里最长的也不跨行时如实记下（tintCount）。
        if (tinted) {
          expect(first.tints.length).toBeGreaterThanOrEqual(
            process.env.P5UX2_MULTILINE_STRICT === "0" ? 1 : 2,
          );
        } else {
          // 只画框的那一档：没有底色，标签如实写「定位到段」。
          expect(first.tier).toBe("paragraph");
          expect(first.tints.length).toBe(0);
          expect(first.tag).toBe("定位到段");
        }
        for (const [stage, reading] of Object.entries(stageReadings) as Array<
          [string, Record<string, unknown>]
        >) {
          expect(reading.maxCount, `${stage}：不止一层`).toBe(1);
          expect(reading.maxFrames, `${stage}：不止一个框`).toBe(1);
          expect(reading.shown, `${stage}：做完之后落点没亮着`).toBe(true);
          expect(reading.landingCount, `${stage}：做完之后层数`).toBe(1);
          if (!tinted) {
            expect(reading.tier, `${stage}：只画框的那一档档位变了`).toBe("paragraph");
            expect(reading.tintCount, `${stage}：只画框的那一档冒出了底色`).toBe(0);
          }
          expect(
            reading.maxMisalign ?? (tinted ? 99 : 0),
            `${stage}：有残影（底色离开命中文字）`,
          ).toBeLessThanOrEqual(2);
        }
        expect(finalMisalign ?? (tinted ? 99 : 0)).toBeLessThanOrEqual(2);
        expect(pageErrors).toEqual([]);
      } finally {
        await context.close();
      }
    },
    10 * 60_000,
  );

  it.skipIf(!has("paragraph"))(
    "A3 段锚点降级：那一页没画出文本层，只画蓝框、标「定位到段」，没有底色",
    async () => {
      const { context, page } = await openWindow("dark");
      try {
        await openOutline(page);
        await page.waitForTimeout(1200);
        const snapshot = await readSnapshot(page);
        const { picks } = await collectPicks(page, snapshot, 40);
        const pick = picks.find((p) => p.kind === "point") ?? picks[0]!;
        // 这一页的文本层摘掉：文本层里找不到命中，退回按缓存页文本认段。
        expect(await page.evaluate(removeTextLayer, pick.page)).toBe(true);
        await clickPick(page, pick);
        const landing = await waitLanding(page, "段锚点的框亮起来", 15_000);
        await shot(page, "p5ux2-a3-paragraph.png");
        writeFileSync(
          path.join(OUT_DIR, "p5ux2-a3-paragraph.json"),
          JSON.stringify(
            {
              pick: {
                kind: pick.kind,
                section: pick.label,
                page: pick.page,
                needle: excerpt(pick.needle),
              },
              landing,
            },
            null,
            2,
          ),
        );
        expect(landing.count).toBe(1);
        expect(landing.shown).toBe(true);
        expect(landing.tier).toBe("paragraph");
        expect(landing.tag).toBe("定位到段");
        expect(landing.tints).toHaveLength(0);
        expect(landing.frame).not.toBeNull();
        expect(Number(landing.pageNumber)).toBe(pick.page);
      } finally {
        await context.close();
      }
    },
    5 * 60_000,
  );

  it.skipIf(!has("page"))(
    "A4 页锚点：这一页上找不到那段字——框页首块、标「定位到页」，没有底色",
    async () => {
      const { context, page } = await openWindow("dark");
      try {
        await openOutline(page);
        const snapshot = await readSnapshot(page);
        const target = snapshot.spans.find((span) => (span.page ?? 0) >= 2) ?? snapshot.spans[0]!;
        const pageNumber = target.page ?? 1;
        await page.evaluate(jumpFromPage, {
          paperId: snapshot.paperId ?? 0,
          page: pageNumber,
          text: "zzz-not-on-this-page-qqq",
        });
        const landing = await waitLanding(page, "页锚点的框亮起来");
        await shot(page, "p5ux2-a4-page.png");
        writeFileSync(
          path.join(OUT_DIR, "p5ux2-a4-page.json"),
          JSON.stringify({ page: pageNumber, landing }, null, 2),
        );
        expect(landing.count).toBe(1);
        expect(landing.tier).toBe("page");
        expect(landing.tag).toBe("定位到页");
        expect(landing.tints).toHaveLength(0);
        expect(landing.frame).not.toBeNull();
        expect(Number(landing.pageNumber)).toBe(pageNumber);
        expect(landing.notice).toBe("");
      } finally {
        await context.close();
      }
    },
    5 * 60_000,
  );

  it.skipIf(!has("notfound") || BACKEND !== "fake")(
    "A5 未找到出处：整页空白没有版面块——什么都不画，提示「未找到出处」",
    async () => {
      const { context, page } = await openWindow("dark");
      try {
        await openPaperBesideToolbox(page, 0, "Blank Page Sample");
        await selectToolboxTab(page, "knowledge");
        await pageModules(page);
        await waitFor(
          page,
          "第 2 页占位",
          () => !!document.querySelector('[data-testid="pdf-page-2"]'),
        );
        // 直接发：第 2 页整页空白，没有版面块。
        await page.evaluate(jumpFromPage, { paperId: 6, page: 2, text: "Page one has text" });
        await waitFor(
          page,
          "未找到出处的提示",
          () => !!document.querySelector('[data-testid="landing-notice"]'),
          {
            timeout: 15_000,
          },
        );
        const landing = await page.evaluate(readLanding);
        await shot(page, "p5ux2-a5-notfound.png");
        writeFileSync(
          path.join(OUT_DIR, "p5ux2-a5-notfound.json"),
          JSON.stringify({ landing }, null, 2),
        );
        expect(landing.count).toBe(0);
        expect(landing.notice).toBe("未找到出处");
        // 提示几秒后自己收。
        await waitFor(
          page,
          "提示收掉",
          () => !document.querySelector('[data-testid="landing-notice"]'),
          {
            timeout: 8_000,
          },
        );
      } finally {
        await context.close();
      }
    },
    5 * 60_000,
  );

  it.skipIf(!has("rapid"))(
    "A6 连点不叠框：五条连着点，不等停稳——全程最多一层一个框，停稳后是最后那一条",
    async () => {
      const { context, page } = await openWindow("dark");
      try {
        await openOutline(page);
        await page.waitForTimeout(1200);
        const snapshot = await readSnapshot(page);
        const { picks: all } = await collectPicks(page, snapshot, 12);
        // 五个不同的节各取一条，连着点。
        const picks = all
          .filter((p, at, list) => list.findIndex((q) => q.key === p.key) === at)
          .slice(0, 5);
        expect(picks.length).toBeGreaterThanOrEqual(3);
        await page.evaluate(installSampler, picks[0]!.needle);
        for (const pick of picks) {
          await clickPick(page, pick);
        }
        const landing = await waitLanding(page, "最后一条落点亮起来", 15_000);
        await page.waitForTimeout(400);
        const samples = await page.evaluate(readSamples);
        const last = picks[picks.length - 1]!;
        await shot(page, "p5ux2-a6-rapid.png");
        const reading = {
          clicks: picks.map((p) => ({ kind: p.kind, section: p.label, page: p.page })),
          samples: samples.length,
          maxCount: Math.max(...samples.map((s) => s.count)),
          maxFrames: Math.max(...samples.map((s) => s.frames)),
          final: landing,
        };
        writeFileSync(path.join(OUT_DIR, "p5ux2-a6-rapid.json"), JSON.stringify(reading, null, 2));
        expect(reading.maxCount).toBe(1);
        expect(reading.maxFrames).toBe(1);
        expect(landing.count).toBe(1);
        expect(landing.shown).toBe(true);
        expect(Number(landing.pageNumber)).toBe(last.page);
      } finally {
        await context.close();
      }
    },
    5 * 60_000,
  );

  it.skipIf(!has("layers"))(
    "B1 右栏层次：节一张卡、分组标签、条目行、页码、术语 chip 的读数；双主题对比度 ≥ 4.5:1；灰度眯眼分层",
    async () => {
      const readings: Record<string, unknown> = {};
      const pageErrors: string[] = [];
      for (const theme of ["dark", "light"] as const) {
        const { context, page } = await openWindow(theme);
        page.on("pageerror", (error) => pageErrors.push(`${theme}: ${error.message}`));
        try {
          await openOutline(page);
          await page.waitForTimeout(1200);
          const snapshot = await readSnapshot(page);
          const { picks } = await collectPicks(page, snapshot, 40);
          // 带关系、有要点的一节：点它的页码落过去，它就成了当前节（自动展开：小结 / 要点 / 数据 /
          // 术语 / 关系都在，关系默认折叠一行）。
          const target =
            picks.find(
              (p) =>
                p.kind === "relation" && picks.some((q) => q.kind === "point" && q.key === p.key),
            ) ??
            picks.find((p) => p.kind === "point") ??
            picks[0]!;
          await clickPick(page, {
            ...target,
            kind: "section",
            testid: `outline-page-${target.key}`,
          });
          await waitLanding(page, "当前节落过去");
          // 落点把节名滚到视口中间，阅读线（顶边往下三分之一）还在标题上方：再往下滚一点，
          // 阅读线落进这一节，它才成了当前节（卡面 / 强调条 / 自动展开都跟着来）。
          await page.evaluate(() => {
            document
              .querySelector<HTMLElement>('[data-testid="reader-scroll"]')
              ?.scrollBy({ top: 240, behavior: "instant" });
          });
          await page.waitForTimeout(600);
          const item = page.locator(`.op-item[data-key="${target.key}"]`);
          if (!(await item.evaluate((node) => node.classList.contains("is-open")))) {
            await item.locator(".op-row").first().click();
            await page.waitForTimeout(300);
          }
          await shot(page, `p5ux2-b1-${theme}-expanded.png`);
          const typography = await page.evaluate(readTypography);
          const contrast = await page.evaluate(measureContrast);
          // 关系默认折叠：折叠钮一行高；展开后关系行也是一行一个。
          const toggleBox = await page.evaluate(() => {
            const toggle = document.querySelector<HTMLElement>(
              '.op-item.is-open [data-testid^="outline-relations-toggle-"]',
            );
            if (!toggle) return null;
            const rect = toggle.getBoundingClientRect();
            return {
              height: Math.round(rect.height),
              lines: Math.round(
                rect.height / Number.parseFloat(getComputedStyle(toggle).lineHeight),
              ),
            };
          });
          await page.evaluate(setGrayscale, true);
          await shot(page, `p5ux2-b1-${theme}-expanded-gray.png`);
          await page.evaluate(setGrayscale, false);
          // 折叠态：把当前节手动收起——卡面和强调条还在、内容收了（目录里当前节的卡是什么样）。
          // 点节名（不点行中央：行的右半是页码钮，点了是跳转）；收起后核对一下，没收起再点一次。
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const current = page.locator(".op-item.is-current");
            if ((await current.count()) === 0) break;
            if (!(await current.evaluate((node) => node.classList.contains("is-open")))) break;
            await current.locator(".op-label").first().click();
            await page.waitForTimeout(300);
          }
          // 手动点开过的那一节也收起来，目录回到整栏的样子。
          for (let attempt = 0; attempt < 2; attempt += 1) {
            if (!(await item.evaluate((node) => node.classList.contains("is-open")))) break;
            await item.locator(".op-label").first().click();
            await page.waitForTimeout(300);
          }
          await shot(page, `p5ux2-b1-${theme}-list.png`);
          const listTypography = await page.evaluate(readTypography);
          const listContrast = await page.evaluate(measureContrast);
          await page.evaluate(setGrayscale, true);
          await shot(page, `p5ux2-b1-${theme}-list-gray.png`);
          await page.evaluate(setGrayscale, false);
          readings[theme] = {
            typography,
            contrast,
            listTypography,
            listContrast,
            relationsToggle: toggleBox,
          };
        } finally {
          await context.close();
        }
      }
      writeFileSync(
        path.join(OUT_DIR, "p5ux2-b1-layers.json"),
        JSON.stringify({ readings, pageErrors }, null, 2),
      );
      for (const theme of ["dark", "light"] as const) {
        const reading = readings[theme] as {
          typography: ReturnType<typeof readTypography>;
          contrast: { rows: ContrastRow[]; palette: Record<string, string> };
          listContrast: { rows: ContrastRow[]; palette: Record<string, string> };
          relationsToggle: { height: number; lines: number } | null;
        };
        const typo = reading.typography;
        // 卡：当前节有卡面 + 1px 边框 + 3px 强调条；非当前节透明。
        expect(typo.currentCard?.backgroundColor, `${theme}：当前卡没有卡面`).not.toBe(
          "rgba(0, 0, 0, 0)",
        );
        expect(typo.currentCard?.border, `${theme}：当前卡没有边框`).toMatch(/^1px solid/);
        expect(typo.currentCard?.bar.width, `${theme}：强调条不是 3px`).toBe("3px");
        expect(typo.otherCard?.backgroundColor, `${theme}：非当前节的卡不该有卡面`).toBe(
          "rgba(0, 0, 0, 0)",
        );
        expect(typo.otherCard?.border, `${theme}：非当前节的卡不该有边框`).toMatch(
          /^1px solid rgba\(0, 0, 0, 0\)|^0px none/,
        );
        // 字：当前节名 13px/600；条目行 13px/400 行高 1.5；页码 11px/500 靠右；分组标签 11px/600；chip 12px。
        expect(typo.currentLabel?.fontSize).toBe("13px");
        expect(typo.currentLabel?.fontWeight).toBe("600");
        expect(typo.point?.fontSize).toBe("13px");
        expect(typo.point?.fontWeight).toBe("400");
        expect(typo.point?.lineHeight).toBe("19.5px");
        expect(typo.pointPage?.fontSize).toBe("11px");
        expect(typo.pointPage?.fontWeight).toBe("500");
        expect(typo.pointPage?.textAlign).toBe("right");
        expect(typo.page?.fontSize).toBe("11px");
        expect(typo.page?.fontWeight).toBe("500");
        expect(typo.page?.textAlign).toBe("right");
        expect(typo.groupTitle?.fontSize).toBe("11px");
        expect(typo.groupTitle?.fontWeight).toBe("600");
        expect(typo.term?.fontSize).toBe("12px");
        // 关系默认折叠一行。
        expect(reading.relationsToggle?.lines ?? 99, `${theme}：关系折叠钮不止一行`).toBe(1);
        // 对比度：两套主题里每一段有信息的字都 ≥ 4.5:1（折叠态 + 展开态）。
        for (const [name, set] of [
          ["展开", reading.contrast],
          ["目录", reading.listContrast],
        ] as const) {
          const low = set.rows.filter((row) => row.ratio < 4.5);
          expect(
            low.map((row) => `${row.selector} "${row.text}" ${row.ratio}`),
            `${theme} ${name}：有字不够 4.5:1`,
          ).toEqual([]);
          expect(set.rows.length).toBeGreaterThan(5);
        }
        // 灰度分层：当前卡面 vs 栏底 ≥ 1.1:1（眯眼看得出是一张卡）。
        expect(
          Number(reading.contrast.palette.cardVsPane),
          `${theme}：卡面与栏底分不开`,
        ).toBeGreaterThanOrEqual(1.1);
        // 分组标签比条目弱（同一张卡上，标签的对比度低于条目行）。
        const label = reading.contrast.rows.find((row) => row.selector.includes("op-block-title"));
        const point = reading.contrast.rows.find(
          (row) => row.selector.includes("op-point-text") || row.selector.endsWith(".op-point"),
        );
        if (label && point) {
          expect(label.ratio, `${theme}：分组标签不比条目弱`).toBeLessThan(point.ratio);
          expect(label.ratio).toBeGreaterThanOrEqual(4.5);
        }
      }
      expect(pageErrors).toEqual([]);
    },
    10 * 60_000,
  );
});
