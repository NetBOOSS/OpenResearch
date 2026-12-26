/**
 * 译文按原版式覆盖（三期 R3/T1）的几何纯函数：
 * 文本行 → 行矩形 → 段落盒（bbox 聚合）、栏切分、遮白矩形、译文块字号自适应。
 *
 * 坐标一律 PDF 用户空间（原点左下、y 向上，与 src/reader/text.ts 的行一致），
 * 不依赖 PDF 对象与 DOM，可单测；渲染层（src/components/reader/TranslatedPageLayer.vue）再用 viewport
 * 换算成屏幕坐标。
 */
import type { Line, PlacedParagraph } from "./text";

/** 用户空间矩形（y 向上，所以 top > bottom）。 */
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** 一行文字的覆盖矩形 + 字号。 */
export interface LineBox {
  text: string;
  /** 行内最大字号（PDF 单位）。 */
  size: number;
  box: Box;
}

/** 栏带（用户空间 x 区间）。 */
export interface Column {
  left: number;
  right: number;
}

/** 一个可遮白 / 可放译文的块：段落（或其栏内片段）的几何。 */
export interface ParagraphBox {
  /** 所属段落的原文（同一段被栏切成几块时，译文按面积比分给各块）。 */
  text: string;
  box: Box;
  lines: LineBox[];
  /** 成员行字号的中位数（译文最大字号的基准）。 */
  size: number;
  /** 所属栏；null = 跨栏行自成的块（标题、跨栏图表题注）。 */
  column: Column | null;
}

/**
 * 行的覆盖矩形：上沿 = 基线 + 字号（容下上伸部与上标），下沿 = 基线 − 0.25×字号（下伸部）。
 * 横向取行的真实范围（text.ts 的 `left` / `right`）；没有时退回 `x` / `endX`。
 */
export function lineBoxOf(line: Line): LineBox {
  return {
    text: line.text,
    size: line.size,
    box: {
      left: line.left ?? line.x,
      right: line.right ?? line.endX,
      top: line.y + line.size,
      bottom: line.y - line.size * 0.25,
    },
  };
}

/** bbox 聚合：若干矩形的联合矩形；空集时 null。 */
export function unionBox(boxes: Box[]): Box | null {
  if (boxes.length === 0) {
    return null;
  }
  let left = Infinity;
  let top = -Infinity;
  let right = -Infinity;
  let bottom = Infinity;
  for (const box of boxes) {
    left = Math.min(left, box.left);
    top = Math.max(top, box.top);
    right = Math.max(right, box.right);
    bottom = Math.min(bottom, box.bottom);
  }
  return { left, top, right, bottom };
}

// ---------- 栏切分 ----------

/** 行首 / 行尾坐标聚簇的容差（PDF 单位，约半个字符宽）：缩进、对齐抖动都并进同一簇。 */
const EDGE_TOLERANCE = 2.2;
/** 一条栏带至少这么宽（占页宽的比例）：表格列、公式编号位比它窄，成不了栏。 */
const MIN_COLUMN_WIDTH = 0.18;
/** 栏带至少要「装下」这么多比例的行：孤立的少数行不当作栏。 */
const MIN_COLUMN_SUPPORT = 0.05;
/** 判定一行落在某条栏带里时，左右各放的容差。 */
const COLUMN_TOLERANCE = 3;

/** 相邻差 ≤ tolerance 的坐标并成一簇，取簇内均值；只要出现 ≥ minCount 次的簇。 */
function frequentEdgeClusters(values: number[], tolerance: number, minCount: number): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const clusters: Array<{ sum: number; count: number }> = [];
  for (const value of sorted) {
    const last = clusters[clusters.length - 1];
    if (last && value - last.sum / last.count <= tolerance) {
      last.sum += value;
      last.count += 1;
    } else {
      clusters.push({ sum: value, count: 1 });
    }
  }
  return clusters.filter((c) => c.count >= minCount).map((c) => c.sum / c.count);
}

/**
 * 栏切分：从行矩形推栏带。思路与 text.ts 认栏边界的 frequentEdges 一致——
 * 栏的行首 / 行尾会聚在同一坐标上。行首簇 × 行尾簇配对成带（一栏 =「很多行从这里
 * 起排、排到那里」），按「两端都贴住簇的行数」取每个行首簇的最佳行尾——两端齐贴的
 * 行数才是栏的证据，光看最近会被栏内的表格列 / 缩进块骗到。最后合并相互重叠的带
 * （缩进块与正文同栏），去掉装不下几行的带（孤立的噪音）。
 */
