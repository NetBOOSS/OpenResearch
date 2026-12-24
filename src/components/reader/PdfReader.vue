<script setup lang="ts">
/**
 * PDF 阅读器容器。
 * T4.1 加载与出图；T4.2 连续滚动/单页双模式、缩放与适宽、页码跳转、
 * ←/→/+/− 快捷键、按需渲染（视口外页面只占位不出图）。
 *
 * 性能打点：字节加载 / 文档解析 / 首页渲染 耗时写入隐藏 DOM（perf-timing）。
 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import PdfPage, { type RenderablePage } from "./PdfPage.vue";
import OutlineNode, { type OutlineNavItem } from "./OutlineNode.vue";
import SelectionToolbar from "./SelectionToolbar.vue";
import type { PdfDocument } from "../../reader/pdfjs";
import { loadPdf } from "../../reader/pdfjs";
import type { PaperRecord } from "../../api/library";

const props = defineProps<{
  paper: PaperRecord;
  /** dev/性能实测通道：直接从 URL 取字节（绕过 Tauri IPC），仅浏览器调试用 */
  devSourceUrl?: string;
}>();

const emit = defineEmits<{
  close: [];
}>();

// ---------- 加载 ----------
// pdf.js 对象必须 shallowRef：深度 reactive 代理会破坏其内部私有字段。
const pdfDoc = shallowRef<PdfDocument | null>(null);
let pdfDestroy: (() => Promise<void>) | null = null;
const loading = ref(true);
const errorMessage = ref("");
const openStart = ref<number | null>(null);
const perf = ref({ loadMs: 0, parseMs: 0, renderMs: 0 });

const perfSummary = computed(
  () =>
    `load=${perf.value.loadMs}ms parse=${perf.value.parseMs}ms render=${perf.value.renderMs}ms total=${
      perf.value.loadMs + perf.value.parseMs + perf.value.renderMs
    }ms`,
);

/** 页对象缓存（getPage 很轻，但避免重复解析）。 */
const pageCache = new Map<number, RenderablePage>();

async function getPage(pageNumber: number): Promise<RenderablePage> {
  const cached = pageCache.get(pageNumber);
  if (cached) {
    return cached;
  }
  const doc = pdfDoc.value;
  if (!doc) {
    throw new Error("文档未加载");
  }
  const page = (await doc.getPage(pageNumber)) as unknown as RenderablePage;
  pageCache.set(pageNumber, page);
  return page;
}

// ---------- 视图状态 ----------
/** 阅读模式：连续滚动 / 单页。 */
const mode = ref<"continuous" | "single">("continuous");
/** 手动缩放倍率。 */
const manualScale = ref(1.2);
/** 适宽模式（默认开；手动缩放后自动关闭）。 */
const fitWidth = ref(true);
/** 滚动容器内容宽（适宽计算用，随窗口缩放更新）。 */
const containerWidth = ref(0);
/** 基础页宽（第一页 scale=1 时的宽度）。 */
const basePageWidth = ref<number | null>(null);
/** 页码（1 起；打开时恢复上次阅读位置，超界钳制）。 */
const currentPageNumber = ref(1);
/** 页码跳转输入框。 */
const pageNumberInput = ref("");

const scrollEl = ref<HTMLElement | null>(null);

/** 实际渲染缩放：适宽 = 容器宽 / 基础页宽，否则手动倍率。 */
const effectiveScale = computed(() => {
  if (fitWidth.value && basePageWidth.value && containerWidth.value > 0) {
    return Math.max((containerWidth.value - 32) / basePageWidth.value, 0.3);
  }
  return manualScale.value;
});

const zoomPercent = computed(() => `${Math.round(effectiveScale.value * 100)}%`);

const pageCount = computed(() => pdfDoc.value?.numPages ?? 0);

// ---------- 生命周期 ----------
let resizeObserver: ResizeObserver | null = null;

onMounted(() => {
  void open();
  window.addEventListener("keydown", onKeydown);
  if (typeof ResizeObserver !== "undefined" && scrollEl.value) {
    resizeObserver = new ResizeObserver(() => {
      containerWidth.value = scrollEl.value?.clientWidth ?? 0;
    });
    resizeObserver.observe(scrollEl.value);
    containerWidth.value = scrollEl.value.clientWidth;
  }
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown);
  resizeObserver?.disconnect();
  // 冲刷未保存的阅读进度（不等结果）。
  void flushProgress();
  void pdfDestroy?.();
});

