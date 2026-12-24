<script setup lang="ts">
// 中栏：阅读区占位（M3 接入 pdf.js）。
</script>

<template>
  <main
    class="reader-pane"
    data-testid="reader-pane"
    :style="{ flex: '1 1 auto', minWidth: '0' }"
  >
    <div class="pane-body">
      <p class="placeholder-hint">阅读区占位（M3 接入 PDF）</p>
    </div>
  </main>
</template>

<style scoped>
.reader-pane {
  display: flex;
  flex-direction: column;
  overflow: auto;
  background-color: var(--color-bg);
}
</style>
