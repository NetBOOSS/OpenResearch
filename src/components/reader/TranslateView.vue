<script setup lang="ts">
/**
 * 对照视图（T6.4 / T6.5）：整篇翻译的入口与展示。
 *
 * 左原文、右译文按段落成对排在同一行里——对齐是结构保证的，不存在错位；
 * 整个视图只有一个滚动条，所以滚动天然同步。可以切成只看译文。
 *
 * 任务状态在 src/ai/translationStore.ts 里（按文献保存，视图关了再开不丢进度）。
 * 后端每派发一段推一条「开始」事件：正在译的段显示「翻译中…」，其余显示「等待翻译…」（T7.4）。
 */
import { computed, defineAsyncComponent, onMounted, ref } from "vue";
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

const props = defineProps<{
  paperId: number;
  /** 全文文本（阅读器提取） */
  getFullText: () => Promise<string>;
}>();

const mode = ref<"compare" | "translation">("compare");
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

function start() {
  void startTranslation(props.paperId, props.getFullText);
}

function onChangeConcurrency(event: Event) {
  void saveConcurrency(Number((event.target as HTMLSelectElement).value));
}

onMounted(() => {
  void openTranslation(props.paperId);
});
</script>

<template>
  <section
    class="translate-view"
    data-testid="translate-view"
    :data-loading="job.loading"
    :data-translating="job.translating"
  >
    <header class="translate-toolbar">
      <div class="segmented" role="group" aria-label="显示方式">
        <button
          type="button"
          :class="{ active: mode === 'compare' }"
          data-testid="translate-mode-compare"
          @click="mode = 'compare'"
        >
          对照
        </button>
        <button
          type="button"
          :class="{ active: mode === 'translation' }"
          data-testid="translate-mode-translation"
          @click="mode = 'translation'"
        >
          纯译文
        </button>
      </div>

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
    </header>

    <p v-if="errorText !== ''" class="translate-error" data-testid="translate-error" role="alert">
      {{ errorText }}
    </p>

    <div
      class="translate-scroll"
      :class="{ 'pure-translation': mode === 'translation' }"
      data-testid="translate-scroll"
    >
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
        :class="{ 'pure-translation': mode === 'translation' }"
        :data-segment="segment.segmentIndex"
        :data-status="segment.status"
      >
        <div v-if="mode === 'compare'" class="segment-index">{{ index + 1 }}</div>
        <div v-if="mode === 'compare'" class="segment-source">{{ segment.sourceText }}</div>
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
            翻译失败<template v-if="failureOf(segment) !== ''">：{{ failureOf(segment) }}</template>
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
            :title="segment.status === 'failed' ? '重新翻译这一段' : '对这段的译文不满意时重新翻译'"
            @click="retrySegment(props.paperId, segment.segmentIndex)"
          >
            {{ isRetrying(segment) ? "重译中…" : "重译" }}
          </button>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.translate-view {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background-color: var(--color-surface);
}

.translate-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--color-border);
  flex: 0 0 auto;
}

.segmented {
  display: flex;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  overflow: hidden;
}

.segmented button {
  border: none;
  background: transparent;
  color: var(--color-text);
  font-family: inherit;
  font-size: 12px;
  padding: 3px 10px;
  cursor: pointer;
}

.segmented button.active {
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
  min-width: 60px;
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
  padding: 12px 16px 24px;
  background-color: var(--color-bg);
}

.translate-state {
  color: var(--color-text-secondary);
  font-size: 13px;
}

.translate-state p {
  margin: 0 0 6px;
}

/* 一行 = 一对段落：序号 | 原文 | 译文。行高取两者里较高的那个，天然对齐。 */
.segment-row {
  display: grid;
  grid-template-columns: 26px minmax(0, 1fr) minmax(0, 1fr);
  column-gap: 16px;
  padding: 10px 0;
  border-bottom: 1px solid color-mix(in srgb, var(--color-border) 60%, transparent);
}

.segment-row.pure-translation {
  grid-template-columns: minmax(0, 1fr);
  max-width: 860px;
}

.segment-index {
  font-size: 11px;
  color: var(--color-text-secondary);
  padding-top: 3px;
}

.segment-source {
  font-size: 13px;
  line-height: 1.7;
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
