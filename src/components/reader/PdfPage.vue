<script setup lang="ts">
/**
 * 单页渲染组件：canvas 出图 + 文本层挂载点（T4.5 接入 textLayer）。
 * scale 变化时重渲染。
 */
import { onMounted, onUnmounted, ref, watch } from "vue";
import type { PageViewport } from "pdfjs-dist";

/** PdfPage 组件依赖的页对象结构（PDFPageProxy 的结构子集，便于测试 mock）。 */
export interface RenderablePage {
  pageNumber: number;
  getViewport(params: { scale: number }): PageViewport;
  render(params: { canvas: HTMLCanvasElement; viewport: PageViewport }): { promise: Promise<void> };
  cleanup(): void;
}

const props = defineProps<{
  page: RenderablePage;
  scale: number;
}>();

const emit = defineEmits<{
  /** 首次渲染完成（性能打点用） */
  rendered: [pageNumber: number];
}>();

const canvasEl = ref<HTMLCanvasElement | null>(null);
const rendering = ref(false);

onMounted(() => void render());

watch(
  () => props.scale,
  () => void render(),
);

onUnmounted(() => {
  // 释放该页缓存的对象（共享字体等由文档级管理，不受影响）。
  props.page.cleanup();
});

async function render() {
  const canvas = canvasEl.value;
  if (!canvas || rendering.value) {
    return;
  }
  rendering.value = true;
  try {
    const viewport = props.page.getViewport({ scale: props.scale });
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;
    await props.page.render({ canvas, viewport }).promise;
    if (props.page.pageNumber === 1) {
      emit("rendered", 1);
    }
  } finally {
    rendering.value = false;
  }
}
</script>

<template>
  <div class="pdf-page" :data-testid="`pdf-page-${page.pageNumber}`">
    <canvas ref="canvasEl" class="page-canvas"></canvas>
    <!-- T4.5：文本选择层挂载点 -->
    <div class="text-layer-mount"></div>
  </div>
</template>

<style scoped>
.pdf-page {
  position: relative;
  margin: 0 auto 12px;
  background: #fff;
  box-shadow: 0 1px 6px rgba(0, 0, 0, 0.25);
}

.page-canvas {
  display: block;
}

.text-layer-mount {
  position: absolute;
  inset: 0;
  pointer-events: none;
}
</style>
