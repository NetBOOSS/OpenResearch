<script setup lang="ts">
// AI 助手面板的内容（三期 R1/T2 起收进右侧工具箱 ToolDock 的「AI 助手」标签：
// 顶栏（标签条、清空、设置齿轮、收起）归 ToolDock 管，这里只留会话列表、模型状态与
// 对话面板；「去配置」向上发 open-settings，由 ToolDock 打开设置）。
// M4 起提供模型服务设置入口并显示当前使用中的模型；M5 起里面是对话面板。
// 三期 R2/T1 起只有科研助手（pi sidecar）一条路：回答方式切换删掉，这里只显示它的
// 状态（就绪 / 启动中 / 重启中 / 已降级 / 未检测到）与当前模型；它没能回答的那一轮
// 由后端自动改走备用通道（界面上没有「直连」这个概念）。
import { computed, onMounted, ref, watch } from "vue";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { type ModelProvider, listModelProviders } from "../../api/providers";
import type { ChatSession } from "../../api/chat";
import type { PaperRecord } from "../../api/library";
import {
  chat,
  bindContext,
  createSession,
  deleteSession,
  refreshBackendStatus,
  renameSession,
  selectSession,
} from "../../ai/store";
import { daysAgoOf, relativeSessionTime } from "../../ai/sessionTime";
import AppIcon from "../common/AppIcon.vue";
import ChatPanel from "../ai/ChatPanel.vue";
import ConfirmDialog from "../common/ConfirmDialog.vue";

const props = defineProps<{
  /** 正在阅读的文献；null = 显示文献列表，AI 栏是工作台会话 */
  paper?: PaperRecord | null;
  /** 设置页里改动了配置（App 递增）：变化时重读使用中的配置（R1/T4） */
  settingsVersion?: number;
}>();

const emit = defineEmits<{
  /** 请求打开设置（App 打开独立设置页） */
  "open-settings": [];
}>();

const currentPaper = computed(() => props.paper ?? null);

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

// ---------- 科研助手的状态（二期 B7；R2/T1 起唯一的回答方式） ----------

/** 状态芯片显示的是哪一种状态：进行中这一轮的阶段性状态（启动 / 压缩 / 停止）优先，
 *  其次是 sidecar 自己的状态。 */
