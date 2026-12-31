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
import type { ActionMenuItem } from "../common/ActionMenu.vue";
import {
  chat,
  bindContext,
  createSession,
  deleteSession,
  refreshBackendStatus,
  renameSession,
  selectSession,
} from "../../ai/store";
import { fileManagerName } from "../../platform";
import AppIcon from "../common/AppIcon.vue";
import ActionMenu from "../common/ActionMenu.vue";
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
  /** 头部的「关闭」（v0.4.6 #2）：收起工具箱（ToolDock 那头改状态）。 */
  collapse: [];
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

/** 这一刻有没有一轮在回答（生成中）：头部底边走 2px 进度条。 */
const generating = computed(
  () => chat.sending && (chat.turnStatus === null || chat.turnStatus === "answering"),
);

/**
 * 头部只在「有事发生」时显示状态（v0.4.6 #2）：生成中 / 启动中 / 压缩中 / 停止中，或
 * sidecar 的异常态（已降级 / 未检测到 / 未启动）。空闲（就绪）什么都不显示——「就绪」
 * 这个常驻状态位按 owner 定稿整个去掉，不留点、不留图标、不留任何变体。
 */
const statusKind = computed<string>(() => {
  if (generating.value) {
    return "answering";
  }
  return chat.turnStatus ?? chat.backendState ?? "";
});

const statusText = computed(() => {
  switch (statusKind.value) {
    case "starting":
      return "启动中…";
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
    case "answering":
      return "生成中";
    default:
      return "";
  }
});

/**
 * 「更多⋯」里的项：新对话与关闭按容器宽度收进来（260–360 收新对话、<260 再收关闭，
 * 由样式里的容器查询整项显隐——这里三项都渲染，窄栏才露出来）；日志是排障入口，没有
 * 记录时置灰。权限档在头部是常驻的图标钮（28×28），不进这里。
 */
const moreItems = computed<ActionMenuItem[]>(() => [
  { key: "new", label: "新对话", class: "assistant-more-new" },
  {
    key: "log",
    label: chat.sidecarLogPath !== "" ? "日志" : "日志（暂无）",
    title: `在${fileManagerName()}中显示科研助手的运行日志（有记录后才会生成）`,
    disabled: chat.sidecarLogPath === "",
  },
  { key: "close", label: "收起工具箱", class: "assistant-more-close" },
]);

function onMoreSelect(key: string) {
  if (key === "new") {
    void createSession();
  } else if (key === "log") {
    void revealSidecarLog();
  } else if (key === "close") {
    emit("collapse");
  }
}

/** 在系统文件管理器里显示科研助手的运行日志（排障入口；有记录后文件才会生成）。 */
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

      <!-- 科研助手头部（v0.4.6 #2）：标题横排单行（nowrap + ellipsis，任何宽度不逐字换行）；
           右栏按容器宽度分三档——≥360 全按钮、260–360 新对话收进「更多」、<260 短标题「助手」
           且关闭也收进「更多」。按钮一律 28×28 纯图标（.icon-btn），带 tooltip 与 aria-label。
           空闲态不显示状态：owner 定稿「就绪」整个去掉，不留点、不留图标、不留变体；只有
           生成中（头部底边 2px 进度条 +「生成中」）与异常态才出现短词。 -->
      <div class="assistant-head" data-testid="active-provider">
        <div class="assistant-ident">
          <AppIcon name="spark" :size="14" class="assistant-icon" />
          <span
            class="assistant-title"
            data-testid="agent-backend-label"
            :title="`科研助手${activeProvider !== null ? ` · 当前模型：${activeProvider.name} · ${activeProvider.model}` : ''}`"
          >
            <span class="assistant-title-full">科研助手</span>
            <span class="assistant-title-short" aria-hidden="true">助手</span>
          </span>
          <span
            v-if="statusText !== ''"
            class="assistant-state"
            :data-state="statusKind"
            data-testid="agent-backend-state"
            >{{ statusText }}</span
          >
          <!-- 当前模型（v0.4.3/A2）：标题右边一行，放不下截断（悬停给全名）。 -->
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
              class="icon-btn assistant-settings"
              data-testid="provider-settings-open-empty"
              title="去配置模型服务"
              aria-label="去配置模型服务"
              @click="emit('open-settings')"
            >
              <AppIcon name="gear" :size="14" />
            </button>
          </template>
        </div>
        <div class="assistant-actions">
          <button
            type="button"
            class="icon-btn assistant-new"
            data-testid="assistant-new"
            title="新对话"
            aria-label="新对话"
            @click="createSession()"
          >
            <AppIcon name="plus" :size="14" />
          </button>
          <PermissionMenu compact />
          <ActionMenu
            class="assistant-more"
            test-id="assistant-more"
            :items="moreItems"
            @select="onMoreSelect"
          />
          <button
            type="button"
            class="icon-btn assistant-close"
            data-testid="assistant-close"
            title="关闭"
            aria-label="关闭"
            @click="emit('collapse')"
          >
            <AppIcon name="x" :size="14" />
          </button>
        </div>
        <span v-if="generating" class="assistant-progress" aria-hidden="true"></span>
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
  /* 头部三档按右栏宽度走容器查询（v0.4.6 #2）：量的是这一块的内容宽（不含边框）。 */
  container: ai-panel / inline-size;
}

