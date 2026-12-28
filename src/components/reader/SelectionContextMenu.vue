<script setup lang="ts">
/**
 * 正文选区的右键菜单（三期 R4/T5；原型 page-1 的 .ctx-menu + .hl-pop）。
 *
 * 翻译 / 复制 / 添加备注 / 添加底色（点开是菜单旁边的小弹层，四色选一）；
 * 选区压到了已有的底色时多一项「清除底色」（任务书要求的清除入口，原型里没有）。
 * 译文栏里的选区（R5-B/B3，translated 模式）只给「复制 / 问 AI」——划线翻译、
 * 加底色、加备注都只作用于原文栏。
 *
 * 按视口坐标摆在右键的位置，贴边时往回收（内容不伸出显示范围）。
 * 点外面 / Esc / 正文滚动都关掉（发 close，显隐由父组件管）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { HIGHLIGHT_COLORS, type HighlightColor } from "../../api/highlights";
import AppIcon from "../common/AppIcon.vue";

const props = defineProps<{
  /** 右键的位置（视口坐标） */
  x: number;
  y: number;
  /** 选区压到了已有的底色：多一项「清除底色」 */
  overHighlight: boolean;
  /** 译文栏里的选区（R5-B/B3）：没有翻译 / 解释（译文已是中文）。 */
  translated?: boolean;
  /** 译文栏的选区锚到了对应原文位置（R6-B/D3）：备注与底色才出现在菜单里。 */
  translatedMapped?: boolean;
}>();

const emit = defineEmits<{
  translate: [];
  explain: [];
  copy: [];
  note: [];
  ask: [];
  color: [color: HighlightColor];
  clearHighlight: [];
  close: [];
}>();

const COLOR_NAMES: Record<HighlightColor, string> = {
  yellow: "黄",
  green: "绿",
  blue: "蓝",
  pink: "粉",
};

const rootEl = ref<HTMLElement | null>(null);
const menuEl = ref<HTMLElement | null>(null);
const paletteEl = ref<HTMLElement | null>(null);
/** 「添加底色」点开后的色板 */
const paletteOpen = ref(false);

/** 菜单左上角：离视口边至少 8px（量不出来尺寸时——比如 jsdom——就按右键的位置）。 */
const menuPos = ref({ left: props.x, top: props.y });
/** 色板：菜单右侧、与菜单顶对齐；右边放不下就放到菜单左边。 */
const palettePos = ref({ left: props.x, top: props.y });

const GAP = 12;
const EDGE = 8;

async function place() {
  await nextTick();
  const menu = menuEl.value;
  if (!menu) {
    return;
  }
  const viewW = window.innerWidth;
  const viewH = window.innerHeight;
  const menuW = menu.offsetWidth;
  const menuH = menu.offsetHeight;
  const left = Math.max(EDGE, Math.min(props.x, viewW - menuW - EDGE));
  const top = Math.max(EDGE, Math.min(props.y, viewH - menuH - EDGE));
  menuPos.value = { left, top };
  const palette = paletteEl.value;
  if (!palette) {
    return;
  }
  const paletteW = palette.offsetWidth;
  const fitsRight = left + menuW + GAP + paletteW <= viewW - EDGE;
  palettePos.value = {
    left: fitsRight ? left + menuW + GAP : Math.max(EDGE, left - GAP - paletteW),
    top,
  };
}

// 色板开合之后菜单的高度变了：连色板一起重新摆。
watch(paletteOpen, () => {
  void place();
});

onMounted(() => {
  void place();
  document.addEventListener("pointerdown", onOutsidePointerDown, true);
  document.addEventListener("keydown", onKeydown, true);
  document.addEventListener("scroll", onScrolled, true);
});

onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", onOutsidePointerDown, true);
  document.removeEventListener("keydown", onKeydown, true);
  document.removeEventListener("scroll", onScrolled, true);
});

function onOutsidePointerDown(event: PointerEvent) {
  const target = event.target;
  if (target instanceof Node && rootEl.value?.contains(target)) {
    return;
  }
  emit("close");
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    event.stopPropagation();
    emit("close");
  }
}

