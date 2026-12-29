/**
 * 脉络页要点的输入（五期 E-2，P5E2/F3）。
 *
 * 每个目录节点一份，输入是这一节**自己的**正文，按版面块一段一个编号：
 * - 有译文的段用译文（排版保真那一份：清洗过、按块切好的那一截），没有的用英文原文；
 * - 表格、图表题、图里的字不进输入（与「默认不译表格」的排版保真同一口径）；
 * - 参考文献表、致谢从正文里截掉；标题就是参考文献 / 致谢的节点不生成；
 * - 没有自己正文的节点（标题底下直接就是子节）不生成。
 *
 * 指纹是编号段落文本的哈希：重译之后某一段换了译文，这一节的指纹就变，后端据此重新
 * 生成；重抽知识图谱不碰这里的输入，要点不重复生成。
 *
 * 纯函数：版面块表、节范围、各页版面、翻译段都由调用方给。每段留一个锚（这一段在哪个
 * 版面块上、落在哪一页、拿哪一段原文去页面上找）：要点标了来源段号，点击时靠它落到出处。
 */

import { stripOutlineNumber } from "./outlineZh";
import { bodyAfterTitle, needleOf, type DocBlock, type SectionSpan } from "./sectionMap";
import { joinLines } from "./text";
import {
  cleanTranslatedText,
  sliceByFraction,
  type LayoutBlock,
  type PageLayout,
  type SegmentState,
} from "./translateLayout";

/** 报给后端的一个节（与 brain/digest.rs 的 DigestItem 同构）。 */
export interface DigestNode {
  key: string;
  /** 标题原文（英文）：给模型看的是页面上的写法。 */
  title: string;
  level: number;
  /** 目录顺序：当前所在的节之外按它排队。 */
  position: number;
  fingerprint: string;
}

/** 一段正文在版面上的锚：点击要点时落到这里。 */
export interface ParagraphAnchor {
  /** 版面块的下标。 */
  block: number;
  page: number;
  /** 拿去页面文本层里找的原文（头一两行）：跳转落点用。 */
  needle: string;
}

/** 一个节的输入（与 brain/digest.rs 的 DigestInput 同构，多带每段的锚）。 */
export interface DigestParagraphs {
  key: string;
  fingerprint: string;
  /** 编号段落：下标 + 1 就是要点标的段号。 */
  paragraphs: string[];
  anchors: ParagraphAnchor[];
}

/** 这一节不生成要点的原因。 */
export type SkipReason =
  /** 标题就是参考文献 / 致谢。 */
  | "back-matter"
  /** 标题落不到位（目标页解析不出来）。 */
  | "unplaced"
  /** 没有自己的正文（标题底下直接就是子节，或只有表格图注）。 */
  | "no-body";

export interface DigestPlan {
  /** 要生成的节，按目录顺序。 */
  items: DigestNode[];
  /** 与 items 一一对应。 */
  inputs: DigestParagraphs[];
  skipped: { key: string; reason: SkipReason }[];
}

/** 参考文献表、致谢的标题（去编号后起头）。 */
const BACK_MATTER =
  /^(?:references|bibliography|works cited|literature cited|acknowledge?ments?)(?![a-z])|^(?:参考文献|參考文獻|致谢|致謝)/iu;

/** 一节的输入上限（字符）：再长的节只送前面这些，够写小结和要点了。 */
export const MAX_INPUT_CHARS = 16000;

/**
 * 一串文本的指纹（cyrb53 的 53 位变体，十六进制）：同样的段落文本永远得到同一个值。
 */
