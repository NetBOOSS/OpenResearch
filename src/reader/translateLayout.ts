/**
 * 排版保真视图的数据层（三期 R3/T1）：把「每页的段落几何」（text.ts 的分段 + layout.ts
 * 的栏切分 / 遮白 / 字号）和「整篇翻译的段落缓存」对上，产出每一页要画的块。
 *
 * 页面上的段落 ↔ 翻译段落的对位不用文本匹配（后端会把相邻短段合并成一段翻译，合并段的
 * 原文不再等于任何单一段落），走 locate.ts 的全文偏移：页面上的每个段落都知道自己在全文
 * 里的范围，翻译段落也知道（locateSpans），按「起点不晚于它」归段。一个翻译段盖住页面上
 * 连续几个段落时（合并段），它的译文按各段的原文长度比例切开分给各块——切点尽量落在句末，
 * 不落在公式里；一段被栏切成几块时（跨栏续排），块内的份额再按面积分（同 P3S spike）。
 *
 * 公式留在原位：段落里的公式行（上下标、运算记号拼成的那几行）不遮白、不覆盖；译文本身
 * 就是公式（图表里的记号、独立公式被送去翻译的产物）的块也不覆盖——盖上去只剩源码。
 * 译文里的行内公式（`$…$`）切成片段交给渲染层用 KaTeX 排。
 * 这一层全是纯函数，脱离 PDF 与 DOM 可单测；渲染在 src/components/reader/TranslatedPageLayer.vue。
 */
import {
  detectColumns,
  fitFontSize,
  lineBoxOf,
  maskRects,
  splitParagraphByColumns,
  type Box,
  type FontFit,
  type LineBox,
  type ParagraphBox,
} from "./layout";
import {
  CAPTION_START,
  footnoteMarkerOf,
  isEquationLine,
  joinLines,
  lineText,
  joinPages,
  pageLines,
  pageParagraphs,
  type Line,
  type PageTextSource,
  type PlacedParagraph,
  type PlacedParagraphBox,
} from "./text";
import { locateSpans, pageStartOffsets } from "./locate";
import { scanMath, type MathPart } from "../ai/mathSpans";

/** 一个可渲染的块：几何 + 它对应哪一段翻译、译文取哪一截。 */
export interface LayoutBlock {
  key: string;
  /** 段落（或其栏内片段）的矩形（用户空间）。 */
  rect: Box;
  /** 逐行遮白矩形（用户空间）。有译文才画；没有译文时留着不用。 */
  masks: Box[];
  /** 块成员行字号的中位数（译文字号的上限基准）。 */
  originalSize: number;
  /**
   * 对应的翻译段；null = 对不上任何段（表格行、公式碎片这类），原文照常显示、不给标识。
   */
  segmentIndex: number | null;
  /**
   * 这一块的译文取那段译文的 [from, to) 份额。合并段盖住页面上几个段落时按原文长度
   * 分摊，段内栏切块再按面积分；一块独占一段时是 [0, 1]。
   */
  from: number;
  to: number;
  /**
   * 这一块盖住的原文段（拼行后的完整原文）。R6-B/D3 用：译文侧的备注 / 底色锚定到
   * 对应原文位置，就是拿它在原文文本层里找落点。
   */
  sourceText: string;
  /**
   * 原文在这块里排了几行（R7/F8）。一行的块：译文也按一行横排（不折行）——宽度放不下时
   * 不再收字号，右缘截断 +「展开」角标；多行的块照旧折行、放不下加高。
   */
  lineCount: number;
  /**
   * 段首的上标编号（脚注 / 单位号）：块首按上标排它；不是这种块为 null（v0.4.6 验收第 4 条）。
   * 下面四项都是 buildPageLayouts 给的；手搭的块（测试里）不给就当没有。
   */
  footnote?: string | null;
  /**
   * 这一块所属的翻译段里有排版保真原样留着的公式行（不遮白不覆盖）：译文里模型照原样
   * 放回去的独立公式（`$$…$$`）不再排一遍，页面上已经有原版渲染（v0.4.6 验收第 4 条：
   * 公式 (3) 在译文块里又排了一次，Σ 的上下限都乱了）。
   */
  dropDisplayMath?: boolean;
  /**
   * 那些公式行的原文（按拼段的拼法拼好）：模型把公式行按版面文字原样回显在译文里时
   * （"L = − ∑ i∈Y … , (5) 其中 Y 是 …"），从译文的头尾去掉。
   */
  formulaEchoes?: string[];
  /** 翻译段段首的上标编号：译文开头照抄的那一个（"[^2] "）去掉，由带编号的块按上标排。 */
  leadingMarker?: string | null;
}

/** 一页要画的东西。 */
export interface PageLayout {
  pageNumber: number;
  /** 页面范围（用户空间，y 向上）；屏幕坐标换算的基准。 */
  pageTop: number;
  pageBottom: number;
  pageLeft: number;
  pageWidth: number;
  blocks: LayoutBlock[];
}

/** 渲染层需要的段落状态（与 api/translation 的 TranslationSegment 结构相容）。 */
export interface SegmentState {
  status: "pending" | "running" | "done" | "failed";
  translatedText: string;
}

/** 一个块在「这一刻」的呈现：译文切片、字号、截断，以及没有译文时的待译标识。 */
export interface BlockView {
  /** 清洗后的译文切片（带 `$…$` 记号）；空串 = 这一块不覆盖（没有译文、或译文只是公式）。 */
  text: string;
  /** 整段清洗后的译文（「展开」浮层里给全的，不管切到哪一截）。 */
  fullText: string;
  /** 切片切成的正文 / 公式片段：正文按纯文本排，公式交给 KaTeX。 */
  parts: MathPart[];
  /** 整段译文切成的片段（「展开」浮层用）：与 `parts` 同一套切法，带着块首的上标编号。 */
  fullParts: MathPart[];
  /** 自适应字号（用户空间）。 */
  fontSize: number;
  /** 最小可读字号（用户空间）：渲染层按 DOM 实测往回收字号时，收到这里为止。 */
  minFontSize: number;
  /** 估算放不下（「展开」按钮）；渲染后再按 DOM 实测兜底。 */
  truncated: boolean;
  /**
   * 原文一行的块（R7/F8）：译文也按一行横排（不折行）——宽度放不下时到最小可读字号为止，
   * 右缘截断 +「展开」角标，不再缩、也不加高。
   */
  oneLine: boolean;
  /**
   * 段首的上标编号（脚注号、单位号；v0.4.6 验收第 4 条）：块首按上标排这个编号，译文里
   * 模型照抄的编号（"[^2] "、"2 "、"² "）不再当正文。没有编号的块是 null。
   */
  footnote: string | null;
  /** 没有译文时的角标；null = 连段都对不上（或译文只是公式），什么都不标。 */
  badge: "pending" | "running" | null;
}

/**
 * 单页排版耗时读数（三期 R3/T1 的性能底线：≤500ms/页）。build 是整篇建几何与对位，只做一次；
 * apply 是单页的译文对位与字号估算（纯 JS）；overlay 是单页从重算到公式排完、DOM 量完的总耗时。
 */
export const layoutPerf: {
  buildMs: number;
  applyMs: Record<number, number>;
  overlayMs: Record<number, number>;
} = {
  buildMs: 0,
  applyMs: {},
  overlayMs: {},
};

