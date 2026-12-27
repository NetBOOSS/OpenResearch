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
import { setTheme, theme, type ThemeName, type ThemePreference } from "../../theme";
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
    /** 正在看 PDF（R5/C1）：点目录不再切走阅读，改为栏内水平分栏展开该目录的内容 */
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
  /** 小列表里点了一篇（R5/C1 起是分栏内容列里点了一篇）：阅读器换到这一篇 */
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
    pruneFinderColumns();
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

/**
 * 主题切换（三期 R4/T1）：太阳 / 月亮两枚钮，当前主题那枚高亮（样式在全局 theme-set）。
 * 左下角保持二态切（R5/C4 拍板：实现简单）——「跟随系统」那一档只在设置页里管。
 */
function switchTheme(name: ThemePreference) {
  void setTheme(name);
}

/** 当前主题（窄栏那枚单钮要在太阳 / 月亮之间换图标）。 */
function currentTheme(): ThemeName {
  return theme.current;
}

// ---------- 阅读时的目录分栏（R5/C1，owner 意见 2；替代 R1/T5 的小浮层弹窗） ----------
/**
 * 正在看 PDF 时点目录：不切走阅读视图，在左栏里向右水平分栏展开（访达 Columns 的样子）：
 * 目录列 | 该目录内容列（子目录 + 文献），点子目录继续往右展开，当前路径高亮成一条链。
 * 点内容列里的文献才换文献。分栏宽度受控：每列 180px、左栏最多并排两列、且不超过半个窗口，
 * 放不下的列靠分栏区自己的横向滚动看到。不在阅读状态时点目录照旧切文献列表范围。
 */
interface FinderColumn {
  /** 这一列对应的范围（"all" / "unassigned" / "c<id>"） */
  key: string;
  title: string;
  /** 子目录（只有目录范围有；全部 / 未分组没有） */
  dirs: CollectionTreeNodeData[];
  papers: PaperRecord[];
  loading: boolean;
}

const finderColumns = ref<FinderColumn[]>([]);
/** 分栏开着时听 Esc（收起分栏）；开着才挂，收起即摘。 */
let finderListening = false;

function scopeKey(scope: PaperScope): string {
  return scope.kind === "collection" ? `c${scope.id}` : scope.kind;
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

/** 树上亮着的那一列（高亮链的头）：目录范围才有。 */
const finderHeadId = computed(() => {
  const key = finderColumns.value[0]?.key ?? "";
  return key.startsWith("c") ? Number(key.slice(1)) : null;
});

function makeColumn(scope: PaperScope): FinderColumn {
  const dirs = scope.kind === "collection" ? (findNode(tree.value, scope.id)?.children ?? []) : [];
  return { key: scopeKey(scope), title: scopeTitle(scope), dirs, papers: [], loading: true };
}

/** 列读完文献后还挂在分栏里才落结果：中途被换掉 / 收起的列丢弃。 */
async function fillColumn(column: FinderColumn, scope: PaperScope) {
  try {
    const papers = await listPapers(scope);
    if (!finderColumns.value.includes(column)) {
      return;
    }
    column.papers = papers;
    column.loading = false;
  } catch (e) {
    if (!finderColumns.value.includes(column)) {
      return;
    }
    errorMessage.value = `读取目录下的文献失败：${String(e)}`;
    closeFinder();
  }
}

/**
 * 开出 scope 那一列（depth = 它在分栏里的下标）：更深的旧列收掉，再深的（点子目录）接着排。
 * 在树里再点一次链头那一列的目录 = 收起整个分栏。
 *
 * 填文献那一步拿到的是分栏数组里的响应式代理（不是 makeColumn 造出来的裸对象）——
 * 改裸对象不会触发界面更新。
 */
function openFinderColumn(scope: PaperScope, depth: number) {
  if (depth === 0 && finderColumns.value[0]?.key === scopeKey(scope)) {
    closeFinder();
    return;
  }
  finderColumns.value = [...finderColumns.value.slice(0, depth), makeColumn(scope)];
  void fillColumn(finderColumns.value[depth]!, scope);
}

function closeFinder() {
  finderColumns.value = [];
}

/** 目录树增删后：分栏里指向已删目录的列收掉（不然留着一列打不开的死目录）。 */
function pruneFinderColumns() {
  if (finderColumns.value.length === 0) {
    return;
  }
  const alive = finderColumns.value.filter((column) => {
    if (!column.key.startsWith("c")) {
      return true;
    }
    return findNode(tree.value, Number(column.key.slice(1))) !== null;
  });
  if (alive.length !== finderColumns.value.length) {
    finderColumns.value = alive;
  }
}

function onFinderKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    closeFinder();
  }
}

