<script setup lang="ts">
/**
 * 左栏（T3.1；R6-A/E2 起是目录与文献同层混排的展开列表，owner 意见 6）：固定项「全部文献」
 * 「未分组」+ 混排树（目录行内展开，文献是叶子行；未分组的文献排根层与根目录混排）。
 * 支持新建/重命名/删除（二次确认+级联提示）、接收文献拖放移动（T3.3，拖到「未分组」= 移出
 * 目录）。点目录 = 原地展开 / 收起；不在阅读时同时切中间列表的范围，阅读时不动阅读器
 * （R5/C1 的访达式分栏撤掉了，「点目录不切走阅读」并进了树本身）。
 *
 * 根级新建的内联输入框：回车才建目录，Esc / × / 点外面都是取消（见 InlineNameInput）。
 *
 * 可以收起成一条窄栏（collapsed），把宽度让给阅读区；收起只是换一副模板，目录树、
 * 新建输入框这些状态都还在，展开即恢复。收不收起由 App 记在本地。
 */
import { computed, onMounted, ref, watch } from "vue";
import {
  type DeletePreview,
  type PaperScope,
  buildCollectionTree,
  createCollection,
  deleteCollection,
  deleteCollectionPreview,
  listCollections,
  renameCollection,
} from "../../api/collections";
import {
  type PaperRecord,
  listPapers,
  movePaper,
  pickPdfFiles,
  updatePaper,
} from "../../api/library";
import logoUrl from "../../assets/logo.png";
import { setTheme, theme, type ThemeName, type ThemePreference } from "../../theme";
import AppIcon from "../common/AppIcon.vue";
import ConfirmDialog from "../common/ConfirmDialog.vue";
import InlineNameInput from "../common/InlineNameInput.vue";
import CollectionTreeNode from "../library/CollectionTreeNode.vue";
import TreePaperRow from "../library/TreePaperRow.vue";
import { type LibraryTreeNode, attachPapers, papersByCollection } from "../library/tree";
import { showToast } from "../../toast";
import { importChangedTick, importRunning, runImport } from "../../importFlow";

const props = withDefaults(
  defineProps<{
    /** 当前选中的范围（高亮） */
    selected: PaperScope;
    /** 收起成窄栏 */
    collapsed?: boolean;
    /** 正在看 PDF（R6-A/E2）：点目录只展开，不切范围（阅读器不动）。 */
    reading?: boolean;
    /** 正在读的这一篇（R6-A/E2）：文献行亮着。所在的目录不再跟着亮（UX1/G2，owner 意见 7）。 */
    readingPaperId?: number | null;
    /** 当前打开的一级视图（v0.4 R1/T2）：对应的两枚入口按钮亮边框，别的视图两枚都不亮。 */
    activeEntry?: "home" | "brain" | null;
  }>(),
  { collapsed: false, reading: false, readingPaperId: null, activeEntry: null },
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
  /** 点了树里的一篇（R6-A/E2）：打开那一篇。 */
  "open-paper": [paper: PaperRecord];
  /** 树里原位改了文献标题（v0.4.6 #5）：开着的那篇要让阅读器跟着换标题。 */
  "paper-renamed": [id: number, title: string];
  /** 「科研大脑」按钮（四期 M3，设计案 A）：打开全库 3D 图谱视图。 */
  "open-brain": [];
  /** 顶部「一起科研吧」按钮（R7/F7，owner 意见 7）：回首页。 */
  "open-home": [];
}>();

const tree = ref<LibraryTreeNode[]>([]);
/** 未分组的文献：排根层，与根目录混排（R6-A/E2 拍板）。 */
const rootPapers = ref<PaperRecord[]>([]);
/** 全部文献（找「正在读的那篇在哪个目录」用）。 */
const allPapers = ref<PaperRecord[]>([]);
const errorMessage = ref("");
/** 根级新建输入 */
const creatingAtRoot = ref(false);
const rootDraft = ref("");
/** 删除确认状态 */
const deleteTarget = ref<{ id: number; name: string } | null>(null);
const deletePreview = ref<DeletePreview | null>(null);

const isAll = computed(() => props.selected.kind === "all");

onMounted(refresh);

/** 目录行 / 右键 / 拖到目录上的导入收尾后刷新树（文献数与目录行都跟着变）。 */
watch(importChangedTick, () => {
  void refresh();
  emit("changed");
});

/** 目录树这头的刷新入口（App 在文献列表增删 / 移动后会调）。 */
defineExpose({ refresh });

async function refresh() {
  try {
    const [collections, papers] = await Promise.all([
      listCollections(),
      listPapers({ kind: "all" }),
    ]);
    allPapers.value = papers;
    tree.value = attachPapers(buildCollectionTree(collections), papersByCollection(papers));
    rootPapers.value = papers.filter((paper) => paper.collectionId === null);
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
    showToast(`重命名失败：${String(e)}`);
  }
}

