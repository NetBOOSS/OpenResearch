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
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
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
import { type PaperRecord, listPapers, movePaper } from "../../api/library";
import { workspaceConversations, refreshWorkspaceConversations, chat } from "../../ai/store";
import { setTheme, theme, type ThemeName } from "../../theme";
import AppIcon from "../common/AppIcon.vue";
import ConfirmDialog from "../common/ConfirmDialog.vue";
import InlineNameInput from "../common/InlineNameInput.vue";
import CollectionTreeNode from "../library/CollectionTreeNode.vue";

const props = withDefaults(
  defineProps<{
    /** 当前选中的范围（高亮） */
    selected: PaperScope;
    /** 收起成窄栏 */
    collapsed?: boolean;
    /** 正在看 PDF（R1/T5）：点目录不再切走，弹目录内文献的小列表 */
    reading?: boolean;
  }>(),
  { collapsed: false, reading: false },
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
  /** 小列表里点了一篇：阅读器换到这一篇（R1/T5） */
  "open-paper": [paper: PaperRecord];
  /** 「科研对话」分组点了一条（三期 R4/T3）：App 盖到首页视图并切到那个会话 */
  "open-session": [sessionId: number];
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

/** 「科研对话」分组（三期 R4/T3）：工作台会话（软件级头脑风暴 + 目录级），点开即恢复会话。 */
onMounted(() => {
  void refreshWorkspaceConversations();
});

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

/** 主题切换（三期 R4/T1）：太阳 / 月亮两枚钮，当前主题那枚高亮（样式在全局 theme-set）。 */
function switchTheme(name: ThemeName) {
  void setTheme(name);
}

/** 当前主题（窄栏那枚单钮要在太阳 / 月亮之间换图标）。 */
function currentTheme(): ThemeName {
  return theme.current;
}

// ---------- 阅读时的目录小文件列表（R1/T5，owner 意见 9） ----------
/**
 * 正在看 PDF 时点目录：不切走阅读视图，在点的那一行旁边弹一个小列表浮层，
 * 列出该目录下的文献；点列表项才换文献，点别处 / Esc / 收起侧栏收起。
 * 目录的新建、重命名、删除照旧（那些是节点悬停时的小按钮，不经过 select）。
 */
const popover = ref<null | {
  scope: PaperScope;
  title: string;
  papers: PaperRecord[];
  loading: boolean;
  x: number;
  y: number;
}>(null);
let popoverToken = 0;
let popoverListening = false;
/** 点的那一行的位置：capture 阶段记下（先于子节点冒上来的 select）。 */
let lastClick = { x: 0, y: 0 };

function recordClick(event: MouseEvent) {
  lastClick = { x: event.clientX, y: event.clientY };
}

function scopeTitle(scope: PaperScope): string {
  if (scope.kind === "all") {
    return "全部文献";
  }
  if (scope.kind === "unassigned") {
    return "未分组";
  }
  return findNode(tree.value, scope.id)?.name ?? "目录";
}

/** 范围点击的统一入口：平时切换列表范围；阅读中弹小列表。 */
function onSelect(scope: PaperScope) {
  if (props.reading) {
    void showPopover(scope);
    return;
  }
  emit("select", scope);
}

async function showPopover(scope: PaperScope) {
  const token = ++popoverToken;
  const anchor = clampPopoverPosition(lastClick.x + 12, lastClick.y - 4);
  popover.value = {
    scope,
    title: scopeTitle(scope),
    papers: [],
    loading: true,
    ...anchor,
  };
  startPopoverListeners();
  try {
    const papers = await listPapers(scope);
    if (token !== popoverToken || popover.value === null) {
      return;
    }
    popover.value = { ...popover.value, papers, loading: false };
  } catch (e) {
    if (token !== popoverToken) {
      return;
    }
    errorMessage.value = `读取目录下的文献失败：${String(e)}`;
    closePopover();
  }
}

function closePopover() {
  popoverToken += 1;
  popover.value = null;
  stopPopoverListeners();
}

function openFromPopover(target: PaperRecord) {
  closePopover();
  emit("open-paper", target);
}

function clampPopoverPosition(x: number, y: number) {
  return {
    x: Math.max(8, Math.min(x, window.innerWidth - 300)),
    y: Math.max(8, Math.min(y, window.innerHeight - 160)),
  };
}

function onPopoverPointerdown(event: Event) {
  const target = event.target;
  if (!(target instanceof Node)) {
    return;
  }
  const el = document.querySelector('[data-testid="collection-popover"]');
  if (el?.contains(target)) {
    return;
  }
  closePopover();
}

function onPopoverKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    closePopover();
  }
}

