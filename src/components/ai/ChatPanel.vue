<script setup lang="ts">
/**
 * 右栏对话面板（T6.3，二期 B7）：消息列表 + 输入区。
 * 会话与文献绑定（历史、清空见 src/ai/store.ts）；上下文是文献元数据 + 当前页，
 * 「补充全文」让下一条消息额外带上全文节选。
 * 回答过程中发送按钮变成「停止」（已输出的文本保留）；这一轮如果从科研助手降级到了
 * 直连模型，面板里给出原因。
 * 「快速回答」（T7.3）是输入区的一个开关：开着时对话请求让模型不先思考。
 * 这两个开关都只有直连模型做得到，开着的那一条会走直连。
 */
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { chat, openConversation, send, stop, toggleQuickAnswer } from "../../ai/store";
import MessageBubble from "./MessageBubble.vue";

const props = defineProps<{
  /** 会话绑定的文献 */
  paperId: number;
}>();

onMounted(() => {
  // 面板收起再展开会重新挂载：还是同一篇文献就接着用，别打断正在生成的回答。
  if (chat.paperId !== props.paperId) {
    void openConversation(props.paperId);
  }
});

// ---------- 发送 ----------
const inputEl = ref<HTMLTextAreaElement | null>(null);
const canSend = computed(() => !chat.sending && chat.draft.trim() !== "");

function submit() {
  if (!canSend.value) {
    return;
  }
  stick = true;
  void send();
}

/** Enter 发送、Shift+Enter 换行；输入法正在组字时的 Enter 是「上屏」，不能当发送。 */
function onKeydown(event: KeyboardEvent) {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    submit();
  }
}

/** 输入框跟着内容长高（最多约 6 行）。 */
function autoGrow() {
  const el = inputEl.value;
  if (!el) {
    return;
  }
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
}

// 划选「解释 / 提问」预填之后，把焦点和光标交给输入框。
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

// ---------- 自动滚动 ----------
const scrollEl = ref<HTMLElement | null>(null);
/** 读者还停在底部附近时，新内容到了继续贴着底部；往上翻看历史时不打扰。 */
let stick = true;

function onScroll() {
  const el = scrollEl.value;
  if (el) {
    stick = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }
}

const lastMessage = () => chat.messages[chat.messages.length - 1];

watch(
  () => [chat.messages.length, lastMessage()?.content, lastMessage()?.reasoning],
  async () => {
    if (!stick) {
      return;
    }
    await nextTick();
    const el = scrollEl.value;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  },
);
</script>

