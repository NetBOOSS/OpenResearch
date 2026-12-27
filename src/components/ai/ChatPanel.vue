<script setup lang="ts">
/**
 * 右栏对话面板（T6.3，二期 B7、C1）：消息列表 + 输入区，显示 `src/ai/store.ts` 里正在看的会话。
 * 绑定到哪个上下文（打开的文献 / 工作台）、切会话、读历史都由 AiPanel 经 store 处理，这里只管
 * 当前会话的呈现。上下文是文献元数据 + 当前页；翻页自动上报（E8）负责把界面状态同步给工具。
 * 回答过程中发送按钮变成「停止」（已输出的文本保留）；这一轮如果从科研助手降级到了
 * 备用通道（R2/T1 起界面上没有「直连」这个概念），面板里给出原因。
 * 全应用同一时刻只跑一轮：别的会话正在回答时这里发不出去，面板里说明并给出「停止那一轮」。
 */
import { computed, nextTick, ref, watch } from "vue";
import { applyScopeChoice, chat, scopeOfSession, send, stop } from "../../ai/store";
import type { SessionScope } from "../../api/chat";
import MessageBubble from "./MessageBubble.vue";
import ScopeChip, { type ScopeOption } from "./ScopeChip.vue";
import AppIcon from "../common/AppIcon.vue";

// ---------- 发送 ----------
const inputEl = ref<HTMLTextAreaElement | null>(null);
const canSend = computed(
  () =>
    !chat.sending &&
    chat.turnSessionId === null &&
    !chat.loadingHistory &&
    chat.draft.trim() !== "",
);

/**
 * 作用域芯片（R4/T4）：开着文献时三选一（目录级绑它所在目录），没开只有软件级——
 * 目录级要绑「当前文献所在的目录」，没开文献就没得选。
 * 例外是正在看的就是首页带附件发送建的那个目录级会话：芯片如实显示「目录级 · 本目录」
 * （历史列表里那一条也标着目录级）。三期 R4 收尾轮验收 6 实测发现它以前落到软件级。
 */
const scopeOptions = computed<ScopeOption[]>(() => {
  if (chat.paperId === null) {
    if (chat.session !== null && scopeOfSession(chat.session) === "directory") {
      return [
        {
          scope: "directory",
          name: "目录级 · 本目录",
          desc: "只能检索 / 读取当前目录下的文档",
        },
      ];
    }
    return [
      {
        scope: "software",
        name: "软件级 · 全部文献",
        desc: "可检索整个文献库与全部笔记",
      },
    ];
  }
  return [
    {
      scope: "document",
      name: "文档级 · 本文件",
      desc: "上下文 = 当前文档 + 当前页，可引用全文与你的批注",
    },
    {
      scope: "directory",
      name: "目录级 · 本目录",
      desc: "只能检索 / 读取当前目录下的文档",
    },
    {
      scope: "software",
      name: "软件级 · 全部文献",
      desc: "可检索整个文献库与全部笔记",
    },
  ];
});

/** 芯片当前显示的作用域：正在看哪个会话就显示它的，没看按选择来；选项里没有的
 *  （比如没开文献却停在 document 的默认选择）就落到第一项。 */
const currentScope = computed<SessionScope>(() => {
  const wanted = chat.session !== null ? scopeOfSession(chat.session) : chat.scopeChoice;
  return scopeOptions.value.some((option) => option.scope === wanted)
    ? wanted
    : (scopeOptions.value[0]?.scope ?? "software");
});

const workspace = computed(() =>
  chat.session === null ? chat.paperId === null : chat.session.kind === "workspace",
);

/** 另一个会话正有一轮在回答：这里要等它结束（全应用单轮）。 */
const turnElsewhere = computed(() => chat.turnSessionId !== null && !chat.sending);

function submit() {
  if (!canSend.value) {
    return;
  }
  stick = true;
  void send();
}

/** Enter 发送、Shift+Enter 换行；输入法正在组字时的 Enter 是「上屏」，不能当发送。 */
function onKeydown(event: KeyboardEvent) {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    submit();
  }
}

