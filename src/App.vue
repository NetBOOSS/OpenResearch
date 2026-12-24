<script setup lang="ts">
import { ref } from "vue";
import type { PaperScope } from "./api/collections";
import LibrarySidebar from "./components/layout/LibrarySidebar.vue";
import ReaderPane from "./components/layout/ReaderPane.vue";
import AiPanel from "./components/layout/AiPanel.vue";
import PaperLibrary from "./components/library/PaperLibrary.vue";

/** 右侧 AI 栏展开状态（收起后保留窄竖栏入口） */
const aiPanelOpen = ref(true);

/** 当前文献列表范围（全部 / 某目录 / 未分组），由左栏目录树驱动 */
const selectedScope = ref<PaperScope>({ kind: "all" });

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
      <PaperLibrary ref="paperLibrary" :scope="selectedScope" />
    </ReaderPane>
    <AiPanel v-model:open="aiPanelOpen" />
  </div>
</template>

<style scoped>
.app-shell {
  display: flex;
  height: 100%;
  overflow: hidden;
}
</style>
