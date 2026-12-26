<script setup lang="ts">
/**
 * 左栏：文献库目录树（T3.1）。
 * 固定项「全部文献」「未分组」+ 用户目录树；支持新建/重命名/删除（二次确认+级联提示）、
 * 接收文献拖放移动（T3.3，拖到「未分组」= 移出目录）。
 *
 * 根级新建的内联输入框：回车才建目录，Esc / × / 点外面都是取消（见 InlineNameInput）。
 *
 * 可以收起成一条窄栏（collapsed），把宽度让给阅读区；收起只是换一副模板，目录树、
 * 新建输入框这些状态都还在，展开即恢复。收不收起由 App 记在本地。
 */
import { computed, onMounted, ref } from "vue";
import {
  type CollectionTreeNodeData,
  type DeletePreview,
  type PaperScope,
  buildCollectionTree,
  createCollection,
  deleteCollection,
  deleteCollectionPreview,
  listCollections,
  renameCollection,
} from "../../api/collections";
import { movePaper } from "../../api/library";
import ConfirmDialog from "../common/ConfirmDialog.vue";
import InlineNameInput from "../common/InlineNameInput.vue";
import CollectionTreeNode from "../library/CollectionTreeNode.vue";

const props = withDefaults(
  defineProps<{
    /** 当前选中的范围（高亮） */
    selected: PaperScope;
    /** 收起成窄栏 */
    collapsed?: boolean;
  }>(),
  { collapsed: false },
);

const emit = defineEmits<{
  /** 切换列表范围 */
  select: [scope: PaperScope];
  /** 目录树发生增删改（列表可能需要刷新） */
  changed: [];
  /** v-model:collapsed */
  "update:collapsed": [value: boolean];
  /** 左下角的设置按钮（R1/T4：与工具箱齿轮打开同一个设置页） */
  "open-settings": [];
}>();

const tree = ref<CollectionTreeNodeData[]>([]);
const errorMessage = ref("");
/** 根级新建输入 */
const creatingAtRoot = ref(false);
const rootDraft = ref("");
/** 删除确认状态 */
const deleteTarget = ref<{ id: number; name: string } | null>(null);
const deletePreview = ref<DeletePreview | null>(null);

const isAll = computed(() => props.selected.kind === "all");
const isUnassigned = computed(() => props.selected.kind === "unassigned");

onMounted(refresh);

async function refresh() {
  try {
    const collections = await listCollections();
    tree.value = buildCollectionTree(collections);
  } catch (e) {
    errorMessage.value = `加载目录失败：${String(e)}`;
  }
}

async function handleCreateChild(parentId: number | null, name: string) {
  try {
    await createCollection(parentId, name);
    await refresh();
    emit("changed");
  } catch (e) {
    errorMessage.value = `新建目录失败：${String(e)}`;
  }
}

/** 打开根级新建的输入框：每次都是空的，不带走上一次取消的草稿。 */
function beginRootCreate() {
  rootDraft.value = "";
  creatingAtRoot.value = true;
}

async function commitRootCreate() {
  const name = rootDraft.value.trim();
  creatingAtRoot.value = false;
  if (name === "") {
    return;
  }
  await handleCreateChild(null, name);
}

/** Esc / × / 点外面：关掉输入框，不建目录。 */
function cancelRootCreate() {
  creatingAtRoot.value = false;
  rootDraft.value = "";
}

async function handleRename(id: number, name: string) {
  try {
    await renameCollection(id, name);
    await refresh();
    emit("changed");
  } catch (e) {
    errorMessage.value = `重命名失败：${String(e)}`;
  }
}

/** 与 PaperLibrary 约定的拖拽数据类型 */
const PAPER_DRAG_TYPE = "application/x-paper-id";
/** 「未分组」固定项悬停高亮 */
const unassignedDropHover = ref(false);

/** 文献拖放到某目录（target null = 移到未分组）。 */
async function handleDropPaper(targetCollection: number | null, paperId: number) {
  try {
    await movePaper(paperId, targetCollection);
    emit("changed");
  } catch (e) {
    errorMessage.value = `移动文献失败：${String(e)}`;
  }
}

