<script setup lang="ts">
/**
 * 工具箱「备注」标签的内容（三期 R1/T2 先立占位，T3 填入列表 / 排序 / 跳转 / 新增）。
 */
import type { PaperRecord } from "../../api/library";

defineProps<{
  /** 正在阅读的文献；null = 没有打开文献 */
  paper?: PaperRecord | null;
}>();
</script>

<template>
  <div class="notes-panel" data-testid="notes-panel">
    <p v-if="paper == null" class="placeholder-hint" data-testid="notes-no-paper">
      没有打开的文献。打开一篇 PDF 后，这里显示它的页内备注。
    </p>
    <p v-else class="placeholder-hint" data-testid="notes-placeholder">
      「{{ paper.title }}」的备注列表（T3 提供）。
    </p>
  </div>
</template>

<style scoped>
.notes-panel {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 12px;
}
</style>