export function detectColumns(lines: LineBox[], pageWidth: number): Column[] {
  if (lines.length === 0 || pageWidth <= 0) {
    return [];
  }
  const minCount = 2;
  const lefts = frequentEdgeClusters(
    lines.map((line) => line.box.left),
    EDGE_TOLERANCE,
    minCount,
  );
  const rights = frequentEdgeClusters(
    lines.map((line) => line.box.right),
    EDGE_TOLERANCE,
    minCount,
  );
  const matchTolerance = EDGE_TOLERANCE * 2;
  const minWidth = pageWidth * MIN_COLUMN_WIDTH;
  const bands: Column[] = [];
  for (const left of lefts) {
    // 这个行首簇的最佳行尾：两端都贴住簇的行数最多的一对（至少两条行才算数）。
    let best: { right: number; score: number } | null = null;
    for (const right of rights) {
      if (right < left + minWidth) {
        continue;
      }
      const score = lines.filter(
        (line) =>
          Math.abs(line.box.left - left) <= matchTolerance &&
          Math.abs(line.box.right - right) <= matchTolerance,
      ).length;
      if (score >= minCount && (best === null || score > best.score)) {
        best = { right, score };
      }
    }
    if (best) {
      bands.push({ left, right: best.right });
    }
  }
  // 相互重叠 / 包含的带并成一条（正文栏与它里面的缩进块是同一栏）。
  const merged: Column[] = [];
  for (const band of bands.sort((a, b) => a.left - b.left)) {
    const last = merged[merged.length - 1];
    if (last && band.left <= last.right) {
      last.right = Math.max(last.right, band.right);
    } else {
      merged.push({ left: band.left, right: band.right });
    }
  }
  // 支持度：整条行矩形落在带里（留容差）的行数。装不下几行的带多半是噪音，去掉。
  const supported = merged.filter(
    (band) =>
      lines.filter((line) => columnOf(line, [band]) === band).length >=
      Math.max(minCount, Math.ceil(lines.length * MIN_COLUMN_SUPPORT)),
  );
  return supported.length > 0 ? supported : [];
}

/** 行属于哪条栏带：矩形完全落在带里（左右各留容差）；跨带的行返回 null（自成一块）。 */
function columnOf(line: LineBox, columns: Column[]): Column | null {
  for (const column of columns) {
    if (
      line.box.left >= column.left - COLUMN_TOLERANCE &&
      line.box.right <= column.right + COLUMN_TOLERANCE
    ) {
      return column;
    }
  }
  return null;
}

/**
 * 分块时行归哪条栏带：整条在带里的算；比带略宽几个点的（悬挂缩进、伸出去一截的公式）
 * 与某条带的重叠占到行宽七成以上也算——不然这种行会被拆成一块「不属于任何栏」的块，
 * 叠在它原来那个段落的块上面。真正横跨两栏的标题、题注重叠不到七成，仍然自成一块。
 */
function columnFor(line: LineBox, columns: Column[]): Column | null {
  const inside = columnOf(line, columns);
  if (inside) {
    return inside;
  }
  const width = line.box.right - line.box.left;
  if (width <= 0) {
    return null;
  }
  let best: Column | null = null;
  let bestOverlap = 0;
  for (const column of columns) {
    const overlap = Math.min(line.box.right, column.right) - Math.max(line.box.left, column.left);
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      best = column;
    }
  }
  return bestOverlap >= width * 0.7 ? best : null;
}

function medianSize(lines: LineBox[]): number {
  const sizes = lines.map((line) => line.size).sort((a, b) => a - b);
  return sizes[Math.floor(sizes.length / 2)] ?? 0;
}

/**
 * 段落 → 栏内块：成员行按所属栏分组（同一栏的行合成一块，块序 = 首行的先后）。
 * 正常两栏论文的段落本来就不跨栏（分段启发式在换栏的纵向跳变处已切开）；
 * 这里兜的是文字流跨栏续排、pdf.js 条目乱序把两栏并进一段、以及跨栏元素混进段落
 * 这几类底——每块单独遮白 / 覆盖，矩形就不会横跨两栏。段内的纵向大缺口不用担心：
 * 分段启发式在那儿就把段落切开了，一个段落里不会横跨整块的图。
 */
export function splitParagraphByColumns(
  paragraph: Pick<PlacedParagraph, "text" | "lines">,
  columns: Column[],
): ParagraphBox[] {
  const groups = new Map<Column | null, { lines: LineBox[]; first: number }>();
  paragraph.lines.map(lineBoxOf).forEach((line, index) => {
    const column = columnFor(line, columns);
    // 比栏略宽、按重叠归进来的行：矩形收到栏里，别探到隔壁那一栏的文字上。
    const fitted =
      column && columnOf(line, columns) === null
        ? {
            ...line,
            box: {
              ...line.box,
              left: Math.max(line.box.left, column.left - COLUMN_TOLERANCE),
              right: Math.min(line.box.right, column.right + COLUMN_TOLERANCE),
            },
          }
        : line;
    const group = groups.get(column);
    if (group) {
      group.lines.push(fitted);
    } else {
      groups.set(column, { lines: [fitted], first: index });
    }
  });
  return [...groups.entries()]
    .sort((a, b) => a[1].first - b[1].first)
    .flatMap(([column, group]) => {
      const box = unionBox(group.lines.map((line) => line.box));
      return box
        ? [
            {
              text: paragraph.text,
              box,
              lines: group.lines,
              size: medianSize(group.lines),
              column,
            },
          ]
        : [];
    });
}