const backendStateKind = computed(() => {
  if (chat.turnStatus !== null) {
    return chat.turnStatus;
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

// ---------- 会话（T6.3，二期 C） ----------
/** 换文献、关掉文献都经这里重新绑定；面板收起再展开时上下文没变就沿用现有的会话。 */
watch(
  () => [currentPaper.value?.id ?? null, currentPaper.value?.collectionId ?? null] as const,
  ([paperId, collectionId]) => {
    bindContext(paperId, collectionId);
  },
  { immediate: true },
);

/** 历史会话分组的折叠（R4/T4）。 */
const historyOpen = ref(true);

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

/** 会话列表按 今天 / 昨天 / 更早 分组（三期 R4/T4，原型 01 页的历史会话形态）。 */
const groupedSessions = computed(() => {
  const groups: Array<{ label: string; items: ChatSession[] }> = [
    { label: "今天", items: [] },
    { label: "昨天", items: [] },
    { label: "更早", items: [] },
  ];
  for (const item of chat.sessions) {
    const days = daysAgoOf(item.updatedAt);
    const index = days <= 0 ? 0 : days === 1 ? 1 : 2;
    groups[index].items.push(item);
  }
  return groups.filter((group) => group.items.length > 0);
});

/** 作用域徽标的短名（消息气泡与历史行共用）。 */
function scopeBadgeOf(item: ChatSession): string {
  if (item.scope === "directory") {
    return "目录级";
  }
  return item.scope === "document" ? "文档级" : "软件级";
}

// 设置页里改动了配置（App 把 settingsVersion 加一）：重读使用中的配置。
watch(
  () => props.settingsVersion,
  () => {
    void loadActive();
  },
);
</script>

<template>
  <aside class="ai-panel" data-testid="ai-panel">
    <div class="pane-body ai-body">
      <!-- 会话列表（二期 C）：开着文献时是这篇文献的会话 + 工作台会话；没开文献时只有工作台会话。 -->
      <section class="hist is-open" data-testid="session-block">
        <button
          type="button"
          class="hist-head"
          data-testid="session-toggle"
          aria-expanded="true"
          @click="historyOpen = !historyOpen"
        >
          <span>历史会话</span>
          <span class="hist-count mono">{{ chat.sessions.length }}</span>
          <AppIcon name="chevron-down" :size="12" class="chev" />
        </button>
        <div v-if="historyOpen" class="hist-body">
          <template v-for="group in groupedSessions" :key="group.label">
            <div class="hist-glabel">{{ group.label }}</div>
            <ul class="session-list" data-testid="session-list">
              <li
                v-for="item in group.items"
                :key="item.id"
                class="hist-row"
                :data-session-id="item.id"
                :data-kind="item.kind"
              >
                <input
                  v-if="renaming === item.id"
                  :ref="focusRename"
                  v-model="renameDraft"
                  class="hist-edit session-rename"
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
                    <span class="session-tag">{{ scopeBadgeOf(item) }}</span>
                    <span
                      v-if="item.id === chat.turnSessionId"
                      class="session-running"
                      data-testid="session-running"
                    >
                      回答中…
                    </span>
                  </button>
                  <span class="hist-time mono">{{ relativeSessionTime(item.updatedAt) }}</span>
                  <span class="hist-actions">
                    <button
                      type="button"
                      class="icon-btn"
                      data-testid="session-rename"
                      title="重命名会话"
                      aria-label="重命名会话"
                      @click="startRename(item)"
                    >
                      <AppIcon name="pencil" :size="12" />
                    </button>
                    <button
                      type="button"
                      class="icon-btn"
                      data-testid="session-delete"
                      title="删除会话"
                      aria-label="删除会话"
                      @click="deleteTarget = item"
                    >
                      <AppIcon name="trash" :size="12" />
                    </button>
                  </span>
                </template>
              </li>
            </ul>
          </template>
          <p v-if="chat.sessions.length === 0" class="session-empty" data-testid="session-empty">
            {{
              currentPaper === null
                ? "还没有工作台会话。回到首页发起一个，或点「新会话」。"
                : "这篇文献还没有会话。直接提问就会新建一个。"
            }}
          </p>
          <button
            type="button"
            class="btn btn-ghost btn-sm hist-new"
            data-testid="session-new"
            @click="createSession()"
          >
            + 新会话
          </button>
        </div>
      </section>

      <div class="model-status" data-testid="active-provider">
        <!-- 科研助手（R2/T1 起唯一的回答方式）的状态：就绪 / 启动中 / 重启中 / 已降级 /
             未检测到；这一轮压缩中、停止中时芯片先显示它。 -->
        <div class="backend-row">
          <span class="backend-label" data-testid="agent-backend-label">科研助手</span>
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
            @click="emit('open-settings')"
          >
            去配置
          </button>
        </template>
      </div>

      <!-- 工具的确认框不在这里：它挂在 ToolDock 顶层（三期 R2/T4），切到备注标签时也还在。 -->

      <!-- 对话面板始终在：开着文献是文献会话，没开文献是工作台会话（绑定与切会话见上面的 watch）。 -->
      <ChatPanel />
    </div>
  </aside>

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
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  background-color: var(--bg);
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
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}

.status-label {
  font-size: 12px;
  color: var(--fg-2);
}

/* 会话列表（二期 C） */
.session-block {
  margin-bottom: 10px;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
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
  color: var(--fg-2);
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
  border-radius: var(--radius-sm);
}

.session-item:hover,
.session-item.current {
  background-color: var(--surface-hover);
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
  color: var(--fg);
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
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--fg-2);
}

.session-running {
  color: var(--fg);
}

.session-action {
  flex: none;
  padding: 2px 5px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  font-family: inherit;
  font-size: 12px;
  color: var(--fg-2);
  cursor: pointer;
}

.session-action:hover {
  color: var(--fg);
}

.session-new {
  padding: 1px 7px;
  border: 1px solid var(--border);
  color: var(--fg);
}

.session-rename {
  flex: 1 1 auto;
  min-width: 0;
  margin: 2px 6px;
  padding: 2px 4px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background-color: var(--bg);
  color: var(--fg);
  font-family: inherit;
  font-size: 12px;
}

.session-empty {
  margin: 2px 0 0;
  color: var(--fg-2);
  font-size: 12px;
  line-height: 1.5;
}

/* 科研助手的标签与状态（二期 B7 的芯片保留，R2/T1 起不再有切换） */
.backend-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
}

