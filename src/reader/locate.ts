/**
 * 译文和 PDF 互相找位置（整篇翻译的左右分栏要滚动联动）。
 *
 * 整篇翻译是按段切的（后端 split_into_segments），段落只知道自己在全文里的顺序，不知道在哪一页。
 * 这里把两边接起来：
 * - 全文是各页文字拼起来的，所以每页在全文里有一段确定的范围；
 * - 每一段的原文按顺序在全文里找一遍，就得到它在全文里的偏移；
 * - 页文本里记着每个段落开头的偏移和它在页面上的位置（ParagraphAnchor：上沿、下沿、行首横坐标）。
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
   * `nearby` 是此刻正读着的那一段（没有就传 null）：给了它，就先在它所在的那一栏（那一块）里找，
   * 双栏页面上不会因为滚动了一下就窜到另一栏去。
   */
  segmentAt(position: PagePosition, nearby?: number | null): number | null;
  /** 页面元素里距顶端 offsetPx 像素的地方（按当前缩放 scale 画的）对应页面上的哪里。 */
  positionOf(page: number, offsetPx: number, scale: number): PagePosition | null;
}

/** 超长段落后端按句子重新打包过，空白可能和全文不同：靠开头这么长一截仍然找得到。 */
const PREFIX_CHARS = 24;

/** 逐段在全文里的起止：按顺序往下找；找不到就顺着上一段的位置往下估，保证只往后、不乱跳。 */
function locateSpans(fullText: string, texts: string[]): Array<{ start: number; end: number }> {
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
  const pageStart: number[] = new Array(pages.length).fill(0);
  let offset = 0;
  for (let i = 0; i < pages.length; i++) {
    const text = pages[i]?.text ?? "";
    if (text.trim() !== "") {
      pageStart[i] = offset;
      offset += text.length + 2;
    }
  }
  let nextStart = fullText.length;
  for (let i = pages.length - 1; i >= 0; i--) {
    if ((pages[i]?.text ?? "").trim() === "") {
      pageStart[i] = nextStart;
    } else {
      nextStart = pageStart[i] ?? 0;
    }
  }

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

  /** 行首相差不超过这么多（PDF 用户空间）算排在同一块里（同一栏、同一个表格、同一段绕排正文）。两栏之间至少隔着一百多，段首和列表的缩进只有几十。 */
  const BLOCK_TOLERANCE = 45;

  /** 第 segmentIndex 段开头的段落锚点在某一页里排第几个；这一段不在这一页上时 null。 */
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
   * 表格旁边绕排的正文和表格行并排。在阅读顺序里从头数到线为止，数到的是并排的另一块里的段落。
   * 所以改成顺着版面走，一块一块来（块 = 行首位置挨着的段落，也就是同一栏、同一个表格）：
   * - 从正读着的那一段所在的块开始（不知道正读着哪一段时，从这一页的第一块开始）；
   * - 块里取开头还在线上面的最后一个段落；线后面还有没开始的段落，或者它正被线穿过，就是它；
   * - 它是这一块的最后一段、又已经整个落到了线上面：这一块读完了，接着看后一块（下一栏）；
   * - 线比这一块第一段的起点还高：往前面的块里找。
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
    const startsAbove = (at: number) => (anchors[at]?.top ?? 0) >= position.top;
    const sameBlock = (at: number, left: number) =>
      Math.abs((anchors[at]?.left ?? left) - left) <= BLOCK_TOLERANCE;
    /** 从 from 起连出排在同一块里的段落，返回这一块最后一个段落的下标。 */
    const blockEnd = (from: number): number => {
      const left = anchors[from]?.left ?? 0;
      let end = from;
      while (end + 1 < anchors.length && sameBlock(end + 1, left)) {
        end += 1;
      }
      return end;
    };

    // 正读着的那一段所在的块（前后的都要：往上滚时也要在这一块里找）。
    const origin = nearby === null ? 0 : (anchorIndexOf(nearby, index) ?? 0);
    const originLeft = anchors[origin]?.left ?? 0;
    const first = (() => {
      let at = origin;
      while (at > 0 && sameBlock(at - 1, originLeft)) {
        at -= 1;
      }
      return at;
    })();
    const originEnd = blockEnd(origin);

    /** 上一个读完的块里最后一段：线落在两块之间时算它。 */
    let passed = -1;
    for (let from = first, end = originEnd; ; from = end + 1, end = blockEnd(from)) {
      let found = -1;
      for (let at = from; at <= end; at += 1) {
        if (startsAbove(at)) {
          found = at;
        }
      }
      if (found >= 0) {
        if (found < end || (anchors[found]?.bottom ?? 0) <= position.top) {
          return offsetOf(found);
        }
        passed = found;
      } else if (from === first) {
        for (let at = first - 1; at >= 0; at -= 1) {
          if (startsAbove(at)) {
            return offsetOf(at);
          }
        }
        return offsetOf(0);
      } else {
        return offsetOf(passed);
      }
      if (end + 1 >= anchors.length) {
        // 这一页的段落都读过了：停在最后一段上。
        return offsetOf(passed);
      }
    }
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
