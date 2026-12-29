/**
 * 知识跳转的落点：在页面上找一段原文、找它所在的段落（五期第 3 批 E 线，P5B3/E2 的
 * 纯函数部分）。滚动、画框在阅读器（PdfReader 的 landKnowledgeJump）。
 *
 * 「脉络」点节名、「知识」标签 / 3D 全屏点「跳出处」、科研大脑详情的来源行，落到正文
 * 只承诺到段：先在那一页的文本层里找原文（现成的 resolveMarkOffsets，认得换行与
 * 断词的差异），找到就把命中滚到视口中间、闪一下，再把包含命中的原文段落框出来
 * （段落矩形取自排版保真的版面）；文本层里找不到的，退回按缓存页文本的段落锚点定位。
 */
import { resolveMarkOffsets, type TextRange } from "./textMarks";
import type { PageTextIndex, ParagraphAnchor } from "./text";
import type { LayoutBlock, PageLayout } from "./translateLayout";

/** 对骨架时不算的字符：全部空白、软连字符、各种连字符（- ‐ ‑ ‒ – —）。 */
function isFiller(ch: string): boolean {
  return /\s/.test(ch) || ch === "\u00ad" || /\p{Pd}/u.test(ch);
}

/**
 * 一段文字去掉空白与连字符之后的骨架（小写），以及骨架里每个字在原文里的下标。
 * 文本层是 pdf.js 片段的原样拼接：行尾没有空格的行和下一行粘在一起（"retainevery"），
 * 行尾的断词连字符也还在（"evi-" + "dence"）；缓存页文本是拼行之后的文字。两边对不上
 * 空白时只能比骨架。
 */
function skeletonOf(text: string): { text: string; offsets: number[] } {
  let compact = "";
  const offsets: number[] = [];
  const lower = text.toLowerCase();
  for (let index = 0; index < lower.length; index += 1) {
    if (isFiller(lower[index]!)) {
      continue;
    }
    compact += lower[index];
    offsets.push(index);
  }
  return { text: compact, offsets };
}

/** 按骨架在 text 里找 needle（都忽略大小写、空白与连字符）；返回 text 里的原偏移。 */
function skeletonIndexOf(text: string, needle: string): { start: number; end: number } | null {
  const target = skeletonOf(needle).text;
  // 骨架太短的引文到处都能对上（"ab" 能对上 "table"），宁可不认。
  if (target.length < 4) {
    return null;
  }
  const { text: source, offsets } = skeletonOf(text);
  const at = source.indexOf(target);
  if (at < 0) {
    return null;
  }
  const first = offsets[at]!;
  const last = offsets[at + target.length - 1]!;
  return { start: first, end: last + 1 };
}

/**
 * 在一页的文本层文字里找 `needle`（实体原名、节标题）。先走现成的 resolveMarkOffsets
 * （原样 → 空白宽松 → 骨架，都区分大小写），再退到不分大小写的骨架对法：库里的实体
 * 名与原文的拼法只是大小写不同时也找得到。找不到返回 null。
 */
export function findTextInLayer(pageText: string, needle: string): TextRange | null {
  const quote = needle.trim();
  if (quote === "") {
    return null;
  }
  const exact = resolveMarkOffsets(pageText, 0, 0, quote);
  if (exact) {
    return exact;
  }
  const hit = skeletonIndexOf(pageText, quote);
  return hit ? { start: hit.start, end: hit.end, text: pageText.slice(hit.start, hit.end) } : null;
}

/** 缓存页文本里的一个段落连同它的锚点（页面上的纵向位置，PDF 用户空间）。 */
export interface PageParagraph {
  text: string;
  anchor: ParagraphAnchor;
}

/**
 * 在缓存页文本里找包含 `needle` 的段落（不分大小写；空白与连字符对不上就比骨架）。
 * 页文本的段落以空行分隔、锚点记着每段开头的偏移：命中落在哪个锚点之后就是哪一段。
 */
export function paragraphInPageText(page: PageTextIndex, needle: string): PageParagraph | null {
  const quote = needle.trim().toLowerCase();
  if (quote === "") {
    return null;
  }
  const lower = page.text.toLowerCase();
  let start = lower.indexOf(quote);
  if (start < 0) {
    start = skeletonIndexOf(lower, quote)?.start ?? -1;
  }
  if (start < 0) {
    return null;
  }
  const index = page.anchors.findIndex(
    (anchor, at) =>
      start >= anchor.offset &&
      (at + 1 >= page.anchors.length || start < page.anchors[at + 1]!.offset),
  );
  if (index < 0) {
    return null;
  }
  const anchor = page.anchors[index]!;
  // 每段后面跟一个空行分隔（与 text.ts 的 paragraphOffsets 同一套累加）。
  const next = page.anchors[index + 1]?.offset;
  const end = Math.min(next === undefined ? page.text.length : next - 2, page.text.length);
  return { text: page.text.slice(anchor.offset, end), anchor };
}

/**
 * 版面里原文包含 `text` 的块（按骨架比，不看空白与连字符；大小写不敏感）。可能不止
 * 一个——同一个实体名在一页的几个段落里都出现——调用方按离命中的远近挑。
 */
export function blocksForText(layout: PageLayout | undefined, text: string): LayoutBlock[] {
  const needle = skeletonOf(text).text;
  if (!layout || needle.length < 4) {
    return [];
  }
  return layout.blocks.filter((block) => skeletonOf(block.sourceText).text.includes(needle));
}

/**
 * 块的矩形（PDF 用户空间，y 向上）换算成页内的像素位置：原点取页面范围
 * （layout 的 pageLeft / pageTop），与 TranslatedPageLayer 画译文块是同一个换算。
 */
export function blockRectPx(
  layout: PageLayout,
  block: LayoutBlock,
  scale: number,
): { left: number; top: number; width: number; height: number } {
  return {
    left: (block.rect.left - layout.pageLeft) * scale,
    top: (layout.pageTop - block.rect.top) * scale,
    width: (block.rect.right - block.rect.left) * scale,
    height: (block.rect.top - block.rect.bottom) * scale,
  };
}
