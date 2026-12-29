<script setup lang="ts">
/**
 * 中央区内容：导入 PDF（按钮 + 拖拽）与文献列表（T3.2：范围过滤、列排序、删除）。
 * M3 此区域换成 PDF 阅读器，列表届时挪到独立视图。
 */
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import ConfirmDialog from "../common/ConfirmDialog.vue";
import ActionMenu, { type ActionMenuItem } from "../common/ActionMenu.vue";
import AppIcon from "../common/AppIcon.vue";
import PaperEditDialog from "./PaperEditDialog.vue";
import type { PaperScope } from "../../api/collections";
import { listCollections } from "../../api/collections";
import { refinePaperTitle } from "../../reader/title-refine";
import { pageCache } from "../../reader/backfill";
import { formatStoredTimeAsLocal } from "../../time";
import {
  type ImportOutcome,
  type PaperRecord,
  type PaperUpdateInput,
  deletePaper,
  filterPdfPaths,
  importPdfs,
  listPapers,
  papersMissingPageTexts,
  pickPdfFiles,
  updatePaper,
} from "../../api/library";
import { ftsSearch, type SearchHit } from "../../api/search";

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
  /** 列表里的文献有增删（R6-A/E2）：左栏的混排树里有文献行，App 据此刷新左栏。 */
  changed: [];
}>();

/** 行尾「…」菜单里的操作（三期 R4/T1 起并入编辑 / 删除，原型 02 页的行操作形态）。 */
const ROW_MENU_ITEMS: ActionMenuItem[] = [
  {
    key: "translate",
    label: "全文翻译",
    title: "在阅读器里打开（排版保真视图），并直接开始整篇翻译",
  },
  { key: "open", label: "打开", title: "在阅读器里打开" },
  { key: "edit", label: "编辑", title: "编辑标题 / 作者 / 年份等元数据" },
  { key: "delete", label: "删除", title: "删除这篇文献（连 PDF 与备注）" },
];

function onRowMenu(paper: PaperRecord, key: string) {
  if (key === "edit") {
    editing.value = paper;
    return;
  }
  if (key === "delete") {
    deleting.value = paper;
    return;
  }
  emit("open", paper, key === "translate" ? { translate: true } : undefined);
}

/** 排序状态：null = 默认（添加时间倒序） */
const sortKey = ref<SortKey>(null);
const sortDir = ref<"asc" | "desc">("asc");

type SortKey = "title" | "authors" | "year" | "progress" | "createdAt" | null;

const hasPapers = computed(() => papers.value.length > 0);

/**
 * 检索框（二期 E0 起走全文检索）：标题 / 作者 / 期刊 / 备注 / 笔记经 `fts_search`
 * （中英文都行），正文页不在索引里、由工具桥的 search_library 另行扫描；年份和
 * 单个汉字（bigram 切不出来）保留本地匹配兜底。FTS 不可用（浏览器调试、桥缺命令）
 * 时整条退回本地的标题 / 作者 / 年份过滤。
 */
const searchQuery = ref("");

/** 检索输入的防抖（毫秒）：停稳了才去查 FTS，本地过滤照旧即时生效。 */
const SEARCH_DEBOUNCE_MS = 250;

/** 当前检索词的 FTS 命中文献 id（null = 还没结果或不可用，只剩本地过滤）。 */
const ftsIds = ref<Set<number> | null>(null);
/** 检索不可用（invoke 失败）后不再反复试，直到检索词清空。 */
let ftsBroken = false;
/** 每篇文献要高亮的词（来自 FTS 片段里「」包着的匹配词）。 */
const highlightWords = ref<Map<number, string[]>>(new Map());
/** 防抖句柄；组件卸载时清掉。 */
let searchDebounce: ReturnType<typeof setTimeout> | null = null;

function localMatch(paper: PaperRecord, query: string): boolean {
  return (
    paper.title.toLowerCase().includes(query) ||
    paper.authors.toLowerCase().includes(query) ||
    (paper.year !== null && String(paper.year).includes(query))
  );
}

