<script setup lang="ts">
/**
 * 正文缓存补齐设置（二期 E0；三期 R4/T8 按原型 06 页排成「一行说明 + 进度条 + 暂停 / 继续 + 读数」；
 * R5/C4 按 owner 意见 12 改成大白话）：固定的说明句讲清这是干什么的，状态行只报此刻的进度。
 * 任务本身由 `src/reader/backfill.ts` 驱动，应用启动后闲下来会自动开始，能暂停或继续。
 */
import { computed, onMounted } from "vue";
import {
  pageCache,
  pausePageTextBackfill,
  refreshPageCacheStatus,
  resumePageTextBackfill,
} from "../../reader/backfill";

onMounted(() => {
  void refreshPageCacheStatus();
});

/** 这一轮已经处理过的篇数（补上了的 + 补不了的）和总数。还没开始跑时只有「剩余」是准的。 */
const done = computed(() => pageCache.filled + pageCache.failed);
const total = computed(() => done.value + pageCache.remaining);
const percent = computed(() => {
  if (total.value > 0) {
    return Math.min(100, Math.round((done.value / total.value) * 100));
  }
  return pageCache.status === "done" ? 100 : 0;
});
const progressLabel = computed(() => `${done.value} / ${total.value} 篇`);

/** 状态行：只报此刻的进度，不用术语。 */
const summaryText = computed(() => {
  switch (pageCache.status) {
    case "running":
      return `进行中 ${progressLabel.value}`;
    case "paused":
      return `已暂停 ${progressLabel.value}`;
    case "done":
      // 有补不了的就不写「都补齐了」：它们确实还没有正文。
      return pageCache.failed > 0
        ? `这一轮处理完 ${pageCache.filled} 篇，另有 ${pageCache.failed} 篇处理不了（文件缺失或不是 PDF）`
        : "都处理完了，没有要处理的文献";
    case "unavailable":
      return "不可用（没连上应用命令）";
    default:
      return pageCache.remaining > 0 ? `还没开始，要处理 ${pageCache.remaining} 篇` : "还没开始";
  }
});

/** 按钮右边的读数：进行中是百分比，暂停时照原型写「已暂停」。 */
const metaText = computed(() => {
  switch (pageCache.status) {
    case "running":
      return `${percent.value}%`;
    case "paused":
      return "已暂停";
    case "done":
      // 有补了的就不写「已完成」：它们确实还没有正文。
      return pageCache.failed > 0 ? "有处理不了的" : "已完成";
    case "unavailable":
      return "不可用";
    default:
      return "";
  }
});
</script>

<template>
  <div class="cache-row" data-testid="page-cache-section">
    <div class="cache-info">
      <p class="meta-note cache-desc" data-testid="page-cache-desc">
        为还没打开过的文献提前保存每页文字，这样全文检索能搜到它们、科研助手也能读它们的原文。后台自动进行，可暂停。
      </p>
      <div class="cache-line" data-testid="page-cache-summary">
        {{ summaryText }}
      </div>
      <div
        class="progress"
        role="progressbar"
        aria-label="缓存进度"
        aria-valuemin="0"
        aria-valuemax="100"
        :aria-valuenow="percent"
        data-testid="page-cache-progress"
      >
        <div class="progress-fill" :style="{ width: `${percent}%` }"></div>
      </div>
      <p
        v-if="pageCache.status === 'running' && pageCache.currentTitle !== ''"
        class="meta-note cache-current"
        :title="pageCache.currentTitle"
        data-testid="page-cache-current"
      >
        正在处理：{{ pageCache.currentTitle }}
      </p>
      <p v-if="pageCache.error !== ''" class="meta-note is-error" data-testid="page-cache-error">
        {{ pageCache.error }}
      </p>
    </div>
    <div class="cache-actions">
      <button
        v-if="pageCache.status === 'running'"
        type="button"
        class="btn btn-ghost btn-sm"
        data-testid="page-cache-pause"
        @click="pausePageTextBackfill()"
      >
        暂停
      </button>
      <button
        v-else
        type="button"
        class="btn btn-ghost btn-sm"
        data-testid="page-cache-resume"
        @click="resumePageTextBackfill()"
      >
        {{ pageCache.status === "paused" ? "继续" : "立即处理" }}
      </button>
      <span class="mono cache-meta" data-testid="page-cache-meta">{{ metaText }}</span>
    </div>
  </div>
</template>
