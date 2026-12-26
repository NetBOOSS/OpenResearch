<script setup lang="ts">
/**
 * 独立设置页（三期 R1/T4，owner 意见 10）：主区域整页切换，不再是弹窗。
 * 现有各设置区块分区搬进来：模型服务（原对话框的列表+表单）、Claude CLI、
 * 页面缓存、外部 Agent——区块内容原样保留（服务商与外部 Agent 由 R2 统一重做）。
 * 右栏工具箱的齿轮与左下角的设置按钮都打开这一页。
 */
import ProviderSettingsPanel from "./ProviderSettingsPanel.vue";
import ClaudeCliSettings from "./ClaudeCliSettings.vue";
import PageCacheSettings from "./PageCacheSettings.vue";
import ExternalAgentSettings from "./ExternalAgentSettings.vue";

const emit = defineEmits<{
  /** 配置增删改或切换了使用中的配置（App 据此让工具箱的模型状态重读） */
  changed: [];
  /** 返回文献库 */
  close: [];
}>();
</script>

<template>
  <div class="settings-page" data-testid="settings-page">
    <header class="pane-header settings-header">
      <h2>设置</h2>
      <button
        type="button"
        class="pane-toggle"
        data-testid="settings-page-close"
        title="返回文献库"
        aria-label="返回文献库"
        @click="emit('close')"
      >
        ✕
      </button>
    </header>

    <div class="settings-body">
      <section class="settings-section" data-testid="settings-section-providers">
        <h3 class="section-title">模型服务</h3>
        <p class="section-hint">对话与翻译都走使用中的这份配置；调用模型的 Key 只保存在本机。</p>
        <ProviderSettingsPanel @changed="emit('changed')" />
      </section>

      <section class="settings-section" data-testid="settings-section-claude">
        <h3 class="section-title">Claude CLI</h3>
        <p class="section-hint">可选：外接的 Claude Code 命令行可以作为回答后端之一。</p>
        <ClaudeCliSettings />
      </section>

      <section class="settings-section" data-testid="settings-section-cache">
        <h3 class="section-title">页面缓存</h3>
        <p class="section-hint">检索要用页文本：闲时在后台把没打开过的文献补齐。</p>
        <PageCacheSettings />
      </section>

      <section class="settings-section" data-testid="settings-section-external">
        <h3 class="section-title">外部 Agent</h3>
        <p class="section-hint">终端里的 claude / codex 可以经工具桥只读接入文献库。</p>
        <ExternalAgentSettings />
      </section>
    </div>
  </div>
</template>

<style scoped>
.settings-page {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  background-color: var(--color-bg);
}

.settings-header {
  background-color: var(--color-surface);
}

.settings-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 16px 20px 24px;
  display: flex;
  flex-direction: column;
  gap: 20px;
  max-width: 860px;
}

.settings-section {
  background-color: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.section-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}

.section-hint {
  margin: 0;
  font-size: 12px;
  color: var(--color-text-secondary);
}
</style>