async function open() {
  const t0 = performance.now();
  openStart.value = t0;
  try {
    let bytes: ArrayBuffer;
    if (props.devSourceUrl) {
      bytes = await (await fetch(props.devSourceUrl)).arrayBuffer();
    } else {
      const { readPaper } = await import("../../api/library");
      bytes = await readPaper(props.paper.id);
    }
    const t1 = performance.now();
    perf.value.loadMs = Math.round(t1 - t0);

    const loaded = await loadPdf(bytes);
    const t2 = performance.now();
    perf.value.parseMs = Math.round(t2 - t1);
    pdfDoc.value = loaded.doc;
    pdfDestroy = loaded.destroy;

    const restored = Math.min(
      Math.max(props.paper.currentPage || 1, 1),
      Math.max(loaded.doc.numPages, 1),
    );
    currentPageNumber.value = restored;
    basePageWidth.value = (await getPage(1)).getViewport({ scale: 1 }).width;
    // 解析书签（T4.3）：无 outline 时入口直接不显示。
    outlineItems.value = await resolveOutline(loaded.doc);
    loading.value = false;
    // 恢复到上次的页（连续模式下滚动过去）。
    if (restored > 1) {
      requestAnimationFrame(() => scrollToPage(restored, false));
    }
  } catch (e) {
    errorMessage.value = `PDF 加载失败：${String(e)}`;
    loading.value = false;
  }
}

// ---------- 书签（outline，T4.3） ----------
/** 解析后的书签树；空数组 = 无书签（入口隐藏）。 */
const outlineItems = shallowRef<OutlineNavItem[]>([]);
/** 书签侧栏开关。 */
const outlineOpen = ref(false);

/** pdf.js outline 原始条目（结构子集）。 */
interface RawOutlineItem {
  title: string | null;
  dest: unknown;
  items?: RawOutlineItem[];
}

async function resolveOutline(doc: PdfDocument): Promise<OutlineNavItem[]> {
  let raw: RawOutlineItem[] | null = null;
  try {
    raw = (await doc.getOutline()) as unknown as RawOutlineItem[] | null;
  } catch {
    raw = null;
  }
  if (!raw || raw.length === 0) {
    return [];
  }
  const convert = async (items: RawOutlineItem[]): Promise<OutlineNavItem[]> =>
    Promise.all(
      items.map(async (item) => ({
        title: (item.title ?? "").trim() || "（无标题）",
        pageNumber: await resolveDest(item.dest, doc),
        children: item.items ? await convert(item.items) : [],
      })),
    );
  return convert(raw);
}

/** dest（命名目标或 [pageRef, ...] 数组）→ 页码；解析失败返回 null。 */
async function resolveDest(dest: unknown, doc: PdfDocument): Promise<number | null> {
  try {
    let target = dest;
    if (typeof target === "string") {
      target = await doc.getDestination(target);
    }
    if (Array.isArray(target) && target[0] !== undefined && target[0] !== null) {
      const pageIndex = await doc.getPageIndex(target[0] as never);
      return pageIndex + 1;
    }
  } catch {
    // 单条书签解析失败不影响整棵树。
  }
  return null;
}

function toggleOutline() {
  outlineOpen.value = !outlineOpen.value;
}

// ---------- 文本选择浮条（T4.5，动作占位；M5 接 AI） ----------
const selectionNotice = ref("");

const SELECTION_ACTION_NAMES = {
  translate: "翻译",
  explain: "解释",
  ask: "提问",
} as const;

function onSelectionAction(kind: "translate" | "explain" | "ask", text: string) {
  selectionNotice.value = `「${SELECTION_ACTION_NAMES[kind]}」已选中 ${text.trim().length} 字：该功能将在 M5 接入 AI 后提供。`;
  setTimeout(() => {
    selectionNotice.value = "";
  }, 4000);
}

// ---------- 翻页 / 跳页 ----------
function clampPage(n: number): number {
  return Math.min(Math.max(n, 1), Math.max(pageCount.value, 1));
}

function goToPage(n: number) {
  const target = clampPage(n);
  currentPageNumber.value = target;
  if (mode.value === "continuous") {
    scrollToPage(target, true);
  }
}

function scrollToPage(n: number, smooth: boolean) {
  const el = scrollEl.value?.querySelector(`[data-testid="pdf-page-${n}"]`);
  el?.scrollIntoView?.({ block: "start", behavior: smooth ? "smooth" : "auto" });
}

function prevPage() {
  goToPage(currentPageNumber.value - 1);
}

function nextPage() {
  goToPage(currentPageNumber.value + 1);
}

function submitPageNumber() {
  // type="number" 的 v-model 会给 number（空时为空字符串），统一按字符串处理。
  const raw = String(pageNumberInput.value ?? "").trim();
  const n = Number(raw);
  if (raw !== "" && Number.isInteger(n) && n >= 1) {
    goToPage(n);
  }
  pageNumberInput.value = "";
}

/** PdfPage 进入视口：更新当前页码（连续模式）。 */
function onPageVisible(pageNumber: number) {
  if (mode.value === "continuous") {
    currentPageNumber.value = pageNumber;
  }
}

