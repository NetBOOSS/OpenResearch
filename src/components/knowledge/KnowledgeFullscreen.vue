<script setup lang="ts">
/**
 * 「知识」标签页的 3D 全屏视图（四期 M2）：铺满中间区、盖住阅读器（不卸载——
 * 与设置页同一待遇，App 的 activeView 管 covered）。搜索框定位实体并聚焦邻域、
 * 悬停出卡片（实体名 + 度数 + 相关边）、点节点聚焦、点空白复位、Esc / ✕ 退出。
 * 深浅主题跟应用走（背景透明用应用底色，图谱配色用 graph3d 的两套 Palette）。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { theme } from "../../theme";
import { kgPaperSubgraph, type Subgraph } from "../../api/brain";
import { DARK, KgGraph, LIGHT, type Palette, type SpkGraph } from "./graph3d";
import AppIcon from "../common/AppIcon.vue";

const props = defineProps<{ paperId: number; paperTitle: string }>();
const emit = defineEmits<{ close: [] }>();

const container = ref<HTMLElement | null>(null);
const card = ref<HTMLElement | null>(null);
const banner = ref<HTMLElement | null>(null);
const search = ref("");
const loading = ref(true);
const error = ref("");

let graph: KgGraph | null = null;
let data: SpkGraph | null = null;

const palette = computed<Palette>(() => (theme.current === "light" ? LIGHT : DARK));

// 开着的时候切主题：配色跟着换。
watch(
  () => theme.current,
  () => graph?.applyPalette(palette.value),
);

/** 这篇的子图 → 全屏视图的数据形状（节点键 = 实体 id 的字符串形式）。 */
function toSpike(subgraph: Subgraph): SpkGraph {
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
      confidence: edge.confidence,
      paperId: subgraph.paperId,
      sourceSegment: edge.sourceSegment,
      sourcePage: edge.sourcePage,
    })),
    titles: new Map([[subgraph.paperId, props.paperTitle]]),
  };
}

onMounted(async () => {
  window.addEventListener("keydown", onKeydown);
  try {
    const subgraph = await kgPaperSubgraph(props.paperId);
    data = toSpike(subgraph);
    if (!container.value || !data) {
      return;
    }
    graph = new KgGraph(container.value, data);
    graph.applyPalette(palette.value);
    graph.onHover = (node, x, y) => {
      if (!node || !data || !card.value) {
        if (card.value) card.value.hidden = true;
        return;
      }
      const related = graph?.incidentLinks(node.key, data) ?? [];
      const rows = related
        .slice(0, 6)
        .map(
          (link) =>
            `<tr><td>${escapeHtml(link.other)}</td><td>${escapeHtml(link.predicate)}</td></tr>`,
        )
        .join("");
      const more =
        related.length > 6 ? `<p class="card-more">…共 ${related.length} 条相关边</p>` : "";
      card.value.innerHTML =
        `<h3>${escapeHtml(node.name)}${node.nameZh && node.nameZh !== node.name ? ` · ${escapeHtml(node.nameZh)}` : ""}</h3>` +
        `<p class="card-meta">${escapeHtml(props.paperTitle)} · 提及 ${node.mentionCount} 次 · 度 ${graph?.nodeDegree(node.key) ?? 0}</p>` +
        `<table><thead><tr><th>相关实体</th><th>谓词</th></tr></thead><tbody>${rows}</tbody></table>${more}`;
      card.value.hidden = false;
      const host = container.value;
      if (host) {
        const rect = host.getBoundingClientRect();
        card.value.style.left = `${Math.min(x + 16, Math.max(0, rect.width - 250))}px`;
        card.value.style.top = `${Math.min(y + 16, Math.max(0, rect.height - 170))}px`;
      }
    };
    graph.onSelect = (node) => {
      if (!banner.value) {
        return;
      }
      if (!node) {
        graph?.focusNeighborhood(null);
        banner.value.hidden = true;
        return;
      }
      const range = graph?.focusNeighborhood(node.key) ?? { nodes: 0, links: 0 };
      banner.value.textContent = `已聚焦「${node.name}」的邻域：${range.nodes} 节点 / ${range.links} 边　——　点空白处复位`;
      banner.value.hidden = false;
    };
    loading.value = false;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
    loading.value = false;
  }
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown);
});

function onKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    emit("close");
  }
}

/** 搜索：精确匹配归一名优先，其次子串；找到就聚焦并清掉搜索框。 */
function searchAndFocus() {
  const query = search.value.trim().toLowerCase();
  if (!query || !graph || !data) {
    return;
  }
  const nodes = data.nodes;
  const target =
    nodes.find((node) => node.name.toLowerCase() === query) ??
    nodes.find((node) => node.name.toLowerCase().includes(query));
  if (!target) {
    error.value = `没有找到包含「${search.value}」的实体`;
    return;
  }
  error.value = "";
  graph.focusNeighborhood(target.key);
  if (banner.value) {
    const degree = graph.nodeDegree(target.key);
    banner.value.textContent = `搜索聚焦「${target.name}」（度 ${degree}）　——　点空白处复位`;
    banner.value.hidden = false;
  }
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
        type="search"
        placeholder="搜索实体，回车聚焦"
        aria-label="搜索实体"
        data-testid="knowledge-fullscreen-search"
        @keydown.enter.prevent="searchAndFocus"
      />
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
      <div ref="container" class="kf-graph" data-testid="knowledge-fullscreen-graph"></div>
      <div ref="card" class="kf-card" hidden></div>
      <div ref="banner" class="kf-banner" hidden></div>
      <p v-if="loading" class="kf-note" data-testid="knowledge-fullscreen-loading">载入子图…</p>
      <p v-if="error !== ''" class="kf-note is-error" data-testid="knowledge-fullscreen-error">
        {{ error }}
      </p>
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

.kf-graph {
  position: absolute;
  inset: 0;
  cursor: grab;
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
}

.kf-card th,
.kf-card td {
  text-align: left;
  padding: 2px 4px 2px 0;
  border-bottom: 1px solid var(--border);
  max-width: 110px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.kf-card th {
  color: var(--muted);
  font-weight: 500;
}

.kf-banner {
  position: absolute;
  top: 10px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 9;
  padding: 6px 14px;
  font-size: var(--text-sm, 13px);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg, 4px);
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
