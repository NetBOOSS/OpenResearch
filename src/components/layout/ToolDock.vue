<script setup lang="ts">
/**
 * 右侧工具箱（三期 R1/T1/T2）：右栏的外壳，整体可以收起成一条窄竖栏。
 * 顶栏是「AI 助手 | 备注」两个标签 + 按当前标签生效的「清空」+ 设置齿轮 + 收起「»」
 * （owner 的参考图）。收起状态与当前标签都记在本地（toolboxStore），重启后保持。
 *
 * 「AI 助手」标签里是原来的 AI 面板（会话、回答方式、对话），功能不变；
 * 「备注」标签是当前文献的备注列表（T3）。
 */
import { computed, ref, useTemplateRef } from "vue";
import type { PaperRecord } from "../../api/library";
import { chat, clearConversation } from "../../ai/store";
import { clearNotesOf, notesOf } from "../../reader/annotationStore";
import { switchToolboxTab, toolbox, type ToolboxTab } from "./toolboxStore";
import AiPanel from "./AiPanel.vue";
import NotesPanel from "./NotesPanel.vue";
import ConfirmDialog from "../common/ConfirmDialog.vue";
import ProviderSettingsDialog from "../settings/ProviderSettingsDialog.vue";

const props = defineProps<{
  /** 正在阅读的文献；null = 文献列表（AI 是工作台会话，备注没有对象） */
  paper?: PaperRecord | null;
}>();

function toggle() {
  toolbox.collapsed = !toolbox.collapsed;
}

function selectTab(tab: ToolboxTab) {
  switchToolboxTab(tab);
}

// ---------- 清空（按当前标签生效；都要二次确认） ----------

const clearConfirmOpen = ref(false);

/** AI 标签：清空当前会话（会话存在且没有在回答时才可点）。 */
const aiClearable = computed(() => chat.session !== null && !chat.sending);

/** 备注标签：清空当前文献的备注（开着文献且至少有一条时才可点）。 */
const notesClearable = computed(
  () => props.paper !== null && props.paper !== undefined && notesOf(props.paper.id).length > 0,
);

const canClear = computed(() => (toolbox.tab === "ai" ? aiClearable.value : notesClearable.value));

const clearTitle = computed(() =>
  toolbox.tab === "ai" ? "清空这个会话的对话历史" : "删除这篇文献的全部备注",
);

const clearConfirmMessage = computed(() => {
  if (toolbox.tab === "ai") {
    return `将删除「${chat.session?.title ?? ""}」的全部对话历史，不可恢复。`;
  }
  const count =
    props.paper === null || props.paper === undefined ? 0 : notesOf(props.paper.id).length;
  return `将删除「${props.paper?.title ?? ""}」的全部 ${count} 条备注，不可恢复。`;
});

async function onClearConfirmed() {
  clearConfirmOpen.value = false;
  if (toolbox.tab === "ai") {
    await clearConversation();
    return;
  }
  if (props.paper != null) {
    await clearNotesOf(props.paper.id);
  }
}

// ---------- 设置入口 ----------

/** 设置对话框（T4 会换成独立设置页，这里先保持原入口）。 */
const settingsOpen = ref(false);

/** AI 面板实例：设置变更后让它重读使用中的配置。 */
const aiPanel = useTemplateRef<InstanceType<typeof AiPanel>>("ai-panel");

function openSettings() {
  settingsOpen.value = true;
}

function onSettingsChanged() {
  aiPanel.value?.reload();
}
</script>

<template>
  <aside
    v-if="!toolbox.collapsed"
    class="tool-dock"
    data-testid="tool-dock"
    :style="{ width: '340px', flex: '0 0 340px' }"
  >
    <header class="pane-header tool-header" data-testid="tool-dock-header">
      <div class="tab-bar" role="tablist" aria-label="工具箱标签">
        <button
          type="button"
          role="tab"
          class="tool-tab"
          :class="{ active: toolbox.tab === 'ai' }"
          :aria-selected="toolbox.tab === 'ai'"
          data-testid="toolbox-tab-ai"
          @click="selectTab('ai')"
        >
          AI 助手
        </button>
        <button
          type="button"
          role="tab"
          class="tool-tab"
          :class="{ active: toolbox.tab === 'notes' }"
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
          class="pane-toggle clear-button"
          data-testid="toolbox-clear"
          :title="clearTitle"
          aria-label="清空"
          :disabled="!canClear"
          @click="clearConfirmOpen = true"
        >
          清空
        </button>
        <button
          type="button"
          class="pane-toggle"
          data-testid="toolbox-settings"
          title="设置"
          aria-label="设置"
          @click="openSettings"
        >
          &#9881;
        </button>
        <button
          type="button"
          class="pane-toggle"
          data-testid="tool-dock-collapse"
          title="收起工具箱"
          aria-label="收起工具箱"
          @click="toggle"
        >
          »
        </button>
      </div>
    </header>

    <!-- 两个标签用 v-if 互斥渲染：切走时 AI 面板卸载（状态都在 store 里，切回来即恢复）；
         工具确认框（PermissionDialog）在 AI 标签里，跟原来收起右栏时的行为一致。 -->
    <AiPanel
      v-if="toolbox.tab === 'ai'"
      ref="ai-panel"
      :paper="props.paper"
      @open-settings="openSettings"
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
      class="pane-toggle"
      data-testid="tool-dock-expand"
      title="展开工具箱"
      aria-label="展开工具箱"
      @click="toggle"
    >
      «
    </button>
  </div>

  <ProviderSettingsDialog
    :open="settingsOpen"
    @close="settingsOpen = false"
    @changed="onSettingsChanged"
  />

  <ConfirmDialog
    :open="clearConfirmOpen"
    :title="toolbox.tab === 'ai' ? '清空会话' : '清空备注'"
    :message="clearConfirmMessage"
    :confirm-text="toolbox.tab === 'ai' ? '清空' : '删除'"
    danger
    @confirm="onClearConfirmed"
    @cancel="clearConfirmOpen = false"
  />
</template>

<style scoped>
.tool-dock {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--color-surface);
  border-left: 1px solid var(--color-border);
}

.tool-header {
  gap: 8px;
}

.tab-bar {
  display: inline-flex;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  overflow: hidden;
}

.tool-tab {
  border: none;
  background: transparent;
  padding: 2px 10px;
  font-size: 12px;
  font-family: inherit;
  color: var(--color-text-secondary);
  cursor: pointer;
}

.tool-tab + .tool-tab {
  border-left: 1px solid var(--color-border);
}

.tool-tab.active {
  background: color-mix(in srgb, var(--color-accent) 12%, var(--color-surface));
  color: var(--color-text);
  font-weight: 600;
}

.header-actions {
  display: flex;
  align-items: center;
}

.clear-button {
  font-size: 12px;
  padding: 3px 8px;
}

.clear-button:disabled {
  opacity: 0.4;
  cursor: default;
}

.tool-rail {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 8px;
  background-color: var(--color-surface);
  border-left: 1px solid var(--color-border);
}
</style>
