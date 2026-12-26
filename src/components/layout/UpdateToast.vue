<script setup lang="ts">
/**
 * 右下角的更新提示条（三期 R2/T3）。
 *
 * 只在「有新版本等用户决定」「正在下载安装」「刚装完」三种时候出现，而且是启动时那次静默检查
 * 发现的才弹（用户自己从设置页查到的，那里已经写了，不再弹一遍）。点「下载并安装」才开始下载，
 * 点「稍后」收起。状态在 updater/store。
 */
import { computed } from "vue";
import { dismissUpdateToast, installUpdate, progressText, updater } from "../../updater/store";

const inProgress = computed(
  () => updater.status === "downloading" || updater.status === "installing",
);
/** 提示条管的事：有新版本等着决定，或正在装，或刚装完。 */
const active = computed(
  () => updater.status === "available" || inProgress.value || updater.status === "installed",
);
const visible = computed(() => active.value && !updater.toastDismissed);

const headline = computed(() => {
  switch (updater.status) {
    case "downloading":
      return `正在下载新版本 ${updater.version}…`;
    case "installing":
      return `正在安装新版本 ${updater.version}…`;
    case "installed":
      // 与设置页里的说法一字不差：两处说的是同一件事。
      return `已安装 ${updater.version}，重启应用后生效`;
    default:
      return `发现新版本 ${updater.version}（当前 ${updater.currentVersion}）`;
  }
});

const progress = computed(() =>
  updater.status === "downloading" ? progressText(updater.downloadedBytes, updater.totalBytes) : "",
);
</script>

<template>
  <aside v-if="visible" class="update-toast" role="status" data-testid="update-toast">
    <p class="headline">{{ headline }}</p>
    <p v-if="progress !== ''" class="progress" data-testid="update-toast-progress">
      {{ progress }}
    </p>
    <p v-if="updater.error !== ''" class="error" data-testid="update-toast-error">
      {{ updater.error }}
    </p>
    <div class="actions">
      <button
        v-if="updater.status === 'available'"
        type="button"
        class="primary"
        data-testid="update-toast-install"
        @click="installUpdate"
      >
        下载并安装
      </button>
      <button
        v-if="!inProgress"
        type="button"
        data-testid="update-toast-dismiss"
        @click="dismissUpdateToast"
      >
        {{ updater.status === "installed" ? "知道了" : "稍后" }}
      </button>
    </div>
  </aside>
</template>

<style scoped>
.update-toast {
  position: fixed;
  right: 16px;
  bottom: 16px;
  z-index: 50;
  width: 300px;
  box-sizing: border-box;
  padding: 12px 14px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background-color: var(--color-surface);
  color: var(--color-text);
  box-shadow: 0 6px 24px rgb(0 0 0 / 18%);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.headline,
.progress,
.error {
  margin: 0;
  font-size: 13px;
  overflow-wrap: anywhere;
}

.progress {
  color: var(--color-text-secondary);
  font-size: 12px;
}

.error {
  color: #d04545;
  font-size: 12px;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}

.actions button {
  border: 1px solid var(--color-border);
  background-color: transparent;
  color: var(--color-text);
  border-radius: 6px;
  padding: 5px 12px;
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
}

.actions button:hover {
  background-color: var(--color-surface-hover);
}

.actions button.primary {
  background-color: var(--color-accent);
  border-color: var(--color-accent);
  color: #fff;
}

.actions button.primary:hover {
  background-color: color-mix(in srgb, var(--color-accent) 85%, #000);
}
</style>
