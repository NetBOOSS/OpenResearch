<script setup lang="ts">
/**
 * 排版保真视图的单页覆盖层（三期 R3/T1）：画在原页画布上面——
 * 有译文的块逐行遮白（图表 / 公式 / 表格的行间空隙留给底图），译文按段落矩形原位覆盖，
 * 字号按 DOM 实测自适应块高；放不下的先收字号，收到最小可读字号还放不下就把块往下加高
 * （R7/F5 起不设上限：宁可块加高也不许断句），只有加到页底都装不下才截断 +「展开」浮层；
 * 没有译文的块原文照常显示，只给一个微弱的「待译 / 译中」角标。译文里的行内公式（`$…$`）用 KaTeX 排。
 * 脚注 / 单位编号（sup 片段）按上标排，不并入正文、不撑行高。
 * 几何与译文对位是纯函数（src/reader/translateLayout.ts），这里只做渲染与交互；
 * 坐标是 PDF 用户空间（y 向上），按 scale 换算成屏幕像素。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { enhanceRendered } from "../../ai/render";
import type { HighlightColor } from "../../api/highlights";
import AppIcon from "../common/AppIcon.vue";
import type { MathPart } from "../../ai/mathSpans";
import {
  blockViewOf,
  layoutPerf,
  type PageLayout,
  type SegmentState,
} from "../../reader/translateLayout";
import "katex/dist/katex.min.css";

/** 选区级底色（P5B2/C2）：一条原文底色盖住了本块译文的这些子范围（清洗后译文的偏移）。 */
export interface TranslatedTint {
  color: HighlightColor;
  ranges: Array<[number, number]>;
}

/** 一个译文块上挂的标记（R6-B/D3、P5B2/C2，由 PdfReader 按原文锚算好）：备注条数与底色子范围。 */
export interface TranslatedBlockMark {
  notes: number;
  tints: TranslatedTint[];
}

const props = defineProps<{
  layout: PageLayout;
  scale: number;
  segments: SegmentState[];
  /** 这一页各译文块上的标记（备注角标 / 底色淡染），没有就空着不传。 */
  marks?: Record<string, TranslatedBlockMark>;
}>();

interface ScreenRect {
  left: string;
  top: string;
  width: string;
  height: string;
}

