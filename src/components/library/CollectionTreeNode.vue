<script setup lang="ts">
/**
 * 目录树节点：选中、新建子目录、重命名（内联输入）、删除（向上请求二次确认）。
 * 递归渲染子节点。
 */
import { ref } from "vue";
import type { CollectionTreeNodeData, PaperScope } from "../../api/collections";

const props = defineProps<{
  node: CollectionTreeNodeData;
  /** 当前选中的范围（高亮） */
  selected: PaperScope;
}>();

const emit = defineEmits<{
  select: [scope: PaperScope];
  "create-child": [parentId: number, name: string];
  rename: [id: number, name: string];
  "delete-request": [id: number];
}>();

/** 本节点的内联输入状态：null=空闲，"create"=新建子目录，"rename"=重命名 */
const editing = ref<null | "create" | "rename">(null);
const draft = ref("");

function beginCreate() {
  editing.value = "create";
  draft.value = "";
}

function beginRename() {
  editing.value = "rename";
  draft.value = props.node.name;
}

function commit() {
  const name = draft.value.trim();
  if (editing.value === "create" && name !== "") {
    emit("create-child", props.node.id, name);
  } else if (editing.value === "rename" && name !== "" && name !== props.node.name) {
    emit("rename", props.node.id, name);
  }
  editing.value = null;
}

function isSelected(): boolean {
  return props.selected.kind === "collection" && props.selected.id === props.node.id;
}
</script>

<template>
  <li class="tree-node">
    <div
      class="node-row"
      :class="{ selected: isSelected() }"
      :data-testid="`collection-node-${node.id}`"
      @click="emit('select', { kind: 'collection', id: node.id })"
    >
      <span class="node-name">{{ node.name }}</span>
      <span class="node-actions" @click.stop>
        <button
          type="button"
          class="mini"
          :data-testid="`collection-add-${node.id}`"
          title="新建子目录"
          @click="beginCreate"
        >
          +
        </button>
        <button
          type="button"
          class="mini"
          :data-testid="`collection-rename-${node.id}`"
          title="重命名"
          @click="beginRename"
        >
          ✎
        </button>
        <button
          type="button"
          class="mini"
          :data-testid="`collection-delete-${node.id}`"
          title="删除"
          @click="emit('delete-request', node.id)"
        >
          ×
        </button>
      </span>
    </div>

    <div v-if="editing !== null" class="inline-edit" @click.stop>
      <input
        v-model="draft"
        type="text"
        class="inline-input"
        :data-testid="`collection-input-${node.id}`"
        :placeholder="editing === 'create' ? '新目录名' : '目录名'"
        @keyup.enter="commit"
        @keyup.esc="editing = null"
        @blur="commit"
      />
    </div>

    <ul v-if="node.children.length > 0" class="tree-children">
      <CollectionTreeNode
        v-for="child in node.children"
        :key="child.id"
        :node="child"
        :selected="selected"
        @select="(scope) => emit('select', scope)"
        @create-child="(parentId, name) => emit('create-child', parentId, name)"
        @rename="(id, name) => emit('rename', id, name)"
        @delete-request="(id) => emit('delete-request', id)"
      />
    </ul>
  </li>
</template>

<style scoped>
.tree-node {
  list-style: none;
}

.node-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  padding: 3px 6px;
  border-radius: 4px;
  cursor: pointer;
  font-size: 13px;
}

.node-row:hover {
  background-color: var(--color-surface-hover);
}

.node-row.selected {
  background-color: color-mix(in srgb, var(--color-accent) 18%, transparent);
  color: var(--color-accent);
}

.node-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.node-actions {
  display: none;
  gap: 2px;
}

.node-row:hover .node-actions {
  display: inline-flex;
}

.mini {
  border: none;
  background: transparent;
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1;
  padding: 2px 4px;
  border-radius: 3px;
  cursor: pointer;
}

.mini:hover {
  background-color: var(--color-border);
  color: var(--color-text);
}

.inline-edit {
  padding: 2px 6px;
}

.inline-input {
  width: 100%;
  border: 1px solid var(--color-accent);
  border-radius: 4px;
  padding: 3px 6px;
  font-size: 13px;
  font-family: inherit;
  color: var(--color-text);
  background-color: var(--color-bg);
}

.tree-children {
  margin: 0;
  padding-left: 14px;
  border-left: 1px solid var(--color-border);
}
</style>
