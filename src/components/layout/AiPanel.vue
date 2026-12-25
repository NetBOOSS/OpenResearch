<script setup lang="ts">
// 右栏：AI 助手。M4 起提供模型服务设置入口并显示当前使用中的模型；
// M5 起里面是对话面板（会话与正在阅读的文献绑定）；
// 二期 B7 起顶栏可以选「科研助手（内置）/ 直连模型」，并显示科研助手的状态。
// open 为 false 时收起为一条窄竖栏，点击可再展开。
import { computed, onMounted, ref, watch } from "vue";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { type ModelProvider, listModelProviders } from "../../api/providers";
import type { PaperRecord } from "../../api/library";
import {
  chat,
  clearConversation,
  openConversation,
  refreshBackendStatus,
  setBackend,
} from "../../ai/store";
import ChatPanel from "../ai/ChatPanel.vue";
import ConfirmDialog from "../common/ConfirmDialog.vue";
import ProviderSettingsDialog from "../settings/ProviderSettingsDialog.vue";

const props = defineProps<{
  /** AI 栏是否展开 */
  open: boolean;
  /** 正在阅读的文献；null = 显示文献列表，没有可绑定的会话 */
  paper?: PaperRecord | null;
}>();

const emit = defineEmits<{
  /** v-model:open 双向绑定 */
  "update:open": [value: boolean];
}>();

const currentPaper = computed(() => props.paper ?? null);

function toggle() {
  emit("update:open", !props.open);
}

/** 当前使用中的模型配置（null = 还没有启用任何配置） */
const activeProvider = ref<ModelProvider | null>(null);

onMounted(() => {
  void loadActive();
  void refreshBackendStatus();
});

/** 读取使用中的配置；拿不到（如开发服务器里没有 Tauri IPC）就当作未配置。 */
async function loadActive() {
  try {
    const providers = await listModelProviders();
    activeProvider.value = providers.find((p) => p.isActive) ?? null;
  } catch {
    activeProvider.value = null;
  }
}

// ---------- 回答方式与科研助手状态（二期 B7） ----------

/** 状态芯片显示的是哪一种状态：进行中这一轮的阶段性状态（启动 / 压缩 / 停止）优先，
 *  其次是 sidecar 自己的状态。 */
const backendStateKind = computed(() => chat.turnStatus ?? chat.backendState);

const backendStateText = computed(() => {
  switch (backendStateKind.value) {
    case "starting":
      return "启动中…";
    case "ready":
      return "就绪";
    case "restarting":
      return "重启中…";
    case "degraded":
      return "已降级";
    case "missing":
      return "未检测到";
    case "stopped":
      return "未启动";
    case "compacting":
      return "压缩中…";
    case "stopping":
      return "停止中…";
    default:
      return "";
  }
});

/** 没读到 sidecar 状态、这一轮也没有阶段性状态时，芯片不显示。 */
const showBackendState = computed(() => backendStateText.value !== "");

/** 在 Finder 里显示科研助手的运行日志（排障入口；有记录后文件才会生成）。 */
async function revealSidecarLog() {
  if (chat.sidecarLogPath === "") {
    return;
  }
  try {
    await revealItemInDir(chat.sidecarLogPath);
  } catch {
    // 日志还没生成，或不在应用里跑：点了没有反应，不影响别的。
  }
}

/** 设置对话框开关 */
const settingsOpen = ref(false);

// ---------- 会话（T6.3） ----------
/** 关掉文献时会话也跟着解绑；换文献由 ChatPanel 重新挂载时处理。 */
watch(
  () => currentPaper.value?.id ?? null,
  (paperId) => {
    if (paperId === null) {
      void openConversation(null);
    }
  },
  { immediate: true },
);

/** 清空会话的二次确认。 */
const clearConfirmOpen = ref(false);

async function onClearConfirmed() {
  clearConfirmOpen.value = false;
  await clearConversation();
}
</script>

