<script setup lang="ts">
/**
 * AI 面板的作用域芯片（三期 R4/T4，原型 01 页）：点开向上弹的三选一菜单，
 * 每项一行说明。作用域是「下一次新建会话」的属性；当前会话的作用域高亮显示。
 */
import { onBeforeUnmount, onMounted, ref } from "vue";
import AppIcon from "../common/AppIcon.vue";
import { type SessionScope } from "../../api/chat";

export interface ScopeOption {
  scope: SessionScope;
  name: string;
  desc: string;
}

const props = defineProps<{
  options: ScopeOption[];
  current: SessionScope;
  /** 只展示当前作用域、不给换（首页的流程态用它）。 */
  locked?: boolean;
}>();

const emit = defineEmits<{
  select: [scope: SessionScope];
}>();

const open = ref(false);
const wrap = ref<HTMLElement | null>(null);

function toggle() {
  if (props.locked) {
    return;
  }
  open.value = !open.value;
}

function choose(scope: SessionScope) {
  open.value = false;
  if (scope !== props.current) {
    emit("select", scope);
  }
}

function onDocumentPointerdown(event: Event) {
  const target = event.target;
  if (target instanceof Node && wrap.value?.contains(target)) {
    return;
  }
  open.value = false;
}

function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    open.value = false;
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
  <div ref="wrap" class="scope-wrap" :class="{ 'is-open': open }">
    <button
      type="button"
      class="scope-chip"
      data-testid="scope-chip"
      :aria-haspopup="true"
      :aria-expanded="open"
      :title="locked ? '作用域由当前流程决定' : '选择作用域'"
      @click="toggle"
    >
      <span class="scope-label">{{
        options.find((o) => o.scope === current)?.name ?? current
      }}</span>
      <AppIcon v-if="!locked" name="chevron-down" :size="12" class="chev" />
    </button>
    <div v-if="open" class="scope-menu" role="menu" aria-label="选择作用域">
      <button
        v-for="option in options"
        :key="option.scope"
        type="button"
        class="scope-opt"
        :class="{ 'is-current': option.scope === current }"
        :data-testid="`scope-opt-${option.scope}`"
        role="menuitem"
        @click="choose(option.scope)"
      >
        <span class="scope-name">{{ option.name }}</span>
        <span class="scope-desc">{{ option.desc }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
/* 原型 shared.css 的 scope-chip / scope-menu（向上弹）。 */
.scope-wrap {
  position: relative;
}

.scope-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  background: transparent;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  cursor: pointer;
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.04em;
  color: var(--fg);
  white-space: nowrap;
}

.scope-chip:hover {
  background: var(--surface);
}

.scope-chip .chev {
  color: var(--muted);
}

.scope-menu {
  position: absolute;
  bottom: calc(100% + 6px);
  left: 0;
  z-index: 14;
  width: 250px;
  background: var(--bg);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
}

.scope-opt {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 100%;
  padding: 8px 12px;
  background: none;
  border: none;
  cursor: pointer;
  text-align: left;
}

.scope-opt + .scope-opt {
  border-top: 1px solid var(--border-soft);
}

.scope-opt:hover,
.scope-opt.is-current {
  background: var(--surface);
}

.scope-name {
  font-size: 12px;
  color: var(--fg);
}

.scope-desc {
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--muted);
}
</style>
