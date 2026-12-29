<script setup lang="ts">
/**
 * 本文知识 3D 全屏（四期 M2 建，五期 v0.4 R2 重做）：与设置页同一待遇——铺满中间区
 * 盖住阅读器（不卸载），Esc / ✕ 回阅读器。只从「知识」标签的「3D 全屏」进来，一定开着文献。
 *
 * v0.4 R2：画布换成 globe.ts 的自绘球体引擎（地球情报网式）——搜索命中触发点亮涟漪，
 * 相邻逐波点亮、无关区域暗化；自动自转，悬停节点 / 拖拽 / 滚轮缩放暂停，移开约一秒恢复；
 * 节点标签双语（英文主 + 中文副标）。悬停卡片与搜索框照旧。
 * 镜头（五期 B1）：滚轮缩放 0.65–4 倍（以指针为锚）、左键拖平移（五期 PAN）、聚焦带缩放居中；
 * 镜头不在原位时 Esc 先退镜头，再按一次才退全屏。
 */
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { kgPaperSubgraph, type Subgraph } from "../../api/brain";
import { knowledgeFocus, requestKnowledgeJump } from "../../reader/knowledgeStore";
import BrainGlobe from "./BrainGlobe.vue";
import KnowledgeDetail from "./KnowledgeDetail.vue";
import type { DetailGroup, DetailRow, DetailSource } from "./KnowledgeDetail.vue";
import type { GlobeData, GlobeNode } from "./globe";
import AppIcon from "../common/AppIcon.vue";

const props = defineProps<{ paperId: number; paperTitle: string }>();
const emit = defineEmits<{ close: [] }>();

const container = ref<HTMLElement | null>(null);
const card = ref<HTMLElement | null>(null);
const search = ref("");
const globe = ref<InstanceType<typeof BrainGlobe> | null>(null);
const globeStatus = ref("");
const loading = ref(true);
const error = ref("");

let data: (Subgraph & { globe: GlobeData }) | null = null;

/** 这篇的子图 → 球体数据（节点键 = 实体 id 的字符串形式）。 */
function toGlobe(subgraph: Subgraph): GlobeData {
  return {
    nodes: subgraph.nodes.map((node) => ({
      key: String(node.id),
      name: node.name,
      nameZh: node.nameZh,
      papers: [subgraph.paperId],
      mentionCount: node.mentionCount,
    })),
    links: subgraph.edges.map((edge) => ({
      source: String(edge.subjectId),
      target: String(edge.objectId),
      predicate: edge.predicate,
    })),
  };
}

