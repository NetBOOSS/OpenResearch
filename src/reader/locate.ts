/**
 * 译文和 PDF 互相找位置（整篇翻译的左右分栏要滚动联动）。
 *
 * 整篇翻译是按段切的（后端 split_into_segments），段落只知道自己在全文里的顺序，不知道在哪一页。
 * 这里把两边接起来：
 * - 全文是各页文字拼起来的，所以每页在全文里有一段确定的范围；
 * - 每一段的原文按顺序在全文里找一遍，就得到它在全文里的偏移；
 * - 页文本里记着每个段落开头的偏移和它在页面上的位置（ParagraphAnchor：上沿、下沿）。
 * 于是「第几段 → 第几页的什么高度」「第几页的什么高度 → 第几段」都能算。
 *
 * 纯函数，脱离 PDF 和网络可单测。页面纵向位置用 PDF 用户空间（原点在左下，越靠上数值越大）。
 */

import type { PageBounds, PageTextIndex } from "./text";

/** 页面上的一个位置：第几页（1 起）、页面纵向的什么地方。 */
export interface PagePosition {
  page: number;
  top: number;
}

export interface Locator {
  /** 全文（各页之间空一行），与整篇翻译送出去的文本一致。 */
  fullText: string;
  /** 这一篇一共几页。 */
  pageCount: number;
  /** 第 segmentIndex 段开头在页面上的位置；没有这一段时 null。 */
  segmentPosition(segmentIndex: number): PagePosition | null;
  /**
   * 页面上的这个位置落在第几段；分不出来（还没有段落）时 null。
   * `nearby` 是此刻正读着的那一段（没有就传 null）：给了它，就从这一段出发顺着阅读顺序找，
   * 双栏页面上不会因为滚动了一下就窜到同一高度的另一栏去。
   */
  segmentAt(position: PagePosition, nearby?: number | null): number | null;
  /** 页面元素里距顶端 offsetPx 像素的地方（按当前缩放 scale 画的）对应页面上的哪里。 */
  positionOf(page: number, offsetPx: number, scale: number): PagePosition | null;
}

/** 超长段落后端按句子重新打包过，空白可能和全文不同：靠开头这么长一截仍然找得到。 */
const PREFIX_CHARS = 24;

/**
 * 逐段在全文里的起止：按顺序往下找；找不到就顺着上一段的位置往下估，保证只往后、不乱跳。
 * 导出给 translateLayout.ts（排版保真视图的段落对位）与 createLocator 共用。
 */
export function locateSpans(
  fullText: string,
  texts: string[],
): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const text of texts) {
    let start = fullText.indexOf(text, cursor);
    if (start < 0) {
      start = fullText.indexOf(text.slice(0, PREFIX_CHARS), cursor);
    }
    if (start < 0) {
      start = cursor;
    }
    spans.push({ start, end: start + text.length });
    cursor = start + 1;
  }
  return spans;
}

/**
 * 每页文本在全文里的起点。全文是各页文本按顺序「页间空一行」拼起来的，空页不占位置：
 * 空页记成后面第一篇有字的页的起点，后面都没有字的页记成全文末尾。
 * 导出给 translateLayout.ts 与 createLocator 共用（同一套算法，两边才对得上）。
 */
export function pageStartOffsets(pageTexts: string[]): number[] {
  const starts: number[] = new Array(pageTexts.length).fill(0);
  let offset = 0;
  for (let i = 0; i < pageTexts.length; i++) {
    const text = pageTexts[i] ?? "";
    if (text.trim() !== "") {
      starts[i] = offset;
      offset += text.length + 2;
    }
  }
  // 全文长度 = 最后一个有字页的起点 + 它的文本 + 一个分隔；空页都往它身上对齐。
  let nextStart = Math.max(offset - 2, 0);
  for (let i = pageTexts.length - 1; i >= 0; i--) {
    if ((pageTexts[i] ?? "").trim() === "") {
      starts[i] = nextStart;
    } else {
      nextStart = starts[i] ?? 0;
    }
  }
  return starts;
}

