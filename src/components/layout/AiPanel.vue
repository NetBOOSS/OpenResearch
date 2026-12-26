<script setup lang="ts">
// 右栏：AI 助手。M4 起提供模型服务设置入口并显示当前使用中的模型；
// M5 起里面是对话面板；二期 B7 起顶栏可以选「科研助手（内置）/ 直连模型」，并显示科研助手的状态；
// 二期 C1 起顶部是会话列表（新建 / 重命名 / 删除，随打开的文献筛过），没有打开文献时是工作台会话。
// open 为 false 时收起为一条窄竖栏，点击可再展开。
import { computed, onMounted, ref, watch } from "vue";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { type ModelProvider, listModelProviders } from "../../api/providers";
import type { ChatSession } from "../../api/chat";
import type { PaperRecord } from "../../api/library";
import {
  chat,
  bindContext,
  clearConversation,
  createSession,
  deleteSession,
  refreshBackendStatus,
  renameSession,
  selectSession,
  setBackend,
} from "../../ai/store";
import ChatPanel from "../ai/ChatPanel.vue";
import PermissionDialog from "../ai/PermissionDialog.vue";
import ConfirmDialog from "../common/ConfirmDialog.vue";
import ProviderSettingsDialog from "../settings/ProviderSettingsDialog.vue";

