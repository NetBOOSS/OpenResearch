<script setup lang="ts">
/**
 * 整篇译文面板（T6.4 / T6.5；M7 F6 起停靠在 PDF 右边）：
 * 左边是 PDF 原文、右边是逐段译文，两边滚动联动。联动在 PdfReader 里做（它知道每段在哪一页），
 * 这里只负责两头：把某一段滚到面板顶端（scrollToSegment），和报告「现在最上面露出来的是哪一段」（viewing）。
 * 点某一段是请 PdfReader 把 PDF 滚到这一段（seek）。
 *
 * 「只看译文」把 PDF 藏起来、译文占满宽度；「原文」在每段译文上方显示这一段的原文
 * （PDF 不在眼前时拿它对照——原来那个「左原文、右译文」的独立对照视图并进了这里）。
 *
 * 任务状态在 src/ai/translationStore.ts 里（按文献保存，面板关了再开不丢进度）。
 * 后端每派发一段推一条「开始」事件：正在译的段显示「翻译中…」，其余显示「等待翻译…」（T7.4）。
 */
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { CONCURRENCY_CHOICES, type TranslationSegment } from "../../api/translation";
import {
  concurrency,
  concurrencyError,
  jobOf,
  openTranslation,
  retrySegment,
  saveConcurrency,
  startTranslation,
} from "../../ai/translationStore";

// 渲染库不小，等出现第一段译文时再加载。
const MarkdownContent = defineAsyncComponent(() => import("../../ai/MarkdownContent.vue"));

const props = withDefaults(
  defineProps<{
    paperId: number;
    /** 全文文本（阅读器提取） */
    getFullText: () => Promise<string>;
    /** PDF 藏起来了：译文占满宽度 */
    translationOnly?: boolean;
    /** 一打开就自动开始整篇翻译（文献列表行菜单的「全文翻译」） */
    autostart?: boolean;
    /** PDF 那边正读到的段：高亮它 */
    activeSegment?: number | null;
  }>(),
  { translationOnly: false, autostart: false, activeSegment: null },
);

const emit = defineEmits<{
  /** 面板滚到了这一段上（最上面露出来的是它） */
  viewing: [segmentIndex: number];
  /** 读者点了这一段：请把 PDF 滚到它所在的位置 */
  seek: [segmentIndex: number];
  close: [];
  "update:translationOnly": [value: boolean];
}>();

/** 每段译文上方是否显示原文。 */
const showSource = ref(false);

const job = computed(() => jobOf(props.paperId));

const doneCount = computed(() => job.value.segments.filter((s) => s.status === "done").length);
const remainingCount = computed(() => job.value.segments.filter((s) => s.status !== "done").length);

/** 进度条：翻译进行中看这一轮，平时看缓存里已译的比例。 */
const total = computed(() => (job.value.total > 0 ? job.value.total : job.value.segments.length));
const done = computed(() => (job.value.total > 0 ? job.value.done : doneCount.value));
const percent = computed(() =>
  total.value > 0 ? Math.round((done.value / total.value) * 100) : 0,
);

const progressText = computed(() => {
  if (job.value.extracting) {
    return "正在提取全文…";
  }
  if (job.value.translating && job.value.total > 0) {
    return `已翻译 ${job.value.done} / ${job.value.total} 段`;
  }
  return total.value > 0 ? `已译 ${done.value} / ${total.value} 段` : "";
});

/** 可以开始：没有在跑、缓存已读完，并且要么还没有任何缓存（第一次翻译），要么还有没译完的段。 */
const canStart = computed(
  () =>
    !job.value.translating &&
    !job.value.loading &&
    (job.value.segments.length === 0 || remainingCount.value > 0),
);

const startLabel = computed(() => {
  if (job.value.translating) {
    return "翻译中…";
  }
  if (job.value.segments.length === 0) {
    return "翻译全文";
  }
  return remainingCount.value > 0 ? `翻译剩余 ${remainingCount.value} 段` : "已全部译完";
});

