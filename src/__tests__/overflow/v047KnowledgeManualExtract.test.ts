// @vitest-environment node
/**
 * v0.4.7 验收修复（知识抽取 lane 第 4 条）的桥侧取证：脉络要点与知识图谱默认不自动抽取，
 * 读者点「立即抽取」才跑。真实前端 + 真实 Rust 命令本体 + 临时库 + 本机假上游，不碰用户数据。
 *
 * 只在同时设了 PAPER_READER_BRIDGE、OVERFLOW_OUT_DIR、V047K_EVIDENCE=1、V047K_UPSTREAM_LOG 时跑
 * （平时一条 skip）。取证内容：
 * - A 首次打开不自动跑：导入 / 打开文献后队列里没有这篇、总览 pending=0、两个开关缺省关；
 *   知识页状态条「还没抽取过」+「立即抽取」；脉络状态行「自动生成要点已关 · 去设置」；
 *   假上游的 kg / digest 请求数为 0。设置页两个勾选框都不勾、说明句写明默认不自动。
 * - B 点「立即抽取」后状态与结果：排队中（手动篇）→ 抽取完成（N 条三元组、子图有节点）→
 *   脉络各节要点生成完；kg / digest 请求都发生在点下去之后。
 * - C 回归：三元组就地编辑（标「已编辑」）、脉络节卡展开 / 要点跳转、目录重命名。
 *
 * 跑法（桥例要带 PAPER_READER_BRIDGE_DIGEST=1 才有人生成要点；抽取由 debug_reextract_paper 代劳）：
 *   1. python3 src-tauri/examples/fake_upstream.py 24671 /tmp/v047k-upstream.jsonl
 *   2. cd src-tauri && PAPER_READER_BRIDGE_DIGEST=1 cargo run --example m5_ui_bridge -- \
 *        18013 http://127.0.0.1:24671/v1 fake-model $V047K_DATA
 *   3. V047K_EVIDENCE=1 PAPER_READER_BRIDGE=http://127.0.0.1:18013 \
 *      OVERFLOW_OUT_DIR=docs/reports/assets/v047-knowledge-manual-extract \
 *      V047K_UPSTREAM_LOG=/tmp/v047k-upstream.jsonl \
 *      pnpm vitest run src/__tests__/overflow/v047KnowledgeManualExtract.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BRIDGE, OUT_DIR, launchBrowser, openApp, shot, startVite, waitFor } from "./harness";
import { openPaper, selectToolboxTab, setTheme } from "./views";

const RUN =
  BRIDGE !== "" &&
  OUT_DIR !== "" &&
  process.env.V047K_EVIDENCE === "1" &&
  (process.env.V047K_UPSTREAM_LOG ?? "") !== "";
const UPSTREAM_LOG = process.env.V047K_UPSTREAM_LOG ?? "";
const FIXTURE = fileURLToPath(
  new URL("../../../src-tauri/tests/fixtures/1706.03762.pdf", import.meta.url),
);
const KEYWORD = "Attention";

const tid = (id: string) => `[data-testid="${id}"]`;
const readings: Record<string, unknown> = {};

interface PaperExtractionRow {
  paperId: number;
  status: string | null;
  manual: boolean;
  autoExtract: boolean;
  triples: number;
  segmentsTotal: number;
}

interface BrainStatusRow {
  pending: number;
  running: number;
  done: number;
  failed: number;
  autoExtract: boolean;
  autoDigest: boolean;
}

interface DigestStatusRow {
  modelConfigured: boolean;
  autoDigest: boolean;
  manualPending: number;
  items: { key: string; status: string; summary: string }[];
}

interface SubgraphRow {
  nodes: { id: number; name: string }[];
  edges: { id: number; predicate: string; edited: boolean }[];
}

async function callBridge<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(`${BRIDGE}/invoke`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cmd, args }),
  });
  const final = (await response.text())
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !/^[0-9a-f]+$/i.test(line))
    .map((line) => JSON.parse(line) as { type?: string; value?: T; error?: string })
    .find((message) => message.type !== "event");
  if (!final || final.type === "err") {
    throw new Error(`${cmd} 失败：${final?.error ?? "没有结果"}`);
  }
  return final.value as T;
}

/** 假上游的请求日志：按 kind 数（kg = 图谱抽取，digest = 脉络要点）。 */
function upstreamCounts(): { kg: number; digest: number; total: number } {
  if (!existsSync(UPSTREAM_LOG)) {
    return { kg: 0, digest: 0, total: 0 };
  }
  const rows = readFileSync(UPSTREAM_LOG, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { kind?: string });
  return {
    kg: rows.filter((row) => row.kind === "kg").length,
    digest: rows.filter((row) => row.kind === "digest").length,
    total: rows.length,
  };
}

