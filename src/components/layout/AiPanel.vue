<script setup lang="ts">
// AI 助手面板的内容（三期 R1/T2 起收进右侧工具箱 ToolDock 的「AI 助手」标签：
// 顶栏（标签条、收起）归 ToolDock 管，这里只留会话列表、模型状态（R5-A/A4 起连同
// 这个会话的权限菜单）与对话面板；「去配置」向上发 open-settings，由 ToolDock 打开设置）。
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
import AppIcon from "../common/AppIcon.vue";
import ChatPanel from "../ai/ChatPanel.vue";
import PermissionMenu from "../ai/PermissionMenu.vue";
import ConfirmDialog from "../common/ConfirmDialog.vue";
import SessionHistoryList from "../ai/SessionHistoryList.vue";

const props = defineProps<{
  /** 正在阅读的文献；null = 显示文献列表，AI 栏是工作台会话 */
  paper?: PaperRecord | null;
  /** 设置页里改动了配置（App 递增）：变化时重读使用中的配置（R1/T4） */
  settingsVersion?: number;
}>();

const emit = defineEmits<{
  /** 请求打开设置（App 打开独立设置页） */
  "open-settings": [];
  /** 对话面板顶部的「放大」钮（R6-A/E1）：进主区的聊天视图。点历史会话不再发这个。 */
  "open-chat": [];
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

/**
 * 历史会话分组的折叠（R4/T4）。v0.4.3/A2 起默认收起（owner 反馈：占位置），展开 / 收起的
 * 选择记住（localStorage，下次挂载照旧；存不了就本次会话里照常开合）。
 */
const HISTORY_OPEN_KEY = "paper-reader.history-open";

function readHistoryOpen(): boolean {
  try {
    return localStorage.getItem(HISTORY_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

const historyOpen = ref(readHistoryOpen());

watch(historyOpen, (open) => {
  try {
    localStorage.setItem(HISTORY_OPEN_KEY, open ? "1" : "0");
  } catch {
    // 存不了就算了：本次会话里还是照常开合。
  }
});

/**
 * 点了历史会话里的一条：只在右栏切过去看（R6-A/E1，owner 意见 2）——阅读中点会话不再跳整页
 * 聊天视图，中间区（阅读器 / 列表）不动；要大屏畅聊用对话面板顶部的「放大」钮。开着文献时
 * 这里也列工作台会话（软件级 / 目录级），哪一种都直接切得到，不用先换上下文。
 */
async function onSessionSelect(sessionId: number) {
  await selectSession(sessionId);
}

async function onSessionRename(sessionId: number, title: string) {
  await renameSession(sessionId, title);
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
      <!-- 历史会话（二期 C；R4/T4 起分今天 / 昨天 / 更早）：开着文献时是这篇文献的会话 +
           工作台会话，没开文献时只有工作台会话（软件级 + 目录级）。
           R5-A/A2 起左栏的「科研对话」分组删了，这里是应用里唯一的会话列表（聊天视图
           头部的会话菜单是同一份）。会话多了列表自己滚，不挤下面的对话区。
           v0.4.3/A2 起默认收起（owner 反馈：占位置），展开 / 收起的选择记住。 -->
      <section class="hist" :class="{ 'is-open': historyOpen }" data-testid="session-block">
        <button
          type="button"
          class="hist-head"
          data-testid="session-toggle"
          :aria-expanded="historyOpen"
          @click="historyOpen = !historyOpen"
        >
          <span>历史会话</span>
          <span class="hist-count mono">{{ chat.sessions.length }}</span>
          <AppIcon name="chevron-down" :size="12" class="chev" />
        </button>
        <div v-if="historyOpen" class="hist-body" data-testid="session-body">
          <SessionHistoryList
            :sessions="chat.sessions"
            :current-id="chat.session?.id ?? null"
            :empty-text="
              currentPaper === null
                ? '还没有工作台会话。回到首页发起一个，或点「新会话」。'
                : '这篇文献还没有会话。直接提问就会新建一个。'
            "
            @select="onSessionSelect"
            @rename="onSessionRename"
            @delete="deleteTarget = $event"
            @new="createSession()"
          />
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
          <!-- 当前模型（v0.4.3/A2，owner 反馈：原来在下面单独占三行）：收进标题右边这一行；
               行里放不下截断，悬停给全名（主理人规矩：内容不得超出显示范围）。 -->
          <span
            v-if="activeProvider !== null"
            class="model-line"
            data-testid="active-provider-model-line"
            :title="`当前模型：${activeProvider.name} · ${activeProvider.model}`"
          >
            <span class="status-name" data-testid="active-provider-name">{{
              activeProvider.name
            }}</span>
            <span class="status-sep" aria-hidden="true">·</span>
            <span class="status-model" data-testid="active-provider-model">{{
              activeProvider.model
            }}</span>
          </span>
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
          <!-- 右端一组（靠右）：日志入口 + 这个会话的权限档（R5-A/A4，owner 意见 18：请求批准 /
               接受编辑 / 替我批准 / 完全访问；聊天视图头部有同一个，那里工具箱不挂载，同一时刻
               只有一处）。权限菜单从按钮右缘往左展开，按钮不在右缘，菜单就伸出面板左边被裁掉；
               这一组不缩，行里放不下时先截模型名（上面）。 -->
          <div class="backend-tools">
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
            <PermissionMenu />
          </div>
        </div>
      </div>

      <!-- 工具的确认框不在这里：它挂在 ToolDock 顶层（三期 R2/T4），切到备注标签时也还在。 -->

      <!-- 对话面板始终在：开着文献是文献会话，没开文献是工作台会话（绑定与切会话见上面的 watch）。 -->
      <ChatPanel @expand="emit('open-chat')" />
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

/* 对话面板要撑满剩余高度、自己内部滚动，所以这里不再整体滚动。 */
.ai-body {
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.model-status {
  padding: 8px 10px;
  margin-bottom: 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}

.status-label {
  font-size: 12px;
  color: var(--fg-2);
}

/* 科研助手的标签与状态（二期 B7 的芯片保留，R2/T1 起不再有切换）。
   v0.4.3/A2 起当前模型也在这一行（owner 反馈：原来单独占三行）：一行排不下时先截
   模型名（悬停给全名），右端那组（日志 + 权限档）不缩不换行。 */
.backend-row {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 4px 8px;
  margin-bottom: 4px;
  min-width: 0;
}

/* 靠右的一组（日志 + 权限菜单）：不缩（权限菜单从按钮右缘往左展开，按钮不在右缘，
   菜单就伸出面板左边被裁掉）。 */
.backend-tools {
  margin-left: auto;
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 8px;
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

/* 当前模型一行（v0.4.3/A2）：名字与模型并排，行里放不下各自截断（悬停给全名，title 在模板上）。
   两个小字 span 自己收缩截断——量尺按盒子算，截断要发生在被量的元素上。 */
.model-line {
  min-width: 0;
  flex: 0 1 auto;
  display: flex;
  align-items: baseline;
  gap: 5px;
  overflow: hidden;
}

.model-line .status-name,
.model-line .status-model {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-line .status-name {
  font-weight: 600;
}

.model-line .status-model {
  color: var(--fg-2);
}

.status-sep {
  color: var(--fg-2);
  margin: 0 1px;
}

.link-button {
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

/* 历史会话区自己滚（R5-A/A2）：这里成了唯一的会话列表，会话再多也不能把下面的
   对话区挤出窗口。上限取「240px」与「窗口高度的 26%」里小的那个：原型尺寸（900 高）
   下是 234px，最小窗口（600 高）下 156px——两种尺寸下输入框的位置和只有两条会话时
   一样（读数见溢出护栏的「右栏历史会话很多时的布局」）。 */
.hist-body {
  max-height: min(240px, 26vh);
  overflow: auto;
  padding: 2px 4px 8px;
}
</style>
