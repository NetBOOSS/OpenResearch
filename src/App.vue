<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { PaperScope } from "./api/collections";
import type { PaperRecord } from "./api/library";
import LibrarySidebar from "./components/layout/LibrarySidebar.vue";
import ReaderPane from "./components/layout/ReaderPane.vue";
import AiPanel from "./components/layout/AiPanel.vue";
import PaperLibrary from "./components/library/PaperLibrary.vue";
import PdfReader from "./components/reader/PdfReader.vue";
import { panelOpen } from "./ai/store";
import { startModelWarmUp } from "./ai/warm";
import { runPageTextBackfill } from "./reader/backfill";

/** 应用卸载时停掉本地模型的保温（见 ai/warm.ts）。 */
let stopModelWarmUp: (() => void) | null = null;

// 划选翻译要跟手，而本地模型冷启动要多等 3 s 以上：应用一启动就把它焐热，
// 赶在打开文献、划选文字之前；之后只要窗口在前台就保温。
onMounted(() => {
  stopModelWarmUp = startModelWarmUp();
  // 二期 E0：闲下来以后在后台补齐「从未打开过的文献」的页文本（可暂停，见设置）。
  // 不在应用里跑（测试 / 浏览器调试）时循环自己收口成不可用，不影响界面。
  window.setTimeout(() => void runPageTextBackfill(), 10_000);
});

onBeforeUnmount(() => {
  stopModelWarmUp?.();
  stopModelWarmUp = null;
});

/** 当前文献列表范围（全部 / 某目录 / 未分组），由左栏目录树驱动 */
const selectedScope = ref<PaperScope>({ kind: "all" });

/** 正在阅读的文献（null = 显示文献列表） */
const readingPaper = ref<PaperRecord | null>(null);

/** dev/性能实测通道：?pdf=<url> 直接进阅读器（浏览器里无 Tauri IPC 时用）。 */
const devPdfUrl =
  typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("pdf") : null;
if (devPdfUrl) {
  readingPaper.value = {
    id: -1,
    collectionId: null,
    title: decodeURIComponent(devPdfUrl.split("/").pop() ?? "dev"),
    authors: "",
    year: null,
    journal: "",
    remarks: "",
    filePath: "",
    currentPage: 1,
    totalPages: null,
    progressPercent: null,
    createdAt: "",
  };
}

/** 列表组件引用（目录树增删改后强制刷新） */
const paperLibrary = ref<InstanceType<typeof PaperLibrary> | null>(null);

function onTreeChanged() {
  void paperLibrary.value?.refresh();
}

/**
 * 打开文献。行尾「…」菜单的「全文翻译」会带 translate：进阅读器就直接展开译文面板、
 * 开始整篇翻译（阅读器只认一次，之后收起再展开面板不会重新发起）。
 */
const translateOnOpen = ref(false);

function openPaper(paper: PaperRecord, options?: { translate?: boolean }) {
  translateOnOpen.value = options?.translate === true;
  readingPaper.value = paper;
}

function closePaper() {
  readingPaper.value = null;
  translateOnOpen.value = false;
}

/** 左栏收不收起：记在本地，下次打开应用还是这个状态。 */
const SIDEBAR_COLLAPSED_KEY = "paper-reader.sidebar-collapsed";

function readSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

const sidebarCollapsed = ref(readSidebarCollapsed());

watch(sidebarCollapsed, (collapsed) => {
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    // 存不了只影响「下次打开还记得」，不影响这一次。
  }
});
</script>

<template>
  <div class="app-shell">
    <LibrarySidebar
      v-model:collapsed="sidebarCollapsed"
      :selected="selectedScope"
      @select="selectedScope = $event"
      @changed="onTreeChanged"
    />
    <ReaderPane>
      <PdfReader
        v-if="readingPaper !== null"
        :paper="readingPaper"
        :dev-source-url="devPdfUrl ?? undefined"
        :translate-on-open="translateOnOpen"
        @close="closePaper"
      />
      <PaperLibrary v-else ref="paperLibrary" :scope="selectedScope" @open="openPaper" />
    </ReaderPane>
    <!-- AI 栏的展开状态放在 ai/store 里：划选「解释 / 提问」时它要能自己把栏拉开 -->
    <AiPanel v-model:open="panelOpen" :paper="readingPaper" />
  </div>
</template>

<style scoped>
.app-shell {
  display: flex;
  height: 100%;
  overflow: hidden;
}
</style>