.backend-label {
  font-size: 12px;
  font-weight: 600;
  padding: 2px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-warm);
  color: var(--fg);
}

.backend-state {
  font-size: 11px;
  color: var(--fg-2);
}

.backend-state[data-state="degraded"],
.backend-state[data-state="missing"] {
  color: var(--danger);
}

.backend-state[data-state="starting"],
.backend-state[data-state="restarting"],
.backend-state[data-state="compacting"],
.backend-state[data-state="stopping"] {
  color: var(--fg);
}

.log-button {
  margin-left: auto;
  border: none;
  background: transparent;
  padding: 0;
  font-size: 11px;
  font-family: inherit;
  color: var(--fg-2);
  cursor: pointer;
}

.log-button:hover {
  color: var(--fg);
}

.status-name {
  font-size: 13px;
  font-weight: 600;
  word-break: break-all;
}

.status-model {
  font-size: 12px;
  color: var(--fg-2);
  word-break: break-all;
}

.link-button {
  align-self: flex-start;
  border: none;
  background: transparent;
  padding: 0;
  font-size: 12px;
  font-family: inherit;
  color: var(--fg);
  cursor: pointer;
}

/* 历史会话（三期 R4/T4，原型 01 页的 hist 形态） */
.hist {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  margin-bottom: 10px;
}

.hist-head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 10px;
  background: none;
  border: none;
  cursor: pointer;
  font-size: 12.5px;
  color: var(--fg);
  text-align: left;
}

.hist-head:hover {
  background: var(--surface);
}

.hist-head .chev {
  margin-left: auto;
  color: var(--muted);
  transition: transform var(--motion-fast) var(--ease-standard);
}

.hist.is-open .hist-head .chev {
  transform: rotate(180deg);
}

.hist-body {
  padding: 2px 4px 8px;
}

.hist-glabel {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--meta);
  padding: 6px 6px 2px;
}

.hist-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 6px;
  border-radius: var(--radius-sm);
}

.hist-row:hover {
  background: var(--surface);
}

.hist-row:hover .session-name,
.hist-row:focus-within .session-name {
  color: var(--fg);
}

.hist-row .session-name {
  flex: 1 1 0;
  min-width: 0;
  font-size: 12px;
  color: var(--fg-2);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.hist-time {
  flex: none;
  font-size: 10px;
  color: var(--meta);
  white-space: nowrap;
}

.hist-actions {
  display: flex;
  gap: 2px;
  opacity: 0;
  flex: none;
}

.hist-row:hover .hist-actions,
.hist-row:focus-within .hist-actions {
  opacity: 1;
}

.hist-actions .icon-btn {
  width: 22px;
  height: 22px;
}

.hist-new {
  width: 100%;
  margin-top: 8px;
}

.hist-edit {
  flex: 1 1 0;
  min-width: 0;
  font-size: 12px;
  padding: 3px 6px;
}
</style>
