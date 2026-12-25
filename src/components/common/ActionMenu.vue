<script setup lang="ts">
/**
 * 行尾的「…」操作菜单：点一下展开；选一项、点外面、Esc 或再点「…」收起。
 * 列表滚动时菜单贴着按钮一起走，按钮滚出窗口才收起。
 *
 * 菜单用固定定位贴在按钮下方（下面放不下就翻到按钮上方），不受列表滚动区的裁剪。
 * 点击不会传到外面的行上（行自己点击是「打开」）。
 */
import { nextTick, onBeforeUnmount, ref, watch } from "vue";

export interface ActionMenuItem {
  key: string;
  label: string;
  /** 悬停时的一句话说明 */
  title?: string;
}

const props = defineProps<{
  items: ActionMenuItem[];
  /** 「…」按钮的 data-testid 是 `${testId}-trigger`，菜单项是 `${testId}-${key}` */
  testId: string;
}>();

const emit = defineEmits<{
  select: [key: string];
}>();

const open = ref(false);
const trigger = ref<HTMLButtonElement | null>(null);
const menu = ref<HTMLElement | null>(null);
const position = ref({ top: "0px", left: "0px" });

/** 把菜单放到按钮下方、右边对齐；下面放不下就翻到上方，两边都不出窗口。 */
function place() {
  const button = trigger.value?.getBoundingClientRect();
  const panel = menu.value?.getBoundingClientRect();
  if (!button || !panel) {
    return;
  }
  const margin = 8;
  let top = button.bottom + 4;
  if (top + panel.height > window.innerHeight - margin) {
    top = Math.max(margin, button.top - panel.height - 4);
  }
  const left = Math.max(
    margin,
    Math.min(button.right - panel.width, window.innerWidth - panel.width - margin),
  );
  position.value = { top: `${Math.round(top)}px`, left: `${Math.round(left)}px` };
}

function hide(focusTrigger = false) {
  if (!open.value) {
    return;
  }
  open.value = false;
  if (focusTrigger) {
    trigger.value?.focus();
  }
}

async function show() {
  open.value = true;
  await nextTick();
  place();
  menu.value?.querySelector<HTMLElement>("button")?.focus();
}

function toggle() {
  if (open.value) {
    hide();
  } else {
    void show();
  }
}

function choose(key: string) {
  hide(true);
  emit("select", key);
}

/** 点外面（按钮和菜单之外）收起。 */
function onDocumentPointerdown(event: Event) {
  const target = event.target;
  if (!(target instanceof Node)) {
    return;
  }
  if (menu.value?.contains(target) || trigger.value?.contains(target)) {
    return;
  }
  hide();
}

/** 焦点不一定还在菜单里（点了一下菜单的空白处就跑到 body 了）：Esc 在整个文档上接。 */
function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    hide(true);
  }
}

/**
 * 列表滚动时菜单跟着按钮走（触摸板的惯性滚动会持续好一会儿，一滚就收起的话菜单根本点不开）；
 * 按钮滚出窗口才收起。菜单自己的滚动不算。
 */
function onDocumentScroll(event: Event) {
  if (event.target instanceof Node && menu.value?.contains(event.target)) {
    return;
  }
  const button = trigger.value?.getBoundingClientRect();
  if (!button) {
    return;
  }
  if (button.bottom < 0 || button.top > window.innerHeight) {
    hide();
    return;
  }
  place();
}

let listening = false;

function stopListening() {
  if (!listening) {
    return;
  }
  listening = false;
  document.removeEventListener("pointerdown", onDocumentPointerdown, true);
  document.removeEventListener("keydown", onDocumentKeydown, true);
  document.removeEventListener("scroll", onDocumentScroll, true);
}

watch(open, (isOpen) => {
  if (isOpen) {
    listening = true;
    document.addEventListener("pointerdown", onDocumentPointerdown, true);
    document.addEventListener("keydown", onDocumentKeydown, true);
    // scroll 不冒泡：用捕获在文档上接
    document.addEventListener("scroll", onDocumentScroll, true);
  } else {
    stopListening();
  }
});

onBeforeUnmount(stopListening);
</script>

<template>
  <span class="action-menu" @click.stop>
    <button
      ref="trigger"
      type="button"
      class="menu-trigger"
      :data-testid="`${props.testId}-trigger`"
      title="更多操作"
      aria-haspopup="menu"
      :aria-expanded="open"
      @click="toggle"
    >
      ⋯
    </button>
    <div
      v-if="open"
      ref="menu"
      class="menu"
      role="menu"
      :data-testid="`${props.testId}-menu`"
      :style="position"
    >
      <button
        v-for="item in props.items"
        :key="item.key"
        type="button"
        role="menuitem"
        class="menu-item"
        :data-testid="`${props.testId}-${item.key}`"
        :title="item.title"
        @click="choose(item.key)"
      >
        {{ item.label }}
      </button>
    </div>
  </span>
</template>

<style scoped>
.action-menu {
  display: inline-flex;
}

.menu-trigger {
  border: 1px solid var(--color-border);
  background: transparent;
  color: var(--color-text-secondary);
  border-radius: 4px;
  padding: 2px 7px;
  font-size: 12px;
  line-height: 1.2;
  cursor: pointer;
  white-space: nowrap;
}

.menu-trigger:hover,
.menu-trigger[aria-expanded="true"] {
  color: var(--color-text);
  background-color: var(--color-surface-hover);
}

.menu {
  position: fixed;
  z-index: 100;
  min-width: 120px;
  padding: 4px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background-color: var(--color-surface);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
}

.menu-item {
  display: block;
  width: 100%;
  border: none;
  background: transparent;
  color: var(--color-text);
  font-family: inherit;
  font-size: 13px;
  text-align: left;
  padding: 6px 10px;
  border-radius: 5px;
  cursor: pointer;
  white-space: nowrap;
}

.menu-item:hover,
.menu-item:focus-visible {
  background-color: var(--color-surface-hover);
  outline: none;
}
</style>
