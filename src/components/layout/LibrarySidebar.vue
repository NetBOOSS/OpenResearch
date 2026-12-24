<script setup lang="ts">
// 左栏：文献库目录树占位（M2 实现真实树）。
</script>

<template>
  <aside
    class="library-sidebar"
    data-testid="library-sidebar"
    :style="{ width: '260px', flex: '0 0 260px' }"
  >
    <header class="pane-header">
      <h2>文献库</h2>
    </header>
    <div class="pane-body">
      <p class="placeholder-hint">目录树占位（M2 实现）</p>
    </div>
  </aside>
</template>

<style scoped>
.library-sidebar {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--color-surface);
  border-right: 1px solid var(--color-border);
}
</style>