/** 找一个目录的父节点（根层返回 null）；查同级同名要用。 */
function findParentNode(
  nodes: LibraryTreeNode[],
  id: number,
): { parent: LibraryTreeNode | null; siblings: LibraryTreeNode[] } | null {
  for (const node of nodes) {
    if (node.children.some((child) => child.id === id)) {
      return { parent: node, siblings: node.children };
    }
    const found = findParentNode(node.children, id);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

/** 目录重名 / 非法字符的本地校验（v0.4.6 #5）：返回错误文案，空串 = 通过。 */
function validateCollectionName(name: string, id: number): string {
  if (name === "") {
    return "名称不能为空";
  }
  // 目录名会当文件夹名用：斜杠、冒号这些在各个平台都容易出事。
  if (/[\\/:*?"<>|]/u.test(name)) {
    return '名称不能包含 / \\ : * ? " < > |';
  }
  if (/[\u0000-\u001f\u007f]/u.test(name)) {
    return "名称不能包含控制字符";
  }
  const scope = findParentNode(tree.value, id);
  const siblings = scope?.siblings ?? tree.value;
  const duplicate = siblings.some((sibling) => sibling.id !== id && sibling.name.trim() === name);
  return duplicate ? "已有同名目录" : "";
}

/** 文献标题重名 / 非法字符的本地校验（v0.4.6 #5）。标题不是文件名，只拦控制字符。 */
function validatePaperTitle(title: string, id: number): string {
  if (title === "") {
    return "标题不能为空";
  }
  if (/[\u0000-\u001f\u007f]/u.test(title)) {
    return "标题不能包含控制字符";
  }
  const target = allPapers.value.find((paper) => paper.id === id);
  const duplicate = allPapers.value.some(
    (paper) =>
      paper.id !== id &&
      paper.collectionId === target?.collectionId &&
      paper.title.trim() === title,
  );
  return duplicate ? "同一目录下已有同名文献" : "";
}

/** 树里的文献原位重命名（v0.4.6 #5）：只改标题，其余元数据原样写回。 */
async function handlePaperRename(paper: PaperRecord, title: string) {
  try {
    await updatePaper(paper.id, {
      title,
      authors: paper.authors,
      year: paper.year,
      journal: paper.journal,
      remarks: paper.remarks,
    });
    await refresh();
    emit("changed");
    emit("paper-renamed", paper.id, title);
  } catch (e) {
    showToast(`重命名失败：${String(e)}`);
  }
}

/** 文献拖放到某目录（T3.3；目标 null 的「移到未分组」入口随「未分组」伪目录删了——
 *  无归属文献现在直接排根层）。 */
async function handleDropPaper(targetCollection: number | null, paperId: number) {
  try {
    await movePaper(paperId, targetCollection);
    await refresh();
    emit("changed");
  } catch (e) {
    errorMessage.value = `移动文献失败：${String(e)}`;
  }
}

/** 目录行的「导入文献到此目录」：系统文件框选 PDF，落点就是这个目录。 */
async function handleImportRequest(collectionId: number) {
  if (importRunning.value) {
    showToast("已有导入在进行中，等它结束再试");
    return;
  }
  const paths = await pickPdfFiles();
  if (paths && paths.length > 0) {
    await runImport(paths, collectionId);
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

function findNode(nodes: LibraryTreeNode[], id: number): LibraryTreeNode | null {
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

/**
 * 范围点击的统一入口（R6-A/E2）：不在阅读时照旧切中间列表的范围（固定项与目录都一样）；
 * 阅读时什么都不切——目录行的展开 / 收起在节点组件里已经做掉了，阅读器不动。
 */
function onSelect(scope: PaperScope) {
  if (!props.reading) {
    emit("select", scope);
  }
}
</script>

<template>
  <!-- 收起：一条窄栏，顶部留展开按钮；设置 + 主题两钮照旧固定在底部（R5/C3，owner 意见 15） -->
  <div
    v-if="collapsed"
    class="library-rail"
    data-testid="library-sidebar-rail"
    :style="{ width: '36px', flex: '0 0 36px' }"
  >
    <img class="app-logo app-logo-rail" :src="logoUrl" alt="" aria-hidden="true" />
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
    <!-- 收起态的科研大脑入口（四期 M3）：窄栏里也要能一键进去。 -->
    <button
      type="button"
      class="pane-toggle rail-brain"
      data-testid="brain-open-rail"
      title="科研大脑"
      aria-label="科研大脑"
      @click="emit('open-brain')"
    >
      <AppIcon name="brain" />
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

  <aside v-else class="library-sidebar" data-testid="library-sidebar">
    <div class="sidebar-main">
      <img class="app-logo" :src="logoUrl" alt="" aria-hidden="true" />
      <!-- 左栏顶部两枚一级入口并排一对（v0.4 R1/T2，owner 意见 1，原型 .twin-actions）：
           同宽同高同底色同圆角同图标风格，完全无差别；当前打开的视图对应按钮亮边框。 -->
      <div class="twin-actions">
        <button
          type="button"
          class="twin-btn"
          :class="{ 'is-active': activeEntry === 'home' }"
          data-testid="sidebar-home-entry"
          title="回「一起科研吧」首页"
          @click="emit('open-home')"
        >
          <AppIcon name="spark" :size="14" />
          <span>一起科研吧</span>
        </button>
        <button
          type="button"
          class="twin-btn"
          :class="{ 'is-active': activeEntry === 'brain' }"
          data-testid="brain-open"
          title="打开科研大脑（全库知识图谱）"
          @click="emit('open-brain')"
        >
          <AppIcon name="brain" />
          <span>科研大脑</span>
        </button>
      </div>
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
          @click="onSelect({ kind: 'all' })"
        >
          <AppIcon name="folder" :size="13" />
          <span>全部文献</span>
        </div>

        <ul class="tree-root">
          <!-- 「未分组」伪目录删了（v0.4 R1/T3，owner 意见 2/7 + 原型 01 页）：无归属的文献
               直接排根层，与根目录混排（R6-A/E2 起就是这样）。 -->
          <CollectionTreeNode
            v-for="node in tree"
            :key="node.id"
            :node="node"
            :selected="selected"
            :reading-paper-id="readingPaperId"
            :validate-rename="validateCollectionName"
            @select="onSelect"
            @create-child="handleCreateChild"
            @rename="handleRename"
            @rename-paper="handlePaperRename"
            @delete-request="requestDelete"
            @drop-paper="(collectionId, paperId) => handleDropPaper(collectionId, paperId)"
            @import-request="handleImportRequest"
            @open-paper="(paper) => emit('open-paper', paper)"
          />
          <!-- 未分组的文献（R6-A/E2 拍板）：排根层，与根目录混排。 -->
          <li v-for="paper in rootPapers" :key="`root-p${paper.id}`">
            <TreePaperRow
              :paper="paper"
              :selected="paper.id === readingPaperId"
              :validate-rename="validatePaperTitle"
              @rename="(title) => handlePaperRename(paper, title)"
              @open-paper="(target) => emit('open-paper', target)"
            />
          </li>
        </ul>

        <p v-if="tree.length === 0 && rootPapers.length === 0" class="placeholder-hint tree-empty">
          还没有目录，点 + 新建
        </p>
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
  width: 260px;
  flex: 0 0 260px;
  min-height: 0;
  overflow: hidden;
  /* 三明治层次（v0.4 R1/T1）：左栏是操作面板，压深一档；画布（阅读器 / 首页）铺 --bg。 */
  background-color: var(--panel-bg);
  border-right: 1px solid var(--border);
  box-shadow: 10px 0 30px -14px var(--panel-glow);
}

/* 两枚一级入口并排一对（v0.4 R1/T2，owner 意见 1，原型 .twin-actions）：
   同宽同高同底色同圆角同图标风格，完全无差别；当前打开的视图对应按钮亮边框。 */
.twin-actions {
  display: flex;
  gap: 6px;
  padding: 12px 12px 6px;
}

.twin-btn {
  flex: 1 1 0;
  min-width: 0;
  height: 42px;
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  padding: 0;
  background: var(--surface-warm);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg);
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.04em;
  cursor: pointer;
  transition:
    background-color var(--motion-fast) var(--ease-standard),
    border-color var(--motion-fast) var(--ease-standard);
}

.twin-btn :deep(svg),
.twin-btn svg {
  width: 14px;
  height: 14px;
  color: var(--muted);
}

.twin-btn:hover {
  background: var(--surface-hover);
}

.twin-btn.is-active {
  border-color: var(--fg);
}

.twin-btn.is-active svg {
  color: var(--fg);
}

/* 头部 / 树 / 底部这一整段（R7/F2，owner 意见 2「设置怎么跑到上面去了」）：
   必须自己当弹性竖排、占满整栏——R6-A 树形改版把这条规则弄丢了，sidebar-main 退化成
   普通块，树一长就把底部设置/主题钮顶出视口（栏是 overflow: hidden，直接被裁掉）。
   恢复弹性竖排后树在 tree-body 里自己滚，设置/主题钉在栏底（C3 裁定的行为）。 */
.sidebar-main {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.app-logo {
  display: block;
  width: 28px;
  height: 28px;
  margin: 12px auto 2px;
}

.app-logo-rail {
  width: 22px;
  height: 22px;
  margin: 0;
}

.library-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding-top: 8px;
  padding-bottom: 10px;
  background-color: var(--panel-bg);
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

/* 树长了自己滚（R6-A/E2：文献也在树里，行数比只有目录时多）。 */
.tree-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow-y: auto;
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

/* 根层的未分组文献（R6-A/E2）：与根目录混排。 */
.tree-root > li {
  list-style: none;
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
</style>
