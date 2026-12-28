<script setup lang="ts">
/**
 * 排版保真视图的单页覆盖层（三期 R3/T1）：画在原页画布上面——
 * 有译文的块逐行遮白（图表 / 公式 / 表格的行间空隙留给底图），译文按段落矩形原位覆盖，
 * 字号自适应块高，放不下的块加「展开」浮层；没有译文的块原文照常显示，只给一个微弱的
 * 「待译 / 译中」角标。译文里的行内公式（`$…$`）用 KaTeX 排。
 * 几何与译文对位是纯函数（src/reader/translateLayout.ts），这里只做渲染与交互；
 * 坐标是 PDF 用户空间（y 向上），按 scale 换算成屏幕像素。
 */
import { computed, nextTick, ref, watch } from "vue";
import { enhanceRendered } from "../../ai/render";
import type { HighlightColor } from "../../api/highlights";
import AppIcon from "../common/AppIcon.vue";
import { scanMath, type MathPart } from "../../ai/mathSpans";
import {
  blockViewOf,
  layoutPerf,
  type PageLayout,
  type SegmentState,
} from "../../reader/translateLayout";
import "katex/dist/katex.min.css";

/** 一个译文块上挂的标记（R6-B/D3，由 PdfReader 按原文锚算好）：备注条数与底色。 */
export interface TranslatedBlockMark {
  notes: number;
  color: HighlightColor | null;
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
  /** 块里上屏的切片切成的正文 / 公式片段。 */
  parts: MathPart[];
  /** 「展开」浮层里给的整段译文，同样切成片段。 */
  fullParts: MathPart[];
  badge: "pending" | "running" | null;
  estimatedTruncated: boolean;
  /** 这一块挂的标记（R6-B/D3）：备注角标 / 底色淡染。 */
  mark: TranslatedBlockMark | null;
}

