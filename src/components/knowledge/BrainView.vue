<script setup lang="ts">
/**
 * 软件级「科研大脑」视图（四期 M3 建，五期 v0.4 R2 重做，v0.4.6 改 2D）：
 * 左栏「科研大脑」按钮打开，主区盖住式铺满（阅读器不卸载、快捷键按 covered 关）。
 *
 * v0.4.6：画布换成 `GraphCanvas2d` 的 2D 力导向图。全库合并图经 `libraryToView`
 * 映射成视图数据，画布不访问 Tauri API；搜索、节点 / 边选择、实体详情、Esc 分层
 * 由 `useGraphExplorer` 与本文全屏共享。点边看谓词；合并边没有 relationId，只读不进编辑。
 * 抽取状态总览条、超上限省略数、失败重抽全部、Esc / ✕ 退出照旧。
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import {
  kgBrainStatus,
  kgLibraryGraph,
  kgRetryFailedExtractions,
  type BrainStatus,
  type LibraryGraph,
} from "../../api/brain";
import { listPapers } from "../../api/library";
import { requestOpenPaper } from "../../ai/refs";
import { requestKnowledgeJump } from "../../reader/knowledgeStore";
import GraphCanvas2d from "./GraphCanvas2d.vue";
import KnowledgeDetail from "./KnowledgeDetail.vue";
import type { DetailSource } from "./KnowledgeDetail.vue";
import { libraryToView, type GraphViewData, type GraphViewNode } from "./graphView";
import { useGraphExplorer } from "./useGraphExplorer";
import AppIcon from "../common/AppIcon.vue";

const emit = defineEmits<{ close: [] }>();

const graph = ref<InstanceType<typeof GraphCanvas2d> | null>(null);
const card = ref<HTMLElement | null>(null);
const graphStatus = ref("");
const state = reactive({
  loading: true,
  error: "",
  graph: null as LibraryGraph | null,
  status: null as BrainStatus | null,
  retrying: false,
});

let titles = new Map<number, string>();
let timer: ReturnType<typeof setInterval> | null = null;

const viewData = computed<GraphViewData>(() => {
  const library = state.graph;
  if (!library) {
    return { scope: "library", nodes: [], links: [] };
  }
  return libraryToView(library);
});

const explorer = useGraphExplorer(viewData, graph);

async function refreshStatus(): Promise<void> {
  try {
    state.status = await kgBrainStatus();
  } catch {
    // 状态条读不到就算了（图还能看）。
  }
}

onMounted(async () => {
  window.addEventListener("keydown", onKeydown);
  try {
    const [library, status, papers] = await Promise.all([
      kgLibraryGraph(),
      kgBrainStatus(),
      listPapers({ kind: "all" }),
    ]);
    titles = new Map(papers.map((paper) => [paper.id, paper.title]));
    state.graph = library;
    state.status = status;
    state.loading = false;
  } catch (cause) {
    state.error = cause instanceof Error ? cause.message : String(cause);
    state.loading = false;
  }
  updatePolling();
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown);
  stopPolling();
});

/** 抽取还在跑才轮询总览（2 秒一拍），闲下来停表。 */
function updatePolling() {
  const status = state.status;
  const busy = status !== null && (status.pending > 0 || status.running > 0);
  if (busy && timer === null) {
    timer = setInterval(() => void refreshStatus(), 2000);
  } else if (!busy) {
    stopPolling();
  }
}

function stopPolling() {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

watch(
  () => state.status,
  () => updatePolling(),
);

function onKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape") return;
  if (explorer.handleEscape()) return;
  emit("close");
}

/** 总览条文案：X/Y 篇已抽 · 排队 · 失败（分母 = 进过队列的篇数）。 */
const statusText = computed(() => {
  const status = state.status;
  if (!status) {
    return "";
  }
  const queued = status.done + status.pending + status.running + status.failed;
  const parts = [`已抽 ${status.done} / ${queued} 篇`];
  if (status.totalTriples > 0) {
    parts.push(`共 ${status.totalTriples} 条三元组`);
  }
  return parts.join(" · ");
});

async function retryFailed() {
  state.retrying = true;
  try {
    await kgRetryFailedExtractions();
    await refreshStatus();
  } catch (cause) {
    state.error = cause instanceof Error ? cause.message : String(cause);
  } finally {
    state.retrying = false;
  }
}