async function extraction(paperId: number): Promise<PaperExtractionRow> {
  return callBridge<PaperExtractionRow>("kg_paper_extraction", { paperId });
}

async function brainStatus(): Promise<BrainStatusRow> {
  return callBridge<BrainStatusRow>("kg_brain_status");
}

async function digestStatus(paperId: number): Promise<DigestStatusRow> {
  return callBridge<DigestStatusRow>("outline_digest_status", { paperId });
}

const text = (page: Page, id: string) => page.locator(tid(id)).innerText();

/** 等到库里的抽取状态满足条件（桥例的产线在另一头跑，页面两秒一读）。 */
async function waitStatus(
  page: Page,
  paperId: number,
  done: (row: PaperExtractionRow) => boolean,
  timeout = 120_000,
): Promise<PaperExtractionRow> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const row = await extraction(paperId);
    if (done(row)) {
      return row;
    }
    if (Date.now() > deadline) {
      throw new Error(`等抽取状态超时：${JSON.stringify(row)}`);
    }
    await page.waitForTimeout(200);
  }
}

/** 等脉络要点没有在生成的节了（manualPending 回 0；开关关着时其余排队的节原地等着）。 */
async function waitDigestSettled(
  page: Page,
  paperId: number,
  timeout = 120_000,
): Promise<DigestStatusRow> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const row = await digestStatus(paperId);
    const running = row.items.some((item) => item.status === "running");
    if (row.manualPending === 0 && !running) {
      return row;
    }
    if (Date.now() > deadline) {
      throw new Error(`等脉络要点超时：${JSON.stringify(row)}`);
    }
    await page.waitForTimeout(200);
  }
}

