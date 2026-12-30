<script setup lang="ts">
/**
 * Toast 宿主（v0.4.6 #5）：挂在 App 顶层，窗口底部居中；一条一句话，几秒后自己走。
 * role="status" 让读屏念出来，错误条用红色边线。
 */
import { toasts } from "../../toast";
</script>

<template>
  <div v-if="toasts.items.length > 0" class="toast-host" data-testid="toast-host">
    <div
      v-for="item in toasts.items"
      :key="item.id"
      class="toast"
      :class="item.kind"
      role="status"
      :data-testid="`toast-${item.id}`"
      :data-kind="item.kind"
    >
      {{ item.message }}
    </div>
  </div>
</template>

<style scoped>
.toast-host {
  position: fixed;
  left: 50%;
  bottom: 24px;
  z-index: 200;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  transform: translateX(-50%);
  pointer-events: none;
}

.toast {
  max-width: min(420px, 80vw);
  padding: 7px 12px;
  border: 1px solid var(--border-strong);
  border-left: 2px solid var(--fg-2);
  border-radius: var(--radius-sm);
  background-color: var(--bg);
  color: var(--fg);
  font-size: 12.5px;
  line-height: 1.5;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
  overflow-wrap: anywhere;
}

.toast.error {
  border-left-color: var(--danger);
}

.toast.info {
  border-left-color: var(--fg-2);
}
</style>
