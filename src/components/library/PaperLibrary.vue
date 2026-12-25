<script setup lang="ts">
/**
 * 中央区内容：导入 PDF（按钮 + 拖拽）与文献列表（T3.2：范围过滤、列排序、删除）。
 * M3 此区域换成 PDF 阅读器，列表届时挪到独立视图。
 */
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import ConfirmDialog from "../common/ConfirmDialog.vue";
import ActionMenu, { type ActionMenuItem } from "../common/ActionMenu.vue";
import PaperEditDialog from "./PaperEditDialog.vue";
import type { PaperScope } from "../../api/collections";
import { refinePaperTitle } from "../../reader/title-refine";
import { formatStoredTimeAsLocal } from "../../time";
import {
  type ImportOutcome,
  type PaperRecord,
  type PaperUpdateInput,
  deletePaper,
  filterPdfPaths,
  importPdfs,
  listPapers,
  pickPdfFiles,
  updatePaper,
} from "../../api/library";

const props = withDefaults(
  defineProps<{
    /** 列表范围（全部/某目录/未分组），由左栏目录树驱动 */
    scope?: PaperScope;
  }>(),
  { scope: () => ({ kind: "all" }) as PaperScope },
);

const papers = ref<PaperRecord[]>([]);
const busy = ref(false);
/** 每次导入的逐文件结果提示 */
const notices = ref<{ kind: "ok" | "warn" | "error"; text: string }[]>([]);
/** 系统级文件拖拽悬停（显示覆盖层） */
const dragOver = ref(false);
/** 正在编辑的文献（null = 编辑框关闭） */
const editing = ref<PaperRecord | null>(null);
/** 待删除的文献（null = 确认框关闭） */
const deleting = ref<PaperRecord | null>(null);

const emit = defineEmits<{
  /** 点击行：打开阅读；options.translate = 进阅读器就直接开始整篇翻译（行尾菜单的「全文翻译」） */
  open: [paper: PaperRecord, options?: { translate?: boolean }];
}>();

/** 行尾「…」菜单里的操作。 */
const ROW_MENU_ITEMS: ActionMenuItem[] = [
  {
    key: "translate",
    label: "全文翻译",
    title: "在阅读器里打开，左边 PDF、右边逐段译文，并直接开始整篇翻译",
  },
  { key: "open", label: "打开", title: "在阅读器里打开" },
];

function onRowMenu(paper: PaperRecord, key: string) {
  emit("open", paper, key === "translate" ? { translate: true } : undefined);
}

/** 排序状态：null = 默认（添加时间倒序） */
const sortKey = ref<SortKey>(null);
const sortDir = ref<"asc" | "desc">("asc");

type SortKey = "title" | "authors" | "year" | "progress" | "createdAt" | null;

const hasPapers = computed(() => papers.value.length > 0);

/** 检索框：标题/作者/年份模糊匹配（大小写不敏感），清空恢复全量。 */
const searchQuery = ref("");

const filteredPapers = computed(() => {
  const query = searchQuery.value.trim().toLowerCase();
  if (query === "") {
    return papers.value;
  }
  return papers.value.filter(
    (p) =>
      p.title.toLowerCase().includes(query) ||
      p.authors.toLowerCase().includes(query) ||
      (p.year !== null && String(p.year).includes(query)),
  );
});

/** 是否有检索词（控制匹配数与无匹配提示的显示）。 */
const isSearching = computed(() => searchQuery.value.trim() !== "");

/** 过滤后无结果（但库里有文献）。 */
const noMatch = computed(() => hasPapers.value && filteredPapers.value.length === 0);

/** 排序后的列表（先过滤后排序；Array.prototype.sort 是稳定排序，同键保持原相对顺序）。 */
const sortedPapers = computed(() => {
  if (sortKey.value === null) {
    return filteredPapers.value;
  }
  const key = sortKey.value;
  const dir = sortDir.value === "asc" ? 1 : -1;
  return [...filteredPapers.value].sort((a, b) => {
    const va = sortValue(a, key);
    const vb = sortValue(b, key);
    if (va === vb) {
      return 0;
    }
    if (va === null) {
      return 1; // 空值恒排后面，与方向无关
    }
    if (vb === null) {
      return -1;
    }
    return va < vb ? -dir : dir;
  });
});

