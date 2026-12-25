<script setup lang="ts">
/**
 * 页面上的一个备注框（T7.1）：按比例定位，缩放不挪位。
 *
 * - 显示态：点正文进入编辑；头部是拖动手把（按住拖到新位置，松手才保存）+ 编辑、删除。
 * - 编辑态：textarea，Enter 或失焦保存，Shift+Enter 换行，Esc 取消；上方一排色点换颜色。
 *   新备注的草稿（还没存库）反过来：Esc 也保存——它没有「改了一半的旧内容」可退回去。
 * - 拖动中只在本地预览，pointerup 才发出一次 moved（比例坐标），由父组件持久化。
 *
 * 直接父元素必须是页面上的备注图层（PdfReader 渲染）：锚点比例和拖动位移都以它的尺寸换算。
 */
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import type { NoteRecord } from "../../api/annotations";
import { NOTE_PALETTE } from "../../reader/annotationStore";

const props = withDefaults(
  defineProps<{
    note: NoteRecord;
    /** 父组件正在编辑这一条（同一时间只有一条在编辑） */
    editing: boolean;
    /** 跳转过来时闪一下 */
    highlight: boolean;
    /** Esc 也算保存（新备注的草稿）；默认 Esc 是取消这一轮的修改 */
    escapeSaves?: boolean;
    placeholder?: string;
  }>(),
  { escapeSaves: false, placeholder: "写点备注…（Enter 保存，Shift+Enter 换行，Esc 取消）" },
);

const emit = defineEmits<{
  edit: [];
  done: [];
  save: [content: string];
  recolor: [color: string];
  remove: [];
  moved: [posX: number, posY: number];
}>();

const rootEl = ref<HTMLElement | null>(null);
const textEl = ref<HTMLTextAreaElement | null>(null);

// ---------- 编辑 ----------
const draft = ref("");
/**
 * 这一轮编辑是否已经收尾（保存过 / 取消过 / 正在删除）。
 * 收尾后输入框会被卸载，WebKit 卸载聚焦中的元素时会补发一次 blur——不能再当成“失焦保存”，
 * 否则 Enter 之后重复保存、Esc 之后把取消的内容存进去、删除之后去写一条已经没了的备注。
 */
let finished = true;

function focusDraftEnd() {
  const el = textEl.value;
  if (!el) {
    return;
  }
  el.focus({ preventScroll: true });
  el.setSelectionRange(el.value.length, el.value.length);
}

function beginEditing() {
  finished = false;
  draft.value = props.note.content;
  void nextTick(focusDraftEnd);
}

watch(
  () => props.editing,
  (editing) => {
    if (editing) {
      beginEditing();
    } else {
      finished = true;
    }
  },
);

// 一挂载就在编辑态（刚插入的备注、切换阅读模式后重建的备注框）：watch 不会触发，这里补上。
onMounted(() => {
  if (props.editing) {
    beginEditing();
    focusDraftEnd();
  }
});

function saveDraft() {
  if (finished) {
    return;
  }
  finished = true;
  if (draft.value !== props.note.content) {
    emit("save", draft.value);
  }
  emit("done");
}

/**
 * 保存没成（后端出错）时由父组件调用：框留在原地，输入的文字还在，可以接着改、再存。
 * 父组件没有留着草稿的时候（已经收起）不要再调。
 */
function rearm() {
  finished = false;
}

defineExpose({ rearm });

function onTextKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) {
    // 输入法组字时的回车是「上屏」，不是保存。
    return;
  }
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    saveDraft();
  } else if (event.key === "Escape") {
    event.stopPropagation();
    if (props.escapeSaves) {
      saveDraft();
    } else {
      finished = true;
      emit("done");
    }
  }
}

// ---------- 删除（要点两下）----------
const confirmingRemove = ref(false);
let confirmTimer: ReturnType<typeof setTimeout> | null = null;

/** 第一下只是把按钮点红并提示，3 秒内再点一下才真的删——避免手滑删掉已写好的备注。 */
function removeNote() {
  if (!confirmingRemove.value) {
    confirmingRemove.value = true;
    confirmTimer = setTimeout(() => {
      confirmingRemove.value = false;
    }, 3000);
    return;
  }
  if (confirmTimer !== null) {
    clearTimeout(confirmTimer);
    confirmTimer = null;
  }
  confirmingRemove.value = false;
  finished = true;
  emit("remove");
}