const filteredPapers = computed(() => {
  const query = searchQuery.value.trim().toLowerCase();
  if (query === "") {
    return papers.value;
  }
  const ids = ftsIds.value;
  return papers.value.filter((paper) => localMatch(paper, query) || (ids?.has(paper.id) ?? false));
});

/** 是否有检索词（控制匹配数与无匹配提示的显示）。 */
const isSearching = computed(() => searchQuery.value.trim() !== "");

/** 过滤后无结果（但库里有文献）。 */
const noMatch = computed(() => hasPapers.value && filteredPapers.value.length === 0);

/** FTS 片段里「」包着的词 → 这篇文献的高亮词表（去重、保序）。 */
function wordsOfHit(hit: SearchHit, into: Map<number, string[]>): void {
  const words = into.get(hit.paperId) ?? [];
  for (const word of hit.snippet.matchAll(/「([^」]{1,60})」/g)) {
    if (!words.includes(word[1])) {
      words.push(word[1]);
    }
  }
  into.set(hit.paperId, words);
}

watch(searchQuery, (query) => {
  if (searchDebounce !== null) {
    clearTimeout(searchDebounce);
  }
  const trimmed = query.trim();
  if (trimmed === "") {
    ftsIds.value = null;
    highlightWords.value = new Map();
    ftsBroken = false;
    return;
  }
  if (ftsBroken) {
    return;
  }
  searchDebounce = setTimeout(() => {
    searchDebounce = null;
    void Promise.resolve()
      .then(() => ftsSearch(trimmed, 50))
      .then((hits) => {
        // 检索词已经变了：这批结果作废（下一轮防抖会重查）。
        if (searchQuery.value.trim() !== trimmed) {
          return;
        }
        const ids = new Set<number>();
        const words = new Map<number, string[]>();
        for (const hit of hits) {
          ids.add(hit.paperId);
          wordsOfHit(hit, words);
        }
        ftsIds.value = ids;
        highlightWords.value = words;
      })
      .catch(() => {
        // 不在 Tauri 环境里（测试 / 浏览器调试）或命令失败：退回本地过滤。
        ftsBroken = true;
        ftsIds.value = null;
        highlightWords.value = new Map();
      });
  }, SEARCH_DEBOUNCE_MS);
});

onUnmounted(() => {
  if (searchDebounce !== null) {
    clearTimeout(searchDebounce);
  }
});

/** 把一段文本按高亮词切开（大小写不敏感；没词就整段一段）。 */
function segments(text: string, paperId: number): Array<{ text: string; hit: boolean }> {
  const words = highlightWords.value.get(paperId) ?? [];
  const meaningful = words.filter((word) => word.trim() !== "");
  if (meaningful.length === 0 || text === "") {
    return [{ text, hit: false }];
  }
  const pattern = new RegExp(
    meaningful.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
    "gi",
  );
  const out: Array<{ text: string; hit: boolean }> = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > last) {
      out.push({ text: text.slice(last, index), hit: false });
    }
    out.push({ text: match[0], hit: true });
    last = index + match[0].length;
  }
  if (last < text.length) {
    out.push({ text: text.slice(last), hit: false });
  }
  return out.length === 0 ? [{ text, hit: false }] : out;
}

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
  void loadCollectionNames();
  void loadMissingPageTexts();
}

/**
 * 页缓存状态点（v0.4 R1/T4，原型 page-2）：没有页面文字的 = 灰「未开始」；
 * 补齐 worker 正在抽的那篇 = 黄「补齐中」；最近一次失败里点了名的 = 红「失败」；
 * 其余 = 绿「已缓存」。缺页清单随列表一起重读。
 */
const missingPageTextIds = ref<Set<number>>(new Set());

async function loadMissingPageTexts() {
  try {
    missingPageTextIds.value = new Set(
      (await papersMissingPageTexts(500)).map((paper) => paper.id),
    );
  } catch {
    // 不在应用里跑（测试 / 浏览器调试）：当作全部已缓存，不画灰点。
    missingPageTextIds.value = new Set();
  }
}

