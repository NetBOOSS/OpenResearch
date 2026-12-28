<script setup lang="ts">
/**
 * 树里的文献行（R6-A/E2，owner 意见 6）：文献是叶子行——文件图标 + 标题（超长截断、悬停看
 * 全名）+ 年份；正在读的这一篇亮着。点它换文献（向上发 open-paper，由 App 打开阅读器）。
 * 根层的未分组文献与目录里的文献都用这一行（写在节点组件外面会重复一份）。
 */
import type { PaperRecord } from "../../api/library";
import AppIcon from "../common/AppIcon.vue";

defineProps<{
  paper: PaperRecord;
  /** 正在读的这一篇（高亮）。 */
  selected?: boolean;
}>();

const emit = defineEmits<{
  "open-paper": [paper: PaperRecord];
}>();
</script>

<template>
  <div
    class="paper-row"
    :class="{ selected }"
    :data-testid="`tree-paper-${paper.id}`"
    :title="paper.title.trim() === '' ? '（未命名）' : paper.title"
    @click="emit('open-paper', paper)"
  >
    <span class="paper-icon"><AppIcon name="file" :size="13" /></span>
    <span class="paper-name">{{ paper.title.trim() === "" ? "（未命名）" : paper.title }}</span>
    <span class="paper-year mono">{{ paper.year ?? "" }}</span>
  </div>
</template>

<style scoped>
.paper-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 8px 5px 6px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  font-size: 12.5px;
  color: var(--fg);
}

.paper-row:hover {
  background-color: var(--surface);
}

/* 正在读的这一篇：与目录的选中同一副面孔。 */
.paper-row.selected {
  background-color: var(--surface-warm);
}

.paper-icon {
  flex: none;
  display: inline-flex;
  color: var(--muted);
}

.paper-name {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.paper-year {
  flex: none;
  font-size: 10.5px;
  color: var(--meta);
}
</style>