watch(
  () => finderColumns.value.length > 0,
  (open) => {
    if (open && !finderListening) {
      finderListening = true;
      document.addEventListener("keydown", onFinderKeydown, true);
    } else if (!open && finderListening) {
      finderListening = false;
      document.removeEventListener("keydown", onFinderKeydown, true);
    }
  },
);

// 侧栏收起、或不再阅读：分栏没有意义了，收掉。
watch(
  () => [props.collapsed, props.reading] as const,
  ([collapsed, reading]) => {
    if (collapsed || !reading) {
      closeFinder();
    }
  },
);

onBeforeUnmount(() => {
  if (finderListening) {
    finderListening = false;
    document.removeEventListener("keydown", onFinderKeydown, true);
  }
});

/** 范围点击的统一入口：平时切换列表范围；阅读中在栏内分栏展开。 */
function onSelect(scope: PaperScope) {
  if (props.reading) {
    openFinderColumn(scope, 0);
    return;
  }
  emit("select", scope);
}

/** 左栏整条多宽：分栏每列 180px，最多并排两列（更深的列靠横向内滚看到），不超过半个窗口。 */
const FINDER_COLUMN_WIDTH = 180;
const sidebarStyle = computed(() => {
  const columns = Math.min(finderColumns.value.length, 2);
  if (columns === 0) {
    return { width: "260px", flex: "0 0 260px" };
  }
  const width = `min(${260 + columns * FINDER_COLUMN_WIDTH}px, 50vw)`;
  return { width, flex: `0 0 ${width}` };
});
</script>

<template>
  <!-- 收起：一条窄栏，顶部留展开按钮；设置 + 主题两钮照旧固定在底部（R5/C3，owner 意见 15） -->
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
    <div class="rail-foot" data-testid="library-rail-foot">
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
  </div>

  <aside v-else class="library-sidebar" data-testid="library-sidebar" :style="sidebarStyle">
    <div class="sidebar-main">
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
            :highlight-id="finderHeadId"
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
    </div>

    <!-- 阅读时点目录的水平分栏（R5/C1）：目录列 | 内容列（子目录 + 文献），可继续往右展开；
         每列 180px，左栏最多并排两列，放不下靠这里的横向滚动。 -->
    <div
      v-if="finderColumns.length > 0"
      class="finder-columns"
      data-testid="finder-columns"
      data-overflow-x
    >
      <section
        v-for="(column, index) in finderColumns"
        :key="column.key"
        class="finder-col"
        :data-testid="`finder-column-${index}`"
      >
        <header class="finder-head">
          <span class="finder-title" :title="column.title">{{ column.title }}</span>
          <span class="finder-count mono" :data-testid="`finder-count-${index}`">
            {{ column.loading ? "读取中…" : `${column.dirs.length + column.papers.length} 项` }}
          </span>
          <button
            v-if="index === 0"
            type="button"
            class="icon-btn finder-close"
            data-testid="finder-close"
            title="收起分栏"
            aria-label="收起分栏"
            @click="closeFinder"
          >
            <AppIcon name="x" :size="12" />
          </button>
        </header>
        <p
          v-if="!column.loading && column.dirs.length === 0 && column.papers.length === 0"
          class="placeholder-hint finder-empty"
          :data-testid="`finder-empty-${index}`"
        >
          这里还没有内容
        </p>
        <ul v-else class="finder-list">
          <li v-for="dir in column.dirs" :key="`d${dir.id}`">
            <button
              type="button"
              class="finder-item"
              :class="{ 'finder-active': finderColumns[index + 1]?.key === `c${dir.id}` }"
              :data-testid="`finder-dir-${dir.id}`"
              :title="dir.name"
              @click="openFinderColumn({ kind: 'collection', id: dir.id }, index + 1)"
            >
              <span class="finder-item-name">{{ dir.name }}</span>
              <AppIcon name="chevron-right" :size="12" class="finder-chev" />
            </button>
          </li>
          <li v-for="target in column.papers" :key="`p${target.id}`">
            <button
              type="button"
              class="finder-item finder-paper"
              :data-testid="`finder-paper-${target.id}`"
              :title="target.title.trim() === '' ? '（未命名）' : target.title"
              @click="emit('open-paper', target)"
            >
              <span class="finder-item-name">{{
                target.title.trim() === "" ? "（未命名）" : target.title
              }}</span>
              <span class="finder-year mono">{{ target.year ?? "" }}</span>
            </button>
          </li>
        </ul>
      </section>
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
/* 分栏开着时左栏是横向排：目录列（260px）+ 内容列；分栏收起时只有目录列。 */
.library-sidebar {
  display: flex;
  flex-direction: row;
  overflow: hidden;
  background-color: var(--bg);
  border-right: 1px solid var(--border);
}

