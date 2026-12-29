/**
 * 文字标记（三期 R4/T5）：底色（highlights 表）与文字锚备注（notes.anchor_type = 'text'）
 * 在页文本层里的落点与画法。纯 DOM，不依赖 Vue，也不依赖排版（jsdom 里也能测）。
 *
 * 偏移口径：该页文本层（pdf.js 的 .textLayer）里全部文字节点按文档顺序拼接后的字符偏移。
 * 画法是「包」：把 [start, end) 的文字各包进一个 span（底色 .hl-{色}、备注 .note-hl），
 * 备注再在选区末尾放一个零宽锚点，角标由上层按锚点的位置画到上面的备注图层里。
 * 包裹不增删文字，所以打过标记之后再算偏移，口径不变。
 *
 * 文本层每次重画（缩放）都是 pdf.js 重新生成的：上层收到「文本层画好了」就把这一页的
 * 标记重打一遍（先 clearMarks 还原成原来的文字节点）。
 */

/** 包裹元素 / 零宽锚点上的标记属性；值是 wrap（包裹）或 anchor（锚点）。 */
const MARK_ATTR = "data-text-mark";

/** 文本层里的全部文字节点（文档顺序）。 */
export function textNodesOf(root: Node): Text[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push(node as Text);
  }
  return nodes;
}

/** 页文本：文本层里全部文字节点拼接。 */
export function pageTextOf(root: Node): string {
  return textNodesOf(root)
    .map((node) => node.data)
    .join("");
}

/**
 * 页文本里 [start, end) 这一段按版面断行的样子：跨过文本层里的 <br>（pdf.js 放在行尾）时补一个换行。
 * 划选翻译要把行尾的硬换行、断词接回去，得拿这个去规整——Range.toString() 不带换行，
 * 直接拿去翻译会把行尾和下一行行首的两个词粘成一个。
 */
export function lineTextOf(root: Node, start: number, end: number): string {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  let cursor = 0;
  let out = "";
  let atLineEnd = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (node.nodeName === "BR") {
        atLineEnd = true;
      }
      continue;
    }
    const data = (node as Text).data;
    const from = Math.max(start, cursor);
    const to = Math.min(end, cursor + data.length);
    if (to > from) {
      if (atLineEnd && out !== "") {
        out += "\n";
      }
      atLineEnd = false;
      out += data.slice(from - cursor, to - cursor);
    }
    cursor += data.length;
    if (cursor >= end) {
      break;
    }
  }
  return out;
}

/** 文本层里的一个点（某个文字节点里的第几个字符）。 */
export interface TextPoint {
  node: Text;
  offset: number;
}

/**
 * DOM 点 → 页内字符偏移。`node` 是元素时，点落在它的第 offset 个子节点之前。
 * 点不在 root 里返回 null。
 */
export function offsetOfPoint(root: Node, node: Node, offset: number): number | null {
  if (!root.contains(node)) {
    return null;
  }
  // 用 Range 数它前面的文字：元素容器、跨包裹元素的情况都由浏览器按树序处理。
  const range = document.createRange();
  range.setStart(root, 0);
  range.setEnd(node, offset);
  return range.toString().length;
}

/** 页内偏移 → 文本层里的点；偏移落在两个文字节点的接缝上时算前一个的末尾。 */
export function pointOfOffset(root: Node, offset: number): TextPoint | null {
  let cursor = 0;
  for (const node of textNodesOf(root)) {
    const end = cursor + node.data.length;
    if (offset <= end) {
      return { node, offset: Math.max(0, offset - cursor) };
    }
    cursor = end;
  }
  return null;
}

/** 一段选区在页文本里的范围。 */
export interface TextRange {
  start: number;
  end: number;
  text: string;
}

/**
 * Range（选区）→ 页内偏移。选区要整个落在 root 里、方向无所谓、不能是空的；
 * 不满足返回 null。
 */
export function rangeOffsets(root: Node, range: Range): TextRange | null {
  const { startContainer, startOffset, endContainer, endOffset } = range;
  if (!root.contains(startContainer) || !root.contains(endContainer)) {
    return null;
  }
  const from = offsetOfPoint(root, startContainer, startOffset);
  const to = offsetOfPoint(root, endContainer, endOffset);
  if (from === null || to === null) {
    return null;
  }
  const start = Math.min(from, to);
  const end = Math.max(from, to);
  if (end <= start) {
    return null;
  }
  return { start, end, text: range.toString() };
}

