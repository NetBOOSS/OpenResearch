<script setup lang="ts">
/**
 * 科研大脑的抽取产线设置（四期 M1）：说明句 + 进度（X/Y 篇）+ 暂停/继续 +
 * 自动抽取开关 + 失败重抽全部。worker 在应用启动时就跑着（Rust 侧），这里只
 * 读状态和发命令；打开设置页时拉一次状态，跑着的时候每两秒刷一次。
 */
import { computed, onBeforeUnmount, onMounted, reactive } from "vue";
import {
  kgBrainStatus,
  kgRetryFailedExtractions,
  kgSetBrainAuto,
  kgSetBrainQueuePaused,
  type BrainStatus,
} from "../../api/brain";

const state = reactive({
  loaded: false,
  paused: false,
  auto: true,
  error: "",
  status: null as BrainStatus | null,
});

let timer: ReturnType<typeof setInterval> | null = null;

async function refresh(): Promise<void> {
  try {
    const status = await kgBrainStatus();
    state.status = status;
    state.loaded = true;
  } catch (cause) {
    // 不在 Tauri 环境里（测试 / 浏览器调试）：停轮询，界面显示不可用。
    state.error = cause instanceof Error ? cause.message : String(cause);
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }
}

onMounted(() => {
  void refresh();
  timer = setInterval(() => void refresh(), 2000);
});

onBeforeUnmount(() => {
  if (timer !== null) clearInterval(timer);
});

async function togglePaused(): Promise<void> {
  const next = !state.paused;
  state.paused = next;
  try {
    await kgSetBrainQueuePaused(next);
    await refresh();
  } catch (cause) {
    state.paused = !next;
    state.error = cause instanceof Error ? cause.message : String(cause);
  }
}

async function toggleAuto(): Promise<void> {
  const next = !state.auto;
  state.auto = next;
  try {
    await kgSetBrainAuto(next);
  } catch (cause) {
    state.auto = !next;
    state.error = cause instanceof Error ? cause.message : String(cause);
  }
}

async function retryFailed(): Promise<void> {
  try {
    await kgRetryFailedExtractions();
    await refresh();
  } catch (cause) {
    state.error = cause instanceof Error ? cause.message : String(cause);
  }
}

/** 进度分母：进了队列的篇（done + pending + running + failed）。 */
const queued = computed(() => {
  const s = state.status;
  if (!s) return 0;
  return s.done + s.pending + s.running + s.failed;
});

const done = computed(() => state.status?.done ?? 0);

const percent = computed(() => {
  if (queued.value > 0) {
    return Math.min(100, Math.round((done.value / queued.value) * 100));
  }
  return 100;
});

/** 状态行：进度 + 正在抽的篇。 */
const summaryText = computed(() => {
  const s = state.status;
  if (!s) return "读取中…";
  const parts = [`已抽取 ${s.done} / ${queued.value} 篇`];
  if (s.current) {
    parts.push(
      `正在抽《${s.current.title}》第 ${s.current.segmentsDone}/${s.current.segmentsTotal} 段`,
    );
  } else if (s.pending > 0) {
    parts.push(`${s.pending} 篇排队中`);
  }
  if (s.failed > 0) {
    parts.push(`${s.failed} 篇失败`);
  }
  if (s.totalTriples > 0) {
    parts.push(`共 ${s.totalTriples} 条三元组`);
  }
  return parts.join("，");
});
</script>

<template>
  <div class="cache-row" data-testid="brain-section">
    <div class="cache-info">
      <p class="meta-note cache-desc" data-testid="brain-desc">
        打开过的文献会在后台自动整理成知识图谱（科研大脑的数据来源），用来回答「这几篇方法之间什么关系」这类问题。后台自动进行，可暂停。
      </p>
      <div class="cache-line" data-testid="brain-summary">
        {{ state.loaded ? summaryText : "读取中…" }}
      </div>
      <div
        class="progress"
        role="progressbar"
        aria-label="抽取进度"
        aria-valuemin="0"
        aria-valuemax="100"
        :aria-valuenow="percent"
        data-testid="brain-progress"
      >
        <div class="progress-fill" :style="{ width: `${percent}%` }"></div>
      </div>
      <p
        v-for="paper in state.status?.failedPapers ?? []"
        :key="paper.paperId"
        class="meta-note is-error"
        :title="paper.error"
        data-testid="brain-failed-paper"
      >
        《{{ paper.title }}》抽取失败
      </p>
      <p v-if="state.error !== ''" class="meta-note is-error" data-testid="brain-error">
        {{ state.error }}
      </p>
    </div>
    <div class="cache-actions">
      <label class="brain-auto" data-testid="brain-auto">
        <input type="checkbox" :checked="state.auto" @change="toggleAuto()" />
        自动抽取新文献
      </label>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        data-testid="brain-pause"
        @click="togglePaused()"
      >
        {{ state.paused ? "继续" : "暂停" }}
      </button>
      <button
        v-if="(state.status?.failed ?? 0) > 0"
        type="button"
        class="btn btn-ghost btn-sm"
        data-testid="brain-retry"
        @click="retryFailed()"
      >
        失败重抽全部
      </button>
      <span class="mono cache-meta" data-testid="brain-meta">
        {{ state.paused ? "已暂停" : `${percent}%` }}
      </span>
    </div>
  </div>
</template>

<style scoped>
.brain-auto {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--text-sm, 13px);
  color: var(--fg-2);
  white-space: nowrap;
}
</style>
