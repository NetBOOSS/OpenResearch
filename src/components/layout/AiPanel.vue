<script setup lang="ts">
// 右栏：AI 助手（M4/M5 实现模型调用与翻译/对话）。
// open 为 false 时收起为一条窄竖栏，点击可再展开。
const props = defineProps<{
  /** AI 栏是否展开 */
  open: boolean;
}>();

const emit = defineEmits<{
  /** v-model:open 双向绑定 */
  "update:open": [value: boolean];
}>();

function toggle() {
  emit("update:open", !props.open);
}
</script>

<template>
  <aside
    v-if="props.open"
    class="ai-panel"
    data-testid="ai-panel"
    :style="{ width: '340px', flex: '0 0 340px' }"
  >
    <header class="pane-header">
      <h2>AI 助手</h2>
      <button
        type="button"
        class="pane-toggle"
        data-testid="ai-panel-collapse"
        title="收起 AI 栏"
        aria-label="收起 AI 栏"
        @click="toggle"
      >
        »
      </button>
    </header>
    <div class="pane-body">
      <p class="placeholder-hint">AI 功能占位（M4/M5 实现）</p>
    </div>
  </aside>

  <div
    v-else
    class="ai-rail"
    data-testid="ai-panel-rail"
    :style="{ width: '36px', flex: '0 0 36px' }"
  >
    <button
      type="button"
      class="pane-toggle"
      data-testid="ai-panel-expand"
      title="展开 AI 栏"
      aria-label="展开 AI 栏"
      @click="toggle"
    >
      «
    </button>
  </div>
</template>

<style scoped>
.ai-panel {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--color-surface);
  border-left: 1px solid var(--color-border);
}

.ai-rail {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 8px;
  background-color: var(--color-surface);
  border-left: 1px solid var(--color-border);
}
</style>