const errorText = computed(() => job.value.error || concurrencyError.value);

const isRetrying = (segment: TranslationSegment) =>
  job.value.retrying[segment.segmentIndex] === true;
const failureOf = (segment: TranslationSegment) => job.value.failures[segment.segmentIndex] ?? "";
const isActive = (segment: TranslationSegment) => props.activeSegment === segment.segmentIndex;

function start() {
  void startTranslation(props.paperId, props.getFullText);
}

function onChangeConcurrency(event: Event) {
  void saveConcurrency(Number((event.target as HTMLSelectElement).value));
}

// ---------- 滚动位置 ↔ 段 ----------
/** 滚到某一段时，让它离面板顶端留这么远。 */
const SEGMENT_LEAD = 12;
/**
 * 判定「哪一段还在留白线下面」时留的容差（像素）。
 * scrollTop 只能落在整数像素上，而行高常是小数（比如 22.4px）：scrollToSegment 对齐完，那一段的上沿
 * 常常落在留白线下方零点几像素。不留容差的话，面板会把自己刚对齐到的那一段判成上一段
 * （实测 PDF 带着面板对齐 9 页，有 2 页如此）。
 */
const SEGMENT_TOLERANCE = 1;

const scrollEl = ref<HTMLElement | null>(null);
/** 上一次报出去的段。面板刚打开、内容刚变长时的那一下不算读者在滚，不报。 */
let reported: number | null = null;
let frame: number | null = null;

/**
 * 最上面露出来的那一段：顶端往下留出的那一小段空隙之后还看得到的第一段。
 * 量的时候带上这段空隙，和 scrollToSegment 对齐的位置才一致；滚到底时是最后一段。
 */
function topSegment(): number | null {
  const el = scrollEl.value;
  if (!el) {
    return null;
  }
  const edge = el.getBoundingClientRect().top + SEGMENT_LEAD + SEGMENT_TOLERANCE;
  let last: number | null = null;
  for (const row of el.querySelectorAll<HTMLElement>(".segment-row")) {
    last = Number(row.dataset.segment);
    if (row.getBoundingClientRect().bottom > edge) {
      return last;
    }
  }
  return last;
}

function onScroll() {
  if (frame !== null) {
    return;
  }
  const report = () => {
    frame = null;
    if (scrollEl.value && scrollEl.value.getBoundingClientRect().width !== lastWidth) {
      // 面板刚变了宽度（切「只看译文」、窗口缩放）：行在重新折行，这次滚动是折行带来的，不是读者在滚。
      // keepTopSegment 马上会把刚才在最上面的那一段滚回来，到那时再报。
      return;
    }
    const current = topSegment();
    if (current !== null && current !== reported) {
      reported = current;
      emit("viewing", current);
    }
  };
  // 一帧最多算一次；没有动画帧的环境（测试）里直接算。
  if (typeof requestAnimationFrame === "function") {
    frame = requestAnimationFrame(report);
  } else {
    report();
  }
}

/**
 * 把某一段滚到面板顶端（PDF 那边滚到了这一段）。已经在顶上就不动，免得来回触发滚动。
 * 返回有没有真的滚动：滚了，阅读器才知道接下来面板冒出的滚动事件是这次带出来的。
 */
function scrollToSegment(segmentIndex: number): boolean {
  const el = scrollEl.value;
  const row = el?.querySelector<HTMLElement>(`.segment-row[data-segment="${segmentIndex}"]`);
  if (!el || !row) {
    return false;
  }
  const delta = row.getBoundingClientRect().top - el.getBoundingClientRect().top - SEGMENT_LEAD;
  if (Math.abs(delta) < 4) {
    return false;
  }
  // 这次滚动是我们自己发起的：不用再报回去。
  reported = segmentIndex;
  el.scrollTop += delta;
  return true;
}

defineExpose({ scrollToSegment });

