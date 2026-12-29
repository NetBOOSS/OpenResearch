<script setup lang="ts">
/**
 * 对话输入框（三期 R5-A/A1 起两个地方共用）：右栏 AI 面板（variant="panel"）与主区的
 * 聊天视图（variant="view"）。内容与发送都在 `src/ai/store.ts`（chat.draft / chat.images / send），
 * 这里只管输入框本身：按键行为（设置里的发送键，见 `src/sendKey.ts`，R5/C4 的设置项）、
 * 跟着内容长高、划选预填后的焦点、发送 / 停止按钮、图片的进与出。错误与「另一个会话
 * 还在回答」的提示归各自的视图。
 *
 * 图片（三期 R5-A/A3）三条进路：粘贴（剪贴板里有图就收图，纯文字的粘贴照旧交给输入框）、
 * 拖进来、「+」选。拖入分两种：应用里（Tauri）系统拖放只给文件路径，经后端读成 base64；
 * 不在应用里跑（浏览器 / 护栏用例）是 HTML5 的 drop，直接给文件。缩略 chips 可以逐张移除。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { addImages, chat, fileSources, pathSources, removeImage, send, stop } from "../../ai/store";
import {
  dataUrlOf,
  imageFilesOf,
  imagePathsOf,
  isImageFile,
  MAX_IMAGES,
} from "../../ai/imageInput";
import { sendKey } from "../../sendKey";
import AppIcon from "../common/AppIcon.vue";

const props = withDefaults(
  defineProps<{
    /** 放在哪个视图里：右栏面板（紧凑）或主区聊天视图（宽、居中）。 */
    variant?: "panel" | "view";
    /** 占位符的主句（工作台 / 就这篇文献），按键提示自动拼在后面。 */
    placeholder?: string;
  }>(),
  { variant: "panel", placeholder: "输入…" },
);

const emit = defineEmits<{
  /** 读者发了一轮：视图把消息流贴到底部（各自管自己的滚动容器）。 */
  submitted: [];
}>();

const inputEl = ref<HTMLTextAreaElement | null>(null);
const formEl = ref<HTMLFormElement | null>(null);
const fileEl = ref<HTMLInputElement | null>(null);

/** 有东西可发：写了字，或者带了图（只发图片不写字也算一条消息）。 */
const hasContent = computed(() => chat.draft.trim() !== "" || chat.images.length > 0);

const canSend = computed(
  () => !chat.sending && chat.turnSessionId === null && !chat.loadingHistory && hasContent.value,
);

/** 正在读历史时不动图片（输入框的内容属于正在看的那个会话）。 */
const imagesLocked = computed(() => chat.loadingHistory);

function submit() {
  if (!canSend.value) {
    return;
  }
  emit("submitted");
  void send();
}

/** 这一下按键是不是「发送」。输入法组字中的回车是「上屏」，永远不算；别的键也不算。 */
function isSendKey(event: KeyboardEvent): boolean {
  if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) {
    return false;
  }
  return sendKey.mode === "enter" ? !event.shiftKey : event.shiftKey;
}

/** 回车 / Shift+回车谁是发送，读设置（sendKey.mode，设置页改了立刻生效）；组字中的回车是「上屏」。 */
function onKeydown(event: KeyboardEvent) {
  if (isSendKey(event)) {
    event.preventDefault();
    submit();
  }
}

