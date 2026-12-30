<script setup lang="ts">
/**
 * 「知识」标签页里的 2D 力导向小图（四期 M2）：d3-force 算布局，canvas 自绘。
 * 窄栏自适应（尺寸跟着容器走）；节点按提及数定大小；悬停出「实体名 · 度数」
 * 气泡并把邻边描亮。交互刻意克制——聚焦 / 搜索留给「2D 全屏」视图。
 */
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  type Simulation,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from "d3-force";
import type { Subgraph } from "../../api/brain";

interface KGNode extends SimulationNodeDatum {
  id: number;
  name: string;
  nameZh?: string;
  weight: number;
  degree: number;
}

interface KGLink extends SimulationLinkDatum<KGNode> {
  source: KGNode;
  target: KGNode;
}

const props = defineProps<{ graph: Subgraph }>();
const emit = defineEmits<{
  hover: [{ name: string; degree: number } | null];
  /** 点了节点（v0.4 R2/T2：接知识详情面板）。 */
  select: [id: number];
}>();

const host = ref<HTMLElement | null>(null);
const canvas = ref<HTMLCanvasElement | null>(null);
const tip = ref<{ x: number; y: number; name: string; degree: number } | null>(null);

let simulation: Simulation<KGNode, KGLink> | null = null;
let nodes: KGNode[] = [];
let links: KGLink[] = [];
let width = 300;
let height = 220;
let hovered: KGNode | null = null;
let resizeObserver: ResizeObserver | null = null;

function rebuild(graph: Subgraph) {
  const degree = new Map<number, number>();
  for (const edge of graph.edges) {
    degree.set(edge.subjectId, (degree.get(edge.subjectId) ?? 0) + 1);
    degree.set(edge.objectId, (degree.get(edge.objectId) ?? 0) + 1);
  }
  nodes = graph.nodes.map((node) => ({
    id: node.id,
    name: node.name,
    nameZh: node.nameZh,
    weight: Math.sqrt(node.mentionCount),
    degree: degree.get(node.id) ?? 0,
    x: width / 2 + (Math.random() - 0.5) * 60,
    y: height / 2 + (Math.random() - 0.5) * 60,
  }));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  links = graph.edges
    .map((edge) => ({
      source: byId.get(edge.subjectId),
      target: byId.get(edge.objectId),
    }))
    .filter(
      (link): link is { source: KGNode; target: KGNode } =>
        link.source !== undefined && link.target !== undefined,
    )
    .map((link) => ({ ...link }));

  simulation?.stop();
  simulation = forceSimulation(nodes)
    .force(
      "link",
      forceLink<KGNode, KGLink>(links)
        .id((node) => node.id)
        .distance(38),
    )
    .force("charge", forceManyBody().strength(-55))
    .force("collide", forceCollide(9))
    .force("box", () => {
      // 软边界：把出界的节点拉回画布（比 forceX/forceY 温和）。
      for (const node of nodes) {
        node.x = Math.max(12, Math.min(width - 12, node.x ?? 0));
        node.y = Math.max(12, Math.min(height - 12, node.y ?? 0));
      }
    })
    .on("tick", draw);
}

function draw() {
  const element = canvas.value;
  if (!element) {
    return;
  }
  const context = element.getContext("2d");
  if (!context) {
    return;
  }
  const dpr = window.devicePixelRatio || 1;
  if (element.width !== Math.round(width * dpr) || element.height !== Math.round(height * dpr)) {
    element.width = Math.round(width * dpr);
    element.height = Math.round(height * dpr);
  }
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, width, height);
  const styles = getComputedStyle(element);
  const nodeColor = styles.getPropertyValue("--kg-node").trim() || "rgba(127,127,127,0.85)";
  const hotColor = styles.getPropertyValue("--kg-hot").trim() || "#fbbf24";

  for (const link of links) {
    const hot = hovered !== null && (link.source === hovered || link.target === hovered);
    context.strokeStyle = hot
      ? hotColor
      : styles.getPropertyValue("--kg-edge").trim() || "rgba(127,127,127,0.25)";
    context.lineWidth = hot ? 1.4 : 0.7;
    context.beginPath();
    context.moveTo(link.source.x ?? 0, link.source.y ?? 0);
    context.lineTo(link.target.x ?? 0, link.target.y ?? 0);
    context.stroke();
  }
  for (const node of nodes) {
    const radius = 2.5 + node.weight * 0.9 + Math.min(node.degree, 8) * 0.35;
    context.fillStyle = node === hovered ? hotColor : nodeColor;
    context.beginPath();
    context.arc(node.x ?? 0, node.y ?? 0, radius, 0, Math.PI * 2);
    context.fill();
  }
}

