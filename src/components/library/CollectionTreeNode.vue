<script setup lang="ts">
/**
 * 目录树节点（R6-A/E2 起：目录与文献同层混排的展开列表，owner 意见 6）：目录行 = 展开箭头 +
 * 文件夹图标 + 名字 + 直属文献数，行内展开 / 收起，子目录在前、直属文献在后（TreePaperRow）；
 * 文献是叶子行。点目录行 = 原地展开 / 收起，并向上发 select——阅读时 App 那头不切范围（不动
 * 阅读器），不在阅读时照旧切中间列表的范围（R4 的语义）。新建子目录、重命名（内联输入）、
 * 删除（向上请求二次确认）、接收文献拖放（T3.3）都还在。
 *
 * 新建子目录的内联输入框（聚焦、回车确认、Esc / × 取消、失焦）在 InlineNameInput 里；
 * 重命名（v0.4.6 #5）是原位的 InlineRenameInput（同一行同一高度、不带叉号）。
 */
import { computed, ref } from "vue";
import type { PaperScope } from "../../api/collections";
import type { PaperRecord } from "../../api/library";
import AppIcon from "../common/AppIcon.vue";
import ContextMenu from "../common/ContextMenu.vue";
import InlineNameInput from "../common/InlineNameInput.vue";
import InlineRenameInput from "../common/InlineRenameInput.vue";
import TreePaperRow from "./TreePaperRow.vue";
import type { LibraryTreeNode } from "./tree";
import { showToast } from "../../toast";
import { fileDrag } from "../../fileDrop";

const props = withDefaults(
  defineProps<{
    node: LibraryTreeNode;
    /** 当前选中的范围（高亮） */
    selected: PaperScope;
    /** 正在读的这一篇（文献行高亮）。 */
    readingPaperId?: number | null;
    /** 重命名前的校验（v0.4.6 #5）：返回错误文案，空串 = 通过。由 LibrarySidebar 按整棵树查同名。 */
    validateRename?: (name: string, id: number) => string;
  }>(),
  { readingPaperId: null, validateRename: undefined },
);

const emit = defineEmits<{
  select: [scope: PaperScope];
  "create-child": [parentId: number, name: string];
  rename: [id: number, name: string];
  /** 树里的文献原位重命名（v0.4.6 #5）：向上发整条记录与新标题。 */
  "rename-paper": [paper: PaperRecord, title: string];
  "delete-request": [id: number];
  /** 有文献被拖放到本目录 */
  "drop-paper": [collectionId: number, paperId: number];
  /** 目录行的「导入文献到此目录」按钮 / 右键菜单（v0.4.7）。 */
  "import-request": [collectionId: number];
  /** 点了树里的一篇文献（R6-A/E2）：换文献。 */
  "open-paper": [paper: PaperRecord];
}>();

/** 本节点的内联输入状态：null=空闲，"create"=新建子目录，"rename"=重命名 */
const editing = ref<null | "create" | "rename">(null);
const draft = ref("");
/** 重命名校验失败的原因（空串 = 没错）：输入框红框 + toast。 */
const renameError = ref("");
/** 右键菜单（v0.4.6 #5）：记右键的视口坐标，null = 关着。 */
const contextMenu = ref<null | { x: number; y: number }>(null);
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
  if (editing.value !== null) {
    return;
  }
  editing.value = "create";
  draft.value = "";
}

function beginRename() {
  if (editing.value !== null) {
    return;
  }
  editing.value = "rename";
  draft.value = props.node.name;
  renameError.value = "";
}

/** 双击 / F2 / 右键「重命名」共用的入口（v0.4.6 #5）。 */
function openContextMenu(event: MouseEvent) {
  if (editing.value !== null) {
    return;
  }
  contextMenu.value = { x: event.clientX, y: event.clientY };
}

/** 右键菜单选了一项：导入向上发，重命名走原位输入。 */
function onContextMenuSelect(key: string) {
  if (key === "import") {
    emit("import-request", props.node.id);
    return;
  }
  if (key === "rename") {
    beginRename();
  }
}

/**
 * 提交重命名：校验不过时 toast，并按提交方式决定去留——回车 / Tab 留在输入框里改
 * （红框 + 名字还原成旧名），失焦直接关掉还原。校验通过且名字有改动才向上发。
 */
function commitRename(source: "enter" | "tab" | "blur") {
  if (editing.value !== "rename") {
    return;
  }
  const name = draft.value.trim();
  const error = props.validateRename?.(name, props.node.id) ?? "";
  if (error !== "") {
    showToast(error);
    if (source === "blur" || source === "tab") {
      editing.value = null;
      draft.value = "";
      renameError.value = "";
    } else {
      renameError.value = error;
      draft.value = props.node.name;
    }
    return;
  }
  editing.value = null;
  renameError.value = "";
  if (name !== props.node.name) {
    emit("rename", props.node.id, name);
  }
}

/** Esc 还原：输入框关掉，名字还是原来的。 */
function cancelRename() {
  editing.value = null;
  draft.value = "";
  renameError.value = "";
}

/** 新建子目录：回车有名字才建（Esc / × / 点外面取消）。 */
function commit() {
  const mode = editing.value;
  if (mode === null) {
    return;
  }
  const name = draft.value.trim();
  editing.value = null;
  if (mode === "create" && name !== "") {
    emit("create-child", props.node.id, name);
  }
}