/**
 * 面板宽度变了（切「只看译文」、窗口缩放、旁边的栏开合）：行重新折行，同一个滚动位置对应的就不是
 * 原来那一段了——切到「只看译文」时面板变宽一倍多，同样的 scrollTop 已经落在很靠后的段落上。
 * 变完把刚才在最上面的那一段滚回顶端：读到哪里还停在哪里。
 * 只认宽度：高度变了不折行，滚动位置不用动。
 */
let lastWidth = 0;
let resizeObserver: ResizeObserver | null = null;

function keepTopSegment() {
  const el = scrollEl.value;
  if (!el) {
    return;
  }
  const width = el.getBoundingClientRect().width;
  if (width === lastWidth) {
    return;
  }
  lastWidth = width;
  const target = reported;
  if (target === null) {
    // 还没报过段：面板一直在顶端，变宽变窄都还在顶端。
    return;
  }
  // 样式都已经按新宽度落定；等这一轮 DOM 更新刷完再量。
  void nextTick(() => {
    if (scrollEl.value) {
      scrollToSegment(target);
    }
  });
}

function watchWidth() {
  const el = scrollEl.value;
  if (!el) {
    return;
  }
  lastWidth = el.getBoundingClientRect().width;
  if (typeof ResizeObserver === "function") {
    resizeObserver = new ResizeObserver(keepTopSegment);
    resizeObserver.observe(el);
  }
}

/** 点某一段的任意位置（重译按钮除外）：请 PDF 滚到这一段。 */
function onRowClick(event: MouseEvent, segmentIndex: number) {
  if (event.target instanceof Element && event.target.closest("button, a")) {
    return;
  }
  emit("seek", segmentIndex);
}

onMounted(async () => {
  watchWidth();
  await openTranslation(props.paperId);
  if (props.autostart && canStart.value) {
    void start();
  }
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
});
</script>

