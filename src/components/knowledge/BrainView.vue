<script setup lang="ts">
/**
 * 软件级「科研大脑」视图（四期 M3，设计文档 2.1 案 A）：左栏「科研大脑」按钮打开，
 * 主区盖住式铺满（与设置页 / 知识全屏同一待遇，阅读器不卸载、快捷键按 covered 关）。
 * 全库合并 3D 图（3d-force-graph，M1 的 kg_library_graph，节点上限 2000 按度数裁剪）：
 * - 抽取状态总览条：X/Y 篇已抽、排队中、失败可「重抽全部」、超上限省略数；
 * - 节点按来源文献着色：单篇纯色（文献色），多篇共现实体用「分段环纹球」（球面按
 *   来源等宽分段各取其色）——选环纹不选渐变：色相边界清晰可数，深浅主题下不糊；
 * - 悬停实体卡片（名称 + 来源文献 + 度数）；点节点聚焦邻域、点空白复位；
 * - 搜索定位（精确名优先、子串兜底）；Esc / ✕ 退出。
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
import { theme } from "../../theme";
import { DARK, KgGraph, LIGHT, type Palette, type SpkGraph } from "./graph3d";
import AppIcon from "../common/AppIcon.vue";

const emit = defineEmits<{ close: [] }>();

/** 文献色板：按文献 id 升序轮流取色（稳定：同一库每次同色）。 */
const PAPER_COLORS_DARK = [
  "#60a5fa",
  "#4ade80",
  "#f471b5",
  "#fbbf24",
  "#a78bfa",
  "#22d3ee",
  "#fb923c",
  "#f87171",
];
const PAPER_COLORS_LIGHT = [
  "#2563eb",
  "#16a34a",
  "#db2777",
  "#b45309",
  "#7c3aed",
  "#0e7490",
  "#c2410c",
  "#b91c1c",
];

const container = ref<HTMLElement | null>(null);
const card = ref<HTMLElement | null>(null);
const banner = ref<HTMLElement | null>(null);
const search = ref("");
const state = reactive({
  loading: true,
  error: "",
  graph: null as LibraryGraph | null,
  status: null as BrainStatus | null,
  retrying: false,
});

let graph: KgGraph | null = null;
let data: SpkGraph | null = null;
let titles = new Map<number, string>();
let timer: ReturnType<typeof setInterval> | null = null;

const palette = computed<Palette>(() => {
  const colors = theme.current === "light" ? PAPER_COLORS_LIGHT : PAPER_COLORS_DARK;
  const papers = new Map<number, string>();
  const ids = [...new Set((state.graph?.nodes ?? []).flatMap((node) => node.papers))].sort(
    (a, b) => a - b,
  );
  ids.forEach((id, index) => {
    papers.set(id, colors[index % colors.length]);
  });
  return {
    papers,
    multi: theme.current === "light" ? "#52525b" : "#a1a1aa",
    link: theme.current === "light" ? LIGHT.link : DARK.link,
    linkFocused: theme.current === "light" ? LIGHT.linkFocused : DARK.linkFocused,
    nodeDim: theme.current === "light" ? LIGHT.nodeDim : DARK.nodeDim,
    bg: theme.current === "light" ? LIGHT.bg : DARK.bg,
  };
});

/** 合并图 → 视图数据形状（节点键 = 归一实体名）。 */
function toSpike(library: LibraryGraph): SpkGraph {
  return {
    nodes: library.nodes.map((node) => ({
      key: node.key,
      name: node.name,
      nameZh: node.nameZh,
      papers: node.papers,
      mentionCount: node.mentionCount,
    })),
    links: library.links.map((link) => ({
      source: link.source,
      target: link.target,
      predicate: link.predicate,
      confidence: link.confidence,
      paperId: link.papers[0] ?? 0,
      sourceSegment: 0,
      sourcePage: 0,
    })),
    titles,
  };
}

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
    data = toSpike(library);
    if (container.value && data) {
      graph = new KgGraph(container.value, data);
      graph.useStripedMultiNodes(true);
      graph.applyPalette(palette.value);
      graph.onHover = (node, x, y) => {
        if (!node || !data || !card.value) {
          if (card.value) card.value.hidden = true;
          return;
        }
        const papers = node.papers.map((id) => titles.get(id) ?? `文献 ${id}`);
        card.value.innerHTML =
          `<h3>${escapeHtml(node.name)}${node.nameZh && node.nameZh !== node.name ? ` · ${escapeHtml(node.nameZh)}` : ""}</h3>` +
          `<p class="card-meta">来源：${papers.map(escapeHtml).join("、")} · 度 ${graph?.nodeDegree(node.key) ?? 0}</p>` +
          `<p class="card-meta">提及 ${node.mentionCount} 次</p>`;
        card.value.hidden = false;
        const host = container.value;
        if (host) {
          const rect = host.getBoundingClientRect();
          card.value.style.left = `${Math.min(x + 16, Math.max(0, rect.width - 250))}px`;
          card.value.style.top = `${Math.min(y + 16, Math.max(0, rect.height - 130))}px`;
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
    }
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

// 开着的时候切主题：配色跟着换（环纹球的纹理按颜色组合缓存，换配色自然换纹理）。
watch(
  () => theme.current,
  () => graph?.applyPalette(palette.value),
);

function onKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    emit("close");
  }
}

/** 总览条文案：X/Y 篇已抽 · 排队 · 失败（分母 = 进过队列的篇数）。 */
const statusText = computed(() => {
  const status = state.status;
  if (!status) {
    return "";
  }
  const queued = status.done + status.pending + status.running + status.failed;
  const parts = [`已抽 ${status.done} / ${queued} 篇`];
  if (status.pending + status.running > 0) {
    parts.push(`排队中 ${status.pending + status.running}`);
  }
  if (status.failed > 0) {
    parts.push(`失败 ${status.failed}`);
  }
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

/** 搜索：精确匹配归一名优先，其次子串；找到就聚焦。 */
function searchAndFocus() {
  const query = search.value.trim().toLowerCase();
  if (!query || !graph || !data) {
    return;
  }
  const target =
    data.nodes.find((node) => node.name.toLowerCase() === query) ??
    data.nodes.find((node) => node.name.toLowerCase().includes(query));
  if (!target) {
    state.error = `没有找到包含「${search.value}」的实体`;
    return;
  }
  state.error = "";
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

/** 溢出护栏量尺寸用（也是临时基准驱动的入口）。 */
defineExpose({
  graphRef: () => graph,
});
</script>

<template>
  <div class="brain-view" data-testid="brain-view">
    <header class="bv-header">
      <h2 class="bv-title" title="科研大脑 · 全库知识图谱">科研大脑 · 全库知识图谱</h2>
      <input
        v-model="search"
        class="bv-search"
        type="search"
        placeholder="搜索实体，回车聚焦"
        aria-label="搜索实体"
        data-testid="brain-search"
        @keydown.enter.prevent="searchAndFocus"
      />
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
      <div ref="container" class="bv-graph" data-testid="brain-graph"></div>
      <div ref="card" class="bv-card" hidden></div>
      <div ref="banner" class="bv-banner" hidden></div>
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

.bv-search {
  flex: 1;
  max-width: 320px;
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
}

.bv-graph {
  position: absolute;
  inset: 0;
  cursor: grab;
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

.bv-banner {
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
