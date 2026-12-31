<script setup lang="ts">
/**
 * 首页（三期 R4/T3，原型 index.html）：应用默认落地页——没有打开文献、也没有选目录时
 * 主区显示这里。大输入框 + 「+ 附件」+ 发送。
 *
 * 带附件发送：模型起目录名（≤10 字）→ 可编辑确认框（取消则整单取消）→ 建目录 →
 * 文件导入该目录（复用现有导入管线与查重）→ 建目录级会话并发送 → 进聊天视图
 * （R5-A/A1：对话在聊天视图里继续，导入结果那句话在视图顶部显示一次）。
 * 不带附件发送：直接开软件级头脑风暴会话，同样进聊天视图。
 */
import { computed, onMounted, ref } from "vue";
import { createCollection, suggestCollectionName } from "../../api/collections";
import { filterPdfPaths, importPdfs, pickPdfFiles, type ImportOutcome } from "../../api/library";
import {
  chat,
  createSession,
  deleteSession,
  openConversation,
  renameSession,
  selectSession,
  sendFromHome,
} from "../../ai/store";
import AppIcon from "../common/AppIcon.vue";
import SessionHistoryList from "../ai/SessionHistoryList.vue";
import { fileDrag } from "../../fileDrop";

const emit = defineEmits<{
  /**
   * 发送成功（R5-A/A1）：App 把中间区切到聊天视图，对话在那里继续。notice 是带附件
   * 流程的一句话（目录建好了、导入了几篇、重复跳过几篇），不带附件时是空串——聊天
   * 视图顶部显示一次。
   */
  sent: [notice: string];
}>();

/** 输入框里的研究意图。 */
const prompt = ref("");

// 历史会话区的数据（v0.4 R1/T5）：右栏面板没挂载（收起 / 不在工具箱）时也要有。
// openConversation(null) 只刷工作台会话列表，不挑开任何一个（中间区还停在首页）。
onMounted(() => {
  void openConversation(null);
});

/** 已选的附件（绝对路径）；chips 显示文件名、可移除。 */
const attachments = ref<string[]>([]);

const addingAttachment = ref(false);

/** 目录名确认框（null = 关着）：value 是输入框里的名字。 */
const nameConfirm = ref<null | { value: string }>(null);

/** 提示条（成功 / 失败的一句话，空串不显示）。 */
const status = ref("");

const busy = ref(false);

const scopeLabel = computed(() =>
  attachments.value.length > 0 ? "目录级 · 本目录" : "软件级 · 全部文献",
);

/** 系统文件拖到首页上（v0.4.7）：高亮并提示「松开导入」。 */
const dropping = computed(() => fileDrag.active && fileDrag.zone === "home");

function fileName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

async function addAttachment() {
  if (addingAttachment.value) {
    return;
  }
  addingAttachment.value = true;
  try {
    const picked = await pickPdfFiles();
    for (const path of filterPdfPaths(picked ?? [])) {
      if (!attachments.value.includes(path)) {
        attachments.value.push(path);
      }
    }
  } catch {
    // 文件选择器打不开（浏览器调试）：安静地算了。
  } finally {
    addingAttachment.value = false;
  }
}

function removeAttachment(path: string) {
  attachments.value = attachments.value.filter((item) => item !== path);
}

/**
 * 首页拖入文件（v0.4.7）：复用「+ 附件」的起名 / 建目录 / 导入流程——副标题说的
 * 「直接丢几篇文献进来」由这里兑现。非 PDF 只提示不进入流程；一个 PDF 都没有时留在首页。
 */
async function ingestDroppedFiles(paths: string[]) {
  if (busy.value) {
    return;
  }
  const pdfs = filterPdfPaths(paths);
  const rejected = paths.filter((path) => !path.toLowerCase().endsWith(".pdf")).map(fileName);
  if (paths.length > 0 && pdfs.length === 0) {
    status.value = `没有可导入的 PDF：${rejected.join("、")}`;
    return;
  }
  for (const path of pdfs) {
    if (!attachments.value.includes(path)) {
      attachments.value.push(path);
    }
  }
  if (rejected.length > 0) {
    status.value = `已忽略 ${rejected.length} 个非 PDF 文件：${rejected.join("、")}`;
  } else {
    status.value = "";
  }
  await beginDirectoryFlow(prompt.value.trim());
}

defineExpose({ ingestDroppedFiles });

function describeImports(outcomes: ImportOutcome[]): string {
  const added = outcomes.filter((o) => o.status === "added").length;
  const duplicates = outcomes.filter((o) => o.status === "duplicate").length;
  const failed = outcomes.filter((o) => o.status === "failed").length;
  const parts: string[] = [];
  if (added > 0) {
    parts.push(`导入 ${added} 篇`);
  }
  if (duplicates > 0) {
    parts.push(`重复跳过 ${duplicates} 篇`);
  }
  if (failed > 0) {
    parts.push(`失败 ${failed} 篇`);
  }
  return parts.join("，");
}

