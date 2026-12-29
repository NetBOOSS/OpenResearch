/**
 * 书签（PDF 目录项）的中文译名——零模型成本的那一半（五期 P5B2/D2，owner 反馈 5 后半）。
 *
 * 论文的小节标题既在 PDF 书签里，也在整篇译文的段落缓存里：书签标题去掉行首编号，
 * 与同一页上「短段落」的翻译段原文去掉编号后逐字相等，那一段的译文就是这条书签的
 * 中文名，不用再问模型（owner 库实测 92 条书签能这样配到 65 条）。配不上的交给批量
 * 译名兜底（后端 outline_zh 表），不在这一层。
 *
 * 这一文件只有纯函数：不读缓存、不调模型、不碰 DOM。第 3 批的「脉络」页给节标题配
 * 中文名时也用 [`matchTitleZh`]。
 */
import { cleanTranslatedText } from "./translateLayout";

/** 书签标题能配上的翻译段原文上限（字符数，空白压一后）：小节标题所在的段不会比这更长。 */
export const TITLE_SEGMENT_MAX_CHARS = 90;

/** 空白串（空格、换行、制表）压成一个空格，去首尾。 */
export function squashWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * 书签标题的规范化：空白压一、去首尾。批量译名那边的缓存键也是它（Rust 端
 * `outline_zh::title_hash` 对同一个标题算出同一个哈希）。
 */
export function normalizeOutlineTitle(title: string): string {
  return squashWhitespace(title);
}

/**
 * 去掉行首的章节编号："3.2 标题" / "A.4.1 标题" / "3 标题" / "A 标题" → "标题"。
 * 编号与标题之间必须有空白，所以 "5G Networks"、"L1 versus L2" 不会被误伤；罗马数字
 * （"II."）不认，照原样留给兜底。书签和段原文走同一个函数：冠词起头的 "A Survey of …"
 * 两边都去掉 A，照样配得上。没有编号的原样返回（空白压一后）。
 */
export function stripOutlineNumber(text: string): string {
  return squashWhitespace(text).replace(/^(?:\d+(?:\.\d+)*|[A-Z](?:\.\d+)*)\.?\s+/, "");
}

/** 零成本匹配用得上的那部分翻译段（结构上与 api/translation 的 TranslationSegment 相容）。 */
export interface TitleSegment {
  /** 翻译段的原文 */
  sourceText: string;
  /** 译文：缓存里存的原文（可带 markdown 井号，取用时会清洗） */
  translatedText: string;
  /** 段的状态；给了就必须是 done 才算，不给视为已完成 */
  status?: string;
}

/**
 * 某一页上的翻译段：段原文（空白压一）与这一页的某个段落整段相等，就算在这一页上。
 * `pageText` 是这一页的规整文本（text.ts 的 pageTextIndex 产出的那份，段落之间空一行）；
 * 页码解析不出来时传 null，得到空数组。
 *
 * 认「整段相等」而不是「页文本里出现过」：一个词、半句话在页里是别段的子串，不算它自己
 * 在这一页上。小节标题在页文本里本来就是单独一段，与翻译段的原文逐字相同。
 */
export function segmentsOnPage(
  pageText: string | null | undefined,
  segments: readonly TitleSegment[],
): TitleSegment[] {
  if (pageText === null || pageText === undefined) {
    return [];
  }
  const paragraphs = new Set(
    pageText
      .split(/\n\s*\n/)
      .map(squashWhitespace)
      .filter((paragraph) => paragraph !== ""),
  );
  if (paragraphs.size === 0) {
    return [];
  }
  return segments.filter((segment) => {
    const source = squashWhitespace(segment.sourceText);
    return source !== "" && paragraphs.has(source);
  });
}

/**
 * 书签标题 ↔ 同一页上短段落的翻译段原文，去编号后逐字相等（不分大小写）→ 那一段的译文名。
 *
 * - `title`：书签标题（可以带编号）。
 * - `pageSegments`：这一页上的翻译段（调用方按页筛好，见 [`segmentsOnPage`]）。
 *
 * 返回清洗过的译文名（去掉 markdown 井号等，空白压成一空格；译文里的编号照留，
 * 与译文页上看到的一致）；配不上、或那一段还没译出来时返回 null。纯函数。
 */
export function matchTitleZh(title: string, pageSegments: readonly TitleSegment[]): string | null {
  const want = stripOutlineNumber(title).toLowerCase();
  if (want === "") {
    return null;
  }
  for (const segment of pageSegments) {
    if (segment.status !== undefined && segment.status !== "done") {
      continue;
    }
    const source = squashWhitespace(segment.sourceText);
    if (source === "" || source.length > TITLE_SEGMENT_MAX_CHARS) {
      continue;
    }
    if (stripOutlineNumber(source).toLowerCase() !== want) {
      continue;
    }
    // 同一段原文有两份译文（重译途中的旧值）时，取第一份有字的。
    const zh = squashWhitespace(cleanTranslatedText(segment.translatedText));
    if (zh !== "") {
      return zh;
    }
  }
  return null;
}

/**
 * [`segmentsOnPage`] + [`matchTitleZh`] 连起来：给书签标题和它所在的页码，返回零成本
 * 配到的中文名，配不上返回 null。页码是 null（目标页解析不出来）时没法判「同一页」，
 * 直接返回 null——这种书签交给批量译名兜底。
 *
 * `pageTextOf`：第 n 页的规整文本；取不到时调用方传 null / undefined。
 */
export function outlineTitleZh(
  title: string,
  page: number | null,
  segments: readonly TitleSegment[],
  pageTextOf: (page: number) => string | null | undefined,
): string | null {
  if (page === null) {
    return null;
  }
  return matchTitleZh(title, segmentsOnPage(pageTextOf(page), segments));
}
