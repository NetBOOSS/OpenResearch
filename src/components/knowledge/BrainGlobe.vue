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
  /** 镜头在不在原位（缩放 1、平移 0）：宿主用它定 Esc 先退镜头还是先关视图。 */
  isDefaultView: () => engine?.isDefaultView() ?? true,
  engine: () => engine,
});
</script>

<template>
  <div ref="host" class="globe-host" data-testid="brain-globe">
    <canvas ref="canvas"></canvas>
    <!-- 手势提示（五期 B1）：平移是 Shift + 拖，不写出来没人知道。 -->
    <p class="globe-hint mono" data-testid="globe-hint">拖动旋转 · 滚轮缩放 · Shift+拖动平移</p>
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

/* 原型 page-8 的 .brain-hint：左下角一行小字，不挡指针。 */
.globe-hint {
  position: absolute;
  left: 14px;
  bottom: 12px;
  z-index: 1;
  margin: 0;
  font-size: 10px;
  letter-spacing: 0.08em;
  color: var(--muted);
  white-space: nowrap;
  pointer-events: none;
}
</style>
