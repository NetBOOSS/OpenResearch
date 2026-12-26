/**
 * PDF 文本提取的规整（对话上下文、划选提问、整篇翻译的素材都从这里来）。
 *
 * pdf.js 的 getTextContent() 给的是一堆带坐标的文字片段：同一行的词是分开的条目、
 * 行尾断词带着连字符、页眉页脚混在正文里。直接拼起来既不好读，也会让逐段翻译
 * 切出一堆碎片。这里把它整理成「段落之间空一行」的纯文本。
 *
 * 只用到相对字号的比例，所以与缩放倍率无关。
 */

/** pdf.js TextItem 的结构子集（便于测试构造）。 */
export interface TextItem {
  str: string;
  /** [a, b, c, d, e, f]：e / f 是起点坐标（PDF 用户空间，原点在左下），a 是水平缩放（≈字号） */
  transform: number[];
  width: number;
  height: number;
  hasEOL: boolean;
}

/** 页面范围（PDF 用户空间），用来识别页眉页脚所在的页边带。 */
export interface PageBounds {
  top: number;
  bottom: number;
}

/** 一页的素材：文字片段 + 页面范围。 */
export interface PageTextSource {
  items: TextItem[];
  bounds?: PageBounds;
}

/**
 * 一个段落开头在页面上的纵向位置（PDF 用户空间，原点在左下，所以越靠上数值越大）。
 */
export interface ParagraphAnchor {
  /** 它在页文本里的字符偏移。 */
  offset: number;
  /** 第一行文字的上沿（基线 + 字号）。 */
  top: number;
  /** 最后一行的下沿。有它才知道一个段落是不是已经整个落到了某条线的上面。 */
  bottom: number;
}

/** 一页的文字，外加段落锚点：译文和 PDF 滚动联动时靠它互相找位置（见 locate.ts）。 */
export interface PageTextIndex {
  text: string;
  anchors: ParagraphAnchor[];
}

/** 一行文字（由同一条基线上的片段拼成）。 */
export interface Line {
  text: string;
  /** 行首 x */
  x: number;
  /** 行尾 x */
  endX: number;
  /** 基线 y */
  y: number;
  /** 行内最大的字号 */
  size: number;
  /** 行首片段的字号 */
  leadSize: number;
  /** 还可以往后接片段（没遇到行尾标记） */
  open: boolean;
}

/** 段落和它在页面上的纵向位置：{ 文字, 第一行上沿, 最后一行下沿, 成员行 }。 */
export type PlacedParagraph = {
  text: string;
  top: number;
  bottom: number;
  /**
   * 段落的成员行（P3S 排版保真）：正文走 pageTextIndex 时用不到，译文按原文版式覆盖的
   * 实验页（见 src/reader/layout.ts）靠它取每段的完整矩形。
   */
  lines: Line[];
};

// 阈值都是「字号的倍数」。版式五花八门，取的是常见论文排版的中间值。
/** 基线偏移超过它算另一行：要容得下上下标（约 0.3 倍），又要小于行距（约 1.2 倍）。 */
const LINE_TOLERANCE = 0.6;
/** 片段之间空隙超过它补一个空格（词间距约 0.25 倍，字距调整在 0.1 倍以内）。 */
const WORD_GAP = 0.14;
/**
 * 行距比单倍行距（约 1.0–1.2 倍）还紧，说明两行不是连续排出来的正文：
 * 持平或上移是换了栏 / 换了块，略小于 1 是手工堆叠的标题块（作者、单位各占一行）。
 */
const STEP_TIGHT = 0.85;
/** 字号变化超过这个比例算换了块（标题 ↔ 正文、正文 ↔ 脚注）。 */
const SIZE_CHANGE = 0.15;
/** 段内行距突然拉大超过这个比例算分段（段间空行）。 */
const STEP_JUMP = 1.45;
/** 段落只有一行时没有「惯常行距」可比，行距超过它算分段。 */
const STEP_SINGLE = 1.75;
/** 行尾离栏的右边界还差这么多，说明这行没排满（段落的最后一行、标题、公式）。 */
const SHORT_LINE = 1.6;
/** 行首与「常见行首位置」相差不超过它，就算排在栏的左边（留出段首缩进的余量）。 */
const AT_LEFT = 1.8;
/** 从上一行的行首往左退了超过它、又回到栏的左边：上一行是居中的标题，这一行才是正文。 */
const OUTDENT = 2.2;
/** 行首比段首缩进超过它，算另起一个缩进块（引文、二级列表项）。 */
const DEEP_INDENT = 2.5;
/** 离页面上下边缘不到这个比例的行不要（页眉、页脚、页码都在这里）。 */
const MARGIN_BAND = 0.045;
/** 离上下边缘不到这个比例、且只有页码的行也不要。 */
const PAGE_NUMBER_BAND = 0.1;
/** 判断「每页都出现的那一行」（页眉页脚）时，只看离上下边缘这么远的范围。 */
const RUNNING_BAND = 0.15;