function nowMs(): number {
  return typeof performance === "object" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/** 二分找「起点不晚于它」的最后一段（与 locate.ts 的 offsetToSegment 同一个语义）。 */
function lastSegmentStartingBefore(
  spans: Array<{ start: number; end: number }>,
  offset: number,
): number | null {
  if (spans.length === 0 || offset < (spans[0]?.start ?? 0)) {
    return null;
  }
  let low = 0;
  let high = spans.length - 1;
  let found = 0;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((spans[middle]?.start ?? 0) <= offset) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

/** 段落里的一段连续正文行（公式行两侧的正文各自成块）；矩形由成员行现算，不带段落的上下沿。 */
interface Piece {
  paragraph: Pick<PlacedParagraph, "text" | "lines">;
  /** 这一段正文第一个字符在页文本里的偏移。 */
  offset: number;
  /** 段落里被原样留着的公式行的原文（连续的公式行拼成一截）：译文里回显的那一截要去掉。 */
  formulaEchoes: string[];
  /** 段首的上标编号（脚注 / 单位号）：只有从段落第一行起的那一截带。 */
  footnote: string | null;
}

function textOfLines(lines: Line[]): string {
  return lines.reduce(
    (text, line, index) => (index === 0 ? line.text.trim() : joinLines(text, line.text.trim())),
    "",
  );
}

/**
 * 段落里每一行开头在段文本里的偏移：照分段时拼段文本的同一套拼法（joinLines，首行的上标编号
 * 写成 `[^N]`）从头走一遍。
 */
function lineStarts(lines: Line[]): number[] {
  let text = "";
  return lines.map((line, index) => {
    const piece = index === 0 ? lineText(line) : line.text.trim();
    text = index === 0 ? piece : joinLines(text, piece);
    return text.length - piece.length;
  });
}

/**
 * 把段落按公式行切开：公式行不覆盖（原版渲染留在原位），它两侧的正文各自成块。
 * 公式行认两种：isEquationLine（没有可译文字的）和 displayMath（跨公式拼句时认定的，
 * 带词的公式行 "Epath(Xρ, γ, a; R)" 这类，R5-B/B2）。
 * 块的偏移按段文本的拼法逐行累加，不在段文本里找行文字——同样的行文字在段里出现过几次
 * 都不会认错。翻译段照常按「起点不晚于它」归位：全文与翻译段都不含这里的变化，缓存照常复用。
 * 整段都是公式行时一块也不出。
 */
function piecesOf(box: PlacedParagraphBox): Piece[] {
  const lines = box.paragraph.lines;
  const isFormulaLine = (line: Line) => isEquationLine(line) || line.displayMath === true;
  if (!lines.some(isFormulaLine)) {
    return [
      {
        paragraph: box.paragraph,
        offset: box.offset,
        formulaEchoes: [],
        footnote: footnoteMarkerOf(lines[0]!),
      },
    ];
  }
  const starts = lineStarts(lines);
  const pieces: Piece[] = [];
  /** 公式行的原文：连续的几行拼成一截（与段文本里的拼法相同），模型照版面文字回显的就是这一截。 */
  const echoes: string[] = [];
  let echo = "";
  const closeEcho = () => {
    if (echo !== "") {
      echoes.push(echo);
      echo = "";
    }
  };
  /** 这一段正文成员行的序号。 */
  let run: number[] = [];
  const flush = () => {
    if (run.length > 0) {
      const members = run.map((index) => lines[index]!);
      pieces.push({
        paragraph: { text: textOfLines(members), lines: members },
        offset: box.offset + (starts[run[0]!] ?? 0),
        formulaEchoes: [],
        footnote: run[0] === 0 ? footnoteMarkerOf(lines[0]!) : null,
      });
    }
    run = [];
  };
  lines.forEach((line, index) => {
    if (isFormulaLine(line)) {
      flush();
      echo = echo === "" ? line.text.trim() : joinLines(echo, line.text.trim());
    } else {
      closeEcho();
      run.push(index);
    }
  });
  flush();
  closeEcho();
  for (const piece of pieces) {
    piece.formulaEchoes = [...echoes];
  }
  return pieces;
}

/**
 * 像表格里的标签：没有小写起头的英文词（"Datasets WN18 FB15K #Entities"、"USM† [30] SFT"、
 * 折行下来的 "272,115"）。表题、表注是句子，不像；「Table 1 …」「Figure 2 …」起头的更是图表题。
 * 不限词数：一行里有小写的词才是句子，词多词少都一样（均值加减标准差的宽表一行二三十个词）。
 */
function looksLikeTablePart(text: string): boolean {
  const trimmed = text.trim();
  if (CAPTION.test(trimmed)) {
    return false;
  }
  return !trimmed.split(/\s+/).some((token) => /^[a-z]{3,}/.test(token));
}

/** 段落在页面上的矩形：成员行的真实横向范围与上下沿合起来。 */
function reachOf(paragraph: PlacedParagraph): Box {
  return paragraph.lines.map((line) => lineBoxOf(line).box).reduce(unionOf);
}

/**
 * 没有数字的「标签表」（v0.4.5 验收修正 9）：格子全是短标签（Training / Support (China, …) /
 * Query …），一行数字都没有，数据行种子认不出来，整张表就绕过了表格识别。这样的表比正文小、
 * 每格自成一行、字面上没有小写起头的词（looksLikeTablePart），竖着摞起来至少三行、行距在
 * 两个字号的带子里、左右搭得上——摞起来就是一张表。图表里的短标签也可能被认进来：它们本来
 * 就原样保留（keepsOriginal），不会因此少译正文。
 */
function labelTableSeeds(paragraphs: PlacedParagraphBox[], bodySize: number): PlacedParagraphBox[] {
  const candidates = paragraphs.filter((box) => {
    const text = box.paragraph.text.trim();
    const line = box.paragraph.lines[0];
    if (!line || box.paragraph.lines.length !== 1 || text === "" || CAPTION.test(text)) {
      return false;
    }
    if (bodySize > 0 && line.size >= bodySize * 0.95) {
      return false;
    }
    return text.length <= 100 && text.split(/\s+/).length <= 12 && looksLikeTablePart(text);
  });
  const ordered = [...candidates].sort(
    (a, b) => reachOf(b.paragraph).top - reachOf(a.paragraph).top,
  );
  const seeds: PlacedParagraphBox[] = [];
  let stack: PlacedParagraphBox[] = [];
  const flush = () => {
    if (stack.length >= 3) {
      seeds.push(...stack);
    }
    stack = [];
  };
  for (const box of ordered) {
    const reach = reachOf(box.paragraph);
    const previous = stack[stack.length - 1];
    if (previous) {
      const prior = reachOf(previous.paragraph);
      const size = previous.paragraph.lines[0]!.size;
      const gap = prior.bottom - reach.top;
      const overlaps = Math.min(prior.right, reach.right) - Math.max(prior.left, reach.left) > 0;
      // 中间隔着别的段落（正文、表注）就不是同一摞。
      const interrupted = paragraphs.some((other) => {
        if (other === previous || other === box) {
          return false;
        }
        const between = reachOf(other.paragraph);
        return (
          between.top < prior.bottom &&
          between.bottom > reach.top &&
          Math.min(between.right, reach.right) - Math.max(between.left, reach.left) > 0
        );
      });
      if (gap > size * 2.5 || gap < -size || !overlaps || interrupted) {
        flush();
      }
    }
    stack.push(box);
  }
  flush();
  return seeds;
}

/** 两个矩形合起来。 */
function unionOf(one: Box, other: Box): Box {
  return {
    left: Math.min(one.left, other.left),
    right: Math.max(one.right, other.right),
    top: Math.max(one.top, other.top),
    bottom: Math.min(one.bottom, other.bottom),
  };
}

/** 正文字号：全文里按字符数最多的那个行字号（取到 0.1）；一个字都没有时是 0。 */
function bodyFontSize(pages: Line[][]): number {
  const weights = new Map<number, number>();
  for (const lines of pages) {
    for (const line of lines) {
      const key = Math.round(line.size * 10);
      weights.set(key, (weights.get(key) ?? 0) + line.text.length);
    }
  }
  let best = 0;
  let bestWeight = 0;
  for (const [key, weight] of weights) {
    if (weight > bestWeight) {
      best = key;
      bestWeight = weight;
    }
  }
  return best / 10;
}

/**
 * 标题的折行行被分段启发式拆成几个短段：第一行通常排满、第二行居中且字号一致。
 * 第一行没收尾、第二行小写起头时，整篇翻译的后端会把它们接回同一段；这里按同一口径合并。
 * 若在版面上仍按两个一行块渲染，译文会被按行切开、自适应字号后互相挤压。
 * 正文和作者行不受影响。
 */
function mergeTitleParagraphBoxes(
  boxes: PlacedParagraphBox[],
  bodySize: number,
): PlacedParagraphBox[] {
  const merged: PlacedParagraphBox[] = [];
  const isTitle = (box: PlacedParagraphBox) =>
    box.paragraph.lines.length === 1 && box.paragraph.lines[0]!.size >= bodySize * 1.25;
  const canMerge = (one: PlacedParagraphBox, two: PlacedParagraphBox) => {
    if (!isTitle(one) || !isTitle(two)) {
      return false;
    }
    const oneLine = one.paragraph.lines[0]!;
    const twoLine = two.paragraph.lines[0]!;
    const size = Math.max(oneLine.size, twoLine.size);
    return (
      oneLine.size / twoLine.size <= 1.15 &&
      twoLine.size / oneLine.size <= 1.15 &&
      !/[.。!！?？;；:：]["”’」』）)]*$/.test(one.paragraph.text.trimEnd()) &&
      /^[a-z\u03b0-\u03c9]/.test(two.paragraph.text.trimStart()) &&
      two.paragraph.top - one.paragraph.bottom <= size * 0.35
    );
  };
  for (const box of boxes) {
    const previous = merged[merged.length - 1];
    if (previous && canMerge(previous, box)) {
      previous.paragraph = {
        text: joinLines(previous.paragraph.text, box.paragraph.text),
        top: Math.max(previous.paragraph.top, box.paragraph.top),
        bottom: Math.min(previous.paragraph.bottom, box.paragraph.bottom),
        lines: [...previous.paragraph.lines, ...box.paragraph.lines],
      };
      previous.end = box.end;
      continue;
    }
    merged.push({ ...box });
  }
  return merged;
}

/**
 * 论文自己的字体：正文字号的行里字数最多的那个字体（正文常规体），连同与它在同一行出现过的
 * （斜体、粗体、数学记号）。作图软件嵌进矢量图的那套字体不在其中——图里的文字不会和正文排在
 * 同一行。素材没给字体（测试里手搭的行）时是空集，字体这条规则也就不生效。
 */
function documentFonts(pages: Line[][], bodySize: number): Set<string> {
  const weights = new Map<string, number>();
  for (const lines of pages) {
    for (const line of lines) {
      if (line.fonts === undefined || line.size < bodySize * 0.85) {
        continue;
      }
      for (const font of line.fonts) {
        weights.set(font, (weights.get(font) ?? 0) + line.text.length);
      }
    }
  }
  let dominant = "";
  let dominantWeight = 0;
  for (const [font, weight] of weights) {
    if (weight > dominantWeight) {
      dominant = font;
      dominantWeight = weight;
    }
  }
  const fonts = new Set<string>();
  for (const lines of pages) {
    for (const line of lines) {
      if (line.fonts?.includes(dominant)) {
        for (const font of line.fonts) {
          fonts.add(font);
        }
      }
    }
  }
  return fonts;
}

/** 图表题的起头（"Figure 1:"、"Fig. 2"、"Table 3"、"图 1"、"表 2"）。 */
const CAPTION = CAPTION_START;

/**
 * 这一段原样留着、不覆盖。图常常是矢量文字画出来的：标注、图例、框里的说明逐段盖上去，图就毁了
 * （图标配上白条、带颜色的标签换成黑字）——图里的文字一律留在原位、不译。认两条：
 * 每行的字号都明显小于正文（不到八成）；或者每行用的都不是论文自己的字体、字号又不超过正文
 * （图里的类别名、栏头常常只比正文小一号）。八成这条线取在脚注、致谢的下限上：比正文小一到两号
 * 的还是正文（综述类 PDF 的致谢是 10pt、正文 12pt），再小的多半是图例、表注。
 * 图表题例外：它多半也比正文小一号，但那是该译的正文。
 */
function keepsOriginal(paragraph: PlacedParagraph, bodySize: number, fonts: Set<string>): boolean {
  if (bodySize <= 0 || CAPTION.test(paragraph.text.trim())) {
    return false;
  }
  return paragraph.lines.every(
    (line) =>
      line.size < bodySize * 0.8 ||
      (line.size < bodySize &&
        line.fonts !== undefined &&
        line.fonts.every((font) => !fonts.has(font))),
  );
}

/** 一个不带括号、不带尾随标点的数："72.9"、".188"、"544,303"、"1,000"、"50%"。 */
const PLAIN_NUMBER = /^\(?-?(?:\d+(?:[.,]\d*)?|[.,]\d+)%?\)?$/;
/** 数或者引用号（"[14]"、"[43,"、"171]."）：只用来认数据行的轮廓。 */
const NUMBERISH_TOKEN = /^\W*\d+(?:[.,]\d*)*\W*$/;
/** 表格里的空格占位（结果表里「没有这一项」的短横 / 省略号）：算数据格，不算数。 */
const PLACEHOLDER_CELL = /^(?:[–—-]+|\.{3})$/;

/**
 * 数据格里的一个数。方括号里的引用号（"[43,"）不算；年份（1900–2099 的整数）多半是正文里的，也不算。
 */
function isCellNumber(token: string): boolean {
  if (!PLAIN_NUMBER.test(token)) {
    return false;
  }
  const value = Number.parseFloat(token.replace(/[,%()]/g, ""));
  return !(Number.isInteger(value) && value >= 1900 && value <= 2099);
}

/**
 * 表格的数据行：一行里一半以上的片段是数（"272,115 86,835 59,090 59,071"，窄表里「栏名 + 两三个数」
 * 的 "Entities 40,943 14,951 14,541" 也算），其中至少一个是不带括号的数。正文里堆引用号的行
 * （"[43, 91, 166, 169, 170, 171]. PromptNER"）轮廓一样，却一个真正的数都没有，不算；顺带提到两个年份的也不算。
 */
function isTableRowish(line: Line): boolean {
  const tokens = line.text.trim().split(/\s+/);
  const numeric = tokens.filter(
    (token) => NUMBERISH_TOKEN.test(token) || PLACEHOLDER_CELL.test(token),
  ).length;
  const cells = tokens.filter(isCellNumber).length;
  return tokens.length >= 2 && numeric >= 2 && numeric / tokens.length >= 0.5 && cells >= 1;
}

/** 这一段与表格是不是同一套字号（差在一成半以内）。换字号就是换了块：表格下面紧跟的小节标题不算。 */
function sameSize(paragraph: PlacedParagraph, size: number): boolean {
  const first = paragraph.lines[0]!.size;
  return Math.abs(first - size) <= Math.max(first, size) * 0.15;
}

/**
 * 这一页里属于表格的段落。表格不覆盖——逐格译了再摊回原位对不齐列，原样留着最像原版；
 * 表格原样保留：表格里的字不译（逐格译了摊回原位对不齐列），图表题（Table/Figure 题）照常译。
 *
 * 表格是一整块版面，分两步认：
 * 1. 种子：带数据行的段落（至少两行、而且一半以上是数据行；只有一行时整段还得像表格里的
 *    标签——没有小写起头的词）。没有数字的标签表另由 labelTableSeeds 认。
 * 2. 从种子往外一层层扩：跟已在表格里的某一段上下相接（隔不出一个字号）、左右搭得上、同一字号的
 *    段落，只要像表格里的标签，或者带着两个以上的数，或者上下已经被表格夹住，就并进来。表头行、
 *    并排的另一半（pdf.js 把同一行的几个格各拆成一段）、折行下来的零碎行都是这样认全的——综述类
 *    论文的大表里，一半的格子没有数，单看字面、单看上下相邻都认不出来。
 *    相接只认一段对一段，「夹住」也只看跟它相接的那几段合起来包不包得住它：同一栏里一上一下
 *    两张表，中间的正文只挨着上一张的末行，包不住，不会被并进来。
 * 表格上下的表题（「Table 1 …」「Figure 2 …」起头）、下面的表注（是一句话，有小写起头的词）和
 * 小节标题（字号不同）不会被并进来。
 */
function captionTableParagraphs(
  paragraphs: PlacedParagraphBox[],
  bodySize: number,
): Set<PlacedParagraphBox> {
  const table = new Set<PlacedParagraphBox>();
  const captions = paragraphs.filter((box) => {
    const text = box.paragraph.text.trim();
    const line = box.paragraph.lines[0];
    return Boolean(
      line && text && CAPTION.test(text) && bodySize > 0 && line.size < bodySize * 0.95,
    );
  });
  for (const caption of captions) {
    const size = caption.paragraph.lines[0]!.size;
    const captionReach = reachOf(caption.paragraph);
    const rows = paragraphs
      .filter((box) => {
        if (box === caption) {
          return false;
        }
        const reach = reachOf(box.paragraph);
        return reach.top < captionReach.bottom;
      })
      .sort((one, other) => reachOf(other.paragraph).top - reachOf(one.paragraph).top);
    for (const box of rows) {
      const text = box.paragraph.text.trim();
      if (
        CAPTION.test(text) ||
        !sameSize(box.paragraph, size) ||
        box.paragraph.lines.length > 3 ||
        text.length > 240 ||
        text.split(/\s+/).length > 24 ||
        /[.!?]$/u.test(text)
      ) {
        continue;
      }
      table.add(box);
    }
  }
  return table;
}

function tableParagraphs(
  paragraphs: PlacedParagraphBox[],
  bodySize: number,
): Set<PlacedParagraphBox> {
  const rowsOf = (box: PlacedParagraphBox) => box.paragraph.lines.filter(isTableRowish).length;
  const seeds = paragraphs.filter((box) => {
    const rows = rowsOf(box);
    // 至少两行、而且一半以上的行是数据行才算种子：一整栏长的正文里碰巧有两三行
    // 带数字（"1-shot and 5-shot … 0.279 …"），不是表格。
    return (
      (rows >= 2 && rows / box.paragraph.lines.length >= 0.5) ||
      (rows >= 1 && looksLikeTablePart(box.paragraph.text))
    );
  });
  const table = new Set(seeds);
  for (const seed of labelTableSeeds(paragraphs, bodySize)) {
    table.add(seed);
  }
  for (const row of captionTableParagraphs(paragraphs, bodySize)) {
    table.add(row);
  }
  if (table.size === 0) {
    return table;
  }
  const sizes = seeds.map((box) => box.paragraph.lines[0]!.size).sort((a, b) => a - b);
  const size = sizes[Math.floor(sizes.length / 2)] ?? 0;
  /** 表格里各段落的矩形：每并进来一段就添一个。 */
  const reaches = seeds.map((box) => reachOf(box.paragraph));
  const touches = (reach: Box, region: Box) =>
    Math.max(reach.bottom - region.top, region.bottom - reach.top) <= size &&
    Math.min(reach.right, region.right) - Math.max(reach.left, region.left) > 0;
  for (let pass = 0; pass < 12; pass += 1) {
    let added = false;
    for (const box of paragraphs) {
      if (table.has(box) || !sameSize(box.paragraph, size)) {
        continue;
      }
      const reach = reachOf(box.paragraph);
      const near = reaches.filter((region) => touches(reach, region));
      if (near.length === 0) {
        continue;
      }
      // 上下都被表格夹住（跟它相接的几段合起来包住了它）：不管字面，都是表格里的格子。
      const around = near.reduce(unionOf);
      const flanked = reach.top < around.top && reach.bottom > around.bottom;
      // 像表格里的行：字面上没有小写起头的词（表头、标签），或者一行里数字占了一半以上
      // （数据行）。只带着几个数的句子（"sizes … are 500, 200 and 250, 100 …"）不算。
      const tableish =
        looksLikeTablePart(box.paragraph.text) || box.paragraph.lines.some(isTableRowish);
      // 被表格上下夹住的小段（一行到三行的格子）不管字面都算；一整栏长的正文不算——
      // 它只是刚好排在表格旁边，上下被别的表格段「夹住」而已。
      const short = box.paragraph.lines.length <= 3 && box.paragraph.text.length <= 200;
      if (!tableish && !(flanked && short)) {
        continue;
      }
      table.add(box);
      reaches.push(reach);
      added = true;
    }
    if (!added) {
      break;
    }
  }
  return table;
}

/**
 * 送译的全文：表格段整段剔掉——这些区域不产生翻译请求（省 token），译文页保持原文；
 * 图表题（Table/Figure 题）照常送译。表格用的是同一套 R3 表格种子 / 几何规则
 * （tableParagraphs），与 buildPageLayouts 认的完全一致：两边都不含表格段，段落对位
 * （locateSpans 按段原文找位置）对得上。页与页的拼接、空页跳过与 joinPages 相同。
 */
export function translationTextWithoutTables(sources: PageTextSource[]): string {
  const boxed = pageParagraphs(sources);
  const bodySize = bodyFontSize(pageLines(sources));
  const pageTexts = boxed.map((paragraphs) => {
    const display = mergeTitleParagraphBoxes(paragraphs, bodySize);
    const table = tableParagraphs(display, bodySize);
    return display
      .filter((item) => !table.has(item))
      .map((item) => item.paragraph.text)
      .join("\n\n");
  });
  return joinPages(pageTexts);
}

/**
 * 整篇建一遍：每页的段落盒、栏切分、遮白矩形，段落 → 翻译段的归位与译文分摊。
 * 翻译段的「原文文本」是分段依据，段落状态与译文变了不用重跑——渲染层按 segmentIndex
 * 现取现用（见 [`blockViewOf`]）。
 */
export function buildPageLayouts(sources: PageTextSource[], segmentTexts: string[]): PageLayout[] {
  const started = nowMs();
  /** 每页的正文行（含成不了段落的公式碎片）：遮白时用来找正文行旁边散落的上下标。 */
  const bodyLines = pageLines(sources);
  const bodySize = bodyFontSize(bodyLines);
  const boxed = pageParagraphs(sources).map((paragraphs) =>
    mergeTitleParagraphBoxes(paragraphs, bodySize),
  );
  const pageTexts = boxed.map((paragraphs) =>
    paragraphs.map((item) => item.paragraph.text).join("\n\n"),
  );
  const fullText = joinPages(pageTexts);
  const starts = pageStartOffsets(pageTexts);
  const spans = locateSpans(fullText, segmentTexts);

  // 页面上的正文段按阅读顺序（页序 × 页内序）排定，全文偏移天然递增：
  // 相邻且同一段的归成一组（后端合并短段盖住几个段落时的分摊单位）。
  interface Entry {
    page: number;
    textLength: number;
    segmentIndex: number | null;
    from: number;
    to: number;
    piece: Piece;
  }
  const entries: Entry[] = [];
  let groupStart = 0;
  const closeGroup = () => {
    const group = entries.slice(groupStart);
    const total = group.reduce((sum, entry) => sum + entry.textLength, 0);
    let consumed = 0;
    group.forEach((entry, position) => {
      consumed += total > 0 ? entry.textLength / total : 1 / group.length;
      entry.from = position === 0 ? 0 : group[position - 1]!.to;
      entry.to = Math.min(consumed, 1);
    });
    groupStart = entries.length;
  };
  const fonts = documentFonts(bodyLines, bodySize);
  boxed.forEach((paragraphs, pageIndex) => {
    const table = tableParagraphs(paragraphs, bodySize);
    paragraphs.forEach((item) => {
      if (table.has(item) || keepsOriginal(item.paragraph, bodySize, fonts)) {
        return;
      }
      piecesOf(item).forEach((piece) => {
        const segmentIndex = lastSegmentStartingBefore(
          spans,
          (starts[pageIndex] ?? 0) + piece.offset,
        );
        const previous = entries[entries.length - 1];
        if (previous && previous.segmentIndex !== segmentIndex) {
          closeGroup();
        }
        entries.push({
          page: pageIndex,
          textLength: Math.max(piece.paragraph.text.length, 1),
          segmentIndex,
          from: 0,
          to: 1,
          piece,
        });
      });
    });
  });
  closeGroup();

  /**
   * 每个翻译段上与「页面上原样留着的公式」「段首编号」有关的事（v0.4.6 验收第 4 条）：
   * 段里有没有被原样留着的公式行（有 → 译文里的独立公式不再排一遍）、回显的是哪几截、
   * 段首的上标编号是几。按段记：同一段分给几块时，各块看的是同一份译文，处理要一致。
   */
  const segmentInfo = new Map<
    number,
    { dropFormula: boolean; echoes: string[]; leadingMarker: string | null }
  >();
  for (const entry of entries) {
    if (entry.segmentIndex === null) {
      continue;
    }
    let info = segmentInfo.get(entry.segmentIndex);
    if (!info) {
      info = { dropFormula: false, echoes: [], leadingMarker: entry.piece.footnote };
      segmentInfo.set(entry.segmentIndex, info);
    }
    if (entry.piece.formulaEchoes.length > 0) {
      info.dropFormula = true;
      for (const echo of entry.piece.formulaEchoes) {
        if (!info.echoes.includes(echo)) {
          info.echoes.push(echo);
        }
      }
    }
  }

  const layouts = boxed.map((_paragraphs, pageIndex) => {
    const bounds = sources[pageIndex]?.bounds;
    const pageTop = bounds?.top ?? 0;
    const pageBottom = bounds?.bottom ?? 0;
    const pageLeft = bounds?.left ?? 0;
    const pageWidth = (bounds?.right ?? pageLeft) - pageLeft;
    const pageEntries = entries.filter((entry) => entry.page === pageIndex);
    const textLines = pageEntries.flatMap((entry) => entry.piece.paragraph.lines);
    const lineBoxes = textLines.map(lineBoxOf);
    const columns = detectColumns(lineBoxes, pageWidth);
    const masksOf = strayScriptMasks(bodyLines[pageIndex] ?? [], textLines);
    // 页面上原样留着的公式行（不遮白、不覆盖）：紧挨着它们的正文块，遮白不能盖到公式行的
    // 上下沿——公式里的上下标会比行框高出 / 低出几磅，盖住了看着就是公式被截（v0.4.7 第 5 条）。
    const formulaBoxes = (bodyLines[pageIndex] ?? [])
      .filter((line) => line.displayMath === true || isEquationLine(line))
      .map((line) => lineBoxOf(line).box);
    const blocks: LayoutBlock[] = [];
    const push = (
      part: ParagraphBox,
      key: string,
      share: { index: number | null; from: number; to: number; footnote?: string | null },
    ) => {
      const info = share.index === null ? undefined : segmentInfo.get(share.index);
      const rect = { ...part.box };
      let masks = masksOf(part.lines);
      // 上面紧挨着公式行：第一行遮白不盖公式下沿，块顶也落到公式下沿之下。
      const above = formulaBoxes.filter(
        (box) => rect.top - box.bottom >= -0.5 && rect.top - box.bottom <= 4,
      );
      if (above.length > 0) {
        const formulaBottom = Math.min(...above.map((box) => box.bottom));
        masks = masks.map((mask) =>
          mask.top > formulaBottom ? { ...mask, top: Math.max(formulaBottom, mask.bottom) } : mask,
        );
        if (rect.top > formulaBottom) {
          rect.top = Math.max(rect.bottom, formulaBottom);
        }
      }
      // 下面紧挨着公式行：遮白不盖公式上沿（公式里的上标会高出几磅）。
      const below = formulaBoxes.filter(
        (box) => box.top - rect.bottom >= -2 && box.top - rect.bottom <= 4,
      );
      if (below.length > 0) {
        const formulaTop = Math.max(...below.map((box) => box.top));
        masks = masks.map((mask) =>
          mask.bottom < formulaTop + 2
            ? { ...mask, bottom: Math.min(formulaTop + 2, mask.top) }
            : mask,
        );
      }
      blocks.push({
        key,
        rect,
        masks,
        originalSize: part.size,
        segmentIndex: share.index,
        from: share.from,
        to: share.to,
        sourceText: part.text,
        lineCount: part.lines.length,
        footnote: share.footnote ?? null,
        dropDisplayMath: info?.dropFormula ?? false,
        formulaEchoes: info?.echoes ?? [],
        leadingMarker: info?.leadingMarker ?? null,
      });
    };
    pageEntries.forEach((entry, position) => {
      const parts = splitParagraphByColumns(entry.piece.paragraph, columns);
      const key = `${pageIndex + 1}-${position}`;
      if (entry.segmentIndex === null || parts.length === 0) {
        // 对不上翻译段（或切不出块）：只给几何，不给译文份额。
        parts.forEach((part, partIndex) =>
          push(part, `${key}-${partIndex}`, { index: null, from: 0, to: 0 }),
        );
        return;
      }
      if (parts.length === 1) {
        push(parts[0]!, `${key}-0`, {
          index: entry.segmentIndex,
          from: entry.from,
          to: entry.to,
          footnote: entry.piece.footnote,
        });
        return;
      }
      // 同段被栏切成几块：这一段的份额再按块面积分（跨栏续排的段落两块各拿一半上下文）。
      const areas = parts.map((part) => areaOf(part.box));
      const areaTotal = areas.reduce((sum, area) => sum + area, 0);
      let consumed = 0;
      parts.forEach((part, partIndex) => {
        const from = consumed;
        consumed += areaTotal > 0 ? areas[partIndex]! / areaTotal : 1 / parts.length;
        push(part, `${key}-${partIndex}`, {
          index: entry.segmentIndex,
          from: entry.from + (entry.to - entry.from) * from,
          to: entry.from + (entry.to - entry.from) * Math.min(consumed, 1),
          footnote: partIndex === 0 ? entry.piece.footnote : null,
        });
      });
    });
    return {
      pageNumber: pageIndex + 1,
      pageTop,
      pageBottom,
      pageLeft,
      pageWidth,
      blocks,
    };
  });
  layoutPerf.buildMs = Math.round((nowMs() - started) * 100) / 100;
  return layouts;
}

function areaOf(box: Box): number {
  return Math.max(0, box.right - box.left) * Math.max(0, box.top - box.bottom);
}

/** 散落的上下标：字号明显小于正文、只有几个字符的行（pdf.js 把脚注记号、指数单独拆成了一「行」）。 */
function isStrayScript(line: Line, bodySize: number): boolean {
  const text = line.text.trim();
  return text !== "" && line.size < bodySize * 0.85 && [...text].length <= 5;
}

/**
 * 正文行旁边散落的上下标要跟着这一行一起遮白，否则译文盖上去之后原版的上标还露在行上
 * （脚注记号、指数）。只认紧贴某条正文行基线（0.7 倍字号以内）、横向落在它的行宽范围里的
 * 碎片；离得远的（相邻公式里的上下限）不碰。返回「一组行 → 遮白矩形」。
 */
function strayScriptMasks(all: Line[], textLines: Line[]): (lines: LineBox[]) => Box[] {
  const sizes = textLines.map((line) => line.size).sort((a, b) => a - b);
  const bodySize = sizes[Math.floor(sizes.length / 2)] ?? 0;
  const strays = all.filter((line) => isStrayScript(line, bodySize)).map(lineBoxOf);
  return (lines) =>
    maskRects([
      ...lines,
      ...lines.flatMap((line) =>
        strays.filter((stray) => {
          // 行矩形里存的是上下沿：基线 = 下沿 + 0.25 × 字号（见 layout.ts 的 lineBoxOf）。
          const baseline = line.box.bottom + line.size * 0.25;
          return (
            Math.abs(stray.box.bottom + stray.size * 0.25 - baseline) <= line.size * 0.7 &&
            stray.box.left >= line.box.left - line.size * 2 &&
            stray.box.right <= line.box.right + line.size * 2
          );
        }),
      ),
    ]);
}

// ---------- 译文清洗与呈现 ----------

/** 模型自己加的进度标记（「【148 行 / 共 224 行】」这类），不是正文。 */
const NOISE_MARKER = /【[^】]*?(?:\d+\s*(?:行|段)|共\s*\d+)[^】]*?】/g;

/** 把片段拼回带记号的译文：公式按原样用 `$…$` / `$$…$$` 包回去（没收尾的半截公式也就补齐了）。 */
function joinParts(parts: MathPart[]): string {
  return parts
    .map((part) =>
      part.type === "text" || part.type === "sup"
        ? part.value
        : part.display
          ? `$$${part.value}$$`
          : `$${part.value}$`,
    )
    .join("");
}

/** 正文片段的清洗：markdown 标题、粗斜体、行内代码、链接只留文字，行尾空白与多余空行压掉。 */
function cleanProse(text: string): string {
  let out = text.replace(NOISE_MARKER, "");
  out = out.replace(/^#{1,6}[ \t]+/gm, "");
  out = out.replace(/\*\*([^*\n]+)\*\*/g, "$1");
  out = out.replace(/(^|[^*\w])\*([^*\n]+)\*(?![\w*])/g, "$1$2");
  out = out.replace(/`([^`\n]+)`/g, "$1");
  out = out.replace(/\[([^\]\n]+)\]\([^)\n]+\)/g, "$1");
  return out;
}

/**
 * 缓存译文按纯文本渲染前的清洗：去掉模型噪声与 markdown 记号（标题、粗斜体、行内代码、
 * 链接只留文字）。公式记号（`$…$`）不碰——先按公式切开，只清洗公式外面的正文；
 * 没收尾的半截公式顺手补上收尾。
 */
export function cleanTranslatedText(text: string): string {
  const parts = scanMath(text).map((part) =>
    part.type === "text" ? { type: "text" as const, value: cleanProse(part.value) } : part,
  );
  return joinParts(parts)
    .trim()
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n");
}

/**
 * 这段译文是不是「只有公式」：带着公式，公式之外却连两个字母（汉字算）都没有。
 * 图表里的记号、被送去翻译的独立公式，模型回的就是一条 LaTeX——盖到页面上只剩源码，
 * 不如留着原版渲染。
 */
export function isFormulaOnly(translated: string): boolean {
  let hasMath = false;
  let prose = "";
  for (const part of scanMath(translated)) {
    if (part.type === "math") {
      hasMath = true;
    } else {
      prose += part.value;
    }
  }
  return hasMath && (prose.match(/\p{L}/gu) ?? []).length < 2;
}

// ---------- 译文切片：按份额切，切点落在句末 / 公式边界 ----------

/** 切点的优先级（离目标位置的「代价」，单位是字符）：句末最好，其次是分句、公式边界，实在不行落在公式之外。 */
const CUT_SENTENCE = 0;
const CUT_CLAUSE = 8;
const CUT_MATH_EDGE = 14;
const CUT_ANYWHERE = 40;

const SENTENCE_END = /[。！？!?；;…]+[”’」』）)\]]*|\n+|(?<=[a-z)\]])\.(?=\s|$)[”’」』）)\]]*/g;
const CLAUSE_END = /[，,、：:]+[”’」』）)\]]*/g;

interface CutCandidate {
  position: number;
  penalty: number;
}

/** 这段译文里可以下刀的位置：句末、分句、公式的两头。落在公式里面的句末不算（独立公式前后的换行）。 */
function cutCandidates(text: string): CutCandidate[] {
  const spans = mathSpansOf(text);
  const candidates: CutCandidate[] = [];
  for (const [pattern, penalty] of [
    [SENTENCE_END, CUT_SENTENCE],
    [CLAUSE_END, CUT_CLAUSE],
  ] as const) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      const position = match.index + match[0].length;
      if (!spans.some(([start, end]) => start < position && position < end)) {
        candidates.push({ position, penalty });
      }
    }
  }
  for (const [start, end] of spans) {
    candidates.push({ position: start, penalty: CUT_MATH_EDGE });
    candidates.push({ position: end, penalty: CUT_MATH_EDGE });
  }
  return candidates;
}

/**
 * 公式的区间 [起, 止)，含定界符。切的是清洗过的译文（见 [`cleanTranslatedText`]）：那里的公式
 * 都是 `$…$` / `$$…$$` 紧包着内容，半截的也补齐了收尾，所以长度按「定界符 + 内容」算得准。
 */
function mathSpansOf(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let offset = 0;
  for (const part of scanMath(text)) {
    if (part.type === "math") {
      const length = part.value.length + (part.display ? 4 : 2);
      spans.push([offset, offset + length]);
      offset += length;
    } else {
      offset += part.value.length;
    }
  }
  return spans;
}

/**
 * 离 `target` 最近的、不在公式里面的位置。落在公式里就挪到那条公式的后面——
 * 「挪到后面」随目标位置单调，相邻两块算出来的切点才是同一个。
 */
function outsideMath(spans: Array<[number, number]>, target: number): number {
  for (const [start, end] of spans) {
    if (start < target && target < end) {
      return end;
    }
  }
  return target;
}

/**
 * 份额 `fraction` 对应的切点：取「离按比例算出的位置最近、且优先级代价最小」的那一个。
 * 代价是 |距离| + 优先级，所以切点随目标位置单调不减——同一段译文分给几块时，
 * 前一块的 to 与后一块的 from 算出来是同一个位置，拼回去一字不差。
 */
function cutPosition(text: string, fraction: number): number {
  const length = text.length;
  const target = Math.round(length * fraction);
  if (target <= 0) {
    return 0;
  }
  if (target >= length) {
    return length;
  }
  let best = { position: outsideMath(mathSpansOf(text), target), penalty: CUT_ANYWHERE };
  let bestCost = Math.abs(best.position - target) + best.penalty;
  for (const candidate of cutCandidates(text)) {
    const cost = Math.abs(candidate.position - target) + candidate.penalty;
    if (cost < bestCost) {
      best = candidate;
      bestCost = cost;
    }
  }
  return best.position;
}

/** 按份额切译文：边界相接、比例 1 取到末尾；切点优先落在句末，不落在公式里。 */
export function sliceByFraction(text: string, from: number, to: number): string {
  return text.slice(cutPosition(text, from), cutPosition(text, to));
}

// ---------- 字号估算用的「可见文本」 ----------

/** LaTeX 命令 → 单个字符的记号（估算宽度用，不求全）。 */
const TEX_SYMBOLS: Record<string, string> = {
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  varepsilon: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  iota: "ι",
  kappa: "κ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  xi: "ξ",
  pi: "π",
  rho: "ρ",
  sigma: "σ",
  tau: "τ",
  upsilon: "υ",
  phi: "φ",
  varphi: "φ",
  chi: "χ",
  psi: "ψ",
  omega: "ω",
  Gamma: "Γ",
  Delta: "Δ",
  Theta: "Θ",
  Lambda: "Λ",
  Xi: "Ξ",
  Pi: "Π",
  Sigma: "Σ",
  Phi: "Φ",
  Psi: "Ψ",
  Omega: "Ω",
  sum: "Σ",
  prod: "Π",
  int: "∫",
  infty: "∞",
  partial: "∂",
  nabla: "∇",
  pm: "±",
  mp: "∓",
  times: "×",
  cdot: "·",
  div: "÷",
  le: "≤",
  leq: "≤",
  ge: "≥",
  geq: "≥",
  neq: "≠",
  approx: "≈",
  equiv: "≡",
  sim: "∼",
  propto: "∝",
  in: "∈",
  notin: "∉",
  subset: "⊂",
  subseteq: "⊆",
  forall: "∀",
  exists: "∃",
  ldots: "…",
  cdots: "⋯",
  dots: "…",
  langle: "⟨",
  rangle: "⟩",
  neg: "¬",
  wedge: "∧",
  vee: "∨",
  oplus: "⊕",
  otimes: "⊗",
  emptyset: "∅",
  varnothing: "∅",
  to: "→",
  rightarrow: "→",
  leftarrow: "←",
  leftrightarrow: "↔",
  hbar: "ℏ",
  ell: "ℓ",
};
/** 整体不占宽度的命令（`\tag{5}`、`\label{eq}`、`\quad`、`\left`、`\displaystyle`）。 */
const INVISIBLE_COMMAND =
  /\\(?:tag|label|notag)\*?(?:\{[^{}]*\})?|\\(?:qquad|quad|left|right|displaystyle|limits|nolimits|big|Big|bigg|Bigg|,|;|!|:)/g;

/**
 * 公式的「可见长度」估算：把 TeX 源码摊成差不多宽的普通字符（分式取分子分母里较长的那个，
 * 根号、二项式系数只留第一项，希腊字母与运算符换成单个记号，其余命令、花括号和上下标记号删掉），
 * 再按 KaTeX 比正文大两成补一点。只用来估行数，真正放不放得下由渲染层量 DOM。
 */
export function linearize(tex: string, pad = true): string {
  let out = tex
    .replace(
      /\\[td]?frac\{([^{}]*)\}\{([^{}]*)\}/g,
      (_match, numerator: string, denominator: string) =>
        numerator.length >= denominator.length ? numerator : denominator,
    )
    .replace(/\\(?:sqrt|overset|underset|stackrel|binom|atop)\{([^{}]*)\}(?:\{([^{}]*)\})?/g, "$1");
  out = out.replace(INVISIBLE_COMMAND, "");
  out = out.replace(/\\[a-zA-Z]+/g, (command) => TEX_SYMBOLS[command.slice(1)] ?? "");
  out = out.replace(/[{}\\&^_]/g, "");
  const visible = out.replace(/\s+/g, " ").trim();
  return pad ? visible + "x".repeat(Math.ceil(visible.length * 0.2)) : visible;
}

/** 估字号用的文本：正文里的换行按空格算（渲染时也是折成空格的），公式按可见长度摊平。 */
export function fitText(text: string): string {
  return scanMath(text)
    .map((part) =>
      part.type === "text"
        ? part.value.replace(/\s*\n\s*/g, " ")
        : part.type === "sup"
          ? part.value
          : linearize(part.value),
    )
    .join("");
}

/**
 * 一个块在这一刻的呈现。没有译文的块：原文不遮白（渲染层不画它的遮白矩形），按状态给
 * 「待译 / 译中」角标；连段都对不上的块连角标都不给（表格数字行这类）。译文只是公式的
 * 块同样不覆盖。页面上原样留着的公式行、段首的上标编号在译文里怎么处理见
 * [`withoutPageFormulas`] 与 [`partsOfSlice`]（v0.4.6 验收第 4 条）。
 */
export function blockViewOf(block: LayoutBlock, segments: SegmentState[]): BlockView {
  const segment = block.segmentIndex === null ? undefined : segments[block.segmentIndex];
  const translated =
    segment && segment.status === "done" ? cleanTranslatedText(segment.translatedText) : "";
  if (translated === "") {
    return blankView(
      segment === undefined ? null : segment.status === "running" ? "running" : "pending",
    );
  }
  if (isFormulaOnly(translated)) {
    return blankView(null);
  }
  const shown = withoutPageFormulas(translated, block);
  if (shown === "") {
    return blankView(null);
  }
  const slice = sliceByFraction(shown, block.from, block.to);
  const parts = partsOfSlice(slice, block);
  const fullParts = partsOfSlice(shown, block);
  // 最小可读字号按原文字号折算（spike 的量纲教训：综述类 PDF 原文字号本身就小，
  // 固定下限会把大量块顶成「截断」），再留 2.5pt 的绝对下限。R6-B/D5 放到 0.36（owner
  // 意见 9：截断出现得太频繁）；R7/F8 PM 拍板抬回 0.5——宽度放不下时不许再缩，
  // 一行的块走横向截断 +「展开」角标（渲染层 measureBlocks），多行的块加高（不设上限）。
  const minSize = Math.max(2.5, block.originalSize * 0.5);
  // 块高度预算加倍（R6-B/D5）：先按原版式两倍的高度估——渲染层对放不下的块还会真的
  // 加高（最多两倍、补白底）再试一轮，绝大多数段直接完整显示，只剩极端情形才截断。
  const budgetBox = {
    ...block.rect,
    bottom: block.rect.bottom - (block.rect.top - block.rect.bottom),
  };
  const fit: FontFit = fitFontSize(budgetBox, fitText(slice), {
    maxSize: block.originalSize,
    minSize,
  });
  return {
    text: withMarker(slice, block),
    fullText: withMarker(shown, block),
    parts,
    fullParts,
    fontSize: fit.fontSize,
    minFontSize: minSize,
    truncated: fit.overflow,
    oneLine: block.lineCount === 1,
    footnote: block.footnote ?? null,
    badge: null,
  };
}

/** 没有译文可排的块：不覆盖，只按状态给角标（连段都对不上的连角标也不给）。 */
function blankView(badge: BlockView["badge"]): BlockView {
  return {
    text: "",
    fullText: "",
    parts: [],
    fullParts: [],
    fontSize: 0,
    minFontSize: 0,
    truncated: false,
    oneLine: false,
    footnote: null,
    badge,
  };
}

/** 上屏文字（带 `$…$` 记号，与渲染层的片段一一对应）：带编号的块开头多一个「N 」，对位与底色范围按它算。 */
function withMarker(text: string, block: LayoutBlock): string {
  const marker = block.footnote ?? null;
  return marker === null ? text : `${marker} ${text}`;
}

/** Unicode 上标数字 ↔ 普通数字：模型爱把脚注号写成 ¹ ²，排版保真视图按数字认。 */
const SUPERSCRIPT_DIGITS: Record<string, string> = {
  "⁰": "0",
  "¹": "1",
  "²": "2",
  "³": "3",
  "⁴": "4",
  "⁵": "5",
  "⁶": "6",
  "⁷": "7",
  "⁸": "8",
  "⁹": "9",
};
const DIGIT_SUPERSCRIPTS: Record<string, string> = Object.fromEntries(
  Object.entries(SUPERSCRIPT_DIGITS).map(([sup, digit]) => [digit, sup]),
);

function digitsOfSuperscript(text: string): string {
  return [...text].map((ch) => SUPERSCRIPT_DIGITS[ch] ?? "").join("");
}

function superscriptOf(digits: string): string {
  return [...digits].map((ch) => DIGIT_SUPERSCRIPTS[ch] ?? "").join("");
}

/**
 * 页面上原样留着的公式行，译文里不再排一遍（v0.4.6 验收第 4 条：公式 (3) 在译文块里
 * 又排了一次，Σ 的上下限全乱；公式 (5) 的版面文字被原样回显在译文开头）。三件事：
 * - 段里有被原样留着的公式行时，译文里的独立公式（`$$…$$`、`\[…\]`）整条去掉——页面上
 *   已经有原版渲染；行内公式（`$…$`）照旧交给 KaTeX；
 * - 模型按版面文字原样回显的公式行（"L = − ∑ i∈Y K∑ k=1 … , (5)"）从译文的头尾去掉；
 * - 段首的上标编号（脚注号、单位号）模型照抄的那一个（"[^2] "、"2 "、"² "）去掉，
 *   由带编号的块按上标排（见 [`partsOfSlice`]）。
 * 只看头尾：夹在译文中间的回显认不出是公式还是正文，照旧留着。
 */
export function withoutPageFormulas(translated: string, block: LayoutBlock): string {
  let out = translated;
  if (block.dropDisplayMath === true) {
    out = joinParts(scanMath(out).filter((part) => !(part.type === "math" && part.display)));
  }
  const echoes = block.formulaEchoes ?? [];
  for (const echo of echoes) {
    out = stripEcho(out, echo);
  }
  // 原文一行的块（R7/F8）：公式行在页面上原样留着，译文里模型照版面排回去的公式（行内公式、
  // 或者散在正文里的路径记号）会把这一行撑得放不下——收字号收到下限还是放不下，就被右缘切掉
  // 加渐隐（v0.4.7 验收第 5 / 6 条）。公式行既然原样留着，这一行译文只排正文。
  if (block.lineCount === 1 && block.from === 0 && block.to === 1 && echoes.length > 0) {
    out = stripInlineEchoes(out, echoes);
  }
  if (block.leadingMarker != null) {
    out = out.replace(leadingMarkerPattern(block.leadingMarker), "");
  }
  return out.trim();
}

/** 公式行 / 译文里公式的「记号串」：只留字母与数字（下划线、空白、标点、TeX 命令名都不算），小写。 */
function echoTokens(text: string): string[] {
  return (
    text
      .toLowerCase()
      .replace(/_/g, "")
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

/** 译文片段里的一个记号：正文记号带它在片段里的字符范围；公式记号覆盖整条公式。 */
interface EchoAtom {
  part: number;
  start: number;
  end: number;
  token: string;
}

function echoAtomsOf(parts: MathPart[]): EchoAtom[] {
  const atoms: EchoAtom[] = [];
  parts.forEach((part, partIndex) => {
    if (part.type === "math") {
      for (const token of echoTokens(linearize(part.value, false))) {
        atoms.push({ part: partIndex, start: -1, end: -1, token });
      }
      return;
    }
    if (part.type === "text") {
      for (const match of part.value.matchAll(/[\p{L}\p{N}]+/gu)) {
        const start = match.index ?? 0;
        atoms.push({
          part: partIndex,
          start,
          end: start + match[0].length,
          token: match[0].toLowerCase(),
        });
      }
    }
  });
  return atoms;
}

/** 记号序列里，tokens 作为连续子串出现在哪些位置（标记到 atoms 上）。 */
function markEchoAtoms(atoms: EchoAtom[], tokens: string[]): boolean[] {
  const marked = new Array<boolean>(atoms.length).fill(false);
  if (tokens.length < 2) {
    return marked;
  }
  for (let start = 0; start + tokens.length <= atoms.length; start += 1) {
    let matched = true;
    for (let offset = 0; offset < tokens.length; offset += 1) {
      if (atoms[start + offset]!.token !== tokens[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      for (let offset = 0; offset < tokens.length; offset += 1) {
        marked[start + offset] = true;
      }
      start += tokens.length - 1;
    }
  }
  return marked;
}

/** 抠掉回显之后收口：多出来的空格、冒号后接上的逗号、句号前的空白。 */
function tidyEchoRemains(text: string): string {
  return text
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([，,。．、；;：:！？!?])/g, "$1")
    .replace(/([：:])[ \t]*[，,、][ \t]*(?:其中)?[ \t]*$/u, "$1")
    .replace(/\s+$/u, "")
    .trim();
}

/**
 * 一行块的译文里，把被原样留着的公式行的回显去掉。模型常把公式行写成行内公式
 * （`$\operatorname{diag}(…)$`、`$\xrightarrow{\text{…}}$`），或者把路径里的词散在正文、
 * 箭头留在公式里；按「字母数字记号」对齐（空白、下划线、TeX 命令名都不算），公式行整段
 * 在译文里出现就整段抠掉。整条对不上时（"with" 译成了「其中」）再认单条行内公式是不是
 * 公式行的一截。页面上公式行原样留着，译文里不再排一遍。
 */
function stripInlineEchoes(translated: string, echoes: string[]): string {
  const parts = scanMath(translated);
  const atoms = echoAtomsOf(parts);
  const marked = new Array<boolean>(atoms.length).fill(false);
  const echoTokenLists = echoes.map(echoTokens).filter((tokens) => tokens.length >= 2);
  for (const tokens of echoTokenLists) {
    const marks = markEchoAtoms(atoms, tokens);
    for (let index = 0; index < marks.length; index += 1) {
      marked[index] = marked[index]! || marks[index]!;
    }
  }
  parts.forEach((part, partIndex) => {
    if (part.type !== "math") {
      return;
    }
    const mathTokens = echoTokens(linearize(part.value, false));
    if (mathTokens.length < 4) {
      return;
    }
    const contained = echoTokenLists.some((tokens) => {
      if (tokens.length < mathTokens.length) {
        return false;
      }
      for (let start = 0; start + mathTokens.length <= tokens.length; start += 1) {
        if (!mathTokens.every((token, offset) => tokens[start + offset] === token)) {
          continue;
        }
        // 得是公式行里像样的一截：从公式行开头起、到公式行结尾止，或者占公式行一半以上；
        // 不然正文里顺带的短行内公式（"$V_b$"、"$h(L)ik$"）也会被当成回显误删。
        return (
          start === 0 ||
          start + mathTokens.length === tokens.length ||
          mathTokens.length >= tokens.length / 2
        );
      }
      return false;
    });
    if (contained) {
      for (let index = 0; index < atoms.length; index += 1) {
        if (atoms[index]!.part === partIndex) {
          marked[index] = true;
        }
      }
    }
  });
  if (!marked.some(Boolean)) {
    return translated;
  }
  /** 被标记的正文记号在各自片段里的字符范围：从第一个记号起到最后一个记号止（中间的运算符、
   *  括号一并抠掉，不然会剩下 "() = ∈(,) (,," 这种残骸）。 */
  const cuts = new Map<number, [number, number]>();
  /** 整条被标记的公式片段。 */
  const dropped = new Set<number>();
  atoms.forEach((atom, index) => {
    if (!marked[index]) {
      return;
    }
    if (atom.start < 0) {
      dropped.add(atom.part);
    } else {
      const current = cuts.get(atom.part);
      cuts.set(
        atom.part,
        current
          ? [Math.min(current[0], atom.start), Math.max(current[1], atom.end)]
          : [atom.start, atom.end],
      );
    }
  });
  const kept: MathPart[] = [];
  parts.forEach((part, index) => {
    if (dropped.has(index)) {
      return;
    }
    const range = cuts.get(index);
    if (!range || part.type !== "text") {
      kept.push(part);
      return;
    }
    const value = part.value.slice(0, range[0]) + part.value.slice(range[1]);
    if (value.trim() !== "") {
      kept.push({ type: "text", value });
    }
  });
  return tidyEchoRemains(joinParts(kept));
}

/**
 * 公式行的原文 → 认得出模型回显的样子：字与字之间空白多寡不拘（版面上 "∑ i∈Y" 拼行时是 "∑i∈Y"），
 * 减号的几种写法不拘。
 */
function echoBody(echo: string): string {
  return [...echo.trim()]
    .filter((ch) => !/\s/.test(ch))
    .map((ch) => ch.replace(/[.*+?^${}()|[\]\\]/, "\\$&").replace(/[−–—]/, "[-−–—]"))
    .join(String.raw`\s*`);
}

/** 译文头尾上回显的公式行去掉（后面紧跟的逗号、冒号也一并去掉，那是接着写的句子前多出来的）。 */
function stripEcho(text: string, echo: string): string {
  const body = echoBody(echo);
  if (body === "") {
    return text;
  }
  const head = new RegExp(String.raw`^\s*${body}\s*[，,、：:]?`, "u");
  const tail = new RegExp(String.raw`[，,、：:]?\s*${body}\s*$`, "u");
  let out = text;
  for (let round = 0; round < 3 && head.test(out); round += 1) {
    out = out.replace(head, "");
  }
  for (let round = 0; round < 3 && tail.test(out); round += 1) {
    out = out.replace(tail, "");
  }
  return out;
}

/**
 * 译文开头照抄的段首编号：`[^2]`、`[2]`、`2`、`²` 其一，后面跟着的空格 / 顿号 / 冒号一并算。
 * 编号后面直接跟数字的不算（"2.5 倍"里的 2 不是编号）。
 */
function leadingMarkerPattern(marker: string): RegExp {
  const sup = superscriptOf(marker);
  return new RegExp(
    String.raw`^\s*(?:\[\^?${marker}\]|${sup}|${marker}(?![\d])(?!\.?\d))(?:\s|[,，、;；:：)）]|[.．](?!\d))*`,
    "u",
  );
}

/** 原文里贴在句末 / 词尾的上标编号（"relation type.1"、"max(0, ·).2"）：有哪几个数。 */
function gluedMarkersOf(source: string): Set<string> {
  const digits = new Set<string>();
  for (const match of source.matchAll(/[.)\]](\d{1,2})(?![\d])/g)) {
    digits.add(match[1]!);
  }
  return digits;
}

/** 译文中跟着句末标点的编号（"关系类型。1"、"…。² "）：与原文里贴着的编号对得上就排成上标。 */
const BODY_MARKER = /([。．.！？!?…）)])([⁰¹²³⁴⁵⁶⁷⁸⁹]+|\d{1,2})(?=[\s，,。．.）)]|$)/gu;

function withBodyMarkers(text: string, digits: Set<string>): MathPart[] {
  const parts: MathPart[] = [];
  let cursor = 0;
  for (const match of text.matchAll(BODY_MARKER)) {
    const at = match.index;
    const raw = match[2]!;
    const number = /[⁰¹²³⁴⁵⁶⁷⁸⁹]/u.test(raw) ? digitsOfSuperscript(raw) : raw;
    if (at === undefined || !digits.has(number)) {
      continue;
    }
    const punctuationEnd = at + match[1]!.length;
    if (punctuationEnd > cursor) {
      parts.push({ type: "text", value: text.slice(cursor, punctuationEnd) });
    }
    parts.push({ type: "sup", value: number });
    cursor = at + match[0]!.length;
  }
  if (cursor < text.length) {
    parts.push({ type: "text", value: text.slice(cursor) });
  }
  return parts;
}

/**
 * 上屏的片段：正文 / 行内公式照 scanMath 切；正文里跟着句末标点的脚注编号排成上标（与原文里
 * 贴着的编号对得上才算）；段首带编号的块（脚注、单位行）开头按上标排那个编号——
 * 原文里它本来就是上标，译文里不再当正文（v0.4.6 验收第 4 条："2 注意" → "² 注意"）。
 */
function partsOfSlice(slice: string, block: LayoutBlock): MathPart[] {
  const digits = gluedMarkersOf(block.sourceText);
  const parts = scanMath(slice).flatMap((part) =>
    part.type === "text" ? withBodyMarkers(part.value, digits) : [part],
  );
  const marker = block.footnote ?? null;
  return marker === null
    ? parts
    : [{ type: "sup", value: marker }, { type: "text", value: " " }, ...parts];
}