function sortValue(paper: PaperRecord, key: Exclude<SortKey, null>): string | number | null {
  switch (key) {
    case "title":
      return paper.title.trim() === "" ? null : paper.title.toLowerCase();
    case "authors":
      return paper.authors.trim() === "" ? null : paper.authors.toLowerCase();
    case "year":
      return paper.year;
    case "progress":
      return paper.progressPercent;
    case "createdAt":
      return paper.createdAt;
  }
}

function toggleSort(key: Exclude<SortKey, null>) {
  if (sortKey.value === key) {
    sortDir.value = sortDir.value === "asc" ? "desc" : "asc";
  } else {
    sortKey.value = key;
    sortDir.value = key === "createdAt" ? "desc" : "asc";
  }
}

function sortIndicator(key: Exclude<SortKey, null>): string {
  if (sortKey.value !== key) {
    return "";
  }
  return sortDir.value === "asc" ? "▲" : "▼";
}

/** 范围切换时重新拉列表。 */
watch(
  () => props.scope,
  () => void refresh(),
  { deep: true },
);

let unlistenDrag: (() => void) | null = null;

onMounted(async () => {
  await refresh();
  // Tauri webview 的系统文件拖拽事件（jsdom/测试环境没有，静默跳过）。
  try {
    const { getCurrentWebview } = await import("@tauri-apps/api/webview");
    unlistenDrag = await getCurrentWebview().onDragDropEvent((event) => {
      if (event.payload.type === "enter" || event.payload.type === "over") {
        dragOver.value = true;
      } else if (event.payload.type === "leave") {
        dragOver.value = false;
      } else if (event.payload.type === "drop") {
        dragOver.value = false;
        void importDropped(event.payload.paths);
      }
    });
  } catch {
    // 非 Tauri 环境（如单元测试）没有 webview 事件。
  }
});

onUnmounted(() => {
  unlistenDrag?.();
});

/** 暴露给父组件：目录树变化后强制刷新列表。 */
defineExpose({ refresh });

async function refresh() {
  try {
    papers.value = await listPapers(props.scope);
  } catch (e) {
    notices.value = [{ kind: "error", text: `加载文献列表失败：${String(e)}` }];
  }
}

function describeOutcome(outcome: ImportOutcome): { kind: "ok" | "warn" | "error"; text: string } {
  switch (outcome.status) {
    case "added":
      return { kind: "ok", text: "导入成功" };
    case "duplicate":
      return { kind: "warn", text: "文件已存在，已跳过" };
    case "failed":
      return { kind: "error", text: `导入失败：${outcome.message}` };
  }
}

/** 导入落点：当前选中的目录；全部文献 / 未分组（及日后的智能视图）时是 null = 未分组。 */
const importTargetCollectionId = computed<number | null>(() =>
  props.scope.kind === "collection" ? props.scope.id : null,
);

async function runImport(paths: string[]) {
  const pdfs = filterPdfPaths(paths);
  if (pdfs.length === 0) {
    notices.value = [{ kind: "warn", text: "请选择 PDF 文件" }];
    return;
  }
  busy.value = true;
  try {
    const outcomes = await importPdfs(pdfs, importTargetCollectionId.value);
    notices.value = outcomes.map(describeOutcome);
    await refresh();
    // 字号线索的标题修正（开关式增强，后台跑不阻塞导入完成）。
    void refineTitlesAfterImport(outcomes);
  } catch (e) {
    notices.value = [{ kind: "error", text: `导入失败：${String(e)}` }];
  } finally {
    busy.value = false;
  }
}

/** 对刚导入的文献按首页字号修正截断标题；有修改才再刷一次列表。 */
async function refineTitlesAfterImport(outcomes: ImportOutcome[]) {
  const addedIds = new Set(
    outcomes.filter((o) => o.status === "added").map((o) => (o as { paperId: number }).paperId),
  );
  if (addedIds.size === 0) {
    return;
  }
  let changed = false;
  for (const paper of papers.value) {
    if (addedIds.has(paper.id)) {
      changed = (await refinePaperTitle(paper)) || changed;
    }
  }
  if (changed) {
    await refresh();
  }
}

async function importViaDialog() {
  const paths = await pickPdfFiles();
  if (paths && paths.length > 0) {
    await runImport(paths);
  }
}

async function importDropped(paths: string[]) {
  await runImport(paths);
}

async function saveEdit(input: PaperUpdateInput) {
  if (!editing.value) {
    return;
  }
  try {
    await updatePaper(editing.value.id, input);
    editing.value = null;
    await refresh();
  } catch (e) {
    notices.value = [{ kind: "error", text: `保存失败：${String(e)}` }];
  }
}

