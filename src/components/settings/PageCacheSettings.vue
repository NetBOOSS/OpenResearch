<script setup lang="ts">
/**
 * 正文缓存补齐设置（二期 E0）：文献要在阅读器里打开过一次，工具（检索、读原文）才能
 * 看到它的正文；这里管的是后台那条「把从未打开过的文献一篇一篇补齐」的隐藏渲染任务。
 *
 * 收起时一行状态；展开后能看到已补 / 失败 / 剩余篇数，能暂停或继续。任务本身由
 * `src/reader/backfill.ts` 驱动，应用启动后闲下来会自动开始。
 */
import { computed, onMounted, ref } from "vue";
import {
  pageCache,
  pausePageTextBackfill,
  refreshPageCacheStatus,
  resumePageTextBackfill,
} from "../../reader/backfill";

const expanded = ref(false);

const statusText = computed(() => {
  switch (pageCache.status) {
    case "running":
      return pageCache.currentTitle === "" ? "补齐中…" : `补齐中：${pageCache.currentTitle}`;
    case "paused":
      return "已暂停";
    case "done":
      // 有补不了的（文件没了、不是 PDF）时不写成「没有待补的」：它们确实还没有正文。
      return pageCache.failed > 0
        ? `补完了，有 ${pageCache.failed} 篇补不了（文件缺失或不是 PDF）`
        : "没有待补齐的文献";
    case "unavailable":
      return "不可用（没连上应用命令）";
    default:
      return pageCache.remaining > 0 ? `待补 ${pageCache.remaining} 篇` : "未开始";
  }
});

const progressText = computed(() => {
  const parts = [`已补 ${pageCache.filled} 篇`];
  if (pageCache.failed > 0) {
    parts.push(`失败 ${pageCache.failed} 篇`);
  }
  parts.push(`剩余 ${pageCache.remaining} 篇`);
  return parts.join(" · ");
});

onMounted(() => {
  void refreshPageCacheStatus();
});
</script>

<template>
  <section class="page-cache" data-testid="page-cache-section">
    <button
      type="button"
      class="page-cache-toggle"
      data-testid="page-cache-toggle"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      <span class="arrow" aria-hidden="true">{{ expanded ? "▾" : "▸" }}</span>
      正文缓存补齐
      <span class="page-cache-summary" data-testid="page-cache-summary">{{ statusText }}</span>
    </button>
    <div v-if="expanded" class="page-cache-body" data-testid="page-cache-body">
      <p class="hint">
        文献要在阅读器里打开过一次，科研助手的检索和读原文工具才能看到它的正文。
        应用会在后台把从未打开过的文献一篇一篇补齐（与打开文献时同一条文本管线，
        不弹出窗口）；这里可以暂停或继续。
      </p>
      <p class="facts" data-testid="page-cache-progress">{{ progressText }}</p>
      <p v-if="pageCache.error !== ''" class="error" data-testid="page-cache-error">
        {{ pageCache.error }}
      </p>
      <div class="actions">
        <button
          v-if="pageCache.status === 'running'"
          type="button"
          class="action"
          data-testid="page-cache-pause"
          @click="pausePageTextBackfill()"
        >
          暂停
        </button>
        <button
          v-else
          type="button"
          class="action"
          data-testid="page-cache-resume"
          @click="resumePageTextBackfill()"
        >
          {{ pageCache.status === "paused" ? "继续" : "立即补齐" }}
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.page-cache {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--color-border);
  font-size: 13px;
}

.page-cache-toggle {
  border: none;
  background: transparent;
  padding: 2px 0;
  font-family: inherit;
  font-size: 13px;
  color: var(--color-text);
  cursor: pointer;
  text-align: left;
}

.arrow {
  display: inline-block;
  width: 14px;
}

.page-cache-summary {
  margin-left: 8px;
  color: var(--color-text-secondary);
}

.page-cache-body {
  margin-top: 6px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.hint {
  margin: 0;
  color: var(--color-text-secondary);
  line-height: 1.6;
}

.facts {
  margin: 0;
}

.error {
  margin: 0;
  color: #d04545;
  overflow-wrap: anywhere;
}

.actions {
  display: flex;
  gap: 8px;
}

.action {
  padding: 3px 12px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-surface);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
}

.action:hover {
  border-color: var(--color-accent);
}
</style>
