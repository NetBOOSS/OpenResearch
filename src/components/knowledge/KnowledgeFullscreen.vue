<script setup lang="ts">
/**
 * 本文知识 2D 全屏（四期 M2 建，五期 v0.4 R2 重做，v0.4.6 改 2D）：与设置页同一待遇——
 * 铺满中间区盖住阅读器（不卸载），Esc / ✕ 回阅读器。只从「知识」标签的「2D 全屏」进来。
 *
 * v0.4.6：画布换成 `GraphCanvas2d`。本文子图经 `subgraphToView` 映射，画布不访问
 * Tauri API；搜索、节点 / 边选择、实体详情、Esc 分层由 `useGraphExplorer` 与全库视图共享。
 * 点边看谓词；按篇边带 relationId，可在图谱列表编辑，但画布内只读展示。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { kgPaperSubgraph } from "../../api/brain";
import { knowledgeFocus, requestKnowledgeJump } from "../../reader/knowledgeStore";
import GraphCanvas2d from "./GraphCanvas2d.vue";
import KnowledgeDetail from "./KnowledgeDetail.vue";
import type { DetailRow, DetailSource } from "./KnowledgeDetail.vue";
import { subgraphToView, type GraphViewData, type GraphViewNode } from "./graphView";
import { useGraphExplorer } from "./useGraphExplorer";
import AppIcon from "../common/AppIcon.vue";

const props = defineProps<{ paperId: number; paperTitle: string }>();
const emit = defineEmits<{ close: [] }>();

const container = ref<HTMLElement | null>(null);
const card = ref<HTMLElement | null>(null);
const graph = ref<InstanceType<typeof GraphCanvas2d> | null>(null);
const graphStatus = ref("");
const loading = ref(true);
const error = ref("");

const viewData = ref<GraphViewData | null>(null);
const explorer = useGraphExplorer(viewData, graph);

onMounted(async () => {
  window.addEventListener("keydown", onKeydown);
  try {
    const subgraph = await kgPaperSubgraph(props.paperId);
    viewData.value = subgraphToView(subgraph);
    loading.value = false;
    // 全屏挂载时带着「在图谱中聚焦」请求进来（知识标签页详情面板的按钮）：定位 + 点亮。
    await nextTick();
    const focusRequest = knowledgeFocus.value;
    if (focusRequest) graph.value?.focusNode(focusRequest.key);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
    loading.value = false;
  }
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown);
});

function onKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape") return;
  if (explorer.handleEscape()) return;
  emit("close");
}

/** 悬停卡片：名称（双语）+ 相关三元组数（与原型同款，最多列 6 条）。 */
function onGraphHover(node: GraphViewNode | null, x: number, y: number) {
  if (!node || !card.value) {
    if (card.value) card.value.hidden = true;
    return;
  }
  const data = viewData.value;
  const related: { predicate: string; other: string }[] = [];
  if (data) {
    const nameOf = new Map(data.nodes.map((item) => [item.key, item.name]));
    for (const edge of data.links) {
      if (edge.source === node.key) {
        related.push({
          predicate: edge.predicate,
          other: nameOf.get(edge.target) ?? "?",
        });
      } else if (edge.target === node.key) {
        related.push({
          predicate: edge.predicate,
          other: nameOf.get(edge.source) ?? "?",
        });
      }
    }
  }
  const rows = related
    .slice(0, 6)
    .map(
      (item) => `<tr><td>${escapeHtml(item.other)}</td><td>${escapeHtml(item.predicate)}</td></tr>`,
    )
    .join("");
  const more = related.length > 6 ? `<p class="card-more">…共 ${related.length} 条相关边</p>` : "";
  const cardElement = card.value;
  cardElement.innerHTML =
    `<h3>${escapeHtml(node.name)}${node.nameZh && node.nameZh !== node.name ? ` · ${escapeHtml(node.nameZh)}` : ""}</h3>` +
    `<p class="card-meta">${escapeHtml(props.paperTitle)} · 提及 ${node.mentionCount} 次 · 度 ${related.length}</p>` +
    `<table><thead><tr><th>相关实体</th><th>谓词</th></tr></thead><tbody>${rows}</tbody></table>${more}`;
  cardElement.hidden = false;
  const host = container.value;
  if (host) {
    const rect = host.getBoundingClientRect();
    cardElement.style.left = `${Math.min(x + 16, Math.max(0, rect.width - 250))}px`;
    cardElement.style.top = `${Math.min(y + 16, Math.max(0, rect.height - 170))}px`;
  }
}

/** 来源文献：论文级就一篇（本文），页码取相关三元组里最早出现的。 */
const detailSources = computed<DetailSource[]>(() => {
  const node = explorer.detailNode.value;
  if (!node || !viewData.value) return [];
  const pages = viewData.value.links
    .filter((edge) => edge.source === node.key || edge.target === node.key)
    .map((edge) => edge.page)
    .filter((page): page is number => page != null);
  return [
    {
      paperId: props.paperId,
      title: props.paperTitle,
      page: pages.length > 0 ? Math.min(...pages) : undefined,
    },
  ];
});

/** 跳出处：退出全屏（阅读器在底下），翻到来源页并闪实体原文。 */
function onDetailJump(row: DetailRow): void {
  if (row.page == null) return;
  const name = explorer.detailNode.value?.name ?? "";
  emit("close");
  requestKnowledgeJump(props.paperId, row.page, name);
}

function onDetailOpenPaper(source: DetailSource): void {
  emit("close");
  requestKnowledgeJump(source.paperId, source.page ?? 1, "");
}

/** 在图谱中聚焦：就地定位该实体并点亮邻域。 */
function onDetailFocus(): void {
  explorer.focusSelected();
}