onMounted(async () => {
  window.addEventListener("keydown", onKeydown);
  try {
    const subgraph = await kgPaperSubgraph(props.paperId);
    data = { ...subgraph, globe: toGlobe(subgraph) };
    loading.value = false;
    // 全屏挂载时带着「在图谱中聚焦」请求进来（知识标签页详情面板的按钮）：定位 + 点亮。
    await nextTick();
    const focusRequest = knowledgeFocus.value;
    if (focusRequest) globe.value?.focusNode(focusRequest.key);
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
  // 镜头不在原位（放大过 / 平移过 / 聚焦中）：Esc 先退回原位，再按一次才退全屏。
  if (globe.value?.isDefaultView() === false) {
    resetGlobe();
    return;
  }
  emit("close");
}

/** 悬停卡片：名称（双语）+ 相关三元组数（与原型同款，最多列 6 条）。 */
function onGlobeHover(node: GlobeNode | null, x: number, y: number) {
  if (!node || !card.value) {
    if (card.value) card.value.hidden = true;
    return;
  }
  const subgraph = data;
  const related: { predicate: string; other: string }[] = [];
  if (subgraph) {
    const nameOf = new Map(subgraph.nodes.map((item) => [String(item.id), item.name]));
    for (const edge of subgraph.edges) {
      if (String(edge.subjectId) === node.key) {
        related.push({
          predicate: edge.predicate,
          other: nameOf.get(String(edge.objectId)) ?? "?",
        });
      } else if (String(edge.objectId) === node.key) {
        related.push({
          predicate: edge.predicate,
          other: nameOf.get(String(edge.subjectId)) ?? "?",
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

// ── 知识详情面板（v0.4 R2/T2）：点球体上的节点打开。 ──
const detailKey = ref<string | null>(null);

/** 选中的实体（论文级子图的节点形状：id 当键，entityType 是类型）。 */
const detailEntity = ref<{
  key: string;
  name: string;
  nameZh?: string;
  entityType?: string;
  mentionCount?: number;
} | null>(null);

const detailGroups = ref<DetailGroup[]>([]);
const detailSources = ref<DetailSource[]>([]);

function fillDetail(key: string): void {
  const subgraph = data;
  if (!subgraph) return;
  const node = subgraph.nodes.find((item) => String(item.id) === key) ?? null;
  detailEntity.value = node
    ? {
        key: String(node.id),
        name: node.name,
        nameZh: node.nameZh,
        entityType: node.entityType,
        mentionCount: node.mentionCount,
      }
    : null;
  detailKey.value = key;
  const nameOf = (key: string) => {
    const node = subgraph.nodes.find((item) => String(item.id) === key);
    if (!node) return key;
    return node.nameZh && node.nameZh !== node.name ? `${node.name} · ${node.nameZh}` : node.name;
  };
  const groups = new Map<string, DetailRow[]>();
  const pages: number[] = [];
  for (const edge of subgraph.edges) {
    let direction: "out" | "in";
    let other: string;
    if (String(edge.subjectId) === key) {
      direction = "out";
      other = nameOf(String(edge.objectId)) ?? `#${edge.objectId}`;
    } else if (String(edge.objectId) === key) {
      direction = "in";
      other = nameOf(String(edge.subjectId)) ?? `#${edge.subjectId}`;
    } else {
      continue;
    }
    pages.push(edge.sourcePage);
    const list = groups.get(edge.predicate) ?? [];
    list.push({
      other,
      direction,
      confidence: edge.confidence,
      page: edge.sourcePage,
      segment: edge.sourceSegment,
      edited: edge.edited,
    });
    groups.set(edge.predicate, list);
  }
  detailGroups.value = [...groups.entries()]
    .map(([predicate, rows]) => ({
      predicate,
      rows: rows.sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0)),
    }))
    .sort((a, b) => b.rows.length - a.rows.length);
  detailSources.value = [
    {
      paperId: props.paperId,
      title: props.paperTitle,
      page: pages.length > 0 ? Math.min(...pages) : undefined,
    },
  ];
}

function closeDetail(): void {
  detailKey.value = null;
  detailEntity.value = null;
}

function onSelect(node: GlobeNode | null): void {
  if (node) fillDetail(node.key);
  else closeDetail();
}

/** 跳出处：退出全屏（阅读器在底下），翻到来源页并闪实体原文。 */
function onDetailJump(row: DetailRow): void {
  if (row.page == null) return;
  const name = detailEntity.value?.name ?? "";
  emit("close");
  requestKnowledgeJump(props.paperId, row.page, name);
}

function onDetailOpenPaper(source: DetailSource): void {
  emit("close");
  requestKnowledgeJump(source.paperId, source.page ?? 1, "");
}

/** 在图谱中聚焦：就地定位该实体并点亮邻域。 */
function onDetailFocus(): void {
  const key = detailKey.value;
  if (key === null) return;
  closeDetail();
  globe.value?.focusNode(key);
}

// 「在图谱中聚焦」的总线请求（知识标签页的详情面板发）：子图就绪后定位 + 点亮。
watch(
  [() => data, knowledgeFocus],
  () => {
    const focus = knowledgeFocus.value;
    if (data !== null && focus) globe.value?.focusNode(focus.key);
  },
  { flush: "post" },
);

function ignite() {
  globe.value?.ignite(search.value);
  search.value = "";
}

function resetGlobe() {
  globe.value?.reset();
  search.value = "";
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

defineExpose({
  /** 溢出护栏量尺寸用：视图的根元素。 */
  root: container,
});
</script>

<template>
  <div class="knowledge-fullscreen" data-testid="knowledge-fullscreen">
    <header class="kf-header">
      <h2 class="kf-title" :title="`${paperTitle} · 知识图谱`">{{ paperTitle }} · 知识图谱</h2>
      <input
        v-model="search"
        class="kf-search"
        type="text"
        placeholder="搜索实体，如 Graph-RAG"
        aria-label="搜索实体"
        data-testid="knowledge-fullscreen-search"
        @keydown.enter.prevent="ignite()"
      />
      <button
        type="button"
        class="btn btn-primary btn-sm"
        data-testid="knowledge-fullscreen-ignite"
        @click="ignite()"
      >
        点亮
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        data-testid="knowledge-fullscreen-reset"
        title="清掉点亮与暗化，缩放平移回原位"
        @click="resetGlobe()"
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
      <template v-if="data !== null">
        <BrainGlobe
          ref="globe"
          :graph="data.globe"
          @status="globeStatus = $event"
          @hover="onGlobeHover"
          @select="onSelect"
        />
        <span class="mono kf-globe-status" data-testid="knowledge-globe-status">{{
          globeStatus
        }}</span>
      </template>
      <div ref="card" class="kf-card" hidden></div>
      <p v-if="loading" class="kf-note" data-testid="knowledge-fullscreen-loading">载入子图…</p>
      <p v-if="error !== ''" class="kf-note is-error" data-testid="knowledge-fullscreen-error">
        {{ error }}
      </p>
    </div>
    <!-- 知识详情面板（v0.4 R2/T2）：右滑出的浮层（右栏宽度），球体留在左侧可见。 -->
    <div class="kf-detail-layer">
      <KnowledgeDetail
        :open="detailKey !== null"
        :title="detailEntity?.name ?? ''"
        :subtitle="detailEntity?.nameZh || '实体'"
        :groups="detailGroups"
        :sources="detailSources"
        can-jump
        @close="closeDetail"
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

/* 详情面板浮层（右栏宽度）：kd-panel 在层里 inset 0，球体留在层外左侧可见。 */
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