function cacheDotOf(paper: PaperRecord): { cls: string; label: string } {
  if (pageCache.currentTitle !== "" && pageCache.currentTitle === paper.title) {
    return { cls: "dot-yellow", label: "补齐中" };
  }
  if (pageCache.error !== "" && pageCache.error.includes(paper.title)) {
    return { cls: "dot-red", label: "失败" };
  }
  if (missingPageTextIds.value.has(paper.id)) {
    return { cls: "dot-grey", label: "未开始" };
  }
  return { cls: "dot-green", label: "已缓存" };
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
    emit("changed");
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
    emit("changed");
  } catch (e) {
    notices.value = [{ kind: "error", text: `删除失败：${String(e)}` }];
    deleting.value = null;
  }
}

function progressText(paper: PaperRecord): string {
  return paper.progressPercent === null ? "—" : `${paper.progressPercent}%`;
}

// ---------- 原型 02 页的列表形态（三期 R4/T1）：目录标签 + 行副标题 ----------

/** 目录 id → 名称（标签列用；读不到时退回「未分组」样式，不影响列表本身）。 */
const collectionNames = ref<Map<number, string>>(new Map());

async function loadCollectionNames() {
  try {
    const collections = await listCollections();
    collectionNames.value = new Map(collections.map((c) => [c.id, c.name]));
  } catch {
    // 浏览器调试 / 命令不可用：标签列退回「未分组」占位。
  }
}

function collectionTag(paper: PaperRecord): string {
  if (paper.collectionId === null || paper.collectionId === undefined) {
    return "未分组";
  }
  return collectionNames.value.get(paper.collectionId) ?? "未分组";
}

/** 标题下的小字（原型：PDF · 9 页 · 2.4 MB；这里拿得到的只有页数）。 */
function paperSub(paper: PaperRecord): string {
  const pages = paper.totalPages === null ? "" : ` · ${paper.totalPages} 页`;
  return `PDF${pages}`;
}