<template>
  <section
    class="translate-view"
    :class="{ full: props.translationOnly }"
    data-testid="translate-view"
    :data-loading="job.loading"
    :data-translating="job.translating"
  >
    <header class="translate-toolbar">
      <button
        type="button"
        class="switch"
        :class="{ active: props.translationOnly }"
        data-testid="translate-only"
        :title="props.translationOnly ? '重新显示左边的 PDF' : '藏起 PDF，译文占满宽度'"
        @click="emit('update:translationOnly', !props.translationOnly)"
      >
        只看译文
      </button>
      <button
        type="button"
        class="switch"
        :class="{ active: showSource }"
        data-testid="translate-show-source"
        title="在每段译文上方显示这一段的原文"
        @click="showSource = !showSource"
      >
        原文
      </button>

      <span class="progress-text" data-testid="translate-progress-text">{{ progressText }}</span>
      <div
        v-if="total > 0"
        class="progress-bar"
        role="progressbar"
        aria-label="翻译进度"
        :aria-valuenow="percent"
        aria-valuemin="0"
        aria-valuemax="100"
      >
        <div class="progress-fill" :style="{ width: `${percent}%` }"></div>
      </div>

      <label class="concurrency" title="同时翻译的段数。本地模型算力有限时调小更稳">
        并发
        <select
          :value="concurrency"
          data-testid="translate-concurrency"
          :disabled="job.translating"
          @change="onChangeConcurrency"
        >
          <option v-for="n in CONCURRENCY_CHOICES" :key="n" :value="n">{{ n }}</option>
        </select>
      </label>

      <button
        type="button"
        class="start-button"
        data-testid="translate-start"
        :disabled="!canStart"
        @click="start()"
      >
        {{ startLabel }}
      </button>
      <button
        type="button"
        class="panel-close"
        data-testid="translate-close"
        title="收起译文"
        aria-label="收起译文"
        @click="emit('close')"
      >
        ×
      </button>
    </header>

    <p v-if="errorText !== ''" class="translate-error" data-testid="translate-error" role="alert">
      {{ errorText }}
    </p>

    <div ref="scrollEl" class="translate-scroll" data-testid="translate-scroll" @scroll="onScroll">
      <div v-if="job.extracting" class="translate-state" data-testid="translate-extracting">
        正在提取全文…
      </div>
      <div
        v-else-if="job.segments.length === 0"
        class="translate-state"
        data-testid="translate-empty"
      >
        <p v-if="job.loading">正在读取翻译缓存…</p>
        <template v-else>
          <p>这篇文献还没有整篇翻译。</p>
          <p>
            点「翻译全文」开始：按段落逐段翻译，进度实时显示。译完的段落会缓存下来，
            下次打开不用重译。
          </p>
        </template>
      </div>

      <article
        v-for="(segment, index) in job.segments"
        :key="segment.segmentIndex"
        class="segment-row"
        :class="{ active: isActive(segment) }"
        :data-segment="segment.segmentIndex"
        :data-status="segment.status"
        :title="isActive(segment) ? 'PDF 正读到这里' : '点击：把 PDF 滚到这一段'"
        @click="onRowClick($event, segment.segmentIndex)"
      >
        <span class="segment-index">{{ index + 1 }}</span>
        <div class="segment-body">
          <div v-if="showSource" class="segment-source">{{ segment.sourceText }}</div>
          <div
            class="segment-target"
            :class="{
              failed: segment.status === 'failed',
            }"
          >
            <MarkdownContent v-if="segment.status === 'done'" :source="segment.translatedText" />
            <span
              v-else-if="segment.status === 'failed'"
              class="segment-state failed"
              data-testid="translate-segment-failed"
            >
              翻译失败<template v-if="failureOf(segment) !== ''"
                >：{{ failureOf(segment) }}</template
              >
            </span>
            <span
              v-else-if="segment.status === 'running'"
              class="segment-state running"
              data-testid="translate-segment-running"
            >
              翻译中…
            </span>
            <span v-else class="segment-state" data-testid="translate-segment-pending"
              >等待翻译…</span
            >
            <button
              v-if="segment.status === 'done' || segment.status === 'failed'"
              type="button"
              class="segment-retry"
              data-testid="translate-segment-retry"
              :disabled="isRetrying(segment) || job.translating"
              :title="
                segment.status === 'failed' ? '重新翻译这一段' : '对这段的译文不满意时重新翻译'
              "
              @click.stop="retrySegment(props.paperId, segment.segmentIndex)"
            >
              {{ isRetrying(segment) ? "重译中…" : "重译" }}
            </button>
          </div>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
/* 停靠在 PDF 右边：占阅读区不到一半，PDF 那边按剩下的宽度适宽。 */
.translate-view {
  display: flex;
  flex-direction: column;
  flex: 0 0 44%;
  min-width: 300px;
  max-width: 720px;
  min-height: 0;
  overflow: hidden;
  background-color: var(--color-surface);
  border-left: 1px solid var(--color-border);
}

/* 只看译文：PDF 藏起来了，占满。 */
.translate-view.full {
  flex: 1 1 auto;
  max-width: none;
}

.translate-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--color-border);
  flex: 0 0 auto;
}

.switch {
  flex: 0 0 auto;
  border: 1px solid var(--color-border);
  background: transparent;
  color: var(--color-text);
  font-family: inherit;
  font-size: 12px;
  padding: 3px 8px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
}

.switch:hover {
  background-color: var(--color-surface-hover);
}

.switch.active {
  border-color: var(--color-accent);
  background-color: color-mix(in srgb, var(--color-accent) 16%, transparent);
  color: var(--color-accent);
}

.progress-text {
  font-size: 12px;
  color: var(--color-text-secondary);
  white-space: nowrap;
}

.progress-bar {
  flex: 1 1 auto;
  min-width: 40px;
  height: 6px;
  border-radius: 3px;
  background-color: var(--color-surface-hover);
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  background-color: var(--color-accent);
  transition: width 0.2s ease;
}

.concurrency {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--color-text-secondary);
  white-space: nowrap;
}

