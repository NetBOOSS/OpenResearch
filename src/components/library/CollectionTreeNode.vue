<script setup lang="ts">
/**
 * 目录树节点（R6-A/E2 起：目录与文献同层混排的展开列表，owner 意见 6）：目录行 = 展开箭头 +
 * 文件夹图标 + 名字 + 直属文献数，行内展开 / 收起，子目录在前、直属文献在后（TreePaperRow）；
 * 文献是叶子行。点目录行 = 原地展开 / 收起，并向上发 select——阅读时 App 那头不切范围（不动
 * 阅读器），不在阅读时照旧切中间列表的范围（R4 的语义）。新建子目录、重命名（内联输入）、
 * 删除（向上请求二次确认）、接收文献拖放（T3.3）都还在。
 *
 * 内联输入框的交互（聚焦、回车确认、Esc / × 取消、失焦）在 InlineNameInput 里。
 */
import { computed, ref } from "vue";
import type { PaperScope } from "../../api/collections";
import type { PaperRecord } from "../../api/library";
import AppIcon from "../common/AppIcon.vue";
import InlineNameInput from "../common/InlineNameInput.vue";
import TreePaperRow from "./TreePaperRow.vue";
import type { LibraryTreeNode } from "./tree";

const props = withDefaults(
  defineProps<{
    node: LibraryTreeNode;
    /** 当前选中的范围（高亮） */
    selected: PaperScope;
    /** 正在读的这一篇（文献行高亮）。 */
    readingPaperId?: number | null;
  }>(),
  { readingPaperId: null },
);

const emit = defineEmits<{
  select: [scope: PaperScope];
  "create-child": [parentId: number, name: string];
  rename: [id: number, name: string];
  "delete-request": [id: number];
  /** 有文献被拖放到本目录 */
  "drop-paper": [collectionId: number, paperId: number];
  /** 点了树里的一篇文献（R6-A/E2）：换文献。 */
  "open-paper": [paper: PaperRecord];
}>();

/** 本节点的内联输入状态：null=空闲，"create"=新建子目录，"rename"=重命名 */
const editing = ref<null | "create" | "rename">(null);
const draft = ref("");
/** 展开 / 收起（子目录 + 直属文献一起）；默认展开。 */
const expanded = ref(true);
/** 拖拽悬停高亮 */
const dropHover = ref(false);

/** 行内有没有可展开的东西（子目录或直属文献）。 */
const hasContent = computed(() => props.node.children.length > 0 || props.node.papers.length > 0);

/** 与 PaperLibrary 约定的拖拽数据类型 */
const PAPER_DRAG_TYPE = "application/x-paper-id";

function onDrop(event: DragEvent) {
  dropHover.value = false;
  const raw = event.dataTransfer?.getData(PAPER_DRAG_TYPE) ?? "";
  const paperId = Number(raw);
  if (Number.isInteger(paperId) && paperId > 0) {
    emit("drop-paper", props.node.id, paperId);
  }
}

function beginCreate() {
  editing.value = "create";
  draft.value = "";
}

function beginRename() {
  editing.value = "rename";
  draft.value = props.node.name;
}

/** 回车（重命名时点外面也算）：有名字、有改动才发出去。 */
function commit() {
  const mode = editing.value;
  if (mode === null) {
    return;
  }
  const name = draft.value.trim();
  editing.value = null;
  if (mode === "create" && name !== "") {
    emit("create-child", props.node.id, name);
  } else if (mode === "rename" && name !== "" && name !== props.node.name) {
    emit("rename", props.node.id, name);
  }
}

/** Esc / × / 新建时点外面：输入框关掉，什么都不留（下次打开是空的）。 */
function cancel() {
  editing.value = null;
  draft.value = "";
}

function isSelected(): boolean {
  return props.selected.kind === "collection" && props.selected.id === props.node.id;
}

/** 点目录行：原地展开 / 收起（owner 意见 6），再向上发 select（要不要切范围由 App 定）。 */
function onRowClick() {
  expanded.value = !expanded.value;
  emit("select", { kind: "collection", id: props.node.id });
}
</script>