/** 输入框跟着内容长高（最多约 6 行）。 */
function autoGrow() {
  const el = inputEl.value;
  if (!el) {
    return;
  }
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
}

// 划选「解释 / 提问」预填之后，把焦点和光标交给输入框。
watch(
  () => chat.focusRequest,
  async () => {
    await nextTick();
    autoGrow();
    const el = inputEl.value;
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  },
);

// ---------- 自动滚动 ----------
const scrollEl = ref<HTMLElement | null>(null);
/** 读者还停在底部附近时，新内容到了继续贴着底部；往上翻看历史时不打扰。 */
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
</script>

<template>
  <section class="chat-panel" data-testid="chat-panel">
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

    <div ref="scrollEl" class="chat-scroll" data-testid="chat-scroll" @scroll="onScroll">
      <p v-if="chat.loadingHistory" class="chat-hint" data-testid="chat-loading">
        正在读取对话历史…
      </p>
      <div v-else-if="chat.messages.length === 0" class="chat-hint" data-testid="chat-empty">
        <template v-if="workspace">
          <p>这是工作台会话：不绑定某一篇文献，可以做跨文献综合、梳理写作思路。</p>
          <p data-testid="chat-empty-workspace">
            直接提问就会新建一个工作台会话；开着文献时也能在这里继续它。
          </p>
        </template>
        <template v-else>
          <p>可以直接就这篇文献提问，回答会参考你当前所在的页。</p>
          <p>在 PDF 里划选文字后点「解释」或「提问」，会把选中内容带到这里。</p>
        </template>
      </div>
      <MessageBubble
        v-for="(message, index) in chat.messages"
        :key="index"
        :message="message"
        :scope="chat.session?.scope ?? null"
      />
    </div>

    <div class="scope-row">
      <!-- 没有文献上下文时只有软件级一个选项：菜单锁定（作用域由上下文决定） -->
      <ScopeChip
        :options="scopeOptions"
        :current="currentScope"
        :locked="scopeOptions.length === 1"
        @select="applyScopeChoice"
      />
    </div>

    <form class="chat-composer" data-testid="chat-form" @submit.prevent="submit">
      <textarea
        ref="inputEl"
        v-model="chat.draft"
        class="chat-input"
        rows="2"
        data-testid="chat-input"
        :placeholder="
          workspace
            ? '在工作台提问…（Enter 发送，Shift+Enter 换行）'
            : '就这篇文献提问…（Enter 发送，Shift+Enter 换行）'
        "
        @keydown="onKeydown"
        @input="autoGrow"
      ></textarea>
      <div class="composer-actions">
        <button
          v-if="chat.sending"
          type="button"
          class="btn btn-ghost btn-sm stop-button"
          data-testid="chat-stop"
          @click="stop"
        >
          停止
        </button>
        <button
          v-else
          type="submit"
          class="icon-btn send-button"
          :disabled="!canSend"
          data-testid="chat-send"
          title="发送（Enter）"
          aria-label="发送"
        >
          <AppIcon name="send" />
        </button>
      </div>
    </form>
  </section>
</template>

<style scoped>
.chat-panel {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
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

/* 降级提示：这一轮没走成科研助手，在这里说明原因 */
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

/* 回答中的「停止」：占着发送按钮的位置 */
.stop-button {
  min-width: 52px;
}

/* 「另一个会话还在回答」提示里的停止按钮 */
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

.chat-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding-right: 2px;
}

.chat-hint {
  margin: 0;
  color: var(--fg-2);
  font-size: 12px;
  line-height: 1.6;
}

.chat-hint p {
  margin: 0 0 6px;
}

.scope-row {
  display: flex;
  padding: 8px 10px 0;
}

.chat-composer {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border);
}

.chat-input {
  resize: none;
  min-height: 52px;
  max-height: 140px;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background-color: var(--bg);
  color: var(--fg);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.5;
}

.chat-input:focus {
  outline: none;
  border-color: var(--fg);
}

.composer-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-wrap: wrap;
}

.send-button {
  /* 原型 chat-input 的发送钮：icon-btn（发亮 = 可发送）。 */
}

.send-button:not(:disabled) {
  color: var(--fg);
}
</style>
