<script setup lang="ts">
/**
 * 目录树节点：选中、新建子目录、重命名（内联输入）、删除（向上请求二次确认）、
 * 接收文献拖放（T3.3）。递归渲染子节点。
 *
 * 内联输入框的交互（聚焦、回车确认、Esc / × 取消、失焦）在 InlineNameInput 里。
 */
import { ref } from "vue";
import type { CollectionTreeNodeData, PaperScope } from "../../api/collections";
import AppIcon from "../common/AppIcon.vue";
import InlineNameInput from "../common/InlineNameInput.vue";

const props = withDefaults(
  defineProps<{
    node: CollectionTreeNodeData;
    /** 当前选中的范围（高亮） */
    selected: PaperScope;
    /** 目录分栏的链头目录（R5/C1）：阅读时点开的那个目录在树上亮着（高亮链的第一环）。 */
    highlightId?: number | null;
  }>(),
  { highlightId: null },
);

const emit = defineEmits<{
  select: [scope: PaperScope];
  "create-child": [parentId: number, name: string];
  rename: [id: number, name: string];
  "delete-request": [id: number];
  /** 有文献被拖放到本目录 */
  "drop-paper": [collectionId: number, paperId: number];
}>();

/** 本节点的内联输入状态：null=空闲，"create"=新建子目录，"rename"=重命名 */
const editing = ref<null | "create" | "rename">(null);
const draft = ref("");
/** 子目录展开 / 收起（三期 R4/T1 起有子目录的节点带箭头；默认展开） */
const expanded = ref(true);
/** 拖拽悬停高亮 */
const dropHover = ref(false);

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

/** 阅读时的目录分栏链头（R5/C1）：树上那一项也亮着。 */
function isHighlighted(): boolean {
  return props.highlightId !== null && props.highlightId === props.node.id;
}
</script>

<template>
  <li class="tree-node" :class="{ 'is-open': expanded }">
    <div
      class="node-row"
      :class="{ selected: isSelected(), highlighted: isHighlighted(), 'drop-hover': dropHover }"
      :data-testid="`collection-node-${node.id}`"
      @click="emit('select', { kind: 'collection', id: node.id })"
      @dragover.prevent="dropHover = true"
      @dragleave="dropHover = false"
      @drop.prevent="onDrop"
    >
      <button
        v-if="node.children.length > 0"
        type="button"
        class="node-chev"
        :data-testid="`collection-chev-${node.id}`"
        :title="expanded ? '收起子目录' : '展开子目录'"
        aria-label="展开或收起子目录"
        @click.stop="expanded = !expanded"
      >
        <AppIcon name="chevron-right" :size="12" />
      </button>
      <span v-else class="node-chev-spacer"></span>
      <span class="node-name" :title="node.name">{{ node.name }}</span>
      <span
        v-if="node.paperCount !== undefined"
        class="node-count mono"
        :data-testid="`collection-count-${node.id}`"
        >{{ node.paperCount }}</span
      >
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

    <ul v-if="node.children.length > 0 && expanded" class="tree-children">
      <CollectionTreeNode
        v-for="child in node.children"
        :key="child.id"
        :node="child"
        :selected="selected"
        :highlight-id="highlightId"
        @select="(scope) => emit('select', scope)"
        @create-child="(parentId, name) => emit('create-child', parentId, name)"
        @rename="(id, name) => emit('rename', id, name)"
        @delete-request="(id) => emit('delete-request', id)"
        @drop-paper="(collectionId, paperId) => emit('drop-paper', collectionId, paperId)"
      />
    </ul>
  </li>
</template>

<style scoped>
/* 原型 01 页左栏的树：行 = 箭头 + 名称 + 计数，悬停出操作；直角、浮面高亮。 */
.tree-node {
  list-style: none;
}

.node-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 8px;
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

/* 分栏链头（R5/C1）：与选中同一副面孔，但要能和「当前列表范围」并存（selected 优先）。 */
.node-row.highlighted:not(.selected) {
  background-color: color-mix(in srgb, var(--surface-warm) 70%, transparent);
  outline: 1px solid var(--border-strong);
  outline-offset: -1px;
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

.node-name {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.node-count {
  flex: none;
  font-size: 11px;
  color: var(--meta);
}

.node-actions {
  display: none;
  gap: 2px;
  flex: none;
}

.node-row:hover .node-actions,
.node-row.selected .node-actions {
  display: inline-flex;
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
</style>
