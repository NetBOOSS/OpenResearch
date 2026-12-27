<script setup lang="ts">
/**
 * 一条划线译文：原文在上、译文在下（三期 R4/T7）。翻译卡和对照栏里的每一条共用它。
 * 译文还在路上时显示「正在翻译…」，失败显示原因；译文里的 Markdown、公式照常渲染。
 */
import { defineAsyncComponent } from "vue";
import type { SelectionTranslationStatus } from "../../ai/selectionTranslation";

// 渲染库不小，等第一条译文出现时再加载。
const MarkdownContent = defineAsyncComponent(() => import("../../ai/MarkdownContent.vue"));

defineProps<{
  source: string;
  content: string;
  status: SelectionTranslationStatus;
  error: string;
  /** 测试用的 id 前缀（translate-overlay / translation-pin） */
  testId: string;
}>();
</script>

<template>
  <div class="trans-src" :title="source" :data-testid="`${testId}-source`">{{ source }}</div>
  <div class="trans-dst" :data-testid="`${testId}-body`">
    <MarkdownContent v-if="content !== ''" :source="content" />
    <span v-else-if="status === 'streaming'" class="trans-state" :data-testid="`${testId}-waiting`">
      正在翻译…
    </span>
    <span v-else class="trans-error" :data-testid="`${testId}-error`">{{ error }}</span>
  </div>
</template>
