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
  /**
   * pdf.js 给这段文字的字体代号（如 "g_d0_f1"）。正文的各种字体（常规、斜体、粗体）各有各的代号，
   * 作图软件嵌进矢量图的字体又有自己的一套。只给排版保真视图认「图里的文字」用（见 translateLayout.ts）。
   */
  fontName?: string;
}

/** 页面范围（PDF 用户空间），用来识别页眉页脚所在的页边带；left/right 是页面的 x 范围（栏切分、屏幕坐标换算用）。 */
export interface PageBounds {
  top: number;
  bottom: number;
  left?: number;
  right?: number;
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
  /**
   * 行在页面上的真实横向范围（最左片段的起点、最右片段的终点）。`x` / `endX` 是按片段
   * 到达顺序记的，pdf.js 把上下标、大运算符排在行尾之后时，`endX` 会比实际的短
   * （"…weights a_ij,r , where" 之后才到下一行开头的 ∑）。只给排版保真取矩形用；
   * 分段启发式、全文都不看它，缓存照常复用。
   */
  left?: number;
  right?: number;
  /**
   * 行里有没有上下标（有的片段字号明显小于行内最大字号）。公式行的特征之一：排版保真
   * 视图据此把公式行排除在覆盖之外（见 isEquationLine）；拼行本身不受它影响。
   */
  scripted?: boolean;
  /**
   * 跨公式拼句（R5-B/B2）时认定的「独立公式行」：句子里被它隔开的前后正文并成了一段。
   * 比 isEquationLine 宽（它认不出 "Epath(Xρ, γ, a; R)" 这种带词的公式行）。排版保真
   * 视图据此把这类行也排除在遮白与覆盖之外（公式从原页渲染）；拼行本身不受它影响。
   */
  displayMath?: boolean;
  /**
   * 行里出现过的字体代号（去重）；素材没给字体时没有这个字段。只给排版保真认「图里的文字」用，
   * 拼行本身不受它影响。
   */
  fonts?: string[];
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

/** 段落盒：段落连同它在页文本里的范围（整篇翻译的段落 ↔ 页面上的段落对位用，见 translateLayout.ts）。 */
export interface PlacedParagraphBox {
  paragraph: PlacedParagraph;
  /** 段落第一个字符在页文本里的偏移。 */
  offset: number;
  /** 段落结束的位置（不含段后的空行分隔）。 */
  end: number;
}

/**
 * 段落在页文本里的起止。每段后面跟一个空行分隔（+2），这与 indexLines 的锚点偏移
 * 是同一套累加——两边共用这一个函数，锚点和段落范围不会各走各的。
 */
function paragraphOffsets(paragraphs: PlacedParagraph[]): Array<{ offset: number; end: number }> {
  let offset = 0;
  return paragraphs.map((paragraph) => {
    const start = offset;
    offset += paragraph.text.length + 2;
    return { offset: start, end: start + paragraph.text.length };
  });
}

// 阈值都是「字号的倍数」。版式五花八门，取的是常见论文排版的中间值。
/** 基线偏移超过它算另一行：要容得下上下标（约 0.3 倍），又要小于行距（约 1.2 倍）。 */
const LINE_TOLERANCE = 0.6;
/**
 * 叠排的上下标之间的基线起伏：上标上浮约 0.36 倍、下标下沉约 0.26 倍，加起来不到这个数。
 * 下一行的上标离上一行的基线至少有半倍（行距最紧 0.85 倍减去上浮的 0.36 倍）。
 */
const STACKED_TOLERANCE = 0.45;
/** 叠排的上下标横向占的是同一个位置：起点相差不超过这么多（半个字符以内）。 */
const STACKED_OFFSET = 0.3;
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

/**
 * 行首的上标编号（脚注号、单位号）是几；不是这种行返回 null。
 * 正文里的小节编号（"2 Neural relational modeling"）与行同号大，不算。
 */
export function footnoteMarkerOf(line: Line): string | null {
  if (!hasLeadingMarker(line)) {
    return null;
  }
  return /^(\d{1,2})/.exec(line.text.trim())![1]!;
}

/**
 * 这一行写进段文本时的样子：行首的上标编号写成脚注记号 `[^N]`，与后面的句子分开。
 * 编号不是句子的一部分——按版面抽出来是 "1 R contains relations both …"，模型照着译会把
 * 编号并进句子里（"1 中，R 既包含 …"，v0.4.6 验收第 4 条）；写成记号，模型照原样留在开头，
 * 排版保真视图再把它排成上标（见 translateLayout.ts 的 blockViewOf）。行本身的文字不变，
 * 遮白与几何照旧。
 */
export function lineText(line: Line): string {
  const marker = footnoteMarkerOf(line);
  const text = line.text.trim();
  return marker === null ? text : text.replace(/^\d{1,2}\s*/, `[^${marker}] `);
}

/** 把片段按基线拼成行。 */
function buildLines(items: TextItem[]): Line[] {
  const lines: Line[] = [];
  /** 每行里最小的字号（与 lines 一一对应；最后用来判断这一行有没有上下标）。 */
  const minSizes: number[] = [];
  /** 每行里出现过的字体代号（与 lines 一一对应）。 */
  const lineFonts: Array<Set<string>> = [];
  let line: Line | null = null;
  /** 当前这一行末尾那一串片段的起点，和它是不是上下标（用来看行尾标记是不是落在了上下标上）。 */
  let trail: { start: number; script: boolean } = { start: 0, script: false };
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
    const baselineGap = line === null ? Infinity : Math.abs(f - line.y);
    const tolerance = line === null ? size : Math.max(line.size, size);
    // 这一行已经收尾，行尾又是一串上下标，紧接着来的还是上下标（几乎同一条基线、横向叠在一起）：
    // pdf.js 把叠排的记号（N_i^r）的行尾标记标在了上标上，这一行其实没排完，接着排。不接着排的话
    // 下标和后面的正文会另起一行，一句话被切成三段。只认这一种：别的行尾之后照样另起一行。
    const script = size < tolerance * 0.85;
    const stacked =
      line !== null &&
      !line.open &&
      trail.script &&
      script &&
      baselineGap <= tolerance * STACKED_TOLERANCE &&
      Math.abs(e - trail.start) <= tolerance * STACKED_OFFSET;
    if (line && (line.open || stacked) && baselineGap <= tolerance * LINE_TOLERANCE) {
      const labeled = /^\d{1,2}$/.test(line.text) && line.size < size;
      const gap = e - line.endX;
      line.text +=
        gap > Math.max(line.size, size) * WORD_GAP || labeled ? ` ${item.str}` : item.str;
      line.endX = e + item.width;
      line.size = Math.max(line.size, size);
      line.open = !item.hasEOL;
      line.left = Math.min(line.left!, e);
      line.right = Math.max(line.right!, e + item.width);
      minSizes[minSizes.length - 1] = Math.min(minSizes[minSizes.length - 1]!, size);
      trail = trail.script && script ? trail : { start: e, script };
      if (item.fontName !== undefined) {
        lineFonts[lineFonts.length - 1]!.add(item.fontName);
      }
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
      left: e,
      right: e + item.width,
    };
    lines.push(line);
    minSizes.push(size);
    trail = { start: e, script };
    lineFonts.push(new Set(item.fontName === undefined ? [] : [item.fontName]));
  }
  lines.forEach((built, index) => {
    built.scripted = minSizes[index]! < built.size * 0.85;
    const fonts = lineFonts[index]!;
    if (fonts.size > 0) {
      built.fonts = [...fonts];
    }
  });
  // 嵌套的上标（R 的 d 上又叠着 (l+1)×d(l)）： pdf.js 把高出一截的那一层拆成了独立一行，
  // 字号明显小于上一行、紧接在上一行行尾之后、基线离上一行不到四分之三字号——它是上一行
  // 末尾的记号，并回去。不并的话它自成一段公式碎片，下一段小写起头的正文会被拼句规则
  // 接到它后面，"(l+1)×d(l)" 就成了那句译文的开头（v0.4.6 验收第 4 条）。
  const joined: Line[] = [];
  for (const line of lines) {
    const previous = joined[joined.length - 1];
    if (previous && isTrailingScript(previous, line)) {
      const gap = (line.left ?? line.x) - (previous.right ?? previous.endX);
      previous.text +=
        gap > Math.max(previous.size, line.size) * WORD_GAP ? ` ${line.text}` : line.text;
      previous.right = Math.max(previous.right ?? previous.endX, line.right ?? line.endX);
      previous.endX = Math.max(previous.endX, line.endX);
      previous.open = previous.open || line.open;
      if (line.fonts !== undefined) {
        previous.fonts = [...new Set([...(previous.fonts ?? []), ...line.fonts])];
      }
      continue;
    }
    joined.push(line);
  }
  // 编号自成一行、紧贴在它标注的那行上方时（脚注标记），并到那行开头。
  return joined.flatMap((current, i) => {
    const next = joined[i + 1];
    if (
      next &&
      /^\d{1,2}$/.test(current.text.trim()) &&
      Math.abs(next.y - current.y) <= next.size * LINE_TOLERANCE
    ) {
      next.text = `${current.text.trim()} ${next.text}`;
      // 并进来的编号是行首的上标：行要认得出自己带着编号（脚注 / 单位号，见 lineText）。
      next.leadSize = Math.min(next.leadSize, current.leadSize);
      const fonts = [...new Set([...(current.fonts ?? []), ...(next.fonts ?? [])])];
      if (fonts.length > 0) {
        next.fonts = fonts;
      }
      return [];
    }
    return [current];
  });
}

