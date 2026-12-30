/**
 * 知识跳转的落点：在页面上找一段原文、找它所在的段落（五期第 3 批 E 线，P5B3/E2 的
 * 纯函数部分）。滚动、画框在阅读器（PdfReader 的 landKnowledgeJump）。
 *
 * 「脉络」点节名 / 要点、「知识」标签 / 3D 全屏点「跳出处」、科研大脑详情的来源行，落到正文
 * 只承诺到段：先在那一页的文本层里找原文（现成的 resolveMarkOffsets，认得换行与
 * 断词的差异），找到就把命中滚到视口中间、闪一下，再把包含命中的原文段落框出来
 * （段落矩形取自排版保真的版面）；文本层里找不到的，退回按缓存页文本的段落锚点定位。
 * 要点 / 数据 / 结果的原文只是来源段的段头：盖不住整段时只画框（见 landingTierOf）。
 */
import { pageTextOf, pointOfOffset, rectOf, resolveMarkOffsets, type TextRange } from "./textMarks";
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

// ── 落点的三档与几何（五期 UX2/A：底色定位修复）─────────────────────────────
//
// 点了脉络条目之后正文上留下的那套东西：蓝框框住命中文字块（2–3px 内边距）、底色只染条目
// 指向的句子 / 范围（跨行一行一矩形、multiply）。落点分三档：
// - hit：文本层里找到了命中——蓝框 + 底色；
// - paragraph：文本层里没有、缓存页文本里认出了它所在的段——只画蓝框，标「定位到段」；
// - page：只知道页（没给文字、或这一页上哪里都找不到）——框页首块，标「定位到页」；
// 三档都对不上（这一页没有版面块）才是「未找到出处」，什么都不画。
// 这里只有纯函数：不碰 DOM 的那几段给阅读器和单测共用，碰 DOM 的只做量尺。

export type LandingTier = "hit" | "paragraph" | "page";

/** 一次落地要画的东西（与像素无关：偏移和原文，每次按当前文本层重新量）。 */
export interface LandingState {
  tier: LandingTier;
  page: number;
  /** hit：命中在文本层文字里的起止偏移（end 不含）；另两档是 0。 */
  start: number;
  end: number;
  /** 拿去版面里找块、也拿去当前文本层里重新对位的原文；page 档是空串（框页首块）。 */
  text: string;
}

/** 页内像素矩形（原点 = 页盒左上角，与版面块换算出来的同一套坐标）。 */
export interface PxRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 蓝框的内边距（框的内缘离文字块这么远）；线宽另算在样式里。 */
export const LANDING_FRAME_PAD = 3;
/** 蓝框的线宽（与样式里 .kg-frame 的 border 一致）：版面里对不上块、拿底色外接框当框时要多放这么多。 */
export const LANDING_FRAME_BORDER = 2;

/**
 * 段的定位头是否盖住了整个段（版面里包含它的那些块里有没有一块被它盖住）。只盖住段头
 * 时底色会指到别的句子上（v0.4.5 验收第 3 条：要点的锚是段的第一两行，染上去像是落在了
 * 段头那句上）——调用方据此只画蓝框。版面里对不上块（版面没建出来、或块的原文与文本层
 * 有出入）判不了，当作盖住了：照旧当命中，总比什么都不画强。
 */
function hitCoversBlock(layout: PageLayout | undefined, hitText: string): boolean {
  const hit = skeletonOf(hitText).text;
  if (!layout || hit.length < 4) {
    return true;
  }
  const blocks = blocksForText(layout, hitText);
  if (blocks.length === 0) {
    return true;
  }
  // 段头最多 70 个字、不截半个词：块比它长出这么一截（一成再加几个字）就认它只是段头。
  return blocks.some((block) => skeletonOf(block.sourceText).text.length <= hit.length * 1.1 + 8);
}

