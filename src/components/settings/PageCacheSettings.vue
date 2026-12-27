<script setup lang="ts">
/**
 * 正文缓存补齐设置（二期 E0；三期 R4/T8 按原型 06 页排成「一行说明 + 进度条 + 暂停 / 继续 + 读数」）：
 * 文献要在阅读器里打开过一次，工具（检索、读原文）才能看到它的正文；这里管的是后台那条
 * 「把从未打开过的文献一篇一篇补齐」的隐藏渲染任务，能暂停或继续。
 * 任务本身由 `src/reader/backfill.ts` 驱动，应用启动后闲下来会自动开始。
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
const inProgress = computed(() => pageCache.status === "running" || pageCache.status === "paused");
const percent = computed(() => {
  if (total.value > 0) {
    return Math.min(100, Math.round((done.value / total.value) * 100));
  }
  return pageCache.status === "done" ? 100 : 0;
});
const progressLabel = computed(() => `${done.value} / ${total.value} 篇`);

/** 按钮右边的读数：进行中是百分比，暂停时照原型写「已暂停」。 */
const metaText = computed(() => {
  switch (pageCache.status) {
    case "running":
      return `${percent.value}%`;
    case "paused":
      return "已暂停";
    case "done":
      // 有补了的就不写「已完成」：它们确实还没有正文。
      return pageCache.failed > 0 ? "有补不了的" : "已完成";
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
      <div class="cache-line" data-testid="page-cache-summary">
        <template v-if="inProgress">
          文献全文缓存
          <span class="mono">{{ progressLabel }}</span>，补齐后没打开过的文献也能检索全文、读原文
        </template>
        <template v-else-if="pageCache.status === 'done' && pageCache.failed > 0">
          这一轮补完了 <span class="mono">{{ pageCache.filled }} 篇</span>，另有
          <span class="mono">{{ pageCache.failed }} 篇</span>补不了（文件缺失或不是 PDF）
        </template>
        <template v-else-if="pageCache.status === 'done'">
          文献全文缓存已补齐，没有待补的文献
        </template>
        <template v-else-if="pageCache.status === 'unavailable'">
          不可用（没连上应用命令）
        </template>
        <template v-else-if="pageCache.remaining > 0">
          文献全文缓存待补
          <span class="mono">{{ pageCache.remaining }} 篇</span
          >，补齐后没打开过的文献也能检索全文、读原文
        </template>
        <template v-else>文献全文缓存还没有开始</template>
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
        正在补齐：{{ pageCache.currentTitle }}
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
        {{ pageCache.status === "paused" ? "继续" : "立即补齐" }}
      </button>
      <span class="mono cache-meta" data-testid="page-cache-meta">{{ metaText }}</span>
    </div>
  </div>
</template>
