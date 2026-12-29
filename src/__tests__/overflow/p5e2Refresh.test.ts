// @vitest-environment node
/**
 * 五期 E-2 验收取证（P5E2/F5）：重译、重抽以后脉络页每一节的内容怎么变。不是门禁的一部分。
 *
 * 产品经理定稿说明第 10 节 D16：「重译后受影响的节要点更新；重抽后术语和关系更新，要点不重复生成」。
 * 走联调桥（真实的命令本体、启用中的模型）、隔离副本库、无头 Chrome；前后各读一次库来比对。
 * 只在下面四个环境变量都设了时跑，平时是跳过的：
 * - PAPER_READER_BRIDGE    联调桥地址（要用 PAPER_READER_BRIDGE_DIGEST=1 起，才有人生成要点）
 * - OVERFLOW_OUT_DIR       读数与截图的落盘目录
 * - P5E2_PAPER_KEYWORD     打开哪一篇（按标题里的关键字找）
 * - P5E2_ISO_DB            隔离副本库的路径（只读打开；前后比对要读要点、译文缓存、抽取三摊表）
 * 可选 P5E2_CASES：只跑这几项（retranslate / reextract，逗号分隔）；不设全跑。
 *
 * 这两项都会改隔离副本（重译两段译文、给这一篇重抽一轮），只能在一次性的副本上跑；
 * 跑之前这一篇的要点要已经生成完、图谱抽过。重抽那一项在页面上点的是真按钮（真命令入队），
 * 真去抽由联调桥的 `debug_reextract_paper` 代劳（桥例不跑抽取产线）；启用中的模型思考得久时
 * 一篇要抽几十分钟。
 * 不查、不打印任何 Key：模型配置是联调桥进程在运行时自己读的。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BRIDGE, OUT_DIR, launchBrowser, openApp, shot, startVite, waitFor } from "./harness";
import { openPaperBesideToolbox, selectToolboxTab, setTheme } from "./views";
import { digestStatus, labelOf, readSnapshot, type Snapshot } from "./p5e2Readings";

const KEYWORD = process.env.P5E2_PAPER_KEYWORD ?? "";
const ISO_DB = process.env.P5E2_ISO_DB ?? "";
const CASES = (process.env.P5E2_CASES ?? "retranslate,reextract").split(",").filter(Boolean);
const RUN = BRIDGE !== "" && OUT_DIR !== "" && KEYWORD !== "" && ISO_DB !== "";
const VIEWPORT = { width: 1440, height: 900 };
const browser: Browser | null = RUN ? await launchBrowser() : null;

// ---------- 读库（只读）与前后比对 ----------

interface DigestRow {
  key: string;
  fingerprint: string;
  status: string;
  summary: string;
  points: string;
  paragraphs: string[];
  attempts: number;
  error: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  elapsedMs: number;
  updatedAt: string;
}

interface RunRow {
  id: number;
  status: string;
  model: string;
  segmentsTotal: number;
  segmentsDone: number;
  triples: number;
  promptTokens: number;
  completionTokens: number;
  error: string;
  startedAt: string;
  finishedAt: string;
}

interface DbSnapshot {
  paperId: number;
  digest: DigestRow[];
  /** 译文缓存：段号 → 译文。 */
  translations: Map<number, { text: string; model: string; updatedAt: string }>;
  runs: RunRow[];
  relations: number;
  /** 关系集合的指纹（行排序后的哈希）：集合一变就不一样。 */
  relationSet: string;
  entities: number;
}

type SqlRow = Array<Record<string, unknown>>;

/** 库里按标题关键字找的那一篇。 */
async function paperIdOf(dbPath: string, keyword: string): Promise<number> {
  // 动态引入：node:sqlite 只在跑取证时才需要。
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT id FROM papers WHERE title LIKE ? ORDER BY id")
      .all(`%${keyword}%`) as SqlRow;
    if (rows.length !== 1) throw new Error(`按「${keyword}」找到 ${rows.length} 篇，应当恰好一篇`);
    return Number(rows[0]!.id);
  } finally {
    db.close();
  }
}

