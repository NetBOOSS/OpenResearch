<script setup lang="ts">
/**
 * 文档内搜索的查找栏（三期 R4/T6；原型 page-1 的 .search-bar）：浮在工具条下面居中，
 * 540px。检索、翻命中都在 reader/useTextSearch.ts 里，这里只是输入与按钮。
 *
 * - 输入停 200ms 自动检索；Enter 下一条、Shift+Enter 上一条（首尾循环）。
 * - Esc 关掉查找栏并清掉正文里的高亮。
 * - 「高亮全部」关掉后正文里只留当前这一条的高亮（aria-pressed）。
 */
import { nextTick, ref, watch } from "vue";
import AppIcon from "../common/AppIcon.vue";

const props = defineProps<{
  query: string;
  /** 「n/m」；正在建索引时显示「索引中…」 */
  countText: string;
  indexing: boolean;
  highlightAll: boolean;
  /** 每次打开 +1：焦点交给输入框 */
  focusNonce: number;
}>();

const emit = defineEmits<{
  "update:query": [query: string];
  next: [];
  prev: [];
  "toggle-all": [];
  close: [];
}>();

const inputEl = ref<HTMLInputElement | null>(null);

// 一挂载、以及每次打开，焦点都在输入框里。
function focusInput() {
  void nextTick(() => inputEl.value?.focus({ preventScroll: true }));
}

watch(() => props.focusNonce, focusInput, { immediate: true });

function onKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) {
    // 输入法组字时的回车是「上屏」。
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    if (event.shiftKey) {
      emit("prev");
    } else {
      emit("next");
    }
  } else if (event.key === "Escape") {
    // 不往上传：阅读器把 Esc 当成「退出放置模式」之类的快捷键。
    event.stopPropagation();
    emit("close");
  }
}

function onInput(event: Event) {
  emit("update:query", (event.target as HTMLInputElement).value);
}
</script>

<template>
  <div class="search-bar" role="search" aria-label="文档内搜索" data-testid="search-bar">
    <AppIcon name="search" :size="14" />
    <input
      ref="inputEl"
      type="text"
      :value="query"
      placeholder="在文档内搜索…"
      aria-label="在文档内搜索"
      spellcheck="false"
      data-testid="search-input"
      @input="onInput"
      @keydown="onKeydown"
    />
    <span class="search-count" data-testid="search-count">{{
      indexing ? "索引中…" : countText
    }}</span>
    <button
      type="button"
      class="icon-btn"
      data-testid="search-prev"
      aria-label="上一个"
      title="上一个（Shift+Enter）"
      @click="emit('prev')"
    >
      <AppIcon name="chevron-left" :size="14" />
    </button>
    <button
      type="button"
      class="icon-btn"
      data-testid="search-next"
      aria-label="下一个"
      title="下一个（Enter）"
      @click="emit('next')"
    >
      <AppIcon name="chevron-right" :size="14" />
    </button>
    <button
      type="button"
      class="seg-btn"
      :class="{ 'is-active': highlightAll }"
      data-testid="search-all"
      :aria-pressed="highlightAll"
      title="关掉后正文里只留当前这一条的高亮"
      @click="emit('toggle-all')"
    >
      高亮全部
    </button>
  </div>
</template>
