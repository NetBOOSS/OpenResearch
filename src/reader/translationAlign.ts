/**
 * 句级对齐层（P5B2/C2）：译文选区 ↔ 原文子范围，纯函数、脱离 PDF 可单测。
 *
 * 一段译文与它的原文按句对齐：两边句数相同就逐句对应（每对句子内部再用两边都原样保留的
 * 拉丁词、数字、引用号、`$…$` 公式当锚点细化）；句数不同就只用这些锚点，锚点之间按字符比例。
 * 没有共同锚点的区间只有比例可依——误差在一个分句到一个句子之间，做不到逐字。
 *
 * 映射在去掉空白的坐标上进行（段落原文、文本层、译文的空白各不相同），一个选区对应
 * 「落在它映过去的区间里」的那些字；反向取同一条映射的原像，所以来回一趟落回原处。
 */

export interface TextSpan {
  start: number;
  end: number;
}

export interface AlignmentBlock {
  sourceText: string;
  translatedText: string;
}

interface Anchor {
  value: string;
  start: number;
  end: number;
}

interface AnchorPair {
  from: TextSpan;
  to: TextSpan;
}

/** 去掉空白之后的坐标：`offsets[i]` 是第 i 个非空白字符在原文里的下标。 */
interface Squashed {
  offsets: number[];
}

const SENTENCE_END = /[.!?。！？；;]+[”’」』）)\]]*/gu;
const DECIMAL = /\d/u;
/**
 * 锚点：引用号（括号里带年份，年份可以带字母后缀；括号半角、全角都认）、`$…$` / `$$…$$` / `\[..\]` 公式、
 * 连字符标识符、两个字母以上的词、数字。
 */
const ANCHORS =
  /[(（][^()（）\n]{1,100}\b\d{4}[a-z]?\b[^()（）\n]*[)）]|\$\$[\s\S]*?\$\$|\$(?:\\.|[^$\n])+\$|\\\[[\s\S]*?\\\]|\\\([^\n]*?\\\)|[\p{L}][\p{L}\p{N}]*(?:-[\p{L}\p{N}]+)+|[\p{L}]{2,}|\d+(?:[.,]\d+)*%?/gu;
/** 引用号（ANCHORS 的第一种）：比对时只认括号里面的文字。 */
const CITATION = /^[(（]([^()（）\n]*)[)）]$/u;
const COMMON_WORDS = new Set([
  "about",
  "after",
  "again",
  "also",
  "among",
  "and",
  "are",
  "because",
  "been",
  "before",
  "being",
  "between",
  "both",
  "but",
  "can",
  "could",
  "does",
  "each",
  "for",
  "from",
  "had",
  "has",
  "have",
  "into",
  "its",
  "just",
  "more",
  "most",
  "not",
  "only",
  "other",
  "our",
  "out",
  "over",
  "same",
  "some",
  "such",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "under",
  "until",
  "was",
  "were",
  "when",
  "where",
  "which",
  "while",
  "with",
  "would",
]);

/** 句子的范围：句间的空白不算在内，句末标点跟着它那一句。 */
function sentenceSpans(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  SENTENCE_END.lastIndex = 0;
  let start = 0;
  // 括号里的句点（引用号里的「et al.」、缩写）不是句末：按括号深度认，深度数到当前这个句点为止。
  let cursor = 0;
  let depth = 0;
  for (let match = SENTENCE_END.exec(text); match; match = SENTENCE_END.exec(text)) {
    for (; cursor < match.index; cursor += 1) {
      const ch = text[cursor]!;
      if (ch === "(" || ch === "（") depth += 1;
      else if (depth > 0 && (ch === ")" || ch === "）")) depth -= 1;
    }
    const end = match.index + match[0].length;
    if (
      depth > 0 ||
      (match[0].startsWith(".") &&
        DECIMAL.test(text[match.index - 1] ?? "") &&
        DECIMAL.test(text[end] ?? ""))
    ) {
      continue;
    }
    const next = text.slice(end).match(/^\s*/u)?.[0].length ?? 0;
    if (end > start) spans.push({ start, end });
    start = end + next;
    SENTENCE_END.lastIndex = start;
  }
  if (start < text.length) spans.push({ start, end: text.length });
  return spans;
}

function anchorsOf(text: string): Anchor[] {
  const anchors: Anchor[] = [];
  ANCHORS.lastIndex = 0;
  for (let match = ANCHORS.exec(text); match; match = ANCHORS.exec(text)) {
    const matched = match[0];
    // 引用号按括号里面的文字认：LLM 译文里多半包在全角括号里（「（Lewis et al., 2020）」），
    // 原文里是半角的——认括号的话两边永远对不上，学术文本里最可靠的锚点就全丢了。
    const citation = CITATION.exec(matched);
    const value = citation ? citation[1]!.replace(/\s+/gu, " ").trim() : matched;
    if (/^[\p{L}]+$/u.test(value) && COMMON_WORDS.has(value.toLowerCase())) continue;
    anchors.push({ value, start: match.index, end: match.index + matched.length });
  }
  return anchors;
}