/* 对话面板要撑满剩余高度、自己内部滚动，所以这里不再整体滚动。 */
.ai-body {
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* 科研助手头部（v0.4.6 #2）：标题横排单行，任何宽度不逐字换行；右端一组 28×28 纯图标。
   空闲态不显示状态（「就绪」整个去掉，不留点、图标或任何变体）。 */
.assistant-head {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 8px;
  margin-bottom: 8px;
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}

.assistant-ident {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: 1 1 auto;
  min-width: 0;
}

.assistant-icon {
  flex: none;
  color: var(--muted);
}

/* 标题固定横排单行：nowrap + ellipsis + min-width:0；writing-mode 与 word-break 也钉死，
   避免 CJK 在 flex 收缩时竖排。 */
.assistant-title {
  flex: none;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  writing-mode: horizontal-tb;
  word-break: keep-all;
  font-size: 12px;
  font-weight: 600;
  color: var(--fg);
}

.assistant-title-short {
  display: none;
}

.status-label {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 11.5px;
  color: var(--fg-2);
}

.assistant-settings {
  flex: none;
}

.assistant-state {
  flex: none;
  font-size: 11px;
  color: var(--fg-2);
  white-space: nowrap;
}

.assistant-state[data-state="degraded"],
.assistant-state[data-state="missing"] {
  color: var(--danger);
}

.assistant-state[data-state="starting"],
.assistant-state[data-state="restarting"],
.assistant-state[data-state="compacting"],
.assistant-state[data-state="stopping"],
.assistant-state[data-state="answering"] {
  color: var(--fg);
}

/* 右端一组：新对话 / 权限 / 更多 / 关闭，全部 28×28 纯图标，不缩不换行。 */
.assistant-actions {
  margin-left: auto;
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.assistant-more {
  display: inline-flex;
}

/* 生成中：头部底边 2px 进度条（不定长，来回走）。 */
.assistant-progress {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  overflow: hidden;
  border-radius: 0 0 var(--radius-sm) var(--radius-sm);
  background-color: var(--surface);
  pointer-events: none;
}

.assistant-progress::after {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 38%;
  background-color: var(--fg);
  animation: assistant-progress 1.1s var(--ease-standard) infinite;
}

@keyframes assistant-progress {
  from {
    transform: translateX(-100%);
  }
  to {
    transform: translateX(280%);
  }
}

/* 三档头部（按右栏内容宽，容器查询）：
   ≥360      图标 + 科研助手 + 新对话 + 更多 + 关闭
   260–360  图标 + 科研助手 + 更多 + 关闭（新对话收进更多）
   <260     图标 + 助手 + 更多（关闭也收进更多）
   默认样式就是 ≥360 那一档；窄栏只做减法。 */
.assistant-new,
.assistant-close {
  display: inline-flex;
}

:deep(.assistant-more-new),
:deep(.assistant-more-close) {
  display: none;
}

@container ai-panel (max-width: 359.98px) {
  .assistant-new {
    display: none;
  }

  :deep(.assistant-more-new) {
    display: flex;
  }
}

@container ai-panel (max-width: 259.98px) {
  .assistant-close {
    display: none;
  }

  /* 极窄栏：模型名让位给标题（全名在标题的悬停提示里），不剩一个「b…」。 */
  .model-line {
    display: none;
  }

  .assistant-title-full {
    display: none;
  }

  .assistant-title-short {
    display: inline;
  }

  :deep(.assistant-more-close) {
    display: flex;
  }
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

/* 极窄栏：模型名让位给标题（全名在标题的悬停提示里），不剩一个「b…」。
   写在 .model-line 之后：同权重下后者胜，前一条容器查询里的 display:none 会被它盖掉。 */
@container ai-panel (max-width: 259.98px) {
  .assistant-ident .model-line {
    display: none;
  }
}

.status-sep {
  color: var(--fg-2);
  margin: 0 1px;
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