function startPopoverListeners() {
  if (popoverListening) {
    return;
  }
  popoverListening = true;
  document.addEventListener("pointerdown", onPopoverPointerdown, true);
  document.addEventListener("keydown", onPopoverKeydown, true);
}

function stopPopoverListeners() {
  if (!popoverListening) {
    return;
  }
  popoverListening = false;
  document.removeEventListener("pointerdown", onPopoverPointerdown, true);
  document.removeEventListener("keydown", onPopoverKeydown, true);
}

// 侧栏收起、或从阅读回到列表：浮层没有意义了，收掉。
watch(
  () => [props.collapsed, props.reading] as const,
  ([collapsed, reading]) => {
    if (collapsed || !reading) {
      closePopover();
    }
  },
);

onBeforeUnmount(stopPopoverListeners);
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
      class="pane-toggle rail-settings"
      data-testid="app-settings-open"
      title="设置"
      aria-label="设置"
      @click="emit('open-settings')"
    >
      <AppIcon name="gear" />
    </button>
    <button
      type="button"
      class="pane-toggle rail-theme"
      data-testid="theme-toggle-rail"
      title="切换深浅主题"
      aria-label="切换深浅主题"
      @click="switchTheme(currentTheme() === 'light' ? 'dark' : 'light')"
    >
      <AppIcon :name="currentTheme() === 'light' ? 'moon' : 'sun'" />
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

    <div class="pane-body tree-body" @click.capture="recordClick">
      <!-- 科研对话分组（三期 R4/T3）：与文件目录视觉区分（chat 图标），点开即恢复会话 -->
      <section class="chat-group" data-testid="chat-group">
        <div class="chat-group-head">
          <span class="chat-group-name">科研对话</span>
          <span
            v-if="workspaceConversations.sessions.length > 0"
            class="tree-count mono"
            data-testid="chat-group-count"
            >{{ workspaceConversations.sessions.length }}</span
          >
        </div>
        <button
          v-for="session in workspaceConversations.sessions"
          :key="session.id"
          type="button"
          class="chat-item"
          :data-testid="`chat-session-${session.id}`"
          :title="session.title"
          @click="emit('open-session', session.id)"
        >
          <AppIcon name="chat" :size="13" class="t-ic" />
          <span class="t-label">{{ session.title }}</span>
          <span v-if="session.id === chat.turnSessionId" class="chat-running">回答中…</span>
        </button>
        <p v-if="workspaceConversations.sessions.length === 0" class="chat-empty">
          还没有对话。回到首页发起一个。
        </p>
      </section>

      <div
        class="fixed-item"
        :class="{ selected: isAll }"
        data-testid="scope-all"
        @click="onSelect({ kind: 'all' })"
      >
        全部文献
      </div>
      <div
        class="fixed-item"
        :class="{ selected: isUnassigned, 'drop-hover': unassignedDropHover }"
        data-testid="scope-unassigned"
        @click="onSelect({ kind: 'unassigned' })"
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
          @select="onSelect"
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
      <div class="side-foot-row">
        <button
          type="button"
          class="side-foot-link"
          data-testid="app-settings-open"
          @click="emit('open-settings')"
        >
          <AppIcon name="gear" />
          <span>设置</span>
        </button>
        <div class="side-foot-actions">
          <button
            type="button"
            class="icon-btn theme-set"
            data-theme-set="light"
            data-testid="theme-light"
            aria-label="切换到浅色主题"
            title="浅色主题"
            @click="switchTheme('light')"
          >
            <AppIcon name="sun" />
          </button>
          <button
            type="button"
            class="icon-btn theme-set"
            data-theme-set="dark"
            data-testid="theme-dark"
            aria-label="切换到深色主题"
            title="深色主题"
            @click="switchTheme('dark')"
          >
            <AppIcon name="moon" />
          </button>
        </div>
      </div>
    </div>

    <!-- 阅读时点目录弹出的文献小列表（R1/T5）：贴着点的那一行，点别处 / Esc 收起 -->
    <div
      v-if="popover !== null"
      class="scope-popover"
      data-testid="collection-popover"
      :style="{ left: `${popover.x}px`, top: `${popover.y}px` }"
    >
      <div class="popover-head">
        <span class="popover-title">{{ popover.title }}</span>
        <span class="popover-count" data-testid="collection-popover-count">
          {{ popover.loading ? "读取中…" : `${popover.papers.length} 篇` }}
        </span>
      </div>
      <p
        v-if="!popover.loading && popover.papers.length === 0"
        class="placeholder-hint popover-empty"
        data-testid="collection-popover-empty"
      >
        这个目录还没有文献
      </p>
      <ul v-else class="popover-list">
        <li v-for="target in popover.papers" :key="target.id">
          <button
            type="button"
            class="popover-paper"
            :data-testid="`popover-paper-${target.id}`"
            :title="target.title"
            @click="openFromPopover(target)"
          >
            <span class="popover-paper-title">
              {{ target.title.trim() === "" ? "（未命名）" : target.title }}
            </span>
            <span class="popover-paper-year">{{ target.year ?? "" }}</span>
          </button>
        </li>
      </ul>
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
  background-color: var(--bg);
  border-right: 1px solid var(--border);
}

