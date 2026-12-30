<script setup lang="ts">
/**
 * 会话权限菜单（三期 R5-A/A4，owner 验收意见 18）：右栏 AI 面板与聊天视图头部各一个，换的是
 * 正在看的这个会话的权限档——请求批准 / 接受编辑 / 替我批准 / 完全访问（四项与图标照 owner
 * 给的那张图：选中的一档左边一个圆点、字和图标换成强调色）。
 *
 * 真正把关的是工具桥（每次工具调用都按会话读档，不靠提示词）。这里只做显示与切换：
 * - 按钮上显示实际生效的那一档：会话里单独选过的，没选过就是设置里的默认档；
 * - 选到的档正好是默认档时记成「跟默认档」（设置以后再改，它跟着变）；别的档记在会话上；
 * - 还没有会话（发第一条消息之前）不能按会话设：按钮灰着，悬停说明现在按的是默认档。
 *
 * 菜单从按钮右缘往左展开、贴在按钮下方（两处按钮都靠近右缘）。
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import type { PermissionLevel } from "../../api/chat";
import { chat, effectivePermission, setSessionPermission } from "../../ai/store";
import {
  PERMISSION_LEVEL_INFO,
  PERMISSION_LEVELS,
  permissionDefault,
} from "../../ai/permissionLevels";
import AppIcon from "../common/AppIcon.vue";

const props = withDefaults(
  defineProps<{
    /** 紧凑形态（AI 面板头部，v0.4.6 #2）：28×28 纯图标，当前档只在悬停提示里给全名 */
    compact?: boolean;
  }>(),
  { compact: false },
);

const open = ref(false);
const wrap = ref<HTMLElement | null>(null);
const trigger = ref<HTMLButtonElement | null>(null);

/** 实际生效的那一档（会话上选的，或设置里的默认档）。 */
const current = computed<PermissionLevel>(() => effectivePermission());
const info = computed(() => PERMISSION_LEVEL_INFO[current.value]);

/** 还没有会话：权限档是按会话记的，没法设。 */
const noSession = computed(() => chat.session === null);

/** 悬停提示：紧凑形态下按钮上没有档名，提示里补全「当前是哪一档」。 */
const toggleTitle = computed(() =>
  noSession.value
    ? `现在按设置里的默认档「${info.value.label}」；开始对话后可以按会话调整`
    : `这个会话的权限：${info.value.label}——存笔记、入库、联网检索要不要先问你`,
);

function toggle() {
  open.value = !open.value;
}

function close(focusTrigger = false) {
  if (!open.value) {
    return;
  }
  open.value = false;
  if (focusTrigger) {
    trigger.value?.focus();
  }
}

/** 选一档：正好是默认档就记成「跟默认档」，别的档记在会话上。 */
async function pick(level: PermissionLevel) {
  close(true);
  await setSessionPermission(level === permissionDefault.level ? null : level);
}

function onDocumentPointerdown(event: Event) {
  const target = event.target;
  if (target instanceof Node && wrap.value?.contains(target)) {
    return;
  }
  close();
}

function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    close(true);
  }
}

onMounted(() => {
  document.addEventListener("pointerdown", onDocumentPointerdown, true);
  document.addEventListener("keydown", onDocumentKeydown, true);
});

onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", onDocumentPointerdown, true);
  document.removeEventListener("keydown", onDocumentKeydown, true);
});
</script>

<template>
  <div ref="wrap" class="permission-menu">
    <button
      ref="trigger"
      type="button"
      class="permission-toggle"
      :class="{ 'is-compact': props.compact }"
      data-testid="permission-menu-toggle"
      :aria-haspopup="true"
      :aria-expanded="open"
      :disabled="noSession"
      :title="toggleTitle"
      :aria-label="`会话权限：${info.label}`"
      @click="toggle"
    >
      <AppIcon :name="info.icon" :size="13" />
      <span class="permission-label" data-testid="permission-current">{{ info.label }}</span>
      <AppIcon name="chevron-down" :size="12" class="chev" />
    </button>
    <div v-if="open" class="permission-dropdown" role="menu" data-testid="permission-menu">
      <button
        v-for="level in PERMISSION_LEVELS"
        :key="level"
        type="button"
        class="permission-option"
        :class="{ selected: level === current }"
        role="menuitemradio"
        :aria-checked="level === current"
        :data-testid="`permission-option-${level}`"
        @click="pick(level)"
      >
        <span class="permission-dot" aria-hidden="true"></span>
        <AppIcon :name="PERMISSION_LEVEL_INFO[level].icon" :size="14" />
        <span class="permission-name">{{ PERMISSION_LEVEL_INFO[level].label }}</span>
        <span
          v-if="level === permissionDefault.level"
          class="permission-default-tag"
          data-testid="permission-default-tag"
          title="设置里的默认档：新会话和没单独选过的会话都用它"
        >
          默认
        </span>
      </button>
      <p class="permission-caption" data-testid="permission-caption">{{ info.detail }}</p>
    </div>
  </div>
</template>

<style scoped>
/* 强调色（选中的那一档）：照 owner 参考图的琥珀色；深色底上亮一点、浅色底上深一点。 */
.permission-menu {
  --permission-accent: #d9a44a;
  position: relative;
  display: inline-flex;
  flex: none;
  max-width: 100%;
  font-size: 12px;
}

:global(html[data-theme="light"]) .permission-menu {
  --permission-accent: #a16207;
}

.permission-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
  padding: 3px 7px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
}

.permission-toggle:hover:not(:disabled),
.permission-toggle[aria-expanded="true"] {
  background-color: var(--surface-hover);
  border-color: var(--border-strong);
}

.permission-toggle.is-compact {
  width: 28px;
  height: 28px;
  padding: 0;
  justify-content: center;
  border-color: transparent;
}

.permission-toggle.is-compact:hover:not(:disabled),
.permission-toggle.is-compact[aria-expanded="true"] {
  border-color: var(--border);
}

.permission-toggle.is-compact .permission-label,
.permission-toggle.is-compact .chev {
  display: none;
}

.permission-toggle:disabled {
  cursor: not-allowed;
  color: var(--muted);
}

.permission-label {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
}

.permission-toggle .chev {
  color: var(--muted);
}

.permission-dropdown {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 30;
  width: 208px;
  padding: 6px;
  background-color: var(--bg);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
}

.permission-option {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 8px 7px 4px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg);
  font-family: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}

.permission-option:hover,
.permission-option:focus-visible {
  background-color: var(--surface-hover);
}

.permission-option.selected {
  color: var(--permission-accent);
  font-weight: 600;
}

/* 选中那一档左边的圆点；没选中的行留同样的宽度，图标对齐。 */
.permission-dot {
  flex: none;
  width: 14px;
  height: 14px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.permission-dot::after {
  content: "";
  width: 7px;
  height: 7px;
  border-radius: var(--radius-pill);
  background: transparent;
}

.permission-option.selected .permission-dot::after {
  background: var(--permission-accent);
}

.permission-name {
  flex: 1 1 auto;
  min-width: 0;
  white-space: nowrap;
}

.permission-default-tag {
  flex: none;
  padding: 0 5px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--muted);
  font-family: var(--font-mono);
  font-size: 10px;
  font-weight: 400;
}

.permission-caption {
  margin: 5px 4px 2px;
  padding-top: 6px;
  border-top: 1px solid var(--border);
  color: var(--fg-2);
  font-size: 11.5px;
  line-height: 1.5;
}
</style>