// ---------- 遮白 ----------

/** 遮白矩形四边外扩的边距（PDF 单位）。 */
export interface MaskPadding {
  x: number;
  y: number;
}

export const DEFAULT_MASK_PADDING: MaskPadding = { x: 1.2, y: 1.8 };

/**
 * 遮白矩形：逐行给，不给整段一块——段的联合矩形在文字绕排图 / 表时会盖到插图，
 * 逐行只盖自己那一行的条带，行与行之间的纵向空隙留给原版面。上下边距要盖过
 * 行距和上下标，左右盖到词间空隙为止。
 */
export function maskRects(lines: LineBox[], padding: MaskPadding = DEFAULT_MASK_PADDING): Box[] {
  return lines.map((line) => ({
    left: line.box.left - padding.x,
    right: line.box.right + padding.x,
    top: line.box.top + padding.y,
    bottom: line.box.bottom - padding.y,
  }));
}

// ---------- 字号自适应 ----------

export interface FontFitOptions {
  /** 译文行高（字号倍数）。 */
  lineHeight?: number;
  /** 最小可读字号：小于它宁可截断加「展开」，不再缩。 */
  minSize?: number;
  /** 字号上限（一般取原文字号：中文更密，不需要更大）。 */
  maxSize?: number;
  /** CJK 字符宽 ÷ 字号（汉字是全角，≈ 1）。 */
  cjkWidth?: number;
  /** 拉丁字符宽 ÷ 字号（平均，含空格与标点）。 */
  latinWidth?: number;
}

export interface FontFit {
  /** 采用的字号（PDF 单位）。 */
  fontSize: number;
  /** 按这个字号折行估出的行数。 */
  lines: number;
  /** 折行后放不下（已到最小字号还放不下）：截断 + 「展开」。 */
  overflow: boolean;
}

const DEFAULT_FONT_FIT: Required<FontFitOptions> = {
  lineHeight: 1.5,
  minSize: 5,
  maxSize: Infinity,
  cjkWidth: 1.02,
  latinWidth: 0.52,
};

/** 平均字符宽 ÷ 字号：按文本里 CJK / 拉丁的比例加权。 */
function averageCharRatio(text: string, cjkWidth: number, latinWidth: number): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code >= 0x2e80 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7aff)) {
      cjk += 1;
    } else if (ch !== "\n") {
      other += 1;
    }
  }
  const total = cjk + other;
  if (total === 0) {
    return latinWidth;
  }
  return (cjk * cjkWidth + other * latinWidth) / total;
}

/** 按字号 fs 折行估行数：显式换行各自算，每行按平均字宽装。 */
function estimateLines(text: string, fontSize: number, width: number, charRatio: number): number {
  const perLine = Math.max(1, Math.floor(width / (fontSize * charRatio)));
  return text
    .split("\n")
    .reduce((count, segment) => count + Math.max(1, Math.ceil(segment.length / perLine)), 0);
}

/**
 * 译文块字号：块高固定（原版式的段落矩形），找一个放得下的最大字号——
 * 从上限（原文字号）往下试到最小可读字号；最小字号还放不下就截断加「展开」。
 * 译文短时字号不放大（顶多留白），保证页面观感与原文一致。
 */
export function fitFontSize(box: Box, text: string, options: FontFitOptions = {}): FontFit {
  const opts = { ...DEFAULT_FONT_FIT, ...options };
  const width = box.right - box.left;
  const height = box.top - box.bottom;
  if (width <= 0 || height <= 0 || text.trim() === "") {
    return { fontSize: opts.minSize, lines: 0, overflow: false };
  }
  const charRatio = averageCharRatio(text, opts.cjkWidth, opts.latinWidth);
  // 行数随字号阶跃变化，从大到小按 0.25pt 步进扫一遍取最大可行值（spike 精度足够）。
  const top = Math.max(opts.minSize, opts.maxSize);
  let best: FontFit | null = null;
  for (let fontSize = top; fontSize >= opts.minSize; fontSize -= 0.25) {
    const lines = estimateLines(text, fontSize, width, charRatio);
    if (lines * fontSize * opts.lineHeight <= height) {
      best = { fontSize, lines, overflow: false };
      break;
    }
  }
  if (best) {
    return best;
  }
  const lines = estimateLines(text, opts.minSize, width, charRatio);
  return { fontSize: opts.minSize, lines, overflow: true };
}