const props = defineProps<{
  /** AI 栏是否展开 */
  open: boolean;
  /** 正在阅读的文献；null = 显示文献列表，AI 栏是工作台会话 */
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

// ---------- 回答方式与科研助手状态（二期 B7；C5 加可选外接的 Claude CLI） ----------

/** 没检测到 Claude CLI：选项灰掉（选不了的轮次会直接降级直连，不如别让人点）。 */
const claudeMissing = computed(() => chat.claude?.state === "missing");

/** 状态芯片显示的是哪一种状态：进行中这一轮的阶段性状态（启动 / 压缩 / 停止）优先；
 *  选了 Claude 时其次显示 Claude CLI 的状态，否则是 sidecar 自己的状态。 */
const backendStateKind = computed(() => {
  if (chat.turnStatus !== null) {
    return chat.turnStatus;
  }
  if (chat.backend === "claude") {
    return chat.claude?.state ?? null;
  }
  return chat.backendState;
});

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

// ---------- 会话（T6.3，二期 C） ----------
/** 换文献、关掉文献都经这里重新绑定；面板收起再展开时上下文没变就沿用现有的会话。 */
watch(
  () => currentPaper.value?.id ?? null,
  (paperId) => {
    bindContext(paperId);
  },
  { immediate: true },
);

/** 会话列表的范围：开着文献时是「这篇文献的会话 + 工作台会话」，没开文献时只有工作台会话。 */
const sessionScope = computed(() => (currentPaper.value === null ? "工作台" : "本篇文献 + 工作台"));

/** 正在改名的会话与输入框里的新名字（一次只改一个）。 */
const renaming = ref<number | null>(null);
const renameDraft = ref("");

/** 改名输入框一出现就拿到焦点、全选原名（已经拿着焦点时不动，别打断输入）。 */
function focusRename(element: unknown) {
  const input = element as HTMLInputElement | null;
  if (input !== null && document.activeElement !== input) {
    input.focus();
    input.select();
  }
}

function startRename(item: ChatSession) {
  renaming.value = item.id;
  renameDraft.value = item.title;
}

function cancelRename() {
  renaming.value = null;
}

/** Enter 或失焦时提交；名字没改就什么都不发。 */
async function commitRename(item: ChatSession) {
  if (renaming.value !== item.id) {
    return;
  }
  renaming.value = null;
  if (renameDraft.value.trim() === item.title) {
    return;
  }
  await renameSession(item.id, renameDraft.value);
}

/** 删除会话的二次确认。 */
const deleteTarget = ref<ChatSession | null>(null);

async function onDeleteConfirmed() {
  const target = deleteTarget.value;
  deleteTarget.value = null;
  if (target !== null) {
    await deleteSession(target.id);
  }
}

/** 清空当前会话的二次确认。 */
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
          v-if="chat.session !== null && !chat.sending"
          type="button"
          class="pane-toggle clear-button"
          data-testid="chat-clear"
          title="清空这个会话的对话历史"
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
      <!-- 会话列表（二期 C）：开着文献时是这篇文献的会话 + 工作台会话；没开文献时只有工作台会话。 -->
      <section class="session-block" data-testid="session-block">
        <div class="session-header">
          <span class="session-heading">会话</span>
          <span class="session-scope" data-testid="session-scope">{{ sessionScope }}</span>
          <button
            type="button"
            class="session-action session-new"
            data-testid="session-new"
            title="新建会话"
            @click="createSession()"
          >
            + 新建
          </button>
        </div>
        <ul v-if="chat.sessions.length > 0" class="session-list" data-testid="session-list">
          <li
            v-for="item in chat.sessions"
            :key="item.id"
            class="session-item"
            :class="{ current: item.id === chat.session?.id }"
            :data-session-id="item.id"
            :data-kind="item.kind"
          >
            <input
              v-if="renaming === item.id"
              :ref="focusRename"
              v-model="renameDraft"
              class="session-rename"
              data-testid="session-rename-input"
              aria-label="会话名称"
              @keydown.enter.prevent="commitRename(item)"
              @keydown.esc.prevent="cancelRename"
              @blur="commitRename(item)"
            />
            <template v-else>
              <button
                type="button"
                class="session-select"
                data-testid="session-select"
                :aria-current="item.id === chat.session?.id ? 'true' : undefined"
                :title="item.title"
                @click="selectSession(item.id)"
              >
                <span class="session-name">{{ item.title }}</span>
                <span v-if="item.kind === 'workspace'" class="session-tag">工作台</span>
                <span
                  v-if="item.id === chat.turnSessionId"
                  class="session-running"
                  data-testid="session-running"
                >
                  回答中…
                </span>
              </button>
              <button
                type="button"
                class="session-action"
                data-testid="session-rename"
                title="重命名会话"
                aria-label="重命名会话"
                @click="startRename(item)"
              >
                ✎
              </button>
              <button
                type="button"
                class="session-action"
                data-testid="session-delete"
                title="删除会话"
                aria-label="删除会话"
                @click="deleteTarget = item"
              >
                ×
              </button>
            </template>
          </li>
        </ul>
        <p v-else class="session-empty" data-testid="session-empty">
          {{
            currentPaper === null
              ? "还没有工作台会话。直接提问，或点「新建」。"
              : "这篇文献还没有会话。直接提问就会新建一个。"
          }}
        </p>
      </section>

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
            <!-- 可选外接的 Claude CLI（二期 C5）：没检测到时灰掉，去设置里填路径。 -->
            <button
              type="button"
              class="backend-option"
              :class="{ active: chat.backend === 'claude' }"
              :aria-pressed="chat.backend === 'claude'"
              data-testid="agent-backend-claude"
              :disabled="claudeMissing"
              :title="
                claudeMissing
                  ? '未检测到 Claude CLI：在模型服务设置里填写路径，或点「重新探测」'
                  : '外接的 Claude Code 命令行：由它自己续接这个会话的历史；它没能回答的那一轮自动改走直连模型'
              "
              @click="setBackend('claude')"
            >
              Claude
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

      <!-- 工具的确认框（二期 E2/E3/E5）：挂在对话面板顶上，工具在主应用那头等着。 -->
      <PermissionDialog />

      <!-- 对话面板始终在：开着文献是文献会话，没开文献是工作台会话（绑定与切会话见上面的 watch）。 -->
      <ChatPanel />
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
    :message="`将删除「${chat.session?.title ?? ''}」的全部对话历史，不可恢复。`"
    confirm-text="清空"
    danger
    @confirm="onClearConfirmed"
    @cancel="clearConfirmOpen = false"
  />

  <ConfirmDialog
    :open="deleteTarget !== null"
    title="删除会话"
    :message="`将删除「${deleteTarget?.title ?? ''}」及其全部对话历史，不可恢复。`"
    confirm-text="删除"
    danger
    @confirm="onDeleteConfirmed"
    @cancel="deleteTarget = null"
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

/* 会话列表（二期 C） */
.session-block {
  margin-bottom: 10px;
  padding: 6px 8px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
}

.session-header {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 4px;
}

.session-heading {
  font-size: 12px;
  font-weight: 600;
}

.session-scope {
  flex: 1 1 auto;
  font-size: 11px;
  color: var(--color-text-secondary);
}

/* 会话多了自己内部滚动，不挤占对话区 */
.session-list {
  max-height: 128px;
  margin: 0;
  padding: 0;
  overflow: auto;
  list-style: none;
}

.session-item {
  display: flex;
  align-items: center;
  gap: 2px;
  border-radius: 6px;
}

.session-item:hover,
.session-item.current {
  background-color: var(--color-surface-hover);
}

.session-item.current .session-name {
  font-weight: 600;
}

.session-select {
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 3px 6px;
  border: none;
  background: transparent;
  font-family: inherit;
  font-size: 12px;
  color: var(--color-text);
  text-align: left;
  cursor: pointer;
}

.session-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.session-tag,
.session-running {
  flex: none;
  font-size: 10px;
}

.session-tag {
  padding: 0 3px;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  color: var(--color-text-secondary);
}

.session-running {
  color: var(--color-accent);
}

.session-action {
  flex: none;
  padding: 2px 5px;
  border: none;
  border-radius: 4px;
  background: transparent;
  font-family: inherit;
  font-size: 12px;
  color: var(--color-text-secondary);
  cursor: pointer;
}

.session-action:hover {
  color: var(--color-text);
}

.session-new {
  padding: 1px 7px;
  border: 1px solid var(--color-border);
  color: var(--color-accent);
}

.session-rename {
  flex: 1 1 auto;
  min-width: 0;
  margin: 2px 6px;
  padding: 2px 4px;
  border: 1px solid var(--color-accent);
  border-radius: 4px;
  background-color: var(--color-bg);
  color: var(--color-text);
  font-family: inherit;
  font-size: 12px;
}

.session-empty {
  margin: 2px 0 0;
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1.5;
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

/* 没检测到 Claude CLI 时它的选项灰掉（说明在悬停提示里） */
.backend-option:disabled {
  opacity: 0.45;
  cursor: not-allowed;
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
