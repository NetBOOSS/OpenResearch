<script setup lang="ts">
/**
 * 独立设置页（三期 R1/T4，owner 意见 10）：主区域整页切换，不再是弹窗。
 * 分区：模型服务（供应商列表，R2/T2 按 CC-switch 的路子重做：点预设、填 Key、「当前使用」单选）、
 * 更新（R2/T3：版本号与「检查更新」）、页面缓存。
 * 二期 C5 的 Claude CLI 与 E7 的外部 Agent 两块在 R2/T1 随后端一起退役。
 * 右栏工具箱的齿轮与左下角的设置按钮都打开这一页。
 *
 * 这一页铺满中间区（绝对定位盖在上面）。阅读中打开时底下的阅读器不卸载、只是被盖住：
 * 从设置页回来还在读到的那一处，PDF 不重载、译文面板不收。
 */
import ProviderSettingsPanel from "./ProviderSettingsPanel.vue";
import PageCacheSettings from "./PageCacheSettings.vue";
import UpdateSettings from "./UpdateSettings.vue";

const emit = defineEmits<{
  /** 配置增删改或切换了「当前使用」的配置（App 据此让工具箱的模型状态重读） */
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
        <p class="section-hint">
          可以添加多个供应商，各存一份 Key；科研助手、翻译和备用通道都用「当前使用」的那一份。Key
          只保存在本机。
        </p>
        <ProviderSettingsPanel @changed="emit('changed')" />
      </section>

      <section class="settings-section" data-testid="settings-section-update">
        <h3 class="section-title">更新</h3>
        <p class="section-hint">
          启动后在后台静默检查；发现新版本时右下角会提示，点了「下载并安装」才会下载。
        </p>
        <UpdateSettings />
      </section>

      <section class="settings-section" data-testid="settings-section-cache">
        <h3 class="section-title">页面缓存</h3>
        <p class="section-hint">检索要用页文本：闲时在后台把没打开过的文献补齐。</p>
        <PageCacheSettings />
      </section>
    </div>
  </div>
</template>

<style scoped>
.settings-page {
  /* 铺满中间区，盖在阅读器上面（阅读器被盖住时不卸载，见 App） */
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--bg);
}

.settings-header {
  background-color: transparent;
  border-bottom: 1px solid var(--border);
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
  background-color: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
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
  color: var(--fg-2);
}
</style>
