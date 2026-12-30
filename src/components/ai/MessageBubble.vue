<script setup lang="ts">
/**
 * 对话里的一条消息（T6.3 / T6.6，二期 B7、D5）。
 * 回答按 Markdown 渲染（代码高亮 + 公式）；思考过程折叠在单独一栏，不进正文。
 * 这一轮调过的工具排成小卡片（「检索了 3 篇」这类），可展开看参数与一句话结果。
 * 读者的提问按纯文本显示。
 * 回答下方标出它是哪个后端、哪个模型答的（从后端事件里读，不写死）；
 * 读者停止、中途断流的回答保留已输出文本，并标「已停止」「已中断」。
 * 提问附的图片（三期 R5-A/A3）排成缩略图，点开看大图；模型没看到的那些（当前模型或通道
 * 不支持图片）标出来——图片是读者发的，照常显示，只是说明模型没看到。
 */
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch } from "vue";
import type { ChatImage } from "../../api/agent";
import { chat, type ChatMessage, type ToolCallRecord } from "../../ai/store";
import { dataUrlOf } from "../../ai/imageInput";
import AppIcon from "../common/AppIcon.vue";

// 渲染库（marked / KaTeX / highlight.js）不小，等出现第一条回答时再加载。
const MarkdownContent = defineAsyncComponent(() => import("../../ai/MarkdownContent.vue"));

const props = withDefaults(
  defineProps<{
    message: ChatMessage;
    /** 这条消息所属会话的作用域（R4/T4）：label 行上的小徽标；null 不显示。 */
    scope?: "document" | "directory" | "software" | null;
  }>(),
  { scope: null },
);

const scopeText = computed(() => {
  switch (props.scope) {
    case "document":
      return "文档级";
    case "directory":
      return "目录级";
    case "software":
      return "软件级";
    default:
      return "";
  }
});

const reasoningOpen = ref(false);
/** 展开了哪几张工具卡片（按下标）。 */
const openTools = ref<number[]>([]);

const isAssistant = computed(() => props.message.role === "assistant");
/** 还在生成、一个字都没出来：显示等待提示。 */
const waiting = computed(() => props.message.streaming && props.message.content === "");

/** 这条回答是不是正在生成的那条（只有它才跟着本轮状态变文案）。 */
const isStreamingOne = computed(
  () => props.message.streaming && chat.messages[chat.messages.length - 1] === props.message,
);

/** 没出字之前在等什么：拉起进程 / 压缩对话历史 / 思考。 */
const waitingText = computed(() => {
  if (isStreamingOne.value && chat.turnStatus === "starting") {
    return "助手启动中…";
  }
  if (isStreamingOne.value && chat.turnStatus === "compacting") {
    return "正在压缩对话历史…";
  }
  return "正在思考…";
});

/**
 * 回答用的后端怎么标：pi 是「科研助手」；落库后端为 direct 的一律标「备用通道」——
 * 降级标记不入库，重开会话后分不出是降级的还是当年读者自己选的「直连」，而 R2/T1 起
 * 界面上已经没有「直连模型」这个概念，按机制叫最省事；claude 是二期外接后端答的
 * （已退役，只读兼容）。
 */
const backendText = computed(() => {
  if (props.message.backend === "pi") {
    return "科研助手";
  }
  if (props.message.backend === "claude") {
    return "Claude";
  }
  if (props.message.backend === "direct") {
    return "备用通道";
  }
  return "";
});

/** 工具名 → 卡片上的动作名。 */
const TOOL_LABELS: Record<string, string> = {
  search_library: "检索文献库",
  list_collections: "查看文献目录",
  get_paper_meta: "查看文献信息",
  read_paper_text: "读取文献原文",
  read_notes: "读取笔记",
  read_translation: "读取译文",
  get_reading_status: "查看阅读状态",
  get_session_context: "查看当前上下文",
  get_knowledge_graph: "查知识图谱",
  // 二期 E 新增的五个：卡片标题同样用直白的说法，不露英文工具名（点开后「工具」一栏仍是原名）。
  search_academic: "检索学术源",
  open_paper: "跳到文献",
  ask_user: "问读者",
  append_note: "存成笔记",
  import_papers: "入库文献",
  load_research_skill: "读取技能指南",
};

/** 卡片的一句话标题：动作名 + 结果首行（例如「检索文献库 · 检索「注意力」命中 3 条」）。 */
function toolTitle(call: ToolCallRecord): string {
  const label = TOOL_LABELS[call.name] ?? call.name;
  if (call.ok === null) {
    return `${label}…`;
  }
  return call.brief === "" ? label : `${label} · ${call.brief}`;
}

function toggleTool(index: number): void {
  openTools.value = openTools.value.includes(index)
    ? openTools.value.filter((open) => open !== index)
    : [...openTools.value, index];
}

// ---------- 图片预览（三期 R5-A/A3）：点缩略图看大图，点暗处或按 Esc 关掉 ----------

const preview = ref<ChatImage | null>(null);

function onPreviewKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape") {
    preview.value = null;
  }
}

// 只在预览开着的时候听 Esc（消息一多，每条都常驻一个监听不划算）。
watch(preview, (open, before) => {
  if (open !== null && before === null) {
    document.addEventListener("keydown", onPreviewKeydown);
  } else if (open === null) {
    document.removeEventListener("keydown", onPreviewKeydown);
  }
});

onBeforeUnmount(() => {
  document.removeEventListener("keydown", onPreviewKeydown);
});
</script>

<template>
  <article
    class="message"
    :class="message.role"
    :data-testid="`chat-message-${message.role}`"
    :data-streaming="message.streaming"
  >
    <div class="message-role">
      {{ isAssistant ? "助手" : "你"
      }}<span v-if="scopeText !== ''" class="scope-badge">{{ scopeText }}</span>
    </div>

    <!-- 思考过程：默认折叠，与正文分开渲染 -->
    <section v-if="message.reasoning !== ''" class="reasoning" data-testid="reasoning">
      <button
        type="button"
        class="reasoning-toggle"
        data-testid="reasoning-toggle"
        :aria-expanded="reasoningOpen"
        @click="reasoningOpen = !reasoningOpen"
      >
        <span class="reasoning-arrow" aria-hidden="true">{{ reasoningOpen ? "▾" : "▸" }}</span>
        {{ waiting ? "思考中…" : "思考过程" }}
      </button>
      <pre v-if="reasoningOpen" class="reasoning-body" data-testid="reasoning-body">{{
        message.reasoning
      }}</pre>
    </section>

    <!-- 工具调用卡片（二期 D5）：一行一张，点了展开参数、结果和结果摘要 -->
    <section
      v-if="isAssistant && message.toolCalls.length > 0"
      class="tool-calls"
      data-testid="tool-calls"
    >
      <div v-for="(call, index) in message.toolCalls" :key="index" class="tool-call">
        <button
          type="button"
          class="tool-call-toggle"
          :data-testid="`tool-call-${index}`"
          :class="{ error: call.ok === false, pending: call.ok === null }"
          :aria-expanded="openTools.includes(index)"
          @click="toggleTool(index)"
        >
          <span class="reasoning-arrow" aria-hidden="true">{{
            openTools.includes(index) ? "▾" : "▸"
          }}</span>
          {{ toolTitle(call) }}
        </button>
        <dl v-if="openTools.includes(index)" class="tool-call-detail">
          <div class="tool-call-row">
            <dt>工具</dt>
            <dd>{{ call.name }}</dd>
          </div>
          <div v-if="call.summary !== ''" class="tool-call-row">
            <dt>参数</dt>
            <dd>{{ call.summary }}</dd>
          </div>
          <div class="tool-call-row">
            <dt>结果</dt>
            <dd>{{ call.ok === null ? "进行中…" : call.ok ? "完成" : "失败" }}</dd>
          </div>
          <!-- 结果摘要：工具返回文本的开头一段，换行保留 -->
          <div v-if="call.detail !== ''" class="tool-call-row">
            <dt>摘要</dt>
            <dd class="tool-call-excerpt" data-testid="tool-call-detail">{{ call.detail }}</dd>
          </div>
        </dl>
      </div>
    </section>

    <div class="message-body">
      <MarkdownContent v-if="isAssistant" :source="message.content" />
      <template v-else>
        <!-- 提问附的图片（三期 R5-A/A3）：缩略图，点开看大图。 -->
        <div
          v-if="message.images.length > 0"
          class="message-images"
          :class="{ unseen: !message.imagesSeen }"
          data-testid="message-images"
        >
          <button
            v-for="(image, index) in message.images"
            :key="index"
            type="button"
            class="message-image"
            data-testid="message-image"
            :aria-label="`看第 ${index + 1} 张图`"
            :title="message.imagesSeen ? undefined : '模型没有看到这张图'"
            @click="preview = image"
          >
            <img :src="dataUrlOf(image)" alt="" />
          </button>
        </div>
        <div v-if="message.content !== ''" class="user-text">{{ message.content }}</div>
        <p
          v-if="message.images.length > 0 && !message.imagesSeen"
          class="images-unseen"
          data-testid="message-images-unseen"
        >
          模型没有看到这些图片（当前模型或通道不支持图片）
        </p>
      </template>
      <span
        v-if="waiting && message.reasoning === ''"
        class="message-state"
        data-testid="chat-waiting"
      >
        {{ waitingText }}
      </span>
    </div>
    <!-- 这条回答的来历：后端与模型名；停止 / 中断的标记。历史消息没有记录，不显示。 -->
    <div
      v-if="isAssistant && (message.cut !== null || message.backend !== null)"
      class="message-meta"
      data-testid="chat-message-meta"
    >
      <span
        v-if="message.cut !== null"
        class="message-cut"
        :class="message.cut"
        data-testid="chat-message-cut"
        :title="message.cutReason"
      >
        {{ message.cut === "stopped" ? "已停止" : "已中断" }}
      </span>
      <span
        v-if="message.backend !== null"
        class="message-backend"
        data-testid="chat-message-backend"
        >{{ backendText }}</span
      >
      <span
        v-if="message.backend !== null && message.model !== ''"
        class="message-model"
        data-testid="chat-message-model"
        >{{ message.model }}</span
      >
    </div>
    <div
      v-if="message.streaming && message.content !== ''"
      class="message-state"
      data-testid="chat-generating"
    >
      正在生成…
    </div>
  </article>

  <!-- 大图预览：铺满窗口的暗层，点暗处或右上角的 ✕ 关掉。 -->
  <Teleport to="body">
    <div
      v-if="preview !== null"
      class="image-lightbox"
      data-testid="image-lightbox"
      role="dialog"
      aria-label="图片预览"
      @click="preview = null"
    >
      <img :src="dataUrlOf(preview)" alt="" @click.stop />
      <button
        type="button"
        class="icon-btn lightbox-x"
        data-testid="image-lightbox-close"
        aria-label="关闭预览"
        title="关闭（Esc）"
        @click="preview = null"
      >
        <AppIcon name="x" :size="16" />
      </button>
    </div>
  </Teleport>
