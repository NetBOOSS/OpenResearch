<script setup lang="ts">
// 中栏：阅读区。M1 阶段放文献库列表，M3 接入 pdf.js 阅读器。
</script>

<template>
  <main class="reader-pane" data-testid="reader-pane" :style="{ flex: '1 1 auto', minWidth: '0' }">
    <slot />
  </main>
</template>

<style scoped>
.reader-pane {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--color-bg);
}
</style>