async function confirmDelete() {
  if (!deleting.value) {
    return;
  }
  const target = deleting.value;
  try {
    await deletePaper(target.id);
    deleting.value = null;
    await refresh();
  } catch (e) {
    notices.value = [{ kind: "error", text: `删除失败：${String(e)}` }];
    deleting.value = null;
  }
}

function progressText(paper: PaperRecord): string {
  return paper.progressPercent === null ? "—" : `${paper.progressPercent}%`;
}

/** 与目录树节点约定的拖拽数据类型 */
const PAPER_DRAG_TYPE = "application/x-paper-id";

function onRowDragStart(paperId: number, event: DragEvent) {
  event.dataTransfer?.setData(PAPER_DRAG_TYPE, String(paperId));
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "move";
  }
}
</script>

<template>
  <section class="paper-library">
    <header class="import-bar">
      <button
        type="button"
        class="import-btn"
        data-testid="import-button"
        :disabled="busy"
        @click="importViaDialog"
      >
        {{ busy ? "导入中…" : "导入 PDF" }}
      </button>
      <span class="import-hint">或把 PDF 拖进窗口</span>
      <div class="search-box">
        <input
          v-model="searchQuery"
          type="search"
          class="search-input"
          data-testid="search-input"
          placeholder="检索：标题 / 作者 / 年份"
        />
        <span v-if="isSearching" class="search-count" data-testid="search-count">
          {{ filteredPapers.length }} / {{ papers.length }} 篇
        </span>
      </div>
    </header>

    <div v-if="notices.length > 0" class="notices" data-testid="import-notices">
      <p
        v-for="(notice, i) in notices"
        :key="i"
        :class="['notice', notice.kind]"
        data-testid="import-notice"
      >
        {{ notice.text }}
      </p>
      <button type="button" class="dismiss" @click="notices = []">清除</button>
    </div>

    <div v-if="!hasPapers" class="empty-state" data-testid="library-empty">
      <p>还没有文献。点击「导入 PDF」或直接把文件拖进窗口。</p>
    </div>

    <div v-else-if="noMatch" class="empty-state" data-testid="no-match">
      <p>没有匹配「{{ searchQuery.trim() }}」的文献。</p>
    </div>

    <table v-else-if="!noMatch" class="paper-table" data-testid="paper-table">
      <thead>
        <tr>
          <th class="sortable" data-testid="sort-title" @click="toggleSort('title')">
            标题 <span>{{ sortIndicator("title") }}</span>
          </th>
          <th class="sortable" data-testid="sort-authors" @click="toggleSort('authors')">
            作者 <span>{{ sortIndicator("authors") }}</span>
          </th>
          <th class="sortable col-year" data-testid="sort-year" @click="toggleSort('year')">
            年份 <span>{{ sortIndicator("year") }}</span>
          </th>
          <th
            class="sortable col-progress"
            data-testid="sort-progress"
            @click="toggleSort('progress')"
          >
            进度 <span>{{ sortIndicator("progress") }}</span>
          </th>
          <th class="sortable col-date" data-testid="sort-created" @click="toggleSort('createdAt')">
            添加时间 <span>{{ sortIndicator("createdAt") }}</span>
          </th>
          <th class="col-action"></th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="paper in sortedPapers"
          :key="paper.id"
          :data-testid="`paper-row-${paper.id}`"
          draggable="true"
          :data-paper-id="paper.id"
          class="clickable-row"
          @click="emit('open', paper)"
          @dragstart="onRowDragStart(paper.id, $event)"
        >
          <td class="col-title">
            {{ paper.title.trim() !== "" ? paper.title : "（未命名）" }}
          </td>
          <td>{{ paper.authors }}</td>
          <td class="col-year">{{ paper.year ?? "—" }}</td>
          <td class="col-progress">{{ progressText(paper) }}</td>
          <td class="col-date">{{ formatStoredTimeAsLocal(paper.createdAt) }}</td>
          <td class="col-action">
            <button
              type="button"
              class="edit-btn"
              :data-testid="`edit-button-${paper.id}`"
              @click.stop="editing = paper"
            >
              编辑
            </button>
            <button
              type="button"
              class="edit-btn delete"
              :data-testid="`delete-button-${paper.id}`"
              @click.stop="deleting = paper"
            >
              删除
            </button>
            <ActionMenu
              class="row-menu"
              :items="ROW_MENU_ITEMS"
              :test-id="`row-menu-${paper.id}`"
              @select="onRowMenu(paper, $event)"
            />
          </td>
        </tr>
      </tbody>
    </table>

    <PaperEditDialog :paper="editing" @close="editing = null" @save="saveEdit" />

    <ConfirmDialog
      :open="deleting !== null"
      title="删除文献"
      :message="
        deleting !== null
          ? `确定删除「${deleting.title.trim() !== '' ? deleting.title : '（未命名）'}」吗？\n将同时删除库内 PDF 文件与全部备注，不可恢复。`
          : ''
      "
      confirm-text="删除"
      danger
      @confirm="confirmDelete"
      @cancel="deleting = null"
    />

    <div v-if="dragOver" class="drop-overlay" data-testid="drop-overlay">
      <p>松开导入 PDF</p>
    </div>
  </section>
