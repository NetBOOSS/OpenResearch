// @vitest-environment node
/**
 * v0.4.6 验收第 2 / 4 条的逐条取证（开发自查；不是门禁）：R-GCN《Modeling Relational Data with
 * Graph Convolutional Networks》译文页——
 * - 第 2 条：第 1 页标题块。标题只译标题；作者名（带 ∗ 的 Michael Schlichtkrull∗、Thomas N. Kipf∗）
 *   各自成块、各在自己的行上；标题块里不再混进人名。
 * - 第 4 条：第 2 页脚注 1 / 2（编号排成上标 sup，不当正文）、公式 (3) 下方的段落（译文里不再
 *   重复 `$$…\tag{3}$$`、"(l+1)×d(l)" 不再出现在句首）、第 3 页公式 (5) 下方（版面文字不在译文开头回显）。
 * - 回归：《Attention Is All You Need》第 1 页标题 / 作者 / 页底脚注、第 3 页公式旁的段落；
 *   《Meta Relational Learning》第 1 页标题块与第 2 页公式旁的段落。
 *
 * 走联调桥（PAPER_READER_BRIDGE）：真实命令本体 + 真实 pdf.js 抽取 + 真实 translate_paper / 对账补译，
 * 模型是本机假上游（按原文给几段像样的译文，见 docs/reports/assets/v046fix/upstream-script.json）。
 * 跑法（设了 OVERFLOW_OUT_DIR 才存图；默认 Chrome，OVERFLOW_BROWSER=webkit 换引擎）：
 *   OVERFLOW_OUT_DIR=/tmp/v046fix/shots OVERFLOW_BROWSER=webkit PAPER_READER_BRIDGE=http://127.0.0.1:18002 \
 *     npx vitest run src/__tests__/overflow/v046FixEvidence.test.ts
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Page } from "playwright-core";
import { launchBrowser, openApp, OUT_DIR, startVite } from "./harness";
import { goHome, openPaper } from "./views";

const OUT: Record<string, unknown> = {};
/** 设了 OVERFLOW_OUT_DIR 才跑（与 P5UX2 取证同一个约定；平时门禁跳过）。 */
const RUN = OUT_DIR !== "";
const VIEWPORT = { width: 1280, height: 800 };
const UPSTREAM_LOG = "/tmp/v046fix/upstream.jsonl";

function record(key: string, value: unknown): void {
  OUT[key] = value;
}

interface BlockReading {
  key: string;
  text: string;
  sups: string[];
  tex: string[];
  displayMath: number;
  top: number;
  left: number;
  w: number;
  h: number;
  font: string;
  truncated: boolean;
}

/** 译文栏里某一页的全部块：上屏文字、上标记号、公式片段、几何（相对译文栏）。 */
async function blocksOf(page: Page, pageNo: number): Promise<BlockReading[]> {
  return page.evaluate((number) => {
    const layer = document.querySelector(`[data-testid="translate-layer-${number}"]`);
    const pane = document.querySelector('[data-testid="translate-pane"]');
    if (!layer || !pane) {
      return [];
    }
    const origin = pane.getBoundingClientRect();
    return [...layer.querySelectorAll<HTMLElement>("[data-block]")].map((element) => {
      const box = element.getBoundingClientRect();
      // KaTeX 渲染后的公式占位元素里既有源码又有排版文字：读纯正文时去掉它们，公式单独按 TeX 读。
      const clone = element.cloneNode(true) as HTMLElement;
      clone.querySelectorAll(".math").forEach((math) => math.remove());
      return {
        key: element.dataset.block ?? "",
        text: clone.textContent ?? "",
        sups: [...element.querySelectorAll("sup.translate-fn")].map((sup) => sup.textContent ?? ""),
        tex: [...element.querySelectorAll(".math[data-tex]")].map(
          (math) => math.getAttribute("data-tex") ?? "",
        ),
        displayMath: element.querySelectorAll(".math[data-display]").length,
        top: Math.round(box.top - origin.top),
        left: Math.round(box.left - origin.left),
        w: Math.round(box.width),
        h: Math.round(box.height),
        font: getComputedStyle(element).fontSize,
        truncated: element.classList.contains("truncated"),
      };
    });
  }, pageNo);
}

/** 译文栏的某一页滚进视口（它的译文层只在露出时才挂），等它排完。 */
async function bringPageIntoView(page: Page, pageNo: number): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.evaluate((number) => {
      document
        .querySelector(`[data-testid="translate-pane"] [data-testid="pdf-page-${number}"]`)
        ?.scrollIntoView({ block: "start" });
    }, pageNo);
    await page.waitForTimeout(1000);
    if ((await page.locator(`[data-testid="translate-layer-${pageNo}"]`).count()) > 0) {
      return;
    }
  }
}