/** 选区最后一个行框（行尾的位置）；量不出来返回 null（没排版的测试环境）。 */
export function endRectOf(range: Range): DOMRect | null {
  if (typeof range.getClientRects === "function") {
    const boxes = range.getClientRects();
    if (boxes.length > 0) {
      return boxes[boxes.length - 1];
    }
  }
  return typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
}

/** 整个选区外接的框；量不出来返回 null。 */
export function rectOf(range: Range): DOMRect | null {
  return typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
}

/**
 * 存下来的偏移对不对得上当前的文本层；对不上就拿引文兜底。
 * 返回 null = 这条标记在当前文本层里找不到落点（不画）。
 *
 * 引文按原样对（首尾的空白也是选区的一部分）；原样对不上再按文字找——同一句话在页里
 * 出现好几次时取离存下来的偏移最近的那一处；再忽略空白连写的差异找一次；最后两边都去掉
 * 全部空白与连字符再对一次（R7/F3，见 skeletonMatch：拼行的段落原文对 pdf.js 片段的拼接）。
 * 每一步取到的落点都离存下来的偏移最近。
 */
export function resolveMarkOffsets(
  pageText: string,
  start: number,
  end: number,
  quote: string,
): TextRange | null {
  const rangeAt = (from: number, to: number): TextRange | null =>
    from >= 0 && to > from && to <= pageText.length
      ? { start: from, end: to, text: pageText.slice(from, to) }
      : null;
  // 没有引文（或引文只有空白）：只认偏移。
  if (quote.trim() === "") {
    return rangeAt(start, end);
  }
  if (pageText.slice(start, end) === quote) {
    return { start, end, text: quote };
  }
  const found = nearestTo(start, (from) => pageText.indexOf(quote, from));
  if (found >= 0) {
    return rangeAt(found, found + quote.length);
  }
  // 空白不一样（pdf.js 版本换了、换行处多了空格）：引文里的每一段文字之间允许任意空白。
  const pattern = quote
    .split(/\s+/)
    .filter((part) => part !== "")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  if (pattern === "") {
    return null;
  }
  const loose = new RegExp(pattern, "g");
  const index = nearestTo(start, (from) => {
    loose.lastIndex = from;
    return loose.exec(pageText)?.index ?? -1;
  });
  if (index < 0) {
    return skeletonMatch(pageText, quote, start);
  }
  const matchedAt = index;
  loose.lastIndex = matchedAt;
  const matched = loose.exec(pageText)?.[0] ?? "";
  return rangeAt(matchedAt, matchedAt + matched.length);
}

/** 对骨架时不算的字符：全部空白、软连字符、各种连字符（- ‐ ‑ ‒ – —）。 */
function isFiller(ch: string): boolean {
  return /\s/.test(ch) || ch === "\u00ad" || /\p{Pd}/u.test(ch);
}

/** 一段文字去掉空白与连字符之后的骨架，以及骨架里每个字在原文里的下标。 */
interface Skeleton {
  text: string;
  offsets: number[];
}

function skeletonOf(text: string): Skeleton {
  let compact = "";
  const offsets: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    if (isFiller(ch)) {
      continue;
    }
    compact += ch;
    offsets.push(index);
  }
  return { text: compact, offsets };
}

/** 上一份页文本的骨架：同一页的文本会连着对好多条引文（每个译文块、每条底色各对一次）。 */
let lastPageSkeleton: { source: string; skeleton: Skeleton } | null = null;

function pageSkeletonOf(pageText: string): Skeleton {
  if (lastPageSkeleton?.source === pageText) {
    return lastPageSkeleton.skeleton;
  }
  const skeleton = skeletonOf(pageText);
  lastPageSkeleton = { source: pageText, skeleton };
  return skeleton;
}

/**
 * 最后的兜底（R7/F3）：引文与页文本都去掉全部空白和连字符再对，取离 `near` 最近的一处。
 *
 * 段落原文是拼行之后的文字（行与行之间补了空格，行尾的断词连字符去掉了），文本层却是 pdf.js
 * 片段的原样拼接：行尾没有空格的行和下一行是粘在一起的（"…retain" + "every…" → "retainevery"），
 * 行尾的断词连字符也还在（"evi-" + "dence"）。上面的宽松匹配要求引文里的空白对上页文本里
 * 至少一个空白，这种行永远对不上——owner 的 Grounding 论文第 2 页十个译文块有九个锚不到原文，
 * 译文侧右键就只剩「问 AI / 复制」。
 *
 * 落点仍然报页文本的原偏移；被去掉的首尾空白与连字符不算在落点里。骨架太短（不到 4 个字）
 * 的引文到处都能对上（"ab" 能对上 "table"），宁可认对不上。
 */