<template>
  <section class="chat-panel" data-testid="chat-panel">
    <div v-if="chat.error !== ''" class="chat-error" data-testid="chat-error" role="alert">
      <span>{{ chat.error }}</span>
      <button
        type="button"
        class="error-dismiss"
        data-testid="chat-error-dismiss"
        title="关闭提示"
        aria-label="关闭提示"
        @click="chat.error = ''"
      >
        ×
      </button>
    </div>
    <p v-if="chat.degradedNotice !== ''" class="chat-notice" data-testid="chat-degraded">
      {{ chat.degradedNotice }}
    </p>

    <div ref="scrollEl" class="chat-scroll" data-testid="chat-scroll" @scroll="onScroll">
      <p v-if="chat.loadingHistory" class="chat-hint" data-testid="chat-loading">
        正在读取对话历史…
      </p>
      <div v-else-if="chat.messages.length === 0" class="chat-hint" data-testid="chat-empty">
        <p>可以直接就这篇文献提问，回答会参考你当前所在的页。</p>
        <p>在 PDF 里划选文字后点「解释」或「提问」，会把选中内容带到这里。</p>
      </div>
      <MessageBubble v-for="(message, index) in chat.messages" :key="index" :message="message" />
    </div>

    <form class="chat-composer" data-testid="chat-form" @submit.prevent="submit">
      <textarea
        ref="inputEl"
        v-model="chat.draft"
        class="chat-input"
        rows="2"
        data-testid="chat-input"
        placeholder="就这篇文献提问…（Enter 发送，Shift+Enter 换行）"
        @keydown="onKeydown"
        @input="autoGrow"
      ></textarea>
      <div class="composer-actions">
        <div class="composer-toggles">
          <button
            type="button"
            class="attach-button"
            :class="{ active: chat.quickAnswer }"
            :aria-pressed="chat.quickAnswer"
            data-testid="chat-quick-answer"
            title="快速回答：让模型不先思考、直接回答（走直连模型）。更快，但可能更浅"
            @click="toggleQuickAnswer"
          >
            {{ chat.quickAnswer ? "✓ 快速回答" : "快速回答" }}
          </button>
          <span class="quick-answer-note" data-testid="chat-quick-answer-note">更快但可能更浅</span>
          <button
            type="button"
            class="attach-button"
            :class="{ active: chat.attachFullText }"
            :aria-pressed="chat.attachFullText"
            data-testid="chat-attach-fulltext"
            title="下一条消息附带全文节选（走直连模型；太长时只取与问题相关的段落）"
            @click="chat.attachFullText = !chat.attachFullText"
          >
            {{ chat.attachFullText ? "✓ 已补充全文" : "补充全文" }}
          </button>
        </div>
        <button
          v-if="chat.sending"
          type="button"
          class="send-button stop-button"
          data-testid="chat-stop"
          @click="stop"
        >
          停止
        </button>
        <button
          v-else
          type="submit"
          class="send-button"
          :disabled="!canSend"
          data-testid="chat-send"
        >
          发送
        </button>
      </div>
      <p
        v-if="chat.quickAnswerIgnored"
        class="quick-answer-ignored"
        data-testid="chat-quick-answer-ignored"
      >
        开着快速回答，但当前模型服务仍然先思考了：它可能不支持关闭思考。
      </p>
    </form>
  </section>
</template>

<style scoped>
.chat-panel {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
}

.chat-error {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin-bottom: 8px;
  padding: 6px 8px;
  border: 1px solid color-mix(in srgb, #d04545 50%, var(--color-border));
  border-radius: 8px;
  color: var(--color-text);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.error-dismiss {
  border: none;
  background: transparent;
  color: var(--color-text-secondary);
  font-size: 14px;
  line-height: 1;
  padding: 0 2px;
  cursor: pointer;
}

/* 降级提示：这一轮没走成科研助手，在这里说明原因 */
.chat-notice {
  margin: 0 0 8px;
  padding: 6px 8px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

/* 回答中的「停止」：占着发送按钮的位置 */
.stop-button {
  min-width: 52px;
}

.chat-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding-right: 2px;
}

.chat-hint {
  margin: 0;
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1.6;
}

.chat-hint p {
  margin: 0 0 6px;
}

.chat-composer {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--color-border);
}

.chat-input {
  resize: none;
  min-height: 52px;
  max-height: 140px;
  padding: 6px 8px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background-color: var(--color-bg);
  color: var(--color-text);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.5;
}

.chat-input:focus {
  outline: none;
  border-color: var(--color-accent);
}

.composer-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}

.composer-toggles {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

/* 「快速回答」旁边的标注：常驻，开之前就看得到取舍 */
.quick-answer-note {
  color: var(--color-text-secondary);
  font-size: 11px;
  white-space: nowrap;
}

.quick-answer-ignored {
  margin: 0;
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1.5;
}

.attach-button,
.send-button {
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: transparent;
  color: var(--color-text);
  font-family: inherit;
  font-size: 12px;
  padding: 4px 10px;
  cursor: pointer;
}

.attach-button:hover,
.send-button:hover {
  background-color: var(--color-surface-hover);
}

.attach-button.active {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.send-button:disabled {
  opacity: 0.5;
  cursor: default;
}

.send-button:not(:disabled) {
  border-color: var(--color-accent);
  color: var(--color-accent);
}
</style>