/** 两边原样相同的锚点的最长公共子序列（各自保持原来的先后次序）。 */
function sharedAnchors(from: string, to: string): AnchorPair[] {
  const left = anchorsOf(from);
  const right = anchorsOf(to);
  if (left.length === 0 || right.length === 0) return [];
  const dp = Array.from({ length: left.length + 1 }, () => new Uint16Array(right.length + 1));
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      dp[i]![j] =
        left[i]!.value === right[j]!.value
          ? 1 + (dp[i + 1]![j + 1] ?? 0)
          : Math.max(dp[i + 1]![j] ?? 0, dp[i]![j + 1] ?? 0);
    }
  }
  const pairs: AnchorPair[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i]!.value === right[j]!.value) {
      pairs.push({ from: left[i]!, to: right[j]! });
      i += 1;
      j += 1;
    } else if ((dp[i + 1]![j] ?? 0) >= (dp[i]![j + 1] ?? 0)) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

function squashOf(text: string): Squashed {
  const offsets: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    if (!/\s/u.test(text[index]!)) {
      offsets.push(index);
    }
  }
  return { offsets };
}

/** 原文偏移 → 去空白坐标（它前面有多少个非空白字符；落在空白上就是下一个非空白字符的位置）。 */
function squashIndex(text: Squashed, offset: number): number {
  let low = 0;
  let high = text.offsets.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (text.offsets[middle]! < offset) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

/** `offset` 属于第几句：落在句界上的起点算下一句的，落在句界上的终点（不含那个字）算上一句的。 */
function sentenceAt(spans: TextSpan[], offset: number, inclusiveEnd: boolean): number {
  for (let i = 0; i < spans.length; i += 1) {
    const end = spans[i]!.end;
    if (inclusiveEnd ? offset <= end : offset < end) return i;
  }
  return spans.length - 1;
}

function interpolate(
  value: number,
  fromStart: number,
  fromEnd: number,
  toStart: number,
  toEnd: number,
): number {
  const fromWidth = fromEnd - fromStart;
  if (fromWidth <= 0) return toStart;
  return toStart + ((value - fromStart) / fromWidth) * (toEnd - toStart);
}

function mapPointLocal(
  offset: number,
  fromStart: number,
  fromEnd: number,
  toStart: number,
  toEnd: number,
  pairs: AnchorPair[],
): number {
  if (pairs.length === 0) {
    return interpolate(offset, fromStart, fromEnd, toStart, toEnd);
  }
  if (offset < pairs[0]!.from.start) {
    const first = pairs[0]!;
    return interpolate(offset, fromStart, first.from.start, toStart, first.to.start);
  }
  for (let i = 0; i < pairs.length; i += 1) {
    const pair = pairs[i]!;
    if (offset <= pair.from.end) {
      return interpolate(offset, pair.from.start, pair.from.end, pair.to.start, pair.to.end);
    }
    const next = pairs[i + 1];
    if (next && offset < next.from.start) {
      return interpolate(offset, pair.from.end, next.from.start, pair.to.end, next.to.start);
    }
  }
  const last = pairs[pairs.length - 1]!;
  return interpolate(offset, last.from.end, fromEnd, last.to.end, toEnd);
}

/**
 * `fromText` → `toText` 的逐点映射（去空白坐标）。同一对文本只按一个固定方向建（调用方把短的一方
 * 放在前头），正着映、反着映用的才是同一条映射、同一组锚点——一个范围映过去再映回来才落得回原处。
 * 句界上的点当起点算下一句的，当终点算上一句的。
 */
function pointMap(fromText: string, toText: string, from: Squashed, to: Squashed) {
  const fromSentences = sentenceSpans(fromText);
  const toSentences = sentenceSpans(toText);
  const perSentence = fromSentences.length > 0 && fromSentences.length === toSentences.length;
  const squashed = (text: Squashed, span: TextSpan): TextSpan => ({
    start: squashIndex(text, span.start),
    end: squashIndex(text, span.end),
  });
  const sentencePairs = perSentence
    ? fromSentences.map((sentence, index) =>
        sharedAnchors(
          fromText.slice(sentence.start, sentence.end),
          toText.slice(toSentences[index]!.start, toSentences[index]!.end),
        ).map((pair) => ({
          from: {
            start: squashIndex(from, sentence.start + pair.from.start),
            end: squashIndex(from, sentence.start + pair.from.end),
          },
          to: {
            start: squashIndex(to, toSentences[index]!.start + pair.to.start),
            end: squashIndex(to, toSentences[index]!.start + pair.to.end),
          },
        })),
      )
    : null;
  const whole = perSentence
    ? null
    : sharedAnchors(fromText, toText).map((pair) => ({
        from: squashed(from, pair.from),
        to: squashed(to, pair.to),
      }));
  const fromLength = from.offsets.length;
  const toLength = to.offsets.length;
  return (offset: number, asEnd: boolean): number => {
    if (offset <= 0) {
      return 0;
    }
    if (offset >= fromLength) {
      return toLength;
    }
    if (!perSentence) {
      return mapPointLocal(offset, 0, fromLength, 0, toLength, whole!);
    }
    const original = from.offsets[offset]!;
    const index = sentenceAt(fromSentences, original, asEnd);
    return mapPointLocal(
      offset,
      squashIndex(from, fromSentences[index]!.start),
      squashIndex(from, fromSentences[index]!.end),
      squashIndex(to, toSentences[index]!.start),
      squashIndex(to, toSentences[index]!.end),
      sentencePairs![index]!,
    );
  };
}

/**
 * 插值出来的位置离整数只差浮点误差时按那个整数算：3/11 × 55 的真值是 15，算出来是
 * 14.999999999999998，直接取整会少算一个字（来回一趟也就盖不回原处）。
 */
const EPSILON = 1e-9;

/** 第一个这样的偏移：把它的像当成「它前一个字的终点」看时已经过了 `target`（原像范围从这里起）。 */
function firstOverlapping(
  map: (offset: number, asEnd: boolean) => number,
  target: number,
  length: number,
): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (map(middle + 1, true) - EPSILON > target) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return low;
}