/**
 * 这一次跳转落在哪一档：文本层里有命中是 hit；没有就看缓存页文本里有没有包含它的段
 * （段还得在版面里找得到块，找不到也算只有页）；再没有就只剩页（这一页得有版面块）；
 * 都没有返回 null（不画，提示未找到出处）。
 *
 * `scope` 给了 "paragraph"：原文是段的定位头而不是要染的那一句，命中只盖住段头时不算 hit，
 * 退到 paragraph（只画蓝框、标「定位到段」）。
 */
export function landingTierOf(
  page: number,
  needle: string,
  layerText: string | null,
  pageText: PageTextIndex | null,
  layout: PageLayout | undefined,
  scope?: "paragraph",
): LandingState | null {
  const quote = needle.trim();
  if (quote !== "" && layerText !== null) {
    const hit = findTextInLayer(layerText, quote);
    if (hit) {
      if (scope === "paragraph" && !hitCoversBlock(layout, hit.text)) {
        return { tier: "paragraph", page, start: 0, end: 0, text: hit.text };
      }
      return { tier: "hit", page, start: hit.start, end: hit.end, text: hit.text };
    }
  }
  if (quote !== "" && pageText && layout) {
    const paragraph = paragraphInPageText(pageText, quote);
    if (paragraph && blocksForText(layout, paragraph.text).length > 0) {
      return { tier: "paragraph", page, start: 0, end: 0, text: paragraph.text };
    }
  }
  if (layout && layout.blocks.length > 0) {
    return { tier: "page", page, start: 0, end: 0, text: "" };
  }
  return null;
}

/** 各档的标签：hit 不标（框和底色已经说明落在哪），另两档如实写出只定位到哪。 */
export function landingTagOf(tier: LandingTier): string {
  switch (tier) {
    case "paragraph":
      return "定位到段";
    case "page":
      return "定位到页";
    default:
      return "";
  }
}

/** 矩形向外放这么多（四边一样）。 */
export function outsetRect(rect: PxRect, by: number): PxRect {
  return {
    left: rect.left - by,
    top: rect.top - by,
    width: rect.width + by * 2,
    height: rect.height + by * 2,
  };
}

/** 几个矩形的外接框；空数组返回 null。 */
export function unionRects(rects: readonly PxRect[]): PxRect | null {
  if (rects.length === 0) {
    return null;
  }
  const left = Math.min(...rects.map((rect) => rect.left));
  const top = Math.min(...rects.map((rect) => rect.top));
  const right = Math.max(...rects.map((rect) => rect.left + rect.width));
  const bottom = Math.max(...rects.map((rect) => rect.top + rect.height));
  return { left, top, width: right - left, height: bottom - top };
}

/**
 * 一段选区的行矩形（页内像素）：Range 量出来的每个行框换算到页盒坐标，同一行上的几段
 * （pdf.js 把一行切成几个片段，Range 就给几个框）并成一个——「跨行一行一矩形」。
 * 竖向重叠过半的算同一行（上下标、行内公式的框比正文矮，顶也不齐）。
 */
export function mergeLineRects(rects: readonly DOMRect[], base: DOMRect): PxRect[] {
  const boxes = rects
    .filter((rect) => rect.width > 0 && rect.height > 0)
    .map((rect) => ({
      left: rect.left - base.left,
      top: rect.top - base.top,
      width: rect.width,
      height: rect.height,
    }))
    .sort((a, b) => a.top - b.top || a.left - b.left);
  const lines: PxRect[] = [];
  for (const box of boxes) {
    const line = lines.find((item) => {
      const overlap =
        Math.min(item.top + item.height, box.top + box.height) - Math.max(item.top, box.top);
      return overlap >= Math.min(item.height, box.height) * 0.5;
    });
    if (!line) {
      lines.push({ ...box });
      continue;
    }
    const right = Math.max(line.left + line.width, box.left + box.width);
    const bottom = Math.max(line.top + line.height, box.top + box.height);
    line.left = Math.min(line.left, box.left);
    line.top = Math.min(line.top, box.top);
    line.width = right - line.left;
    line.height = bottom - line.top;
  }
  return lines;
}

