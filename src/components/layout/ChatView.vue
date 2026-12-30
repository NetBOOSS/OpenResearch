<script setup lang="ts">
/**
 * 聊天视图（三期 R5-A/A1，owner 意见 1b/8/10a）：主区的整页会话视图——像聊天框那样
 * 消息流 + 底部常驻输入框（参考 deepseek / 豆包）。发送后的首页落到这里，右栏历史
 * 会话列表点一条也到这里。聊天视图开着时右侧工具箱整体隐藏（右栏的用武之地是
 * 浏览文献时调工具）；退出回到进来之前的视图（开着文献回阅读器，否则回首页）。
 *
 * 会话与消息都在 `src/ai/store.ts`，这里只管视图：头部（返回、会话菜单、作用域芯片、
 * 模型状态、清空当前对话、权限菜单）、通知（错误 / 降级 / 另一轮在回答 / 首页带进来的
 * 导入结果 / 自动通过档的常驻提示条）、消息流与输入框。
 *
 * 清空当前对话（R5-C 交接，owner 意见 13）与权限菜单（R5-A/A4，owner 意见 18）右栏 AI 面板里
 * 各有一个：聊天视图开着时工具箱不挂载，同一时刻只有一处。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { type ModelProvider, listModelProviders } from "../../api/providers";
import {
  applyScopeChoice,
  chat,
  createSession,
  deleteSession,
  refreshBackendStatus,
  renameSession,
  selectSession,
  stop,
} from "../../ai/store";
import { useScopeOptions } from "../../ai/scopeOptions";
import type { ChatSession } from "../../api/chat";
import MessageBubble from "../ai/MessageBubble.vue";
import ChatComposer from "../ai/ChatComposer.vue";
import ClearConversation from "../ai/ClearConversation.vue";
import PermissionBanner from "../ai/PermissionBanner.vue";
import PermissionMenu from "../ai/PermissionMenu.vue";
import SessionHistoryList from "../ai/SessionHistoryList.vue";
import ScopeChip from "../ai/ScopeChip.vue";
import AppIcon from "../common/AppIcon.vue";
import ConfirmDialog from "../common/ConfirmDialog.vue";

const props = withDefaults(
  defineProps<{
    /** 首页带进来的导入结果一句话；空串不显示。每次换一个新对象（nonce），看得到变化。 */
    notice?: { text: string; nonce: number } | null;
  }>(),
  { notice: null },
);

const emit = defineEmits<{
  /** 退出聊天视图：回到进来之前的视图（App 记着）。 */
  exit: [];
}>();

const { options: scopeOptions, current: currentScope } = useScopeOptions();

const workspace = computed(() =>
  chat.session === null ? chat.paperId === null : chat.session.kind === "workspace",
);

/** 另一个会话正有一轮在回答：这里要等它结束（全应用单轮）。 */
const turnElsewhere = computed(() => chat.turnSessionId !== null && !chat.sending);

// ---------- 模型状态（右栏面板在聊天模式下藏着，这里给一行紧凑的） ----------

const activeProvider = ref<ModelProvider | null>(null);

onMounted(() => {
  void refreshBackendStatus();
  void loadActive();
});

async function loadActive() {
  try {
    const providers = await listModelProviders();
    activeProvider.value = providers.find((p) => p.isActive) ?? null;
  } catch {
    activeProvider.value = null;
  }
}

const backendStateText = computed(() => {
  switch (chat.turnStatus ?? chat.backendState) {
    case "starting":
      return "启动中…";
    case "restarting":
      return "重启中…";
    case "compacting":
      return "压缩中…";
    case "stopping":
      return "停止中…";
    case "degraded":
      return "已降级";
    case "missing":
      return "未检测到";
    case "stopped":
      return "未启动";
    default:
      // v0.4.6 #2：空闲态的「就绪」整个去掉，不留任何变体；没配模型仍提示一句。
      return activeProvider.value === null ? "未配置模型" : "";
  }
});

/** 头部右侧那一行字：科研助手 · 状态 · 模型名。窄窗口下会被省略号截断，所以同时挂成悬停提示。 */
const modelStatusText = computed(() => {
  const parts = ["科研助手"];
  if (backendStateText.value !== "") {
    parts.push(backendStateText.value);
  }
  if (activeProvider.value !== null) {
    parts.push(activeProvider.value.model);
  }
  return parts.join(" · ");
});

// ---------- 会话菜单（聊天视图里右栏藏着，切换 / 新建 / 改名 / 删除都在这里） ----------

const sessionsOpen = ref(false);
const menuWrap = ref<HTMLElement | null>(null);

function toggleSessions() {
  sessionsOpen.value = !sessionsOpen.value;
}

