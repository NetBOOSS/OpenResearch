<script setup lang="ts">
/**
 * 右侧工具箱（三期 R1/T1/T2；R5/C4 按 owner 意见 13 清理标签条）：右栏的外壳，整体可以
 * 收起成一条窄竖栏。顶栏只留「AI 助手 | 备注」两个标签 + 收起「»」——原来的「清空」和
 * 设置齿轮删掉了（owner 第二次提）：备注的清空收进备注面板自己的顶行，AI 会话的清空
 * R5-A/A4 起在对话面板里（输入框上方那一行右端的垃圾桶钮，见 ClearConversation.vue）；
 * 设置从左下角的设置钮进。
 *
 * 收起状态、当前标签与展开宽度（R5/C2 可拖）都记在本地（toolboxStore），重启后保持。
 *
 * 「AI 助手」标签里是原来的 AI 面板（会话、回答方式、对话），功能不变；
 * 「备注」标签是当前文献的备注列表（T3）；
 * 「知识」标签（五期第 3 批 E 线 P5B3/E4 起在里面分两侧：脉络（节目录与每节内容）
 * 与图谱（原来的知识面板原样挪过去），见 knowledge/OutlineTab.vue。标签名按产品经理的
 * 定稿说明仍叫「知识」（P5B3/E4 曾改成「脉络」，P5E2/F0 改回）；标签的内部键仍是
 * "knowledge"（记在本地的那份不变）。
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
import OutlineTab from "../knowledge/OutlineTab.vue";
import AppIcon from "../common/AppIcon.vue";

const props = defineProps<{
  /** 正在阅读的文献；null = 文献列表（AI 是工作台会话，备注没有对象） */
  paper?: PaperRecord | null;
  /** 设置页里改动了配置（App 递增）：AI 面板据此重读使用中的配置 */
  settingsVersion?: number;
}>();

const emit = defineEmits<{
  /** AI 面板「去配置」发来的：App 打开独立设置页（R1/T4） */
  "open-settings": [];
  /** 点了历史会话里的一条（R5-A/A1）：App 进主区的聊天视图。 */
  "open-chat": [];
  /** 「脉络」标签的图谱侧点了「3D 全屏」（四期 M2）：App 进主区的知识全屏视图。 */
  "open-knowledge": [];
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
        <!-- 知识（四期 M2 建；owner 指定放备注右边）：里面分脉络 / 图谱两侧（五期第 3 批 E 线
             P5B3/E4；标签名按产品经理定稿说明仍叫「知识」，P5E2/F0 改回），见 knowledge/OutlineTab.vue。
             只对打开的文献有意义，没开文献时置灰。 -->
        <button
          type="button"
          role="tab"
          class="seg-btn"
          :class="{ 'is-active': toolbox.tab === 'knowledge' }"
          :aria-selected="toolbox.tab === 'knowledge'"
          :disabled="props.paper == null"
          :title="
            props.paper == null ? '打开一篇文献后可用' : '脉络（节目录与每节内容）与本文知识图谱'
          "
          data-testid="toolbox-tab-knowledge"
          @click="selectTab('knowledge')"
        >
          知识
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

    <!-- 三个标签用 v-if 互斥渲染：切走时 AI 面板卸载（状态都在 store 里，切回来即恢复）；
         「知识」标签没开文献时渲染占位说明（按钮已置灰，这里是兜底）。 -->
    <!-- 工具的确认框（R5-A/A1 起）挂在 App 顶层：聊天视图模式下整个工具箱都藏着，它得
         独立于工具箱存在——工具在主应用那头阻塞等着，读者不答它就按超时拒绝。 -->
    <AiPanel
      v-if="toolbox.tab === 'ai'"
      :paper="props.paper"
      :settings-version="props.settingsVersion"
      @open-settings="emit('open-settings')"
      @open-chat="emit('open-chat')"
      @collapse="toolbox.collapsed = true"
    />
    <NotesPanel v-else-if="toolbox.tab === 'notes'" :paper="props.paper" />
    <OutlineTab
      v-else-if="toolbox.tab === 'knowledge' && props.paper != null"
      :paper="props.paper"
      :settings-version="props.settingsVersion"
      @expand="emit('open-knowledge')"
      @open-settings="emit('open-settings')"
    />
    <div v-else class="knowledge-placeholder" data-testid="knowledge-placeholder">
      <p class="meta-note">打开一篇文献后，这里显示它的脉络（节目录）与知识图谱。</p>
    </div>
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
  /* 三明治层次（v0.4 R1/T1）：右栏是操作面板，压深一档；画布（阅读器 / 首页）铺 --bg。 */
  background-color: var(--panel-bg);
  border-left: 1px solid var(--border);
  box-shadow: -10px 0 30px -14px var(--panel-glow);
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
  background-color: var(--panel-bg);
  border-left: 1px solid var(--border);
}

.knowledge-placeholder {
  display: flex;
  align-items: flex-start;
  padding: var(--space-3, 12px);
}

.knowledge-placeholder p {
  margin: 0;
}
</style>
