<script setup lang="ts">
import { ref } from "vue";
import LibrarySidebar from "./components/layout/LibrarySidebar.vue";
import ReaderPane from "./components/layout/ReaderPane.vue";
import AiPanel from "./components/layout/AiPanel.vue";

/** 右侧 AI 栏展开状态（收起后保留窄竖栏入口） */
const aiPanelOpen = ref(true);
</script>

<template>
  <div class="app-shell">
    <LibrarySidebar />
    <ReaderPane />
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
