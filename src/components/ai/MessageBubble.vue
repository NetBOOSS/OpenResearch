<script setup lang="ts">
/**
 * 对话里的一条消息（T6.3 / T6.6，二期 B7）。
 * 回答按 Markdown 渲染（代码高亮 + 公式）；思考过程折叠在单独一栏，不进正文。
 * 读者的提问按纯文本显示。
 * 回答下方标出它是哪个后端、哪个模型答的（从后端事件里读，不写死）；
 * 读者停止、中途断流的回答保留已输出文本，并标「已停止」「已中断」。
 */
import { computed, defineAsyncComponent, ref } from "vue";
import { chat, type ChatMessage } from "../../ai/store";

// 渲染库（marked / KaTeX / highlight.js）不小，等出现第一条回答时再加载。
const MarkdownContent = defineAsyncComponent(() => import("../../ai/MarkdownContent.vue"));

const props = defineProps<{
  message: ChatMessage;
}>();

const reasoningOpen = ref(false);

const isAssistant = computed(() => props.message.role === "assistant");
/** 还在生成、一个字都没出来：显示等待提示。 */
const waiting = computed(() => props.message.streaming && props.message.content === "");

/** 这条回答是不是正在生成的那条（只有它才跟着本轮状态变文案）。 */
const isStreamingOne = computed(
  () => props.message.streaming && chat.messages[chat.messages.length - 1] === props.message,
);

/** 没出字之前在等什么：拉起进程 / 压缩对话历史 / 思考。 */
const waitingText = computed(() => {
  if (isStreamingOne.value && chat.turnStatus === "starting") {
    return "助手启动中…";
  }
  if (isStreamingOne.value && chat.turnStatus === "compacting") {
    return "正在压缩对话历史…";
  }
  return "正在思考…";
});

/** 回答用的后端：科研助手（内置）、Claude（外接 CLI）或直连模型；降级来的直连回答标出来。 */
const backendText = computed(() => {
  if (props.message.backend === "pi") {
    return "科研助手";
  }
  if (props.message.backend === "claude") {
    return "Claude";
  }
  if (props.message.backend === "direct") {
    return props.message.degraded ? "直连模型（降级）" : "直连模型";
  }
  return "";
});
</script>

<template>
  <article
    class="message"
    :class="message.role"
    :data-testid="`chat-message-${message.role}`"
    :data-streaming="message.streaming"
  >
    <div class="message-role">{{ isAssistant ? "助手" : "你" }}</div>

    <!-- 思考过程：默认折叠，与正文分开渲染 -->
    <section v-if="message.reasoning !== ''" class="reasoning" data-testid="reasoning">
      <button
        type="button"
        class="reasoning-toggle"
        data-testid="reasoning-toggle"
        :aria-expanded="reasoningOpen"
        @click="reasoningOpen = !reasoningOpen"
      >
        <span class="reasoning-arrow" aria-hidden="true">{{ reasoningOpen ? "▾" : "▸" }}</span>
        {{ waiting ? "思考中…" : "思考过程" }}
      </button>
      <pre v-if="reasoningOpen" class="reasoning-body" data-testid="reasoning-body">{{
        message.reasoning
      }}</pre>
    </section>

    <div class="message-body">
      <MarkdownContent v-if="isAssistant" :source="message.content" />
      <div v-else class="user-text">{{ message.content }}</div>
      <span
        v-if="waiting && message.reasoning === ''"
        class="message-state"
        data-testid="chat-waiting"
      >
        {{ waitingText }}
      </span>
    </div>
    <!-- 这条回答的来历：后端与模型名；停止 / 中断的标记。历史消息没有记录，不显示。 -->
    <div
      v-if="isAssistant && (message.cut !== null || message.backend !== null)"
      class="message-meta"
      data-testid="chat-message-meta"
    >
      <span
        v-if="message.cut !== null"
        class="message-cut"
        :class="message.cut"
        data-testid="chat-message-cut"
        :title="message.cutReason"
      >
        {{ message.cut === "stopped" ? "已停止" : "已中断" }}
      </span>
      <span
        v-if="message.backend !== null"
        class="message-backend"
        data-testid="chat-message-backend"
        >{{ backendText }}</span
      >
      <span
        v-if="message.backend !== null && message.model !== ''"
        class="message-model"
        data-testid="chat-message-model"
        >{{ message.model }}</span
      >
    </div>
    <div
      v-if="message.streaming && message.content !== ''"
      class="message-state"
      data-testid="chat-generating"
    >
      正在生成…
    </div>
  </article>
</template>

<style scoped>
.message {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 14px;
}

.message-role {
  font-size: 11px;
  color: var(--color-text-secondary);
}

.message.user .message-body {
  align-self: flex-end;
  max-width: 92%;
  padding: 7px 10px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--color-accent) 12%, var(--color-surface));
}

.user-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.message-state {
  font-size: 12px;
  color: var(--color-text-secondary);
}

/* 回答的来历：后端、模型名；停止 / 中断的标记 */
.message-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--color-text-secondary);
}

.message-cut {
  padding: 0 7px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  color: var(--color-text);
}

.message-cut.interrupted {
  border-color: color-mix(in srgb, #d04545 50%, var(--color-border));
}

.message-model {
  word-break: break-all;
}

/* 思考过程 */
.reasoning {
  margin-bottom: 2px;
}

.reasoning-toggle {
  border: none;
  background: transparent;
  padding: 2px 0;
  font-size: 12px;
  font-family: inherit;
  color: var(--color-text-secondary);
  cursor: pointer;
}

.reasoning-toggle:hover {
  color: var(--color-text);
}

.reasoning-arrow {
  display: inline-block;
  width: 12px;
}

.reasoning-body {
  margin: 4px 0 0;
  padding: 6px 8px;
  max-height: 220px;
  overflow: auto;
  border-left: 2px solid var(--color-border);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--color-text-secondary);
}
</style>