/** 把译文栏里某一页的某个块滚到视口中间（左右两栏滚动联动），等它排完。 */
async function scrollToBlock(page: Page, pageNo: number, key: string): Promise<void> {
  await page.evaluate(
    ([number, blockKey]) => {
      const layer = document.querySelector(`[data-testid="translate-layer-${number}"]`);
      layer?.querySelector(`[data-block="${blockKey}"]`)?.scrollIntoView({ block: "center" });
    },
    [pageNo, key] as const,
  );
  await page.waitForTimeout(900);
}

/** 译文栏滚到顶（第 1 页标题块），等它排完。 */
async function scrollTop(page: Page): Promise<void> {
  await page.evaluate(() =>
    document.querySelector('[data-testid="translate-pane"]')?.scrollTo({ top: 0 }),
  );
  await page.waitForTimeout(900);
}

/** 收起原文栏（译文占满阅读区）：并排时译文栏只有两百来像素宽，看不清编号与公式。 */
async function collapseOriginal(page: Page): Promise<void> {
  const toggle = page.locator('[data-testid="translate-original-toggle"]');
  if ((await toggle.getAttribute("aria-checked")) !== "true") {
    await toggle.click();
  }
  await page.waitForTimeout(1200);
}

/**
 * 打开译文栏并等补译跑完（切段规则变了 → 差的几段补译）。缓存全译完时对账补译自己开跑；
 * 缓存里有失败段时按钮是「翻译剩余 N 段」（对账补译让位给正常流程）：像用户一样点它、确认。
 */
async function openTranslatedAndWait(page: Page): Promise<void> {
  const t0 = Date.now();
  const marks: string[] = [];
  const mark = (what: string) => marks.push(`+${Date.now() - t0}ms ${what}`);
  mark("toggle@start");
  await page.locator('[data-testid="translate-toggle"]').click();
  mark("toggle-clicked");
  await page.waitForSelector('[data-testid="translate-inplace-bar"]', { timeout: 30_000 });
  mark("bar-shown");
  await waitStartReady(page);
  mark("start-ready");
  const start = page.locator('[data-testid="translate-start"]');
  if (await start.isEnabled()) {
    // 点下去前按钮可能自己变了（对账补译刚自己开跑）：点不进就去等它的进度，不把取证卡死。
    const clicked = await start
      .click({ timeout: 5_000 })
      .then(() => true)
      .catch(() => false);
    if (clicked) {
      mark("start-clicked");
      await page.waitForSelector('[data-testid="translate-confirm-ok"]', { timeout: 15_000 });
      mark("confirm-shown");
      await page.locator('[data-testid="translate-confirm-ok"]').click();
      mark("confirm-clicked");
    } else {
      mark("start-click-lost");
    }
  }
  // 记下按钮文案的变化（什么时候变「翻译中」、什么时候回「已全部译完」）。
  let last = "";
  const watchButton = setInterval(() => {
    void page
      .evaluate(() => document.querySelector('[data-testid="translate-start"]')?.textContent ?? "")
      .then((text) => {
        if (text !== last) {
          last = text;
          mark(`button=${JSON.stringify(text)}`);
        }
      })
      .catch(() => {});
  }, 250);
  try {
    await waitAllDone(page);
  } finally {
    clearInterval(watchButton);
    record("rgcn-open-timing", marks);
  }
}

async function waitStartReady(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const button = document.querySelector<HTMLButtonElement>('[data-testid="translate-start"]');
      return !!button && (!button.disabled || (button.textContent ?? "").includes("已全部译完"));
    },
    undefined,
    { timeout: 60_000 },
  );
}

async function waitAllDone(page: Page): Promise<void> {
  const trajectory: string[] = [];
  const started = Date.now();
  const ticker = setInterval(() => {
    void page
      .evaluate(() => ({
        button: document.querySelector('[data-testid="translate-start"]')?.textContent ?? null,
        progress:
          document.querySelector('[data-testid="translate-progress-text"]')?.textContent ?? null,
        pending: document.querySelectorAll('[data-testid="translate-badge-pending"]').length,
        running: document.querySelectorAll('[data-testid="translate-badge-running"]').length,
      }))
      .then((state) => {
        trajectory.push(`${Math.round((Date.now() - started) / 1000)}s ${JSON.stringify(state)}`);
      })
      .catch(() => {});
  }, 5000);
  try {
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="translate-start"]')?.textContent ?? "").includes(
          "已全部译完",
        ),
      undefined,
      { timeout: 300_000 },
    );
  } catch (error) {
    record("translate-wait-timeout", {
      trajectory,
      page: await page.evaluate(() => ({
        button: document.querySelector('[data-testid="translate-start"]')?.textContent ?? null,
        progress:
          document.querySelector('[data-testid="translate-progress-text"]')?.textContent ?? null,
        error: document.querySelector('[data-testid="translate-error"]')?.textContent ?? null,
        badges: document.querySelectorAll('[data-testid^="translate-badge-"]').length,
      })),
    });
    throw error;
  } finally {
    clearInterval(ticker);
  }
  await page.waitForTimeout(800);
}