function onUnassignedDrop(event: DragEvent) {
  unassignedDropHover.value = false;
  const raw = event.dataTransfer?.getData(PAPER_DRAG_TYPE) ?? "";
  const paperId = Number(raw);
  if (Number.isInteger(paperId) && paperId > 0) {
    void handleDropPaper(null, paperId);
  }
}

async function requestDelete(id: number) {
  try {
    const preview = await deleteCollectionPreview(id);
    const node = findNode(tree.value, id);
    deleteTarget.value = { id, name: node?.name ?? "" };
    deletePreview.value = preview;
  } catch (e) {
    errorMessage.value = `查询删除影响失败：${String(e)}`;
  }
}

function findNode(nodes: CollectionTreeNodeData[], id: number): CollectionTreeNodeData | null {
  for (const node of nodes) {
    if (node.id === id) {
      return node;
    }
    const found = findNode(node.children, id);
    if (found) {
      return found;
    }
  }
  return null;
}

const deleteMessage = computed(() => {
  if (!deletePreview.value || !deleteTarget.value) {
    return "";
  }
  const { subdirectoryCount, paperCount } = deletePreview.value;
  const lines = [`确定删除目录「${deleteTarget.value.name}」吗？`];
  if (subdirectoryCount > 0) {
    lines.push(`将连带删除 ${subdirectoryCount} 个子目录。`);
  }
  if (paperCount > 0) {
    lines.push(`将连带删除 ${paperCount} 篇文献及其 PDF 文件与备注，不可恢复。`);
  }
  if (subdirectoryCount === 0 && paperCount === 0) {
    lines.push("该目录为空目录。");
  }
  return lines.join("\n");
});

async function confirmDelete() {
  const target = deleteTarget.value;
  if (!target) {
    return;
  }
  try {
    await deleteCollection(target.id);
    deleteTarget.value = null;
    deletePreview.value = null;
    // 删掉的是当前选中的目录时，退回「全部文献」。
    if (props.selected.kind === "collection" && props.selected.id === target.id) {
      emit("select", { kind: "all" });
    }
    await refresh();
    emit("changed");
  } catch (e) {
    errorMessage.value = `删除目录失败：${String(e)}`;
    deleteTarget.value = null;
    deletePreview.value = null;
  }
}
function toggleCollapsed() {
  emit("update:collapsed", !props.collapsed);
}
</script>