function nodeAt(x: number, y: number): KGNode | null {
  let best: KGNode | null = null;
  let bestDistance = 14;
  for (const node of nodes) {
    const distance = Math.hypot((node.x ?? 0) - x, (node.y ?? 0) - y);
    const radius = 3 + node.weight * 0.9 + Math.min(node.degree, 8) * 0.35;
    if (distance < Math.max(radius + 5, bestDistance)) {
      best = node;
      bestDistance = distance;
    }
  }
  return best;
}

function onPointerMove(event: PointerEvent) {
  const element = canvas.value;
  if (!element) {
    return;
  }
  const rect = element.getBoundingClientRect();
  hovered = nodeAt(event.clientX - rect.left, event.clientY - rect.top);
  element.style.cursor = hovered ? "pointer" : "default";
  if (hovered) {
    tip.value = {
      x: Math.min((hovered.x ?? 0) + 10, width - 170),
      y: Math.max(12, (hovered.y ?? 0) - 26),
      name:
        hovered.nameZh && hovered.nameZh !== hovered.name
          ? `${hovered.name} · ${hovered.nameZh}`
          : hovered.name,
      degree: hovered.degree,
    };
    emit("hover", { name: hovered.name, degree: hovered.degree });
  } else {
    tip.value = null;
    emit("hover", null);
  }
  draw();
}

function onPointerLeave() {
  hovered = null;
  tip.value = null;
  emit("hover", null);
  draw();
}

/** 点了节点：交给宿主开知识详情面板（v0.4 R2/T2）。 */
function onClick(event: MouseEvent) {
  const element = canvas.value;
  if (!element) {
    return;
  }
  const rect = element.getBoundingClientRect();
  const node = nodeAt(event.clientX - rect.left, event.clientY - rect.top);
  if (node) {
    emit("select", node.id);
  }
}

onMounted(() => {
  const element = host.value;
  if (element && typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => {
      const rect = element.getBoundingClientRect();
      width = Math.max(160, rect.width);
      height = Math.max(140, rect.height);
      draw();
    });
    resizeObserver.observe(element);
  }
  rebuild(props.graph);
});

watch(
  () => props.graph,
  (graph) => rebuild(graph),
  { deep: false },
);

onBeforeUnmount(() => {
  simulation?.stop();
  resizeObserver?.disconnect();
});
</script>

<template>
  <div ref="host" class="kg-mini" data-testid="kg-mini-graph">
    <canvas
      ref="canvas"
      @pointermove="onPointerMove"
      @pointerleave="onPointerLeave"
      @click="onClick"
    ></canvas>
    <div v-if="tip" class="kg-tip mono" :style="{ left: `${tip.x}px`, top: `${tip.y}px` }">
      {{ tip.name }} · 度 {{ tip.degree }}
    </div>
  </div>
</template>

<style scoped>
.kg-mini {
  position: relative;
  width: 100%;
  height: 220px;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg, 4px);
  overflow: hidden;
  background: var(--surface);
}

.kg-mini canvas {
  display: block;
  width: 100%;
  height: 100%;
}

.kg-tip {
  position: absolute;
  z-index: 2;
  max-width: 200px;
  padding: 3px 8px;
  font-size: var(--text-xs, 12px);
  color: var(--fg);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg, 4px);
  pointer-events: none;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
