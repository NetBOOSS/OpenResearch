<script setup lang="ts">
/**
 * 树里的文献行（R6-A/E2，owner 意见 6）：文献是叶子行——文件图标 + 标题（超长截断、悬停看
 * 全名）+ 年份；正在读的这一篇亮着。点它换文献（向上发 open-paper，由 App 打开阅读器）。
 * 根层的未分组文献与目录里的文献都用这一行（写在节点组件外面会重复一份）。
 *
 * v0.4.6 #5：与文献夹同一套原位重命名——双击 / 右键「重命名」/ 选中后 F2 开始，名字那一块
 * 原地变输入框（同一行同一高度、不带叉号），Enter / 失焦 / Tab 提交，Esc 还原；空名 /
 * 同名 / 非法字符 toast 并还原。单击仍然是打开文献。
 */
import { ref } from "vue";
import type { PaperRecord } from "../../api/library";
import AppIcon from "../common/AppIcon.vue";
import ContextMenu from "../common/ContextMenu.vue";
import InlineRenameInput from "../common/InlineRenameInput.vue";
import { showToast } from "../../toast";

const props = defineProps<{
  paper: PaperRecord;
  /** 正在读的这一篇（高亮）。 */
  selected?: boolean;
  /** 重命名前的校验（v0.4.6 #5）：返回错误文案，空串 = 通过。 */
  validateRename?: (title: string, paperId: number) => string;
}>();

const emit = defineEmits<{
  "open-paper": [paper: PaperRecord];
  /** 原位重命名（v0.4.6 #5）：新标题。 */
  rename: [title: string];
}>();

/** 原位编辑状态（v0.4.6 #5）。 */
const editing = ref(false);
const draft = ref("");
const renameError = ref("");
const contextMenu = ref<null | { x: number; y: number }>(null);

function beginRename() {
  if (editing.value) {
    return;
  }
  draft.value = props.paper.title;
  renameError.value = "";
  editing.value = true;
}

function openContextMenu(event: MouseEvent) {
  if (editing.value) {
    return;
  }
  contextMenu.value = { x: event.clientX, y: event.clientY };
}

/** 与文献夹同一套提交规则：校验不过 toast，回车 / Tab 留着改，失焦关掉还原。 */
function commitRename(source: "enter" | "tab" | "blur") {
  if (!editing.value) {
    return;
  }
  const title = draft.value.trim();
  const error = props.validateRename?.(title, props.paper.id) ?? "";
  if (error !== "") {
    showToast(error);
    if (source === "blur" || source === "tab") {
      editing.value = false;
      draft.value = "";
      renameError.value = "";
    } else {
      renameError.value = error;
      draft.value = props.paper.title;
    }
    return;
  }
  editing.value = false;
  renameError.value = "";
  if (title !== props.paper.title) {
    emit("rename", title);
  }
}

function cancelRename() {
  editing.value = false;
  draft.value = "";
  renameError.value = "";
}

function onRowKeydown(event: KeyboardEvent) {
  if (event.key === "F2" && !editing.value) {
    event.preventDefault();
    beginRename();
  }
}

/** 单击打开文献；正在原位改名时点输入框不算打开（v0.4.6 #5）。 */
function onRowClick() {
  if (editing.value) {
    return;
  }
  emit("open-paper", props.paper);
}
</script>

<template>
  <div
    class="paper-row"
    :class="{ selected }"
    :data-testid="`tree-paper-${paper.id}`"
    :title="paper.title.trim() === '' ? '（未命名）' : paper.title"
    tabindex="0"
    @click="onRowClick"
    @dblclick.prevent="beginRename"
    @keydown="onRowKeydown"
    @contextmenu.prevent="openContextMenu"
  >
    <span class="paper-icon"><AppIcon name="file" :size="13" /></span>
    <!-- 原位重命名（v0.4.6 #5）：标题那一块换成输入框，同一行同一高度，没有叉号。 -->
    <InlineRenameInput
      v-if="editing"
      v-model="draft"
      class="paper-name"
      :test-id="`tree-paper-rename-input-${paper.id}`"
      :aria-label="`文献标题：${paper.title}`"
      :invalid="renameError"
      @commit="commitRename"
      @cancel="cancelRename"
    />
    <span v-else class="paper-name">{{
      paper.title.trim() === "" ? "（未命名）" : paper.title
    }}</span>
    <span v-if="!editing" class="paper-year mono">{{ paper.year ?? "" }}</span>
  </div>

  <ContextMenu
    :open="contextMenu !== null"
    :x="contextMenu?.x ?? 0"
    :y="contextMenu?.y ?? 0"
    :items="[{ key: 'rename', label: '重命名', title: '原位改这个标题' }]"
    :test-id="`tree-paper-menu-${paper.id}`"
    @select="beginRename()"
    @close="contextMenu = null"
  />
</template>

<style scoped>
.paper-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 8px 5px 6px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  font-size: 12.5px;
  color: var(--fg);
}

.paper-row:focus-visible {
  outline: 1px solid var(--border-strong);
  outline-offset: -1px;
}

.paper-row:hover {
  background-color: var(--surface);
}

/* 正在读的这一篇：与目录的选中同一副面孔。 */
.paper-row.selected {
  background-color: var(--surface-warm);
}

.paper-icon {
  flex: none;
  display: inline-flex;
  color: var(--muted);
}

.paper-name {
  flex: 1 1 0;
  min-width: 0;
  /* 与原位输入框的 18px 对齐（v0.4.6 #5）：编辑前后行高一致。 */
  line-height: 18px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.paper-year {
  flex: none;
  font-size: 10.5px;
  color: var(--meta);
}
</style>
