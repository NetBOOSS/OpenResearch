/**
 * 译文和 PDF 互相找位置（整篇翻译的左右分栏要滚动联动）。
 *
 * 整篇翻译是按段切的（后端 split_into_segments），段落只知道自己在全文里的顺序，不知道在哪一页。
 * 排版保真视图（translateLayout.ts）用这里的两个函数把两边接起来：
 * - 全文是各页文字拼起来的，所以每页在全文里有一段确定的范围（pageStartOffsets）；
 * - 每一段的原文按顺序在全文里找一遍，就得到它在全文里的偏移（locateSpans）。
 *
 * 纯函数，脱离 PDF 与网络可单测。
 */

/** 每一段的原文在全文里的起止：按顺序往下找；找不到就顺着上一段的位置往下估，保证只往后、不乱跳。 */
export interface LocateSpan {
  start: number;
  end: number;
}

/** 超长段落后端按句子重新打包过，空白可能和全文不同：靠开头这么长一截仍然找得到。 */
const PREFIX_CHARS = 24;

/**
 * 逐段在全文里的起止。导出给 translateLayout.ts（排版保真视图的段落对位）。
 */
export function locateSpans(fullText: string, texts: string[]): LocateSpan[] {
  const spans: LocateSpan[] = [];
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
 * 导出给 translateLayout.ts（同一套算法，两边才对得上）。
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