function isRotated(transform: number[]): boolean {
  return Math.abs(transform[1] ?? 0) > 0.01 || Math.abs(transform[2] ?? 0) > 0.01;
}

function distanceFromEdges(line: Line, bounds: PageBounds): { top: number; bottom: number } {
  return { top: bounds.top - (line.y + line.size), bottom: line.y - bounds.bottom };
}

/** 行首是个上标小编号（单位、脚注的标记）。 */
function hasLeadingMarker(line: Line): boolean {
  return line.leadSize < line.size * 0.85 && /^\d{1,2}(\s|$)/.test(line.text.trim());
}

/** 把片段按基线拼成行。 */
function buildLines(items: TextItem[]): Line[] {
  const lines: Line[] = [];
  let line: Line | null = null;
  for (const item of items) {
    // 旋转过的文字（arXiv 侧边水印、竖排表头）不是正文。
    if (item.str === "" || isRotated(item.transform)) {
      continue;
    }
    const e = item.transform[4] ?? 0;
    const f = item.transform[5] ?? 0;
    const size =
      Math.abs(item.transform[0] ?? 0) || Math.abs(item.transform[3] ?? 0) || item.height;
    // 容差按两者里较大的字号算：行首是上下标（小字号）时也能把正文接上。
    if (line && line.open && Math.abs(f - line.y) <= Math.max(line.size, size) * LINE_TOLERANCE) {
      const labeled = /^\d{1,2}$/.test(line.text) && line.size < size;
      const gap = e - line.endX;
      line.text +=
        gap > Math.max(line.size, size) * WORD_GAP || labeled ? ` ${item.str}` : item.str;
      line.endX = e + item.width;
      line.size = Math.max(line.size, size);
      line.open = !item.hasEOL;
      continue;
    }
    line = {
      text: item.str,
      x: e,
      endX: e + item.width,
      y: f,
      size,
      leadSize: size,
      open: !item.hasEOL,
    };
    lines.push(line);
  }
  // 编号自成一行、紧贴在它标注的那行上方时（脚注标记），并到那行开头。
  return lines.flatMap((current, i) => {
    const next = lines[i + 1];
    if (
      next &&
      /^\d{1,2}$/.test(current.text.trim()) &&
      Math.abs(next.y - current.y) <= next.size * LINE_TOLERANCE
    ) {
      next.text = `${current.text.trim()} ${next.text}`;
      return [];
    }
    return [current];
  });
}

const PAGE_NUMBER = /^[\divxlc]+$/i;

function inPageMargin(line: Line, bounds: PageBounds): boolean {
  const height = bounds.top - bounds.bottom;
  const { top, bottom } = distanceFromEdges(line, bounds);
  if (top < height * MARGIN_BAND || bottom < height * MARGIN_BAND) {
    return true;
  }
  return (
    (top < height * PAGE_NUMBER_BAND || bottom < height * PAGE_NUMBER_BAND) &&
    PAGE_NUMBER.test(line.text.trim())
  );
}

/** 页眉页脚的指纹：位置（上/下边缘附近，按 5% 页高分桶）+ 文字（数字一律当同一个）。 */
function runningKey(line: Line, bounds: PageBounds | undefined): string | null {
  if (!bounds) {
    return null;
  }
  const height = bounds.top - bounds.bottom;
  const { top, bottom } = distanceFromEdges(line, bounds);
  const text = line.text.trim().replace(/\d+/g, "#");
  if (text === "") {
    return null;
  }
  if (top < height * RUNNING_BAND) {
    return `top:${Math.round(top / (height * 0.05))}:${text}`;
  }
  if (bottom < height * RUNNING_BAND) {
    return `bottom:${Math.round(bottom / (height * 0.05))}:${text}`;
  }
  return null;
}