export function createLocator(
  pages: PageTextIndex[],
  bounds: Array<PageBounds | undefined>,
  segmentTexts: string[],
): Locator {
  const fullText = pages
    .map((page) => page.text)
    .filter((text) => text.trim() !== "")
    .join("\n\n");

  // 每一页在全文里的起点。空页在全文里不占位置：记成后面第一篇有字的页的起点，后面都没有就是全文末尾。
  const pageStart = pageStartOffsets(pages.map((page) => page.text));

  const spans = locateSpans(fullText, segmentTexts);

  /** 全文偏移 → 页面位置：先定页，再在这一页里找不晚于它的最后一个段落开头。 */
  function offsetToPosition(fullOffset: number): PagePosition | null {
    let index = -1;
    for (let i = 0; i < pages.length; i++) {
      if ((pageStart[i] ?? 0) <= fullOffset) {
        index = i;
      }
    }
    if (index < 0) {
      return null;
    }
    const page = pages[index];
    const anchors = page?.anchors ?? [];
    // 这一页没有段落（空页、整页都是图）：按页首算。
    let top = bounds[index]?.top ?? 0;
    const within = fullOffset - (pageStart[index] ?? 0);
    for (const anchor of anchors) {
      if (anchor.offset <= within) {
        top = anchor.top;
      } else {
        break;
      }
    }
    return { page: index + 1, top };
  }

  /** 第 segmentIndex 段开头的段落锚点在某一页里排第几个；这一段在这一页的前面（或者没有这一段）时 null。 */
  function anchorIndexOf(segmentIndex: number, pageIndex: number): number | null {
    const span = spans[segmentIndex];
    const anchors = pages[pageIndex]?.anchors ?? [];
    if (!span) {
      return null;
    }
    // 和 offsetToPosition 同一个算法：不晚于它的最后一个段落开头。
    const within = span.start - (pageStart[pageIndex] ?? 0);
    let found = -1;
    for (let at = 0; at < anchors.length; at += 1) {
      if ((anchors[at]?.offset ?? 0) <= within) {
        found = at;
      }
    }
    return found < 0 ? null : found;
  }

  /**
   * 页面位置 → 全文偏移：这条线上「开头还在线上面」的最后一个段落——它正被线穿过，或者刚好在线上面。
   * 线落在两段之间的空白里时算前一段（读过的那一段），和滚动跟随的惯例一致。
   *
   * 段落是按阅读顺序排的，版式却不一定是自上而下的：双栏的页面先排完左栏才排右栏，右栏开头比左栏结尾还高；
   * 表格旁边绕排的正文和表格行并排。只看高度会数到并排的另一块里去，所以要从正读着的那一段（nearby）出发，
   * 顺着阅读顺序走：
   * - 线比这一段的开头还高（往上滚了）：往回走，走到开头还在线上面的那一段；
   * - 这一段已经整个落到了线上面（读过了），下一段的开头还在线上面：走到下一段，再看；
   * - 左栏读完了、下一段是右栏的开头：右栏开头的起点自然还在线上面，就这样走进右栏，停在右栏里正被线穿过的那一段。
   */
  function positionToOffset(position: PagePosition, nearby: number | null): number | null {
    const index = position.page - 1;
    if (index < 0 || index >= pages.length) {
      return null;
    }
    const anchors = pages[index]?.anchors ?? [];
    const start = pageStart[index] ?? 0;
    if (anchors.length === 0) {
      // 这一页没有段落（整页是图）：位置落在这一页在全文里的起点上。
      return start;
    }
    const offsetOf = (at: number) => start + (anchors[at]?.offset ?? 0);
    /** 这一段的开头还在线上面：到这条线为止，它已经开始了。 */
    const started = (at: number) => (anchors[at]?.top ?? 0) >= position.top;
    /** 这一段连最后一行的下沿都到了线上面：到这条线为止，它已经读完了。 */
    const finished = (at: number) => (anchors[at]?.bottom ?? 0) > position.top;
    // 从正读着的那一段出发；不知道正读着哪一段、或者那一段在这一页的前面，就从这一页的第一段出发。
    let at = nearby === null ? 0 : (anchorIndexOf(nearby, index) ?? 0);
    while (at > 0 && !started(at)) {
      at -= 1;
    }
    while (at + 1 < anchors.length && finished(at) && started(at + 1)) {
      at += 1;
    }
    return offsetOf(at);
  }

  /** 全文偏移 → 段序号：起点不晚于它的最后一段。 */
  function offsetToSegment(fullOffset: number): number | null {
    if (spans.length === 0) {
      return null;
    }
    let low = 0;
    let high = spans.length - 1;
    let found = 0;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if ((spans[middle]?.start ?? 0) <= fullOffset) {
        found = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return found;
  }

  return {
    fullText,
    pageCount: pages.length,
    segmentPosition(segmentIndex) {
      const span = spans[segmentIndex];
      return span ? offsetToPosition(span.start) : null;
    },
    segmentAt(position, nearby = null) {
      const fullOffset = positionToOffset(position, nearby);
      return fullOffset === null ? null : offsetToSegment(fullOffset);
    },
    positionOf(page, offsetPx, scale) {
      const top = bounds[page - 1]?.top;
      if (top === undefined || !(scale > 0)) {
        return null;
      }
      return { page, top: top - offsetPx / scale };
    },
  };
}