/** PdfPage 首次渲染完成：结算首页出图耗时。 */
function onRendered() {
  if (perf.value.renderMs === 0 && openStart.value !== null) {
    perf.value.renderMs = Math.round(performance.now() - openStart.value);
  }
}

// ---------- 缩放 ----------
function setManualScale(scale: number) {
  fitWidth.value = false;
  manualScale.value = Math.min(Math.max(scale, 0.5), 3);
}

function zoomIn() {
  setManualScale(effectiveScale.value + 0.2);
}

function zoomOut() {
  setManualScale(effectiveScale.value - 0.2);
}

function toggleFitWidth() {
  fitWidth.value = !fitWidth.value;
}

function switchMode() {
  mode.value = mode.value === "continuous" ? "single" : "continuous";
  if (mode.value === "continuous") {
    // 回到当前页。
    requestAnimationFrame(() => scrollToPage(currentPageNumber.value, false));
  }
}

// ---------- 快捷键 ----------
function onKeydown(event: KeyboardEvent) {
  const target = event.target as HTMLElement | null;
  if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
    return;
  }
  switch (event.key) {
    case "ArrowLeft":
      prevPage();
      break;
    case "ArrowRight":
      nextPage();
      break;
    case "+":
    case "=":
      zoomIn();
      break;
    case "-":
      zoomOut();
      break;
    default:
      break;
  }
}

// 单页模式下页码变化时保持 key 更新（PdfPage 以 pageNumber 为 key 重挂载）。
watch(currentPageNumber, () => {
  pageNumberInput.value = "";
  scheduleProgressSave();
});

// ---------- 阅读进度（T4.4：防抖 2s 保存，卸载时冲刷） ----------
let progressTimer: ReturnType<typeof setTimeout> | null = null;
/** 最近一次已保存（或初始恢复）的页码。 */
let lastSavedPage = props.paper.currentPage || 1;

function scheduleProgressSave() {
  if (props.devSourceUrl || currentPageNumber.value === lastSavedPage) {
    return;
  }
  if (progressTimer !== null) {
    clearTimeout(progressTimer);
  }
  progressTimer = setTimeout(() => void flushProgress(), 2000);
}

async function flushProgress() {
  if (progressTimer !== null) {
    clearTimeout(progressTimer);
    progressTimer = null;
  }
  const page = currentPageNumber.value;
  if (props.devSourceUrl || page === lastSavedPage) {
    return;
  }
  lastSavedPage = page;
  try {
    const { updateReadingProgress } = await import("../../api/library");
    await updateReadingProgress(props.paper.id, page);
  } catch {
    // 保存失败静默：下次翻页/关闭时再试（lastSavedPage 不回退）。
    lastSavedPage = -1;
  }
}
</script>