<template>
  <li class="tree-node" :class="{ 'is-open': expanded && hasContent }">
    <div
      class="node-row"
      :class="{ selected: isSelected(), 'drop-hover': dropHover }"
      :data-testid="`collection-node-${node.id}`"
      @click="onRowClick"
      @dragover.prevent="dropHover = true"
      @dragleave="dropHover = false"
      @drop.prevent="onDrop"
    >
      <button
        v-if="hasContent"
        type="button"
        class="node-chev"
        :data-testid="`collection-chev-${node.id}`"
        :title="expanded ? '收起' : '展开'"
        aria-label="展开或收起"
        @click.stop="expanded = !expanded"
      >
        <AppIcon name="chevron-right" :size="12" />
      </button>
      <span v-else class="node-chev-spacer"></span>
      <span class="node-icon"><AppIcon name="folder" :size="13" /></span>
      <span class="node-name" :title="node.name">{{ node.name }}</span>
      <span class="node-count mono" :data-testid="`collection-count-${node.id}`">{{
        node.papers.length
      }}</span>
      <span class="node-actions" @click.stop>
        <button
          type="button"
          class="icon-btn mini"
          :data-testid="`collection-add-${node.id}`"
          title="新建子目录"
          aria-label="新建子目录"
          @click="beginCreate"
        >
          <AppIcon name="plus" :size="12" />
        </button>
        <button
          type="button"
          class="icon-btn mini"
          :data-testid="`collection-rename-${node.id}`"
          title="重命名"
          aria-label="重命名"
          @click="beginRename"
        >
          <AppIcon name="pencil" :size="12" />
        </button>
        <button
          type="button"
          class="icon-btn mini"
          :data-testid="`collection-delete-${node.id}`"
          title="删除"
          aria-label="删除"
          @click="emit('delete-request', node.id)"
        >
          <AppIcon name="trash" :size="12" />
        </button>
      </span>
    </div>

    <InlineNameInput
      v-if="editing !== null"
      v-model="draft"
      class="node-edit"
      :test-id="`collection-input-${node.id}`"
      :placeholder="editing === 'create' ? '新目录名' : '目录名'"
      :commit-on-blur="editing === 'rename'"
      @commit="commit"
      @cancel="cancel"
    />

    <template v-if="expanded && hasContent">
      <ul v-if="node.children.length > 0" class="tree-children">
        <CollectionTreeNode
          v-for="child in node.children"
          :key="child.id"
          :node="child"
          :selected="selected"
          :reading-paper-id="readingPaperId"
          @select="(scope) => emit('select', scope)"
          @create-child="(parentId, name) => emit('create-child', parentId, name)"
          @rename="(id, name) => emit('rename', id, name)"
          @delete-request="(id) => emit('delete-request', id)"
          @drop-paper="(collectionId, paperId) => emit('drop-paper', collectionId, paperId)"
          @open-paper="(paper) => emit('open-paper', paper)"
        />
      </ul>
      <ul v-if="node.papers.length > 0" class="tree-papers">
        <li v-for="paper in node.papers" :key="paper.id">
          <TreePaperRow
            :paper="paper"
            :selected="paper.id === readingPaperId"
            @open-paper="(target) => emit('open-paper', target)"
          />
        </li>
      </ul>
    </template>
  </li>
</template>

<style scoped>
/* 原型 01 页左栏的树：行 = 箭头 + 图标 + 名称 + 计数，悬停出操作；直角、浮面高亮。 */
.tree-node {
  list-style: none;
}

.node-row {
  /* 操作钮（.node-actions）的定位基准（P5B1/A2）。 */
  position: relative;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  font-size: 13px;
  color: var(--fg);
}

.node-row:hover {
  background-color: var(--surface);
}

.node-row.selected {
  background-color: var(--surface-warm);
}

.node-row.drop-hover {
  outline: 2px dashed var(--border-strong);
  outline-offset: -2px;
}

.node-chev {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: none;
  padding: 0;
  width: 14px;
  color: var(--muted);
  cursor: pointer;
  transition: transform var(--motion-fast) var(--ease-standard);
}

.tree-node.is-open > .node-row .node-chev {
  transform: rotate(90deg);
}

.node-chev-spacer {
  flex: none;
  width: 14px;
}

.node-icon {
  flex: none;
  display: inline-flex;
  color: var(--muted);
}

.node-name {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 目录行的计数 = 直属文献数（R6-A/E2；子目录里的不算，行内展开看得见它们）。 */
.node-count {
  flex: none;
  font-size: 11px;
  color: var(--meta);
}

.node-count:empty {
  display: none;
}

/* 操作钮移出文档流（P5B1/A2，owner 反馈 1）：绝对定位在行的右缘，悬停 / 选中 / 焦点落在钮上时才显形。
   以前是悬停才 display: inline-flex——22px 的钮一进文档流，行高从 31.5 撑到 34px、名字让出 77px、
   下面的行整体下移一点。现在显隐只动 opacity 与 pointer-events，行高、名字宽度、计数位置都不变。
   不常驻占位：左栏 260px，常驻 77px 会把名字长期压到 87px。 */
.node-actions {
  position: absolute;
  right: 4px;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  gap: 2px;
  opacity: 0;
  pointer-events: none;
  /* 钮底下垫一层从透明到行底色的渐变：钮压在计数尾巴（和长名字的尾巴）上，字不叠字。 */
  padding-left: 16px;
  background: linear-gradient(90deg, transparent, var(--panel-bg) 35%);
}

.node-row:hover .node-actions,
.node-row.selected .node-actions,
.node-row:focus-within .node-actions {
  opacity: 1;
  pointer-events: auto;
}

/* 行自己带着底色的时候（悬停浮面 / 选中暖底，都是半透明的提亮），垫的那层补上同一层提亮：
   否则钮底下露出的是面板色，比行底色暗一小块。 */
.node-row:hover .node-actions {
  background:
    linear-gradient(90deg, transparent, var(--surface) 35%),
    linear-gradient(90deg, transparent, var(--panel-bg) 35%);
}

.node-row.selected .node-actions,
.node-row.selected:hover .node-actions {
  background:
    linear-gradient(90deg, transparent, var(--surface-warm) 35%),
    linear-gradient(90deg, transparent, var(--panel-bg) 35%);
}

.node-actions .mini {
  width: 22px;
  height: 22px;
}

.node-edit {
  padding: 2px 6px;
}

.tree-children {
  margin: 0;
  padding-left: 16px;
}

/* 直属文献行：排在子目录后面，同层混排（R6-A/E2）。 */
.tree-papers {
  margin: 0;
  padding: 0 0 0 16px;
  list-style: none;
}
</style>
