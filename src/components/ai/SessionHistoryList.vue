<script setup lang="ts">
/**
 * 历史会话列表（三期 R5-A/A1 从 AiPanel 抽出来共用）：今天 / 昨天 / 更早分组，行上
 * 悬停出「重命名 / 删除」，底部「+ 新会话」。右栏 AI 面板与聊天视图头部的会话菜单
 * 各自包一层外壳，这里只管列表本身。点哪一条由外层决定去哪（右栏里切面板会话，
 * 聊天视图里在视图内切换）。
 */
import { computed, ref } from "vue";
import type { ChatSession } from "../../api/chat";
import { chat } from "../../ai/store";
import { daysAgoOf, relativeSessionTime } from "../../ai/sessionTime";
import AppIcon from "../common/AppIcon.vue";

const props = withDefaults(
  defineProps<{
    sessions: ChatSession[];
    /** 高亮哪一条（正在看的会话）；null 不高亮。 */
    currentId?: number | null;
    /** 一条都没有时的提示文案（右栏按上下文说，聊天视图用默认句）。 */
    emptyText?: string;
  }>(),
  { currentId: null, emptyText: "还没有会话。发第一条消息时就会新建一个。" },
);

const emit = defineEmits<{
  select: [sessionId: number];
  rename: [sessionId: number, title: string];
  delete: [session: ChatSession];
  new: [];
}>();

/** 会话列表按 今天 / 昨天 / 更早 分组（三期 R4/T4，原型 01 页的历史会话形态）。 */
const groups = computed(() => {
  const grouped: Array<{ label: string; items: ChatSession[] }> = [
    { label: "今天", items: [] },
    { label: "昨天", items: [] },
    { label: "更早", items: [] },
  ];
  for (const item of props.sessions) {
    const days = daysAgoOf(item.updatedAt);
    const index = days <= 0 ? 0 : days === 1 ? 1 : 2;
    grouped[index].items.push(item);
  }
  return grouped.filter((group) => group.items.length > 0);
});

/** 作用域徽标的短名与淡底色档（v0.4 R1/T4，原型 page-3 的 s-doc / s-dir / s-app）。 */
function scopeBadgeOf(item: ChatSession): string {
  if (item.scope === "directory") {
    return "目录级";
  }
  return item.scope === "document" ? "文档级" : "软件级";
}

function scopeTintOf(item: ChatSession): string {
  if (item.scope === "directory") {
    return "tint-dir";
  }
  return item.scope === "document" ? "tint-doc" : "tint-app";
}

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
  emit("rename", item.id, renameDraft.value);
}
</script>

<template>
  <div class="session-history" data-testid="session-history">
    <template v-for="group in groups" :key="group.label">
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
              :aria-current="item.id === currentId ? 'true' : undefined"
              :title="item.title"
              @click="emit('select', item.id)"
            >
              <span class="session-name">{{ item.title }}</span>
              <span class="session-tag" :class="scopeTintOf(item)">{{ scopeBadgeOf(item) }}</span>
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
                @click="emit('delete', item)"
              >
                <AppIcon name="trash" :size="12" />
              </button>
            </span>
          </template>
        </li>
      </ul>
    </template>
    <p v-if="sessions.length === 0" class="session-empty" data-testid="session-empty">
      {{ emptyText }}
    </p>
    <button
      type="button"
      class="btn btn-ghost btn-sm hist-new"
      data-testid="session-new"
      @click="emit('new')"
    >
      + 新会话
    </button>
  </div>
</template>

<style scoped>
.session-history {
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.hist-glabel {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--meta);
  padding: 6px 6px 2px;
}

.session-list {
  margin: 0;
  padding: 0;
  overflow: visible;
  list-style: none;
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
  color: var(--fg-2);
  text-align: left;
  cursor: pointer;
}

.session-select:hover .session-name,
.hist-row:focus-within .session-name {
  color: var(--fg);
}

.session-name {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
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

.session-empty {
  margin: 2px 0 0;
  color: var(--fg-2);
  font-size: 12px;
  line-height: 1.5;
}
</style>