/** 输入框跟着内容长高（右栏最多约 6 行，聊天视图宽一些、行数可以更多）。 */
function autoGrow() {
  const el = inputEl.value;
  if (!el) {
    return;
  }
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, props.variant === "view" ? 200 : 140)}px`;
}

// 划选「解释 / 提问」预填之后，把焦点和光标交给输入框（两个视图共用同一个状态）。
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

// ---------- 图片（三期 R5-A/A3） ----------

/** 拖着东西悬在输入框上（两种拖放都会点亮它）。 */
const dragging = ref(false);

/** 剪贴板里有图就收图；纯文字的粘贴不管，交给输入框。 */
function onPaste(event: ClipboardEvent) {
  const files = imageFilesOf(event.clipboardData);
  if (files.length === 0) {
    return;
  }
  event.preventDefault();
  void addImages(fileSources(files));
}

function pickImages() {
  fileEl.value?.click();
}

function onPicked(event: Event) {
  const input = event.target as HTMLInputElement | null;
  const files = Array.from(input?.files ?? []);
  // 清掉选择：同一张图连选两次也要能触发 change。
  if (input) {
    input.value = "";
  }
  acceptFiles(files);
}

function acceptFiles(files: File[]) {
  if (files.length === 0) {
    return;
  }
  const images = files.filter(isImageFile);
  if (images.length === 0) {
    chat.error = "对话里只能加图片（PNG / JPEG / WebP / GIF）；文献请从首页或文献列表导入。";
    return;
  }
  void addImages(fileSources(images));
}

function acceptPaths(paths: string[]) {
  const images = imagePathsOf(paths);
  if (images.length === 0) {
    chat.error = "对话里只能加图片；文献请拖到文献列表里导入。";
    return;
  }
  void addImages(pathSources(images));
}

// HTML5 的拖放（不在应用里跑的时候：浏览器调试、溢出护栏）。应用里系统级的文件拖放走下面的
// Tauri 事件；目录树里拖文献行经过这里时 dataTransfer 里没有文件，什么都不发生。
function onHtmlDragOver() {
  dragging.value = true;
}

function onHtmlDragLeave() {
  dragging.value = false;
}

function onHtmlDrop(event: DragEvent) {
  dragging.value = false;
  acceptFiles(Array.from(event.dataTransfer?.files ?? []));
}

/** Tauri 报的落点在不在输入框上。它说是物理像素，macOS 上口径不一，两种都试。 */
function overComposer(position: { x: number; y: number }): boolean {
  const el = formEl.value;
  if (!el) {
    return false;
  }
  const rect = el.getBoundingClientRect();
  const inside = (x: number, y: number) =>
    x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  const ratio = window.devicePixelRatio || 1;
  return inside(position.x, position.y) || inside(position.x / ratio, position.y / ratio);
}

let unlistenDrop: (() => void) | null = null;
let dropListenerGone = false;

onMounted(async () => {
  // 系统级的文件拖放（应用里）：不在应用里跑时拿不到，静默跳过。
  try {
    const { getCurrentWebview } = await import("@tauri-apps/api/webview");
    const unlisten = await getCurrentWebview().onDragDropEvent((event) => {
      const payload = event.payload;
      if (payload.type === "enter" || payload.type === "over") {
        dragging.value = overComposer(payload.position);
      } else if (payload.type === "leave") {
        dragging.value = false;
      } else if (payload.type === "drop") {
        const over = overComposer(payload.position);
        dragging.value = false;
        if (over) {
          acceptPaths(payload.paths);
        }
      }
    });
    if (dropListenerGone) {
      unlisten();
    } else {
      unlistenDrop = unlisten;
    }
  } catch {
    // 非 Tauri 环境（单测、浏览器调试）：没有系统拖放。
  }
});

onBeforeUnmount(() => {
  // 监听是异步装上的：组件已经卸载才装好，就当场拆掉。
  dropListenerGone = true;
  unlistenDrop?.();
  unlistenDrop = null;
});

/** 占位提示里的按键说明：和设置页「发送键」那两档的说法一致（去掉括号，免得套两层）。 */
const keyHint = computed(() =>
  sendKey.mode === "enter" ? "回车发送，Shift+回车换行" : "Shift+回车发送，回车换行",
);

const placeholderText = computed(() => `${props.placeholder}（${keyHint.value}）`);
</script>

<template>
  <form
    ref="formEl"
    class="chat-composer"
    :class="{ 'drag-over': dragging }"
    data-testid="chat-form"
    @submit.prevent="submit"
    @dragover.prevent="onHtmlDragOver"
    @dragleave="onHtmlDragLeave"
    @drop.prevent="onHtmlDrop"
  >
    <!-- 等着发出去的图片（三期 R5-A/A3）：缩略 chips，逐张可移除。 -->
    <div v-if="chat.images.length > 0" class="image-chips" data-testid="chat-images">
      <span
        v-for="(image, index) in chat.images"
        :key="index"
        class="image-chip"
        data-testid="chat-image-chip"
        :title="`第 ${index + 1} 张（共 ${chat.images.length} 张）`"
      >
        <img :src="dataUrlOf(image)" alt="" />
        <button
          type="button"
          class="chip-x"
          data-testid="chat-image-remove"
          :aria-label="`移除第 ${index + 1} 张图片`"
          @click="removeImage(index)"
        >
          <AppIcon name="x" :size="10" />
        </button>
      </span>
    </div>
    <textarea
      ref="inputEl"
      v-model="chat.draft"
      class="chat-input"
      :class="{ wide: variant === 'view' }"
      rows="2"
      data-testid="chat-input"
      :placeholder="chat.images.length > 0 ? '配一句话，或直接发送' : placeholderText"
      @keydown="onKeydown"
      @input="autoGrow"
      @paste="onPaste"
    ></textarea>
    <div class="composer-actions">
      <button
        type="button"
        class="icon-btn attach-button"
        data-testid="chat-attach"
        :title="`添加图片（也可以直接粘贴或拖进来，一次最多 ${MAX_IMAGES} 张）`"
        aria-label="添加图片"
        :disabled="imagesLocked"
        @click="pickImages"
      >
        <AppIcon name="plus" :size="14" />
      </button>
      <div class="composer-send">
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
          :class="{ wide: variant === 'view' }"
          :disabled="!canSend"
          data-testid="chat-send"
          title="发送"
          aria-label="发送"
        >
          <AppIcon name="send" />
        </button>
      </div>
    </div>
    <input
      ref="fileEl"
      type="file"
      class="visually-hidden"
      accept="image/png,image/jpeg,image/webp,image/gif"
      multiple
      tabindex="-1"
      data-testid="chat-image-input"
      @change="onPicked"
    />
  </form>
</template>

<style scoped>
.chat-composer {
  display: flex;
  flex-direction: column;
  gap: 6px;
  position: relative;
}

/* 拖着东西悬在输入框上：描一圈边，告诉读者松手就加进来。 */
.chat-composer.drag-over {
  outline: 1px dashed var(--fg-2);
  outline-offset: 3px;
}

.image-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.image-chip {
  position: relative;
  display: inline-flex;
  width: 64px;
  height: 48px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background-color: var(--surface);
  overflow: hidden;
  flex: none;
}

.image-chip img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.chip-x {
  position: absolute;
  top: 2px;
  right: 2px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background-color: color-mix(in srgb, var(--fg) 75%, transparent);
  color: var(--bg);
  cursor: pointer;
}

.chip-x:hover {
  background-color: var(--danger);
  color: #fff;
}

.chat-input {
  resize: none;
  min-height: 52px;
  max-height: 200px;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  /* 输入框铺浮起一档的 surface（v0.4 R1/T1：它坐在面板色上，不再铺画布色）。 */
  background-color: var(--surface);
  color: var(--fg);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.5;
}

/* 聊天视图里的输入框：宽版（行高更高、占位提示一样）。 */
.chat-input.wide {
  min-height: 64px;
  font-size: 13.5px;
}

.chat-input:focus {
  outline: none;
  border-color: var(--fg);
}

.composer-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.composer-send {
  display: flex;
  align-items: center;
  margin-left: auto;
}

/* 「+」用的是全局的 .icon-btn（悬停、禁用的样子都在那边）。 */

/* 选图用的文件框：留在表单里、看不见也点不着，位置和大小都收在表单左上角（不出框）。 */
.visually-hidden {
  position: absolute;
  top: 0;
  left: 0;
  width: 1px;
  height: 1px;
  padding: 0;
  border: 0;
  opacity: 0;
  overflow: hidden;
  pointer-events: none;
}

/* 「回答中」的「停止」：占着发送按钮的位置。 */
.stop-button {
  min-width: 52px;
}

.send-button:not(:disabled) {
  color: var(--fg);
}

/* 聊天视图的发送钮按原型的 send-btn 样式（accent 底色）。 */
.send-button.wide:not(:disabled) {
  background: var(--accent);
  color: var(--accent-on);
  border: none;
}

.send-button.wide:not(:disabled):hover {
  background: var(--accent-hover);
}
</style>
