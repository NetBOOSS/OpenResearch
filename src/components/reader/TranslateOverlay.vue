<script setup lang="ts">
/**
 * 划选翻译卡（T6.1；三期 R4/T7 照原型 page-5 的 trans-card）：贴着选区浮出，原文在上、译文在下。
 * 头上两个钮：「固定」把这条译文放进右侧对照栏（再点一下取消），「关闭」。
 * 状态在 src/ai/selectionTranslation.ts 里；这里只管摆放与按钮。
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import AppIcon from "../common/AppIcon.vue";
import TranslationBody from "./TranslationBody.vue";
import {
  closeSelectionTranslation,
  pinSelectionTranslation,
  selection,
  unpinTranslation,
} from "../../ai/selectionTranslation";

/** 卡片宽（原型 .trans-card）。 */
const WIDTH = 300;
/** 距视口边缘的最小留白。 */
const GUTTER = 8;
/** 阅读器工具条的高度：卡片不压在它上面。 */
const TOOLBAR = 52;
/** 选区下面至少要留出这么高，卡片才放下面。 */
const ROOM_BELOW = 200;

const root = ref<HTMLElement | null>(null);

/**
 * 摆放（原型：卡片在选区下面、左缘对齐选区起点）；左右贴边时往回收。
 * 选区下面放不下时放选区上面（贴着底边定位，译文变长时向上长）。
 * 位置只在这一个译文期间算，流式过程中不跳动。
 */
const style = computed((): Record<string, string> => {
  if (!selection.open) {
    return {};
  }
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const left = Math.min(
    Math.max(selection.left, GUTTER),
    Math.max(GUTTER, viewportWidth - WIDTH - GUTTER),
  );
  const below = viewportHeight - selection.bottom - GUTTER;
  if (below >= Math.min(ROOM_BELOW, viewportHeight * 0.3)) {
    return {
      left: `${left}px`,
      top: `${selection.bottom + GUTTER}px`,
      maxHeight: `${Math.max(below, 96)}px`,
    };
  }
  return {
    left: `${left}px`,
    bottom: `${viewportHeight - selection.top + GUTTER}px`,
    maxHeight: `${Math.max(selection.top - TOOLBAR - GUTTER, 96)}px`,
  };
});

const pinned = computed(() => selection.pinnedId !== null);

/** 固定 / 取消固定。 */
function togglePin() {
  if (selection.pinnedId === null) {
    pinSelectionTranslation();
  } else {
    unpinTranslation(selection.pinnedId);
  }
}

function close() {
  closeSelectionTranslation();
}

/** 点卡片外面、按 Esc：关闭（固定着的译文留在对照栏里接着长）。 */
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
    class="trans-card"
    :style="style"
    data-testid="translate-overlay"
    role="dialog"
    aria-label="划线翻译"
  >
    <div class="trans-head">
      <span class="eyebrow">划线翻译</span>
      <span class="trans-actions">
        <button
          type="button"
          class="icon-btn"
          :class="{ 'is-active': pinned }"
          data-testid="translate-overlay-pin"
          :title="pinned ? '取消固定' : '固定成侧边对照栏'"
          :aria-label="pinned ? '取消固定' : '固定成侧边对照栏'"
          :aria-pressed="pinned"
          :disabled="selection.status === 'error'"
          @click="togglePin"
        >
          <AppIcon name="chevrons-right" :size="13" />
        </button>
        <button
          type="button"
          class="icon-btn"
          data-testid="translate-overlay-close"
          title="关闭"
          aria-label="关闭翻译卡片"
          @click="close"
        >
          <AppIcon name="x" :size="13" />
        </button>
      </span>
    </div>
    <TranslationBody
      test-id="translate-overlay"
      :source="selection.source"
      :content="selection.content"
      :status="selection.status"
      :error="selection.error"
    />
  </div>
</template>
