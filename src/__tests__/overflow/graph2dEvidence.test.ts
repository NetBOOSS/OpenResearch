// @vitest-environment node
/**
 * v0.4.6 科研大脑 2D 验收取证：只在 GRAPH2D_EVIDENCE=1 且给了 OVERFLOW_OUT_DIR 时跑。
 *
 * 走真实浏览器（Chrome / WebKit 由 OVERFLOW_BROWSER 选）和 fake 后端，留：
 * - 全库 / 本文全屏的深浅主题截图；
 * - 点边谓词浮层、实体详情、搜索点亮截图；
 * - 1000 节点 / 3000 边的交互帧时间读数与截图；
 * - 每张图的溢出量尺读数。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { LibraryGraph } from "../../api/brain";
import {
  BROWSER_ENGINE,
  OUT_DIR,
  ROOT,
  VIEWPORT,
  launchBrowser,
  openApp,
  startVite,
  waitFor,
} from "./harness";
import { measureOverflow, type OverflowReport } from "./measure";
import { fakeInitScript } from "./fakeBackend";
import { openView, setTheme } from "./views";

const RUN = process.env.GRAPH2D_EVIDENCE === "1" && OUT_DIR !== "";
const THEMES = ["dark", "light"] as const;
type Theme = (typeof THEMES)[number];

interface Reading {
  overflow: OverflowReport | null;
  screenshots: string[];
}

interface Metrics {
  nodes: number;
  links: number;
  frames: number;
  lastFrameMs: number;
  maxFrameMs: number;
  avgFrameMs: number;
}

const evidence: Record<string, unknown> = {};

function stressLibrary(): LibraryGraph {
  const categories = ["method", "model", "dataset", "metric", "concept", "task", "other"];
  const nodes = Array.from({ length: 1000 }, (_, index) => ({
    key: `n${index}`,
    name: `Entity-${index}`,
    nameZh: index % 10 === 0 ? `实体${index}` : "",
    entityType: categories[index % categories.length]!,
    papers: [(index % 5) + 1],
    origins: [
      { paperId: (index % 5) + 1, page: (index % 20) + 1, segment: index + 1, mentions: 1 },
    ],
    mentionCount: 1 + (index % 20),
    degree: 0,
  }));
  const degree = new Map<string, number>();
  const links = Array.from({ length: 3000 }, (_, index) => {
    const source = index % 1000;
    let target = (index * 37 + 11) % 1000;
    if (target === source) target = (target + 1) % 1000;
    const predicate = ["使用", "基于", "提出", "评估于"][index % 4]!;
    degree.set(`n${source}`, (degree.get(`n${source}`) ?? 0) + 1);
    degree.set(`n${target}`, (degree.get(`n${target}`) ?? 0) + 1);
    return {
      source: `n${source}`,
      target: `n${target}`,
      predicate,
      predicateNorm: predicate,
      count: 1,
      papers: [(source % 5) + 1],
      origins: [{ paperId: (source % 5) + 1, page: (source % 20) + 1, segment: index + 1 }],
      confidence: 0.5 + (index % 50) / 100,
    };
  });
  for (const node of nodes) node.degree = degree.get(node.key) ?? 0;
  return {
    nodes,
    links,
    totalNodes: nodes.length,
    totalLinks: links.length,
    omittedNodes: 0,
    omittedLinks: 0,
    nodeCap: 1000,
  };
}

async function snap(page: Page, name: string, reading: Reading): Promise<void> {
  const file = path.join(OUT_DIR, `${name}.png`);
  await page.screenshot({ path: file });
  reading.screenshots.push(path.relative(ROOT, file));
}

async function readOverflow(page: Page): Promise<OverflowReport> {
  return page.evaluate(measureOverflow);
}

async function readMetrics(page: Page): Promise<Metrics | null> {
  return page.evaluate(() => {
    const element = document.querySelector('[data-testid="graph-2d"]') as
      | (HTMLElement & {
          __vueParentComponent?: { exposed?: Record<string, () => unknown> };
        })
      | null;
    const exposed = element?.__vueParentComponent?.exposed;
    const engine = exposed?.engine?.() as { getMetrics?: () => Metrics | null } | null | undefined;
    return engine?.getMetrics?.() ?? null;
  });
}

async function pointOf(
  page: Page,
  kind: "node" | "edge",
  key: string,
): Promise<{ x: number; y: number }> {
  const point = await page.evaluate(
    ({ kind, key }) => {
      const element = document.querySelector('[data-testid="graph-2d"]') as
        | (HTMLElement & {
            __vueParentComponent?: {
              exposed?: Record<string, (key: string) => { x: number; y: number } | null>;
            };
          })
        | null;
      const exposed = element?.__vueParentComponent?.exposed;
      return kind === "node" ? exposed?.screenPosition?.(key) : exposed?.edgeAnchor?.(key);
    },
    { kind, key },
  );
  if (!point) throw new Error(`找不到${kind === "node" ? "节点" : "边"} ${key}`);
  const box = await page.locator('[data-testid="graph-2d"]').boundingBox();
  if (!box) throw new Error("2D 画布没有尺寸");
  return { x: box.x + point.x, y: box.y + point.y };
}

async function clickEdge(page: Page, key: string): Promise<void> {
  const point = await pointOf(page, "edge", key);
  await page.mouse.click(point.x, point.y);
}

async function waitGraph(page: Page): Promise<void> {
  await waitFor(page, "2D 画布", () => !!document.querySelector('[data-testid="graph-2d"] canvas'));
  await page.waitForTimeout(350);
}

describe.skipIf(!RUN)("v0.4.6 科研大脑 2D 真窗口取证", () => {
  let browser: Browser | null = null;
  let vite: Awaited<ReturnType<typeof startVite>> | null = null;

  beforeAll(async () => {
    browser = await launchBrowser();
    vite = await startVite();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await vite?.server.close();
  });

  it("深浅主题、点边谓词、实体详情、搜索与 1000/3000 性能", async () => {
    if (!browser || !vite) throw new Error("浏览器或 Vite 没起来");
    evidence.generatedAt = new Date().toISOString();
    evidence.browser = BROWSER_ENGINE;
    evidence.viewport = VIEWPORT;

    for (const theme of THEMES) {
      await captureTheme(browser, vite.base, theme);
    }

    const performance = await capturePerformance(browser, vite.base);
    evidence.performance = performance;

    expect(performance.nodes).toBe(1000);
    expect(performance.links).toBe(3000);
    expect(performance.frames).toBeGreaterThanOrEqual(60);
    expect(performance.maxFrameMs).toBeLessThan(16);
    expect(performance.fps).toBeGreaterThanOrEqual(30);

    writeFileSync(path.join(OUT_DIR, "evidence.json"), JSON.stringify(evidence, null, 2));
  }, 180_000);
});

async function captureTheme(browser: Browser, base: string, theme: Theme): Promise<void> {
  const { context, page } = await openApp(browser, base, "fake", fakeInitScript(theme), VIEWPORT);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const reading: Reading = {
    overflow: null,
    screenshots: [],
  };
  try {
    await setTheme(page, theme);
    await openView(page, "brain");
    await waitGraph(page);
    reading.overflow = await readOverflow(page);
    await snap(page, `v046-graph2d-brain-${theme}`, reading);

    await clickEdge(page, "attention|基于|transformer");
    await waitFor(
      page,
      "全库边浮层",
      () => !!document.querySelector('[data-testid="graph-edge-detail"]'),
    );
    await snap(page, `v046-graph2d-brain-edge-${theme}`, reading);

    await page.evaluate(() => {
      const view = document.querySelector('[data-testid="brain-view"]') as
        | (HTMLElement & {
            __vueParentComponent?: { exposed?: Record<string, (key: string) => void> };
          })
        | null;
      view?.__vueParentComponent?.exposed?.openDetailByKey?.("attention");
    });
    await waitFor(
      page,
      "全库实体详情",
      () => !!document.querySelector('[data-testid="knowledge-detail"].is-open'),
    );
    await page.waitForTimeout(350);
    await snap(page, `v046-graph2d-brain-detail-${theme}`, reading);

    await page.locator('[data-testid="brain-search"]').fill("attention");
    await page.locator('[data-testid="brain-ignite"]').click();
    await page.waitForTimeout(300);
    await snap(page, `v046-graph2d-brain-search-${theme}`, reading);

    await page.locator('[data-testid="brain-close"]').click();
    await waitFor(page, "回到首页", () => !!document.querySelector('[data-testid="home-view"]'));
    await openView(page, "knowledge-fullscreen");
    await waitGraph(page);
    const knowledgeOverflow = await readOverflow(page);
    await snap(page, `v046-graph2d-knowledge-${theme}`, reading);

    await clickEdge(page, "11");
    await waitFor(
      page,
      "本文边浮层",
      () => !!document.querySelector('[data-testid="graph-edge-detail"]'),
    );
    await snap(page, `v046-graph2d-knowledge-edge-${theme}`, reading);

    await page.evaluate(() => {
      const view = document.querySelector('[data-testid="knowledge-fullscreen"]') as
        | (HTMLElement & {
            __vueParentComponent?: { exposed?: Record<string, (key: string) => void> };
          })
        | null;
      view?.__vueParentComponent?.exposed?.openDetailByKey?.("1");
    });
    await waitFor(
      page,
      "本文实体详情",
      () => !!document.querySelector('[data-testid="knowledge-detail"].is-open'),
    );
    await page.waitForTimeout(350);
    await snap(page, `v046-graph2d-knowledge-detail-${theme}`, reading);

    evidence[theme] = {
      brainOverflow: reading.overflow?.findings.length ?? -1,
      knowledgeOverflow: knowledgeOverflow.findings.length,
      pageErrors,
      screenshots: reading.screenshots,
    };
    expect(reading.overflow?.findings, `${theme} 全库视图溢出`).toEqual([]);
    expect(knowledgeOverflow.findings, `${theme} 本文全屏溢出`).toEqual([]);
    expect(pageErrors, `${theme} 页面报错`).toEqual([]);
  } finally {
    await context.close();
  }
}

async function capturePerformance(
  browser: Browser,
  base: string,
): Promise<Metrics & { fps: number; target: string }> {
  const { context, page } = await openApp(browser, base, "fake", fakeInitScript("dark"), VIEWPORT);
  try {
    await page.evaluate((graph) => {
      const internals = (
        window as unknown as {
          __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> };
        }
      ).__TAURI_INTERNALS__;
      const original = internals.invoke.bind(internals);
      internals.invoke = (cmd: string, args?: unknown) =>
        cmd === "kg_library_graph" ? Promise.resolve(graph) : original(cmd, args);
    }, stressLibrary());
    await openView(page, "brain");
    await waitFor(
      page,
      "1000 节点画布",
      () =>
        (document.querySelector('[data-testid="brain-globe-status"]')?.textContent ?? "").includes(
          "节点 1000",
        ),
      { timeout: 30_000 },
    );
    await waitGraph(page);
    const box = await page.locator('[data-testid="graph-2d"]').boundingBox();
    if (!box) throw new Error("性能画布没有尺寸");
    for (let index = 0; index < 120; index += 1) {
      const x = box.x + box.width * (0.2 + ((index * 37) % 60) / 100);
      const y = box.y + box.height * (0.25 + ((index * 53) % 50) / 100);
      await page.mouse.move(x, y);
      await page.waitForTimeout(16);
    }
    const metrics = await readMetrics(page);
    if (!metrics) throw new Error("读不到 2D 引擎帧读数");
    const fps = metrics.avgFrameMs > 0 ? 1000 / metrics.avgFrameMs : 0;
    const reading: Reading = {
      overflow: null,
      screenshots: [],
    };
    await snap(page, "v046-graph2d-stress-1000x3000", reading);
    return {
      ...metrics,
      fps,
      target: "1000 节点 / 3000 边，交互帧 <16ms 或 ≥30fps",
    };
  } finally {
    await context.close();
  }
}
