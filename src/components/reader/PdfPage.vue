<script setup lang="ts">
/**
 * 单页渲染组件：按需渲染（IntersectionObserver，视口外不渲染）+ canvas 出图
 * + 可选中文字的 textLayer（T4.5）。
 *
 * scale 变化时：占位尺寸立刻跟着新比例走；已经出过图的页，旧图是按旧比例画的，不能留——
 * 在视口里的马上重画，不在视口里的等它滚回来再画。
 */
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { PageViewport } from "pdfjs-dist";
import type { PDFPageProxy } from "pdfjs-dist";
import "../../reader/pdfjsViewerSetup";
import { TextLayerBuilder } from "pdfjs-dist/web/pdf_viewer.mjs";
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

const props = withDefaults(
  defineProps<{
    /** 按需取页对象（连续模式下全部页只有进入视口才会真正 getPage+渲染）。 */
    getPage: (pageNumber: number) => Promise<RenderablePage>;
    pageNumber: number;
    scale: number;
    /**
     * 要不要画 pdf.js 文本层（默认画：划选、底色、搜索都靠它）。并排译文的右栏不画——
     * 那一栏可选的文字是译文块自己（R5-B/B1），透明的原文层垫在下面只会让一次拖选
     * 抓到两份文字。
     */
    textLayer?: boolean;
  }>(),
  { textLayer: true },
);

const emit = defineEmits<{
  /** 首次渲染完成 */
  rendered: [pageNumber: number];
  /**
   * 文本层画好了（三期 R4/T5）：上层据此把这一页的底色与文字备注重打一遍。
   * 缩放后文本层是重新生成的，所以每次渲染都会发。
   */
  textlayer: [pageNumber: number, layer: HTMLElement];
}>();

const rootEl = ref<HTMLDivElement | null>(null);
const canvasEl = ref<HTMLCanvasElement | null>(null);
const rendering = ref(false);
/** 是否已渲染出图（未渲染时显示占位尺寸）。 */
const rendered = ref(false);
/** 占位尺寸（getPage 后即知，无需渲染）。 */
const placeholderSize = ref<{ width: number; height: number } | null>(null);
/** 这页此刻露在滚动区里（IntersectionObserver 最近一次的判定）；没有观察器的环境里当作一直在。 */
const inView = ref(false);

let observer: IntersectionObserver | null = null;
let pageRef: RenderablePage | null = null;
let textLayerBuilder: {
  cancel(): void;
  div: HTMLElement;
} | null = null;

onMounted(() => {
  void prepare();
  if (typeof IntersectionObserver === "undefined") {
    // 测试/老环境兜底：直接渲染。
    inView.value = true;
    void render();
  } else {
    // 页面会被滚动区裁剪，rootMargin 伸不出去：这个判定实际就是「露在滚动区里」。
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          inView.value = entry.isIntersecting;
          if (entry.isIntersecting) {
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
  textLayerBuilder?.cancel();
  textLayerBuilder = null;
  pageRef?.cleanup();
});

// 缩放变化：占位尺寸跟着新比例走；已经出过图的页收掉旧图，在视口里的马上重画。
watch(
  () => props.scale,
  () => {
    refreshPlaceholder();
    if (!rendered.value) {
      return;
    }
    rendered.value = false;
    if (inView.value) {
      void render();
    }
  },
);

/** 按当前比例算占位尺寸（页对象还没取到时什么都不做，取到时会算）。 */
function refreshPlaceholder() {
  if (!pageRef) {
    return;
  }
  const viewport = pageRef.getViewport({ scale: props.scale });
  placeholderSize.value = { width: viewport.width, height: viewport.height };
}

/** 取页对象并算占位尺寸。 */
async function prepare() {
  const page = await props.getPage(props.pageNumber);
  if (!rootEl.value) {
    return; // 组件已卸载
  }
  pageRef = page;
  refreshPlaceholder();
}

async function render() {
  const canvas = canvasEl.value;
  if (!canvas || rendering.value) {
    return;
  }
  rendering.value = true;
  const scale = props.scale;
  try {
    const page = pageRef ?? (await props.getPage(props.pageNumber));
    pageRef = page;
    const viewport = page.getViewport({ scale });
    placeholderSize.value = { width: viewport.width, height: viewport.height };
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;
    await page.render({ canvas, viewport }).promise;
    // 画的过程中缩放又变了：这张图是按旧比例画的，已经过期，不亮出来。
    if (scale === props.scale) {
      rendered.value = true;
      emit("rendered", props.pageNumber);
      // 文本层（T4.5）：失败只影响选中，不影响出图。
      await renderTextLayer(page, viewport);
    }
  } finally {
    rendering.value = false;
    if (scale !== props.scale && inView.value && !rendered.value) {
      void render();
    }
  }
}

const textLayerEl = ref<HTMLElement | null>(null);

async function renderTextLayer(page: RenderablePage, viewport: PageViewport) {
  const mount = textLayerEl.value;
  if (!props.textLayer || !mount || typeof page.streamTextContent !== "function") {
    return;
  }
  try {
    textLayerBuilder?.cancel();
    textLayerBuilder = null;
    if (import.meta.env.MODE === "test") {
      mount.replaceChildren();
      mount.style.setProperty("--total-scale-factor", String(viewport.scale));
      const layer = new pdfjsLib.TextLayer({
        textContentSource: page.streamTextContent(),
        container: mount,
        viewport,
      });
      await layer.render();
      emit("textlayer", props.pageNumber, mount);
      return;
    }
    // 用官方 TextLayerBuilder，而不是裸 TextLayer：它会补 endOfContent 与选区监听，
    // 这正是「选中文字越出页/容器」缺的那一层。
    const builder = new TextLayerBuilder({ pdfPage: page as unknown as PDFPageProxy });
    builder.div = mount as HTMLDivElement;
    mount.className = "textLayer text-layer-mount";
    await builder.render({
      viewport,
      images: null,
    } as unknown as Parameters<typeof builder.render>[0]);
    textLayerBuilder = builder;
    mount.style.setProperty("--total-scale-factor", String(viewport.scale));
    emit("textlayer", props.pageNumber, mount);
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
      <!-- 文本选择层（pdf.js TextLayer，官方 .textLayer 样式见 style.css）；
           不要文本层的页（并排译文栏）连挂载点都不留。
           lang="und"（语言未知）：pdf.js 量每个片段的字宽时用的是自己的一张画布，不带语言，
           sans-serif 解析成系统默认字体（macOS 上是 Arial / Helvetica）；页面是 <html lang="zh-CN">，
           同一个 sans-serif 在 DOM 里解析成 PingFang SC，比 Arial 宽一成——文本层就比纸面上的字
           越走越宽，一行排到行尾多出十几二十像素，凡按文本层量的盒子（底色、备注角标、搜索命中、
           知识跳转的底色、选区）都伸出文字右缘（v0.4.5 验收第 4 条）。挂上「语言未知」让两处
           解析成同一套字体，文本层的片段就贴回纸面的字。 -->
      <div v-if="textLayer" ref="textLayerEl" class="textLayer text-layer-mount" lang="und"></div>
      <!-- 页内原位备注（T7.1）：父组件按页填入备注框，位置用比例、缩放不挪位。
           inView：这一页此刻露在滚动区里（按需渲染的同一个判定）——译文覆盖层（三期 R3/T1）只在露出来时才挂；
           rendered：这一页的图此刻是不是画着的（缩放后重画的那一段是 false）——画在页盒里的东西据此先收 -->
      <slot name="overlay" :page-number="pageNumber" :in-view="inView" :rendered="rendered"></slot>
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
