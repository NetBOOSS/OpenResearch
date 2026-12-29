/**
 * 五期 E-2 取证用的读数与工具（P5E2/F4、F5）：给 p5e2Evidence.test.ts 用，不是门禁的一部分。
 *
 * 读数都从页面里那一份真实状态上取——阅读器经 readerNav 报上来的节范围、当前节、要点——
 * 不在测试里另抄一份。页面里的函数会被整段送进页面执行，不要引用模块里的其他东西。
 */
import type { Page } from "playwright-core";

export interface BlockGeometry {
  index: number;
  page: number;
  position: number;
  /** 用户空间（y 向上）。 */
  top: number;
  bottom: number;
  left: number;
  right: number;
  pageWidth: number;
  pageLeft: number;
  pageTop: number;
  pageHeight: number;
}

export interface SpanReading {
  key: string;
  title: string;
  page: number | null;
  endPage: number | null;
  level: number;
  source: string;
  titleBlock: number | null;
  startBlock: number | null;
  endBlock: number | null;
  located: string;
  anchorText: string;
}

export interface PointReading {
  text: string;
  source: number;
}

export interface DigestStateReading {
  key: string;
  status: string;
  summary: string;
  points: PointReading[];
  attempts: number;
  error: string;
}

export interface AnchorReading {
  block: number;
  page: number;
  needle: string;
}

export interface Snapshot {
  paperId: number | null;
  spansReady: boolean;
  located: Record<string, number>;
  currentKey: string | null;
  spans: SpanReading[];
  titleZh: Record<string, string>;
  blocks: BlockGeometry[];
  digest: {
    modelConfigured: boolean;
    done: number;
    total: number;
    pending: number;
    failed: number;
    byKey: Record<string, DigestStateReading>;
  };
  anchors: Array<[string, AnchorReading[]]>;
}

/** 页面里的那一份真实状态，整份取出来（JSON 拷贝，去掉响应式代理）。 */
export async function readSnapshot(page: Page): Promise<Snapshot> {
  return page.evaluate(async () => {
    // 不能写 import()：这个函数会被 vitest 先转一遍（动态 import 被改写成它自己运行时的名字），
    // 到了页面上就不认识了。开发服务器上同一个 URL 就是应用正在用的那个模块实例。
    const nav = (await new Function("u", "return import(u)")("/src/reader/readerNav.ts")) as {
      readerNav: {
        paperId: number | null;
        spansReady: boolean;
        located: Record<string, number>;
        currentKey: string | null;
        spans: unknown[];
        titleZh: Record<string, string>;
        digest: unknown;
      };
      readerBlocks: { value: Array<BlockGeometry & { box: BlockGeometry }> };
      readerAnchors: { value: Map<string, unknown> };
    };
    const raw = (value: unknown) => JSON.parse(JSON.stringify(value));
    return {
      paperId: nav.readerNav.paperId,
      spansReady: nav.readerNav.spansReady,
      located: raw(nav.readerNav.located),
      currentKey: nav.readerNav.currentKey,
      spans: raw(nav.readerNav.spans),
      titleZh: raw(nav.readerNav.titleZh),
      blocks: nav.readerBlocks.value.map((block) => ({
        index: block.index,
        page: block.page,
        position: block.position,
        top: block.box.top,
        bottom: block.box.bottom,
        left: block.box.left,
        right: block.box.right,
        pageWidth: block.pageWidth,
        pageLeft: block.pageLeft,
        pageTop: block.pageTop,
        pageHeight: block.pageHeight,
      })),
      digest: raw(nav.readerNav.digest),
      anchors: [...nav.readerAnchors.value.entries()].map(
        ([key, list]: [string, unknown]) =>
          [key, raw(list)] as unknown as [string, AnchorReading[]],
      ),
    };
  });
}

/** 只读当前节（滚动取样时要频繁读）。 */
export async function readCurrentKey(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const nav = (await new Function("u", "return import(u)")("/src/reader/readerNav.ts")) as {
      readerNav: { currentKey: string | null };
    };
    return nav.readerNav.currentKey;
  });
}

/** 直接问后端（经页面的垫片）：各节此刻的要点状态。 */
export async function digestStatus(
  page: Page,
  paperId: number,
): Promise<{ modelConfigured: boolean; items: Array<{ key: string; status: string }> }> {
  return page.evaluate(async (id) => {
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__: {
          invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
        };
      }
    ).__TAURI_INTERNALS__;
    return (await internals.invoke("outline_digest_status", { paperId: id })) as {
      modelConfigured: boolean;
      items: Array<{ key: string; status: string }>;
    };
  }, paperId);
}

/** 右栏脉络那一侧此刻的样子。 */
export async function paneReading(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(() => {
    const current = document.querySelector('[data-testid="outline-list"] .op-item.is-current');
    const bar = document.querySelector<HTMLElement>('[data-testid="section-title-bar"]');
    return {
      currentKey: (current as HTMLElement | null)?.dataset.key ?? null,
      currentLabel: current?.querySelector(".op-label")?.textContent ?? null,
      currentPage: current?.querySelector(".op-page")?.textContent ?? null,
      currentOpen: current?.classList.contains("is-open") ?? false,
      openedKeys: [
        ...document.querySelectorAll('[data-testid="outline-list"] .op-item.is-open'),
      ].map((node) => (node as HTMLElement).dataset.key),
      barKey: bar?.dataset.key ?? null,
      barPage: bar?.closest<HTMLElement>(".pdf-page")?.dataset.pageNumber ?? null,
      statusText:
        document.querySelector('[data-testid="outline-extraction-text"]')?.textContent ?? null,
      digestText:
        document.querySelector('[data-testid="outline-digest-text"]')?.textContent ?? null,
      source: document.querySelector('[data-testid="outline-source"]')?.textContent ?? null,
      rows: document.querySelectorAll('[data-testid="outline-list"] .op-item').length,
    };
  });
}

