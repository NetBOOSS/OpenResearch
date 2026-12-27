<script setup lang="ts">
/**
 * 右侧工具箱（三期 R1/T1/T2；R5/C4 按 owner 意见 13 清理标签条）：右栏的外壳，整体可以
 * 收起成一条窄竖栏。顶栏只留「AI 助手 | 备注」两个标签 + 收起「»」——原来的「清空」和
 * 设置齿轮删掉了（owner 第二次提）：备注的清空收进备注面板自己的顶行，AI 会话的清空
 * 由 Lane-A 收进对话面板的内部菜单（交接见 P3R5C 报告）；设置从左下角的设置钮进。
 *
 * 收起状态、当前标签与展开宽度（R5/C2 可拖）都记在本地（toolboxStore），重启后保持。
 *
 * 「AI 助手」标签里是原来的 AI 面板（会话、回答方式、对话），功能不变；
 * 「备注」标签是当前文献的备注列表（T3）。
 */
import { onBeforeUnmount, ref, watch } from "vue";
import type { PaperRecord } from "../../api/library";
import {
  TOOLBOX_DEFAULT_WIDTH,
  clampWidth,
  switchToolboxTab,
  toolbox,
  type ToolboxTab,
} from "./toolboxStore";
import AiPanel from "./AiPanel.vue";
import NotesPanel from "./NotesPanel.vue";
import AppIcon from "../common/AppIcon.vue";
import PermissionDialog from "../ai/PermissionDialog.vue";

const props = defineProps<{
  /** 正在阅读的文献；null = 文献列表（AI 是工作台会话，备注没有对象） */
  paper?: PaperRecord | null;
  /** 设置页里改动了配置（App 递增）：AI 面板据此重读使用中的配置 */
  settingsVersion?: number;
}>();

const emit = defineEmits<{
  /** AI 面板「去配置」发来的：App 打开独立设置页（R1/T4） */
  "open-settings": [];
}>();

function toggle() {
  toolbox.collapsed = !toolbox.collapsed;
}

function selectTab(tab: ToolboxTab) {
  switchToolboxTab(tab);
}

// ---------- 拖宽（R5/C2，owner 意见 14） ----------
/**
 * 右栏左缘那道把手：按住左右拖调节宽度（260–560），松手即持久化（store 的 watch 写本地），
 * 双击回默认 340。move / up 挂在 window 上：指针拖出把手范围也跟手，不依赖指针捕获。
 */
const dragging = ref(false);
let dragStartX = 0;
let dragStartWidth = 0;

function onResizeStart(event: PointerEvent) {
  if (event.button !== 0) {
    return;
  }
  dragging.value = true;
  dragStartX = event.clientX;
  dragStartWidth = toolbox.width;
  window.addEventListener("pointermove", onResizeMove);
  window.addEventListener("pointerup", onResizeEnd);
}

function onResizeMove(event: PointerEvent) {
  // 把手在左缘：指针往左移多少，右栏加宽多少。
  toolbox.width = clampWidth(dragStartWidth + (dragStartX - event.clientX));
}

function onResizeEnd() {
  dragging.value = false;
  window.removeEventListener("pointermove", onResizeMove);
  window.removeEventListener("pointerup", onResizeEnd);
}

/** 拖动期间全页面统一 col-resize 光标、不吃选字（全局样式 .toolbox-dragging）。 */
watch(dragging, (on) => {
  document.body.classList.toggle("toolbox-dragging", on);
});

onBeforeUnmount(() => {
  window.removeEventListener("pointermove", onResizeMove);
  window.removeEventListener("pointerup", onResizeEnd);
  document.body.classList.remove("toolbox-dragging");
});
</script>

<template>
  <aside
    v-if="!toolbox.collapsed"
    class="tool-dock"
    :class="{ 'is-dragging': dragging }"
    data-testid="tool-dock"
    :style="{ width: `${toolbox.width}px`, flex: `0 0 ${toolbox.width}px` }"
  >
    <div
      class="tool-resizer"
      data-testid="tool-dock-resizer"
      title="拖动调节宽度（双击恢复默认）"
      aria-label="调节工具箱宽度"
      @pointerdown="onResizeStart"
      @dblclick="toolbox.width = TOOLBOX_DEFAULT_WIDTH"
    ></div>
    <header class="pane-header tool-header" data-testid="tool-dock-header">
      <div class="seg tab-bar" role="tablist" aria-label="工具箱标签">
        <button
          type="button"
          role="tab"
          class="seg-btn"
          :class="{ 'is-active': toolbox.tab === 'ai' }"
          :aria-selected="toolbox.tab === 'ai'"
          data-testid="toolbox-tab-ai"
          @click="selectTab('ai')"
        >
          AI 助手
        </button>
        <button
          type="button"
          role="tab"
          class="seg-btn"
          :class="{ 'is-active': toolbox.tab === 'notes' }"
          :aria-selected="toolbox.tab === 'notes'"
          data-testid="toolbox-tab-notes"
          @click="selectTab('notes')"
        >
          备注
        </button>
      </div>
      <div class="header-actions">
        <button
          type="button"
          class="icon-btn"
          data-testid="tool-dock-collapse"
          title="收起工具箱"
          aria-label="收起工具箱"
          @click="toggle"
        >
          <AppIcon name="chevrons-right" />
        </button>
      </div>
    </header>

    <!-- 两个标签用 v-if 互斥渲染：切走时 AI 面板卸载（状态都在 store 里，切回来即恢复）。 -->
    <!-- 工具的确认框挂在工具箱顶层，不属于任何一个标签：工具挂起时切到备注，它还在、还能答
         （三期 R2/T4）。另一个选项「切标签自动暂停」没选：挂起的工具在主应用那头限时等着，
         暂停要改工具桥的协议。收起整个工具箱时它跟原来一样不显示。 -->
    <PermissionDialog class="tool-permission" />

    <AiPanel
      v-if="toolbox.tab === 'ai'"
      :paper="props.paper"
      :settings-version="props.settingsVersion"
      @open-settings="emit('open-settings')"
    />
    <NotesPanel v-else :paper="props.paper" />
  </aside>

  <div
    v-else
    class="tool-rail"
    data-testid="tool-dock-rail"
    :style="{ width: '36px', flex: '0 0 36px' }"
  >
    <button
      type="button"
      class="icon-btn"
      data-testid="tool-dock-expand"
      title="展开工具箱"
      aria-label="展开工具箱"
      @click="toggle"
    >
      <AppIcon name="chevrons-left" />
    </button>
  </div>
</template>

<style scoped>
.tool-dock {
  position: relative;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--bg);
  border-left: 1px solid var(--border);
}

/* 左缘拖宽把手（R5/C2）：5px 命中区，悬停 / 拖动时亮一道。 */
.tool-resizer {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 5px;
  z-index: 5;
  cursor: col-resize;
  touch-action: none;
}

.tool-resizer:hover,
.tool-dock.is-dragging .tool-resizer {
  background-color: var(--border-strong);
}

.tool-header {
  gap: 8px;
}

/* 确认框挪到了工具箱顶层：留白原来由 AI 面板的内容区给，现在自己给；它不跟着标签内容滚动。 */
.tool-dock > .tool-permission {
  flex: none;
  margin: 6px 10px;
}

.tab-bar {
  flex: 1 1 0;
  min-width: 0;
}

.tab-bar .seg-btn {
  flex: 1;
  justify-content: center;
}

.header-actions {
  display: flex;
  align-items: center;
}

.tool-rail {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 8px;
  background-color: var(--bg);
  border-left: 1px solid var(--border);
}
</style>
