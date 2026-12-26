<script setup lang="ts">
/**
 * 工具箱「备注」标签（三期 R1/T3）：当前文献的页内备注列表。
 * 页码+摘要+时间，按页码或时间排序可切；点一条 → 阅读器翻到那一页并高亮
 * （经 annotationStore 的 noteUi 信号）；「新增备注」让阅读器进入放置模式
 * （M7 的交互：点一次放置、写完点别处结束）。没打开文献时给占位提示。
 */
import { computed, ref, watch } from "vue";
import type { PaperRecord } from "../../api/library";
import type { NoteRecord } from "../../api/annotations";
import {
  loadNotes,
  noteSnippet,
  notesOf,
  requestNoteJump,
  requestPlaceNote,
} from "../../reader/annotationStore";
import { formatStoredTimeAsLocal } from "../../time";

const props = defineProps<{
  /** 正在阅读的文献；null = 没有打开文献 */
  paper?: PaperRecord | null;
}>();

const paperId = computed(() => props.paper?.id ?? null);

// 打开标签 / 换文献时读一遍（阅读器挂载时也会读，重复读是幂等的覆盖）。
watch(
  paperId,
  (id) => {
    if (id !== null) {
      void loadNotes(id);
    }
  },
  { immediate: true },
);

const notes = computed(() => (paperId.value === null ? [] : notesOf(paperId.value)));

// ---------- 排序：按页码（默认，后端顺序）或按时间（新的在前） ----------
const sortBy = ref<"page" | "time">("page");

const sortedNotes = computed<NoteRecord[]>(() => {
  const list = [...notes.value];
  if (sortBy.value === "time") {
    list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  return list;
});

function selectSort(order: "page" | "time") {
  sortBy.value = order;
}

function onSelectNote(note: NoteRecord) {
  requestNoteJump(note);
}
</script>

<template>
  <div class="notes-panel" data-testid="notes-panel">
    <p v-if="paper == null" class="placeholder-hint" data-testid="notes-no-paper">
      没有打开的文献。打开一篇 PDF 后，这里显示它的页内备注。
    </p>
    <template v-else>
      <div class="notes-toolbar">
        <button
          type="button"
          class="notes-add"
          data-testid="notes-add"
          title="在页面上放一条备注：点一下，再点页面上的位置"
          @click="requestPlaceNote"
        >
          + 新增备注
        </button>
        <div class="sort-switch" role="group" aria-label="备注排序">
          <button
            type="button"
            class="sort-option"
            :class="{ active: sortBy === 'page' }"
            :aria-pressed="sortBy === 'page'"
            data-testid="notes-sort-page"
            title="按页码从小到大"
            @click="selectSort('page')"
          >
            按页码
          </button>
          <button
            type="button"
            class="sort-option"
            :class="{ active: sortBy === 'time' }"
            :aria-pressed="sortBy === 'time'"
            data-testid="notes-sort-time"
            title="新的备注排在前面"
            @click="selectSort('time')"
          >
            按时间
          </button>
        </div>
      </div>

      <p v-if="notes.length === 0" class="placeholder-hint" data-testid="notes-empty">
        还没有备注。点「新增备注」，再点页面上的任意位置。
      </p>
      <ul v-else class="notes-list" data-testid="notes-list">
        <li v-for="note in sortedNotes" :key="note.id">
          <button
            type="button"
            class="note-item"
            :data-testid="`annotation-item-${note.id}`"
            :title="`跳到第 ${note.page} 页的这条备注`"
            @click="onSelectNote(note)"
          >
            <span class="note-dot" :style="{ background: note.color }"></span>
            <span class="note-page">第 {{ note.page }} 页</span>
            <span class="note-snippet">{{ noteSnippet(note) }}</span>
            <span class="note-time">{{ formatStoredTimeAsLocal(note.createdAt) }}</span>
          </button>
        </li>
      </ul>
    </template>
  </div>
</template>

<style scoped>
.notes-panel {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 12px;
}

.notes-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 8px;
}

.notes-add {
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: transparent;
  color: var(--color-accent);
  font-family: inherit;
  font-size: 12px;
  padding: 3px 10px;
  cursor: pointer;
}

.notes-add:hover {
  background-color: var(--color-surface-hover);
}

.sort-switch {
  display: inline-flex;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  overflow: hidden;
}

.sort-option {
  border: none;
  background: transparent;
  padding: 2px 8px;
  font-size: 12px;
  font-family: inherit;
  color: var(--color-text-secondary);
  cursor: pointer;
}

.sort-option + .sort-option {
  border-left: 1px solid var(--color-border);
}

.sort-option.active {
  background: color-mix(in srgb, var(--color-accent) 12%, var(--color-surface));
  color: var(--color-text);
  font-weight: 600;
}

.notes-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.note-item {
  display: flex;
  align-items: baseline;
  gap: 6px;
  width: 100%;
  padding: 5px 6px;
  border: none;
  border-radius: 6px;
  background: transparent;
  font-family: inherit;
  font-size: 12px;
  color: var(--color-text);
  text-align: left;
  cursor: pointer;
}

.note-item:hover {
  background-color: var(--color-surface-hover);
}

.note-dot {
  flex: none;
  width: 10px;
  height: 10px;
  border-radius: 3px;
  align-self: center;
}

.note-page {
  flex: none;
  color: var(--color-text-secondary);
}

.note-snippet {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.note-time {
  flex: none;
  font-size: 11px;
  color: var(--color-text-secondary);
}
</style>
