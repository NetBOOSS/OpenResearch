<script setup lang="ts">
// 中栏：阅读区。M1 阶段放文献库列表，M3 接入 pdf.js 阅读器。
// 设置页（三期 R1/T4）铺满这一栏：它是绝对定位的，这一栏得是它的定位基准。
</script>

<template>
  <main class="reader-pane" data-testid="reader-pane" :style="{ flex: '1 1 auto', minWidth: '0' }">
    <slot />
  </main>
</template>

<style scoped>
.reader-pane {
  position: relative;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--color-bg);
}
</style>
