<script setup lang="ts">
/**
 * 工具箱「备注」标签（三期 R1/T3）：当前文献的页内备注列表。
 * 页码+摘要+时间，按页码或时间排序可切；点一条 → 阅读器翻到那一页并高亮
 * （经 annotationStore 的 noteUi 信号）；「新增备注」让阅读器进入放置模式
 * （M7 的交互：点一次放置、写完点别处结束）。没打开文献时给占位提示。
 *
 * 三期 R4/T5（原型 page-7）：徽标分两种——文字备注「P4」，位置备注「P4 · ⌖位置」；
 * 阅读器里点了行尾角标时，列表里对应那一条亮着并滚到看得见的地方。
 *
 * 五期 P5B2/D1（owner 反馈 4）：徽标旁多一枚来源小标签（原文 / 译文）；面板里可以
 * 搜正文与引文、按来源筛选。默认排序仍是按页码（PM 定的），排序入口写明了「排序」字样。
 */
import { computed, nextTick, ref, watch } from "vue";
import AppIcon from "../common/AppIcon.vue";
import ConfirmDialog from "../common/ConfirmDialog.vue";
import type { PaperRecord } from "../../api/library";
import type { NoteRecord, NoteSide } from "../../api/annotations";
import {
  clearNotesOf,
  isTextNote,
  loadNotes,
  noteMarker,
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

// ---------- 来源（五期 P5B2/D1）----------
/**
 * 这条备注是在哪一侧加的。库里只有 original / translated 两档，存量一律按原文；
 * 别的值（老缓存、手改过的库）也按原文显示，不因为一个标签把条目滤没。
 */
function sideOf(note: NoteRecord): NoteSide {
  return note.side === "translated" ? "translated" : "original";
}

/** 来源筛选：all = 全部。 */
const sideFilter = ref<"all" | NoteSide>("all");

/** 来源筛选的三档（模板里照它渲染按钮，testid 是 notes-side-<档>）。 */
const SIDE_OPTIONS = [
  { value: "all", label: "全部" },
  { value: "original", label: "原文" },
  { value: "translated", label: "译文" },
] as const;

/** 搜索词：对正文与引文做大小写不敏感的包含过滤（备注已全在内存，纯前端过滤）。 */
const query = ref("");

/** 来源筛选 + 搜索之后的备注（仍是后端的页序；排序在它之上做）。 */
const filteredNotes = computed<NoteRecord[]>(() => {
  const needle = query.value.trim().toLowerCase();
  return notes.value.filter((note) => {
    if (sideFilter.value !== "all" && sideOf(note) !== sideFilter.value) {
      return false;
    }
    return (
      needle === "" ||
      note.content.toLowerCase().includes(needle) ||
      note.textQuote.toLowerCase().includes(needle)
    );
  });
});

/** 正在筛（搜索框里有字，或来源不是「全部」）：列表上给一句匹配了几条。 */
const filtering = computed(() => query.value.trim() !== "" || sideFilter.value !== "all");

// ---------- 排序：按页码（默认，后端顺序）或按时间（新的在前） ----------
const sortBy = ref<"page" | "time">("page");

const sortedNotes = computed<NoteRecord[]>(() => {
  const list = [...filteredNotes.value];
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
      <!-- 搜索（五期 P5B2/D1）：正文与引文，大小写不敏感；备注都在内存里，纯前端过滤。 -->
      <div class="notes-search-row">
        <AppIcon name="search" :size="13" />
        <input
          v-model="query"
          type="search"
          class="notes-search"
          placeholder="搜索备注或引文…"
          aria-label="搜索备注"
          data-testid="notes-search"
        />
      </div>
      <div class="notes-controls">
        <!-- 来源筛选：全部 / 原文 / 译文。 -->
        <div class="notes-control">
          <span class="notes-control-label">来源</span>
          <div class="seg" role="group" aria-label="按来源筛选备注">
            <button
              v-for="option in SIDE_OPTIONS"
              :key="option.value"
              type="button"
              class="seg-btn"
              :class="{ 'is-active': sideFilter === option.value }"
              :aria-pressed="sideFilter === option.value"
              :data-testid="`notes-side-${option.value}`"
              @click="sideFilter = option.value"
            >
              {{ option.label }}
            </button>
          </div>
        </div>
        <!-- 排序：默认按页码；「按时间」一直都有（R1/T3），这里把入口写明白。 -->
        <div class="notes-control">
          <span class="notes-control-label">排序</span>
          <div class="seg" role="group" aria-label="备注排序">
            <button
              type="button"
              class="seg-btn"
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
              class="seg-btn"
              :class="{ 'is-active': sortBy === 'time' }"
              :aria-pressed="sortBy === 'time'"
              data-testid="notes-sort-time"
              title="新的备注排在前面"
              @click="selectSort('time')"
            >
              按时间
            </button>
          </div>
        </div>
      </div>
      <p v-if="filtering" class="notes-match-count mono" data-testid="notes-match-count">
        匹配 {{ filteredNotes.length }} 条 · 共 {{ notes.length }} 条
      </p>

      <p v-if="notes.length === 0" class="placeholder-hint" data-testid="notes-empty">
        还没有备注。点「新增备注」，再点页面上的任意位置。
      </p>
      <p v-else-if="sortedNotes.length === 0" class="placeholder-hint" data-testid="notes-no-match">
        没有匹配的备注。
      </p>
      <ul v-else ref="listEl" class="notes-list" data-testid="notes-list">
        <li v-for="note in sortedNotes" :key="note.id">
          <button
            type="button"
            class="note-item"
            :class="{ 'is-active': activeNoteId === note.id }"
            :data-testid="`annotation-item-${note.id}`"
            :data-anchor-type="note.anchorType"
            :data-side="sideOf(note)"
            :title="`跳到第 ${note.page} 页的这条备注`"
            @click="onSelectNote(note)"
          >
            <!-- 文字备注「P4」；位置备注「P4 · ⌖位置」（原型的 note-badge-pos） -->
            <span v-if="isTextNote(note)" class="note-badge mono">P{{ note.page }}</span>
            <span v-else class="note-badge mono note-badge-pos" data-testid="note-badge-position">
              P{{ note.page }} · <AppIcon name="crosshair" :size="10" />位置
            </span>
            <!-- 颜色圆点（v0.4.3/B）：带色的备注才画（预设色内联色值、旧四色走 hl-* 类） -->
            <span
              v-if="note.color"
              class="note-dot"
              :class="noteMarker(note.color).class"
              :style="noteMarker(note.color).style"
              :data-testid="`note-color-dot-${note.color}`"
              :title="note.color"
            ></span>
            <!-- 来源小标签（五期 P5B2/D1）：原文描边、译文实底，一眼分得出在哪一侧加的。 -->
            <span
              class="note-side mono"
              :class="sideOf(note) === 'translated' ? 'is-translated' : 'is-original'"
              :data-testid="`note-side-${sideOf(note)}`"
            >
              {{ sideOf(note) === "translated" ? "译文" : "原文" }}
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

/* 搜索一行（五期 P5B2/D1）：放大镜 + 通栏输入框。 */
.notes-search-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 10px;
  color: var(--meta);
}

.notes-search {
  flex: 1 1 0;
  min-width: 0;
  width: 100%;
  box-sizing: border-box;
  font-size: 12.5px;
  padding: 6px 8px;
}

/* 两行控件（来源筛选、排序）：左边一个 mono 小标签说明这一行管什么，右边圆角分段按钮。 */
.notes-controls {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 10px 0;
}

.notes-control {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.notes-control-label {
  flex: none;
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.06em;
  color: var(--meta);
}

.notes-match-count {
  margin: 0 0 8px;
  font-size: 10.5px;
  color: var(--meta);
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

/* 来源小标签（五期 P5B2/D1）：原文描边、译文实底（主题的 accent），一眼分得出。 */
.note-side {
  flex: none;
  font-size: 10.5px;
  line-height: 1.6;
  padding: 0 5px;
  margin-top: 2px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--fg-2);
  white-space: nowrap;
}

/* 颜色圆点（v0.4.3/B）：只给带色的备注画（预设色内联色值、旧四色走 hl-* 类）；
   深浅主题都描一圈深墨细线，浅色页上也看得清。 */
.note-dot {
  flex: none;
  width: 10px;
  height: 10px;
  margin-top: 3px;
  border: 1px solid var(--note-ink-line);
  border-radius: var(--radius-pill);
}
.note-dot.hl-yellow {
  background: var(--hl-yellow);
}
.note-dot.hl-green {
  background: var(--hl-green);
}
.note-dot.hl-blue {
  background: var(--hl-blue);
}
.note-dot.hl-pink {
  background: var(--hl-pink);
}

.note-side.is-translated {
  color: var(--accent-on);
  background: var(--accent);
  border-color: var(--accent);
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
