/**
 * 译文和 PDF 互相找位置（整篇翻译的左右分栏要滚动联动）。
 *
 * 整篇翻译是按段切的（后端 split_into_segments），段落只知道自己在全文里的顺序，不知道在哪一页。
 * 这里把两边接起来：
 * - 全文是各页文字拼起来的，所以每页在全文里有一段确定的范围；
 * - 每一段的原文按顺序在全文里找一遍，就得到它在全文里的偏移；
 * - 页文本里记着每个段落开头的偏移和它在页面上的纵向位置（ParagraphAnchor）。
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
  /** 页面上的这个位置落在第几段；分不出来（还没有段落）时 null。 */
  segmentAt(position: PagePosition): number | null;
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

  /** 页面位置 → 全文偏移：取这个位置上面最近的一个段落开头（第一段之前算第一段）。 */
  function positionToOffset(position: PagePosition): number | null {
    const index = position.page - 1;
    if (index < 0 || index >= pages.length) {
      return null;
    }
    const start = pageStart[index] ?? 0;
    let offsetInPage = 0;
    for (const anchor of pages[index]?.anchors ?? []) {
      // 段落按阅读顺序排，越往后越靠下：走到它下面了就停。
      if (anchor.top >= position.top) {
        offsetInPage = anchor.offset;
      } else {
        break;
      }
    }
    return start + offsetInPage;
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
    segmentAt(position) {
      const fullOffset = positionToOffset(position);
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