function onScrolled(event: Event) {
  // 菜单自己在视口里是固定定位的，不会被滚动带着走；正文一滚位置就对不上了，关掉。
  if (event.target instanceof Node && rootEl.value?.contains(event.target)) {
    return;
  }
  emit("close");
}

const menuStyle = computed(() => ({
  left: `${menuPos.value.left}px`,
  top: `${menuPos.value.top}px`,
}));
const paletteStyle = computed(() => ({
  left: `${palettePos.value.left}px`,
  top: `${palettePos.value.top}px`,
}));
</script>

<template>
  <div ref="rootEl" class="ctx-root">
    <div
      ref="menuEl"
      class="ctx-menu"
      role="menu"
      aria-label="选区操作"
      data-testid="selection-context-menu"
      :style="menuStyle"
      @contextmenu.prevent
    >
      <button
        v-if="!translated"
        type="button"
        class="ctx-item"
        role="menuitem"
        data-testid="ctx-translate"
        @click="emit('translate')"
      >
        <AppIcon name="globe" :size="14" />翻译
      </button>
      <button
        v-if="!translated"
        type="button"
        class="ctx-item"
        role="menuitem"
        data-testid="ctx-explain"
        @click="emit('explain')"
      >
        <AppIcon name="chat" :size="14" />解释
      </button>
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        data-testid="ctx-ask"
        @click="emit('ask')"
      >
        <AppIcon name="spark" :size="14" />问 AI
      </button>
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        data-testid="ctx-copy"
        @click="emit('copy')"
      >
        <AppIcon name="copy" :size="14" />复制
      </button>
      <!-- 添加备注 / 添加底色（R6-B/D3）：译文栏也给——锚到这个译文块对应的原文位置；
           没锚到原文（块不在 / 原文层没画）就不出现。 -->
      <template v-if="!translated || translatedMapped">
        <button
          type="button"
          class="ctx-item"
          role="menuitem"
          data-testid="ctx-note"
          @click="emit('note')"
        >
          <AppIcon name="note" :size="14" />添加备注
        </button>
        <button
          type="button"
          class="ctx-item"
          :class="{ 'is-open': paletteOpen }"
          role="menuitem"
          data-testid="ctx-color"
          @click="paletteOpen = !paletteOpen"
        >
          <AppIcon name="drop" :size="14" />添加底色
        </button>
        <button
          v-if="overHighlight"
          type="button"
          class="ctx-item"
          role="menuitem"
          data-testid="ctx-clear-highlight"
          @click="emit('clearHighlight')"
        >
          <AppIcon name="x" :size="14" />清除底色
        </button>
      </template>
    </div>
    <div
      v-if="(!translated || translatedMapped) && paletteOpen"
      ref="paletteEl"
      class="hl-pop"
      role="menu"
      aria-label="选择底色"
      data-testid="highlight-palette"
      :style="paletteStyle"
      @contextmenu.prevent
    >
      <button
        v-for="color in HIGHLIGHT_COLORS"
        :key="color"
        type="button"
        class="swatch"
        :data-hl="color"
        :aria-label="`${COLOR_NAMES[color]}色底色`"
        :title="`${COLOR_NAMES[color]}色`"
        :data-testid="`hl-${color}`"
        @click="emit('color', color)"
      ></button>
    </div>
  </div>
</template>

<style scoped>
/* 根元素不占地方：菜单与色板各自按视口坐标固定定位（规则在 annotations.css）。
   根自己必须带高 z-index（R6-B/D2）：Chromium / WebKit 里 position: fixed 即使
   z-index: auto 也会自成一个层叠上下文——根不设 z 的话，整个菜单跟着阅读器的
   DOM 顺序走，会被排在后面的 AI 栏盖住（owner 意见 3 的「菜单被挡住」就是它）。 */
.ctx-root {
  position: fixed;
  left: 0;
  top: 0;
  width: 0;
  height: 0;
  z-index: 899;
}
</style>
