<script setup lang="ts">
/**
 * 右侧工具箱（三期 R1/T1）：右栏的外壳，整体可以收起成一条窄竖栏。
 * 收起状态由 App 记在本地，重启后保持。T2 起顶栏变成「AI 助手 | 备注」标签条，
 * 现在先把收起/展开的骨架立起来，AI 面板原样放在里面。
 */
import type { PaperRecord } from "../../api/library";
import AiPanel from "./AiPanel.vue";

const props = defineProps<{
  /** 收起成窄竖栏 */
  collapsed: boolean;
  /** 正在阅读的文献；null = 文献列表，AI 栏是工作台会话 */
  paper?: PaperRecord | null;
}>();

const emit = defineEmits<{
  /** v-model:collapsed */
  "update:collapsed": [value: boolean];
}>();

function toggle() {
  emit("update:collapsed", !props.collapsed);
}
</script>

<template>
  <aside
    v-if="!props.collapsed"
    class="tool-dock"
    data-testid="tool-dock"
    :style="{ width: '340px', flex: '0 0 340px' }"
  >
    <AiPanel :paper="props.paper" @collapse="toggle" />
  </aside>

  <div
    v-else
    class="tool-rail"
    data-testid="tool-dock-rail"
    :style="{ width: '36px', flex: '0 0 36px' }"
  >
    <button
      type="button"
      class="pane-toggle"
      data-testid="tool-dock-expand"
      title="展开工具箱"
      aria-label="展开工具箱"
      @click="toggle"
    >
      «
    </button>
  </div>
</template>

<style scoped>
.tool-dock {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--color-surface);
  border-left: 1px solid var(--color-border);
}

.tool-rail {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 8px;
  background-color: var(--color-surface);
  border-left: 1px solid var(--color-border);
}
</style>