async function dbSnapshot(dbPath: string, paperId: number): Promise<DbSnapshot> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const digest = (
      db
        .prepare(
          "SELECT section_key, fingerprint, status, summary, points_json, paragraphs_json, attempts, error," +
            " model, prompt_tokens, completion_tokens, elapsed_ms, updated_at" +
            " FROM outline_digest WHERE paper_id = ? ORDER BY position, id",
        )
        .all(paperId) as SqlRow
    ).map((row): DigestRow => ({
      key: String(row.section_key),
      fingerprint: String(row.fingerprint),
      status: String(row.status),
      summary: String(row.summary),
      points: String(row.points_json),
      paragraphs: JSON.parse(String(row.paragraphs_json)) as string[],
      attempts: Number(row.attempts),
      error: String(row.error),
      model: String(row.model),
      promptTokens: Number(row.prompt_tokens),
      completionTokens: Number(row.completion_tokens),
      elapsedMs: Number(row.elapsed_ms),
      updatedAt: String(row.updated_at),
    }));
    const translations = new Map<number, { text: string; model: string; updatedAt: string }>();
    for (const row of db
      .prepare(
        "SELECT segment_index, translated_text, model, updated_at FROM translations" +
          " WHERE paper_id = ? ORDER BY segment_index",
      )
      .all(paperId) as SqlRow) {
      translations.set(Number(row.segment_index), {
        text: String(row.translated_text),
        model: String(row.model),
        updatedAt: String(row.updated_at),
      });
    }
    const runs = (
      db
        .prepare(
          "SELECT id, status, model, segments_total, segments_done, triples_found, prompt_tokens," +
            " completion_tokens, error, started_at, finished_at" +
            " FROM kg_runs WHERE paper_id = ? ORDER BY id",
        )
        .all(paperId) as SqlRow
    ).map((row): RunRow => ({
      id: Number(row.id),
      status: String(row.status),
      model: String(row.model),
      segmentsTotal: Number(row.segments_total),
      segmentsDone: Number(row.segments_done),
      triples: Number(row.triples_found),
      promptTokens: Number(row.prompt_tokens),
      completionTokens: Number(row.completion_tokens),
      error: String(row.error).slice(0, 160),
      startedAt: String(row.started_at),
      finishedAt: String(row.finished_at),
    }));
    const relationRows = db
      .prepare(
        "SELECT subject_id, predicate, object_id, source_page, source_segment FROM kg_relations" +
          " WHERE paper_id = ? ORDER BY subject_id, predicate, object_id, source_page, source_segment",
      )
      .all(paperId);
    const count = (sql: string): number =>
      Number((db.prepare(sql).get(paperId) as { n: number }).n);
    return {
      paperId,
      digest,
      translations,
      runs,
      relations: count("SELECT count(*) AS n FROM kg_relations WHERE paper_id = ?"),
      relationSet: createHash("sha256")
        .update(JSON.stringify(relationRows))
        .digest("hex")
        .slice(0, 16),
      entities: count("SELECT count(*) AS n FROM kg_entities WHERE paper_id = ?"),
    };
  } finally {
    db.close();
  }
}

interface DigestChange {
  key: string;
  /** 变了的字段（前后不一样的那些）。 */
  fields: string[];
  /** 输入里哪几段的译文变了（段号，从 1 数）。 */
  paragraphsChanged: number[];
  summaryBefore: string;
  summaryAfter: string;
  pointsBefore: string[];
  pointsAfter: string[];
  tokensBefore: [number, number];
  tokensAfter: [number, number];
  elapsedBefore: number;
  elapsedAfter: number;
  updatedAtBefore: string;
  updatedAtAfter: string;
}