/** Esc / × / 新建时点外面：输入框关掉，什么都不留（下次打开是空的）。 */
function cancel() {
  editing.value = null;
  draft.value = "";
  renameError.value = "";
}

function isSelected(): boolean {
  return props.selected.kind === "collection" && props.selected.id === props.node.id;
}

/** 点目录行：原地展开 / 收起（owner 意见 6），再向上发 select（要不要切范围由 App 定）。 */
function onRowClick() {
  if (editing.value !== null) {
    return;
  }
  expanded.value = !expanded.value;
  emit("select", { kind: "collection", id: props.node.id });
}

/** F2（行上有焦点时）开始重命名；正在编辑时让输入框自己处理按键。 */
function onRowKeydown(event: KeyboardEvent) {
  if (event.key === "F2" && editing.value === null) {
    event.preventDefault();
    beginRename();
  }
}
</script>

<template>
  <li class="tree-node" :class="{ 'is-open': expanded && hasContent }">
    <div
      class="node-row"
      :class="{
        selected: isSelected(),
        'drop-hover': dropHover || fileDrag.collectionId === node.id,
      }"
      :data-testid="`collection-node-${node.id}`"
      :data-collection-id="node.id"
      tabindex="0"
      @click="onRowClick"
      @dblclick.prevent="beginRename"
      @keydown="onRowKeydown"
      @contextmenu.prevent="openContextMenu"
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
      <!-- 原位重命名（v0.4.6 #5）：名字那一块换成输入框，同一行同一高度，没有叉号。 -->
      <InlineRenameInput
        v-if="editing === 'rename'"
        v-model="draft"
        class="node-name"
        :test-id="`collection-rename-input-${node.id}`"
        :aria-label="`目录名：${node.name}`"
        :invalid="renameError"
        @commit="commitRename"
        @cancel="cancelRename"
      />
      <span v-else class="node-name" :title="node.name">{{ node.name }}</span>
      <span
        v-if="editing !== 'rename'"
        class="node-count mono"
        :data-testid="`collection-count-${node.id}`"
        >{{ node.papers.length }}</span
      >
      <span v-if="editing !== 'rename'" class="node-actions" @click.stop>
        <button
          type="button"
          class="icon-btn import-action"
          :data-testid="`collection-import-${node.id}`"
          title="导入文献到此目录"
          aria-label="导入文献到此目录"
          @click="emit('import-request', node.id)"
        >
          <AppIcon name="upload" :size="13" />
        </button>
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

    <!-- 右键「重命名」（v0.4.6 #5）：固定定位，点外面 / Esc 收起。 -->
    <ContextMenu
      :open="contextMenu !== null"
      :x="contextMenu?.x ?? 0"
      :y="contextMenu?.y ?? 0"
      :items="[
        {
          key: 'import',
          label: '导入文献到此目录…',
          title: '选择 PDF 导入到这个目录',
        },
        { key: 'rename', label: '重命名', title: '原位改这个名字' },
      ]"
      :test-id="`collection-menu-${node.id}`"
      @select="onContextMenuSelect"
      @close="contextMenu = null"
    />

    <InlineNameInput
      v-if="editing === 'create'"
      v-model="draft"
      class="node-edit"
      :test-id="`collection-input-${node.id}`"
      placeholder="新目录名"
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
          :validate-rename="validateRename"
          @select="(scope) => emit('select', scope)"
          @create-child="(parentId, name) => emit('create-child', parentId, name)"
          @rename="(id, name) => emit('rename', id, name)"
          @rename-paper="(paper, title) => emit('rename-paper', paper, title)"
          @delete-request="(id) => emit('delete-request', id)"
          @drop-paper="(collectionId, paperId) => emit('drop-paper', collectionId, paperId)"
          @import-request="(collectionId) => emit('import-request', collectionId)"
          @open-paper="(paper) => emit('open-paper', paper)"
        />
      </ul>
      <ul v-if="node.papers.length > 0" class="tree-papers">
        <li v-for="paper in node.papers" :key="paper.id">
          <TreePaperRow
            :paper="paper"
            :selected="paper.id === readingPaperId"
            :validate-rename="validateRename"
            @rename="(title) => emit('rename-paper', paper, title)"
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
  /* 与原位输入框的 18px 对齐（v0.4.6 #5）：编辑前后行高一致。 */
  line-height: 18px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 键盘焦点（F2 重命名要先把焦点放到行上）：细边框，不改变布局。 */
.node-row:focus-visible {
  outline: 1px solid var(--border-strong);
  outline-offset: -1px;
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
}

/* 钮本身可点；容器（含左侧渐变垫层）不拦行点击——否则行中心的点击会落在垫层上，
   目录行选不中（v0.4.7 加了第 4 枚 28px 导入钮后垫层更宽，实测挡住了行中心）。 */
.node-row:hover .node-actions .icon-btn,
.node-row.selected .node-actions .icon-btn,
.node-row:focus-within .node-actions .icon-btn {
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

/* 目录行的「导入文献到此目录」：28×28（v0.4.7），与右键菜单同一入口。 */
.node-actions .import-action {
  width: 28px;
  height: 28px;
  color: var(--fg-2);
}

.node-actions .import-action:hover {
  color: var(--fg);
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