function skeletonMatch(pageText: string, quote: string, near: number): TextRange | null {
  const needle = skeletonOf(quote).text;
  if (needle.length < 4) {
    return null;
  }
  const { text, offsets } = pageSkeletonOf(pageText);
  const target = near > 0 ? skeletonOf(pageText.slice(0, near)).text.length : 0;
  const at = nearestTo(target, (from) => text.indexOf(needle, from));
  if (at < 0) {
    return null;
  }
  const first = offsets[at]!;
  const last = offsets[at + needle.length - 1]!;
  return { start: first, end: last + 1, text: pageText.slice(first, last + 1) };
}

/** 互相折算的一对：`quote` 已经对上页文本里的 `at`，两边的骨架逐字相同。 */
interface AlignedSkeletons {
  page: Skeleton;
  quote: Skeleton;
}

/**
 * 页文本里 `at` 那一段与 `quote` 的骨架。`quote` 是拼行后的段落原文、`at` 是它在文本层里的落点时，
 * 两者只差空白与连字符（见 [`skeletonMatch`]），骨架逐字相同；对不上返回 null。
 */
function alignedSkeletons(pageText: string, at: TextRange, quote: string): AlignedSkeletons | null {
  const page = skeletonOf(pageText.slice(at.start, at.end));
  const target = skeletonOf(quote);
  return page.text === target.text ? { page, quote: target } : null;
}

/** 骨架里落在 `[from, to)` 里的那一段：第一个与最后一个算字的字的骨架下标；一个都没有返回 null。 */
function skeletonSpan(skeleton: Skeleton, from: number, to: number): [number, number] | null {
  const first = skeleton.offsets.findIndex((offset) => offset >= from);
  let last = -1;
  for (let index = skeleton.offsets.length - 1; index >= 0; index -= 1) {
    if (skeleton.offsets[index]! < to) {
      last = index;
      break;
    }
  }
  return first < 0 || last < first ? null : [first, last];
}

/**
 * 页文本里的一截 `[from, to)` 在 `quote` 里的偏移（P5B2/C2）。`quote` 是已经对上 `at` 的那段文字
 * （段落原文拼行后的样子）；两者只差空白与连字符（拼行补的空格、去掉的断词连字符），按骨架
 * （去掉这些之后的文字，见 [`skeletonMatch`]）逐字对：这一截里第一个算字的字是 quote 的第几个字、
 * 最后一个算字的字到哪。按比例折算在长短不一时会差出一两个字，来回一趟就盖不回原处。
 * 骨架对不上、或这一截里没有算字的字时返回 null（调用方退回按比例折算）。
 */
export function offsetsIntoQuote(
  pageText: string,
  at: TextRange,
  quote: string,
  from: number,
  to: number,
): TextRange | null {
  const aligned = alignedSkeletons(pageText, at, quote);
  const span = aligned
    ? skeletonSpan(
        aligned.page,
        Math.max(at.start, Math.min(at.end, from)) - at.start,
        Math.max(at.start, Math.min(at.end, to)) - at.start,
      )
    : null;
  if (!aligned || !span) {
    return null;
  }
  const start = aligned.quote.offsets[span[0]]!;
  const end = aligned.quote.offsets[span[1]]! + 1;
  return { start, end, text: quote.slice(start, end) };
}

/**
 * [`offsetsIntoQuote`] 的反向：`quote` 里的一截 `[from, to)` 在页文本里的范围（P5B2/C2）。
 * 落点报页文本的原偏移；首尾落在空白 / 连字符上时挪到里面第一个算字的字（骨架对不上、
 * 或这一截里没有算字的字返回 null）。
 */
export function quoteRangeIntoPage(
  pageText: string,
  at: TextRange,
  quote: string,
  from: number,
  to: number,
): TextRange | null {
  const aligned = alignedSkeletons(pageText, at, quote);
  const span = aligned ? skeletonSpan(aligned.quote, from, to) : null;
  if (!aligned || !span) {
    return null;
  }
  const start = at.start + aligned.page.offsets[span[0]]!;
  const end = at.start + aligned.page.offsets[span[1]]! + 1;
  return { start, end, text: pageText.slice(start, end) };
}

