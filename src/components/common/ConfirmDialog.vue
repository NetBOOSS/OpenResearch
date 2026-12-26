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
      <div class="msg-label">{{ title }}</div>
      <p class="message">{{ message }}</p>
      <div class="actions">
        <button
          type="button"
          class="btn btn-ghost"
          data-testid="confirm-cancel"
          @click="emit('cancel')"
        >
          取消
        </button>
        <button
          type="button"
          class="btn btn-primary"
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
/* 原型 shared.css 的 confirm-dialog：scrim + bg 底 + border-strong，直角、无阴影。 */
.dialog-backdrop {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--scrim);
  z-index: 60;
}

.dialog {
  width: 380px;
  max-width: calc(100vw - 48px);
  background-color: var(--bg);
  color: var(--fg-2);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  padding: 18px;
  display: flex;
  flex-direction: column;
}

.msg-label {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--muted);
  margin-bottom: 10px;
}

.message {
  margin: 0 0 16px;
  font-size: 13px;
  line-height: 1.7;
  color: var(--fg-2);
  white-space: pre-line;
  overflow-wrap: anywhere;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

/* 危险操作的确认钮保持红色（安全提醒，原型里没有对应状态）。 */
.btn.danger {
  background: var(--danger);
  border-color: var(--danger);
  color: #fff;
}

.btn.danger:hover {
  background: color-mix(in srgb, var(--danger) 85%, #000);
}
</style>
