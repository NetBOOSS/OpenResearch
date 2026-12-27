<script setup lang="ts">
/**
 * 工具箱「备注」标签（三期 R1/T3）：当前文献的页内备注列表。
 * 页码+摘要+时间，按页码或时间排序可切；点一条 → 阅读器翻到那一页并高亮
 * （经 annotationStore 的 noteUi 信号）；「新增备注」让阅读器进入放置模式
 * （M7 的交互：点一次放置、写完点别处结束）。没打开文献时给占位提示。
 *
 * 三期 R4/T5（原型 page-7）：徽标分两种——文字备注「P4」，位置备注「P4 · ⌖位置」；
 * 阅读器里点了行尾角标时，列表里对应那一条亮着并滚到看得见的地方。
 */
import { computed, nextTick, ref, watch } from "vue";
import AppIcon from "../common/AppIcon.vue";
import ConfirmDialog from "../common/ConfirmDialog.vue";
import type { PaperRecord } from "../../api/library";
import type { NoteRecord } from "../../api/annotations";
import {
  clearNotesOf,
  isTextNote,
  loadNotes,
  noteSnippet,
  noteUi,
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
  activeNoteId.value = note.id;
  requestNoteJump(note);
}

// ---------- 选中态（三期 R4/T5）----------
/** 列表里亮着的那一条：点列表里的条目、或阅读器里点了它的角标 / 图钉。 */
const activeNoteId = ref<number | null>(null);

// 阅读器点了角标 / 图钉：这一条亮着，并滚到看得见的地方（原型：is-active + scrollIntoView）。
watch(
  () => noteUi.focus,
  (request) => {
    if (request === null || notes.value.every((note) => note.id !== request.noteId)) {
      return;
    }
    activeNoteId.value = request.noteId;
    void nextTick(() => {
      listEl.value
        ?.querySelector(`[data-testid="annotation-item-${request.noteId}"]`)
        ?.scrollIntoView?.({ block: "nearest" });
    });
  },
);

const listEl = ref<HTMLElement | null>(null);

/** 时间到分钟（原型的 note-time 是 "2025-12-24 15:02"）。 */
function noteTime(note: NoteRecord): string {
  return formatStoredTimeAsLocal(note.createdAt).slice(0, 16);
}

// ---------- 清空（R5/C4，owner 意见 13：从工具箱标签条收进面板内部；语义不变） ----------
/** 删除当前文献全部备注的二次确认。 */
const clearConfirmOpen = ref(false);

const clearConfirmMessage = computed(
  () => `将删除「${props.paper?.title ?? ""}」的全部 ${notes.value.length} 条备注，不可恢复。`,
);

async function onClearConfirmed() {
  clearConfirmOpen.value = false;
  if (paperId.value !== null) {
    await clearNotesOf(paperId.value);
  }
}
</script>

<template>
  <div class="notes-panel" data-testid="notes-panel">
    <p v-if="paper == null" class="placeholder-hint" data-testid="notes-no-paper">
      没有打开的文献。打开一篇 PDF 后，这里显示它的页内备注。
    </p>
    <template v-else>
      <div class="notes-top">
        <span class="eyebrow">当前文献 · {{ notes.length }} 条</span>
        <div class="notes-top-actions">
          <button
            type="button"
            class="icon-btn"
            data-testid="notes-clear"
            title="删除这篇文献的全部备注"
            aria-label="清空备注"
            :disabled="notes.length === 0"
            @click="clearConfirmOpen = true"
          >
            <AppIcon name="trash" :size="13" />
          </button>
          <button
            type="button"
            class="btn btn-ghost btn-sm notes-add"
            data-testid="notes-add"
            title="在页面上放一条备注：点一下，再点页面上的位置"
            @click="requestPlaceNote"
          >
            <AppIcon name="plus" />
            新增备注
          </button>
        </div>
      </div>
      <div class="sort-row" role="group" aria-label="备注排序">
        <button
          type="button"
          class="seg-btn sort-option"
          :class="{ 'is-active': sortBy === 'page' }"
          :aria-pressed="sortBy === 'page'"
          data-testid="notes-sort-page"
          title="按页码从小到大"
          @click="selectSort('page')"
        >
          按页码
        </button>
        <button
          type="button"
          class="seg-btn sort-option"
          :class="{ 'is-active': sortBy === 'time' }"
          :aria-pressed="sortBy === 'time'"
          data-testid="notes-sort-time"
          title="新的备注排在前面"
          @click="selectSort('time')"
        >
          按时间
        </button>
      </div>

      <p v-if="notes.length === 0" class="placeholder-hint" data-testid="notes-empty">
        还没有备注。点「新增备注」，再点页面上的任意位置。
      </p>
      <ul v-else ref="listEl" class="notes-list" data-testid="notes-list">
        <li v-for="note in sortedNotes" :key="note.id">
          <button
            type="button"
            class="note-item"
            :class="{ 'is-active': activeNoteId === note.id }"
            :data-testid="`annotation-item-${note.id}`"
            :data-anchor-type="note.anchorType"
            :title="`跳到第 ${note.page} 页的这条备注`"
            @click="onSelectNote(note)"
          >
            <!-- 文字备注「P4」；位置备注「P4 · ⌖位置」（原型的 note-badge-pos） -->
            <span v-if="isTextNote(note)" class="note-badge mono">P{{ note.page }}</span>
            <span v-else class="note-badge mono note-badge-pos" data-testid="note-badge-position">
              P{{ note.page }} · <AppIcon name="crosshair" :size="10" />位置
            </span>
            <span class="note-main">
              <span class="note-sum" :title="noteSnippet(note)">{{ noteSnippet(note) }}</span>
              <span class="note-time mono">{{ noteTime(note) }}</span>
            </span>
          </button>
        </li>
      </ul>
    </template>

    <!-- 清空备注的二次确认（R5/C4 从工具箱标签条收进面板内部）。 -->
    <ConfirmDialog
      :open="clearConfirmOpen"
      title="清空备注"
      :message="clearConfirmMessage"
      confirm-text="删除"
      danger
      @confirm="onClearConfirmed"
      @cancel="clearConfirmOpen = false"
    />
  </div>
</template>

<style scoped>
/* 原型 01/07 页「备注」标签：notes-top + note-item（P4 角标 + 摘要单行截断 + mono 时间）。 */
.notes-panel {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 14px;
}

.notes-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

/* 顶行右侧的动作（R5/C4：清空收进来后和「新增备注」排在一起）。 */
.notes-top-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.notes-top-actions .icon-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

.sort-row {
  display: inline-flex;
  border: 1px solid var(--border);
  margin: 10px 0;
}

.notes-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.note-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  width: 100%;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: transparent;
  font-family: inherit;
  color: var(--fg);
  text-align: left;
  cursor: pointer;
  transition:
    background-color var(--motion-fast) var(--ease-standard),
    border-color var(--motion-fast) var(--ease-standard);
}

.note-item:hover {
  background: var(--surface-warm);
  border-color: var(--border-strong);
}

/* 选中态（三期 R4/T5）：阅读器里点了它的角标 / 图钉，或刚点了这一条。 */
.note-item.is-active {
  background: var(--surface-warm);
  border-color: var(--border-strong);
}

.note-badge {
  flex: none;
  font-size: 11px;
  color: var(--fg);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  padding: 1px 6px;
  margin-top: 1px;
}

/* 位置备注的徽标「P4 · ⌖位置」：图标和文字挨着排。 */
.note-badge-pos {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  white-space: nowrap;
}

.note-main {
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.note-sum {
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--fg-2);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.note-time {
  font-size: 10.5px;
  color: var(--meta);
}
</style>