/**
 * 找出「每页都在同一位置出现」的那些行：期刊页眉、会议模板页脚。
 * 只靠页边带认不全（有的离正文很近），靠重复出现才认得准。
 */
function findRunningLines(pages: { lines: Line[]; bounds?: PageBounds }[]): Set<string> {
  const pagesWithKey = new Map<string, number>();
  for (const page of pages) {
    const seen = new Set<string>();
    for (const line of page.lines) {
      const key = runningKey(line, page.bounds);
      if (key !== null) {
        seen.add(key);
      }
    }
    for (const key of seen) {
      pagesWithKey.set(key, (pagesWithKey.get(key) ?? 0) + 1);
    }
  }
  const enough = Math.max(2, Math.ceil(pages.length / 2));
  return new Set([...pagesWithKey].filter(([, count]) => count >= enough).map(([key]) => key));
}

/**
 * 常见的栏边界位置：把所有行的行尾（或行首）坐标分桶，出现得多的桶就是栏的边界。
 * 两栏排版时每栏各有一条；居中的标题行尾位置很分散，不会形成边界。
 */
function frequentEdges(values: number[], tolerance: number): number[] {
  const buckets = new Map<number, number>();
  for (const value of values) {
    const key = Math.round(value / tolerance);
    buckets.set(key, (buckets.get(key) ?? 0) + 1);
  }
  const enough = Math.max(2, values.length * 0.05);
  return [...buckets.entries()]
    .filter(([, count]) => count >= enough)
    .map(([key]) => key * tolerance);
}

/** 不小于 `x` 的最近一条边界；没有就返回 null。 */
function edgeAtOrAfter(edges: number[], x: number, tolerance: number): number | null {
  let best: number | null = null;
  for (const edge of edges) {
    if (edge >= x - tolerance && (best === null || edge < best)) {
      best = edge;
    }
  }
  return best;
}

function isNearAny(edges: number[], x: number, tolerance: number): boolean {
  return edges.some((edge) => Math.abs(edge - x) <= tolerance);
}

/** 汉字、谚文等表意文字。 */
function isCjkLetter(ch: string | undefined): boolean {
  if (!ch) {
    return false;
  }
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff)
  );
}

/** 全角标点与全角字符（。，「」（）；：）。 */
function isFullwidth(ch: string | undefined): boolean {
  if (!ch) {
    return false;
  }
  const code = ch.codePointAt(0) ?? 0;
  return (code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef);
}

/**
 * 把下一行接到上一段文字后面：行尾的断词连字符去掉直接拼。
 * 两侧都是汉字/谚文，或者任一侧是全角标点（。，「」（）等）时不加空格；
 * 汉字与英文、数字相邻时补一个空格（「基于 Transformer 架构」「图 2 所示」）。
 */
export function joinLines(previous: string, next: string): string {
  if (/[A-Za-z]-$/.test(previous) && /^[a-z]/.test(next)) {
    return `${previous.slice(0, -1)}${next}`;
  }
  const last = [...previous].pop();
  const first = [...next][0];
  if (isFullwidth(last) || isFullwidth(first) || (isCjkLetter(last) && isCjkLetter(first))) {
    return `${previous}${next}`;
  }
  return `${previous} ${next}`;
}

/** 公式里常见的算子名：它们出现在片段里不代表这是一句话。 */
const OPERATORS = new Set([
  "max",
  "min",
  "arg",
  "sup",
  "inf",
  "lim",
  "log",
  "exp",
  "mod",
  "det",
  "dim",
  "deg",
  "ker",
  "gcd",
  "sin",
  "cos",
  "tan",
  "cot",
  "sec",
  "csc",
  "sinh",
  "cosh",
  "tanh",
  "argmax",
  "argmin",
]);

/**
 * 一个段落里连一个「词」都没有，就不是可译的文字：多半是排版拆散的公式碎片
 * （"∑"、"])"、"max θ …"）。送去翻译既浪费请求，对照视图里也是一堆噪音。
 * 纯数字的表格行例外（至少三个数），照常保留。
 */