<template>
  <aside
    v-if="props.open"
    class="ai-panel"
    data-testid="ai-panel"
    :style="{ width: '340px', flex: '0 0 340px' }"
  >
    <header class="pane-header">
      <h2>AI 助手</h2>
      <div class="header-actions">
        <button
          v-if="currentPaper !== null"
          type="button"
          class="pane-toggle clear-button"
          data-testid="chat-clear"
          title="清空这篇文献的对话历史"
          aria-label="清空会话"
          @click="clearConfirmOpen = true"
        >
          清空
        </button>
        <button
          type="button"
          class="pane-toggle"
          data-testid="provider-settings-open"
          title="模型服务设置"
          aria-label="模型服务设置"
          @click="settingsOpen = true"
        >
          &#9881;
        </button>
        <button
          type="button"
          class="pane-toggle"
          data-testid="ai-panel-collapse"
          title="收起 AI 栏"
          aria-label="收起 AI 栏"
          @click="toggle"
        >
          »
        </button>
      </div>
    </header>
    <div class="pane-body ai-body">
      <div class="model-status" data-testid="active-provider">
        <!-- 回答方式（设计 7.6）与科研助手的状态：就绪 / 启动中 / 重启中 / 已降级 / 未检测到；
             这一轮压缩中、停止中时芯片先显示它。 -->
        <div class="backend-row">
          <div class="backend-switch" role="group" aria-label="回答方式">
            <button
              type="button"
              class="backend-option"
              :class="{ active: chat.backend === 'auto' }"
              :aria-pressed="chat.backend === 'auto'"
              data-testid="agent-backend-pi"
              title="内置的科研助手：带着完整的对话历史回答；它没能回答的那一轮自动改走直连模型"
              @click="setBackend('auto')"
            >
              科研助手
            </button>
            <button
              type="button"
              class="backend-option"
              :class="{ active: chat.backend === 'direct' }"
              :aria-pressed="chat.backend === 'direct'"
              data-testid="agent-backend-direct"
              title="直接调用模型服务（一期的做法）：只带最近 12 条历史"
              @click="setBackend('direct')"
            >
              直连模型
            </button>
          </div>
          <span
            v-if="showBackendState"
            class="backend-state"
            :data-state="backendStateKind"
            data-testid="agent-backend-state"
            >{{ backendStateText }}</span
          >
          <button
            v-if="chat.sidecarLogPath !== ''"
            type="button"
            class="log-button"
            data-testid="agent-log-reveal"
            title="在 Finder 中显示科研助手的运行日志（有记录后才会生成）"
            @click="revealSidecarLog"
          >
            日志
          </button>
        </div>
        <template v-if="activeProvider !== null">
          <span class="status-label">当前模型</span>
          <span class="status-name" data-testid="active-provider-name">
            {{ activeProvider.name }}
          </span>
          <span class="status-model" data-testid="active-provider-model">
            {{ activeProvider.model }}
          </span>
        </template>
        <template v-else>
          <span class="status-label">尚未配置模型服务</span>
          <button
            type="button"
            class="link-button"
            data-testid="provider-settings-open-empty"
            @click="settingsOpen = true"
          >
            去配置
          </button>
        </template>
      </div>

      <ChatPanel v-if="currentPaper !== null" :key="currentPaper.id" :paper-id="currentPaper.id" />
      <p v-else class="placeholder-hint" data-testid="ai-panel-no-paper">
        打开一篇文献后，可以就当前页提问；在 PDF 里划选文字，还能翻译、解释、提问。
      </p>
    </div>
  </aside>

  <div
    v-else
    class="ai-rail"
    data-testid="ai-panel-rail"
    :style="{ width: '36px', flex: '0 0 36px' }"
  >
    <button
      type="button"
      class="pane-toggle"
      data-testid="ai-panel-expand"
      title="展开 AI 栏"
      aria-label="展开 AI 栏"
      @click="toggle"
    >
      «
    </button>
  </div>

  <ProviderSettingsDialog
    :open="settingsOpen"
    @close="settingsOpen = false"
    @changed="loadActive"
  />

  <ConfirmDialog
    :open="clearConfirmOpen"
    title="清空会话"
    message="将删除这篇文献的全部对话历史，不可恢复。"
    confirm-text="清空"
    danger
    @confirm="onClearConfirmed"
    @cancel="clearConfirmOpen = false"
  />
</template>

<style scoped>
.ai-panel {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--color-surface);
  border-left: 1px solid var(--color-border);
}

.ai-rail {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 8px;
  background-color: var(--color-surface);
  border-left: 1px solid var(--color-border);
}

.header-actions {
  display: flex;
  align-items: center;
}

.clear-button {
  font-size: 12px;
  padding: 3px 8px;
}

/* 对话面板要撑满剩余高度、自己内部滚动，所以这里不再整体滚动。 */
.ai-body {
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.model-status {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  margin-bottom: 10px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
}

.status-label {
  font-size: 12px;
  color: var(--color-text-secondary);
}

/* 回答方式的切换与科研助手状态（二期 B7） */
.backend-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
}

.backend-switch {
  display: inline-flex;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  overflow: hidden;
}

.backend-option {
  border: none;
  background: transparent;
  padding: 2px 8px;
  font-size: 12px;
  font-family: inherit;
  color: var(--color-text-secondary);
  cursor: pointer;
}

.backend-option + .backend-option {
  border-left: 1px solid var(--color-border);
}

.backend-option.active {
  background: color-mix(in srgb, var(--color-accent) 12%, var(--color-surface));
  color: var(--color-text);
  font-weight: 600;
}

.backend-state {
  font-size: 11px;
  color: var(--color-text-secondary);
}

.backend-state[data-state="degraded"],
.backend-state[data-state="missing"] {
  color: #d04545;
}

.backend-state[data-state="starting"],
.backend-state[data-state="restarting"],
.backend-state[data-state="compacting"],
.backend-state[data-state="stopping"] {
  color: var(--color-accent);
}

.log-button {
  margin-left: auto;
  border: none;
  background: transparent;
  padding: 0;
  font-size: 11px;
  font-family: inherit;
  color: var(--color-text-secondary);
  cursor: pointer;
}

.log-button:hover {
  color: var(--color-text);
}

.status-name {
  font-size: 13px;
  font-weight: 600;
  word-break: break-all;
}

.status-model {
  font-size: 12px;
  color: var(--color-text-secondary);
  word-break: break-all;
}

.link-button {
  align-self: flex-start;
  border: none;
  background: transparent;
  padding: 0;
  font-size: 12px;
  font-family: inherit;
  color: var(--color-accent);
  cursor: pointer;
}
</style>