// 「在图谱中聚焦」的总线请求（知识标签页的详情面板发）：子图就绪后定位 + 点亮。
watch(
  [() => viewData.value, knowledgeFocus],
  () => {
    const focus = knowledgeFocus.value;
    if (viewData.value !== null && focus) graph.value?.focusNode(focus.key);
  },
  { flush: "post" },
);

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

defineExpose({
  /** 溢出护栏量尺寸用：视图的根元素。 */
  root: container,
  /** 溢出护栏 / 驱动脚本用：按 key 直接打开实体详情（画布节点位置会漂移，坐标点不准）。 */
  openDetailByKey: (key: string) => {
    const node = viewData.value?.nodes.find((item) => item.key === key);
    if (node) {
      graph.value?.clearEdgeSelection();
      explorer.onSelectNode(node);
    }
  },
});
</script>

<template>
  <div ref="container" class="knowledge-fullscreen" data-testid="knowledge-fullscreen">
    <header class="kf-header">
      <h2 class="kf-title" :title="`${paperTitle} · 知识图谱`">{{ paperTitle }} · 知识图谱</h2>
      <input
        v-model="explorer.search.value"
        class="kf-search"
        type="text"
        placeholder="搜索实体，如 Graph-RAG"
        aria-label="搜索实体"
        data-testid="knowledge-fullscreen-search"
        @keydown.enter.prevent="explorer.ignite()"
      />
      <button
        type="button"
        class="btn btn-primary btn-sm"
        data-testid="knowledge-fullscreen-ignite"
        @click="explorer.ignite()"
      >
        点亮
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        data-testid="knowledge-fullscreen-reset"
        title="清掉点亮与暗化，缩放平移回原位"
        @click="explorer.reset()"
      >
        重置
      </button>
      <button
        type="button"
        class="icon-btn"
        data-testid="knowledge-fullscreen-close"
        title="退出全屏（Esc）"
        aria-label="退出全屏"
        @click="emit('close')"
      >
        <AppIcon name="x" />
      </button>
    </header>
    <div class="kf-stage">
      <template v-if="viewData !== null">
        <GraphCanvas2d
          ref="graph"
          :graph="viewData"
          @status="graphStatus = $event"
          @hover="onGraphHover"
          @select="explorer.onSelectNode"
          @select-edge="explorer.onSelectEdge"
        />
        <span class="mono kf-globe-status" data-testid="knowledge-globe-status">{{
          graphStatus
        }}</span>
      </template>
      <div ref="card" class="kf-card" hidden></div>
      <p v-if="loading" class="kf-note" data-testid="knowledge-fullscreen-loading">载入子图…</p>
      <p v-if="error !== ''" class="kf-note is-error" data-testid="knowledge-fullscreen-error">
        {{ error }}
      </p>
    </div>
    <!-- 知识详情面板（v0.4 R2/T2）：右滑出的浮层（右栏宽度），2D 图留在左侧可见。 -->
    <div class="kf-detail-layer">
      <KnowledgeDetail
        :open="explorer.detailOpen.value"
        :title="explorer.detailNode.value?.name ?? ''"
        :subtitle="explorer.detailNode.value?.nameZh || '实体'"
        :groups="explorer.detailGroups.value"
        :sources="detailSources"
        can-jump
        @close="explorer.closeDetail"
        @jump="onDetailJump"
        @open-paper="onDetailOpenPaper"
        @focus="onDetailFocus"
      />
    </div>
  </div>
</template>

<style scoped>
.knowledge-fullscreen {
  /* 与设置页同一待遇：铺满中间区，盖住阅读器（阅读器不卸载）。 */
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--bg);
}

/* 详情面板浮层（右栏宽度）：kd-panel 在层里 inset 0，2D 图留在层外左侧可见。 */
.kf-detail-layer {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: min(360px, 80%);
  z-index: 30;
  pointer-events: none;
}

.kf-detail-layer :deep(.kd-panel) {
  pointer-events: auto;
}

.kf-header {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--border);
}

.kf-title {
  flex: 1;
  min-width: 0;
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.kf-search {
  width: 240px;
}

.kf-stage {
  position: relative;
  flex: 1;
  min-height: 0;
}

.kf-globe-status {
  position: absolute;
  right: 14px;
  top: 10px;
  z-index: 5;
  font-size: 11px;
  color: var(--muted);
  background: color-mix(in srgb, var(--bg) 82%, transparent);
  padding: 3px 8px;
  border-radius: var(--radius-lg, 4px);
  white-space: nowrap;
}

.kf-card {
  position: absolute;
  z-index: 10;
  width: 240px;
  max-width: 90%;
  padding: 10px 12px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg, 4px);
  font-size: var(--text-xs, 12px);
  pointer-events: none;
}

.kf-card h3 {
  margin: 0 0 4px;
  font-size: 13px;
}

.kf-card .card-meta {
  margin: 0 0 8px;
  color: var(--muted);
}

.kf-card .card-more {
  margin: 6px 0 0;
  color: var(--muted);
}

.kf-card table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11px;
}

.kf-card th {
  text-align: left;
  color: var(--muted);
  font-weight: 400;
  padding: 2px 4px;
  border-bottom: 1px solid var(--border);
}

.kf-card td {
  padding: 2px 4px;
  color: var(--fg-2);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  max-width: 110px;
}

.kf-note {
  position: absolute;
  bottom: 12px;
  left: 16px;
  margin: 0;
  color: var(--fg-2);
  font-size: var(--text-sm, 13px);
}

.kf-note.is-error {
  color: var(--danger);
}
</style>