describe.skipIf(!RUN)("v0.4.7 知识手动抽取（联调桥）", () => {
  let browser: Browser | null = null;
  let base = "";
  let vite: Awaited<ReturnType<typeof startVite>> | null = null;

  beforeAll(async () => {
    mkdirSync(OUT_DIR, { recursive: true });
    browser = await launchBrowser();
    vite = await startVite();
    base = vite.base;
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await vite?.server.close();
    if (OUT_DIR) {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(
        path.join(OUT_DIR, "v047-knowledge-manual-extract-bridge.json"),
        JSON.stringify(readings, null, 2),
      );
    }
  });

  it("A 首次打开不自动跑 → B 点「立即抽取」后状态与结果 → C 回归", async () => {
    expect(browser).not.toBeNull();
    const { page } = await openApp(browser!, base, "bridge");
    try {
      // ---------- A：导入 → 打开，什么都不该自动跑 ----------
      // 同一份 PDF 第二次跑会是 Duplicate（按内容哈希查重）：拿 existingId 接着测，不重复入库。
      const imported = await callBridge<
        { status: string; paperId?: number; existingId?: number; message?: string }[]
      >("import_pdfs", {
        paths: [FIXTURE],
      });
      const paperId = imported[0]?.paperId ?? imported[0]?.existingId;
      expect(paperId).toBeTypeOf("number");
      const afterImport = {
        extraction: await extraction(paperId!),
        status: await brainStatus(),
      };
      readings.A_import = afterImport;
      expect(afterImport.extraction.status).toBeNull();
      expect(afterImport.status.pending).toBe(0);
      expect(afterImport.status.autoExtract).toBe(false);
      expect(afterImport.status.autoDigest).toBe(false);

      await setTheme(page, "dark");
      await waitFor(page, "首页", () => !!document.querySelector('[data-testid="home-view"]'));
      await openPaper(page, 0, KEYWORD);
      await selectToolboxTab(page, "knowledge");
      // 脉络一侧（知识标签默认停在脉络）：阅读器报节目录、要点输入；开关关着、没人点过 → 没有谁在生成。
      await waitFor(
        page,
        "脉络节目录",
        () => document.querySelectorAll('[data-testid="outline-list"] .op-item').length > 0,
        { timeout: 120_000 },
      );
      await page.waitForTimeout(2500);
      const beforeClick = {
        outlineStatus: await text(page, "outline-status"),
        outlineExtraction: await text(page, "outline-extraction-text"),
        digest: await digestStatus(paperId!),
        brain: await brainStatus(),
        extraction: await extraction(paperId!),
        upstream: upstreamCounts(),
      };
      readings.A_outline = beforeClick;
      await shot(page, "a1-outline-first-open.png");
      expect(beforeClick.outlineExtraction).toBe("未抽取");
      expect(beforeClick.outlineStatus).toContain("立即抽取本文");
      expect(beforeClick.outlineStatus).toContain("自动生成要点已关 · 去设置");
      expect(beforeClick.outlineStatus).not.toContain("要点生成");
      expect(beforeClick.digest.autoDigest).toBe(false);
      expect(beforeClick.digest.manualPending).toBe(0);
      expect(beforeClick.brain.pending).toBe(0);
      expect(beforeClick.extraction.status).toBeNull();
      expect(beforeClick.upstream.kg).toBe(0);
      expect(beforeClick.upstream.digest).toBe(0);

      // 图谱一侧：状态条「还没抽取过」+「立即抽取」；子图空。
      await page.locator(tid("outline-side-graph")).click();
      await page.waitForTimeout(600);
      const graphSide = {
        status: await text(page, "knowledge-status-text"),
        button: await text(page, "knowledge-extract-now"),
        title: await page.locator(tid("knowledge-extract-now")).getAttribute("title"),
        empty: await text(page, "knowledge-graph-empty"),
      };
      readings.A_graph = graphSide;
      await shot(page, "a2-knowledge-first-open.png");
      expect(graphSide.status).toBe("这篇还没抽取过知识图谱。");
      expect(graphSide.button).toBe("立即抽取");
      expect(graphSide.title).toContain("手动触发：不点不会自动跑");
      expect(graphSide.empty).toContain("点「立即抽取」开始");

      // 设置页：两个开关缺省不勾，说明句写明默认不自动抽取。
      await page.locator(tid("app-settings-open")).click();
      await waitFor(
        page,
        "设置页",
        () => !!document.querySelector('[data-testid="brain-section"]'),
      );
      const settings = {
        desc: await text(page, "brain-desc"),
        auto: await page
          .locator(tid("brain-auto") + " input")
          .evaluate((element) => (element as HTMLInputElement).checked),
        autoDigest: await page
          .locator(tid("brain-auto-digest") + " input")
          .evaluate((element) => (element as HTMLInputElement).checked),
        summary: await text(page, "brain-summary"),
      };
      readings.A_settings = settings;
      await shot(page, "a3-settings-default-off.png");
      expect(settings.auto).toBe(false);
      expect(settings.autoDigest).toBe(false);
      expect(settings.desc).toContain("默认不自动抽取");
      expect(settings.desc).toContain("立即抽取");
      await page.locator(tid("settings-page-close")).click();
      await page.waitForTimeout(300);

      // ---------- B：点「立即抽取」→ 排队中（手动篇）→ 抽完 → 脉络要点生成完 ----------
      const requestsBefore = upstreamCounts();
      await page.locator(tid("knowledge-extract-now")).click();
      await page.waitForTimeout(500);
      const queued = {
        extraction: await extraction(paperId!),
        status: await text(page, "knowledge-status-text"),
        brain: await brainStatus(),
      };
      readings.B_queued = queued;
      await shot(page, "b1-queued-after-click.png");
      expect(queued.extraction.status).toBe("pending");
      expect(queued.extraction.manual).toBe(true);
      expect(queued.status).toBe("排队中，等前面的文献抽完。");
      expect(queued.brain.pending).toBe(1);

      // 桥例不跑抽取产线：替 worker 把这篇抽掉（真命令入队 → 真产线 → 真落库）。
      await callBridge("debug_reextract_paper", { paperId });
      const done = await waitStatus(
        page,
        paperId!,
        (row) => row.status === "done" || row.status === "failed",
      );
      await page.waitForTimeout(2300); // 等 2 秒一拍的轮询把状态条换过来
      const finished = {
        extraction: done,
        status: await text(page, "knowledge-status-text"),
        subgraph: await callBridge<SubgraphRow>("kg_paper_subgraph", { paperId }),
      };
      readings.B_done = finished;
      await shot(page, "b2-extraction-done.png");
      expect(done.status).toBe("done");
      expect(done.triples).toBeGreaterThan(0);
      expect(finished.status).toContain(`已抽取 ${done.triples} 条三元组`);
      expect(finished.subgraph.nodes.length).toBeGreaterThan(0);
      expect(finished.subgraph.edges.length).toBeGreaterThan(0);

      // 脉络：读者点了这一篇，要点一节一节生成（桥例的要点循环），直到没有在生成的。
      const digest = await waitDigestSettled(page, paperId!);
      await page.locator(tid("outline-side-outline")).click();
      // 点「立即抽取」时面板叫阅读器立刻重读了一次要点状态，之后按 1.5 秒一拍跟到做完：
      // 状态行上「自动生成要点已关 · 去设置」收掉。
      await waitFor(
        page,
        "脉络状态行收掉去设置的入口",
        () =>
          (document.querySelector('[data-testid="outline-status"]')?.textContent ?? "").includes(
            "重新抽取",
          ) &&
          !(document.querySelector('[data-testid="outline-status"]')?.textContent ?? "").includes(
            "自动生成要点已关",
          ),
        { timeout: 30_000 },
      );
      // 展开第一节（点行是展开 / 收起，不跳走）：小结与要点块出现。
      await page.locator('[data-testid="outline-list"] .op-item').first().click();
      await waitFor(
        page,
        "第一节的要点展开",
        () => document.querySelectorAll('[data-testid^="outline-summary-full-"]').length > 0,
        { timeout: 15_000 },
      );
      const outlineDone = {
        status: await text(page, "outline-status"),
        summaries: await page.locator('[data-testid^="outline-summary-full-"]').count(),
        points: await page.locator('[data-testid="outline-points"] button').count(),
        items: digest.items.length,
        doneSections: digest.items.filter((item) => item.status === "done").length,
        failedSections: digest.items.filter((item) => item.status === "failed").length,
        sample: digest.items.find((item) => item.status === "done")?.summary ?? "",
        summaryOnPage: await page
          .locator('[data-testid^="outline-summary-full-"]')
          .first()
          .innerText(),
        upstream: upstreamCounts(),
      };
      readings.B_digest = outlineDone;
      await shot(page, "b3-outline-digest-done.png");
      expect(outlineDone.doneSections).toBeGreaterThan(0);
      expect(outlineDone.summaries).toBeGreaterThan(0);
      expect(outlineDone.points).toBeGreaterThan(0);
      expect(outlineDone.summaryOnPage).toContain("本节小结");
      expect(outlineDone.status).toContain(`已抽取 ${done.triples} 条`);
      expect(outlineDone.status).not.toContain("自动生成要点已关");
      expect(outlineDone.upstream.kg).toBeGreaterThan(requestsBefore.kg);
      expect(outlineDone.upstream.digest).toBeGreaterThan(requestsBefore.digest);

      // ---------- C：回归——三元组就地编辑、目录重命名、脉络要点跳转 ----------
      await page.locator(tid("outline-side-graph")).click();
      await page.waitForTimeout(500);
      const firstEdge = finished.subgraph.edges[0]!;
      // 行尾的三个操作钮悬停才露出来：先把鼠标移到这一行。
      await page.locator(tid(`knowledge-row-${firstEdge.id}`)).hover();
      await page.locator(tid(`knowledge-edit-btn-${firstEdge.id}`)).click();
      // 编辑格出现（三格：主语 / 谓词 / 宾语）。条件里要用变量，走 Playwright 自己的等待。
      await page
        .locator(`[data-testid="knowledge-edit-${firstEdge.id}"] input`)
        .first()
        .waitFor({ state: "visible", timeout: 15_000 });
      const predicateInput = page
        .locator(`[data-testid="knowledge-row-${firstEdge.id}"] input`)
        .nth(1);
      await predicateInput.fill("基于");
      await page.locator(tid(`knowledge-save-${firstEdge.id}`)).click();
      await waitFor(
        page,
        "编辑标记",
        () =>
          (document.querySelector('[data-testid="knowledge-list"]')?.textContent ?? "").includes(
            "已编辑",
          ),
        { timeout: 15_000 },
      );
      const edited = await callBridge<SubgraphRow>("kg_paper_subgraph", { paperId });
      readings.C_edit = {
        editedEdges: edited.edges.filter((edge) => edge.edited).map((edge) => edge.predicate),
      };
      await shot(page, "c1-triple-edited.png");
      expect(readings.C_edit).toMatchObject({ editedEdges: ["基于"] });

      // 目录重命名：新建一个目录再改名，文献树照常。
      const created = await callBridge<{ id: number; name: string }>("create_collection", {
        parentId: null,
        name: "临时目录",
      });
      await page.reload({ waitUntil: "load" });
      await waitFor(page, "首页重载", () => !!document.querySelector('[data-testid="home-view"]'));
      // 目录行的操作钮悬停才露出来：先把鼠标移到这一行。
      await page.locator(tid(`collection-node-${created.id}`)).hover();
      await page.locator(tid(`collection-rename-${created.id}`)).click();
      const rename = page.locator(tid(`collection-rename-input-${created.id}`));
      await rename.fill("知识抽取回归");
      await rename.press("Enter");
      await waitFor(
        page,
        "目录改名",
        () =>
          Array.from(document.querySelectorAll('[data-testid^="collection-node-"]')).some((node) =>
            (node.textContent ?? "").includes("知识抽取回归"),
          ),
        { timeout: 15_000 },
      );
      readings.C_collection = {
        renamed: await page.locator(tid(`collection-node-${created.id}`)).innerText(),
      };
      await shot(page, "c2-collection-renamed.png");
      expect(readings.C_collection).toMatchObject({
        renamed: expect.stringContaining("知识抽取回归"),
      });

      // 脉络：点一节的要点落到正文（面板不收）。
      await openPaper(page, 0, KEYWORD);
      await selectToolboxTab(page, "knowledge");
      await waitFor(
        page,
        "脉络节目录（回归）",
        () => document.querySelectorAll('[data-testid="outline-list"] .op-item').length > 0,
        { timeout: 120_000 },
      );
      // 展开第一节（Introduction 在第 2 页），点它的一条要点：正文跳到那一页，面板不收。
      await page.locator('[data-testid="outline-list"] .op-item').first().click();
      await page
        .locator('[data-testid="outline-points"] button')
        .first()
        .waitFor({ state: "visible", timeout: 15_000 });
      const pageBefore = await page.locator(tid("page-indicator")).innerText();
      const pointButton = page.locator('[data-testid="outline-points"] button').first();
      await pointButton.click();
      await page.waitForTimeout(500);
      const pageAfter = await page.locator(tid("page-indicator")).innerText();
      // 跳转落在正文上：蓝框（.kg-frame）框住命中的段；要点只认到来源段时标「定位到段」。
      const frame = await page.locator(".kg-frame").count();
      const tag = await page.locator(".kg-frame-tag").count();
      readings.C_outline = {
        sections: await page.locator('[data-testid="outline-list"] .op-item').count(),
        summaries: await page.locator('[data-testid^="outline-summary-full-"]').count(),
        paneOpen: (await page.locator(tid("outline-pane")).count()) === 1,
        pageBefore,
        pageAfter,
        frame,
        frameTag: tag > 0 ? await page.locator(".kg-frame-tag").first().innerText() : "",
      };
      await shot(page, "c3-outline-jump.png");
      expect(readings.C_outline).toMatchObject({ paneOpen: true });
      expect(frame).toBeGreaterThan(0);
    } finally {
      readings.upstreamFinal = upstreamCounts();
      await page.context().close();
    }
  }, 600_000);
});
