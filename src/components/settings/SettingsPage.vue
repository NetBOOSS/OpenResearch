<script setup lang="ts">
/**
 * 独立设置页（三期 R1/T4；三期 R4/T8 按原型 06 页重排；R5/C4 加外观与对话两节）：
 * 主区域整页视图，不再是弹窗。分区：外观（主题三选）、对话（发送键、新会话权限）、模型服务
 * （供应商列表 + 添加 / 编辑弹窗）、页面缓存、软件更新、项目仓库。二期 C5 的 Claude CLI 与
 * E7 的外部 Agent 两块在 R2/T1 随后端一起退役。左下角的设置按钮打开这一页
 * （工具箱标签条上的齿轮按 owner 意见 13 删掉了）。
 *
 * 这一页铺满中间区（绝对定位盖在上面）。阅读中打开时底下的阅读器不卸载、只是被盖住：
 * 从设置页回来还在读到的那一处，PDF 不重载、译文面板不收。
 */
import ThemeSettings from "./ThemeSettings.vue";
import SendKeySettings from "./SendKeySettings.vue";
import PermissionDefaultSettings from "./PermissionDefaultSettings.vue";
import ProviderSettingsPanel from "./ProviderSettingsPanel.vue";
import PageCacheSettings from "./PageCacheSettings.vue";
import BrainSettings from "./BrainSettings.vue";
import UpdateSettings from "./UpdateSettings.vue";
import RepoLinksSettings from "./RepoLinksSettings.vue";
import logoUrl from "../../assets/logo.png";
import AppIcon from "../common/AppIcon.vue";
// 三个分区组件共用的一段样式（类名照原型 shared.css「设置页」一段）。
import "./settings.css";

const emit = defineEmits<{
  /** 配置增删改或切换了「当前使用」的配置（App 据此让工具箱的模型状态重读）；或拨了「自动生成要点」（阅读器重读要点状态） */
  changed: [];
  /** 离开设置页 */
  close: [];
}>();
const appVersion = __APP_VERSION__;
</script>

<template>
  <div class="settings-page" data-testid="settings-page">
    <div class="set-scroll">
      <header class="set-head">
        <div class="set-head-text">
          <p class="eyebrow">Settings</p>
          <h2>设置</h2>
        </div>
        <button
          type="button"
          class="icon-btn"
          data-testid="settings-page-close"
          title="返回"
          aria-label="返回"
          @click="emit('close')"
        >
          <AppIcon name="x" />
        </button>
      </header>

      <section
        class="set-section"
        data-testid="settings-section-appearance"
        aria-labelledby="settings-sec-appearance"
      >
        <div class="set-sec-head">
          <h3 id="settings-sec-appearance">外观</h3>
        </div>
        <ThemeSettings />
      </section>

      <section
        class="set-section"
        data-testid="settings-section-sendkey"
        aria-labelledby="settings-sec-sendkey"
      >
        <div class="set-sec-head">
          <h3 id="settings-sec-sendkey">对话</h3>
        </div>
        <SendKeySettings />
        <!-- 新会话的权限（三期 R5-A/A4，owner 验收意见 18）：设置页的默认档，只在这里挂一行。 -->
        <PermissionDefaultSettings />
      </section>

      <section
        class="set-section"
        data-testid="settings-section-providers"
        aria-labelledby="settings-sec-providers"
      >
        <ProviderSettingsPanel @changed="emit('changed')" />
      </section>

      <section
        class="set-section"
        data-testid="settings-section-cache"
        aria-labelledby="settings-sec-cache"
      >
        <div class="set-sec-head">
          <h3 id="settings-sec-cache">页面缓存</h3>
        </div>
        <PageCacheSettings />
      </section>

      <section
        class="set-section"
        data-testid="settings-section-brain"
        aria-labelledby="settings-sec-brain"
      >
        <div class="set-sec-head">
          <h3 id="settings-sec-brain">科研大脑</h3>
        </div>
        <!-- 「自动生成要点」拨过了要转告 App（五期 E-2/F6）：阅读器那一侧重读要点状态。 -->
        <BrainSettings @changed="emit('changed')" />
      </section>

      <section
        class="set-section"
        data-testid="settings-section-update"
        aria-labelledby="settings-sec-update"
      >
        <div class="set-sec-head">
          <h3 id="settings-sec-update">软件更新</h3>
        </div>
        <UpdateSettings />
      </section>

      <section
        class="set-section"
        data-testid="settings-section-repos"
        aria-labelledby="settings-sec-repos"
      >
        <div class="set-sec-head">
          <h3 id="settings-sec-repos">项目仓库</h3>
        </div>
        <RepoLinksSettings />
      </section>
      <section
        class="set-section"
        data-testid="settings-section-about"
        aria-labelledby="settings-sec-about"
      >
        <div class="set-sec-head">
          <h3 id="settings-sec-about">关于</h3>
        </div>
        <div class="about-brand">
          <img class="app-logo" :src="logoUrl" alt="" aria-hidden="true" />
          <div class="about-text">
            <p class="about-name">OpenResearch</p>
            <p class="about-version">v{{ appVersion }}</p>
          </div>
        </div>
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

.about-brand {
  display: flex;
  align-items: center;
  gap: 12px;
}

.app-logo {
  width: 40px;
  height: 40px;
  flex: none;
}

.about-text {
  min-width: 0;
}

.about-name,
.about-version {
  margin: 0;
}

.about-name {
  font-family: var(--font-mono);
  font-size: 14px;
  color: var(--fg);
}

.about-version {
  margin-top: 2px;
  font-size: 12px;
  color: var(--muted);
}
</style>