.library-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding-top: 8px;
  background-color: var(--bg);
  border-right: 1px solid var(--border);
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

/* 科研对话分组（三期 R4/T3）：与文件目录视觉区分——上下留白隔开、条目带 chat 图标。 */
.chat-group {
  margin: 0 0 10px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--border-soft);
}

.chat-group-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
}

.chat-group-name {
  font-size: 12.5px;
  color: var(--fg);
}

.tree-count {
  margin-left: auto;
  font-size: 11px;
  color: var(--meta);
}

.chat-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: none;
  background: none;
  border-radius: var(--radius-sm);
  font-family: inherit;
  font-size: 12.5px;
  color: var(--fg-2);
  text-align: left;
  cursor: pointer;
  transition:
    color var(--motion-fast) var(--ease-standard),
    background-color var(--motion-fast) var(--ease-standard);
}

.chat-item .t-ic {
  color: var(--muted);
  flex: none;
}

.chat-item .t-label {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.chat-item:hover {
  color: var(--fg);
  background: var(--surface);
}

.chat-item:hover .t-ic {
  color: var(--fg);
}

.chat-running {
  flex: none;
  font-size: 10px;
  color: var(--fg);
}

.chat-empty {
  margin: 2px 8px;
  font-size: 11.5px;
  color: var(--meta);
}

.fixed-item {
  padding: 4px 6px;
  border-radius: var(--radius-sm);
  font-size: 13px;
  cursor: pointer;
}

.fixed-item:hover {
  background-color: var(--surface-hover);
}

.fixed-item.selected {
  background-color: var(--surface-warm);
  color: var(--fg);
}

.fixed-item.drop-hover {
  outline: 2px dashed var(--border-strong);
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
  color: var(--danger);
}

.root-edit {
  padding: 4px 8px;
}

/* 左下角：设置链接 + 主题双钮（三期 R4/T1，原型 side-foot） */
.sidebar-foot {
  flex: 0 0 auto;
  margin-top: auto;
  padding: 10px 16px;
  border-top: 1px solid var(--border);
}

.side-foot-row {
  display: flex;
  align-items: center;
  gap: 4px;
}

.side-foot-link {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 1 1 0;
  min-width: 0;
  font-size: 13px;
  color: var(--fg-2);
  border: none;
  background: none;
  padding: 6px 8px;
  cursor: pointer;
  border-radius: var(--radius-sm);
}

.side-foot-link:hover {
  color: var(--fg);
  background: var(--surface);
}

.side-foot-actions {
  display: flex;
  gap: 2px;
  flex: none;
}

.rail-theme {
  margin-top: 0;
}

.rail-settings {
  border: none;
  background: transparent;
  color: var(--fg-2);
  padding: 4px 6px;
  margin-top: 10px;
  border-radius: var(--radius-sm);
  cursor: pointer;
}

.rail-settings:hover {
  background-color: var(--surface);
  color: var(--fg);
}

/* 阅读时的目录文献小列表（R1/T5）：固定定位贴着点击处，不受侧栏裁剪 */
.scope-popover {
  position: fixed;
  z-index: 90;
  width: 280px;
  max-height: 320px;
  display: flex;
  flex-direction: column;
  padding: 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background-color: var(--surface);
  overflow: auto;
}

.popover-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.popover-title {
  font-size: 12px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.popover-count {
  flex: none;
  font-size: 11px;
  color: var(--fg-2);
}

.popover-empty {
  margin: 0;
  padding: 4px 2px;
}

.popover-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.popover-paper {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg);
  font-family: inherit;
  font-size: 12px;
  padding: 5px 6px;
  text-align: left;
  cursor: pointer;
}

.popover-paper:hover {
  background-color: var(--surface-hover);
}

.popover-paper-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.popover-paper-year {
  flex: none;
  font-size: 11px;
  color: var(--fg-2);
}
</style>
