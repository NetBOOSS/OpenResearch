<script setup lang="ts">
/**
 * 整篇翻译的确认浮层（v0.4.6/#8）：贴在按钮旁边，正文报页数、词数与预计耗时，已译过时
 * 提醒会覆盖旧译文。默认焦点在「取消」——点「翻译全文 / 重新翻译」不该一按回车就发请求。
 *
 * 「没配模型」也走这一块浮层：标题换成提示，确认钮变成「去设置」。
 */
import { nextTick, onBeforeUnmount, ref, watch } from "vue";

const props = withDefaults(
  defineProps<{
    open: boolean;
    /** 贴着哪一个按钮摆；拿不到就居中 */
    anchor: HTMLElement | null;
    title: string;
    message: string;
    /** 已译过时的覆盖提醒（危险语义，单独一行） */
    warning?: string;
    confirmText?: string;
    cancelText?: string;
    /** 确认钮是「去设置」而不是「翻译」 */
    settingsAction?: boolean;
  }>(),
  { warning: "", confirmText: "翻译", cancelText: "取消", settingsAction: false },
);

const emit = defineEmits<{
  confirm: [];
  cancel: [];
  settings: [];
}>();

const panel = ref<HTMLElement | null>(null);
const cancelButton = ref<HTMLButtonElement | null>(null);
const confirmButton = ref<HTMLButtonElement | null>(null);
const position = ref({ top: "0px", left: "0px" });

/** 贴着按钮下方摆，右缘对齐；下面放不下翻到上方，两边都不出窗口。 */
function place() {
  const button = props.anchor?.getBoundingClientRect();
  const box = panel.value?.getBoundingClientRect();
  if (!box) {
    return;
  }
  const margin = 8;
  let top = button ? button.bottom + 6 : (window.innerHeight - box.height) / 2;
  if (top + box.height > window.innerHeight - margin) {
    top = button
      ? Math.max(margin, button.top - box.height - 6)
      : Math.max(margin, window.innerHeight - box.height - margin);
  }
  const left = button
    ? Math.max(margin, Math.min(button.right - box.width, window.innerWidth - box.width - margin))
    : (window.innerWidth - box.width) / 2;
  position.value = { top: `${Math.round(top)}px`, left: `${Math.round(left)}px` };
}

function close(action: "cancel" | "confirm" | "settings") {
  if (action === "confirm") {
    emit("confirm");
  } else if (action === "settings") {
    emit("settings");
  } else {
    emit("cancel");
  }
}

/** 点外面（浮层与触发按钮之外）收起；焦点不一定在浮层里，Esc 在文档上接。 */
function onDocumentPointerdown(event: Event) {
  const target = event.target;
  if (!(target instanceof Node)) {
    return;
  }
  if (panel.value?.contains(target) || props.anchor?.contains(target)) {
    return;
  }
  close("cancel");
}

function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    event.preventDefault();
    close("cancel");
  }
}

function listen(on: boolean) {
  if (on) {
    document.addEventListener("pointerdown", onDocumentPointerdown, true);
    document.addEventListener("keydown", onDocumentKeydown, true);
    window.addEventListener("resize", place);
  } else {
    document.removeEventListener("pointerdown", onDocumentPointerdown, true);
    document.removeEventListener("keydown", onDocumentKeydown, true);
    window.removeEventListener("resize", place);
  }
}

watch(
  () => props.open,
  async (open) => {
    listen(open);
    if (!open) {
      return;
    }
    await nextTick();
    place();
    // 默认焦点在「取消」；没配模型那块浮层的主动作是「去设置」。
    if (props.settingsAction) {
      confirmButton.value?.focus();
    } else {
      cancelButton.value?.focus();
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => listen(false));
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="translate-confirm-backdrop" data-testid="translate-confirm-backdrop">
      <div
        ref="panel"
        class="translate-confirm"
        role="alertdialog"
        aria-modal="true"
        :aria-label="title"
        data-testid="translate-confirm"
        :style="position"
      >
        <div class="title" data-testid="translate-confirm-title">{{ title }}</div>
        <p class="message" data-testid="translate-confirm-message">{{ message }}</p>
        <p v-if="warning !== ''" class="warning" data-testid="translate-confirm-warning">
          {{ warning }}
        </p>
        <div class="actions">
          <button
            ref="cancelButton"
            type="button"
            class="btn cancel"
            data-testid="translate-confirm-cancel"
            @click="close('cancel')"
          >
            {{ cancelText }}
          </button>
          <button
            ref="confirmButton"
            type="button"
            class="btn confirm"
            :class="{ danger: warning !== '' && !settingsAction }"
            data-testid="translate-confirm-ok"
            @click="close(settingsAction ? 'settings' : 'confirm')"
          >
            {{ confirmText }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
/* 透明的幕布：只负责接「点外面」和把下面的阅读区挡住，不压暗（浮层就在按钮旁边）。 */
.translate-confirm-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
}

/* 原型 shared.css 的 confirm-dialog：bg 底 + border-strong，直角、无阴影。 */
.translate-confirm {
  position: fixed;
  z-index: 91;
  width: 320px;
  max-width: calc(100vw - 16px);
  padding: 14px 16px;
  background-color: var(--bg);
  color: var(--fg-2);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
}

.title {
  font-family: inherit;
  font-size: 14px;
  font-weight: 600;
  color: var(--fg);
  margin-bottom: 8px;
}

.message {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--fg-2);
}

.warning {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--danger);
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
}

.btn {
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg);
  font-family: inherit;
  font-size: 12.5px;
  padding: 4px 12px;
  cursor: pointer;
}

.btn:hover,
.btn:focus-visible {
  background-color: var(--surface-hover);
  outline: none;
}

.btn.confirm {
  border-color: var(--fg);
  background-color: var(--fg);
  color: var(--bg);
}

.btn.confirm.danger {
  border-color: var(--danger);
  background-color: var(--danger);
  color: #fff;
}
</style>
