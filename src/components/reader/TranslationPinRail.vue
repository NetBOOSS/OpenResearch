<script setup lang="ts">
/**
 * 对照栏（三期 R4/T7；原型 page-5 的 pin-rail）：从翻译卡上「固定」下来的几条划线译文，
 * 竖着堆在阅读区右边，每条原文在上、译文在下，单条可关。固定时还在译的，这里接着长。
 * 状态在 src/ai/selectionTranslation.ts 里；这里只管显示。
 */
import AppIcon from "../common/AppIcon.vue";
import TranslationBody from "./TranslationBody.vue";
import { selectionPins, unpinTranslation } from "../../ai/selectionTranslation";
</script>

<template>
  <aside class="pin-rail" aria-label="对照栏" data-testid="translation-pin-rail">
    <div class="pin-head">
      <span class="eyebrow">对照栏</span>
      <span class="tag" data-testid="translation-pin-count">
        已固定 {{ selectionPins.items.length }} 段
      </span>
    </div>
    <div
      v-for="pin in selectionPins.items"
      :key="pin.id"
      class="pin-seg"
      :data-testid="`translation-pin-${pin.id}`"
    >
      <button
        type="button"
        class="icon-btn pin-close"
        title="关闭这一条"
        aria-label="关闭这一条"
        data-testid="translation-pin-close"
        @click="unpinTranslation(pin.id)"
      >
        <AppIcon name="x" :size="13" />
      </button>
      <TranslationBody
        :test-id="`translation-pin-${pin.id}`"
        :source="pin.source"
        :content="pin.content"
        :status="pin.status"
        :error="pin.error"
      />
    </div>
  </aside>
</template>