function isJunk(paragraph: string): boolean {
  const text = paragraph.trim();
  const words = text.match(/[A-Za-z]{3,}/g) ?? [];
  const realWords = words.filter((word) => !OPERATORS.has(word.toLowerCase()));
  const cjk = text.match(/[\u4e00-\u9fff]/g) ?? [];
  if (realWords.length > 0 || cjk.length >= 2) {
    return false;
  }
  const numbers = text.match(/\d+(?:\.\d+)?/g) ?? [];
  return !(numbers.length >= 3 && /^[\d\s.,%()\[\]+\-−–:;/*]*$/.test(text));
}

/**
 * 表格的数据行：一行里大多是独立的数（"TransE(2013) 0.168 0.345 …"）。
 * 行与行不并成段，逐行保留。正文里夹着几个引用号、基金号的行不算——要看数占多大比例。
 */
function isDataRow(line: Line): boolean {
  const tokens = line.text.trim().split(/\s+/);
  const numeric = tokens.filter((token) => /^\W*\d+(?:\.\d+)?\W*$/.test(token)).length;
  return numeric >= 4 && numeric / tokens.length >= 0.7;
}

/**
 * 行 → 段落（段落之间空一行），每个段落带上它在页面上的位置（见 ParagraphAnchor）。
 * 位置是给译文 ↔ PDF 滚动联动用的（见 locate.ts），文字本身只取 text；
 * 成员行（lines）给 P3S 排版保真的段落矩形聚合用。
 */
function paragraphsFromLines(lines: Line[]): PlacedParagraph[] {
  const sizes = lines.map((line) => line.size).sort((a, b) => a - b);
  const tolerance = (sizes[Math.floor(sizes.length / 2)] ?? 10) * 0.25;
  const leftEdges = frequentEdges(
    lines.map((line) => line.x),
    tolerance,
  );
  const rightEdges = frequentEdges(
    lines.map((line) => line.endX),
    tolerance,
  );

  const paragraphs: PlacedParagraph[] = [];
  let paragraph = "";
  let paragraphLines: Line[] = [];
  let paragraphLeft = 0;
  let paragraphTop = 0;
  let paragraphBottom = 0;
  /** 当前段落里上一处的行距；不足两行时为 null。 */
  let previousStep: number | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const prev = lines[i - 1];
    let startsParagraph = i === 0;
    if (prev) {
      const step = prev.y - line.y;
      const edge = edgeAtOrAfter(rightEdges, prev.endX, tolerance);
      // 上一行没排满，而且它就排在栏的左边：它是某个段落的最后一行（或一条标题）。
      const prevEndsBlock =
        edge !== null &&
        edge - prev.endX > prev.size * SHORT_LINE &&
        isNearAny(leftEdges, prev.x, prev.size * AT_LEFT);
      // 段首在栏的左边时，后面突然缩进很深才算另起一块；居中的标题块各行长短不一，不算。
      const deepIndent =
        line.x > paragraphLeft + line.size * DEEP_INDENT &&
        isNearAny(leftEdges, paragraphLeft, line.size * AT_LEFT);
      startsParagraph =
        step < prev.size * STEP_TIGHT ||
        Math.abs(line.size - prev.size) > prev.size * SIZE_CHANGE ||
        (previousStep === null
          ? step > prev.size * STEP_SINGLE
          : step > previousStep * STEP_JUMP) ||
        prevEndsBlock ||
        deepIndent ||
        hasLeadingMarker(line) ||
        isDataRow(prev) ||
        isDataRow(line) ||
        (prev.x - line.x > line.size * OUTDENT &&
          isNearAny(leftEdges, line.x, line.size * AT_LEFT));
      previousStep = startsParagraph ? null : step;
    }
    if (startsParagraph && paragraph !== "") {
      paragraphs.push({
        text: paragraph,
        top: paragraphTop,
        bottom: paragraphBottom,
        lines: paragraphLines,
      });
    }
    paragraph =
      paragraph !== "" && !startsParagraph
        ? joinLines(paragraph, line.text.trim())
        : line.text.trim();
    if (startsParagraph) {
      paragraphLines = [];
      paragraphLeft = line.x;
      paragraphTop = line.y + line.size;
    }
    paragraphLines.push(line);
    // 最后一行的下沿：基线往下留一点（下伸部）。
    paragraphBottom = line.y - line.size * 0.2;
  }
  if (paragraph !== "") {
    paragraphs.push({
      text: paragraph,
      top: paragraphTop,
      bottom: paragraphBottom,
      lines: paragraphLines,
    });
  }
  return paragraphs.filter((item) => !isJunk(item.text));
}

/** 行 → 段落（段落之间空一行）。 */
function textFromLines(lines: Line[]): string {
  return paragraphsFromLines(lines)
    .map((item) => item.text)
    .join("\n\n");
}

/** 一页的文字，和每个段落开头在这段文字里的位置。 */
function indexLines(lines: Line[]): PageTextIndex {
  const paragraphs = paragraphsFromLines(lines);
  let offset = 0;
  const anchors = paragraphs.map((paragraph) => {
    const anchor = {
      offset,
      top: paragraph.top,
      bottom: paragraph.bottom,
    };
    offset += paragraph.text.length + 2;
    return anchor;
  });
  return {
    text: paragraphs.map((item) => item.text).join("\n\n"),
    anchors,
  };
}

function keepBodyLine(line: Line, bounds: PageBounds | undefined): boolean {
  return bounds === undefined || !inPageMargin(line, bounds);
}

/** 一页的文字片段 → 带段落空行的纯文本（去掉页边带里的页眉页脚页码）。 */
export function itemsToText(items: TextItem[], bounds?: PageBounds): string {
  return textFromLines(buildLines(items).filter((line) => keepBodyLine(line, bounds)));
}

/**
 * 整篇的文字，按页分开：每页各自成段，并去掉每页都在同一位置重复出现的页眉 / 页脚。
 * 比单页多认这一类噪音——它们往往离正文很近，不能靠页边带。
 */
export function pageTexts(pages: PageTextSource[]): string[] {
  return pageTextIndex(pages).map((page) => page.text);
}

/**
 * 整篇的文字和段落锚点（译文 ↔ PDF 滚动联动用）：文字与 [`pageTexts`] 逐字相同，
 * 另外记下每页每个段落开头在页文本里的偏移和它在页面上的纵向位置。
 */
export function pageTextIndex(pages: PageTextSource[]): PageTextIndex[] {
  const built = pages.map((page) => ({ lines: buildLines(page.items), bounds: page.bounds }));
  const running = findRunningLines(built);
  return built.map(({ lines, bounds }) =>
    indexLines(
      lines.filter(
        (line) => keepBodyLine(line, bounds) && !running.has(runningKey(line, bounds) ?? ""),
      ),
    ),
  );
}

/**
 * 每页的段落（连同成员行，P3S 排版保真 spike 用）：与 [`pageTextIndex`] 同一条管线
 * （拼行、去页边带、去每页重复的页眉页脚），只是把段落切出来时连成员行一起留着——
 * 译文按原版式覆盖时，段落的矩形要从成员行聚合（见 src/reader/layout.ts）。
 */
export function pageParagraphLines(pages: PageTextSource[]): PlacedParagraph[][] {
  const built = pages.map((page) => ({ lines: buildLines(page.items), bounds: page.bounds }));
  const running = findRunningLines(built);
  return built.map(({ lines, bounds }) =>
    paragraphsFromLines(
      lines.filter(
        (line) => keepBodyLine(line, bounds) && !running.has(runningKey(line, bounds) ?? ""),
      ),
    ),
  );
}

/** 整篇的文字（各页之间空一行；空页跳过）。 */
export function pagesToText(pages: PageTextSource[]): string {
  return joinPages(pageTexts(pages));
}

/**
 * 划选文本的规整：去掉 PDF 的硬换行与行尾断词，变成一段连续文字。
 * 文本层里选出来的文字是按版面断行的，直接拿去翻译会把「optimiza-」「tion」当成两个词。
 */
export function normalizeSelection(text: string): string {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  let out = "";
  for (const line of lines) {
    out = out === "" ? line : joinLines(out, line);
  }
  return out.replace(/\s{2,}/g, " ");
}

/** 各页文本拼成全文（空页跳过）。 */
export function joinPages(pages: string[]): string {
  return pages.filter((page) => page.trim() !== "").join("\n\n");
}
