<script setup lang="ts">
/**
 * 划选翻译浮层（T6.1）：贴着选区出现的流式译文。
 * 状态在 src/ai/store.ts 里；这里只管摆放与关闭。
 */
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref } from "vue";
import { closeSelectionTranslation, selection } from "../../ai/store";

// 渲染库不小，等第一次出现译文时再加载。
const MarkdownContent = defineAsyncComponent(() => import("../../ai/MarkdownContent.vue"));

const WIDTH = 380;
/** 距视口边缘的最小留白。 */
const GUTTER = 8;
/** 阅读器工具栏大约的高度：浮层不压在它上面。 */
const TOOLBAR = 52;

const root = ref<HTMLElement | null>(null);

/**
 * 摆放：选区上方放得下就放上方（贴着底边定位，译文变长时向上长），
 * 否则放选区下方。位置只在这一个译文期间算一次，流式过程中不跳动。
 */
const style = computed((): Record<string, string> => {
  if (!selection.open) {
    return {};
  }
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const left = Math.min(
    Math.max(selection.left - WIDTH / 2, GUTTER),
    viewportWidth - WIDTH - GUTTER,
  );
  const above = selection.top - TOOLBAR >= Math.min(260, viewportHeight * 0.4);
  return above
    ? {
        left: `${left}px`,
        bottom: `${viewportHeight - selection.top + GUTTER}px`,
        maxHeight: `${Math.max(selection.top - TOOLBAR - GUTTER, 120)}px`,
      }
    : {
        left: `${left}px`,
        top: `${selection.bottom + GUTTER}px`,
        maxHeight: `${Math.max(viewportHeight - selection.bottom - GUTTER * 2, 120)}px`,
      };
});

const stateText = computed(() => {
  if (selection.status === "streaming") {
    return selection.content === "" ? "正在翻译…" : "翻译中…";
  }
  return selection.status === "done" ? "译文" : "翻译失败";
});

function close() {
  closeSelectionTranslation();
}

/** 点浮层外面、按 Esc：关闭（还在路上的译文作废）。 */
function onMousedown(event: MouseEvent) {
  const target = event.target;
  if (target instanceof Node && root.value && !root.value.contains(target)) {
    close();
  }
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === "Escape" && selection.open) {
    close();
  }
}

onMounted(() => {
  document.addEventListener("mousedown", onMousedown);
  document.addEventListener("keydown", onKeydown);
});

onBeforeUnmount(() => {
  document.removeEventListener("mousedown", onMousedown);
  document.removeEventListener("keydown", onKeydown);
});
</script>

<template>
  <div
    v-if="selection.open"
    ref="root"
    class="translate-overlay"
    :style="style"
    data-testid="translate-overlay"
    role="dialog"
    aria-label="划选翻译"
  >
    <header class="overlay-header">
      <span class="overlay-title">译文</span>
      <span class="overlay-state" data-testid="translate-overlay-state">{{ stateText }}</span>
      <button
        type="button"
        class="overlay-close"
        data-testid="translate-overlay-close"
        title="关闭（Esc）"
        aria-label="关闭"
        @click="close"
      >
        ×
      </button>
    </header>
    <blockquote
      class="overlay-source"
      :title="selection.source"
      data-testid="translate-overlay-source"
    >
      {{ selection.source }}
    </blockquote>
    <div class="overlay-body">
      <MarkdownContent v-if="selection.content !== ''" :source="selection.content" />
      <span
        v-else-if="selection.status === 'streaming'"
        class="overlay-state-text"
        data-testid="translate-overlay-waiting"
      >
        正在翻译…
      </span>
      <span v-else class="overlay-error" data-testid="translate-overlay-error">{{
        selection.error
      }}</span>
    </div>
  </div>
</template>

<style scoped>
.translate-overlay {
  position: fixed;
  display: flex;
  flex-direction: column;
  width: 380px;
  background-color: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  box-shadow: 0 10px 32px rgba(0, 0, 0, 0.28);
  z-index: 110;
  overflow: hidden;
}

.overlay-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px 6px 12px;
  border-bottom: 1px solid var(--color-border);
  flex: 0 0 auto;
}

.overlay-title {
  font-size: 12px;
  font-weight: 600;
}

.overlay-state,
.overlay-state-text {
  font-size: 12px;
  color: var(--color-text-secondary);
}

.overlay-state {
  flex: 1 1 auto;
}

.overlay-close {
  border: none;
  background: transparent;
  color: var(--color-text-secondary);
  font-size: 16px;
  line-height: 1;
  padding: 2px 6px;
  border-radius: 4px;
  cursor: pointer;
}

.overlay-close:hover {
  background-color: var(--color-surface-hover);
  color: var(--color-text);
}

.overlay-source {
  margin: 0;
  padding: 8px 12px 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.overlay-body {
  padding: 8px 12px 12px;
  overflow: auto;
  font-size: 13.5px;
  line-height: 1.7;
  user-select: text;
}

.overlay-error {
  color: #d04545;
  font-size: 12px;
}
</style>