/** 从 `from` 起反复调用 `find`，返回离 `target` 最近的一处位置（找不到返回 -1）。 */
function nearestTo(target: number, find: (from: number) => number): number {
  let best = -1;
  for (let from = 0; ;) {
    const at = find(from);
    if (at < 0) {
      return best;
    }
    if (best < 0 || Math.abs(at - target) < Math.abs(best - target)) {
      best = at;
    }
    from = at + 1;
  }
}

/** 清掉这一页文本层上的全部标记：锚点删掉，包裹还原成文字节点（相邻的合并回去）。 */
export function clearMarks(root: ParentNode): void {
  for (const anchor of Array.from(root.querySelectorAll(`[${MARK_ATTR}="anchor"]`))) {
    anchor.remove();
  }
  // 文档顺序：外层的先还原，里层的随后也就成了外层。
  for (const wrap of Array.from(root.querySelectorAll(`[${MARK_ATTR}="wrap"]`))) {
    const parent = wrap.parentNode;
    if (!parent) {
      continue;
    }
    wrap.replaceWith(...Array.from(wrap.childNodes));
    if (parent.nodeType === Node.ELEMENT_NODE) {
      parent.normalize();
    }
  }
}

/** 画标记时顺手挂在包裹元素上的数据（data-* 属性，键用 camelCase）。 */
export type MarkData = Record<string, string>;

/**
 * 给 [start, end) 的文字包上一层。跨几个文字节点就各包一段（返回值按文档顺序）。
 * 范围是空的、或落到文本层外面时返回空数组。`tag` 默认是 span（底色 / 备注）；
 * 文档内搜索的命中用 mark。
 */
export function wrapRange(
  root: Node,
  start: number,
  end: number,
  className: string,
  data: MarkData = {},
  tag: string = "span",
): HTMLElement[] {
  const wraps: HTMLElement[] = [];
  if (!(end > start)) {
    return wraps;
  }
  let cursor = 0;
  for (const node of textNodesOf(root)) {
    const nodeStart = cursor;
    const nodeEnd = cursor + node.data.length;
    cursor = nodeEnd;
    const from = Math.max(start, nodeStart);
    const to = Math.min(end, nodeEnd);
    if (from >= to) {
      continue;
    }
    let middle = node;
    if (from > nodeStart) {
      middle = node.splitText(from - nodeStart);
    }
    if (to < nodeEnd) {
      middle.splitText(to - from);
    }
    const wrap = document.createElement(tag);
    wrap.className = className;
    wrap.setAttribute(MARK_ATTR, "wrap");
    for (const [key, value] of Object.entries(data)) {
      wrap.dataset[key] = value;
    }
    middle.parentNode?.insertBefore(wrap, middle);
    wrap.appendChild(middle);
    wraps.push(wrap);
  }
  return wraps;
}

/**
 * 在 `after` 的后面放一个零宽锚点（备注的行尾角标位置：选区最后一行的行尾）。
 * 不占宽度，所以不会挤动 pdf.js 文本层里的文字。
 */
export function placeAnchor(after: Node, data: MarkData = {}): HTMLElement {
  const anchor = document.createElement("span");
  anchor.className = "note-flag-anchor";
  anchor.setAttribute(MARK_ATTR, "anchor");
  for (const [key, value] of Object.entries(data)) {
    anchor.dataset[key] = value;
  }
  after.parentNode?.insertBefore(anchor, after.nextSibling);
  return anchor;
}

/**
 * 锚点的位置（视口坐标）：选区最后一行的行尾。零宽的行内元素有的引擎量不出高度，
 * 那就退回量它前面那段包裹文字的最后一个行框。
 */
export function anchorRect(anchor: Element): DOMRect | null {
  const own = anchor.getBoundingClientRect();
  if (own.height > 0 || own.width > 0) {
    return own;
  }
  const previous = anchor.previousSibling;
  if (previous?.nodeType === Node.ELEMENT_NODE && typeof Range !== "undefined") {
    const range = document.createRange();
    range.selectNodeContents(previous);
    if (typeof range.getClientRects === "function") {
      const rects = range.getClientRects();
      if (rects.length > 0) {
        return rects[rects.length - 1];
      }
    }
  }
  return own;
}
