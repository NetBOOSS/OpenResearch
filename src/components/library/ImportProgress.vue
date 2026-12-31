<script setup lang="ts">
/**
 * 导入进度 / 汇总条（v0.4.7）：所有导入入口共用一份全局会话。
 * 运行中显示计数、进度条、当前文件、逐文件状态和「停止」；结束后显示成功 / 重复 /
 * 失败汇总、被拒的非 PDF 清单、单篇失败重试与「打开目录」。
 */
import { computed } from "vue";
import {
  clearImportSession,
  duplicateIsInTarget,
  importSession,
  importSummary,
  moveDuplicateToTarget,
  retryFailed,
  stopImport,
  type ImportFileResult,
} from "../../importFlow";
import { showToast } from "../../toast";

const emit = defineEmits<{
  /** 汇总条的「打开目录」：由宿主决定怎么切范围（文献列表 / 应用顶层各走各的）。 */
  "open-collection": [id: number];
}>();

const session = importSession;
const summary = importSummary;

const percent = computed(() => {
  const current = session.value;
  if (!current || current.total === 0) {
    return 0;
  }
  return Math.round((current.done / current.total) * 100);
});

const failedResults = computed(() =>
  (session.value?.results ?? []).filter((result) => result.outcome?.status === "failed"),
);

function statusText(result: ImportFileResult): string {
  if (result.outcome === null) {
    return "已停止，未处理";
  }
  switch (result.outcome.status) {
    case "added":
      return result.outcome.metadataMissing ? "已导入，但未能读取标题/作者" : "导入成功";
    case "duplicate": {
      const where = result.outcome.collectionName ?? "未分组";
      return result.moved
        ? `已移动到「${session.value?.targetLabel ?? "本目录"}」`
        : `已在「${where}」，已跳过`;
    }
    case "failed": {
      // Rust 侧的消息带源路径前缀（`/path/file.pdf：不是有效的 PDF 文件`），只留原因。
      const message = result.outcome.message;
      const cut = message.indexOf("：");
      return cut >= 0 ? message.slice(cut + 1) : message;
    }
  }
}

function statusKind(result: ImportFileResult): "ok" | "warn" | "error" | "muted" {
  if (result.outcome === null) {
    return "muted";
  }
  if (result.outcome.status === "added") {
    return result.outcome.metadataMissing ? "warn" : "ok";
  }
  if (result.outcome.status === "duplicate") {
    return "warn";
  }
  return "error";
}

function canMove(result: ImportFileResult): boolean {
  return result.outcome?.status === "duplicate" && !duplicateIsInTarget(result) && !result.moved;
}

async function onMove(result: ImportFileResult) {
  try {
    await moveDuplicateToTarget(result);
  } catch {
    showToast("移动失败：请稍后再试");
  }
}

async function onRetryAll() {
  await retryFailed();
}

async function onRetryOne(result: ImportFileResult) {
  await retryFailed([result.path]);
}
</script>

