<script setup lang="ts">
/**
 * PDF 阅读器（T4.1：加载与首页出图；后续任务补齐翻页/缩放/书签/进度/文本选择）。
 *
 * 性能打点：字节加载 / 文档解析 / 首页渲染 三段耗时写入隐藏 DOM，
 * 供验收实测读取（data-testid="perf-timing"）。
 */
import { computed, onMounted, onUnmounted, ref, shallowRef } from "vue";
import PdfPage from "./PdfPage.vue";
import type { PdfDocument, PdfPage as PdfPageProxy } from "../../reader/pdfjs";
import { loadPdf } from "../../reader/pdfjs";
import type { PaperRecord } from "../../api/library";
const props = defineProps<{
  paper: PaperRecord;
  /** dev/性能实测通道：直接从 URL 取字节（绕过 Tauri IPC），仅浏览器调试用 */
  devSourceUrl?: string;
}>();

const emit = defineEmits<{
  close: [];
}>();

// pdf.js 对象必须 shallowRef：深度 reactive 代理会破坏其内部私有字段。
const pdfDoc = shallowRef<PdfDocument | null>(null);
let pdfDestroy: (() => Promise<void>) | null = null;
const currentPageObj = shallowRef<PdfPageProxy | null>(null);
const loading = ref(true);
const errorMessage = ref("");
/** open() 的起点（首页渲染完成时结算 renderMs）。 */
const openStart = ref<number | null>(null);

/** 页码（1 起；打开时恢复上次阅读位置，超界钳制）。 */
const currentPageNumber = ref(1);

/** 性能打点（毫秒）。 */
const perf = ref({ loadMs: 0, parseMs: 0, renderMs: 0 });

const perfSummary = computed(
  () =>
    `load=${perf.value.loadMs}ms parse=${perf.value.parseMs}ms render=${perf.value.renderMs}ms total=${
      perf.value.loadMs + perf.value.parseMs + perf.value.renderMs
    }ms`,
);

onMounted(() => void open());

onUnmounted(() => {
  void pdfDestroy?.();
});

async function open() {
  const t0 = performance.now();
  openStart.value = t0;
  try {
    let bytes: ArrayBuffer;
    if (props.devSourceUrl) {
      bytes = await (await fetch(props.devSourceUrl)).arrayBuffer();
    } else {
      const { readPaper } = await import("../../api/library");
      bytes = await readPaper(props.paper.id);
    }
    const t1 = performance.now();
    perf.value.loadMs = Math.round(t1 - t0);

    const loaded = await loadPdf(bytes);
    const t2 = performance.now();
    perf.value.parseMs = Math.round(t2 - t1);
    pdfDoc.value = loaded.doc;
    pdfDestroy = loaded.destroy;
    const doc = loaded.doc;

    const restored = Math.min(Math.max(props.paper.currentPage || 1, 1), Math.max(doc.numPages, 1));
    currentPageNumber.value = restored;
    currentPageObj.value = await doc.getPage(restored);
    loading.value = false;
  } catch (e) {
    errorMessage.value = `PDF 加载失败：${String(e)}`;
    loading.value = false;
  }
}

/** PdfPage 首次渲染完成：结算首页出图耗时。 */
function onRendered() {
  if (perf.value.renderMs === 0 && openStart.value !== null) {
    perf.value.renderMs = Math.round(performance.now() - openStart.value);
  }
}
</script>

<template>
  <section class="pdf-reader">
    <header class="reader-toolbar">
      <button type="button" class="back-btn" data-testid="reader-close" @click="emit('close')">
        ← 返回列表
      </button>
      <span class="reader-title">
        {{ paper.title.trim() !== "" ? paper.title : "（未命名）" }}
      </span>
      <span class="page-indicator" data-testid="page-indicator">
        {{ currentPageNumber }} / {{ pdfDoc?.numPages ?? "…" }}
      </span>
    </header>

    <div v-if="loading" class="reader-state" data-testid="reader-loading">加载中…</div>
    <div v-else-if="errorMessage !== ''" class="reader-state error" data-testid="reader-error">
      {{ errorMessage }}
    </div>
    <div v-else class="reader-scroll" data-testid="reader-scroll">
      <PdfPage
        v-if="currentPageObj"
        :key="currentPageObj.pageNumber"
        :page="currentPageObj"
        :scale="1.2"
        @rendered="onRendered"
      />
    </div>

    <!-- 性能打点（视觉隐藏，验收实测读取） -->
    <span class="perf-timing" data-testid="perf-timing">{{ perfSummary }}</span>
  </section>
</template>

<style scoped>
.pdf-reader {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.reader-toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--color-border);
  background-color: var(--color-surface);
  flex: 0 0 auto;
}

.back-btn {
  border: 1px solid var(--color-border);
  background: transparent;
  color: var(--color-text);
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}

.reader-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
}

.page-indicator {
  color: var(--color-text-secondary);
  font-size: 12px;
  white-space: nowrap;
}

.reader-state {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--color-text-secondary);
}

.reader-state.error {
  color: #d04545;
}

.reader-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 16px 0;
  background-color: color-mix(in srgb, #808080 14%, var(--color-bg));
}

.perf-timing {
  position: absolute;
  left: -9999px;
}
</style>