/** 列表头的大标题跟着左栏选中的范围走。 */
const scopeTitle = computed(() => {
  if (props.scope.kind === "unassigned") {
    return "未分组";
  }
  if (props.scope.kind === "collection") {
    return collectionNames.value.get(props.scope.id) ?? "目录";
  }
  return "全部文献";
});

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
    <header class="lib-head">
      <div class="lib-title-row">
        <p class="eyebrow">Library</p>
        <h2>
          {{ scopeTitle }}
          <span class="mono lib-count" data-testid="lib-count">{{
            String(papers.length).padStart(2, "0")
          }}</span>
        </h2>
      </div>
      <div class="lib-searchbar">
        <div class="searchbox">
          <AppIcon name="search" />
          <input
            v-model="searchQuery"
            type="search"
            class="search-input"
            data-testid="search-input"
            placeholder="检索：标题 / 作者 / 期刊 / 备注 / 笔记"
          />
          <span v-if="isSearching" class="search-count mono" data-testid="search-count">
            {{ filteredPapers.length }} / {{ papers.length }} 篇
          </span>
        </div>
        <button
          type="button"
          class="btn btn-primary import-btn"
          data-testid="import-button"
          :disabled="busy"
          @click="importViaDialog"
        >
          <AppIcon name="upload" />
          {{ busy ? "导入中…" : "导入文献" }}
        </button>
      </div>
    </header>

    <div class="dropzone" data-testid="import-dropzone">
      将 PDF 拖入此处导入，或点击右上角「导入文献」选择文件
    </div>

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

    <div v-else-if="noMatch" class="lib-empty" data-testid="no-match">
      <span>没有找到与「{{ searchQuery.trim() }}」相关的文献</span>
    </div>

    <div v-else class="list-scroll">
      <div class="lib-headrow" data-testid="paper-table">
        <button
          type="button"
          class="sortable"
          data-testid="sort-title"
          @click="toggleSort('title')"
        >
          标题 <span class="mono">{{ sortIndicator("title") }}</span>
        </button>
        <button
          type="button"
          class="sortable"
          data-testid="sort-authors"
          @click="toggleSort('authors')"
        >
          作者 <span class="mono">{{ sortIndicator("authors") }}</span>
        </button>
        <span class="col-tags-label">标签</span>
        <button
          type="button"
          class="sortable col-year"
          data-testid="sort-year"
          @click="toggleSort('year')"
        >
          年份 <span class="mono">{{ sortIndicator("year") }}</span>
        </button>
        <button
          type="button"
          class="sortable col-progress"
          data-testid="sort-progress"
          @click="toggleSort('progress')"
        >
          进度 <span class="mono">{{ sortIndicator("progress") }}</span>
        </button>
        <button
          type="button"
          class="sortable col-date"
          data-testid="sort-created"
          @click="toggleSort('createdAt')"
        >
          添加时间 <span class="mono">{{ sortIndicator("createdAt") }}</span>
        </button>
        <span></span>
      </div>
      <div
        v-for="paper in sortedPapers"
        :key="paper.id"
        :data-testid="`paper-row-${paper.id}`"
        draggable="true"
        :data-paper-id="paper.id"
        class="lib-row clickable-row"
        @click="emit('open', paper)"
        @dragstart="onRowDragStart(paper.id, $event)"
      >
        <div class="cell-title">
          <!-- 页缓存状态点（v0.4 R1/T4，原型 page-2 的 cell-title 圆点）：
               绿=已缓存、黄=补齐中、红=失败、灰=未开始；悬停写明。 -->
          <span
            class="dot"
            :class="cacheDotOf(paper).cls"
            role="img"
            :aria-label="`页缓存：${cacheDotOf(paper).label}`"
            :title="`页缓存：${cacheDotOf(paper).label}`"
            :data-testid="`cache-dot-${paper.id}`"
          ></span>
          <span class="lib-title" :title="paper.title">
            <template v-if="paper.title.trim() !== ''">
              <template v-for="(segment, i) in segments(paper.title, paper.id)" :key="i"
                ><mark v-if="segment.hit" data-testid="search-highlight">{{ segment.text }}</mark
                ><template v-else>{{ segment.text }}</template></template
              >
            </template>
            <template v-else>（未命名）</template>
          </span>
          <span class="cell-sub mono">{{ paperSub(paper) }}</span>
        </div>
        <!-- 作者列单行截断（三期 R0/F1）：完整作者名放 title，悬停可见。 -->
        <div class="col-authors cell-authors" :title="paper.authors">
          <template v-for="(segment, i) in segments(paper.authors, paper.id)" :key="i"
            ><mark v-if="segment.hit" data-testid="search-highlight">{{ segment.text }}</mark
            ><template v-else>{{ segment.text }}</template></template
          >
        </div>
        <div class="cell-tags">
          <span class="tag" :title="collectionTag(paper)">{{ collectionTag(paper) }}</span>
        </div>
        <div class="cell-year mono">{{ paper.year ?? "—" }}</div>
        <div class="cell-progress mono">{{ progressText(paper) }}</div>
        <div class="cell-time mono">{{ formatStoredTimeAsLocal(paper.createdAt) }}</div>
        <div class="cell-ops">
          <ActionMenu
            class="row-menu"
            :items="ROW_MENU_ITEMS"
            :test-id="`row-menu-${paper.id}`"
            @select="onRowMenu(paper, $event)"
          />
        </div>
      </div>
    </div>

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
/* 原型 02 页「文献库列表」的形态（三期 R4/T1）。 */
.paper-library {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  /* 列表区自己有多宽，决定下面表格摆几列（见文末的 @container）。 */
  container: library / inline-size;
}

.lib-head {
  flex: none;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
  padding: 18px 20px 14px;
}

.lib-title-row h2 {
  font-size: 20px;
  font-weight: 400;
  color: var(--fg);
  margin-top: 6px;
}

.lib-count {
  font-size: 12px;
  color: var(--muted);
  margin-left: 8px;
}

.lib-searchbar {
  display: flex;
  align-items: center;
  gap: 10px;
}

.searchbox {
  position: relative;
  display: flex;
  align-items: center;
}

.searchbox .od-icon {
  position: absolute;
  left: 9px;
  color: var(--muted);
  pointer-events: none;
}

.search-input {
  padding-left: 30px;
  width: 300px;
}

.search-count {
  position: absolute;
  right: 10px;
  font-size: 11px;
  color: var(--muted);
  pointer-events: none;
}

.import-btn {
  flex: none;
}