<template>
  <div v-if="session" class="import-panel" data-testid="import-progress">
    <template v-if="session.phase === 'running'">
      <div class="panel-head">
        <span class="panel-title" data-testid="import-progress-count">
          正在导入到「{{ session.targetLabel }}」 · {{ session.done }} / {{ session.total }}
        </span>
        <button type="button" class="panel-btn stop" data-testid="import-stop" @click="stopImport">
          停止
        </button>
      </div>
      <div
        class="progress-track"
        role="progressbar"
        :aria-valuenow="percent"
        aria-valuemin="0"
        aria-valuemax="100"
      >
        <div class="progress-fill" :style="{ width: `${percent}%` }"></div>
      </div>
      <p v-if="session.currentName" class="current" data-testid="import-current">
        正在处理：{{ session.currentName }}
      </p>
      <ul v-if="session.results.length > 0" class="file-list" data-testid="import-file-list">
        <li
          v-for="result in session.results"
          :key="result.path"
          :class="['file-row', statusKind(result)]"
          data-testid="import-file-row"
        >
          <span class="file-name" :title="result.path">{{ result.name }}</span>
          <span class="file-status">{{ statusText(result) }}</span>
        </li>
      </ul>
    </template>

    <template v-else>
      <div class="panel-head">
        <span class="panel-title" data-testid="import-summary">
          <template v-if="session.total === 0">没有可导入的 PDF</template>
          <template v-else-if="summary && summary.skipped > 0">
            已停止：成功 {{ summary.added }}，重复 {{ summary.duplicates }}，失败
            {{ summary.failed }}，未处理 {{ summary.skipped }}
          </template>
          <template v-else-if="summary">
            导入完成：成功 {{ summary.added }}，重复 {{ summary.duplicates }}，失败
            {{ summary.failed }}
          </template>
          <template v-else>没有可导入的 PDF</template>
        </span>
        <span class="panel-actions">
          <button
            v-if="failedResults.length > 1"
            type="button"
            class="panel-btn"
            data-testid="import-retry"
            @click="onRetryAll"
          >
            重试失败（{{ failedResults.length }}）
          </button>
          <button
            v-if="session.targetCollectionId !== null"
            type="button"
            class="panel-btn"
            data-testid="import-open-collection"
            @click="emit('open-collection', session.targetCollectionId)"
          >
            打开目录
          </button>
          <button
            type="button"
            class="panel-btn muted"
            data-testid="import-dismiss"
            @click="clearImportSession"
          >
            清除
          </button>
        </span>
      </div>
      <p
        v-if="summary && summary.rejected.length > 0"
        class="rejected"
        data-testid="import-rejected"
      >
        已忽略 {{ summary.rejected.length }} 个非 PDF 文件：{{ summary.rejected.join("、") }}
      </p>
      <ul v-if="session.results.length > 0" class="file-list" data-testid="import-file-list">
        <li
          v-for="result in session.results"
          :key="result.path"
          :class="['file-row', statusKind(result)]"
          data-testid="import-file-row"
        >
          <span class="file-name" :title="result.path">{{ result.name }}</span>
          <span class="file-status">{{ statusText(result) }}</span>
          <button
            v-if="canMove(result)"
            type="button"
            class="panel-btn"
            data-testid="import-move-to-target"
            @click="onMove(result)"
          >
            移动到本目录
          </button>
          <button
            v-if="result.outcome?.status === 'failed'"
            type="button"
            class="panel-btn"
            data-testid="import-retry-one"
            @click="onRetryOne(result)"
          >
            重试
          </button>
        </li>
      </ul>
      <p v-else-if="summary && summary.rejected.length === 0" class="rejected">
        没有可导入的 PDF 文件。
      </p>
    </template>
  </div>
</template>

<style scoped>
.import-panel {
  flex: none;
  margin: 0 20px 10px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  background: var(--surface);
  font-size: 12px;
  color: var(--fg-2);
}

.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.panel-title {
  min-width: 0;
}

.panel-actions {
  flex: none;
  display: inline-flex;
  gap: 6px;
}

.panel-btn {
  border: 1px solid var(--border);
  background: var(--panel-bg);
  padding: 2px 8px;
  font-size: 11.5px;
  color: var(--fg-2);
  cursor: pointer;
}

.panel-btn:hover {
  border-color: var(--border-strong);
  color: var(--fg);
}

.panel-btn.stop {
  border-color: color-mix(in srgb, #e05252 55%, var(--border));
  color: #a53434;
}

.panel-btn.muted {
  border-color: transparent;
  background: none;
  color: var(--muted);
}

.progress-track {
  margin-top: 8px;
  height: 4px;
  background: var(--border);
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  background: #34c77b;
  transition: width var(--motion-fast) var(--ease-standard);
}

.current {
  margin: 8px 0 0;
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rejected {
  margin: 8px 0 0;
  color: #96621a;
}

.file-list {
  margin: 8px 0 0;
  padding: 0;
  list-style: none;
  max-height: 132px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.file-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.file-name {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-status {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-row.ok .file-status {
  color: #1d7a4c;
}

.file-row.warn .file-status {
  color: #96621a;
}

.file-row.error .file-status {
  color: #a53434;
}

.file-row.muted .file-status {
  color: var(--muted);
}
</style>