/** 这一行是不是上一行行尾的上标记号（嵌套上标、指数）：字号小得多、横向接着上一行的行尾、基线离得不远。 */
function isTrailingScript(previous: Line, line: Line): boolean {
  const text = line.text.trim();
  if (text === "" || [...text].length > 20 || line.size >= previous.size * 0.85) {
    return false;
  }
  if (Math.abs(line.y - previous.y) > previous.size * 0.75) {
    return false;
  }
  const start = line.left ?? line.x;
  const end = previous.right ?? previous.endX;
  return start >= end - previous.size * 0.5 && start <= end + previous.size * 2;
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

/** 公式里的算子、函数名之外，还当作「公式记号名」的几个词（softmax、diag …）。 */
const MATH_NAMES = new Set([
  ...OPERATORS,
  "diag",
  "softmax",
  "relu",
  "sigmoid",
  "sign",
  "sgn",
  "conv",
  "embed",
  "rank",
  "tr",
]);

/** 数学关系与运算记号：正文里几乎不出现，出现就说明这一行是公式（或表格里的数）。 */
const MATH_SYMBOL = /[=+×·⋅∑∏∫≤≥≠≈≡∈∉⊂⊆∪∩→←↔∞∂∇±⊕⊗⋯√∝≪≫∼‖|]/;

/**
 * 公式里夹着的连接词（"… ) with Q"）：算不上「可译的词」。只列进得了下面四字母起的词表的；
 * and、or、for 三个字母，不会被查到，不用列。
 */
const MATH_CONNECTORS = new Set(["with"]);

const PROSE_WORD = /[A-Za-z]{4,}/g;

/**
 * 这一行是不是公式（排版保真视图用，三期 R3/T1）：公式行不遮白、不覆盖，原版渲染留在原位。
 * 只影响覆盖，不影响全文与翻译段。
 *
 * 认的是「没有可译的文字」：没有两个以上的汉字，也没有算子名、连接词之外四字母以上的词
 * ——英文正文一行里几乎必有这样的词。此外还要带着上下标或数学记号，免得把「图 1」这类
 * 短行、几个词凑成的一行当成公式。
 */
export function isEquationLine(line: Line): boolean {
  const text = line.text.trim();
  if ((text.match(/[\u4e00-\u9fff]/g) ?? []).length >= 2) {
    return false;
  }
  for (const word of text.match(PROSE_WORD) ?? []) {
    const lower = word.toLowerCase();
    if (!MATH_NAMES.has(lower) && !MATH_CONNECTORS.has(lower)) {
      return false;
    }
  }
  return line.scripted === true || MATH_SYMBOL.test(text);
}

/** 希腊字母（含上下标记号）与数学排版里常见的非 ASCII 记号：独立公式行几乎都带着。 */
const MATH_GLYPH = /[\u0370-\u03ff\u2100-\u214f\u2190-\u21ff\u2200-\u22ff\u25b0-\u25ff]/;
/**
 * 贴在词上的星号是脚注记号，不是运算符：标题块里 "Michael Schlichtkrull∗"（同等贡献）、
 * 脚注 "∗Equal contribution." 的 ∗（U+2217）落在数学记号区里，按记号认会把作者名当成公式行——
 * 拼句时接到标题后面、排版保真里原样留着不译（v0.4.6 验收第 2 条）。认公式记号时把它去掉；
 * 两侧留空的 "f ∗ g" 是卷积，照旧算公式。
 */
function withoutAttachedMarks(text: string): string {
  return text.replace(/(\p{L})[∗⋆]/gu, "$1").replace(/^[∗⋆](?=\p{L})/u, "");
}

/** 一个「不带小数点的纯数」片段（表格数据行的轮廓；公式行里也会有几个数，但配着记号）。 */
const NUMERIC_TOKEN = /^\W*\d+(?:[.,]\d+)*\W*$/;

/**
 * 这一行像不像「独立公式行」（跨公式拼句用，R5-B/B2）：比 isEquationLine 宽——
 * 版面里提出来的公式行常带着认不出的词（"Epath(Xρ, γ, a; R)"、图路径里的全大写标签），
 * 光看「没有可译文字」认不全。这里的认定只服务于拼句与覆盖排除：
 * - 汉字两个以上、或有小写起头的四字母以上实词（数学名之外）→ 正文行；
 * - 表格数据行（两个以上纯数片段）→ 不是公式（不然表格会并进正文）；
 * - 其余：带着希腊字母 / 数学记号，或短得只剩一两个词 → 公式行。
 * 「短」只认一两个词：三个词起的无记号行（"Received June 2026."、"2 DAMO Academy"）
 * 常是页眉、单位行，不是公式。
 */
export function looksLikeMathLine(line: Line): boolean {
  const text = line.text.trim();
  if ((text.match(/[\u4e00-\u9fff]/g) ?? []).length >= 2) {
    return false;
  }
  const mathText = withoutAttachedMarks(text);
  for (const word of text.match(PROSE_WORD) ?? []) {
    const lower = word.toLowerCase();
    if (!MATH_NAMES.has(lower) && !MATH_CONNECTORS.has(lower) && /^[a-z]/.test(word)) {
      return false;
    }
  }
  const tokens = text.split(/\s+/).filter(Boolean);
  const numeric = tokens.filter((token) => NUMERIC_TOKEN.test(token)).length;
  if (numeric >= 2) {
    return false;
  }
  return MATH_GLYPH.test(mathText) || MATH_SYMBOL.test(mathText) || tokens.length <= 2;
}

/** 小节标题的起头（"5.3 Entropic …"、"B.2 Details"）：标题后面常直接跟公式，但那是新句子。 */
const SECTION_HEADING = /^\d+(?:\.\d+)*\.?\s+[A-Z]/;
/** 图表题的起头（"Figure 1:"、"Fig. 2"、"Table 3"、"图 1"、"表 2"）。 */
export const CAPTION_START = /^(?:figure|fig\.|table|tab\.|tbl\.|图|表)\s*\d/iu;
/** 句子收尾的标点（句末 / 分号 / 冒号，后面可以再跟引号括号收口）。 */
const SENTENCE_CLOSED = /[.。!！?？;；:：]["”’」』）)]*\s*$/;

/** 段落的最后一行 / 第一行（拼句规则看首尾）。 */
function lastLine(paragraph: PlacedParagraph): Line {
  return paragraph.lines[paragraph.lines.length - 1]!;
}

function startsLowercaseWord(paragraph: PlacedParagraph): boolean {
  // 小写字母（拉丁或希腊）起头：句子接在前一段上（"and let ω ∈ …"、"其中 …"按汉字规则走别的路）。
  return /^[a-z\u03b0-\u03c9]/.test(paragraph.text.trimStart());
}

/** 两段的横向范围搭不搭得上（栏位接续：公式排在自己的栏里，和正文左右要挨着）。 */
function spansOverlap(one: PlacedParagraph, other: PlacedParagraph): boolean {
  const oneLeft = one.lines[0]!.x;
  const oneRight = Math.max(...one.lines.map((line) => line.right ?? line.endX));
  const otherLeft = other.lines[0]!.x;
  const otherRight = Math.max(...other.lines.map((line) => line.right ?? line.endX));
  const slack = Math.max(one.lines[0]!.size, other.lines[0]!.size) * 2;
  return oneLeft <= otherRight + slack && otherLeft <= oneRight + slack;
}

/**
 * 一段整个是不是独立公式（拼句时的「桥」、也是「单独送译没意义」的判定）。比
 * looksLikeMathLine 再收紧一层：光「每行都像」还不够（"i"、"Model"、"Received June 2026."
 * 这类短行也像），还得真的带着数学内容——希腊字母 / 数学记号，或者整段就是严格认定
 * （isEquationLine）的公式行。不然作者单位、页眉、表头会被当公式并进句子或整段丢掉。
 */
function isFormulaParagraph(paragraph: PlacedParagraph): boolean {
  if (paragraph.lines.length === 0) {
    return false;
  }
  if (!paragraph.lines.every((line) => looksLikeMathLine(line) || isEquationLine(line))) {
    return false;
  }
  const mathText = withoutAttachedMarks(paragraph.text);
  return (
    MATH_GLYPH.test(mathText) ||
    MATH_SYMBOL.test(mathText) ||
    paragraph.lines.every((line) => isEquationLine(line))
  );
}

/** 这一段不该往后面的公式上接（小节标题、图表题：句末没有标点，但不是句子被切断）。 */
function isLabelParagraph(paragraph: PlacedParagraph): boolean {
  const text = paragraph.text.trim();
  return SECTION_HEADING.test(text) || CAPTION_START.test(text);
}

/**
 * 跨公式拼句（R5-B/B2）：论文里句子常被独立公式（显示公式）从中间隔开——分段启发式按
 * 版面（行没排满、行距跳变）把它切成了三段：正文 A / 公式 / 正文 B。逐段送译会把半句话
 * 单独送出去，模型回「当前段内容不完整，仅包含一句未写完的英文…」（owner 意见 4）。
 * 这里按几何（栏位横向接续）+ 字面（句子没收尾 / 下一段小写起头）把被公式隔开的句子拼回：
 * - A 句没收尾（末尾没有句末标点）且不是标题 / 图表题，后面的公式段并进 A；
 * - 连续的公式段（一个公式拆出的几行、公式 + 式号）一并并进；
 * - 并完之后紧跟着的正文段若小写起头（"and let ω ∈ …"），也并进——句子在公式后面续着。
 * 公式行打上 displayMath：排版保真视图不遮白不覆盖（公式从原页渲染），全文里公式照旧
 * 在段落文本中（模型看得见整句，内容一个不丢）。
 */
function bridgeFormulas(paragraphs: PlacedParagraph[]): PlacedParagraph[] {
  const merged: PlacedParagraph[] = [];
  /** 独立公式段的成员行打上标记：排版保真不遮白不覆盖（公式从原页渲染）。 */
  const markAsFormula = (paragraph: PlacedParagraph) => {
    if (isFormulaParagraph(paragraph)) {
      for (const line of paragraph.lines) {
        line.displayMath = true;
      }
    }
  };
  /** 把一段并进上一段（正文 + 公式 + 续文共用同一条路径）。 */
  const appendToPrevious = (paragraph: PlacedParagraph) => {
    const head = merged[merged.length - 1]!;
    markAsFormula(paragraph);
    head.text = joinLines(head.text, paragraph.text);
    head.lines = [...head.lines, ...paragraph.lines];
    head.bottom = Math.min(head.bottom, paragraph.bottom);
    head.top = Math.max(head.top, paragraph.top);
  };

  for (const paragraph of paragraphs) {
    const previous = merged[merged.length - 1];
    if (previous) {
      const previousClosed = SENTENCE_CLOSED.test(previous.text);
      const formula = isFormulaParagraph(paragraph);
      // 正文 A 句没收尾（也不是标题）：后面的公式并进来。
      if (
        formula &&
        !previousClosed &&
        !isLabelParagraph(previous) &&
        spansOverlap(previous, paragraph)
      ) {
        appendToPrevious(paragraph);
        continue;
      }
      // 前面并进过公式（上一段的尾巴是公式行）、这一段小写起头：句子在公式后接着写。
      const previousEndsInFormula = lastLine(previous).displayMath === true;
      if (
        previousEndsInFormula &&
        startsLowercaseWord(paragraph) &&
        spansOverlap(previous, paragraph)
      ) {
        appendToPrevious(paragraph);
        continue;
      }
    }
    markAsFormula(paragraph);
    merged.push(paragraph);
  }
  return merged;
}

/**
 * 表格的数据行：一行里大多是独立的数（"TransE(2013) 0.168 0.345 …"）。
 * 行与行不并成段，逐行保留。正文里夹着几个引用号、基金号的行不算——要看数占多大比例。
 * 排版保真视图据此认表格（表格不覆盖，见 src/reader/translateLayout.ts）。
 */
export function isDataRow(line: Line): boolean {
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
        : lineText(line);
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
  // 跨公式拼句（R5-B/B2）在去噪之前做：被公式隔开的句子拼回来之后就是正文段，不再算噪音；
  // 拼不回任何正文的公式段（前后都没有接着的句子）整个去掉——单独送译只会得到模型的
  // 「这段不完整」说明，排版保真里它本来就原样留着。
  return bridgeFormulas(paragraphs).filter(
    (item) => !isJunk(item.text) && !isFormulaParagraph(item),
  );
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
  const offsets = paragraphOffsets(paragraphs);
  return {
    text: paragraphs.map((item) => item.text).join("\n\n"),
    anchors: paragraphs.map((paragraph, i) => ({
      offset: offsets[i]!.offset,
      top: paragraph.top,
      bottom: paragraph.bottom,
    })),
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
 * 每页的正文行：与 [`pageTextIndex`] 同一条管线的前半段（拼行、去页边带、去每页重复的
 * 页眉页脚），还没并成段落——公式碎片这类成不了段落的行也在这里。排版保真视图据此把
 * 正文行旁边散落的上下标一并遮白（见 src/reader/translateLayout.ts）。
 */
export function pageLines(pages: PageTextSource[]): Line[][] {
  const built = pages.map((page) => ({ lines: buildLines(page.items), bounds: page.bounds }));
  const running = findRunningLines(built);
  return built.map(({ lines, bounds }) =>
    lines.filter(
      (line) => keepBodyLine(line, bounds) && !running.has(runningKey(line, bounds) ?? ""),
    ),
  );
}

/**
 * 每页的段落（连同成员行和在页文本里的范围）：与 [`pageTextIndex`] 同一条管线
 * （拼行、去页边带、去每页重复的页眉页脚），把段落切出来时连成员行和偏移一起留着——
 * 排版保真视图（三期 R3/T1）从成员行聚合段落矩形（见 src/reader/layout.ts），
 * 从偏移把页面上的段落对到整篇翻译的段落上（见 src/reader/translateLayout.ts）。
 */
export function pageParagraphs(pages: PageTextSource[]): PlacedParagraphBox[][] {
  return pageLines(pages).map((lines) => {
    const paragraphs = paragraphsFromLines(lines);
    const offsets = paragraphOffsets(paragraphs);
    return paragraphs.map((paragraph, i) => ({
      paragraph,
      offset: offsets[i]!.offset,
      end: offsets[i]!.end,
    }));
  });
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