/** 假上游收到的整篇翻译请求数（其中按原文脚本命中的）。 */
function upstreamReads(): { total: number; scripted: number } {
  try {
    const lines = readFileSync(UPSTREAM_LOG, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { kind?: string; script?: string });
    const translate = lines.filter((entry) => entry.kind === "translate");
    return { total: translate.length, scripted: translate.filter((entry) => entry.script).length };
  } catch {
    return { total: 0, scripted: 0 };
  }
}

const textOf = (block: BlockReading) => block.text.trim();

describe.skipIf(!RUN)("v0.4.6 第 2 / 4 条逐条证据：标题块作者名、脚注编号、公式旁的段落", () => {
  it("R-GCN 译文页 + 回归（Attention / MetaR）", async () => {
    const browser = await launchBrowser();
    if (!browser) {
      return;
    }
    const { server, base } = await startVite();
    const { page, context } = await openApp(browser, base, "bridge", undefined, VIEWPORT);
    const shot = (name: string) =>
      OUT_DIR ? page.screenshot({ path: path.join(OUT_DIR, name) }) : Promise.resolve("");
    try {
      // 回归用的 Attention 样本先入桥的库（debug_seed_paper）。
      await page.evaluate(() =>
        (
          window as unknown as {
            __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => Promise<unknown> };
          }
        ).__TAURI_INTERNALS__.invoke("debug_seed_paper", {
          id: 10,
          title: "Attention Is All You Need",
          fileHash: "attention",
          authors:
            "Ashish Vaswani∗, Noam Shazeer∗, Niki Parmar∗, Jakob Uszkoreit, Llion Jones, Aidan N. Gomez∗, Łukasz Kaiser∗, Illia Polosukhin",
          year: 2017,
        }),
      );
      await goHome(page);

      // ================= R-GCN =================
      await openPaper(page, 0, "Modeling Relational");
      const before = upstreamReads();
      await openTranslatedAndWait(page);
      const after = upstreamReads();
      record("rgcn-resync-requests", {
        total: after.total - before.total,
        scripted: after.scripted - before.scripted,
      });

      // ---------- 第 2 条：第 1 页标题 / 作者块（先并排总览，再收起原文看清楚） ----------
      await scrollTop(page);
      await shot("v046fix-01a-title-authors-side-by-side.png");
      await collapseOriginal(page);
      await scrollTop(page);
      const page1 = await blocksOf(page, 1);
      record(
        "title-blocks",
        page1.filter((block) => block.top < 170),
      );
      await shot("v046fix-01b-title-authors.png");
      const titleBlock = page1.find((block) => block.text.includes("用图卷积网络建模关系数据"));
      const authorBlocks = page1.filter((block) =>
        /^(Michael Schlichtkrull|Thomas N\. Kipf)∗$/.test(textOf(block)),
      );
      expect(titleBlock, "标题块").toBeTruthy();
      expect(textOf(titleBlock!)).toBe("用图卷积网络建模关系数据");
      expect(authorBlocks.map(textOf).sort()).toEqual([
        "Michael Schlichtkrull∗",
        "Thomas N. Kipf∗",
      ]);
      // 作者名各在自己的行上（原版 y≈666 那一排），不在标题行里。
      for (const block of authorBlocks) {
        expect(Math.abs(block.top - titleBlock!.top)).toBeGreaterThan(12);
      }
      expect(page1.filter((block) => block.text.includes("Michael Schlichtkrull"))).toHaveLength(1);
      expect(titleBlock!.sups).toEqual([]);

      // ---------- 第 4 条 a：第 2 页脚注 1 / 2 ----------
      await bringPageIntoView(page, 2);
      const page2 = await blocksOf(page, 2);
      const footnotes = page2.filter(
        (block) => /^(1|2) /.test(textOf(block)) && block.sups.length > 0,
      );
      const footnote1 = footnotes.find((block) => textOf(block).startsWith("1 "));
      const footnote2 = footnotes.find((block) => textOf(block).startsWith("2 "));
      record("footnotes", footnotes);
      if (footnote1) {
        await scrollToBlock(page, 2, footnote1.key);
      }
      await shot("v046fix-02-footnotes.png");
      expect(footnotes).toHaveLength(2);
      for (const block of footnotes) {
        expect(block.sups).toEqual([textOf(block).slice(0, 1)]);
        expect(block.text).not.toContain("[^");
        expect(block.text).not.toMatch(/^[12] 中/);
      }
      expect(textOf(footnote2!)).toContain("注意，这是");
      expect(textOf(footnote1!)).toContain("既包含规范方向");

      // ---------- 第 4 条 b：公式 (3) 下方的段落 ----------
      const eq3 = page2.find((block) => block.text.includes("基变换"));
      expect(eq3, "公式 (3) 下的块").toBeTruthy();
      await scrollToBlock(page, 2, eq3!.key);
      const eq3View = await blocksOf(page, 2);
      record(
        "eq3-blocks",
        eq3View.filter((block) => /基变换|系数|块对角/.test(block.text)),
      );
      await shot("v046fix-03-eq3.png");
      for (const block of eq3View) {
        expect(block.text).not.toContain("$$");
        expect(block.text).not.toContain("\\tag");
        expect(block.text).not.toContain("\\sum");
        expect(block.text.startsWith("(l+1)×d(l)")).toBe(false);
        expect(block.displayMath).toBe(0);
      }
      expect(eq3!.tex.some((tex) => tex.includes("\\mathbb{R}^{d^{(l+1)"))).toBe(true);

      // ---------- 第 4 条 c：第 3 页公式 (5) 下方的段落 ----------
      await bringPageIntoView(page, 3);
      const page3 = await blocksOf(page, 3);
      const eq5 = page3.find((block) => block.text.includes("带标签的节点索引集合"));
      expect(eq5, "公式 (5) 下的块").toBeTruthy();
      await scrollToBlock(page, 3, eq5!.key);
      await shot("v046fix-04-eq5.png");
      expect(textOf(eq5!).startsWith("其中")).toBe(true);
      expect(eq5!.text).not.toContain("L = −");
      record("eq5-block", eq5);

      // ================= 回归：Attention（第一次译：确认浮层 → 全部译完） =================
      await page.locator('[data-testid="reader-close"]').click();
      await openPaper(page, 0, "Attention Is All You Need");
      const attentionBefore = upstreamReads();
      await openTranslatedAndWait(page);
      record("attention-requests", {
        total: upstreamReads().total - attentionBefore.total,
        scripted: upstreamReads().scripted - attentionBefore.scripted,
      });
      await collapseOriginal(page);
      await scrollTop(page);
      const attention1 = await blocksOf(page, 1);
      record(
        "attention-title-blocks",
        attention1.filter((block) => block.top < 200),
      );
      await shot("v046fix-05-regress-attention-title.png");
      const attentionTitle = attention1.find((block) => block.text.includes("注意力"));
      expect(attentionTitle, "Attention 的标题块").toBeTruthy();
      expect(attentionTitle!.text.includes("Ashish")).toBe(false);
      const attentionBottom = attention1.filter((block) => block.top > 500);
      record("attention-footnote-blocks", attentionBottom);
      // 第 3 页：公式两侧的段落照常译、公式原样留着（译文块里没有独立公式）。
      await bringPageIntoView(page, 3);
      const attention3 = await blocksOf(page, 3);
      const formulaNeighbour = attention3.find((block) => block.tex.length > 0);
      if (formulaNeighbour) {
        await scrollToBlock(page, 3, formulaNeighbour.key);
      }
      record("attention-page3-blocks", attention3.slice(0, 10));
      await shot("v046fix-06-regress-attention-eq.png");
      for (const block of attention3) {
        expect(block.displayMath).toBe(0);
      }

      // ================= 回归：MetaR（有缓存：对账补译） =================
      await page.locator('[data-testid="reader-close"]').click();
      await openPaper(page, 0, "Meta Relational Learning");
      await openTranslatedAndWait(page);
      await collapseOriginal(page);
      await scrollTop(page);
      const metar1 = await blocksOf(page, 1);
      record(
        "metar-title-blocks",
        metar1.filter((block) => block.top < 200),
      );
      await shot("v046fix-07-regress-metar-title.png");
      const metarTitle = metar1.find((block) => /元关系|Meta Relational|关系学习/.test(block.text));
      expect(metarTitle, "MetaR 的标题块").toBeTruthy();
      await bringPageIntoView(page, 2);
      const metar2 = await blocksOf(page, 2);
      const metarFormulaNeighbour = metar2.find((block) => block.tex.length > 0);
      if (metarFormulaNeighbour) {
        await scrollToBlock(page, 2, metarFormulaNeighbour.key);
      }
      record("metar-page2-blocks", metar2.slice(0, 10));
      await shot("v046fix-08-regress-metar-eq.png");
    } finally {
      if (OUT_DIR) {
        writeFileSync(path.join(OUT_DIR, "v046fix-readings.json"), JSON.stringify(OUT, null, 2));
      }
      await context.close();
      await browser.close();
      await server.close();
    }
  }, 900_000);
});
