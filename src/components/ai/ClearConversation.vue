<script setup lang="ts">
/**
 * 「清空当前对话」（三期 R5-A 接 R5-C 的交接，owner 意见 13）：这个按钮原来在工具箱标签条上，
 * 标签条清理后挪进对话面板自己的头部——右栏 AI 面板与聊天视图头部各放一个。
 *
 * 沿用 R1/T2 的语义：清空正在看的这个会话的对话历史（会话本身留着）；会话存在且这一轮不在
 * 回答中才可点；点了先二次确认。
 */
import { computed, ref } from "vue";
import { chat, clearConversation } from "../../ai/store";
import AppIcon from "../common/AppIcon.vue";
import ConfirmDialog from "../common/ConfirmDialog.vue";

const confirmOpen = ref(false);
const canClear = computed(() => chat.session !== null && !chat.sending);

async function onConfirmed() {
  confirmOpen.value = false;
  await clearConversation();
}
</script>

<template>
  <button
    type="button"
    class="icon-btn clear-conversation"
    data-testid="chat-clear"
    title="清空当前对话"
    aria-label="清空当前对话"
    :disabled="!canClear"
    @click="confirmOpen = true"
  >
    <AppIcon name="trash" :size="13" />
  </button>

  <ConfirmDialog
    :open="confirmOpen"
    title="清空这个会话的对话历史"
    :message="`将删除「${chat.session?.title ?? ''}」的全部对话历史，不可恢复（会话本身保留）。`"
    confirm-text="清空"
    danger
    @confirm="onConfirmed"
    @cancel="confirmOpen = false"
  />
</template>

<style scoped>
.clear-conversation:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}
</style>