function onDocumentPointerdown(event: Event) {
  const target = event.target;
  if (target instanceof Node && menuWrap.value?.contains(target)) {
    return;
  }
  sessionsOpen.value = false;
}

function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    sessionsOpen.value = false;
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

async function onSessionSelect(sessionId: number) {
  sessionsOpen.value = false;
  await selectSession(sessionId);
}

async function onSessionRename(sessionId: number, title: string) {
  await renameSession(sessionId, title);
}

const deleteTarget = ref<ChatSession | null>(null);

async function onDeleteConfirmed() {
  const target = deleteTarget.value;
  deleteTarget.value = null;
  if (target !== null) {
    await deleteSession(target.id);
  }
}

async function onSessionNew() {
  sessionsOpen.value = false;
  await createSession();
}

// ---------- 首页带进来的通知条（导入结果）：看一眼就能关掉 ----------

const bannerOpen = ref(true);

watch(
  () => props.notice?.nonce ?? 0,
  () => {
    bannerOpen.value = true;
  },
);

// ---------- 自动滚动（读者停在底部附近就贴着底部，翻上去看历史就不打扰） ----------

const scrollEl = ref<HTMLElement | null>(null);
let stick = true;

function onScroll() {
  const el = scrollEl.value;
  if (el) {
    stick = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }
}

const lastMessage = () => chat.messages[chat.messages.length - 1];

watch(
  () => [chat.messages.length, lastMessage()?.content, lastMessage()?.reasoning],
  async () => {
    if (!stick) {
      return;
    }
    await nextTick();
    const el = scrollEl.value;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  },
);

/** 切了会话（或第一次进来）直接到底部。 */
watch(
  () => chat.session?.id,
  async () => {
    stick = true;
    await nextTick();
    const el = scrollEl.value;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  },
  { immediate: true },
);

function onSubmitted() {
  stick = true;
}
</script>

<template>
  <section class="chat-view" data-testid="chat-view">
    <header class="chat-header pane-header">
      <div class="header-left">
        <button
          type="button"
          class="icon-btn"
          data-testid="chat-back"
          title="退出聊天"
          aria-label="退出聊天"
          @click="emit('exit')"
        >
          <AppIcon name="chevron-left" />
        </button>
        <div ref="menuWrap" class="sessions-wrap">
          <button
            type="button"
            class="sessions-toggle"
            data-testid="chat-sessions-toggle"
            :aria-haspopup="true"
            :aria-expanded="sessionsOpen"
            title="切换会话"
            @click="toggleSessions"
          >
            <AppIcon name="chat" :size="14" />
            <span class="sessions-title">{{ chat.session?.title ?? "科研对话" }}</span>
            <AppIcon name="chevron-down" :size="12" class="chev" />
          </button>
          <div v-if="sessionsOpen" class="sessions-menu" role="menu" aria-label="会话列表">
            <SessionHistoryList
              :sessions="chat.sessions"
              :current-id="chat.session?.id ?? null"
              @select="onSessionSelect"
              @rename="onSessionRename"
              @delete="deleteTarget = $event"
              @new="onSessionNew"
            />
          </div>
        </div>
        <ScopeChip
          class="header-scope"
          :options="scopeOptions"
          :current="currentScope"
          :locked="scopeOptions.length === 1"
          @select="applyScopeChoice"
        />
      </div>
      <div class="header-right">
        <span class="model-status mono" data-testid="chat-model-status" :title="modelStatusText">
          {{ modelStatusText }}
        </span>
        <ClearConversation />
        <PermissionMenu />
      </div>
    </header>

    <div class="chat-notices">
      <p
        v-if="notice !== null && notice.text !== '' && bannerOpen"
        class="chat-banner"
        data-testid="chat-banner"
      >
        <span>{{ notice.text }}</span>
        <button
          type="button"
          class="banner-x"
          data-testid="chat-banner-close"
          aria-label="关闭提示"
          @click="bannerOpen = false"
        >
          <AppIcon name="x" :size="12" />
        </button>
      </p>
    </div>

    <div ref="scrollEl" class="chat-scroll" data-testid="chat-scroll" @scroll="onScroll">
      <div class="chat-column">
        <p v-if="chat.loadingHistory" class="chat-hint" data-testid="chat-loading">
          正在读取对话历史…
        </p>
        <div v-else-if="chat.messages.length === 0" class="chat-hint" data-testid="chat-empty">
          <template v-if="workspace">
            <p>这是工作台会话：不绑定某一篇文献，可以做跨文献综合、梳理写作思路。</p>
            <p>直接在下面输入框里提问。</p>
          </template>
          <template v-else>
            <p>可以直接就这篇文献提问，回答会参考你当前所在的页。</p>
            <p>回到文献里划选文字、点「解释 / 提问」，可以把选中内容带过来。</p>
          </template>
        </div>
        <MessageBubble
          v-for="(message, index) in chat.messages"
          :key="index"
          :message="message"
          :scope="chat.session?.scope ?? null"
        />
      </div>
    </div>

    <div class="chat-foot">
      <div class="chat-column">
        <!-- 自动通过档的常驻提示条（R5-A/A4）：与右栏面板同一份状态，钉在输入框上方。 -->
        <PermissionBanner />
        <div v-if="chat.error !== ''" class="chat-error" data-testid="chat-error" role="alert">
          <span>{{ chat.error }}</span>
          <button
            type="button"
            class="error-dismiss"
            data-testid="chat-error-dismiss"
            title="关闭提示"
            aria-label="关闭提示"
            @click="chat.error = ''"
          >
            ×
          </button>
        </div>
        <p v-if="chat.degradedNotice !== ''" class="chat-notice" data-testid="chat-degraded">
          {{ chat.degradedNotice }}
        </p>
        <p v-if="turnElsewhere" class="chat-notice" data-testid="chat-turn-elsewhere">
          另一个会话还在回答，结束或停止之后才能在这里发送。
          <button type="button" class="notice-stop" data-testid="chat-stop-elsewhere" @click="stop">
            停止那一轮
          </button>
        </p>
        <ChatComposer
          variant="view"
          :placeholder="workspace ? '在工作台提问…' : '就这篇文献提问…'"
          @submitted="onSubmitted"
        />
      </div>
    </div>
  </section>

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
/* 整页盖在中间区上（与设置页同一套做法）：阅读器在下面只是被盖住，不卸载。 */
.chat-view {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--bg);
}

