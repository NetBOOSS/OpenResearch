<script setup lang="ts">
/**
 * 树行的右键菜单（v0.4.6 #5）：按右键的视口坐标摆，贴边往回收；点外面 / Esc / 选一项收起。
 * 固定定位，不受树滚动区的裁剪。点击不传到外面的行上（行自己点击是展开 / 打开）。
 */
import { nextTick, onBeforeUnmount, ref, watch } from "vue";

export interface ContextMenuItem {
  key: string;
  label: string;
  title?: string;
}

const props = defineProps<{
  open: boolean;
  /** 右键的视口坐标 */
  x: number;
  y: number;
  items: ContextMenuItem[];
  testId: string;
}>();

const emit = defineEmits<{
  select: [key: string];
  close: [];
}>();

const menu = ref<HTMLElement | null>(null);
const position = ref({ top: "0px", left: "0px" });

/** 摆到右键的位置，下面 / 右边放不下就往回收，两边都不出窗口。 */
function place() {
  const element = menu.value;
  if (element === null) {
    return;
  }
  const rect = element.getBoundingClientRect();
  const margin = 8;
  const left = Math.max(margin, Math.min(props.x, window.innerWidth - rect.width - margin));
  const top = Math.max(margin, Math.min(props.y, window.innerHeight - rect.height - margin));
  position.value = { top: `${Math.round(top)}px`, left: `${Math.round(left)}px` };
}

function close() {
  emit("close");
}

function onDocumentPointerdown(event: Event) {
  if (event.target instanceof Node && menu.value?.contains(event.target)) {
    return;
  }
  close();
}

function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    event.preventDefault();
    close();
  }
}

/** 树一滚菜单就收起（菜单是固定定位的，不跟着行走）。 */
function onDocumentScroll(event: Event) {
  if (event.target instanceof Node && menu.value?.contains(event.target)) {
    return;
  }
  close();
}

function stopListening() {
  document.removeEventListener("pointerdown", onDocumentPointerdown, true);
  document.removeEventListener("keydown", onDocumentKeydown, true);
  document.removeEventListener("scroll", onDocumentScroll, true);
}

watch(
  () => props.open,
  async (open) => {
    stopListening();
    if (!open) {
      return;
    }
    await nextTick();
    place();
    menu.value?.querySelector<HTMLElement>("button")?.focus();
    document.addEventListener("pointerdown", onDocumentPointerdown, true);
    document.addEventListener("keydown", onDocumentKeydown, true);
    document.addEventListener("scroll", onDocumentScroll, true);
  },
  { immediate: true },
);

onBeforeUnmount(stopListening);
</script>

<template>
  <div
    v-if="open"
    ref="menu"
    class="context-menu"
    role="menu"
    :data-testid="testId"
    :style="position"
    @click.stop
    @contextmenu.prevent.stop
  >
    <button
      v-for="item in items"
      :key="item.key"
      type="button"
      role="menuitem"
      class="context-menu-item"
      :data-testid="`${testId}-${item.key}`"
      :title="item.title"
      @click="
        emit('select', item.key);
        close();
      "
    >
      {{ item.label }}
    </button>
  </div>
</template>

<style scoped>
.context-menu {
  position: fixed;
  z-index: 100;
  min-width: 128px;
  padding: 4px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background-color: var(--bg);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
}

.context-menu-item {
  display: flex;
  align-items: center;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg-2);
  font-family: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
}

.context-menu-item:hover,
.context-menu-item:focus-visible {
  background-color: var(--surface);
  color: var(--fg);
  outline: none;
}
</style>
