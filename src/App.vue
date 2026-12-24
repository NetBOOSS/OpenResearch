<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import type { PaperScope } from "./api/collections";
import type { PaperRecord } from "./api/library";
import LibrarySidebar from "./components/layout/LibrarySidebar.vue";
import ReaderPane from "./components/layout/ReaderPane.vue";
import AiPanel from "./components/layout/AiPanel.vue";
import PaperLibrary from "./components/library/PaperLibrary.vue";
import PdfReader from "./components/reader/PdfReader.vue";
import { panelOpen } from "./ai/store";
import { startModelWarmUp } from "./ai/warm";

/** 应用卸载时停掉本地模型的保温（见 ai/warm.ts）。 */
let stopModelWarmUp: (() => void) | null = null;

// 划选翻译要跟手，而本地模型冷启动要多等 3 s 以上：应用一启动就把它焐热，
// 赶在打开文献、划选文字之前；之后只要窗口在前台就保温。
onMounted(() => {
  stopModelWarmUp = startModelWarmUp();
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
</script>

<template>
  <div class="app-shell">
    <LibrarySidebar
      :selected="selectedScope"
      @select="selectedScope = $event"
      @changed="onTreeChanged"
    />
    <ReaderPane>
      <PdfReader
        v-if="readingPaper !== null"
        :paper="readingPaper"
        :dev-source-url="devPdfUrl ?? undefined"
        @close="readingPaper = null"
      />
      <PaperLibrary
        v-else
        ref="paperLibrary"
        :scope="selectedScope"
        @open="readingPaper = $event"
      />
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
