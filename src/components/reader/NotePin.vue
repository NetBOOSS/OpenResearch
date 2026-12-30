<script setup lang="ts">
/**
 * 位置备注的图钉（三期 R4/T5；原型 page-7 的 .note-pin）：26px 方块，中心钉在页面的
 * 比例坐标上（缩放不挪位）。
 *
 * - 悬停：预览卡（内容 + 时间 + 编辑 / 删除）。
 * - 点一下：进入编辑（输入浮层由父组件画在图钉旁边，这里只发 edit）。
 * - 按住拖动：换位置，松手才存（拖动中只是本地预览）。点与拖靠位移区分：没挪过就是点。
 *
 * 直接父元素必须是页面上的备注图层（PdfReader 渲染）：锚点比例和拖动位移都以它的尺寸换算。
 */
import { computed, onBeforeUnmount, ref } from "vue";
import type { NoteRecord } from "../../api/annotations";
import { noteMarker } from "../../reader/annotationStore";
import AppIcon from "../common/AppIcon.vue";
import NoteHoverCard from "./NoteHoverCard.vue";

const props = defineProps<{
  note: NoteRecord;
  /** 跳转过来时闪一下 */
  highlight: boolean;
  /** 它的输入浮层正开着：这时不出预览卡 */
  editing?: boolean;
}>();

const emit = defineEmits<{
  edit: [];
  remove: [];
  moved: [posX: number, posY: number];
}>();

const rootEl = ref<HTMLElement | null>(null);

const empty = computed(() => props.note.content.trim() === "");
/** R4 之前建的备注带颜色：图钉用对应的底色；无色就是中性的 surface-warm。 */
// v0.4.3/B：预设色的色值直接画在图钉上（旧四色沿用 hl-* 类）；无色没有内联样式。
const marker = computed(() => noteMarker(props.note.color));
const colorClass = computed(() => marker.value.class);
const chipStyle = computed(() => marker.value.style);

// ---------- 位置与拖动（松手才保存；拖动时只改本地预览坐标） ----------
const dragPos = ref<{ x: number; y: number } | null>(null);
const dragging = ref(false);
/** 刚拖完那一下 click 不算点击（浏览器的 pointerup 之后还会补一个 click）。 */
let suppressClick = false;
let stopDrag: (() => void) | null = null;

const anchorX = computed(() => dragPos.value?.x ?? props.note.posX);
const anchorY = computed(() => dragPos.value?.y ?? props.note.posY);

/** 当前锚点（比例坐标），验收脚本和测试直接读，不用解析内联样式。 */
const anchorText = computed(() => `${anchorX.value},${anchorY.value}`);

/** 比例保留 4 位小数（页宽的 0.01%），去掉浮点尾数，存库的值和界面显示的一致。 */
function ratio(value: number) {
  return Math.min(Math.max(Math.round(value * 10000) / 10000, 0), 1);
}

const wrapStyle = computed(() => ({
  left: `${(anchorX.value * 100).toFixed(3)}%`,
  top: `${(anchorY.value * 100).toFixed(3)}%`,
}));

/** 图钉靠页面左缘：预览卡改成左缘对齐，免得伸出页面。 */
const atLeftEdge = computed(() => anchorX.value < 0.25);
/** 图钉贴着页顶（上面放不下预览卡）：预览卡放图钉下面。 */
const atBottom = computed(() => anchorY.value < 0.2);

function onPointerdown(event: PointerEvent) {
  if (props.editing || dragging.value || event.button !== 0) {
    return;
  }
  const layer = rootEl.value?.parentElement;
  if (!layer) {
    return;
  }
  const rect = layer.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) {
    return;
  }
  const startX = event.clientX;
  const startY = event.clientY;
  const origin = { x: props.note.posX, y: props.note.posY };
  // jsdom 没有 setPointerCapture / PointerEvent：能捕获就捕获，不影响逻辑。
  try {
    rootEl.value?.setPointerCapture?.(event.pointerId ?? 0);
  } catch {
    // 捕获失败也能收 pointerup（指针没离开窗口时）。
  }
  const onMove = (move: PointerEvent) => {
    const dx = move.clientX - startX;
    const dy = move.clientY - startY;
    if (!dragging.value && Math.hypot(dx, dy) < 3) {
      return;
    }
    dragging.value = true;
    dragPos.value = {
      x: ratio(origin.x + dx / rect.width),
      y: ratio(origin.y + dy / rect.height),
    };
  };
  const onUp = () => {
    // 先记下再收监听（stopDrag 会把 dragging 复位）。
    const wasDragging = dragging.value;
    const end = dragPos.value;
    stopDrag?.();
    dragPos.value = null;
    if (wasDragging) {
      // 拖过了：接下来那个 click 是拖动的尾巴，不当成「点一下编辑」。
      suppressClick = true;
      if (end && (end.x !== props.note.posX || end.y !== props.note.posY)) {
        emit("moved", end.x, end.y);
      }
    }
  };
  stopDrag = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    stopDrag = null;
    dragging.value = false;
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

function onClick() {
  // 输入浮层已经开着（新放的草稿、正在编辑）：点图钉不再触发一次编辑。
  if (suppressClick) {
    suppressClick = false;
    return;
  }
  if (!props.editing) {
    emit("edit");
  }
}

onBeforeUnmount(() => {
  // 拖到一半备注被删 / 切了文献：别把监听漏在 window 上。
  stopDrag?.();
});
</script>

<template>
  <span
    ref="rootEl"
    class="note-pin-wrap"
    :class="{
      'is-highlight': highlight,
      'at-left-edge': atLeftEdge,
      'at-bottom': atBottom,
    }"
    :style="wrapStyle"
    :data-testid="`note-pin-${note.id}`"
    :data-note-id="note.id"
    :data-anchor="anchorText"
  >
    <button
      type="button"
      class="note-pin"
      :class="[colorClass, { dragging, 'is-empty': empty }]"
      :style="chipStyle"
      data-testid="note-pin-button"
      :aria-label="empty ? '位置备注（还没写内容）' : '位置备注图钉'"
      :title="empty ? '位置备注（还没写内容）：点一下补写；按住可拖动' : undefined"
      @pointerdown="onPointerdown"
      @click="onClick"
    >
      <AppIcon name="note" :size="13" />
    </button>
    <NoteHoverCard
      v-if="!editing && !dragging"
      :note="note"
      pinned
      @edit="emit('edit')"
      @remove="emit('remove')"
    />
  </span>
</template>
