<script setup lang="ts">
/**
 * 行尾的「…」操作菜单：点一下展开；选一项、点外面、Esc 或再点「…」收起。
 * 列表滚动时菜单贴着按钮一起走，按钮滚出窗口才收起。
 *
 * 菜单用固定定位贴在按钮下方（下面放不下就翻到按钮上方），不受列表滚动区的裁剪。
 * 点击不会传到外面的行上（行自己点击是「打开」）。
 */
import { nextTick, onBeforeUnmount, ref, watch } from "vue";
import AppIcon from "./AppIcon.vue";

export interface ActionMenuItem {
  key: string;
  label: string;
  /** 悬停时的一句话说明 */
  title?: string;
  /** 置灰不可点（例如日志还没生成） */
  disabled?: boolean;
  /** 挂在菜单项上的类名（容器查询据此整项显隐） */
  class?: string;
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
      class="icon-btn menu-trigger"
      :data-testid="`${props.testId}-trigger`"
      title="更多操作"
      aria-label="更多操作"
      aria-haspopup="menu"
      :aria-expanded="open"
      @click="toggle"
    >
      <AppIcon name="dots" />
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
        :class="item.class"
        :data-testid="`${props.testId}-${item.key}`"
        :title="item.title"
        :disabled="item.disabled"
        @click="choose(item.key)"
      >
        {{ item.label }}
      </button>
    </div>
  </span>
</template>

<style scoped>
/* 原型 shared.css 的 .menu：bg 底 + border-strong、直角、无内边距、项悬停浮面。 */
.action-menu {
  display: inline-flex;
}

.menu {
  position: fixed;
  z-index: 100;
  min-width: 128px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background-color: var(--bg);
}

.menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  border: none;
  background: transparent;
  color: var(--fg-2);
  font-family: inherit;
  font-size: 12.5px;
  text-align: left;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  white-space: nowrap;
}

.menu-item:hover,
.menu-item:focus-visible {
  background-color: var(--surface);
  color: var(--fg);
  outline: none;
}

.menu-item:disabled {
  color: var(--muted);
  cursor: not-allowed;
}

.menu-item:disabled:hover {
  background-color: transparent;
}
</style>
