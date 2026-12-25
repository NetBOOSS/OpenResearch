<script setup lang="ts">
/**
 * 右栏对话面板（T6.3，二期 B7、C1）：消息列表 + 输入区，显示 `src/ai/store.ts` 里正在看的会话。
 * 绑定到哪个上下文（打开的文献 / 工作台）、切会话、读历史都由 AiPanel 经 store 处理，这里只管
 * 当前会话的呈现。上下文是文献元数据 + 当前页，「补充全文」让下一条消息额外带上全文节选。
 * 回答过程中发送按钮变成「停止」（已输出的文本保留）；这一轮如果从科研助手降级到了
 * 直连模型，面板里给出原因。
 * 「快速回答」（T7.3）是输入区的一个开关：开着时对话请求让模型不先思考。
 * 这两个开关都只有直连模型做得到，开着的那一条会走直连。
 * 全应用同一时刻只跑一轮：别的会话正在回答时这里发不出去，面板里说明并给出「停止那一轮」。
 */
import { computed, nextTick, ref, watch } from "vue";
import { chat, send, stop, toggleQuickAnswer } from "../../ai/store";
import MessageBubble from "./MessageBubble.vue";

// ---------- 发送 ----------
const inputEl = ref<HTMLTextAreaElement | null>(null);
const canSend = computed(
  () =>
    !chat.sending &&
    chat.turnSessionId === null &&
    !chat.loadingHistory &&
    chat.draft.trim() !== "",
);

/** 正在看的是不是工作台会话（不绑定文献）；还没有会话时看上下文有没有开文献。 */
const workspace = computed(() =>
  chat.session === null ? chat.paperId === null : chat.session.kind === "workspace",
);

/** 另一个会话正有一轮在回答：这里要等它结束（全应用单轮）。 */
const turnElsewhere = computed(() => chat.turnSessionId !== null && !chat.sending);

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
    <p v-if="turnElsewhere" class="chat-notice" data-testid="chat-turn-elsewhere">
      另一个会话还在回答，结束或停止之后才能在这里发送。
      <button type="button" class="notice-stop" data-testid="chat-stop-elsewhere" @click="stop">
        停止那一轮
      </button>
    </p>

    <div ref="scrollEl" class="chat-scroll" data-testid="chat-scroll" @scroll="onScroll">
      <p v-if="chat.loadingHistory" class="chat-hint" data-testid="chat-loading">
        正在读取对话历史…
      </p>
      <div v-else-if="chat.messages.length === 0" class="chat-hint" data-testid="chat-empty">
        <template v-if="workspace">
          <p>这是工作台会话：不绑定某一篇文献，可以做跨文献综合、梳理写作思路。</p>
          <p data-testid="chat-empty-workspace">
            直接提问就会新建一个工作台会话；开着文献时也能在这里继续它。
          </p>
        </template>
        <template v-else>
          <p>可以直接就这篇文献提问，回答会参考你当前所在的页。</p>
          <p>在 PDF 里划选文字后点「解释」或「提问」，会把选中内容带到这里。</p>
        </template>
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
        :placeholder="
          workspace
            ? '在工作台提问…（Enter 发送，Shift+Enter 换行）'
            : '就这篇文献提问…（Enter 发送，Shift+Enter 换行）'
        "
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

/* 「另一个会话还在回答」提示里的停止按钮 */
.notice-stop {
  margin-left: 6px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: transparent;
  padding: 0 6px;
  font-family: inherit;
  font-size: 11px;
  color: var(--color-text);
  cursor: pointer;
}

.notice-stop:hover {
  background-color: var(--color-surface-hover);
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