/** 要点表前后比：哪些节变了、变了什么；没变的是哪些。 */
function compareDigest(before: DbSnapshot, after: DbSnapshot) {
  const old = new Map(before.digest.map((row) => [row.key, row]));
  const changed: DigestChange[] = [];
  const untouched: string[] = [];
  for (const row of after.digest) {
    const was = old.get(row.key);
    if (!was) {
      changed.push({
        key: row.key,
        fields: ["新增"],
        paragraphsChanged: [],
        summaryBefore: "",
        summaryAfter: row.summary,
        pointsBefore: [],
        pointsAfter: JSON.parse(row.points) as string[],
        tokensBefore: [0, 0],
        tokensAfter: [row.promptTokens, row.completionTokens],
        elapsedBefore: 0,
        elapsedAfter: row.elapsedMs,
        updatedAtBefore: "",
        updatedAtAfter: row.updatedAt,
      });
      continue;
    }
    const fields = (
      [
        "fingerprint",
        "status",
        "summary",
        "points",
        "paragraphs",
        "attempts",
        "error",
        "model",
        "promptTokens",
        "completionTokens",
        "elapsedMs",
        "updatedAt",
      ] as const
    ).filter((field) => JSON.stringify(was[field]) !== JSON.stringify(row[field]));
    if (fields.length === 0) {
      untouched.push(row.key);
      continue;
    }
    const paragraphsChanged: number[] = [];
    row.paragraphs.forEach((text, index) => {
      if (was.paragraphs[index] !== text) paragraphsChanged.push(index + 1);
    });
    changed.push({
      key: row.key,
      fields,
      paragraphsChanged,
      summaryBefore: was.summary,
      summaryAfter: row.summary,
      pointsBefore: JSON.parse(was.points) as string[],
      pointsAfter: JSON.parse(row.points) as string[],
      tokensBefore: [was.promptTokens, was.completionTokens],
      tokensAfter: [row.promptTokens, row.completionTokens],
      elapsedBefore: was.elapsedMs,
      elapsedAfter: row.elapsedMs,
      updatedAtBefore: was.updatedAt,
      updatedAtAfter: row.updatedAt,
    });
  }
  const removed = before.digest.filter((row) => !after.digest.some((it) => it.key === row.key));
  return {
    rowsBefore: before.digest.length,
    rowsAfter: after.digest.length,
    changed,
    untouched,
    removed,
  };
}

const squash = (text: string): string => text.replace(/\s+/gu, "");
const excerpt = (text: string, max = 110): string => {
  const flat = text.replace(/\s+/gu, " ").trim();
  return [...flat].length > max ? `${[...flat].slice(0, max).join("")}…` : flat;
};

/** 这一节输入里的某一段，它的译文是不是出自译文缓存里的某一段：拿输入里连续 12 个字去比
 *  （按版面块切的一截未必从缓存那一段的开头起）。 */
function fedBy(paragraph: string, translated: string): boolean {
  const hay = squash(translated);
  const needle = squash(paragraph);
  if (needle.length < 12) return hay.includes(needle);
  for (let at = 0; at + 12 <= needle.length; at += 6) {
    if (hay.includes(needle.slice(at, at + 12))) return true;
  }
  return false;
}

/** 译文缓存里哪一段是这一节第 paragraphAt 段输入的来源（找不到返回 null）。 */
function sourceSegment(
  snapshot: DbSnapshot,
  sectionKey: string,
  paragraphAt: number,
): number | null {
  const row = snapshot.digest.find((item) => item.key === sectionKey);
  const paragraph = row?.paragraphs[paragraphAt - 1];
  if (!paragraph) return null;
  for (const [index, segment] of snapshot.translations) {
    if (fedBy(paragraph, segment.text)) return index;
  }
  return null;
}

// ---------- 联调桥（Node 这头直接调，不经页面） ----------

async function bridgeCall<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  const response = await fetch(BRIDGE, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cmd, args }),
  });
  // 回包是一行 JSON（分块传输，取到手里已经是整段正文）。
  const line = (await response.text()).split("\n").find((item) => item.trim().startsWith("{"));
  const reply = JSON.parse(line ?? "{}") as { type: string; value?: T; error?: unknown };
  if (reply.type !== "ok") {
    throw new Error(`${cmd} 没成：${JSON.stringify(reply.error ?? reply).slice(0, 500)}`);
  }
  return reply.value as T;
}

// ---------- 页面 ----------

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

/** 等面板上的要点读数稳定：阅读器报过节目录、没有在排队 / 在生成的节了。 */
async function waitPaneDigest(page: Page, timeoutMs: number): Promise<Snapshot> {
  const started = Date.now();
  for (;;) {
    const snapshot = await readSnapshot(page);
    if (snapshot.digest.total > 0 && snapshot.digest.pending === 0) return snapshot;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`面板上的要点读数 ${Math.round(timeoutMs / 1000)} 秒没稳定`);
    }
    await page.waitForTimeout(700);
  }
}

interface PaneState {
  /** 状态行：抽取那一句、要点那一句。 */
  extraction: string;
  digest: string;
  /** 面板上「要点生成中…」的个数（展开着的节里才有）。 */
  generating: number;
  /** 抽样用的那一节：开着时展开块里的读数。 */
  sectionOpen: boolean;
  relations: string;
  terms: string[];
  points: number;
}