/** 用户空间矩形 → 页面内的像素定位（PDF 的 y 向上，页面的 top 在屏幕上是 0）。 */
function rectStyle(box: { left: number; right: number; top: number; bottom: number }): ScreenRect {
  const scale = props.scale;
  return {
    left: `${round((box.left - props.layout.pageLeft) * scale)}px`,
    top: `${round((props.layout.pageTop - box.top) * scale)}px`,
    width: `${round((box.right - box.left) * scale)}px`,
    height: `${round((box.top - box.bottom) * scale)}px`,
  };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function badgeStyle(row: BlockRow): Record<string, string> {
  return {
    left: row.rect.left,
    top: `calc(${row.rect.top} - 0.9em)`,
  };
}

interface BlockRow {
  key: string;
  rect: ScreenRect;
  masks: ScreenRect[];
  /** 估算出来的字号（像素）：每次量 DOM 之前先回到它。 */
  fontSizePx: number;
  /** 最小可读字号（像素）：按 DOM 实测往回收字号时，收到这里为止。 */
  minFontPx: number;
  text: string;
  /** 上屏片段按底色范围切开后的呈现（P5B2/C2）：每片带一种底色（或没有）。 */
  content: Array<{ part: MathPart; tint: HighlightColor | null }>;
  /** 「展开」浮层里给的整段译文，同样切成片段。 */
  fullParts: MathPart[];
  badge: "pending" | "running" | null;
  estimatedTruncated: boolean;
  /** 原文一行的块（R7/F8）：译文也按一行横排，宽度放不下走右缘截断。 */
  oneLine: boolean;
  /** 这一块挂的标记（R6-B/D3）：备注角标 / 底色淡染。 */
  mark: TranslatedBlockMark | null;
}

/** 应用耗时（性能读数，写进 layoutPerf；只量 JS 的译文对位与字号计算，不含 DOM 提交）。 */
const applyMs = ref(0);
/** 单页覆盖的总耗时（性能读数）：从重算开始，到公式排完、DOM 量完、字号收完为止。 */
const overlayMs = ref(0);
const rows = ref<BlockRow[]>([]);

/** 一个片段在上屏文字里占的长度：公式按 `$…$` / `$$…$$` 记号计（与 translateLayout 的拼法一致），上标记号按它的数字计。 */
function partLength(part: MathPart): number {
  return part.type === "math" ? part.value.length + (part.display ? 4 : 2) : part.value.length;
}

/** 译文偏移 `[from, to)` 落在哪条底色里（没有返回 null）。 */
function tintAt(tints: TranslatedTint[], from: number, to: number): HighlightColor | null {
  for (const tint of tints) {
    if (tint.ranges.some(([start, end]) => start < to && from < end)) {
      return tint.color;
    }
  }
  return null;
}

/**
 * 按底色范围把上屏片段切开（P5B2/C2）：正文在范围的端点处切段、带底色的包成行内 mark；
 * 公式片段整条按覆盖染色（不去切 KaTeX 渲染出来的文字）。
 */
function contentPieces(parts: MathPart[], tints: TranslatedTint[]): BlockRow["content"] {
  if (tints.length === 0) {
    return parts.map((part) => ({ part, tint: null }));
  }
  const pieces: BlockRow["content"] = [];
  let offset = 0;
  for (const part of parts) {
    const start = offset;
    const length = partLength(part);
    offset += length;
    if (part.type === "math" || part.type === "sup") {
      pieces.push({ part, tint: tintAt(tints, start, offset) });
      continue;
    }
    const cuts = [start, offset];
    for (const tint of tints) {
      for (const [from, to] of tint.ranges) {
        if (from > start && from < offset) cuts.push(from);
        if (to > start && to < offset) cuts.push(to);
      }
    }
    cuts.sort((a, b) => a - b);
    for (let index = 0; index + 1 < cuts.length; index += 1) {
      const from = cuts[index]!;
      const to = cuts[index + 1]!;
      if (to <= from) continue;
      pieces.push({
        part: { type: "text", value: part.value.slice(from - start, to - start) },
        tint: tintAt(tints, from, to),
      });
    }
  }
  return pieces;
}

/**
 * 译文对位与字号都是即算即用：段落状态一变（缓存读出、某段译完、单段重译）整个重算一遍。
 * 几何（遮白矩形、块位置）来自 props.layout，是建好的，这里只按 scale 换算成像素。
 * 放在 watcher 里而不是 computed：这里会写性能读数，别让读数触发重算。
 */
function rebuild() {
  const started = performance.now();
  const built = props.layout.blocks.map((block) => {
    const view = blockViewOf(block, props.segments);
    const rect = rectStyle(block.rect);
    const mark = props.marks?.[block.key] ?? null;
    return {
      key: block.key,
      rect,
      masks: view.text === "" ? [] : block.masks.map((mask) => rectStyle(mask)),
      fontSizePx: round(view.fontSize * props.scale),
      minFontPx: round(view.minFontSize * props.scale),
      text: view.text,
      content: contentPieces(view.parts, mark?.tints ?? []),
      fullParts: view.fullParts,
      badge: view.badge,
      estimatedTruncated: view.truncated,
      oneLine: view.oneLine,
      mark,
    };
  });
  applyMs.value = Math.round((performance.now() - started) * 100) / 100;
  layoutPerf.applyMs[props.layout.pageNumber] = applyMs.value;
  rows.value = built;
}

watch(
  () => [props.layout, props.scale],
  () => rebuild(),
  { immediate: true },
);
// 段落状态在 store 里原地改（某段译完只改那一项），要深着看。
watch(
  () => props.segments,
  () => rebuild(),
  { deep: true },
);
// 标记（备注 / 底色）是按原文锚另算的：变了也重算一遍行。
watch(
  () => props.marks,
  () => rebuild(),
);

/** 有译文的块的遮白矩形（没译文的块不遮白，原文留在画布上）。 */
const visibleMasks = computed(() => rows.value.flatMap((row) => row.masks));

// ---------- 按 DOM 实测收字号、判截断 ----------
/** null = 量不了（还没排上版、测试环境）；否则是确实放不下的块。 */
const overflow = ref<Record<string, boolean> | null>(null);
const rootEl = ref<HTMLElement | null>(null);

/**
 * 实测收下来的字号（px，按块）。渲染按它出 font-size——不能只在 DOM 上改：收完之后的重渲染
 * 会把 :style 绑定上的估算字号原样写回去（Vue 的样式绑定每次都整份重设），手改的字号活不过
 * 那一帧。R6-B/D5 把估算的高度预算加倍之后，估算字号就是原文字号，全靠这一步往回收——
 * 收了又被写回去，owner 的 Grounding 论文在真窗口里 387 块有 324 块是按原文字号裁掉的
 * （R7/F5，owner 意见 5「译文腰斩」）。
 */
const fittedPx = ref<Record<string, number>>({});

/** 这一块被加高到多少像素（R6-B/D5 高度预算）；没加高的块不在表里。 */
const grownPx = ref<Record<string, number>>({});

/**
 * 小幅加高的块（R7/F5）：只多出不到四分之一行——单行块的一行行高（1.5 倍字号装不进原版
 * 1.25 倍字号的行框）、带行内公式的行。这种不缩字号（标题、短句缩到七成五比正文小一圈），
 * 直接把块加高那两三像素；透明、不补白（多出来的那一截是行间空隙，底下没有要盖的字）。
 */
const stretchedKeys = ref<Set<string>>(new Set());

/** 一块的实测结果。 */
interface BlockFit {
  /** 估算字号（块上 data-font 的值）。 */
  estimate: number;
  /** 实测收下来的字号。 */
  size: number;
  /** 加高到多少像素；不加高就没有。 */
  height?: number;
  /** 小幅加高（透明）；否则是加高补白。 */
  small?: boolean;
  /** 加到页底也放不下：截断 +「展开」。 */
  truncated?: boolean;
  /** 右缘截断（R7/F8）：原文一行的块宽度放不下，横排截断 +「展开」。 */
  truncX?: boolean;
}

/** 二分找「放得下的最大字号」的步数：估算 9px、最小 4.5px 的块，六步收到 0.09px 以内。 */
const FIT_STEPS = 6;

/**
 * 逐块量、收字号（R7/F5 的口径：不许断句；R7/F8 的口径：不许蚂蚁字）：
 * 1. 按起始字号量；放得下就完了。
 * 2. 只差不到四分之一行：小幅加高（stretched），字号不动。
 * 3. 否则往回收字号：在最小可读字号（R7/F8 起是原文的 0.5 倍）与起始字号之间二分，找放得下的
 *    最大字号。早先按「可见高 ÷ 内容高」一步收——字一小米数变少时这一步收过头（两行并成
 *    一行的块一下收到四成字号，owner 的 Grounding 论文里有三十来块收到 3.5–4.7px，没法看）。
 * 4. 多行块最小字号还放不下：把块往下加高到装得下为止（不设上限——宁可块加高也不许断句），
 *    补白底（grown）；只有加到页底都装不下才算截断。
 * 5. 原文一行的块（R7/F8，PM 拍板）：译文一行横排不折行（.single-line），量的是宽度——
 *    宽度放不下就收字号，收到 0.5 倍下限还放不下不再缩也不加高，右缘截断（truncated-x）
 *    +「展开」角标，蚂蚁字到此为止。
 *
 * 量的时候直接往 DOM 上写候选字号；写一遍、读一遍分开做（所有块一起写、再一起读），
 * 一轮下来浏览器只排十来次版。结果经 fittedPx / grownPx 交给渲染落到 DOM 上。
 *
 * `previous`：上一轮收下来的结果（复查时用它当起始字号）；第一轮传空表，从估算字号起。
 */
function measureBlocks(
  blocks: HTMLElement[],
  previous: Map<string, BlockFit>,
): Map<string, BlockFit> {
  interface Pending {
    el: HTMLElement;
    key: string;
    estimate: number;
    min: number;
    client: number;
    /** 原文一行的块：可见宽（横排时放不放得下看宽度，不看高度）。 */
    clientWidth: number;
    oneLine: boolean;
    size: number;
    height: number;
    /** 一行块的横排内容宽。 */
    width: number;
    /** 已知放得下的最大字号 / 已知放不下的最小字号。 */
    low: number;
    high: number;
    /** 起始字号下只差不到四分之一行：小幅加高，字号不动。 */
    small: boolean;
  }
  const fits = new Map<string, BlockFit>();
  const pending: Pending[] = [];
  for (const el of blocks) {
    const client = el.clientHeight;
    if (client === 0) {
      continue; // 没排上版（测试环境）：按估算走。
    }
    const key = el.dataset.block ?? "";
    pending.push({
      el,
      key,
      estimate: Number(el.dataset.font ?? "0"),
      min: Number(el.dataset.minFont ?? "0"),
      client,
      clientWidth: el.clientWidth,
      oneLine: el.dataset.oneLine === "1",
      size: previous.get(key)?.size ?? Number(el.dataset.font ?? "0"),
      height: 0,
      width: 0,
      low: 0,
      high: 0,
      small: false,
    });
  }
  const write = (items: Pending[], size: (item: Pending) => number) => {
    for (const item of items) {
      item.size = round(size(item));
      item.el.style.fontSize = `${item.size}px`;
    }
  };
  const read = (items: Pending[]) => {
    for (const item of items) {
      item.height = item.el.scrollHeight;
      if (item.oneLine) {
        item.width = item.el.scrollWidth;
      }
    }
  };
  const fitsIn = (item: Pending) =>
    item.oneLine
      ? item.width <= item.clientWidth && item.height <= item.client + 1
      : item.height <= item.client + 1;

  // 1) 起始字号：写一遍、读一遍。
  write(pending, (item) => item.size);
  read(pending);
  for (const item of pending) {
    // 小幅加高只收「高度差半行」的块；一行块宽度放不下的走收字号（横向的事加高解决不了）。
    item.small =
      !fitsIn(item) &&
      (!item.oneLine || item.width <= item.clientWidth + 1) &&
      item.height - item.client <= item.size * 0.25 + 2;
  }
  const shrink = pending.filter(
    (item) => !fitsIn(item) && !item.small && item.size > item.min + 0.05,
  );
  // 2) 先试最小字号：放得下的才有得挑；放不动的就停在最小字号上（多行块交给加高、
  //    一行块交给右缘截断）。
  write(shrink, (item) => item.min);
  read(shrink);
  const bisect = shrink.filter(fitsIn);
  for (const item of bisect) {
    item.low = item.min;
    item.high = previous.get(item.key)?.size ?? item.estimate;
  }
  // 3) 二分：每一步所有块一起写、一起读。
  for (let step = 0; step < FIT_STEPS; step += 1) {
    const open = bisect.filter((item) => item.high - item.low > 0.1);
    if (open.length === 0) {
      break;
    }
    write(open, (item) => (item.low + item.high) / 2);
    read(open);
    for (const item of open) {
      if (fitsIn(item)) {
        item.low = item.size;
      } else {
        item.high = item.size;
      }
    }
  }
  write(bisect, (item) => item.low);
  read(bisect);

  const pageHeight = (props.layout.pageTop - props.layout.pageBottom) * props.scale;
  for (const item of pending) {
    const fit: BlockFit = { estimate: item.estimate, size: item.size };
    if (item.oneLine) {
      // 一行的块横排：宽度放不下（字号已到下限）→ 右缘截断 +「展开」，不加高、不再缩。
      // 宽度判定不留 +1 的富余（高度留）：溢出护栏按「有字的盒子内容比盒子宽」抓横向硬切，
      // 一行块放行过就得是整行真的放得下。
      if (item.width > item.clientWidth) {
        fit.truncated = true;
        fit.truncX = true;
      } else if (item.height > item.client + 1) {
        // 宽度放得下、只是行框比原版行框高一点：小幅加高。
        fit.height = round(Math.min(item.height + 2, pageHeight - item.el.offsetTop - 1));
        fit.small = true;
        if (item.height > fit.height + 1) {
          fit.truncated = true;
        }
      }
      fits.set(item.key, fit);
      continue;
    }
    if (item.height > item.client + 1) {
      // 块的定位是译文层里的绝对坐标：到页底还有多少就是页高减块顶。
      const want = Math.min(item.height + 2, pageHeight - item.el.offsetTop - 1);
      if (want > item.client + 1) {
        fit.height = round(want);
        fit.small = item.small || item.height - item.client <= item.size * 0.25 + 2;
      }
      if (item.height > (fit.height ?? item.client) + 1) {
        fit.truncated = true;
      }
    }
    fits.set(item.key, fit);
  }
  return fits;
}

/** 把一轮实测的结果交给渲染（响应式：渲染按它出字号与高度；refit 不靠手改 DOM 留结果）。 */
function applyFits(fits: Map<string, BlockFit>): void {
  const fitted: Record<string, number> = {};
  const grown: Record<string, number> = {};
  const stretched = new Set<string>();
  const found: Record<string, boolean> = {};
  const truncX = new Set<string>();
  for (const [key, fit] of fits) {
    if (fit.size !== fit.estimate) {
      fitted[key] = fit.size;
    }
    if (fit.height !== undefined) {
      grown[key] = fit.height;
      if (fit.small) {
        stretched.add(key);
      }
    }
    if (fit.truncated) {
      found[key] = true;
    }
    if (fit.truncX) {
      truncX.add(key);
    }
  }
  fittedPx.value = fitted;
  grownPx.value = grown;
  stretchedKeys.value = stretched;
  truncXKeys.value = truncX;
  overflow.value = fits.size > 0 ? found : null;
}

/** 最新一次 refit 的票号：过了时的那一趟在 await 之后发现票号变了就停手，别拿旧读数覆盖新的。 */
let refitTicket = 0;

/**
 * 估算的字号只是初值（公式宽度、中英混排都估不准）：进 DOM 之后逐块量、收字号（见 measureBlocks）。
 *
 * 收完之后按实际渲染复查（R7/F5「按实际渲染自适应」）：结果交给渲染、等它落定，再读一遍
 * 每一块的真实排版；还有装不下的（量完之后字体才换上来——KaTeX 的网络字体、回退字体换成
 * 系统字体——行数就变了）就再收一轮。最多两轮，每轮只会让装不下的块更装得下。
 */
async function refit() {
  const started = performance.now();
  const ticket = ++refitTicket;
  await nextTick();
  const stage = rootEl.value;
  if (!stage || ticket !== refitTicket) {
    return;
  }
  // 先把公式排出来再量：公式的宽高和源码长度不是一回事。
  enhanceRendered(stage);
  const blocks = [...stage.querySelectorAll<HTMLElement>("[data-block]")];
  // 第一轮从估算字号起量（上一轮收过的不能留下来）。
  const fits = measureBlocks(blocks, new Map());
  applyFits(fits);
  for (let pass = 0; pass < 2; pass += 1) {
    await nextTick();
    if (ticket !== refitTicket) {
      return;
    }
    const stale = blocks.filter(
      (el) =>
        fits.has(el.dataset.block ?? "") &&
        (el.scrollHeight > el.clientHeight + 1 ||
          (el.dataset.oneLine === "1" && el.scrollWidth > el.clientWidth)),
    );
    if (stale.length === 0) {
      break;
    }
    // 还装不下的块从这一轮收下来的字号起再收一遍（字号只降不升），其余的块不动。
    for (const [key, fit] of measureBlocks(stale, fits)) {
      fits.set(key, fit);
    }
    applyFits(fits);
  }
  overlayMs.value = Math.round((performance.now() - started) * 100) / 100;
  layoutPerf.overlayMs[props.layout.pageNumber] = overlayMs.value;
}

watch([rows, () => props.scale], () => {
  void refit();
});
void refit();

// 字体换上来之后行数会变（KaTeX 的公式字体是网络字体，没到之前先按回退字体排）：到了再量一遍。
function onFontsLoaded() {
  void refit();
}

onMounted(() => {
  document.fonts?.addEventListener?.("loadingdone", onFontsLoaded);
});

onBeforeUnmount(() => {
  refitTicket += 1;
  document.fonts?.removeEventListener?.("loadingdone", onFontsLoaded);
});

/** 量得到 DOM 就听 DOM 的；量不到（测试环境）才用估算。 */
const isTruncated = (row: BlockRow) =>
  overflow.value === null ? row.estimatedTruncated : overflow.value[row.key] === true;

/** 右缘截断（R7/F8）：淡化方向改横向（CSS 里 truncated-x 盖过 truncated 的纵向渐变）。 */
const truncXKeys = ref<Set<string>>(new Set());
const isTruncX = (row: BlockRow): boolean => truncXKeys.value.has(row.key);

/** 这一块被加高到多少像素（没有返回 undefined）。 */
const grownOf = (key: string): number | undefined => grownPx.value[key];

/** 小幅加高（R7/F5）：只多出不到四分之一行，不缩字号。 */
const isStretched = (row: BlockRow): boolean => stretchedKeys.value.has(row.key);

/** 块的定位样式：加高过的块用加高后的高度，字号用实测收下来的那个（渲染走响应式）。 */
function blockStyle(row: BlockRow): Record<string, string> {
  const grown = grownOf(row.key);
  return {
    ...row.rect,
    height: grown !== undefined ? `${grown}px` : row.rect.height,
    "font-size": `${fittedPx.value[row.key] ?? row.fontSizePx}px`,
  };
}

/**
 * 窄到放不下「展开」按钮本身的块（跨栏切块分出来的窄条、单字符的碎片）不摆按钮：
 * 按钮比块还宽会探出块的裁剪框外（溢出护栏，R5-B/B1 起译文页自己适宽，右栏更窄后出现）。
 * 完整译文仍看得到：切块的份额与相邻块首尾相接。
 */
const canExpand = (row: BlockRow) => parseFloat(row.rect.width) >= 44;

// ---------- 「展开」浮层 ----------
const expandedKey = ref<string | null>(null);
const expandedRow = computed(() => rows.value.find((row) => row.key === expandedKey.value) ?? null);

function toggleExpanded(key: string) {
  expandedKey.value = expandedKey.value === key ? null : key;
}

// 浮层里的公式也是挂进 DOM 之后才排的。
watch(expandedKey, () => {
  void nextTick(() => {
    if (rootEl.value) {
      enhanceRendered(rootEl.value);
    }
  });
});

const popoverStyle = computed(() => {
  const row = expandedRow.value;
  if (!row) {
    return {};
  }
  const pageWidthPx = props.layout.pageWidth * props.scale;
  const width = Math.min(380, pageWidthPx - 16);
  return {
    left: `${Math.max(8, Math.min(parseFloat(row.rect.left), pageWidthPx - width - 8))}px`,
    top: row.rect.top,
    width: `${width}px`,
  };
});
</script>

<template>
  <div
    ref="rootEl"
    class="translate-page-layer"
    :data-testid="`translate-layer-${layout.pageNumber}`"
    :data-apply-ms="applyMs"
    :data-overlay-ms="overlayMs"
    :data-build-ms="layoutPerf.buildMs"
    :data-blocks="rows.length"
    :data-text-blocks="rows.filter((row) => row.text !== '').length"
  >
    <div
      v-for="(mask, index) in visibleMasks"
      :key="`mask-${index}`"
      class="translate-mask"
      :style="mask"
    ></div>

    <template v-for="row in rows" :key="row.key">
      <span
        v-if="row.badge !== null"
        class="translate-badge"
        :class="row.badge"
        :style="badgeStyle(row)"
        :data-testid="`translate-badge-${row.badge}`"
      >
        {{ row.badge === "running" ? "译中…" : "待译" }}
      </span>
      <div
        v-if="row.text !== ''"
        :data-block="row.key"
        :data-font="row.fontSizePx"
        :data-min-font="row.minFontPx"
        :data-one-line="row.oneLine ? '1' : undefined"
        class="translate-block"
        :class="{
          truncated: isTruncated(row),
          'truncated-x': isTruncX(row),
          'single-line': row.oneLine,
          grown: grownOf(row.key) !== undefined && !isStretched(row),
          stretched: isStretched(row),
        }"
        :style="blockStyle(row)"
      >
        <template v-for="(piece, pieceIndex) in row.content" :key="pieceIndex"
          ><span
            v-if="piece.part.type === 'math'"
            class="math"
            :class="piece.tint ? `tint-${piece.tint}` : ''"
            :data-tex="piece.part.value"
            :data-display="piece.part.display ? '1' : undefined"
          ></span
          ><sup
            v-else-if="piece.part.type === 'sup'"
            class="translate-fn"
            :class="piece.tint ? `tint-${piece.tint}` : ''"
            >{{ piece.part.value }}</sup
          ><mark v-else-if="piece.tint" class="translate-tint" :class="`tint-${piece.tint}`">{{
            piece.part.value
          }}</mark
          ><template v-else>{{ piece.part.value }}</template></template
        >
        <!-- 这一段挂着的备注（R6-B/D3，锚在对应原文上）：右上角一个小角标，点不了（去原文栏看 / 编辑）。 -->
        <span
          v-if="row.mark?.notes"
          class="translate-note-badge"
          :data-testid="`translate-note-${row.key}`"
          :title="`这一段挂着 ${row.mark.notes} 条备注（在原文上）`"
        >
          <AppIcon name="note" :size="10" />
        </span>
        <!-- 截断标记（R6-B/D5 弱化）：块角一个小小的「⋯」，平时几乎看不见、悬停浮现，点开仍是全文浮层。 -->
        <button
          v-if="isTruncated(row) && canExpand(row)"
          type="button"
          class="translate-expand"
          data-testid="translate-expand"
          :aria-label="'展开看这一段的完整译文'"
          title="展开看这一段的完整译文"
          @click.stop="toggleExpanded(row.key)"
        >
          ⋯
        </button>
      </div>
    </template>

    <div v-if="expandedRow" class="translate-popover" :style="popoverStyle">
      <button
        type="button"
        class="translate-popover-close"
        data-testid="translate-popover-close"
        aria-label="收起浮层"
        @click="expandedKey = null"
      >
        ×
      </button>
      <div class="translate-popover-text" data-testid="translate-popover-text">
        <template
          v-for="(part, partIndex) in expandedRow.fullParts"
          :key="`${partIndex}:${part.value}`"
        >
          <span
            v-if="part.type === 'math'"
            class="math"
            :data-tex="part.value"
            :data-display="part.display ? '1' : undefined"
          ></span>
          <sup v-else-if="part.type === 'sup'" class="translate-fn">{{ part.value }}</sup>
          <template v-else>{{ part.value }}</template>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.translate-page-layer {
  position: absolute;
  inset: 0;
  /* 层根不挡指针：遮白矩形、公式区照旧不接事件；可交互的是译文块（B3 起自己开了
     pointer-events，文字可选可复制）、「展开」按钮和浮层。 */
  pointer-events: none;
  z-index: 2;
}

