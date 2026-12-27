<script setup lang="ts">
/**
 * 对话输入框（三期 R5-A/A1 起两个地方共用）：右栏 AI 面板（variant="panel"）与主区的
 * 聊天视图（variant="view"）。内容与发送都在 `src/ai/store.ts`（chat.draft / send），
 * 这里只管输入框本身：按键行为（enterToSend，设置项）、跟着内容长高、划选预填后的
 * 焦点、发送 / 停止按钮。错误与「另一个会话还在回答」的提示归各自的视图。
 */
import { computed, nextTick, ref, watch } from "vue";
import { chat, send, stop } from "../../ai/store";
import { isSendKey, keyHint } from "../../ai/composerSettings";
import AppIcon from "../common/AppIcon.vue";

const props = withDefaults(
  defineProps<{
    /** 放在哪个视图里：右栏面板（紧凑）或主区聊天视图（宽、居中）。 */
    variant?: "panel" | "view";
    /** 占位符的主句（工作台 / 就这篇文献），按键提示自动拼在后面。 */
    placeholder?: string;
  }>(),
  { variant: "panel", placeholder: "输入…" },
);

const emit = defineEmits<{
  /** 读者发了一轮：视图把消息流贴到底部（各自管自己的滚动容器）。 */
  submitted: [];
}>();

const inputEl = ref<HTMLTextAreaElement | null>(null);

const canSend = computed(
  () =>
    !chat.sending &&
    chat.turnSessionId === null &&
    !chat.loadingHistory &&
    chat.draft.trim() !== "",
);

function submit() {
  if (!canSend.value) {
    return;
  }
  emit("submitted");
  void send();
}

/** 回车 / Shift+回车谁是发送，读设置（composerSettings）；组字中的回车是「上屏」。 */
function onKeydown(event: KeyboardEvent) {
  if (isSendKey(event)) {
    event.preventDefault();
    submit();
  }
}

/** 输入框跟着内容长高（右栏最多约 6 行，聊天视图宽一些、行数可以更多）。 */
function autoGrow() {
  const el = inputEl.value;
  if (!el) {
    return;
  }
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, props.variant === "view" ? 200 : 140)}px`;
}

// 划选「解释 / 提问」预填之后，把焦点和光标交给输入框（两个视图共用同一个状态）。
watch(
  () => chat.focusRequest,
  async () => {
    await nextTick();
    autoGrow();
    const el = inputEl.value;
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  },
);

const placeholderText = computed(() => `${props.placeholder}（${keyHint()}）`);
</script>

<template>
  <form class="chat-composer" data-testid="chat-form" @submit.prevent="submit">
    <textarea
      ref="inputEl"
      v-model="chat.draft"
      class="chat-input"
      :class="{ wide: variant === 'view' }"
      rows="2"
      data-testid="chat-input"
      :placeholder="placeholderText"
      @keydown="onKeydown"
      @input="autoGrow"
    ></textarea>
    <div class="composer-actions">
      <button
        v-if="chat.sending"
        type="button"
        class="btn btn-ghost btn-sm stop-button"
        data-testid="chat-stop"
        @click="stop"
      >
        停止
      </button>
      <button
        v-else
        type="submit"
        class="icon-btn send-button"
        :class="{ wide: variant === 'view' }"
        :disabled="!canSend"
        data-testid="chat-send"
        title="发送"
        aria-label="发送"
      >
        <AppIcon name="send" />
      </button>
    </div>
  </form>
</template>

<style scoped>
.chat-composer {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.chat-input {
  resize: none;
  min-height: 52px;
  max-height: 200px;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background-color: var(--bg);
  color: var(--fg);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.5;
}

/* 聊天视图里的输入框：宽版（行高更高、占位提示一样）。 */
.chat-input.wide {
  min-height: 64px;
  font-size: 13.5px;
}

.chat-input:focus {
  outline: none;
  border-color: var(--fg);
}

.composer-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-wrap: wrap;
}

/* 「回答中」的「停止」：占着发送按钮的位置。 */
.stop-button {
  min-width: 52px;
}

.send-button:not(:disabled) {
  color: var(--fg);
}

/* 聊天视图的发送钮按原型的 send-btn 样式（accent 底色）。 */
.send-button.wide:not(:disabled) {
  background: var(--accent);
  color: var(--accent-on);
  border: none;
}

.send-button.wide:not(:disabled):hover {
  background: var(--accent-hover);
}
</style>