</template>

<style scoped>
/* 原型 .msg：整条消息一张卡（用户 = surface-warm，AI = 透明），直角、边框分层。 */
.message {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 12px;
  padding: 12px;
  border: 1px solid var(--border);
}

.message.user {
  background: var(--surface-warm);
}

.message.assistant {
  background: transparent;
}

.scope-badge {
  margin-left: 8px;
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: 0.06em;
  color: var(--muted);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 1px 6px;
  white-space: nowrap;
}

.message-role {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--muted);
  margin-bottom: 8px;
}

.message.user .message-body {
  align-self: flex-start;
  max-width: 100%;
}

.user-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* 提问附的图片（三期 R5-A/A3）：缩略图排一行，放不下就换行；右栏窄，一行两张。 */
.message-images {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 6px;
  max-width: 100%;
}

/* 模型没看到这些图：缩略图压暗一点，下面有一行说明。 */
.message-images.unseen .message-image img {
  opacity: 0.55;
  filter: grayscale(0.6);
}

.message-image {
  width: 132px;
  height: 96px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background-color: var(--bg);
  overflow: hidden;
  cursor: zoom-in;
  flex: none;
}

.message-image:hover {
  border-color: var(--border-strong);
}

.message-image img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.images-unseen {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--fg-2);
}

/* 大图预览：铺满窗口的暗层（跟着这条消息走主题令牌，Teleport 出去样式还在）。 */
.image-lightbox {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background-color: var(--scrim);
  cursor: zoom-out;
}

.image-lightbox img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  background-color: var(--bg);
}

.lightbox-x {
  position: absolute;
  top: 14px;
  right: 14px;
  color: var(--fg);
  background-color: var(--surface);
  border-color: var(--border);
  cursor: pointer;
}

.message-state {
  font-size: 12px;
  color: var(--fg-2);
}

/* 回答的来历：后端、模型名；停止 / 中断的标记 */
.message-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--fg-2);
}

.message-cut {
  padding: 1px 6px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--fg);
}

.message-cut.interrupted {
  border-color: color-mix(in srgb, var(--danger) 50%, var(--border));
}

.message-model {
  word-break: break-all;
}

/* 思考过程 */
.reasoning {
  margin-bottom: 2px;
}

.reasoning-toggle {
  border: none;
  background: transparent;
  padding: 2px 0;
  font-size: 12px;
  font-family: inherit;
  color: var(--fg-2);
  cursor: pointer;
}

.reasoning-toggle:hover {
  color: var(--fg);
}

.reasoning-arrow {
  display: inline-block;
  width: 12px;
}

.reasoning-body {
  margin: 4px 0 0;
  padding: 6px 8px;
  max-height: 220px;
  overflow: auto;
  border-left: 2px solid var(--border);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--fg-2);
}

/* 工具调用卡片（二期 D5） */
.tool-calls {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-bottom: 2px;
}

.tool-call-toggle {
  border: none;
  background: transparent;
  padding: 2px 0;
  font-size: 12px;
  font-family: inherit;
  text-align: left;
  color: var(--fg-2);
  cursor: pointer;
  overflow-wrap: anywhere;
}

.tool-call-toggle:hover {
  color: var(--fg);
}

.tool-call-toggle.error {
  color: var(--danger);
}

.tool-call-toggle.pending {
  color: var(--fg-2);
}

.tool-call-detail {
  margin: 2px 0 4px 12px;
  padding: 6px 8px;
  border-left: 2px solid var(--border);
  font-size: 12px;
  line-height: 1.6;
  color: var(--fg-2);
}

.tool-call-row {
  display: flex;
  gap: 8px;
}

.tool-call-row dt {
  flex: none;
}

.tool-call-row dd {
  margin: 0;
  overflow-wrap: anywhere;
}

.tool-call-excerpt {
  white-space: pre-wrap;
}
</style>
