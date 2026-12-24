<script setup lang="ts">
/**
 * 单页渲染组件：按需渲染（IntersectionObserver，视口外不渲染）+ canvas 出图
 * + 可选中文字的 textLayer（T4.5）。scale 变化时重渲染。
 */
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { PageViewport } from "pdfjs-dist";
import { pdfjsLib } from "../../reader/pdfjs";

/** PdfPage 组件依赖的页对象结构（PDFPageProxy 的结构子集，便于测试 mock）。 */
export interface RenderablePage {
  pageNumber: number;
  getViewport(params: { scale: number }): PageViewport;
  render(params: { canvas: HTMLCanvasElement; viewport: PageViewport }): { promise: Promise<void> };
  /** 文本内容（textLayer 用；缺失则跳过文本层，仅出图）。 */
  streamTextContent?: () => ReadableStream;
  /** 整页的文字片段（AI 取页文本用；缺失则按没有文本处理）。 */
  getTextContent?: () => Promise<{ items: unknown[] }>;
  cleanup(): void;
}

const props = defineProps<{
  /** 按需取页对象（连续模式下全部页只有进入视口才会真正 getPage+渲染）。 */
  getPage: (pageNumber: number) => Promise<RenderablePage>;
  pageNumber: number;
  scale: number;
}>();

const emit = defineEmits<{
  /** 首次渲染完成 */
  rendered: [pageNumber: number];
  /** 进入视口（父组件据此更新当前页码） */
  visible: [pageNumber: number];
}>();

const rootEl = ref<HTMLDivElement | null>(null);
const canvasEl = ref<HTMLCanvasElement | null>(null);
const rendering = ref(false);
/** 是否已渲染出图（未渲染时显示占位尺寸）。 */
const rendered = ref(false);
/** 占位尺寸（getPage 后即知，无需渲染）。 */
const placeholderSize = ref<{ width: number; height: number } | null>(null);

let observer: IntersectionObserver | null = null;
let pageRef: RenderablePage | null = null;

onMounted(() => {
  void prepare();
  if (typeof IntersectionObserver === "undefined") {
    // 测试/老环境兜底：直接渲染。
    void render();
  } else {
    // 视口上下各预渲染半屏。
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            emit("visible", props.pageNumber);
            void render();
          }
        }
      },
      { rootMargin: "50% 0px 50% 0px" },
    );
    if (rootEl.value) {
      observer.observe(rootEl.value);
    }
  }
});

onBeforeUnmount(() => {
  observer?.disconnect();
  observer = null;
  pageRef?.cleanup();
});

// 缩放变化：重渲染（若曾经可见过）。
watch(
  () => props.scale,
  () => {
    if (rendered.value || pageRef) {
      rendered.value = false;
      void render();
    }
  },
);

/** 取页对象并算占位尺寸。 */
async function prepare() {
  const page = await props.getPage(props.pageNumber);
  if (!rootEl.value) {
    return; // 组件已卸载
  }
  pageRef = page;
  const viewport = page.getViewport({ scale: props.scale });
  placeholderSize.value = { width: viewport.width, height: viewport.height };
}

async function render() {
  const canvas = canvasEl.value;
  if (!canvas || rendering.value) {
    return;
  }
  rendering.value = true;
  try {
    const page = pageRef ?? (await props.getPage(props.pageNumber));
    pageRef = page;
    const viewport = page.getViewport({ scale: props.scale });
    placeholderSize.value = { width: viewport.width, height: viewport.height };
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;
    await page.render({ canvas, viewport }).promise;
    rendered.value = true;
    emit("rendered", props.pageNumber);
    // 文本层（T4.5）：失败只影响选中，不影响出图。
    await renderTextLayer(page, viewport);
  } finally {
    rendering.value = false;
  }
}

const textLayerEl = ref<HTMLElement | null>(null);

async function renderTextLayer(page: RenderablePage, viewport: PageViewport) {
  const mount = textLayerEl.value;
  if (!mount || typeof page.streamTextContent !== "function") {
    return;
  }
  try {
    mount.replaceChildren();
    const layer = new pdfjsLib.TextLayer({
      textContentSource: page.streamTextContent(),
      container: mount,
      viewport,
    });
    await layer.render();
  } catch {
    // 文本层是增强功能，静默降级。
  }
}
</script>

<template>
  <div
    ref="rootEl"
    class="pdf-page"
    :data-testid="`pdf-page-${pageNumber}`"
    :data-page-number="pageNumber"
    :data-rendered="rendered"
  >
    <div
      class="page-placeholder"
      :style="{
        width: placeholderSize ? `${Math.floor(placeholderSize.width)}px` : '600px',
        height: placeholderSize ? `${Math.floor(placeholderSize.height)}px` : '800px',
      }"
    >
      <canvas v-show="rendered" ref="canvasEl" class="page-canvas"></canvas>
      <span v-if="!rendered" class="placeholder-label">{{ pageNumber }}</span>
      <!-- 文本选择层（pdf.js TextLayer，官方 .textLayer 样式见 style.css） -->
      <div ref="textLayerEl" class="textLayer text-layer-mount"></div>
      <!-- 页内原位备注（T7.1）：父组件按页填入备注框，位置用比例、缩放不挪位 -->
      <slot name="overlay" :page-number="pageNumber"></slot>
    </div>
  </div>
</template>

<style scoped>
.pdf-page {
  position: relative;
  margin: 0 auto 12px;
}

.page-placeholder {
  position: relative;
  margin: 0 auto;
  background: #fff;
  box-shadow: 0 1px 6px rgba(0, 0, 0, 0.25);
}

.page-canvas {
  display: block;
}

.placeholder-label {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #bbb;
  font-size: 28px;
}

/* 定位与基准样式在全局 .textLayer（官方规则），这里只补挂载尺寸 */
.text-layer-mount {
  position: absolute;
  inset: 0;
}
</style>
