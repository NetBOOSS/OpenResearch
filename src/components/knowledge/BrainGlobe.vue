<script setup lang="ts">
/**
 * 「地球情报网」式大脑画布（v0.4 R2/T1）：globe.ts 引擎的 Vue 壳。
 *
 * 主题（深空 / 浅空两套配色）跟应用走；悬停 / 选中的坐标是宿主相对坐标。
 * 宿主（科研大脑全库视图 / 知识 3D 全屏）负责悬停卡片、详情面板与状态条文案。
 */
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { theme } from "../../theme";
import {
  GLOBE_DARK,
  GLOBE_LIGHT,
  GlobeEngine,
  type GlobeData,
  type GlobeNode,
  type GlobePalette,
} from "./globe";

const props = defineProps<{ graph: GlobeData }>();
const emit = defineEmits<{
  status: [text: string];
  hover: [node: GlobeNode | null, x: number, y: number];
  select: [node: GlobeNode | null];
}>();

const host = ref<HTMLElement | null>(null);
const canvas = ref<HTMLCanvasElement | null>(null);
let engine: GlobeEngine | null = null;

function palette(): GlobePalette {
  return theme.current === "light" ? GLOBE_LIGHT : GLOBE_DARK;
}

onMounted(() => {
  if (!host.value || !canvas.value) return;
  engine = new GlobeEngine(
    host.value,
    canvas.value,
    props.graph,
    {
      onStatus: (text) => emit("status", text),
      onHover: (node, x, y) => emit("hover", node, x, y),
      onSelect: (node) => emit("select", node),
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
  (graph) => engine?.setData(graph),
);

watch(
  () => theme.current,
  () => engine?.setPalette(palette()),
);

defineExpose({
  ignite: (query: string) => engine?.ignite(query),
  focusNode: (key: string) => engine?.focusNode(key),
  reset: () => engine?.reset(),
  engine: () => engine,
});
</script>

<template>
  <div ref="host" class="globe-host" data-testid="brain-globe">
    <canvas ref="canvas"></canvas>
  </div>
</template>

<style scoped>
.globe-host {
  position: absolute;
  inset: 0;
  overflow: hidden;
  cursor: grab;
  touch-action: none;
}

.globe-host canvas {
  position: absolute;
  inset: 0;
}
</style>