.chat-header {
  gap: 10px;
}

.header-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

/* 会话菜单：从头部按钮向下弹。 */
.sessions-wrap {
  position: relative;
  min-width: 0;
}

.sessions-toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: 320px;
  padding: 4px 10px;
  background: transparent;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  cursor: pointer;
  font-family: inherit;
  font-size: 12.5px;
  color: var(--fg);
}

.sessions-toggle:hover {
  background: var(--surface);
}

.sessions-title {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.sessions-toggle .chev {
  flex: none;
  color: var(--muted);
}

.sessions-menu {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 24;
  width: 320px;
  max-height: 60vh;
  overflow: auto;
  padding: 6px;
  background: var(--bg);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
}

.header-scope {
  flex: none;
}

/* 右侧一组：模型状态（可截断，截了有悬停提示）+ 清空当前对话 + 权限菜单（两个控件不收缩）。
   上限取一半：960 宽的窗口里状态那一行还放得下全文，更窄才截。 */
.header-right {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 50%;
  display: flex;
  align-items: center;
  gap: 6px;
}

.model-status {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 11px;
  color: var(--fg-2);
}

/* 首页带进来的导入结果：一条能关掉的通知。 */
.chat-notices {
  flex: none;
}

.chat-banner {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 8px 16px 0;
  padding: 6px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--fg-2);
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.banner-x {
  flex: none;
  display: inline-flex;
  border: none;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
  padding: 0;
}

.banner-x:hover {
  color: var(--fg);
}

/* 消息流：居中的窄栏，放两边留白（deepseek / 豆包的样子）。 */
.chat-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
}

.chat-column {
  max-width: 760px;
  margin: 0 auto;
  padding: 20px 20px 8px;
}

.chat-hint {
  margin: 0;
  color: var(--fg-2);
  font-size: 12.5px;
  line-height: 1.7;
}

.chat-hint p {
  margin: 0 0 6px;
}

/* 输入区：钉在底部，同一根居中栏。 */
.chat-foot {
  flex: none;
  border-top: 1px solid var(--border);
  background: var(--bg);
}

.chat-foot .chat-column {
  padding: 12px 20px 16px;
}

.chat-error {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin-bottom: 8px;
  padding: 6px 8px;
  border: 1px solid color-mix(in srgb, var(--danger) 50%, var(--border));
  border-radius: var(--radius-sm);
  color: var(--fg);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.error-dismiss {
  border: none;
  background: transparent;
  color: var(--fg-2);
  font-size: 14px;
  line-height: 1;
  padding: 0 2px;
  cursor: pointer;
}

.chat-notice {
  margin: 0 0 8px;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--fg-2);
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.notice-stop {
  margin-left: 6px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: transparent;
  padding: 0 6px;
  font-family: inherit;
  font-size: 11px;
  color: var(--fg);
  cursor: pointer;
}

.notice-stop:hover {
  background-color: var(--surface-hover);
}
</style>