export interface LineReading {
  page: number | null;
  /** 线在纸面里的相对位置（0 = 页顶，1 = 页底）。 */
  ratio: number | null;
  scrollTop: number;
}

/** 阅读线此刻落在哪一页、纸面里的哪个位置：照界面的量法现量（顶边往下三分之一）。 */
export async function readingLine(page: Page): Promise<LineReading> {
  return page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>('[data-testid="reader-scroll"]');
    if (!scroller || scroller.clientHeight === 0) return { page: null, ratio: null, scrollTop: 0 };
    const box = scroller.getBoundingClientRect();
    const lineY = box.top + scroller.clientHeight / 3;
    for (const element of scroller.querySelectorAll<HTMLElement>('[data-testid^="pdf-page-"]')) {
      const rect = element.getBoundingClientRect();
      if (rect.top <= lineY && lineY < rect.bottom) {
        const paper = (
          element.querySelector<HTMLElement>(".page-placeholder") ?? element
        ).getBoundingClientRect();
        return {
          page: Number(element.dataset.pageNumber),
          ratio: paper.height > 0 ? (lineY - paper.top) / paper.height : null,
          scrollTop: scroller.scrollTop,
        };
      }
    }
    return { page: null, ratio: null, scrollTop: scroller.scrollTop };
  });
}

/**
 * 把阅读线挪到某一页上某个高度（用户空间 y，向上为正）。`ratio` 给的是线在纸面里的相对位置
 * （0 = 页顶，1 = 页底）。直接改滚动位置，不平滑——量的是停稳之后的判定。
 */
export async function scrollLineTo(page: Page, pageNumber: number, ratio: number): Promise<void> {
  await page.evaluate(
    ({ target, at }) => {
      const scroller = document.querySelector<HTMLElement>('[data-testid="reader-scroll"]')!;
      const element = scroller.querySelector<HTMLElement>(
        `.pdf-page[data-page-number="${target}"]`,
      )!;
      const paper = element.querySelector<HTMLElement>(".page-placeholder")!;
      const scrollerBox = scroller.getBoundingClientRect();
      const paperBox = paper.getBoundingClientRect();
      const lineInPaper = at * paperBox.height;
      const lineFromScrollerTop = scrollerBox.height / 3;
      scroller.scrollTo({
        top:
          scroller.scrollTop +
          (paperBox.top + lineInPaper) -
          (scrollerBox.top + lineFromScrollerTop),
      });
    },
    { target: pageNumber, at: ratio },
  );
}

/** 阅读线的读数换算成用户空间：某一页的（页码，y）。量不出页返回 null。 */
export function lineOf(
  snapshot: Snapshot,
  reading: LineReading,
): { page: number; y: number | null } | null {
  if (reading.page === null) {
    return null;
  }
  const geometry = snapshot.blocks.find((block) => block.page === reading.page);
  if (!geometry) {
    return null;
  }
  return {
    page: reading.page,
    y: reading.ratio === null ? null : geometry.pageTop - reading.ratio * geometry.pageHeight,
  };
}

/**
 * 规则照定稿说明第 6 节独立写一遍（不调界面的函数，交叉核对用）：当前节 = 阅读线上方
 * （含压线）最近的节标题所在的节；同一页多个标题按版面阅读顺序（先左栏后右栏、同栏从上到下）
 * 取最后一个；阅读线还在全文第一个标题之前时没有当前节。
 */
export function expectedCurrent(
  snapshot: Snapshot,
  line: { page: number; y: number | null },
): string | null {
  const titles = snapshot.spans
    .filter((span) => span.titleBlock !== null)
    .map((span) => {
      const block = snapshot.blocks[span.titleBlock!]!;
      const column =
        block.pageWidth > 0 && block.left - block.pageLeft > block.pageWidth * 0.45 ? 1 : 0;
      return { key: span.key, page: block.page, top: block.top, column };
    });
  const passed = titles.filter(
    (title) =>
      title.page < line.page ||
      (title.page === line.page && (line.y === null || title.top >= line.y - 1)),
  );
  // 版面阅读顺序：页序 → 先左栏后右栏 → 同栏从上到下（用户空间 y 向上，所以上到下是 top 由大到小）。
  passed.sort((a, b) => a.page - b.page || a.column - b.column || b.top - a.top);
  return passed.length === 0 ? null : passed[passed.length - 1]!.key;
}

/** 某一节标题块在用户空间里的上沿；落不到位返回 null。 */
export function titleTopOf(snapshot: Snapshot, key: string): number | null {
  const span = snapshot.spans.find((item) => item.key === key);
  return span?.titleBlock === null || span === undefined || span.titleBlock === null
    ? null
    : (snapshot.blocks[span.titleBlock]?.top ?? null);
}

export function titlePageOf(snapshot: Snapshot, key: string): number | null {
  const span = snapshot.spans.find((item) => item.key === key);
  return span?.titleBlock === null || span === undefined || span.titleBlock === null
    ? null
    : (snapshot.blocks[span.titleBlock]?.page ?? null);
}

/** 节名：中文优先。 */
export function labelOf(snapshot: Snapshot, key: string): string {
  const span = snapshot.spans.find((item) => item.key === key);
  return span === undefined ? key : (snapshot.titleZh[key] ?? span.title);
}

/** 阅读线放到某一页上「用户空间 y」的高度（按这一页的纸面折成相对位置）。 */
export function ratioOf(snapshot: Snapshot, pageNumber: number, y: number): number | null {
  const geometry = snapshot.blocks.find((block) => block.page === pageNumber);
  return geometry ? (geometry.pageTop - y) / geometry.pageHeight : null;
}