/* 逐行遮白：盖住原文字，行与行之间、行右侧绕排区的图表留给底图。 */
.translate-mask {
  position: absolute;
  background: #fff;
}

/* 译文块：绝对定位在段落矩形上，字数少了留白，多了缩字号，还放不下截断 +「展开」。
   不用两端对齐：译文里夹着公式时，一行里断不开的地方多，两端对齐会把字距拉得很开。
   译文文字可选可复制（R5-B/B3，owner 意见 6：要和真的 PDF 一样能选中）——块自己接住
   指针事件（层根上是 none，遮白矩形与公式区不挡）；右键菜单由上层（PdfReader）出。 */
.translate-block {
  position: absolute;
  overflow: hidden;
  /* 译文里的长网址、长标识符没有断行点：不在任意处断开就会被块的右缘切掉一截。 */
  overflow-wrap: anywhere;
  line-height: 1.5;
  color: #111;
  pointer-events: auto;
  cursor: text;
  -webkit-user-select: text;
  user-select: text;
  font-family:
    -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei",
    "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
}

.translate-block.truncated {
  /* 截断的最后一行淡出，提示还有下文；完整文字在「展开」浮层里。 */
  -webkit-mask-image: linear-gradient(to bottom, #000 82%, transparent 100%);
  mask-image: linear-gradient(to bottom, #000 82%, transparent 100%);
}

/* 原文一行的块（R7/F8）：译文也一行横排——宽度放不下时收到 0.5 倍下限后右缘截断。 */
.translate-block.single-line {
  white-space: nowrap;
}

/* 右缘截断（R7/F8）：淡化方向改横向，盖过 .truncated 的纵向渐变（两个类总是一起挂）。 */
.translate-block.truncated.truncated-x {
  -webkit-mask-image: linear-gradient(to right, #000 82%, transparent 100%);
  mask-image: linear-gradient(to right, #000 82%, transparent 100%);
}

/* 脚注 / 单位编号：原文里就是上标，译文里同样按上标排（v0.4.6 验收第 4 条）；
   不撑行高——块高按行数量，上标不能把行顶高。 */
.translate-block .translate-fn,
.translate-popover-text .translate-fn {
  font-size: 65%;
  line-height: 0;
  vertical-align: baseline;
  position: relative;
  top: -0.45em;
}

.translate-expand {
  pointer-events: auto;
  position: absolute;
  right: 0;
  bottom: 0;
  width: 16px;
  height: 14px;
  /* 叠在 PDF 白纸上的控件不跟主题走：固定墨色（深色主题里 --fg 是白，会白底白字）。 */
  border: none;
  background: transparent;
  color: #1f2228;
  font-family: inherit;
  font-size: 12px;
  line-height: 1;
  padding: 0;
  cursor: pointer;
  /* 弱化（R6-B/D5，owner 意见 9）：平时几乎看不见，悬停 / 键盘聚焦时浮现。 */
  opacity: 0;
  transition: opacity 0.12s ease;
}

.translate-block:hover .translate-expand,
.translate-expand:focus-visible {
  opacity: 0.55;
}

.translate-expand:hover {
  opacity: 1;
}

/* 加高过的块（R6-B/D5 高度预算）：补白底盖住底下露出的原文。
   小幅加高的块（R7/F5，stretched）只多出行间空隙那么一截，不补白——底下没有要盖的字，
   补了反而会盖到紧挨着的下一行原文的头顶。 */
.translate-block.grown {
  background: #fff;
}

/* 待译 / 译中 的角标：微弱、不遮内容，贴在块的右上角外沿。 */
.translate-badge {
  position: absolute;
  font-size: 10px;
  line-height: 1.2;
  padding: 0 4px;
  border-radius: var(--radius-sm);
  white-space: nowrap;
}

.translate-badge.pending {
  color: color-mix(in srgb, var(--fg-2) 80%, transparent);
  background: color-mix(in srgb, var(--surface) 70%, transparent);
  opacity: 0.7;
}

.translate-badge.running {
  color: var(--fg);
  background: var(--surface);
  opacity: 0.85;
}

/* 选区级底色（P5B2/C2）：只染原文上那条底色盖住的译文子范围，行内包着、不加内边距，
   不撑行高（底色画在字后面，字一个不挪）。浓度比原文栏的全色淡一些，译文字深。 */
.translate-block .translate-tint {
  color: inherit;
  padding: 0;
  border-radius: 2px;
  background: transparent;
}
.translate-block .tint-yellow {
  background: color-mix(in srgb, var(--hl-yellow) 55%, transparent);
}
.translate-block .tint-green {
  background: color-mix(in srgb, var(--hl-green) 55%, transparent);
}
.translate-block .tint-blue {
  background: color-mix(in srgb, var(--hl-blue) 55%, transparent);
}
.translate-block .tint-pink {
  background: color-mix(in srgb, var(--hl-pink) 55%, transparent);
}

/* 备注角标（R6-B/D3）：块的右上角一个小小的便签角标——备注本体锚在原文上，
   原文栏有角标 / 悬停卡，这里只提示「这一段有备注」。 */
.translate-note-badge {
  position: absolute;
  top: 0;
  left: 0;
  display: inline-flex;
  padding: 1px 2px;
  border-radius: var(--radius-sm);
  color: color-mix(in srgb, var(--hl-yellow) 55%, #7a6016);
  background: color-mix(in srgb, var(--hl-yellow) 45%, #fff);
}

/* 展开浮层：贴着块放，不推挤任何版面。 */
.translate-popover {
  pointer-events: auto;
  position: absolute;
  z-index: 10;
  max-height: 320px;
  overflow: auto;
  background: #fff;
  border: 1px solid rgba(31, 34, 40, 0.35);
  border-radius: var(--radius-sm);
  padding: 10px 30px 10px 12px;
}

.translate-popover-close {
  position: absolute;
  top: 6px;
  right: 6px;
  border: none;
  background: transparent;
  color: var(--fg-2);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}

.translate-popover-text {
  font-size: 13px;
  line-height: 1.7;
  color: #111;
  white-space: pre-wrap;
}
</style>
