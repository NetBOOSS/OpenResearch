/**
 * 译文和 PDF 互相找位置（整篇翻译的左右分栏要滚动联动）。
 *
 * 整篇翻译是按段切的（后端 split_into_segments），段落只知道自己在全文里的顺序，不知道在哪一页。
 * 排版保真视图（translateLayout.ts）用这里的两个函数把两边接起来：
 * - 全文是各页文字拼起来的，所以每页在全文里有一段确定的范围（pageStartOffsets）；
 * - 每一段的原文按顺序在全文里找一遍，就得到它在全文里的偏移（locateSpans）。接段之后
 *   段的原文和全文差着分隔符，逐字找不到时去空白再找（locateLoose）。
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
 * 去空白再找时只拿段开头的一截；这一截（去空白、去连字符后的字符数）至少要有这么多才算
 * 认得准；再短的只认落在段落起头上的命中（P5B2/C1）。
 */
const STRONG_CHARS = 12;
/** 短的那一截只在这一段范围里找：上一段的长度再加这么多——相邻两段本该首尾相接。 */
const SHORT_REACH_CHARS = 400;

/** 去掉空白与连字符的全文，连同每个字符在原文里的位置。 */
interface LooseIndex {
  text: string;
  /** `text[i]` 在原文里的偏移。 */
  offsets: number[];
  /** `text[i]` 是不是一个段落的第一个字符。 */
  paragraphStart: Uint8Array;
}

const BLANK = /\s/;
/** 行尾断词的连字符（半角、U+2010、U+2011）与软连字符：接段时会被去掉，两边一并忽略。 */
const JOIN_HYPHEN = /[-\u2010\u2011\u00ad]/;

function squash(text: string): string {
  let out = "";
  for (const ch of text) {
    if (!BLANK.test(ch) && !JOIN_HYPHEN.test(ch)) {
      out += ch;
    }
  }
  return out;
}

function buildLooseIndex(fullText: string): LooseIndex {
  let text = "";
  const offsets: number[] = [];
  const starts: number[] = [];
  /** 自上一个保留字符以来见到的换行数：两个就是段落之间的空行。文首算段落起头。 */
  let newlines = 2;
  for (let offset = 0; offset < fullText.length; offset += 1) {
    const ch = fullText[offset]!;
    if (ch === "\n") {
      newlines += 1;
      continue;
    }
    if (BLANK.test(ch) || JOIN_HYPHEN.test(ch)) {
      continue;
    }
    const atParagraphStart = newlines >= 2;
    newlines = 0;
    text += ch;
    offsets.push(offset);
    starts.push(atParagraphStart ? 1 : 0);
  }
  return { text, offsets, paragraphStart: Uint8Array.from(starts) };
}

/** `offsets` 里第一个不小于 `offset` 的下标。 */
function lowerBound(offsets: number[], offset: number): number {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((offsets[middle] ?? 0) < offset) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

/**
 * 去空白、去连字符之后，拿段开头的 `PREFIX_CHARS` 个字符在全文里找（P5B2/C1）。
 * 接段之后的原文和版面全文只差分隔符（空行、被去掉的断词连字符），逐字对不上，去分隔符就对上了。
 * 开头这一截够长（`STRONG_CHARS`）就认第一处命中；短的那一截（`where N r`、`and`）字面上
 * 到处都是，只认落在段落起头上的命中，而且得在上一段后面不远处。找不到返回 -1。
 */
function locateLoose(
  index: LooseIndex,
  text: string,
  cursor: number,
  previousLength: number,
): number {
  const needle = squash(text).slice(0, PREFIX_CHARS);
  if (needle.length === 0) {
    return -1;
  }
  const from = lowerBound(index.offsets, cursor);
  const to = from + previousLength + SHORT_REACH_CHARS;
  let at = index.text.indexOf(needle, from);
  while (at >= 0) {
    if (needle.length >= STRONG_CHARS) {
      return index.offsets[at]!;
    }
    if (at >= to) {
      break;
    }
    if (index.paragraphStart[at] === 1) {
      return index.offsets[at]!;
    }
    at = index.text.indexOf(needle, at + 1);
  }
  return -1;
}

/** 逐段在全文里的起止。导出给 translateLayout.ts（排版保真视图的段落对位）。 */
export function locateSpans(fullText: string, texts: string[]): LocateSpan[] {
  const spans: LocateSpan[] = [];
  /** 去空白的索引：只有逐字找不到的段用得上，遇到第一个再建。 */
  let loose: LooseIndex | null = null;
  const looseIndex = () => (loose ??= buildLooseIndex(fullText));
  let cursor = 0;
  let previousLength = 0;
  for (const text of texts) {
    let start = -1;
    if (text.length < STRONG_CHARS) {
      // 短段（`and`、`Figure 2:`）的字在全文里到处都是：先按段落起头找，别落进上一段的句子里。
      start = locateLoose(looseIndex(), text, cursor, previousLength);
    }
    if (start < 0) {
      start = fullText.indexOf(text, cursor);
    }
    if (start < 0) {
      start = fullText.indexOf(text.slice(0, PREFIX_CHARS), cursor);
    }
    if (start < 0) {
      start = locateLoose(looseIndex(), text, cursor, previousLength);
    }
    if (start < 0) {
      start = cursor;
    }
    spans.push({ start, end: start + text.length });
    previousLength = text.length;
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