/** 发送：带附件先走目录名确认框，不带附件直接头脑风暴。 */
async function submit() {
  if (busy.value || nameConfirm.value !== null) {
    return;
  }
  const text = prompt.value.trim();
  if (text === "" && attachments.value.length === 0) {
    return;
  }
  status.value = "";
  if (attachments.value.length > 0) {
    await beginDirectoryFlow(text);
    return;
  }
  await brainstorm(text);
}

/** 不带附件：软件级头脑风暴会话；发送后进聊天视图（对话在那里继续）。 */
async function brainstorm(text: string) {
  busy.value = true;
  try {
    const sessionId = await sendFromHome({ text, scope: "software" });
    if (sessionId === null) {
      status.value = chat.error;
      return;
    }
    prompt.value = "";
    status.value = "";
    emit("sent", "");
  } finally {
    busy.value = false;
  }
}

/** 带附件：模型起名 → 可编辑确认（取消整单取消）→ 建目录 → 导入 → 目录级会话。 */
async function beginDirectoryFlow(text: string) {
  busy.value = true;
  try {
    let suggested = "新建目录";
    if (text !== "") {
      try {
        suggested = await suggestCollectionName(text);
      } catch {
        // 起名调用失败：用兜底名，流程不拦。
      }
    }
    nameConfirm.value = { value: suggested };
  } finally {
    busy.value = false;
  }
}

function cancelNameConfirm() {
  // 取消 = 整单取消：输入与附件都留在原地。
  nameConfirm.value = null;
}

async function confirmNameConfirm() {
  const confirm = nameConfirm.value;
  if (confirm === null || busy.value) {
    return;
  }
  const name = confirm.value.trim() || "新建目录";
  const text = prompt.value.trim();
  const paths = [...attachments.value];
  busy.value = true;
  try {
    const collection = await createCollection(null, name);
    const outcomes = await importPdfs(paths, collection.id);
    const sessionId = await sendFromHome({
      text,
      scope: "directory",
      collectionId: collection.id,
    });
    if (sessionId === null) {
      status.value = `目录「${name}」已建，但会话没起来：${chat.error}`;
      nameConfirm.value = null;
      return;
    }
    nameConfirm.value = null;
    prompt.value = "";
    attachments.value = [];
    const message = `目录「${name}」已建，${describeImports(outcomes)}；${
      text !== "" ? "提问已发给科研助手" : "已为这个目录新建会话"
    }`;
    status.value = "";
    emit("sent", message);
  } catch (error) {
    status.value = `发送失败：${error instanceof Error ? error.message : String(error)}`;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="home-stage" :class="{ 'file-drop-active': dropping }" data-testid="home-view">
    <div class="home-inner">
      <h1 class="home-title">一起科研吧！</h1>
      <p class="home-sub">描述你想做的事，或直接丢几篇文献进来</p>

      <form class="composer" data-testid="home-composer" @submit.prevent="submit">
        <div v-if="attachments.length > 0" class="composer-chips" data-testid="attach-chips">
          <span v-for="path in attachments" :key="path" class="chip-file">
            <AppIcon name="file" :size="12" />
            <span class="chip-name" :title="fileName(path)">{{ fileName(path) }}</span>
            <button
              type="button"
              class="chip-x"
              :data-testid="`chip-x-${fileName(path)}`"
              aria-label="移除附件"
              @click="removeAttachment(path)"
            >
              <AppIcon name="x" :size="12" />
            </button>
          </span>
        </div>
        <textarea
          v-model="prompt"
          class="home-input"
          data-testid="home-input"
          placeholder="例如：帮我梳理知识图谱补全的最新方法…"
          aria-label="描述你想做的事"
        ></textarea>
        <div class="composer-foot">
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            data-testid="home-attach"
            :disabled="addingAttachment"
            @click="addAttachment"
          >
            <AppIcon name="plus" :size="12" />
            附件
          </button>
          <span class="scope-chip-static" data-testid="home-scope">{{ scopeLabel }}</span>
          <button
            type="submit"
            class="send-btn"
            data-testid="home-send"
            :disabled="busy"
            :aria-label="busy ? '处理中' : '发送'"
            :title="busy ? '处理中…' : '发送'"
          >
            <AppIcon name="send" />
          </button>
        </div>
      </form>

      <p v-if="status !== ''" class="status-chip home-status" data-testid="home-status">
        {{ status }}
      </p>

      <!-- 历史会话区（v0.4 R1/T5）：输入框下方，与右栏 AI 助手同数据同交互——今天/昨天/更早
           分组、作用域徽标、相对时间、悬停重命名/删除；点一条只在右栏加载（R6-A/E1 的语义，
           中间区不动）；限高内滚。 -->
      <section class="home-hist" data-testid="home-history">
        <p class="home-hist-title">历史会话</p>
        <div class="home-hist-body">
          <SessionHistoryList
            :sessions="chat.sessions"
            :current-id="chat.session?.id ?? null"
            empty-text="还没有会话；发一句话或丢几篇文献进来就会新建。"
            @select="selectSession"
            @rename="renameSession"
            @delete="(session) => deleteSession(session.id)"
            @new="createSession()"
          />
        </div>
      </section>

      <!-- 目录名确认框（带附件发送时弹，取消则整单取消） -->
      <div
        v-if="nameConfirm !== null"
        class="name-confirm"
        data-testid="home-name-confirm"
        role="dialog"
        aria-label="确认目录名"
      >
        <label for="home-dir-name">目录名（由你的描述生成，可改）</label>
        <input
          id="home-dir-name"
          v-model="nameConfirm.value"
          type="text"
          data-testid="home-dir-name"
        />
        <div class="pop-actions">
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            data-testid="home-dir-cancel"
            @click="cancelNameConfirm"
          >
            取消
          </button>
          <button
            type="button"
            class="btn btn-primary btn-sm"
            data-testid="home-dir-ok"
            :disabled="busy"
            @click="confirmNameConfirm"
          >
            确定
          </button>
        </div>
      </div>
    </div>
    <div v-if="dropping" class="home-drop-overlay" data-testid="home-drop-overlay">
      <p>松开导入 PDF 到新目录</p>
    </div>
  </section>
</template>

<style scoped>
/* 原型 index.html 的首页样式。 */
.home-stage {
  /* 铺满中间区，盖在阅读器上面（开着文献时阅读器只是被盖住、不卸载，见 App）：与设置页 /
     聊天视图同一待遇。做成 flex 子项时，被盖住的阅读器（visibility: hidden，照旧占位）会和
     首页分这一栏的高度，首页只剩标题那一截、其余是栏底（v0.4.5 验收第 10 条：从文章页点
     「一起科研吧」只剩标题，其余全白）。 */
  position: absolute;
  inset: 0;
  z-index: 2;
  overflow-y: auto;
  padding: 36px 44px 48px;
  background-color: var(--bg);
}

.home-stage.file-drop-active {
  outline: 2px dashed var(--border-strong);
  outline-offset: -6px;
}

.home-drop-overlay {
  position: absolute;
  inset: 0;
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in srgb, var(--bg) 78%, transparent);
  pointer-events: none;
}

.home-drop-overlay p {
  margin: 0;
  padding: 18px 28px;
  border: 1px dashed var(--border-strong);
  background: var(--panel-bg);
  font-size: 15px;
  color: var(--fg);
}

.home-inner {
  max-width: 720px;
  margin: 0 auto;
}

.home-title {
  font-family: var(--font-mono);
  font-size: 42px;
  font-weight: 300;
  line-height: 1.3;
  color: var(--fg);
}

.home-sub {
  margin-top: 10px;
  font-size: 14px;
  color: var(--fg-2);
}

.composer {
  margin-top: 26px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  border: 1px solid var(--border-strong);
  background: var(--surface);
  padding: 14px;
}

.composer:focus-within {
  border-color: var(--border-strong);
  box-shadow: var(--focus-ring);
  outline: none;
}

.composer-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.chip-file {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border: 1px solid var(--border-strong);
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--fg);
  max-width: 100%;
}