/** 最后一个「像（当起点看）还在 `target` 之前」的偏移再加一（原像范围到这里止）。 */
function endOverlapping(
  map: (offset: number, asEnd: boolean) => number,
  target: number,
  length: number,
): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = ((low + high) >> 1) + 1;
    if (map(middle - 1, false) + EPSILON < target) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
}

/**
 * 把一段文字里的 `[start, end)` 映到另一段文字里。两边句数相同就逐句对（每对句子里面再用共同的锚点
 * 细化）；句数不同就靠两边原样保留的拉丁词、数字、连字符标识符、引用号和 `$…$` 公式当锚点，
 * 锚点之间按比例。没有共同锚点的地方只有字符比例可依——准到一个分句，做不到逐字。
 * 结果的首尾不落在空白上；映射在两端不收缩时，把结果再映回来就是原来的范围。
 */
export function mapRange(fromText: string, toText: string, start: number, end: number): TextSpan {
  const from = squashOf(fromText);
  const to = squashOf(toText);
  const fromStart = squashIndex(from, Math.max(0, Math.min(fromText.length, Math.floor(start))));
  const fromEnd = Math.max(
    fromStart,
    squashIndex(from, Math.max(0, Math.min(fromText.length, Math.ceil(end)))),
  );
  if (to.offsets.length === 0) {
    return { start: 0, end: 0 };
  }
  let mappedStart: number;
  let mappedEnd: number;
  if (to.offsets.length >= from.offsets.length) {
    const map = pointMap(fromText, toText, from, to);
    mappedStart = Math.ceil(map(fromStart, false) - EPSILON);
    mappedEnd = Math.floor(map(fromEnd, true) + EPSILON);
  } else {
    const forward = pointMap(toText, fromText, to, from);
    mappedStart = firstOverlapping(forward, fromStart, to.offsets.length);
    mappedEnd = endOverlapping(forward, fromEnd, to.offsets.length);
  }
  mappedStart = Math.min(Math.max(0, mappedStart), to.offsets.length - 1);
  mappedEnd = Math.min(to.offsets.length, Math.max(mappedStart + 1, mappedEnd));
  return {
    start: to.offsets[mappedStart]!,
    end: to.offsets[mappedEnd - 1]! + 1,
  };
}

/** 跨一个或几个上屏译文块的选区 → 每一块原文里各自的范围。 */
export function mapSelectionAcrossBlocks(
  blocks: AlignmentBlock[],
  startBlock: number,
  startOffset: number,
  endBlock: number,
  endOffset: number,
): Array<TextSpan & { blockIndex: number }> {
  if (
    startBlock < 0 ||
    endBlock < startBlock ||
    endBlock >= blocks.length ||
    startBlock >= blocks.length
  ) {
    return [];
  }
  const result: Array<TextSpan & { blockIndex: number }> = [];
  for (let blockIndex = startBlock; blockIndex <= endBlock; blockIndex += 1) {
    const block = blocks[blockIndex]!;
    const from = blockIndex === startBlock ? startOffset : 0;
    const to = blockIndex === endBlock ? endOffset : block.translatedText.length;
    if (to <= from) continue;
    const mapped = mapRange(block.translatedText, block.sourceText, from, to);
    if (mapped.end > mapped.start) result.push({ blockIndex, ...mapped });
  }
  return result;
}
