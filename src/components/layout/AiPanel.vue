<script setup lang="ts">
// 右栏：AI 助手。M4 起提供模型服务设置入口并显示当前使用中的模型；
// 翻译 / 对话功能在 M5 实现。open 为 false 时收起为一条窄竖栏，点击可再展开。
import { onMounted, ref } from "vue";
import { type ModelProvider, listModelProviders } from "../../api/providers";
import ProviderSettingsDialog from "../settings/ProviderSettingsDialog.vue";

const props = defineProps<{
  /** AI 栏是否展开 */
  open: boolean;
}>();

const emit = defineEmits<{
  /** v-model:open 双向绑定 */
  "update:open": [value: boolean];
}>();

function toggle() {
  emit("update:open", !props.open);
}

/** 当前使用中的模型配置（null = 还没有启用任何配置） */
const activeProvider = ref<ModelProvider | null>(null);

onMounted(loadActive);

/** 读取使用中的配置；拿不到（如开发服务器里没有 Tauri IPC）就当作未配置。 */
async function loadActive() {
  try {
    const providers = await listModelProviders();
    activeProvider.value = providers.find((p) => p.isActive) ?? null;
  } catch {
    activeProvider.value = null;
  }
}

/** 设置对话框开关 */
const settingsOpen = ref(false);
</script>

<template>
  <aside
    v-if="props.open"
    class="ai-panel"
    data-testid="ai-panel"
    :style="{ width: '340px', flex: '0 0 340px' }"
  >
    <header class="pane-header">
      <h2>AI 助手</h2>
      <div class="header-actions">
        <button
          type="button"
          class="pane-toggle"
          data-testid="provider-settings-open"
          title="模型服务设置"
          aria-label="模型服务设置"
          @click="settingsOpen = true"
        >
          &#9881;
        </button>
        <button
          type="button"
          class="pane-toggle"
          data-testid="ai-panel-collapse"
          title="收起 AI 栏"
          aria-label="收起 AI 栏"
          @click="toggle"
        >
          »
        </button>
      </div>
    </header>
    <div class="pane-body">
      <div class="model-status" data-testid="active-provider">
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
            @click="settingsOpen = true"
          >
            去配置
          </button>
        </template>
      </div>
      <p class="placeholder-hint">翻译 / 对话功能将在后续版本提供</p>
    </div>
  </aside>

  <div
    v-else
    class="ai-rail"
    data-testid="ai-panel-rail"
    :style="{ width: '36px', flex: '0 0 36px' }"
  >
    <button
      type="button"
      class="pane-toggle"
      data-testid="ai-panel-expand"
      title="展开 AI 栏"
      aria-label="展开 AI 栏"
      @click="toggle"
    >
      «
    </button>
  </div>

  <ProviderSettingsDialog
    :open="settingsOpen"
    @close="settingsOpen = false"
    @changed="loadActive"
  />
</template>

<style scoped>
.ai-panel {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--color-surface);
  border-left: 1px solid var(--color-border);
}

.ai-rail {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 8px;
  background-color: var(--color-surface);
  border-left: 1px solid var(--color-border);
}

.header-actions {
  display: flex;
  align-items: center;
}

.model-status {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  margin-bottom: 10px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
}

.status-label {
  font-size: 12px;
  color: var(--color-text-secondary);
}

.status-name {
  font-size: 13px;
  font-weight: 600;
  word-break: break-all;
}

.status-model {
  font-size: 12px;
  color: var(--color-text-secondary);
  word-break: break-all;
}

.link-button {
  align-self: flex-start;
  border: none;
  background: transparent;
  padding: 0;
  font-size: 12px;
  font-family: inherit;
  color: var(--color-accent);
  cursor: pointer;
}
</style>
