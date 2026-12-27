<script setup lang="ts">
/**
 * 文本选中浮条（T4.5 / M5；三期 R4/T5 改成原型的 floatbar 形态）：在 PDF 文本层
 * 选中文字后浮出「翻译 / 解释 / 问 AI / 加备注」。动作连同选区位置、所在页码交给上层：
 * 翻译浮层要贴着选区出现，预填的提问要带上页码标记，加备注的输入浮层落在选区行尾。
 *
 * 摆放（原型：浮条在选区上方、左缘对齐选区起点）；贴近视口顶部时放选区下方，
 * 左右贴边时往回收，内容不伸出显示范围。
 */
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import AppIcon from "../common/AppIcon.vue";
import type { IconName } from "../common/icons";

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

export type SelectionAction = "translate" | "explain" | "ask" | "note";

const emit = defineEmits<{
  action: [kind: SelectionAction, text: string, anchor: SelectionAnchor];
}>();

const ACTIONS: Array<{ kind: SelectionAction; label: string; icon: IconName }> = [
  { kind: "translate", label: "翻译", icon: "globe" },
  { kind: "explain", label: "解释", icon: "chat" },
  { kind: "ask", label: "问 AI", icon: "spark" },
  { kind: "note", label: "加备注", icon: "note" },
];

/** 浮条离视口边的最小距离。 */
const EDGE = 8;

const rootEl = ref<HTMLElement | null>(null);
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
  // 浮条出现在选区上方；贴近视口顶部时放选区下方。
  const above = rect.top > 56;
  style.value = {
    left: `${Math.max(rect.left, EDGE)}px`,
    top: above ? `${rect.top - 40}px` : `${rect.bottom + 10}px`,
  };
  visible.value = true;
  // 右边放不下（选区贴着视口右缘）：等浮条量得出宽度再往回收。
  void nextTick(() => {
    const width = rootEl.value?.offsetWidth ?? 0;
    const maxLeft = Math.max(EDGE, window.innerWidth - width - EDGE);
    if (style.value.left !== `${Math.min(Math.max(rect.left, EDGE), maxLeft)}px`) {
      style.value = {
        ...style.value,
        left: `${Math.min(Math.max(rect.left, EDGE), maxLeft)}px`,
      };
    }
  });
}

function act(kind: SelectionAction) {
  if (text.value.trim() !== "") {
    emit("action", kind, text.value, { ...anchor.value });
  }
  visible.value = false;
}

/** 上层关掉浮条（右键菜单打开时）。 */
function hide() {
  visible.value = false;
}

defineExpose({ hide });
</script>

<template>
  <div
    v-if="visible"
    ref="rootEl"
    class="floatbar"
    role="toolbar"
    aria-label="选区操作"
    data-testid="selection-toolbar"
    :style="style"
  >
    <button
      v-for="action in ACTIONS"
      :key="action.kind"
      type="button"
      :data-testid="`selection-${action.kind}`"
      @click="act(action.kind)"
    >
      <AppIcon :name="action.icon" :size="14" />
      {{ action.label }}
    </button>
  </div>
</template>