/**
 * 命中范围此刻在文本层里占的行矩形：按当前文本层重新对位（存下来的偏移先拿原文兜底再对
 * 一次，与底色标记同一套对法），Range 的行框换算到页盒。量不出（没排版的测试环境、
 * 文本层里对不上）返回空数组。
 */
export function hitLineRects(layer: HTMLElement, state: LandingState, page: HTMLElement): PxRect[] {
  const resolved = resolveMarkOffsets(pageTextOf(layer), state.start, state.end, state.text);
  if (!resolved) {
    return [];
  }
  const start = pointOfOffset(layer, resolved.start);
  const end = pointOfOffset(layer, resolved.end);
  if (!start || !end) {
    return [];
  }
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  // 原点取页盒（.page-placeholder）：落点那一层就画在它里面（.pdf-page 比页盒宽，差的一半是居中的留白）。
  const base = (
    (page.querySelector(".page-placeholder") as HTMLElement | null) ?? page
  ).getBoundingClientRect();
  if (typeof range.getClientRects === "function") {
    const rects = Array.from(range.getClientRects());
    if (rects.length > 0) {
      return mergeLineRects(rects, base);
    }
  }
  const whole = rectOf(range);
  return whole ? mergeLineRects([whole], base) : [];
}

/**
 * 蓝框的盒子（页内像素，box-sizing: border-box）：版面块的矩形按当前渲染比例换算，再把
 * `enclose`（命中那几行的外接框——文本层量出来的字比版面块的几何宽出两三像素时也不伸出框）
 * 并进来，四周放出内边距 + 线宽：框的内缘离文字 LANDING_FRAME_PAD，线 2px 画在外面。
 * 比例量页盒的实际宽度（适宽之后也是对的）；量不出就按阅读器给的 effectiveScale。
 */
export function frameBoxOf(
  layout: PageLayout | undefined,
  block: LayoutBlock | undefined,
  page: HTMLElement,
  fallbackScale: number,
  enclose: PxRect | null = null,
): PxRect | null {
  if (!layout || !block) {
    return null;
  }
  const paper = (page.querySelector(".page-placeholder") as HTMLElement | null) ?? page;
  const paperRect = paper.getBoundingClientRect();
  const scale =
    paperRect.width > 0 && layout.pageWidth > 0
      ? paperRect.width / layout.pageWidth
      : fallbackScale;
  if (!(scale > 0)) {
    return null;
  }
  // blockRectPx 已经是页盒里的像素（原点 = 页面范围）；落点那一层就画在页盒里。
  const inPage = blockRectPx(layout, block, scale);
  return outsetRect(
    unionRects(enclose ? [inPage, enclose] : [inPage])!,
    LANDING_FRAME_PAD + LANDING_FRAME_BORDER,
  );
}

/**
 * 包含这段原文、离 `near`（页内像素）最近的版面块（同一个名字一页里出现几次时取近的）；
 * 没给 near 取第一个。
 */
export function nearestBlockFor(
  layout: PageLayout | undefined,
  text: string,
  near: PxRect | null,
  scale: number,
): LayoutBlock | undefined {
  if (!layout || text.trim() === "") {
    return undefined;
  }
  const blocks = blocksForText(layout, text);
  if (blocks.length === 0) {
    return undefined;
  }
  if (!near || blocks.length === 1) {
    return blocks[0];
  }
  const middle = (block: LayoutBlock) =>
    (layout.pageTop - (block.rect.top + block.rect.bottom) / 2) * scale;
  const target = near.top + near.height / 2;
  return blocks.reduce((best, block) =>
    Math.abs(middle(block) - target) < Math.abs(middle(best) - target) ? block : best,
  );
}