async function paneState(page: Page, sectionKey: string): Promise<PaneState> {
  return page.evaluate((key) => {
    const text = (selector: string): string =>
      (document.querySelector(selector)?.textContent ?? "").replace(/\s+/gu, " ").trim();
    const item = document.querySelector<HTMLElement>(
      `[data-testid="outline-list"] .op-item[data-key="${key}"]`,
    );
    return {
      extraction: text('[data-testid="outline-extraction-text"]'),
      digest: text('[data-testid="outline-digest-text"]'),
      generating: document.querySelectorAll('[data-testid^="outline-digest-pending-"]').length,
      sectionOpen: item?.classList.contains("is-open") ?? false,
      relations: text(`[data-testid="outline-relations-toggle-${key}"]`),
      terms: [...(item?.querySelectorAll(".op-term") ?? [])]
        .map((node) => node.textContent?.trim() ?? "")
        .slice(0, 8),
      points: item?.querySelectorAll(`[data-testid^="outline-point-${key}-"]`).length ?? 0,
    };
  }, sectionKey);
}

/** 把某一节点开（已经开着就不动）。 */
async function openSection(page: Page, key: string): Promise<void> {
  const open = await page.evaluate(
    (k) =>
      document
        .querySelector(`[data-testid="outline-list"] .op-item[data-key="${k}"]`)
        ?.classList.contains("is-open") ?? false,
    key,
  );
  if (!open) {
    await page.locator(`.op-item[data-key="${key}"] .op-row`).first().click();
    await page.waitForTimeout(300);
  }
}

/** 展开了「全部关系」的那些节里，关系的行数。 */
const relationRowCount = (page: Page): Promise<number> =>
  page.evaluate(
    () => document.querySelectorAll('[data-testid="outline-relations-open"] .op-rel-row').length,
  );

interface TimelineEntry {
  ms: number;
  extraction: string;
  digest: string;
  /** 后端此刻不在 done / failed 的节。 */
  pending: string[];
  generating: number;
}

