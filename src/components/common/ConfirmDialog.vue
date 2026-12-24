<script setup lang="ts">
/**
 * 通用二次确认对话框（删除目录 / 删除文献等危险操作用）。
 */
defineProps<{
  /** 是否显示 */
  open: boolean;
  title: string;
  message: string;
  confirmText?: string;
  /** 危险操作样式（红色确认按钮） */
  danger?: boolean;
}>();

const emit = defineEmits<{
  confirm: [];
  cancel: [];
}>();
</script>

<template>
  <div v-if="open" class="dialog-backdrop" data-testid="confirm-dialog">
    <div class="dialog" role="alertdialog" aria-modal="true" :aria-label="title">
      <h3>{{ title }}</h3>
      <p class="message">{{ message }}</p>
      <div class="actions">
        <button type="button" data-testid="confirm-cancel" @click="emit('cancel')">取消</button>
        <button
          type="button"
          class="primary"
          :class="{ danger }"
          data-testid="confirm-ok"
          @click="emit('confirm')"
        >
          {{ confirmText ?? "确认" }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.dialog-backdrop {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.4);
  z-index: 60;
}

.dialog {
  width: 360px;
  max-width: calc(100vw - 48px);
  background-color: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.25);
}

h3 {
  margin: 0;
  font-size: 15px;
}

.message {
  margin: 0;
  font-size: 13px;
  color: var(--color-text-secondary);
  white-space: pre-line;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.actions button {
  border: 1px solid var(--color-border);
  background: transparent;
  color: var(--color-text);
  border-radius: 6px;
  padding: 6px 14px;
  font-size: 13px;
  cursor: pointer;
}

.actions button.primary.danger {
  background-color: #d04545;
  border-color: #d04545;
  color: #fff;
}
</style>
