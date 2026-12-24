<script setup lang="ts">
/**
 * 文本选中浮条（T4.5 / M5）：在 PDF 文本层选中文字后浮出
 * 「翻译 / 解释 / 提问」工具条。动作连同选区位置、所在页码交给上层：
 * 翻译浮层要贴着选区出现，预填的提问要带上页码标记。
 */
import { onBeforeUnmount, onMounted, ref } from "vue";

/** 选区的位置（视口坐标）与它所在的页码。 */
export interface SelectionAnchor {
  /** 选区水平中点 */
  left: number;
  top: number;
  bottom: number;
  /** 选区起点所在的页；找不到时为 null */
  pageNumber: number | null;
}

defineProps<{
  /** 动作按钮启用状态（预留） */
  disabled?: boolean;
}>();

const emit = defineEmits<{
  action: [kind: "translate" | "explain" | "ask", text: string, anchor: SelectionAnchor];
}>();

const visible = ref(false);
const text = ref("");
const anchor = ref<SelectionAnchor>({ left: 0, top: 0, bottom: 0, pageNumber: null });
const style = ref<{ left: string; top: string }>({ left: "0px", top: "0px" });

onMounted(() => {
  document.addEventListener("mouseup", updateFromSelection);
  document.addEventListener("keyup", updateFromSelection);
});

onBeforeUnmount(() => {
  document.removeEventListener("mouseup", updateFromSelection);
  document.removeEventListener("keyup", updateFromSelection);
});

function updateFromSelection() {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    visible.value = false;
    return;
  }
  // 只在 PDF 文本层内的选择才出浮条。
  const container = selection.anchorNode?.parentElement?.closest(".textLayer");
  if (!container) {
    visible.value = false;
    return;
  }
  const selected = selection.toString();
  if (selected.trim() === "") {
    visible.value = false;
    return;
  }
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  const pageNumber = Number(
    container.closest("[data-page-number]")?.getAttribute("data-page-number"),
  );
  text.value = selected;
  anchor.value = {
    left: rect.left + rect.width / 2,
    top: rect.top,
    bottom: rect.bottom,
    pageNumber: Number.isInteger(pageNumber) && pageNumber > 0 ? pageNumber : null,
  };
  // 浮条出现在选区上方居中；贴近视口顶部时放选区下方。
  const above = rect.top > 56;
  style.value = {
    left: `${Math.max(anchor.value.left, 120)}px`,
    top: above ? `${rect.top - 44}px` : `${rect.bottom + 10}px`,
  };
  visible.value = true;
}

function act(kind: "translate" | "explain" | "ask") {
  if (text.value.trim() !== "") {
    emit("action", kind, text.value, { ...anchor.value });
  }
  visible.value = false;
}
</script>

<template>
  <div v-if="visible" class="selection-toolbar" :style="style" data-testid="selection-toolbar">
    <button type="button" data-testid="selection-translate" @click="act('translate')">翻译</button>
    <button type="button" data-testid="selection-explain" @click="act('explain')">解释</button>
    <button type="button" data-testid="selection-ask" @click="act('ask')">提问</button>
  </div>
</template>

<style scoped>
.selection-toolbar {
  position: fixed;
  transform: translateX(-50%);
  display: flex;
  gap: 2px;
  padding: 4px;
  background-color: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.25);
  z-index: 100;
}

.selection-toolbar button {
  border: none;
  background: transparent;
  color: var(--color-text);
  font-size: 13px;
  padding: 4px 10px;
  border-radius: 5px;
  cursor: pointer;
}

.selection-toolbar button:hover {
  background-color: var(--color-surface-hover);
  color: var(--color-accent);
}
</style>