</template>

<style scoped>
.paper-library {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  padding: 12px 16px;
  gap: 12px;
  overflow: auto;
}

.import-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 0 0 auto;
}

.import-btn {
  border: 1px solid var(--color-border);
  background-color: var(--color-accent);
  color: #fff;
  border-radius: 6px;
  padding: 6px 14px;
  font-size: 13px;
  cursor: pointer;
}

.import-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.import-hint {
  color: var(--color-text-secondary);
  font-size: 12px;
}

.search-box {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 8px;
}

.search-input {
  width: 220px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  padding: 5px 10px;
  font-size: 13px;
  font-family: inherit;
  color: var(--color-text);
  background-color: var(--color-surface);
}

.search-input:focus {
  outline: 1px solid var(--color-accent);
}

.search-count {
  color: var(--color-text-secondary);
  font-size: 12px;
  white-space: nowrap;
}

.notices {
  display: flex;
  flex-direction: column;
  gap: 4px;
  align-items: flex-start;
}

.notice {
  margin: 0;
  padding: 4px 10px;
  border-radius: 4px;
  font-size: 12px;
}

.notice.ok {
  background: color-mix(in srgb, #34c77b 15%, transparent);
  color: #1d7a4c;
}

.notice.warn {
  background: color-mix(in srgb, #e8a13c 18%, transparent);
  color: #96621a;
}

.notice.error {
  background: color-mix(in srgb, #e05252 15%, transparent);
  color: #a53434;
}

.dismiss {
  border: none;
  background: transparent;
  color: var(--color-text-secondary);
  font-size: 12px;
  cursor: pointer;
  padding: 2px 4px;
}

.empty-state {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--color-text-secondary);
}

.paper-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

.paper-table th,
.paper-table td {
  text-align: left;
  padding: 8px 10px;
  border-bottom: 1px solid var(--color-border);
}

.paper-table th {
  font-weight: 600;
  color: var(--color-text-secondary);
  font-size: 12px;
}

.paper-table tbody tr:hover {
  background-color: var(--color-surface-hover);
}

.clickable-row {
  cursor: pointer;
}

.col-title {
  max-width: 0;
  width: 45%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.col-year,
.col-date {
  white-space: nowrap;
}

.col-progress {
  white-space: nowrap;
}

.sortable {
  cursor: pointer;
  user-select: none;
}

.sortable:hover {
  color: var(--color-text);
}

.col-action {
  width: 1%;
  white-space: nowrap;
}

.col-action .edit-btn + .edit-btn,
.col-action .row-menu {
  margin-left: 4px;
  vertical-align: middle;
}

.edit-btn.delete {
  color: #d04545;
}

.edit-btn {
  border: 1px solid var(--color-border);
  background: transparent;
  color: var(--color-text-secondary);
  border-radius: 4px;
  padding: 2px 8px;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}

.edit-btn:hover {
  color: var(--color-text);
  background-color: var(--color-surface-hover);
}

.drop-overlay {
  position: absolute;
  inset: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 2px dashed var(--color-accent);
  border-radius: 10px;
  background: color-mix(in srgb, var(--color-accent) 8%, transparent);
  color: var(--color-accent);
  font-size: 16px;
  pointer-events: none;
}

@media (prefers-color-scheme: dark) {
  .notice.ok {
    color: #6fd7a1;
  }

  .notice.warn {
    color: #ecb96b;
  }

  .notice.error {
    color: #ef8b8b;
  }
}
</style>