export function fingerprintOf(texts: readonly string[]): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (const ch of texts.join("\u0001")) {
    const code = ch.charCodeAt(0);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

/** 译文里的公式记号（`$…$`）去掉，公式留纯文本。 */
function plainOf(text: string): string {
  return text.replace(/\$(.+?)\$/gsu, "$1").replace(/\$/gu, "");
}

/** 原文块拼成一段（行间按拼行规则接上，断词连字符去掉）。 */
function originalOf(block: DocBlock): string {
  return block.text.split("\n").reduce((text, line) => joinLines(text, line.trim()));
}

/**
 * 版面块对应的排版保真块（按阅读顺序）：文字是这一段的一部分、矩形也在这一段的矩形里。
 * 表格、图表题、图里的字在版面里没有块——它们不算正文。
 */
function partsOfBlock(block: DocBlock, layout: PageLayout | undefined): LayoutBlock[] {
  if (!layout) {
    return [];
  }
  return layout.blocks
    .filter((part) => {
      if (part.sourceText.length < 4 && part.sourceText !== block.text) {
        return false;
      }
      if (!block.text.includes(part.sourceText)) {
        return false;
      }
      const middle = (part.rect.top + part.rect.bottom) / 2;
      return (
        middle <= block.box.top + 1 &&
        middle >= block.box.bottom - 1 &&
        part.rect.left >= block.box.left - 2 &&
        part.rect.right <= block.box.right + 2
      );
    })
    .sort((a, b) =>
      a.rect.top === b.rect.top ? a.rect.left - b.rect.left : b.rect.top - a.rect.top,
    );
}

/**
 * 这一段的译文：按版面块各取自己那一截接起来。有一块还没有译文就返回空串——
 * 整段改用原文（半中半英的一段交给模型只会添乱）。
 */
function translatedOf(parts: readonly LayoutBlock[], segments: readonly SegmentState[]): string {
  const pieces: string[] = [];
  for (const part of parts) {
    const segment = part.segmentIndex === null ? undefined : segments[part.segmentIndex];
    const translated =
      segment?.status === "done" ? cleanTranslatedText(segment.translatedText) : "";
    const slice =
      translated === "" ? "" : plainOf(sliceByFraction(translated, part.from, part.to)).trim();
    if (slice === "") {
      return "";
    }
    pieces.push(slice);
  }
  return pieces.reduce((text, piece) => (text === "" ? piece : joinLines(text, piece)), "");
}

/** 这一行是不是参考文献表 / 致谢的标题。 */
export function isBackMatterTitle(line: string): boolean {
  const title = stripOutlineNumber(line).trim();
  return title.length <= 80 && BACK_MATTER.test(title);
}

/** 至少要有这么多字才算一段正文（页码、孤零零的图表编号不算）。 */
const MIN_PARAGRAPH_CHARS = 4;

/**
 * 像是另一个节标题的一行（「A.1 …」「G.1 …」「3.2 …」：带点号的编号起头，一行、不长）。
 * 标题块里排在标题后面的那一行如果是这种，它是下一节的标题，不是这一节的正文。
 */
function looksLikeHeading(text: string): boolean {
  return !text.includes("\n") && [...text].length <= 80 && /^(?:[A-Z]\.?\d|\d+\.\d)/u.test(text);
}

/**
 * 给每个目录节点配一份要点输入。
 *
 * `layouts` 是各页「默认不译表格」口径的版面（buildPageLayouts 的产出，按页码取）：
 * 它决定哪些块算正文、每块对哪一段译文的哪一截。
 */
export function digestPlanOf(
  spans: readonly SectionSpan[],
  blocks: readonly DocBlock[],
  layouts: readonly PageLayout[],
  segments: readonly SegmentState[],
): DigestPlan {
  const layoutOf = new Map(layouts.map((layout) => [layout.pageNumber, layout]));
  const items: DigestNode[] = [];
  const inputs: DigestParagraphs[] = [];
  const skipped: DigestPlan["skipped"] = [];
  spans.forEach((span, position) => {
    const fail = (reason: SkipReason): void => {
      skipped.push({ key: span.key, reason });
    };
    if (isBackMatterTitle(span.title)) {
      return fail("back-matter");
    }
    if (span.startBlock === null || span.endBlock === null) {
      return fail("unplaced");
    }
    const paragraphs: string[] = [];
    const anchors: ParagraphAnchor[] = [];
    let chars = 0;
    for (let index = span.startBlock; index < span.endBlock; index += 1) {
      const block = blocks[index]!;
      if (index === span.titleBlock && span.located === "title") {
        // 标题文字落上来的块：标题本身不算正文。拼段时并进来的正文要算（只能用原文：
        // 译文是按整块切的，切不出标题之后的那一截）；并进来的只是下一节的标题就不要。
        const rest = bodyAfterTitle(block, span.title);
        if (rest === null || looksLikeHeading(rest)) {
          continue;
        }
        if (paragraphs.length > 0 && chars + rest.length > MAX_INPUT_CHARS) {
          break;
        }
        paragraphs.push(rest);
        anchors.push({ block: block.index, page: block.page, needle: needleOf(block) });
        chars += rest.length;
        continue;
      }
      // 正文写到参考文献表 / 致谢就截住：目录里通常没有这两个节点，末节的范围会一直拖到全文末尾。
      if (isBackMatterTitle(block.text.split("\n", 1)[0] ?? "")) {
        break;
      }
      const parts = partsOfBlock(block, layoutOf.get(block.page));
      if (parts.length === 0) {
        continue;
      }
      const translated = translatedOf(parts, segments);
      const text = translated !== "" ? translated : originalOf(block);
      if (text.replace(/[^\p{L}\p{N}]/gu, "").length < MIN_PARAGRAPH_CHARS) {
        continue;
      }
      // 太长的节只送前面这些段：整段地送，不把最后一段拦腰截断。
      if (paragraphs.length > 0 && chars + text.length > MAX_INPUT_CHARS) {
        break;
      }
      paragraphs.push(text);
      anchors.push({ block: block.index, page: block.page, needle: needleOf(block) });
      chars += text.length;
    }
    if (paragraphs.length === 0) {
      return fail("no-body");
    }
    const fingerprint = fingerprintOf(paragraphs);
    items.push({
      key: span.key,
      title: span.title,
      level: span.level,
      position,
      fingerprint,
    });
    inputs.push({ key: span.key, fingerprint, paragraphs, anchors });
  });
  return { items, inputs, skipped };
}
