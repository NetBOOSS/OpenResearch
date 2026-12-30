<script setup lang="ts">
/**
 * 2D 图谱画布的 Vue 壳（v0.4.6 科研大脑 3D→2D）。
 *
 * 只接收 `GraphViewData`，不 import Tauri API、不访问数据库；悬停卡片与实体详情仍由宿主
 * 画。画布自己负责：平移缩放、节点 / 边命中、谓词浮层、分类图例和性能读数。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { theme } from "../../theme";
import {
  GRAPH2D_DARK,
  GRAPH2D_LIGHT,
  Graph2dEngine,
  type Graph2dMetrics,
  type Graph2dPalette,
} from "./graph2d";
import {
  GRAPH_CATEGORY_COLORS,
  GRAPH_CATEGORY_LABELS,
  dualName,
  edgeReadOnly,
  graphCategories,
  type GraphViewData,
  type GraphViewEdge,
  type GraphViewNode,
} from "./graphView";

const props = defineProps<{ graph: GraphViewData }>();
const emit = defineEmits<{
  status: [text: string];
  hover: [node: GraphViewNode | null, x: number, y: number];
  select: [node: GraphViewNode | null];
  "select-edge": [edge: GraphViewEdge | null];
}>();

const host = ref<HTMLElement | null>(null);
const canvas = ref<HTMLCanvasElement | null>(null);
const selectedEdge = ref<GraphViewEdge | null>(null);
const selectedEdgePoint = ref({ x: 0, y: 0 });
let engine: Graph2dEngine | null = null;

const legend = computed(() => graphCategories(props.graph));

const nodeByKey = computed(() => new Map(props.graph.nodes.map((node) => [node.key, node])));

const edgeNames = computed(() => {
  const edge = selectedEdge.value;
  if (!edge) return { source: "", target: "" };
  const source = nodeByKey.value.get(edge.source);
  const target = nodeByKey.value.get(edge.target);
  return {
    source: source ? dualName(source) : edge.source,
    target: target ? dualName(target) : edge.target,
  };
});

const popoverStyle = computed(() => {
  const point = selectedEdgePoint.value;
  const width = 280;
  const height = 94;
  const hostWidth = host.value?.clientWidth ?? 600;
  const hostHeight = host.value?.clientHeight ?? 400;
  return {
    left: `${Math.min(point.x + 14, Math.max(8, hostWidth - width - 8))}px`,
    top: `${Math.min(point.y + 14, Math.max(8, hostHeight - height - 8))}px`,
  };
});

function palette(): Graph2dPalette {
  return theme.current === "light" ? GRAPH2D_LIGHT : GRAPH2D_DARK;
}

function clearEdge(): void {
  selectedEdge.value = null;
}

function onSelectEdge(edge: GraphViewEdge | null, x: number, y: number): void {
  selectedEdge.value = edge;
  selectedEdgePoint.value = { x, y };
  emit("select-edge", edge);
}

function onSelect(node: GraphViewNode | null): void {
  if (node) clearEdge();
  emit("select", node);
}

onMounted(() => {
  if (!host.value || !canvas.value) return;
  engine = new Graph2dEngine(
    host.value,
    canvas.value,
    props.graph,
    {
      onStatus: (text) => emit("status", text),
      onHover: (node, x, y) => emit("hover", node, x, y),
      onSelect: (node) => onSelect(node),
      onSelectEdge: (edge, x, y) => onSelectEdge(edge, x, y),
    },
    palette(),
  );
});

onBeforeUnmount(() => {
  engine?.dispose();
  engine = null;
});

watch(
  () => props.graph,
  (graph) => {
    clearEdge();
    engine?.setData(graph);
  },
);

watch(
  () => theme.current,
  () => engine?.setPalette(palette()),
);

defineExpose({
  ignite: (query: string) => {
    clearEdge();
    engine?.ignite(query);
  },
  focusNode: (key: string) => {
    clearEdge();
    engine?.focusNode(key);
  },
  reset: () => {
    clearEdge();
    engine?.reset();
  },
  clearEdgeSelection: () => {
    clearEdge();
    engine?.clearHover();
  },
  isDefaultView: () => engine?.isDefaultView() ?? true,
  metrics: (): Graph2dMetrics | null => engine?.getMetrics() ?? null,
  screenPosition: (key: string) => engine?.screenPosition(key) ?? null,
  edgeAnchor: (key: string) => engine?.edgeAnchor(key) ?? null,
  engine: () => engine,
});
</script>

<template>
  <div ref="host" class="g2-host" data-testid="graph-2d">
    <canvas ref="canvas"></canvas>
    <div v-if="legend.length > 0" class="g2-legend" data-testid="graph-legend">
      <span v-for="category in legend" :key="category" class="g2-legend-item">
        <i class="g2-legend-dot" :style="{ backgroundColor: GRAPH_CATEGORY_COLORS[category] }"></i>
        {{ GRAPH_CATEGORY_LABELS[category] }}
      </span>
    </div>
    <div
      v-if="selectedEdge"
      class="g2-edge-popover"
      :style="popoverStyle"
      data-testid="graph-edge-detail"
      role="status"
    >
      <div class="g2-edge-predicate" data-testid="graph-edge-predicate">
        {{ selectedEdge.predicate }}
      </div>
      <div class="g2-edge-body" data-testid="graph-edge-endpoints">
        {{ edgeNames.source }} → {{ edgeNames.target }}
      </div>
      <div class="g2-edge-meta mono">
        <span v-if="edgeReadOnly(selectedEdge)" data-testid="graph-edge-readonly"
          >全库合并边 · 只读</span
        >
        <span v-else>关系 #{{ selectedEdge.relationId }} · 可在图谱列表编辑</span>
        <span v-if="selectedEdge.confidence != null">
          · 置信度 {{ selectedEdge.confidence.toFixed(2) }}</span
        >
      </div>
    </div>
    <p class="g2-hint mono" data-testid="graph-2d-hint">拖动平移 · 滚轮缩放 · 点边看谓词</p>
  </div>
</template>

<style scoped>
.g2-host {
  position: absolute;
  inset: 0;
  overflow: hidden;
  cursor: grab;
  touch-action: none;
  background: var(--bg);
}

.g2-host canvas {
  position: absolute;
  inset: 0;
}

.g2-legend {
  position: absolute;
  top: 12px;
  left: 14px;
  z-index: 4;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  max-width: min(460px, 72%);
  padding: 6px 9px;
  font-size: var(--text-xs, 12px);
  color: var(--fg-2);
  background: color-mix(in srgb, var(--bg) 88%, transparent);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg, 4px);
  pointer-events: none;
}

.g2-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}

.g2-legend-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
}

.g2-edge-popover {
  position: absolute;
  z-index: 8;
  width: 280px;
  max-width: calc(100% - 16px);
  padding: 9px 11px;
  color: var(--fg);
  background: var(--bg);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg, 4px);
  box-shadow: 0 10px 28px -18px var(--panel-glow, rgba(0, 0, 0, 0.35));
  pointer-events: none;
}

.g2-edge-predicate {
  font-family: var(--font-mono, monospace);
  font-size: 12px;
  font-weight: 600;
}

.g2-edge-body {
  margin-top: 3px;
  overflow: hidden;
  font-size: var(--text-xs, 12px);
  color: var(--fg-2);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.g2-edge-meta {
  margin-top: 5px;
  font-size: 10px;
  color: var(--muted);
}

.g2-hint {
  position: absolute;
  left: 14px;
  bottom: 12px;
  z-index: 3;
  margin: 0;
  font-size: 10px;
  letter-spacing: 0.08em;
  color: var(--muted);
  white-space: nowrap;
  pointer-events: none;
}
</style>