<template>
  <!-- 收起：一条窄栏，留展开按钮与设置入口 -->
  <div
    v-if="collapsed"
    class="library-rail"
    data-testid="library-sidebar-rail"
    :style="{ width: '36px', flex: '0 0 36px' }"
  >
    <button
      type="button"
      class="pane-toggle"
      data-testid="library-sidebar-expand"
      title="展开文献库"
      aria-label="展开文献库"
      @click="toggleCollapsed"
    >
      »
    </button>
    <button
      type="button"
      class="rail-settings"
      data-testid="app-settings-open"
      title="设置"
      aria-label="设置"
      @click="emit('open-settings')"
    >
      &#9881;
    </button>
  </div>

  <aside
    v-else
    class="library-sidebar"
    data-testid="library-sidebar"
    :style="{ width: '260px', flex: '0 0 260px' }"
  >
    <header class="pane-header">
      <h2>文献库</h2>
      <div class="header-actions">
        <button
          type="button"
          class="pane-toggle"
          data-testid="create-root-collection"
          title="新建根目录"
          @click="beginRootCreate"
        >
          +
        </button>
        <button
          type="button"
          class="pane-toggle"
          data-testid="library-sidebar-collapse"
          title="收起文献库"
          aria-label="收起文献库"
          @click="toggleCollapsed"
        >
          «
        </button>
      </div>
    </header>

    <InlineNameInput
      v-if="creatingAtRoot"
      v-model="rootDraft"
      class="root-edit"
      test-id="root-collection-input"
      placeholder="新目录名"
      @commit="commitRootCreate"
      @cancel="cancelRootCreate"
    />

    <div class="pane-body tree-body">
      <div
        class="fixed-item"
        :class="{ selected: isAll }"
        data-testid="scope-all"
        @click="emit('select', { kind: 'all' })"
      >
        全部文献
      </div>
      <div
        class="fixed-item"
        :class="{ selected: isUnassigned, 'drop-hover': unassignedDropHover }"
        data-testid="scope-unassigned"
        @click="emit('select', { kind: 'unassigned' })"
        @dragover.prevent="unassignedDropHover = true"
        @dragleave="unassignedDropHover = false"
        @drop.prevent="onUnassignedDrop"
      >
        未分组
      </div>

      <ul class="tree-root">
        <CollectionTreeNode
          v-for="node in tree"
          :key="node.id"
          :node="node"
          :selected="selected"
          @select="(scope) => emit('select', scope)"
          @create-child="handleCreateChild"
          @rename="handleRename"
          @delete-request="requestDelete"
          @drop-paper="(collectionId, paperId) => handleDropPaper(collectionId, paperId)"
        />
      </ul>

      <p v-if="tree.length === 0" class="placeholder-hint tree-empty">还没有目录，点 + 新建</p>
      <p v-if="errorMessage !== ''" class="error-text" data-testid="sidebar-error">
        {{ errorMessage }}
      </p>
    </div>

    <div class="sidebar-foot">
      <button
        type="button"
        class="foot-settings"
        data-testid="app-settings-open"
        title="设置"
        @click="emit('open-settings')"
      >
        <span class="foot-gear">&#9881;</span>
        设置
      </button>
    </div>

    <ConfirmDialog
      :open="deleteTarget !== null"
      title="删除目录"
      :message="deleteMessage"
      confirm-text="删除"
      danger
      @confirm="confirmDelete"
      @cancel="
        deleteTarget = null;
        deletePreview = null;
      "
    />
  </aside>
</template>

<style scoped>
.library-sidebar {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--color-surface);
  border-right: 1px solid var(--color-border);
}

.library-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding-top: 8px;
  background-color: var(--color-surface);
  border-right: 1px solid var(--color-border);
}

.header-actions {
  display: flex;
  align-items: center;
}

.tree-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.fixed-item {
  padding: 4px 6px;
  border-radius: 4px;
  font-size: 13px;
  cursor: pointer;
}

.fixed-item:hover {
  background-color: var(--color-surface-hover);
}

.fixed-item.selected {
  background-color: color-mix(in srgb, var(--color-accent) 18%, transparent);
  color: var(--color-accent);
}

.fixed-item.drop-hover {
  outline: 2px dashed var(--color-accent);
  outline-offset: -2px;
}

.tree-root {
  margin: 4px 0 0;
  padding: 0;
}

.tree-empty {
  margin-top: 8px;
}

.error-text {
  margin: 8px 0 0;
  font-size: 12px;
  color: #d04545;
}

.root-edit {
  padding: 4px 8px;
}

/* 左下角的设置入口（R1/T4）：贴着侧栏底边，与目录树之间留白 */
.sidebar-foot {
  flex: 0 0 auto;
  margin-top: auto;
  padding: 8px 10px;
  border-top: 1px solid var(--color-border);
}

.foot-settings {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--color-text-secondary);
  font-family: inherit;
  font-size: 13px;
  padding: 5px 6px;
  cursor: pointer;
}

.foot-settings:hover {
  background-color: var(--color-surface-hover);
  color: var(--color-text);
}

.foot-gear {
  font-size: 14px;
  line-height: 1;
}

.rail-settings {
  border: none;
  background: transparent;
  color: var(--color-text-secondary);
  font-size: 14px;
  padding: 4px 6px;
  margin-top: 10px;
  border-radius: 4px;
  cursor: pointer;
}

.rail-settings:hover {
  background-color: var(--color-surface-hover);
  color: var(--color-text);
}
</style>