.dropzone {
  flex: none;
  margin: 0 20px 14px;
  padding: 16px;
  border: 1px dashed var(--border-strong);
  text-align: center;
  font-size: 12.5px;
  color: var(--muted);
}

.notices {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 0 20px 10px;
}

.notice {
  margin: 0;
  padding: 4px 10px;
  border: 1px solid var(--border);
  font-size: 12px;
  color: var(--fg-2);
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
  background: none;
  padding: 0;
  font-size: 12px;
  color: var(--muted);
  cursor: pointer;
}

.dismiss:hover {
  color: var(--fg);
}

.empty-state {
  margin: auto;
  padding: 40px 20px;
  text-align: center;
  font-size: 13px;
  color: var(--muted);
}

.lib-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  padding: 40px 20px;
  text-align: center;
  font-size: 13px;
  color: var(--muted);
}

.list-scroll {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  padding: 0 20px 20px;
}

.lib-headrow,
.lib-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 200px 110px 64px 64px 150px 44px;
  gap: 14px;
  align-items: center;
  padding: 11px 4px;
}

/* 列表区不够宽（窗口窄，或右边 AI 栏开着）时逐级收列，标题列始终留得下。
   固定列加起来 716px：列表区一窄，标题列就被挤没、表格横向滚动（三期 R4 收尾轮验收 2 / 3
   实测：1235 宽的窗口里整列标题不见）。先把各列改成能收的并收掉「添加时间」，更窄再收掉「进度」。 */
@container library (max-width: 1000px) {
  .lib-headrow,
  .lib-row {
    grid-template-columns: minmax(0, 1fr) minmax(84px, 130px) minmax(64px, 96px) 50px 52px 40px;
    gap: 10px 12px;
  }

  .col-date,
  .cell-time {
    display: none;
  }
}

@container library (max-width: 700px) {
  .lib-headrow,
  .lib-row {
    grid-template-columns: minmax(0, 1fr) minmax(70px, 110px) minmax(56px, 84px) 44px 36px;
    gap: 10px;
  }

  .col-progress,
  .cell-progress {
    display: none;
  }
}

.lib-headrow {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--bg);
  border-bottom: 1px solid var(--border);
  font-family: var(--font-mono);
  font-size: 10.5px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--muted);
}

.sortable {
  border: none;
  background: none;
  padding: 0;
  font-family: inherit;
  font-size: inherit;
  letter-spacing: inherit;
  text-transform: inherit;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.sortable:hover {
  color: var(--fg);
}

.lib-row {
  border-bottom: 1px solid var(--border-soft);
  cursor: pointer;
}

.lib-row:hover {
  background: var(--surface);
}

.cell-title {
  min-width: 0;
}

.lib-title {
  display: block;
  font-size: 13px;
  color: var(--fg);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.lib-row:hover .lib-title {
  text-decoration: underline;
  text-underline-offset: 3px;
}

.cell-sub {
  display: block;
  font-size: 10.5px;
  color: var(--meta);
  margin-top: 3px;
}

.col-authors {
  font-size: 12px;
  color: var(--fg-2);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.cell-tags {
  display: flex;
  gap: 6px;
  flex-wrap: nowrap;
  overflow: hidden;
}

/* 目录名可以很长（标签列只有 110px）：在标签里截出省略号，全文挂在 title 上悬停看。
   不能沿用 .tag 的 inline-flex——弹性容器里的文字不走 text-overflow，会被外层硬切。 */
.cell-tags .tag {
  display: block;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 列宽是弹性的时候，表头文字不折行（「标题」竖着排成两个字就认不出了）。 */
.sortable,
.col-tags-label {
  white-space: nowrap;
}

.cell-year,
.cell-progress {
  font-size: 11px;
  color: var(--fg-2);
  white-space: nowrap;
}

.cell-time {
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
}

.cell-ops {
  display: flex;
  justify-content: center;
}

.paper-table mark {
  background: var(--mark-bg);
  color: inherit;
}

/* 拖放覆盖层（系统级拖拽）：全屏提示 */
.drop-overlay {
  position: absolute;
  inset: 0;
  z-index: 30;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--scrim);
  font-size: 16px;
  color: var(--fg);
}
</style>
