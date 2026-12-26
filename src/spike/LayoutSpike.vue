<script setup lang="ts">
/**
 * P3S「译文排版保真」spike 页（实验页，不属于应用本体；入口是仓库根的 layout-spike.html，
 * 只有开发服务器提供，构建产物不包含它，应用功能不受影响）。
 *
 * 验证 PM 定的方案方向：译文页 = 原页 canvas 打底（图 / 表 / 公式在原位）
 *  + 文本行逐行遮白（遮白矩形见 layout.ts 的注释：逐行是为了不误伤绕排的图表）
 *  + 译文按段落矩形覆盖（字号自适应块高，放不下截断 +「展开」浮层，不推挤版面）。
 * 几何全是纯函数（src/reader/layout.ts，有单测）；这里只做渲染与交互。
 *
 * 译文两种来源：模拟（密度可调，压字号自适应的上下界）与真实缓存 JSON
 * （get_paper_translation 导出的段落，压真实密度），都不发起翻译请求。
 */
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import type { PageViewport } from "pdfjs-dist";
import { loadPdf, type LoadedPdf } from "../reader/pdfjs";
import {
  pageParagraphLines,
  type PageBounds,
  type PlacedParagraph,
  type TextItem,
} from "../reader/text";
import {
  DEFAULT_MASK_PADDING,
  detectColumns,
  fitFontSize,
  lineBoxOf,
  maskRects,
  splitParagraphByColumns,
  type Box,
  type Column,
  type ParagraphBox,
} from "../reader/layout";
import { matchSegments, mockTranslate, type TranslationRecord } from "./mock";

/** 遮白 / 覆盖用的块（渲染模型：几何在用户空间，展示时按 viewport 换算）。 */
interface OverlayBlock {
  key: string;
  /** 段落矩形（放译文的地方）。 */
  rect: Box;
  /** 逐行遮白矩形。 */
  masks: Box[];
  text: string;
  /** 自适应字号（PDF 单位）。 */
  fontSize: number;
  /** 原文字号（PDF 单位）。 */
  originalSize: number;
  /** 估算放不下（最小字号仍折行超出块高）。 */
  overflow: boolean;
}

interface ScreenRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const pdfInputEl = ref<HTMLInputElement | null>(null);
const jsonInputEl = ref<HTMLInputElement | null>(null);
const pageEl = ref<HTMLDivElement | null>(null);
const canvasEl = ref<HTMLCanvasElement | null>(null);

// pdf.js 的对象带私有字段（#pagesNumber 等），过 Vue 的深层响应式代理会坏：
// 文档代理与 viewport 都用 shallowRef，只追踪引用本身。
const pdf = shallowRef<LoadedPdf | null>(null);
const pdfName = ref("");
const pageNumber = ref(1);
const pageCount = ref(0);
const scale = ref(1.5);

const maskOn = ref(true);
const overlayOn = ref(true);
const columnSplit = ref(true);
const debugBoxes = ref(false);

/** 译文来源：mock（密度可调）或导入的缓存 JSON（导入了就优先用它）。 */
const density = ref(0.55);
const records = ref<TranslationRecord[]>([]);
const status = ref("");

const viewport = shallowRef<PageViewport | null>(null);
const columns = ref<Column[]>([]);
const blocks = ref<OverlayBlock[]>([]);
const paragraphCount = ref(0);
const matchedCount = ref(0);
const overflowActual = ref<Record<string, boolean>>({});
const expanded = ref<string | null>(null);

/** 单页的段落（同一条分段管线，见 pageParagraphLines）。 */
let paragraphs: PlacedParagraph[] = [];
let pageWidth = 0;
let pageTop = 0;
let pageBottom = 0;
/** 渲染令牌：翻页 / 换文件时作废上一轮的异步结果。 */
let renderToken = 0;

const stats = computed(() => {
  const overflowCount = blocks.value.filter((block) => isOverflow(block)).length;
  const sizeRatios = blocks.value
    .filter((block) => block.originalSize > 0)
    .map((block) => block.fontSize / block.originalSize);
  const averageRatio =
    sizeRatios.length > 0
      ? Math.round((sizeRatios.reduce((a, b) => a + b, 0) / sizeRatios.length) * 100) / 100
      : 0;
  return { overflowCount, averageRatio };
});

function isOverflow(block: OverlayBlock): boolean {
  return block.overflow || overflowActual.value[block.key] === true;
}

const expandedBlock = computed(() => blocks.value.find((block) => block.key === expanded.value));