// ---------- 位置与拖动（松手才保存；拖动时只改本地预览坐标） ----------
const dragPos = ref<{ x: number; y: number } | null>(null);
const dragging = ref(false);

const anchorX = computed(() => dragPos.value?.x ?? props.note.posX);
const anchorY = computed(() => dragPos.value?.y ?? props.note.posY);

/** 当前锚点（比例坐标），验收脚本和测试直接读，不用解析内联样式。 */
const anchorText = computed(() => `${anchorX.value},${anchorY.value}`);

/**
 * 锚点是相对页面宽高的百分比，缩放时比例不变。
 * 框本身是固定像素宽、不跟着页面缩放，所以贴到右边 / 下边时往回收一点，保证它留在页面内：
 * 横向至少留出框宽（200px）加 6px，纵向至少露出标题栏和第一行正文（64px）。
 */
const boxStyle = computed(() => ({
  left: `max(0px, min(${(anchorX.value * 100).toFixed(3)}%, calc(100% - 206px)))`,
  top: `min(${(anchorY.value * 100).toFixed(3)}%, calc(100% - 64px))`,
  "--note-color": props.note.color,
}));

/** 比例保留 4 位小数（页宽的 0.01%），去掉浮点尾数，存库的值和界面显示的一致。 */
function ratio(value: number) {
  return Math.min(Math.max(Math.round(value * 10000) / 10000, 0), 1);
}

let stopDrag: (() => void) | null = null;