.concurrency select {
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background-color: var(--color-bg);
  color: var(--color-text);
  font-family: inherit;
  font-size: 12px;
  padding: 2px 4px;
}

.start-button {
  flex: 0 0 auto;
  border: 1px solid var(--color-accent);
  border-radius: 6px;
  background: transparent;
  color: var(--color-accent);
  font-family: inherit;
  font-size: 12px;
  padding: 3px 10px;
  cursor: pointer;
  white-space: nowrap;
}

.start-button:disabled {
  border-color: var(--color-border);
  color: var(--color-text-secondary);
  cursor: default;
}

.panel-close {
  flex: 0 0 auto;
  border: none;
  background: transparent;
  color: var(--color-text-secondary);
  font-size: 15px;
  line-height: 1;
  padding: 3px 5px;
  border-radius: 4px;
  cursor: pointer;
}

.panel-close:hover {
  background-color: var(--color-surface-hover);
  color: var(--color-text);
}

.translate-error {
  margin: 0;
  padding: 6px 12px;
  border-bottom: 1px solid var(--color-border);
  color: #d04545;
  font-size: 12px;
}

.translate-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 10px 12px 24px;
  background-color: var(--color-bg);
  /* 滚动位置由自己算（最上面露出来的是哪一段），不要浏览器替我们锚定 */
  overflow-anchor: none;
}

.translate-state {
  color: var(--color-text-secondary);
  font-size: 13px;
}

.translate-state p {
  margin: 0 0 6px;
}

/* 一行 = 一段译文：序号 | 正文（可选的原文在上、译文在下）。 */
.segment-row {
  display: grid;
  grid-template-columns: 22px minmax(0, 1fr);
  column-gap: 8px;
  padding: 8px 4px;
  border-bottom: 1px solid color-mix(in srgb, var(--color-border) 60%, transparent);
  border-radius: 6px;
  cursor: pointer;
}

/* PDF 那边正读到的这一段：左边一条强调色的竖线，一眼找得到。 */
.segment-row.active {
  background-color: color-mix(in srgb, var(--color-accent) 8%, transparent);
  box-shadow: inset 3px 0 0 var(--color-accent);
}

.segment-index {
  font-size: 11px;
  color: var(--color-text-secondary);
  padding-top: 3px;
}

.segment-body {
  min-width: 0;
}

.segment-source {
  margin-bottom: 3px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--color-text-secondary);
  overflow-wrap: anywhere;
}

.segment-target {
  position: relative;
  font-size: 13.5px;
  line-height: 1.7;
  overflow-wrap: anywhere;
  /* 给「重译」按钮留出位置 */
  padding-right: 44px;
}

.segment-state {
  color: var(--color-text-secondary);
  font-size: 12px;
}

.segment-state.failed {
  color: #d04545;
}

/* 正在译的段：强调色，旁边一小条来回伸缩的线——和「等待翻译…」一眼分得开。 */
.segment-state.running {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--color-accent);
}

.segment-state.running::after {
  content: "";
  width: 18px;
  height: 2px;
  border-radius: 1px;
  background-color: currentColor;
  transform-origin: left;
  animation: segment-working 1.1s ease-in-out infinite alternate;
}

@keyframes segment-working {
  from {
    transform: scaleX(0.25);
  }
  to {
    transform: scaleX(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .segment-state.running::after {
    animation: none;
  }
}

.segment-retry {
  position: absolute;
  right: 0;
  top: 2px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background-color: var(--color-surface);
  color: var(--color-text-secondary);
  font-family: inherit;
  font-size: 11px;
  padding: 1px 6px;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.12s ease;
}

/* 失败段的「重译」常驻；其余段落悬停或键盘聚焦时出现。 */
.segment-target.failed .segment-retry,
.segment-row:hover .segment-retry,
.segment-retry:focus-visible {
  opacity: 1;
}

.segment-retry:hover:not(:disabled) {
  color: var(--color-accent);
  border-color: var(--color-accent);
}
</style>