/** 悬停卡片：名称（双语）+ 来源文献 + 度数 + 提及数。坐标是画布宿主相对的。 */
function onGraphHover(node: GraphViewNode | null, x: number, y: number) {
  if (!node || !card.value) {
    if (card.value) card.value.hidden = true;
    return;
  }
  const papers = node.papers.map((id) => titles.get(id) ?? `文献 ${id}`);
  const degree = node.degree;
  const cardElement = card.value;
  cardElement.innerHTML =
    `<h3>${escapeHtml(node.name)}${node.nameZh && node.nameZh !== node.name ? ` · ${escapeHtml(node.nameZh)}` : ""}</h3>` +
    `<p class="card-meta">来源：${papers.map(escapeHtml).join("、")} · 度 ${degree}</p>` +
    `<p class="card-meta">提及 ${node.mentionCount} 次</p>`;
  cardElement.hidden = false;
  cardElement.style.left = `${Math.min(x + 16, Math.max(0, (cardElement.parentElement?.clientWidth ?? 600) - 250))}px`;
  cardElement.style.top = `${Math.min(y + 16, Math.max(0, (cardElement.parentElement?.clientHeight ?? 400) - 130))}px`;
}

const detailSources = computed<DetailSource[]>(() => {
  const node = explorer.detailNode.value;
  if (!node) return [];
  // 来源文献行：每篇带出处页（P5B3/E5 的 origins：该实体在这篇里涉及的三元组的最小 source_page）。
  // 旧后端没有 origins 时退回只有文献、不带页码。
  return node.origins && node.origins.length > 0
    ? [...node.origins]
        .sort((a, b) => a.paperId - b.paperId)
        .map((origin) => ({
          paperId: origin.paperId,
          title: titles.get(origin.paperId) ?? `文献 ${origin.paperId}`,
          page: origin.page,
        }))
    : node.papers.map((paperId) => ({
        paperId,
        title: titles.get(paperId) ?? `文献 ${paperId}`,
      }));
});

/** 来源文献行：退出大脑视图、打开那篇文献并翻到出处页，落到正文里那个实体（P5B3/E5）。 */
function onDetailOpenPaper(source: DetailSource): void {
  emit("close");
  requestOpenPaper(source.paperId, source.page ?? 1);
  if (source.page != null) {
    requestKnowledgeJump(source.paperId, source.page, explorer.detailNode.value?.name ?? "");
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** 溢出护栏 / 驱动脚本用：按 key 直接打开知识详情面板（画布上节点的位置会漂移，点不准）。 */
defineExpose({
  openDetailByKey: (key: string) => {
    const node = viewData.value.nodes.find((item) => item.key === key);
    if (node) {
      graph.value?.clearEdgeSelection();
      explorer.onSelectNode(node);
    }
  },
});
</script>

<template>
  <div class="brain-view" data-testid="brain-view">
    <header class="bv-header">
      <h2 class="bv-title" title="科研大脑 · 全库知识图谱">科研大脑 · 全库知识图谱</h2>
      <div class="bv-search-row">
        <input
          v-model="explorer.search.value"
          class="bv-search"
          type="text"
          placeholder="搜索实体，如 Graph-RAG"
          aria-label="搜索实体"
          data-testid="brain-search"
          @keydown.enter.prevent="explorer.ignite()"
        />
        <button
          type="button"
          class="btn btn-primary btn-sm"
          data-testid="brain-ignite"
          @click="explorer.ignite()"
        >
          点亮
        </button>
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          data-testid="brain-reset"
          title="清掉点亮与暗化，缩放平移回原位"
          @click="explorer.reset()"
        >
          重置
        </button>
      </div>
      <span class="mono bv-globe-status" data-testid="brain-globe-status" :title="graphStatus">{{
        graphStatus
      }}</span>
      <button
        type="button"
        class="icon-btn"
        data-testid="brain-close"
        title="退出（Esc）"
        aria-label="退出科研大脑"
        @click="emit('close')"
      >
        <AppIcon name="x" />
      </button>
    </header>
    <div class="bv-status" data-testid="brain-status">
      <template v-if="state.status !== null">
        <!-- 彩色状态点（v0.4 R2/T3）：绿 = 已抽完，黄 = 排队 / 正在抽，红 = 失败。 -->
        <span class="dot-stat" title="已抽完的篇">
          <span class="dot dot-green"></span><span class="mono">{{ state.status.done }}</span>
        </span>
        <span class="dot-stat" title="排队中 / 正在抽">
          <span class="dot dot-yellow"></span>
          <span class="mono">{{ state.status.pending + state.status.running }}</span>
        </span>
        <span class="dot-stat" title="失败的篇">
          <span class="dot dot-red"></span><span class="mono">{{ state.status.failed }}</span>
        </span>
      </template>
      <span class="bv-status-text" data-testid="brain-status-text">{{ statusText }}</span>
      <span
        v-if="(state.graph?.omittedNodes ?? 0) > 0"
        class="meta-note bv-omitted"
        data-testid="brain-omitted"
        :title="`全库合并图超出节点上限，按度数保留了前 ${state.graph?.nodeCap} 个`"
      >
        大库省略 {{ state.graph?.omittedNodes }} 节点 / {{ state.graph?.omittedLinks }} 边
      </span>
      <button
        v-if="(state.status?.failed ?? 0) > 0"
        type="button"
        class="btn btn-ghost btn-sm"
        :disabled="state.retrying"
        data-testid="brain-retry-failed"
        @click="retryFailed()"
      >
        失败重抽全部
      </button>
    </div>
    <div class="bv-stage">
      <GraphCanvas2d
        ref="graph"
        :graph="viewData"
        @status="graphStatus = $event"
        @hover="onGraphHover"
        @select="explorer.onSelectNode"
        @select-edge="explorer.onSelectEdge"
      />
      <!-- 知识详情面板（v0.4 R2/T2）：右滑出的浮层（右栏宽度），2D 图留在左侧可见。 -->
      <div class="bv-detail-layer">
        <KnowledgeDetail
          :open="explorer.detailOpen.value"
          :title="explorer.detailNode.value?.name ?? ''"
          :subtitle="explorer.detailNode.value?.nameZh || '实体'"
          :kind="explorer.detailNode.value?.entityType ?? ''"
          :groups="explorer.detailGroups.value"
          :sources="detailSources"
          :source-jump="true"
          @close="explorer.closeDetail"
          @open-paper="onDetailOpenPaper"
          @focus="explorer.focusSelected"
        />
      </div>
      <div ref="card" class="bv-card" hidden></div>
      <p v-if="state.loading" class="bv-note" data-testid="brain-loading">载入全库图谱…</p>
      <p v-if="state.error !== ''" class="bv-note is-error" data-testid="brain-error">
        {{ state.error }}
      </p>
    </div>
  </div>
</template>

<style scoped>
.brain-view {
  /* 与设置页 / 知识全屏同一待遇：铺满中间区，盖住阅读器（阅读器不卸载）。 */
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--bg);
}

.bv-header {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--border);
}