/** 应用耗时（性能读数，写进 layoutPerf；只量 JS 的译文对位与字号计算，不含 DOM 提交）。 */
const applyMs = ref(0);
/** 单页覆盖的总耗时（性能读数）：从重算开始，到公式排完、DOM 量完、字号收完为止。 */
const overlayMs = ref(0);
const rows = ref<BlockRow[]>([]);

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
    return {
      key: block.key,
      rect,
      masks: view.text === "" ? [] : block.masks.map((mask) => rectStyle(mask)),
      fontSizePx: round(view.fontSize * props.scale),
      minFontPx: round(view.minFontSize * props.scale),
      text: view.text,
      parts: view.parts,
      fullParts: scanMath(view.fullText),
      badge: view.badge,
      estimatedTruncated: view.truncated,
      mark: props.marks?.[block.key] ?? null,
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
 * 估算的字号只是初值（公式宽度、中英混排都估不准）：进 DOM 之后逐块量，放不下就往回收字号，
 * 收到最小可读字号还放不下才算截断。每次都先回到估算值，别让上一轮收过的字号留下来。
 */
async function refit() {
  const started = performance.now();
  await nextTick();
  const stage = rootEl.value;
  if (!stage) {
    return;
  }
  // 先把公式排出来再量：公式的宽高和源码长度不是一回事。
  enhanceRendered(stage);
  const blocks = [...stage.querySelectorAll<HTMLElement>("[data-block]")];
  // 第一遍只写：字号复位到估算值（上一轮收过的不能留下来）。
  for (const el of blocks) {
    el.style.fontSize = `${el.dataset.font ?? "0"}px`;
  }
  // 第二遍只读：读与读之间没有写，浏览器只排一次版。
  const measured = blocks.map((el) => ({ el, client: el.clientHeight, content: el.scrollHeight }));
  const found: Record<string, boolean> = {};
  const grown: Record<string, number> = {};
  let measurable = false;
  for (const { el, client, content } of measured) {
    if (client === 0) {
      continue;
    }
    measurable = true;
    const min = Number(el.dataset.minFont ?? "0");
    let size = Number(el.dataset.font ?? "0");
    let height = content;
    // 只有放不下的块才写一次、读一次：第一次按「可见高 ÷ 内容高」一步收到位，以后每次收 6%。
    for (let attempt = 0; attempt < 4 && height > client + 1 && size > min + 0.05; attempt += 1) {
      const ratio = attempt === 0 ? (client / height) * 1.02 : 0.94;
      size = Math.max(min, size * ratio);
      el.style.fontSize = `${size}px`;
      height = el.scrollHeight;
    }
    // 高度预算加倍（R6-B/D5）：缩到最小字号还放不下时，把块往下加高（最多到原高的
    // 两倍）再收一次尾——绝大多数「截断 + 展开」就是这么消掉的。加高的量记进 grownPx
    // （响应式）：渲染按它出高度，块补白底（grown 类）盖住底下露出的原文，译文区域顺势
    // 延长；两倍还装不下才算真截断。不直接改 DOM——refit 末尾的赋值会触发重渲染，
    // :style 绑定会把手改的高度抹回去。
    let budget = client;
    if (height > budget + 1) {
      const want = Math.min(client * 2, height + 2);
      if (want > budget + 1) {
        grown[el.dataset.block ?? ""] = Math.round(want * 100) / 100;
        budget = want;
      }
    }
    if (height > budget + 1) {
      found[el.dataset.block ?? ""] = true;
    }
  }
  grownPx.value = grown;
  overflow.value = measurable ? found : null;
  overlayMs.value = Math.round((performance.now() - started) * 100) / 100;
  layoutPerf.overlayMs[props.layout.pageNumber] = overlayMs.value;
}

watch([rows, () => props.scale], () => {
  void refit();
});
void refit();

/** 量得到 DOM 就听 DOM 的；量不到（测试环境）才用估算。 */
const isTruncated = (row: BlockRow) =>
  overflow.value === null ? row.estimatedTruncated : overflow.value[row.key] === true;

/** 这一块被加高到多少像素（R6-B/D5 高度预算加倍）；没加高的块不在表里。 */
const grownPx = ref<Record<string, number>>({});

/** 这一块被加高到多少像素（没有返回 undefined）。 */
const grownOf = (key: string): number | undefined => grownPx.value[key];

/** 块的定位样式：加高过的块用加高后的高度（渲染走响应式，refit 不直接改 DOM）。 */
function blockStyle(row: BlockRow): Record<string, string> {
  const grown = grownOf(row.key);
  return {
    ...row.rect,
    height: grown !== undefined ? `${grown}px` : row.rect.height,
    "font-size": `${row.fontSizePx}px`,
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
        class="translate-block"
        :class="[
          {
            truncated: isTruncated(row),
            grown: grownOf(row.key) !== undefined,
          },
          row.mark?.color ? `tint-${row.mark.color}` : '',
        ]"
        :style="blockStyle(row)"
      >
        <template v-for="(part, partIndex) in row.parts" :key="`${partIndex}:${part.value}`">
          <span
            v-if="part.type === 'math'"
            class="math"
            :data-tex="part.value"
            :data-display="part.display ? '1' : undefined"
          ></span>
          <template v-else>{{ part.value }}</template>
        </template>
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

/* 加高过的块（R6-B/D5 高度预算加倍）：补白底盖住底下露出的原文。 */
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

/* 底色淡染（R6-B/D3）：译文块上淡淡铺一层对应的底色——底色锚在原文上（原文栏照常画），
   译文侧只做提示性的淡色，不遮字。 */
.translate-block.tint-yellow {
  background: color-mix(in srgb, var(--hl-yellow) 26%, #fff);
}
.translate-block.tint-green {
  background: color-mix(in srgb, var(--hl-green) 26%, #fff);
}
.translate-block.tint-blue {
  background: color-mix(in srgb, var(--hl-blue) 26%, #fff);
}
.translate-block.tint-pink {
  background: color-mix(in srgb, var(--hl-pink) 26%, #fff);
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