/* 原来的整条左栏（头部 / 树 / 底部）：分栏开不开都是这 260px。 */
.sidebar-main {
  display: flex;
  flex-direction: column;
  width: 260px;
  flex: 0 0 260px;
  min-height: 0;
  overflow: hidden;
}

.library-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding-top: 8px;
  padding-bottom: 10px;
  background-color: var(--bg);
  border-right: 1px solid var(--border);
}

/* 收起态的底部（R5/C3，owner 意见 15）：设置 + 主题两钮固定在最下面，不挪到上面去。 */
.rail-foot {
  margin-top: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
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

/* 间距改由 .rail-foot 统一给（R5/C3 挪进底部一组后不再单独留）。 */
.rail-settings {
  border: none;
  background: transparent;
  color: var(--fg-2);
  padding: 4px 6px;
  border-radius: var(--radius-sm);
  cursor: pointer;
}

.rail-settings:hover {
  background-color: var(--surface);
  color: var(--fg);
}

/* 阅读时的目录水平分栏（R5/C1，访达 Columns）：每列 180px，列多了一律横向内滚。 */
.finder-columns {
  flex: 0 1 auto;
  min-width: 0;
  display: flex;
  overflow-x: auto;
  overflow-y: hidden;
  border-left: 1px solid var(--border);
  background-color: var(--bg);
}

.finder-col {
  flex: 0 0 180px;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow-y: auto;
  padding: 6px 4px;
}

.finder-col + .finder-col {
  border-left: 1px solid var(--border-soft);
}

.finder-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 6px 6px;
}

.finder-title {
  flex: 1 1 0;
  min-width: 0;
  font-size: 11px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.finder-count {
  flex: none;
  font-size: 10.5px;
  color: var(--meta);
}

.finder-close {
  flex: none;
}

.finder-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.finder-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 5px 6px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg);
  font-family: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}

.finder-item:hover {
  background: var(--surface-hover);
}

/* 高亮链：这一列往右还开着哪一列，链上的那一项亮着。 */
.finder-item.finder-active {
  background: var(--surface-warm);
}

.finder-item-name {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.finder-chev {
  flex: none;
  color: var(--muted);
}

.finder-year {
  flex: none;
  font-size: 10.5px;
  color: var(--meta);
}

.finder-empty {
  margin: 4px 8px;
}
</style>