<template>
  <section class="pdf-reader">
    <header class="reader-toolbar">
      <button type="button" class="back-btn" data-testid="reader-close" @click="emit('close')">
        ← 返回列表
      </button>
      <span class="reader-title">
        {{ paper.title.trim() !== "" ? paper.title : "（未命名）" }}
      </span>

      <button
        v-if="outlineItems.length > 0"
        type="button"
        class="tool-btn"
        :class="{ active: outlineOpen }"
        data-testid="outline-toggle"
        title="书签导航"
        @click="toggleOutline"
      >
        书签
      </button>

      <button
        type="button"
        class="tool-btn"
        data-testid="mode-toggle"
        :title="mode === 'continuous' ? '切换到单页模式' : '切换到连续滚动'"
        @click="switchMode"
      >
        {{ mode === "continuous" ? "连续滚动" : "单页" }}
      </button>

      <div class="zoom-group">
        <button
          type="button"
          class="tool-btn"
          data-testid="zoom-out"
          title="缩小（−）"
          @click="zoomOut"
        >
          −
        </button>
        <span class="zoom-indicator" data-testid="zoom-indicator">{{ zoomPercent }}</span>
        <button
          type="button"
          class="tool-btn"
          data-testid="zoom-in"
          title="放大（+）"
          @click="zoomIn"
        >
          ＋
        </button>
        <button
          type="button"
          class="tool-btn"
          :class="{ active: fitWidth }"
          data-testid="fit-width"
          title="适宽"
          @click="toggleFitWidth"
        >
          适宽
        </button>
      </div>

      <div class="page-group">
        <button
          type="button"
          class="tool-btn"
          data-testid="prev-page"
          title="上一页（←）"
          @click="prevPage"
        >
          ‹
        </button>
        <form class="page-jump" @submit.prevent="submitPageNumber">
          <input
            v-model="pageNumberInput"
            type="number"
            min="1"
            :max="pageCount"
            class="page-input"
            data-testid="page-input"
            :placeholder="String(currentPageNumber)"
          />
          <span class="page-indicator" data-testid="page-indicator">
            {{ currentPageNumber }} / {{ pageCount || "…" }}
          </span>
        </form>
        <button
          type="button"
          class="tool-btn"
          data-testid="next-page"
          title="下一页（→）"
          @click="nextPage"
        >
          ›
        </button>
      </div>
    </header>

    <div v-if="loading" class="reader-state" data-testid="reader-loading">加载中…</div>
    <div v-else-if="errorMessage !== ''" class="reader-state error" data-testid="reader-error">
      {{ errorMessage }}
    </div>

    <div v-else class="reader-body">
      <!-- 书签侧栏（无书签时整个入口不渲染） -->
      <aside
        v-if="outlineOpen && outlineItems.length > 0"
        class="outline-panel"
        data-testid="outline-panel"
      >
        <h3>书签</h3>
        <ul class="outline-root">
          <OutlineNode
            v-for="(item, i) in outlineItems"
            :key="i"
            :item="item"
            :depth="0"
            @navigate="goToPage"
          />
        </ul>
      </aside>

      <!-- 连续滚动：全部页占位，按需渲染 -->
      <div
        ref="scrollEl"
        class="reader-scroll"
        :class="{ single: mode === 'single' }"
        data-testid="reader-scroll"
      >
        <template v-if="mode === 'continuous'">
          <PdfPage
            v-for="n in pageCount"
            :key="n"
            :get-page="getPage"
            :page-number="n"
            :scale="effectiveScale"
            @visible="onPageVisible"
            @rendered="onRendered"
          />
        </template>

        <!-- 单页模式：只渲染当前页 -->
        <template v-else>
          <PdfPage
            :key="currentPageNumber"
            :get-page="getPage"
            :page-number="currentPageNumber"
            :scale="effectiveScale"
            @rendered="onRendered"
          />
        </template>
      </div>
    </div>

    <!-- 文本选中浮条（翻译/解释/提问，占位动作） -->
    <SelectionToolbar @action="onSelectionAction" />

    <!-- 选择动作占位提示 -->
    <div v-if="selectionNotice !== ''" class="selection-notice" data-testid="selection-notice">
      {{ selectionNotice }}
    </div>

    <!-- 性能打点（视觉隐藏，验收实测读取） -->
    <span class="perf-timing" data-testid="perf-timing">{{ perfSummary }}</span>
  </section>
</template>

<style scoped>
.pdf-reader {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.reader-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--color-border);
  background-color: var(--color-surface);
  flex: 0 0 auto;
  flex-wrap: nowrap;
}

.back-btn {
  border: 1px solid var(--color-border);
  background: transparent;
  color: var(--color-text);
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}

.reader-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
}

.tool-btn {
  border: 1px solid var(--color-border);
  background: transparent;
  color: var(--color-text);
  border-radius: 6px;
  padding: 3px 8px;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}

.tool-btn:hover {
  background-color: var(--color-surface-hover);
}

.tool-btn.active {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.zoom-group,
.page-group {
  display: flex;
  align-items: center;
  gap: 4px;
}

.zoom-indicator {
  min-width: 42px;
  text-align: center;
  font-size: 12px;
  color: var(--color-text-secondary);
}

.page-jump {
  display: flex;
  align-items: center;
  gap: 6px;
}

.page-input {
  width: 52px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  padding: 3px 6px;
  font-size: 12px;
  font-family: inherit;
  color: var(--color-text);
  background-color: var(--color-bg);
  text-align: center;
}

.page-indicator {
  color: var(--color-text-secondary);
  font-size: 12px;
  white-space: nowrap;
}

.reader-state {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--color-text-secondary);
}

.reader-state.error {
  color: #d04545;
}

.reader-body {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.outline-panel {
  width: 220px;
  flex: 0 0 220px;
  border-right: 1px solid var(--color-border);
  background-color: var(--color-surface);
  overflow: auto;
  padding: 10px 8px;
}

.outline-panel h3 {
  margin: 0 0 8px;
  font-size: 12px;
  color: var(--color-text-secondary);
}

.outline-root {
  margin: 0;
  padding: 0;
}

.reader-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 16px 0;
  background-color: color-mix(in srgb, #808080 14%, var(--color-bg));
}

.reader-scroll.single {
  display: flex;
  align-items: center;
  justify-content: center;
}

.perf-timing {
  position: absolute;
  left: -9999px;
}

.selection-notice {
  position: absolute;
  bottom: 16px;
  left: 50%;
  transform: translateX(-50%);
  background-color: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  padding: 8px 14px;
  font-size: 12px;
  color: var(--color-text);
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.2);
  z-index: 90;
  max-width: 80%;
}
</style>