describe.skipIf(!RUN)(
  "P5E2 取证：重译、重抽以后每节的内容（联调桥 + 隔离副本 + 启用中的模型）",
  () => {
    let vite: Awaited<ReturnType<typeof startVite>> | null = null;

    beforeAll(async () => {
      vite = await startVite();
      if (OUT_DIR) mkdirSync(OUT_DIR, { recursive: true });
    }, 60_000);

    afterAll(async () => {
      await browser?.close();
      await vite?.server.close();
    });

    it.skipIf(!CASES.includes("retranslate"))(
      "重译两段译文：喂给它们的节要点重新生成，别的节原样留着",
      async () => {
        if (!browser || !vite) throw new Error("运行环境没起来");
        const paperId = await paperIdOf(ISO_DB, KEYWORD);
        const before = await dbSnapshot(ISO_DB, paperId);
        // 挑两节、各挑它们输入的第一段：目录上第二个有要点的节，和最后一个。
        const picks = [before.digest[1], before.digest[before.digest.length - 1]].filter(
          (row): row is DigestRow => row !== undefined,
        );
        const chosen = picks.map((row) => ({
          key: row.key,
          segment: sourceSegment(before, row.key, 1),
        }));
        expect(
          chosen.every((item) => item.segment !== null),
          JSON.stringify(chosen),
        ).toBe(true);

        // 重译（真实命令，页面没开着）：模型配置是桥进程自己读的。
        const retranslated: Array<{
          section: string;
          segment: number;
          elapsedMs: number;
          changed: boolean;
          before: string;
          after: string;
          modelBefore: string;
          modelAfter: string;
        }> = [];
        for (const item of chosen) {
          const segment = item.segment!;
          const was = before.translations.get(segment)!;
          const started = Date.now();
          await bridgeCall("retry_translation_segment", { paperId, segmentIndex: segment });
          const now = (await dbSnapshot(ISO_DB, paperId)).translations.get(segment)!;
          retranslated.push({
            section: item.key,
            segment,
            elapsedMs: Date.now() - started,
            changed: now.text !== was.text,
            before: excerpt(was.text),
            after: excerpt(now.text),
            modelBefore: was.model,
            modelAfter: now.model,
          });
        }

        // 重开文献：读到新的译文缓存，受影响的节回到队列、重新生成。
        const { context, page } = await openApp(browser, vite.base, "bridge", undefined, VIEWPORT);
        const pageErrors: string[] = [];
        page.on("pageerror", (error) => pageErrors.push(error.message));
        try {
          const started = Date.now();
          await openOutline(page);
          const timeline: TimelineEntry[] = [];
          let last = "";
          let sawPending = false;
          for (;;) {
            const snapshot = await readSnapshot(page);
            if (snapshot.paperId === null) throw new Error("阅读器没报这一篇");
            const status = await digestStatus(page, snapshot.paperId);
            const pending = status.items
              .filter((item) => item.status !== "done" && item.status !== "failed")
              .map((item) => item.key);
            const pane = await paneState(page, chosen[0]!.key);
            sawPending = sawPending || pending.length > 0;
            const mark = `${pane.extraction}|${pane.digest}|${pending.join(",")}|${pane.generating}`;
            if (mark !== last) {
              timeline.push({
                ms: Date.now() - started,
                extraction: pane.extraction,
                digest: pane.digest,
                pending,
                generating: pane.generating,
              });
              last = mark;
            }
            // 后端没有排队的节了，而且（见到过排队的，或者已经等了 15 秒）才算完。
            const settled =
              status.items.length > 0 &&
              pending.length === 0 &&
              (sawPending || Date.now() - started > 15_000);
            if (settled) break;
            if (Date.now() - started > 6 * 60_000)
              throw new Error("重译后的要点 6 分钟没重新生成完");
            await page.waitForTimeout(400);
          }
          const snapshot = await waitPaneDigest(page, 30_000);
          const after = await dbSnapshot(ISO_DB, paperId);
          const digest = compareDigest(before, after);
          const movedSegments = [...after.translations.keys()].filter(
            (index) => after.translations.get(index)!.text !== before.translations.get(index)?.text,
          );
          // 每一个重新生成的节：截图 + 它现在的样子。
          const sections = [];
          for (const change of digest.changed.slice(0, 3)) {
            await openSection(page, change.key);
            const pane = await paneState(page, change.key);
            const file = `p5e2-retranslate-${change.key.replace(".", "_")}.png`;
            await shot(page, file);
            sections.push({
              key: change.key,
              label: labelOf(snapshot, change.key),
              points: pane.points,
              relations: pane.relations,
              screenshot: file,
            });
          }
          writeFileSync(
            path.join(OUT_DIR, "p5e2-retranslate.json"),
            JSON.stringify(
              {
                paperId,
                retranslated,
                movedSegments,
                timeline,
                digest,
                kgUntouched:
                  before.relationSet === after.relationSet &&
                  JSON.stringify(before.runs) === JSON.stringify(after.runs),
                sections,
                pageErrors,
              },
              null,
              2,
            ),
          );
          // 受影响的节重新生成了：至少有一节变了，变了的都是输入变了的；别的节连更新时刻都没动。
          expect(retranslated.some((item) => item.changed)).toBe(true);
          expect(digest.changed.length).toBeGreaterThan(0);
          expect(
            digest.changed.filter((item) => item.paragraphsChanged.length === 0),
            "要点变了、输入却没变的节",
          ).toEqual([]);
          expect(digest.removed).toEqual([]);
          expect(digest.untouched.length).toBe(before.digest.length - digest.changed.length);
          expect(pageErrors).toEqual([]);
        } finally {
          await context.close();
        }
      },
      20 * 60_000,
    );

    it.skipIf(!CASES.includes("reextract"))(
      "重抽一轮：在页面上点「重新抽取」，术语和关系换成新一轮，要点一节都不重来",
      async () => {
        if (!browser || !vite) throw new Error("运行环境没起来");
        const paperId = await paperIdOf(ISO_DB, KEYWORD);
        const before = await dbSnapshot(ISO_DB, paperId);
        expect(
          before.runs.some((run) => run.status === "done"),
          "这一篇要先抽过",
        ).toBe(true);
        const { context, page } = await openApp(browser, vite.base, "bridge", undefined, VIEWPORT);
        const pageErrors: string[] = [];
        page.on("pageerror", (error) => pageErrors.push(error.message));
        try {
          await openOutline(page);
          const snapshot = await waitPaneDigest(page, 30_000);
          // 抽样用的那一节：目录上第一个有关系的节。
          let sectionKey = snapshot.spans[0]!.key;
          for (const span of snapshot.spans) {
            await openSection(page, span.key);
            if ((await paneState(page, span.key)).relations !== "") {
              sectionKey = span.key;
              break;
            }
          }
          const relationsToggle = page.locator(
            `[data-testid="outline-relations-toggle-${sectionKey}"]`,
          );
          const paneBefore = await paneState(page, sectionKey);
          await relationsToggle.click();
          await page.waitForTimeout(300);
          const relationsOpenBefore = await relationRowCount(page);
          await shot(page, "p5e2-reextract-before.png");
          await relationsToggle.click();

          // 在页面上点「重新抽取」（真命令：顶掉当前指纹的完整批次、手动入队）。状态行两秒一读：
          // 「抽取排队中 → 抽取中 x/y → 已抽取 N 条 / 抽取失败」。
          const started = Date.now();
          await page.locator('[data-testid="outline-reextract"]').click();
          await waitFor(
            page,
            "状态行变成排队 / 抽取中",
            () =>
              /排队中|抽取中/u.test(
                document.querySelector('[data-testid="outline-extraction-text"]')?.textContent ??
                  "",
              ),
            { timeout: 15_000 },
          );
          // 桥例不跑抽取产线：替后台 worker 把排着队的这一篇抽掉（放在异步运行时上，立刻回）。
          await bridgeCall("debug_reextract_paper", { paperId });

          const timeline: TimelineEntry[] = [];
          let last = "";
          let settledFor = 0;
          for (;;) {
            const status = await digestStatus(page, paperId);
            const pending = status.items
              .filter((item) => item.status !== "done" && item.status !== "failed")
              .map((item) => item.key);
            const pane = await paneState(page, sectionKey);
            const mark = `${pane.extraction}|${pane.digest}|${pending.join(",")}|${pane.generating}`;
            if (mark !== last) {
              timeline.push({
                ms: Date.now() - started,
                extraction: pane.extraction,
                digest: pane.digest,
                pending,
                generating: pane.generating,
              });
              last = mark;
            }
            // 状态行回到终态、并且连着 3 秒没再变，才算完。
            settledFor = /已抽取|抽取失败|未抽取/u.test(pane.extraction) ? settledFor + 1 : 0;
            if (settledFor >= 6) break;
            if (Date.now() - started > 75 * 60_000) throw new Error("重抽 75 分钟没完");
            await page.waitForTimeout(500);
          }
          await waitPaneDigest(page, 30_000);
          await openSection(page, sectionKey);
          const paneAfter = await paneState(page, sectionKey);
          await relationsToggle.click();
          await page.waitForTimeout(300);
          const relationsOpenAfter = await relationRowCount(page);
          await shot(page, "p5e2-reextract-after.png");
          const after = await dbSnapshot(ISO_DB, paperId);
          const digest = compareDigest(before, after);
          writeFileSync(
            path.join(OUT_DIR, "p5e2-reextract.json"),
            JSON.stringify(
              {
                paperId,
                sectionKey,
                elapsedMs: Date.now() - started,
                paneBefore,
                paneAfter,
                relationsOpenBefore,
                relationsOpenAfter,
                timeline,
                kg: {
                  runsBefore: before.runs,
                  runsAfter: after.runs,
                  relationsBefore: before.relations,
                  relationsAfter: after.relations,
                  relationSetSame: before.relationSet === after.relationSet,
                  entitiesBefore: before.entities,
                  entitiesAfter: after.entities,
                },
                digest,
                pageErrors,
              },
              null,
              2,
            ),
          );
          // 重抽成功：批次行是 done、写明了原因的失败没有。
          const latest = after.runs[after.runs.length - 1]!;
          expect(latest.status, JSON.stringify(after.runs, null, 2)).toBe("done");
          // 术语和关系换了新一轮。
          expect(after.relationSet).not.toBe(before.relationSet);
          expect(timeline.some((entry) => /排队中|抽取中/u.test(entry.extraction))).toBe(true);
          // 要点不重来：27 行连更新时刻、用量都没动；期间面板上没有「生成中」、后端没有排队的节。
          expect(digest.changed, JSON.stringify(digest.changed, null, 2)).toEqual([]);
          expect(digest.untouched.length).toBe(before.digest.length);
          expect(
            timeline.filter((entry) => entry.pending.length > 0 || entry.generating > 0),
          ).toEqual([]);
          expect(pageErrors).toEqual([]);
        } finally {
          await context.close();
        }
      },
      80 * 60_000,
    );
  },
);
