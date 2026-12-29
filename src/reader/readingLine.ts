/**
 * 当前节的判定（五期 E-2，P5E2/F4）：阅读线落在哪，线上方最近的节标题是谁。
 *
 * 定稿说明第 6 节：阅读线 = 视口顶部往下三分之一处的横线；当前节 = 阅读线上方（含压线）最近的
 * 节标题所在的节；同一页里有多个标题，按版面阅读顺序（先左栏后右栏，同栏从上到下）取最后一个；
 * 视口还在全文第一个标题之前时，不高亮任何节。
 *
 * 这里全是纯函数：输入是各节标题在版面上的位置（节范围落到版面块上之后拿得到，见 sectionMap）
 * 和阅读线的位置；阅读器把屏幕上的位置换算进来（readingLineAt）。表驱动测试在
 * __tests__/readingLine.test.ts。
 */

import type { DocBlock, SectionSpan } from "./sectionMap";
// ── 当前节的判定（阅读线，P5E2/F4）────────────────────────────────

/** 一个节标题在版面上的位置：页、上沿（用户空间，越大越靠上）、左栏 / 右栏。 */
export interface SectionStart {
  key: string;
  page: number;
  top: number;
  /** 0 = 左栏（或通栏），1 = 右栏。 */
  column: 0 | 1;
}

/** 阅读线的位置：落在哪一页、那一页的哪个高度（用户空间，y 向上）。 */
export interface ReadingLine {
  page: number;
  /** y = null 表示线在上一页的下沿之外（页间空隙里）：那一页上的标题都算在线上方。 */
  y: number | null;
}

/**
 * 各节标题的位置：标题所在的块的上沿；左右栏按块左缘在页面宽度的哪一半判
 * （左缘过了 45% 算右栏；通栏的标题左缘在页面左缘，算左栏）。
 * 并到别的节起点上的节、文首并进来的第一节，标题自己落在哪个块上还是各算各的。
 */
export function sectionStartsOf(spans: SectionSpan[], blocks: DocBlock[]): SectionStart[] {
  const starts: SectionStart[] = [];
  for (const span of spans) {
    const block = span.titleBlock === null ? undefined : blocks[span.titleBlock];
    if (!block) {
      continue;
    }
    const column: 0 | 1 =
      block.pageWidth > 0 && block.box.left - block.pageLeft > block.pageWidth * 0.45 ? 1 : 0;
    starts.push({ key: span.key, page: block.page, top: block.box.top, column });
  }
  return starts;
}

/** 版面阅读顺序：页序 → 先左栏后右栏 → 同栏从上到下。 */
function orderOf(start: Pick<SectionStart, "page" | "column" | "top">): number[] {
  return [start.page, start.column, -start.top];
}

function laterThan(
  a: Pick<SectionStart, "page" | "column" | "top">,
  b: Pick<SectionStart, "page" | "column" | "top">,
): boolean {
  const left = orderOf(a);
  const right = orderOf(b);
  for (let i = 0; i < left.length; i += 1) {
    if (left[i]! !== right[i]!) {
      return left[i]! > right[i]!;
    }
  }
  return false;
}

/** 容差（用户空间）：标题上沿与阅读线相差不到这一点也算压线。 */
const ON_LINE_TOLERANCE = 1;

/** 屏幕上的一页（阅读器从页盒上量出来的）：判阅读线落在哪一页、哪个高度用。 */
export interface PageProbe {
  page: number;
  /** 页盒在屏幕上的上沿、下沿（px，与 lineY 同一个坐标系）。 */
  top: number;
  bottom: number;
  /** 纸面（PDF 页本体）在屏幕上的上沿与宽度（px）；页盒比纸面大时两者不同。 */
  paperTop: number;
  paperWidth: number;
  /** 纸面在用户空间里的宽度与上沿（DocBlock 的 pageWidth、pageTop）。 */
  pageWidth: number;
  pageTop: number;
}

/**
 * 阅读线（屏幕上的 y = lineY）落在哪一页、那一页的哪个高度（用户空间，y 向上）。
 * 线落在页间空隙里：算它上面那一页、y 为 null（那一页的标题都算在线上方）；线还在
 * 第一页的顶边之上返回 null。
 */
export function readingLineAt(pages: readonly PageProbe[], lineY: number): ReadingLine | null {
  let above: PageProbe | null = null;
  for (const probe of pages) {
    if (probe.bottom <= lineY && (above === null || probe.bottom > above.bottom)) {
      above = probe;
    }
    if (probe.top <= lineY && lineY < probe.bottom) {
      if (probe.pageWidth <= 0 || probe.paperWidth <= 0) {
        return { page: probe.page, y: null };
      }
      const scale = probe.paperWidth / probe.pageWidth;
      return { page: probe.page, y: probe.pageTop - (lineY - probe.paperTop) / scale };
    }
  }
  return above ? { page: above.page, y: null } : null;
}

/**
 * 当前节：阅读线上方（含压线）最近的节标题所在的节。同一页上有多个标题时按版面阅读顺序
 * （先左栏后右栏，同栏从上到下）取最后一个。阅读线还在全文第一个标题之前时返回 null。
 */
export function currentSectionAt(starts: SectionStart[], line: ReadingLine): string | null {
  let best: SectionStart | null = null;
  for (const start of starts) {
    const above =
      start.page < line.page ||
      (start.page === line.page && (line.y === null || start.top >= line.y - ON_LINE_TOLERANCE));
    if (above && (best === null || laterThan(start, best))) {
      best = start;
    }
  }
  return best?.key ?? null;
}
