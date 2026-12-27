<script setup lang="ts">
/**
 * 工具的确认框（二期 E2/E3/E5，设计 5.1 的 PermissionRequest）：ask_user 的问题、
 * append_note 的内容预览、import_papers 的清单、external_search 的联网检索（三期 R5-A/A4），
 * 都在这里等读者点头或回答。挂在应用顶层，不属于任何一个面板：切到备注标签、进了聊天视图
 * 它也在——工具在主应用那头阻塞等着，读者不答它就按超时拒绝（R2/T4 从 AI 面板里挪出来，
 * R5-A/A1 再挪到 App）。要不要弹这个框由工具桥按会话的权限档决定。
 */
import { computed, ref, watch } from "vue";
import { answerPermissionRequest, chat } from "../../ai/store";

const request = computed(() => chat.permission);

/** ask_user 的自由回答（也可以点备选按钮）。 */
const freeText = ref("");

watch(request, (current) => {
  if (current?.kind === "ask_user") {
    freeText.value = "";
  }
});

const kindText = computed(() => {
  switch (request.value?.kind) {
    case "ask_user":
      return "科研助手想问你";
    case "append_note":
      return "要把结论存为笔记";
    case "import_papers":
      return "要把检索到的论文入库";
    case "external_search":
      return "科研助手想联网检索";
    default:
      return "一个工具请求确认";
  }
});

function answer(granted: boolean, text: string): void {
  void answerPermissionRequest(granted, text);
}
</script>

<template>
  <div v-if="request !== null" class="permission" data-testid="permission-dialog">
    <div class="permission-head">
      <span class="permission-kind" data-testid="permission-kind">{{ kindText }}</span>
      <span class="permission-title">{{ request.title }}</span>
    </div>
    <p class="permission-body" data-testid="permission-body">{{ request.body }}</p>
    <div
      v-if="request.kind === 'ask_user' && request.options.length > 0"
      class="permission-options"
    >
      <button
        v-for="option in request.options"
        :key="option"
        type="button"
        class="permission-option"
        :data-testid="`permission-option`"
        @click="answer(true, option)"
      >
        {{ option }}
      </button>
    </div>
    <div v-if="request.kind === 'ask_user'" class="permission-free">
      <input
        v-model="freeText"
        type="text"
        class="permission-input"
        data-testid="permission-input"
        placeholder="或输入一句话回答"
        @keydown.enter="answer(true, freeText.trim())"
      />
      <button
        type="button"
        class="permission-send"
        data-testid="permission-send"
        @click="answer(true, freeText.trim())"
      >
        回答
      </button>
    </div>
    <div class="permission-actions">
      <button
        v-if="request.kind !== 'ask_user'"
        type="button"
        class="permission-allow"
        data-testid="permission-allow"
        @click="answer(true, '')"
      >
        同意
      </button>
      <button
        type="button"
        class="permission-deny"
        data-testid="permission-deny"
        @click="answer(false, '')"
      >
        {{ request.kind === "ask_user" ? "不回答" : "取消" }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.permission {
  margin: 6px 0;
  padding: 8px 10px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: var(--surface);
  font-size: 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.permission-head {
  display: flex;
  align-items: baseline;
  gap: 6px;
}

.permission-kind {
  color: var(--fg-2);
  flex: none;
}

.permission-title {
  font-weight: 600;
}

.permission-body {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 180px;
  overflow-y: auto;
  line-height: 1.6;
}

.permission-options {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.permission-option,
.permission-send,
.permission-allow,
.permission-deny {
  padding: 3px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
}

.permission-option:hover {
  border-color: var(--fg);
}

.permission-free {
  display: flex;
  gap: 6px;
}

.permission-input {
  flex: 1;
  min-width: 0;
  padding: 3px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-family: inherit;
  font-size: 12px;
  background: var(--surface);
  color: var(--fg);
}

.permission-actions {
  display: flex;
  gap: 8px;
}

.permission-allow {
  border-color: var(--fg);
}

.permission-deny:hover {
  border-color: var(--danger);
}
</style>