.chip-name {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.chip-x {
  display: inline-flex;
  background: none;
  border: none;
  cursor: pointer;
  color: var(--muted);
  padding: 0;
}

.chip-x:hover {
  color: var(--fg);
}

.home-input {
  width: 100%;
  background: transparent;
  border: none;
  padding: 0;
  color: var(--fg);
  font-family: var(--font-body);
  font-size: 14px;
  line-height: 1.7;
  min-height: 84px;
  resize: none;
}

.home-input::placeholder {
  color: var(--meta);
}

.home-input:focus {
  outline: none;
  box-shadow: none;
  border: none;
}

.composer-foot {
  display: flex;
  align-items: center;
  gap: 10px;
}

/* 首页的作用域是流程决定的（有附件=目录级，没附件=软件级），只展示不可点。 */
.scope-chip-static {
  margin-left: auto;
  padding: 4px 10px;
  border: 1px solid var(--border-strong);
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.04em;
  color: var(--fg);
  white-space: nowrap;
}

.send-btn {
  width: 34px;
  height: 34px;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--accent);
  color: var(--accent-on);
  border: none;
  cursor: pointer;
}

.send-btn:hover {
  background: var(--accent-hover);
}

.send-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.home-status {
  margin-top: 12px;
}

/* 历史会话区（v0.4 R1/T5）：输入框下面一块，限高内滚——会话再多不把首页撑长。 */
.home-hist {
  margin-top: 18px;
  width: 100%;
  max-width: 640px;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  padding: 8px 10px;
}

.home-hist-title {
  margin: 0 0 6px;
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.08em;
  color: var(--muted);
}

.home-hist-body {
  max-height: 240px;
  overflow-y: auto;
}

/* 目录名确认框：贴在 composer 下面的浮层。 */
.name-confirm {
  margin-top: 14px;
  padding: 12px;
  border: 1px solid var(--border-strong);
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.name-confirm label {
  font-size: 11px;
  color: var(--muted);
}

.pop-actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
}
</style>
