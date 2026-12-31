<script setup lang="ts">
/**
 * 右栏对话面板（T6.3，二期 B7、C1）：消息列表 + 输入区，显示 `src/ai/store.ts` 里正在看的会话。
 * 绑定到哪个上下文（打开的文献 / 工作台）、切会话、读历史都由 AiPanel 经 store 处理，这里只管
 * 当前会话的呈现。上下文是文献元数据 + 当前页；翻页自动上报（E8）负责把界面状态同步给工具。
 * 回答过程中发送按钮变成「停止」（已输出的文本保留）；这一轮如果从科研助手降级到了
 * 备用通道（R2/T1 起界面上没有「直连」这个概念），面板里给出原因。
 * 全应用同一时刻只跑一轮：别的会话正在回答时这里发不出去，面板里说明并给出「停止那一轮」。
 * 输入框本体（按键行为、发送 / 停止）R5-A/A1 起抽成 ChatComposer，与主区聊天视图共用。
 * R5-A/A4 起消息区最上面（吸顶）挂着自动通过档的常驻提示条（PermissionBanner），作用域行
 * 右端是「清空当前对话」（ClearConversation，R5-C 从标签条交接过来）与「放大成整页聊天」
 * （R6-A/E1）；会话权限菜单在 AiPanel。
 */
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { applyScopeChoice, chat, loadResearchSkills, setActiveSkill, stop } from "../../ai/store";
import { useScopeOptions } from "../../ai/scopeOptions";
import AppIcon from "../common/AppIcon.vue";
import MessageBubble from "./MessageBubble.vue";
import ScopeChip from "./ScopeChip.vue";
import ChatComposer from "./ChatComposer.vue";
import ClearConversation from "./ClearConversation.vue";
import PermissionBanner from "./PermissionBanner.vue";

const { options: scopeOptions, current: currentScope } = useScopeOptions();

const workspace = computed(() =>
  chat.session === null ? chat.paperId === null : chat.session.kind === "workspace",
);

/** 另一个会话正有一轮在回答：这里要等它结束（全应用单轮）。 */
const turnElsewhere = computed(() => chat.turnSessionId !== null && !chat.sending);

const emit = defineEmits<{
  /** 「放大」：进主区的整页聊天视图（R6-A/E1，owner 意见 2）。 */
  expand: [];
}>();

onMounted(() => {
  void loadResearchSkills();
});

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
      <!-- 会话在「替我批准」或「完全访问」档时常驻的提示条（R5-A/A4）：写明这一档哪些操作不再
           逐次确认，右边「收回」一键退回「请求批准」（请求批准 / 接受编辑档不显示）。它是消息区
           最上面的一条、吸顶：右栏又窄又矮时消息区被压扁，提示条跟着一起扁，不会把下面的输入区
           挤出窗口。 -->
      <div class="scroll-banner">
        <PermissionBanner />
      </div>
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
          <p data-testid="chat-empty-document">这篇文献还没有会话。直接提问就会新建一个。</p>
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

    <div
      v-if="chat.researchSkills.length > 0"
      class="skill-row"
      data-testid="research-skill-launcher"
    >
      <span class="skill-title">技能</span>
      <button
        v-for="skill in chat.researchSkills"
        :key="skill.id"
        type="button"
        class="skill-chip"
        :class="{ active: chat.activeSkillId === skill.id }"
        :data-testid="`skill-${skill.id}`"
        :title="`${skill.name}：${skill.description}`"
        @click="setActiveSkill(skill.id)"
      >
        {{ skill.name }}
      </button>
    </div>

    <div class="scope-row">
      <!-- 没有文献上下文时只有软件级一个选项：菜单锁定（作用域由上下文决定） -->
      <ScopeChip
        :options="scopeOptions"
        :current="currentScope"
        :locked="scopeOptions.length === 1"
        @select="applyScopeChoice"
      />
      <!-- 清空当前对话（R5-C 交接给本工位，owner 意见 13）：标签条上的那个删掉后挪到这里。 -->
      <ClearConversation />
      <!-- 放大成整页聊天（R6-A/E1，owner 意见 2）：点历史会话只在右栏看，要大屏畅聊点这里。 -->
      <button
        type="button"
        class="icon-btn chat-expand"
        data-testid="chat-expand"
        title="放大成整页聊天"
        aria-label="放大成整页聊天"
        @click="emit('expand')"
      >
        <AppIcon name="expand" :size="13" />
      </button>
    </div>

    <ChatComposer
      class="panel-composer"
      :placeholder="workspace ? '在工作台提问…' : '就这篇文献提问…'"
      @submitted="stick = true"
    />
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

/* 常驻的权限提示条（PermissionBanner）：消息区最上面的一条，吸顶——往上翻历史时它留在顶上。
   底色与面板一致（v0.4 R1/T1 三明治：面板铺 --panel-bg），消息从它下面滚过去；
   没有提示条时这个壳子不占地方。 */
.scroll-banner {
  position: sticky;
  top: 0;
  z-index: 1;
  background-color: var(--panel-bg);
  padding-bottom: 8px;
}

.scroll-banner:empty {
  padding-bottom: 0;
}

.scroll-banner :deep(.permission-banner) {
  margin-bottom: 0;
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
  align-items: center;
  padding: 8px 10px 0;
}

/* 技能条（v0.4.6 验收修正 1 → v0.4.7 验收第 1 条）：上下加高，名字在片内完整换行，不横向
   截断，也不靠横滚兜底。v0.4.6 只让「片」折行，片里的名字仍是 nowrap——单片比栏宽时还是
   得横滚（主理人明确这不是加滚动能解决的）。现在片本身最多占满一行宽，名字在里面折行；
   技能区按内容撑高，消息区相应让位。 */
.skill-row {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 5px;
  padding: 8px 10px;
}

.skill-title {
  color: var(--fg-2);
  font-size: 11px;
  white-space: nowrap;
  line-height: 1.35;
}

.skill-chip {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
  text-align: left;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: transparent;
  color: var(--fg-2);
  padding: 3px 7px;
  font-family: inherit;
  font-size: 11px;
  line-height: 1.35;
  cursor: pointer;
}

.skill-chip.active {
  border-color: color-mix(in srgb, var(--accent) 50%, var(--border));
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--fg);
}

/* 清空钮靠右（ClearConversation 是片段根组件，类传不进去，只能从这里选）。 */
.scope-row :deep(.clear-conversation) {
  margin-left: auto;
}

/* 放大成整页聊天（R6-A/E1）：挨着清空钮，与它一起靠右。 */
.chat-expand {
  flex: none;
  color: var(--fg-2);
}

/* 输入区（ChatComposer）：与消息流之间留一道分隔。 */
.panel-composer {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border);
}
</style>