// ---------- PDF 加载与页面渲染 ----------

async function onPdfChosen(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) {
    return;
  }
  const previous = pdf.value;
  pdf.value = null;
  blocks.value = [];
  columns.value = [];
  viewport.value = null;
  paragraphs = [];
  previous?.destroy().catch(() => undefined);
  status.value = `正在加载 ${file.name}…`;
  try {
    const loaded = await loadPdf(await file.arrayBuffer());
    pdf.value = loaded;
    pdfName.value = file.name;
    pageCount.value = loaded.doc.numPages;
    pageNumber.value = 1;
    status.value = "";
    await renderPage();
  } catch (error) {
    status.value = `加载失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

async function onJsonChosen(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) {
    return;
  }
  try {
    const parsed: unknown = JSON.parse(await file.text());
    if (!Array.isArray(parsed)) {
      throw new Error("JSON 应是数组");
    }
    records.value = parsed.filter(
      (item): item is TranslationRecord =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as TranslationRecord).sourceText === "string" &&
        typeof (item as TranslationRecord).translatedText === "string",
    );
    // 提示走按钮标题与状态行的「缓存命中」，这里不占状态行。
    status.value = "";
    rebuildBlocks();
  } catch (error) {
    status.value = `译文 JSON 导入失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

async function renderPage() {
  const current = pdf.value;
  if (!current) {
    return;
  }
  const token = ++renderToken;
  try {
    const page = await current.doc.getPage(pageNumber.value);
    if (token !== renderToken) {
      return;
    }
    const pageViewport = page.getViewport({ scale: scale.value });
    // 先把 viewport 挂上（页面容器和画布都在 v-if 里，要等 DOM 刷出来才有画布）。
    viewport.value = pageViewport;
    await nextTick();
    if (token !== renderToken) {
      return;
    }
    const canvas = canvasEl.value;
    if (!canvas) {
      return;
    }
    canvas.width = Math.floor(pageViewport.width);
    canvas.height = Math.floor(pageViewport.height);
    canvas.style.width = `${Math.floor(pageViewport.width)}px`;
    canvas.style.height = `${Math.floor(pageViewport.height)}px`;
    await page.render({ canvas, viewport: pageViewport }).promise;
    if (token !== renderToken) {
      return;
    }
    const content = await page.getTextContent();
    if (token !== renderToken) {
      return;
    }
    const viewBox = pageViewport.viewBox;
    pageTop = viewBox[3] ?? 0;
    pageBottom = viewBox[1] ?? 0;
    pageWidth = (viewBox[2] ?? 0) - (viewBox[0] ?? 0);
    const bounds: PageBounds = { top: pageTop, bottom: pageBottom };
    paragraphs = pageParagraphLines([{ items: content.items as TextItem[], bounds }])[0] ?? [];
    paragraphCount.value = paragraphs.length;
    rebuildBlocks();
  } catch (error) {
    status.value = `渲染失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

// ---------- 布局组装（几何全在 layout.ts） ----------

/** 这一段的译文：有缓存用缓存（段落匹配见 mock.ts），没有用模拟。 */
function translationsFor(): string[] {
  const texts = paragraphs.map((paragraph) => paragraph.text);
  if (records.value.length > 0) {
    const matched = matchSegments(texts, records.value);
    matchedCount.value = matched.filter((text) => text !== undefined).length;
    return matched.map((text) => text ?? "");
  }
  matchedCount.value = texts.length;
  return texts.map((text) => mockTranslate(text, density.value));
}

function rebuildBlocks() {
  expanded.value = null;
  overflowActual.value = {};
  const detected = columnSplit.value
    ? detectColumns(
        paragraphs.flatMap((paragraph) => paragraph.lines.map(lineBoxOf)),
        pageWidth,
      )
    : [];
  columns.value = detected;

  const translations = translationsFor();
  const built: OverlayBlock[] = [];
  paragraphs.forEach((paragraph, index) => {
    const parts = splitParagraphByColumns(paragraph, detected);
    const translation = translations[index] ?? "";
    if (parts.length === 1 || translation === "") {
      parts.forEach((box, part) => {
        built.push(
          blockOf(`${index}-${part}`, box, parts.length === 1 ? translation : "", box.size),
        );
      });
      return;
    }
    // 同段被栏切成几块（跨栏续排 / 条目乱序）：译文按块面积比分给各块。
    const areas = parts.map((box) => areaOf(box.box));
    const total = areas.reduce((a, b) => a + b, 0);
    const chars = [...translation];
    let consumed = 0;
    parts.forEach((box, part) => {
      const start = Math.round(chars.length * consumed);
      consumed += total > 0 ? areas[part]! / total : 1 / parts.length;
      const end = part === parts.length - 1 ? chars.length : Math.round(chars.length * consumed);
      built.push(blockOf(`${index}-${part}`, box, chars.slice(start, end).join(""), box.size));
    });
  });
  blocks.value = built;
  void nextTick(measureOverflow);
}

function blockOf(key: string, box: ParagraphBox, text: string, originalSize: number): OverlayBlock {
  const fit = fitFontSize(box.box, text, {
    maxSize: box.size,
    // 最小可读字号按原文字号折半（再留 2.5pt 绝对下限）：缩放过的 PDF（如这份综述）
    // 原文字号本身就小，固定的 5pt 下限会比原文还大，把大量块顶成「截断」。
    minSize: Math.max(2.5, box.size * 0.45),
  });
  return {
    key,
    rect: box.box,
    // 没有译文的块不遮白（表格行、没译到的段）：盖掉了就什么都不剩。
    masks: text === "" ? [] : maskRects(box.lines, DEFAULT_MASK_PADDING),
    text,
    fontSize: fit.fontSize,
    originalSize,
    overflow: fit.overflow,
  };
}

async function measureOverflow() {
  const stage = pageEl.value;
  if (!stage) {
    return;
  }
  await nextTick();
  const found: Record<string, boolean> = {};
  for (const el of stage.querySelectorAll<HTMLElement>("[data-block]")) {
    const key = el.dataset.block ?? "";
    if (el.scrollHeight > el.clientHeight + 1) {
      found[key] = true;
    }
  }
  overflowActual.value = found;
}

function areaOf(box: Box): number {
  return Math.max(0, box.right - box.left) * Math.max(0, box.top - box.bottom);
}

// ---------- 用户空间 → 屏幕 ----------

function toScreen(box: Box): ScreenRect {
  const pageViewport = viewport.value;
  if (!pageViewport) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  const [x1, y1] = pageViewport.convertToViewportPoint(box.left, box.top);
  const [x2, y2] = pageViewport.convertToViewportPoint(box.right, box.bottom);
  return {
    left: Math.min(x1, x2),
    top: Math.min(y1, y2),
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1),
  };
}

function rectStyle(box: Box): Record<string, string> {
  const rect = toScreen(box);
  return {
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
  };
}

function textStyle(block: OverlayBlock): Record<string, string> {
  const style = rectStyle(block.rect);
  style["font-size"] = `${Math.round(block.fontSize * scale.value * 100) / 100}px`;
  return style;
}

const pageSize = computed(() => {
  const pageViewport = viewport.value;
  if (!pageViewport) {
    return null;
  }
  return { width: Math.floor(pageViewport.width), height: Math.floor(pageViewport.height) };
});

const allMasks = computed(() => blocks.value.flatMap((block) => block.masks));

const columnStyle = computed(() => {
  const toStyle = (column: Column): Record<string, string> =>
    rectStyle({ left: column.left, right: column.right, top: pageTop, bottom: pageBottom });
  return toStyle;
});

const popoverStyle = computed(() => {
  const block = expandedBlock.value;
  const size = pageSize.value;
  if (!block || !size) {
    return {};
  }
  const rect = toScreen(block.rect);
  const width = Math.min(380, size.width - 16);
  return {
    left: `${Math.max(8, Math.min(rect.left, size.width - width - 8))}px`,
    top: `${rect.top}px`,
    width: `${width}px`,
  };
});

// ---------- 事件 ----------

function previousPage() {
  if (pageNumber.value > 1) {
    pageNumber.value -= 1;
  }
}

function nextPage() {
  if (pageNumber.value < pageCount.value) {
    pageNumber.value += 1;
  }
}

function pickPdf() {
  pdfInputEl.value?.click();
}

function pickJson() {
  jsonInputEl.value?.click();
}

watch([pageNumber, scale], () => {
  void renderPage();
});

watch([maskOn, overlayOn, columnSplit, debugBoxes, density, records], () => {
  rebuildBlocks();
});

onBeforeUnmount(() => {
  renderToken += 1;
  pdf.value?.destroy().catch(() => undefined);
});
</script>

<template>
  <div class="spike">
    <header class="spike-toolbar">
      <input
        ref="pdfInputEl"
        class="spike-file-input"
        type="file"
        accept="application/pdf"
        @change="onPdfChosen"
      />
      <input
        ref="jsonInputEl"
        class="spike-file-input"
        type="file"
        accept="application/json"
        @change="onJsonChosen"
      />
      <button type="button" class="spike-button" data-testid="spike-pdf" @click="pickPdf">
        选择 PDF
      </button>
      <span class="spike-name" :title="pdfName">{{ pdfName || "（未选）" }}</span>

      <button
        type="button"
        class="spike-button"
        data-testid="spike-prev"
        :disabled="pageNumber <= 1"
        @click="previousPage"
      >
        ←
      </button>
      <span class="spike-page-number">{{ pdf ? `${pageNumber} / ${pageCount}` : "–" }}</span>
      <button
        type="button"
        class="spike-button"
        data-testid="spike-next"
        :disabled="!pdf || pageNumber >= pageCount"
        @click="nextPage"
      >
        →
      </button>

      <label class="spike-slider">
        缩放 {{ scale.toFixed(1) }}×
        <input
          v-model.number="scale"
          data-testid="spike-scale"
          type="range"
          min="0.8"
          max="3"
          step="0.1"
        />
      </label>

      <label class="spike-check"
        ><input v-model="maskOn" data-testid="spike-mask" type="checkbox" />遮白</label
      >
      <label class="spike-check"
        ><input v-model="overlayOn" data-testid="spike-overlay" type="checkbox" />译文</label
      >
      <label class="spike-check"
        ><input v-model="columnSplit" data-testid="spike-columns" type="checkbox" />栏切分</label
      >
      <label class="spike-check"
        ><input v-model="debugBoxes" data-testid="spike-debug" type="checkbox" />调试框</label
      >

      <label class="spike-check">
        模拟密度
        <select v-model.number="density" data-testid="spike-density">
          <option :value="0.3">0.30（短）</option>
          <option :value="0.55">0.55（实测中位）</option>
          <option :value="0.8">0.80（长）</option>
        </select>
      </label>
      <button
        type="button"
        class="spike-button"
        data-testid="spike-json"
        :title="
          records.length > 0
            ? `已导入 ${records.length} 段缓存译文`
            : '导入 get_paper_translation 导出的 JSON'
        "
        @click="pickJson"
      >
        导入译文缓存{{ records.length > 0 ? `（${records.length}）` : "" }}
      </button>
    </header>

    <p class="spike-status" data-testid="spike-status">
      <template v-if="status !== ''">{{ status }}</template>
      <template v-else-if="pdf">
        段落 {{ paragraphCount }} · 栏 {{ columns.length || 1 }} · 块 {{ blocks.length }} · 截断
        {{ stats.overflowCount }} · 译文字号/原文 {{ stats.averageRatio }}×<template
          v-if="records.length > 0"
        >
          · 缓存命中 {{ matchedCount }}/{{ paragraphCount }} 段</template
        >
      </template>
      <template v-else>选一个 PDF 开始。这是实验页，不影响应用本体。</template>
    </p>

    <div class="spike-stage">
      <div
        v-if="pageSize"
        ref="pageEl"
        class="spike-page"
        data-testid="spike-page"
        :style="{ width: `${pageSize.width}px`, height: `${pageSize.height}px` }"
      >
        <canvas ref="canvasEl" class="spike-canvas"></canvas>
        <template v-if="debugBoxes">
          <div
            v-for="(column, index) in columns"
            :key="`col-${index}`"
            class="spike-debug-col"
            :style="columnStyle(column)"
          ></div>
          <div
            v-for="block in blocks"
            :key="`box-${block.key}`"
            class="spike-debug-box"
            :style="rectStyle(block.rect)"
          ></div>
        </template>
        <template v-if="maskOn">
          <div
            v-for="(mask, index) in allMasks"
            :key="`mask-${index}`"
            class="spike-mask"
            :style="rectStyle(mask)"
          ></div>
        </template>
        <template v-if="overlayOn">
          <div
            v-for="block in blocks"
            v-show="block.text !== ''"
            :key="block.key"
            :data-block="block.key"
            class="spike-text"
            :class="{ truncated: isOverflow(block) }"
            :style="textStyle(block)"
            :title="block.text === '' ? '这一段没有可用译文' : ''"
          >
            {{ block.text }}
            <button
              v-if="isOverflow(block)"
              type="button"
              class="spike-expand"
              data-testid="spike-expand"
              @click.stop="expanded = expanded === block.key ? null : block.key"
            >
              展开
            </button>
          </div>
        </template>
        <div v-if="expandedBlock" class="spike-popover" :style="popoverStyle">
          <button
            type="button"
            class="spike-popover-close"
            data-testid="spike-popover-close"
            aria-label="收起浮层"
            @click="expanded = null"
          >
            ×
          </button>
          <div class="spike-popover-text" data-testid="spike-popover-text">
            {{ expandedBlock.text }}
          </div>
        </div>
      </div>
      <p v-else class="spike-empty">译文排版保真 spike（P3S）</p>
    </div>
  </div>
</template>

<style scoped>
.spike {
  display: flex;
  flex-direction: column;
  height: 100vh;
  min-height: 0;
}

.spike-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  background-color: var(--color-surface);
  border-bottom: 1px solid var(--color-border);
  flex: 0 0 auto;
}

.spike-file-input {
  display: none;
}

.spike-button {
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: transparent;
  color: var(--color-text);
  font-family: inherit;
  font-size: 12px;
  padding: 3px 10px;
  cursor: pointer;
  white-space: nowrap;
}

.spike-button:hover:not(:disabled) {
  background-color: var(--color-surface-hover);
}

.spike-button:disabled {
  color: var(--color-text-secondary);
  cursor: default;
}

.spike-name {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--color-text-secondary);
}

.spike-page-number {
  font-size: 12px;
  min-width: 48px;
  text-align: center;
}

.spike-slider {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  white-space: nowrap;
}

.spike-check {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
}

.spike-check select {
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background-color: var(--color-bg);
  color: var(--color-text);
  font-family: inherit;
  font-size: 12px;
  padding: 2px 4px;
}

.spike-status {
  margin: 0;
  padding: 5px 12px;
  font-size: 12px;
  color: var(--color-text-secondary);
  background-color: var(--color-surface);
  border-bottom: 1px solid var(--color-border);
  flex: 0 0 auto;
}

.spike-stage {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  background-color: var(--color-bg);
}

.spike-page {
  position: relative;
  margin: 16px auto;
  background: #fff;
  box-shadow: 0 1px 8px rgba(0, 0, 0, 0.3);
}

.spike-canvas {
  display: block;
}

/* 逐行遮白：盖住原文字，图表区域（行与行之间、行右侧的绕排区）留给底图。 */
.spike-mask {
  position: absolute;
  background: #fff;
}

/* 译文块：绝对定位在段落矩形上，字数少了留白，多了截断 +「展开」。 */
.spike-text {
  position: absolute;
  overflow: hidden;
  line-height: 1.5;
  color: #111;
  font-family:
    -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei",
    "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  text-align: justify;
}

.spike-text.truncated {
  /* 截断的最后一行淡出，提示还有下文；完整文字在「展开」浮层里。 */
  -webkit-mask-image: linear-gradient(to bottom, #000 82%, transparent 100%);
  mask-image: linear-gradient(to bottom, #000 82%, transparent 100%);
}

.spike-expand {
  position: absolute;
  right: 2px;
  bottom: 1px;
  border: 1px solid var(--color-accent);
  border-radius: 5px;
  background: #fff;
  color: var(--color-accent);
  font-family: inherit;
  font-size: 10px;
  line-height: 1;
  padding: 2px 6px;
  cursor: pointer;
}

/* 展开浮层：贴着块放，不推挤任何版面。 */
.spike-popover {
  position: absolute;
  z-index: 10;
  max-height: 320px;
  overflow: auto;
  background: #fff;
  border: 1px solid var(--color-accent);
  border-radius: 8px;
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.25);
  padding: 10px 30px 10px 12px;
}

.spike-popover-close {
  position: absolute;
  top: 6px;
  right: 6px;
  border: none;
  background: transparent;
  color: var(--color-text-secondary);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}

.spike-popover-text {
  font-size: 13px;
  line-height: 1.7;
  color: #111;
  white-space: pre-wrap;
}

/* 调试层：栏带（绿）、段落框（蓝）。 */
.spike-debug-col {
  position: absolute;
  background: rgba(64, 171, 95, 0.12);
  border: 1px dashed rgba(64, 171, 95, 0.8);
  pointer-events: none;
}

.spike-debug-box {
  position: absolute;
  border: 1px solid rgba(74, 125, 240, 0.9);
  pointer-events: none;
}

.spike-empty {
  padding: 40px;
  text-align: center;
  color: var(--color-text-secondary);
}
</style>