function onHeadPointerdown(event: PointerEvent) {
  if (props.editing || dragging.value || event.button !== 0) {
    return;
  }
  // 头部右侧的编辑/删除按钮：点击就是点击，不起拖、不捕获指针（捕获会让 click 找不到按钮）。
  if (event.target instanceof Element && event.target.closest("button")) {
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
  event.preventDefault();
  const startX = event.clientX;
  const startY = event.clientY;
  const origin = { x: props.note.posX, y: props.note.posY };
  dragging.value = true;
  // jsdom 没有 setPointerCapture / PointerEvent：能捕获就捕获，不影响逻辑。
  try {
    rootEl.value?.setPointerCapture?.(event.pointerId ?? 0);
  } catch {
    // 捕获失败也能收 pointerup（指针没离开窗口时）。
  }
  const onMove = (move: PointerEvent) => {
    dragPos.value = {
      x: ratio(origin.x + (move.clientX - startX) / rect.width),
      y: ratio(origin.y + (move.clientY - startY) / rect.height),
    };
  };
  const onUp = () => {
    stopDrag?.();
    const end = dragPos.value;
    dragPos.value = null;
    if (end && (end.x !== props.note.posX || end.y !== props.note.posY)) {
      emit("moved", end.x, end.y);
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

onUnmounted(() => {
  // 拖到一半备注被删/切了文献：别把监听和计时器漏在 window 上。
  stopDrag?.();
  if (confirmTimer !== null) {
    clearTimeout(confirmTimer);
  }
});

/** 点击框身不穿透到页面（插入模式下不会在备注上再插一个新备注）。 */
function stopClick(event: MouseEvent) {
  event.stopPropagation();
}
</script>

<template>
  <div
    ref="rootEl"
    class="note-box"
    :class="{ editing: props.editing, highlight: props.highlight, dragging }"
    :data-testid="`note-box-${props.note.id}`"
    :data-anchor="anchorText"
    :style="boxStyle"
    @click.stop="stopClick"
  >
    <div
      class="note-head"
      data-testid="note-head"
      :title="props.editing ? undefined : '按住拖动；松手保存位置'"
      @pointerdown="onHeadPointerdown"
    >
      <span class="note-dot" :style="{ background: props.note.color }"></span>
      <span class="note-page">第 {{ props.note.page }} 页</span>
      <span class="note-head-actions">
        <button
          v-if="!props.editing"
          type="button"
          class="note-btn"
          data-testid="note-edit"
          title="编辑这条备注"
          @click.stop="emit('edit')"
        >
          ✎
        </button>
        <button
          type="button"
          class="note-btn note-remove"
          :class="{ danger: confirmingRemove }"
          data-testid="note-delete"
          :title="confirmingRemove ? '再点一次确认删除' : '删除这条备注'"
          @click.stop="removeNote"
        >
          <template v-if="confirmingRemove">删除？</template>
          <template v-else>×</template>
        </button>
      </span>
    </div>

    <div v-if="props.editing" class="note-editing">
      <div class="note-palette">
        <button
          v-for="color in NOTE_PALETTE"
          :key="color"
          type="button"
          class="note-swatch"
          :class="{ active: color === props.note.color }"
          :data-testid="`note-color-${color}`"
          :title="color"
          :style="{ background: color }"
          @mousedown.prevent
          @click.stop="emit('recolor', color)"
        ></button>
      </div>
      <textarea
        ref="textEl"
        v-model="draft"
        class="note-text"
        rows="4"
        maxlength="2000"
        :placeholder="props.placeholder"
        data-testid="note-text"
        @blur="saveDraft"
        @keydown="onTextKeydown"
      ></textarea>
    </div>
    <div v-else class="note-body" data-testid="note-body" title="点击编辑" @click="emit('edit')">
      <span v-if="props.note.content.trim() === ''" class="note-empty">（空备注）</span>
      <template v-else>{{ props.note.content }}</template>
    </div>
  </div>
</template>

<style scoped>
.note-box {
  position: absolute;
  width: 200px;
  max-width: calc(100% - 12px);
  border: 1.5px solid var(--note-color);
  border-radius: 8px;
  /* 不透明：底下的正文不能透上来干扰阅读。底色按备注颜色淡淡染一层，一眼能分出不同颜色。 */
  background-color: color-mix(in srgb, var(--note-color) 24%, var(--color-surface));
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.18);
  font-size: 12px;
  user-select: none;
  z-index: 3;
  /* 备注图层默认不挡文本选择（pointer-events: none），框自己要能点、能拖 */
  pointer-events: auto;
}

.note-box.highlight {
  animation: note-flash 1.5s ease-out 1;
}

@keyframes note-flash {
  0%,
  60% {
    box-shadow: 0 0 0 4px color-mix(in srgb, var(--color-accent) 55%, transparent);
  }
  100% {
    box-shadow: 0 1px 4px rgba(0, 0, 0, 0.18);
  }
}

.note-box.dragging {
  cursor: grabbing;
  opacity: 0.9;
}

.note-head {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 2px 3px 2px 6px;
  cursor: grab;
  border-bottom: 1px solid color-mix(in srgb, currentColor 12%, transparent);
}

.note-box.editing .note-head {
  cursor: default;
}

.note-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: 0 0 auto;
}

.note-page {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--color-text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.note-head-actions {
  display: flex;
  gap: 3px;
  opacity: 0;
  transition: opacity 120ms;
}

.note-box:hover .note-head-actions,
.note-box.editing .note-head-actions,
.note-box:focus-within .note-head-actions {
  opacity: 1;
}

.note-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 22px;
  min-height: 20px;
  border: none;
  background: transparent;
  color: var(--color-text-secondary);
  font-size: 13px;
  line-height: 1;
  padding: 0 5px;
  border-radius: 4px;
  cursor: pointer;
}

.note-btn:hover {
  background-color: var(--color-surface-hover);
  color: var(--color-text);
}

.note-remove.danger {
  background-color: #d04545;
  color: #fff;
  font-size: 12px;
}

.note-editing {
  padding: 4px 6px 6px;
}

.note-palette {
  display: flex;
  gap: 4px;
  margin-bottom: 4px;
}

.note-swatch {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 1px solid rgba(0, 0, 0, 0.25);
  cursor: pointer;
  padding: 0;
}

.note-swatch.active {
  outline: 2px solid var(--color-accent);
  outline-offset: 1px;
}

.note-text {
  width: 100%;
  resize: none;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  padding: 4px 6px;
  font: inherit;
  color: var(--color-text);
  background-color: var(--color-bg);
}

.note-body {
  padding: 4px 6px 6px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  overflow-y: auto;
  max-height: 220px;
  cursor: text;
  color: var(--color-text);
}

.note-empty {
  color: var(--color-text-secondary);
}
</style>