.bv-title {
  flex: 0 0 auto;
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  white-space: nowrap;
}

.bv-search-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 0;
  min-width: 0;
}

.bv-search {
  flex: 1;
  /* 允许压到内容宽以下：默认窗宽下头部放不下时，搜索行内容会顶着状态行画（真窗口 1280 实测）。 */
  min-width: 0;
  max-width: 320px;
}

.bv-globe-status {
  /* 可收缩 + 省略：默认窗宽下标题/搜索框占满时状态行会顶到重置钮底下（真窗口 1280 实测），
     完整文案挂在 title 上，悬停可看。 */
  flex: 0 1 auto;
  min-width: 0;
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 34ch;
}

.bv-status {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 6px 16px;
  border-bottom: 1px solid var(--border);
  font-size: var(--text-sm, 13px);
  color: var(--fg-2);
}

.bv-status-text {
  font-variant-numeric: tabular-nums;
}

.bv-omitted {
  margin: 0;
}

.bv-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

/* 详情面板浮层（右栏宽度）：kd-panel 在层里 inset 0，球体留在层外左侧可见。 */
.bv-detail-layer {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: min(360px, 80%);
  z-index: 30;
  pointer-events: none;
}

.bv-detail-layer :deep(.kd-panel) {
  pointer-events: auto;
}

.bv-card {
  position: absolute;
  z-index: 10;
  width: 250px;
  max-width: 90%;
  padding: 10px 12px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg, 4px);
  font-size: var(--text-xs, 12px);
  pointer-events: none;
}

.bv-card h3 {
  margin: 0 0 4px;
  font-size: 13px;
}

.bv-card .card-meta {
  margin: 0 0 4px;
  color: var(--muted);
}

.bv-note {
  position: absolute;
  bottom: 12px;
  left: 16px;
  margin: 0;
  color: var(--fg-2);
  font-size: var(--text-sm, 13px);
}

.bv-note.is-error {
  color: var(--danger);
}
</style>
