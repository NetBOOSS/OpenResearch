<script setup lang="ts">
/**
 * 设置页的「更新」分区（三期 R2/T3）：当前版本号、「检查更新」、发现新版本后的「下载并安装」。
 * 状态在 updater/store——右下角的提示条读的也是同一份。
 */
import { computed } from "vue";
import { BUILD_VERSION } from "../../api/updater";
import { checkForUpdates, installUpdate, progressText, updater } from "../../updater/store";

/** 检查、下载、安装进行中：按钮暂时点不动。 */
const busy = computed(
  () =>
    updater.status === "checking" ||
    updater.status === "downloading" ||
    updater.status === "installing",
);

const statusText = computed(() => {
  switch (updater.status) {
    case "idle":
      return "应用启动后会在后台自动检查更新，也可以现在手动检查。";
    case "checking":
      return "正在检查…";
    case "upToDate":
      return `已是最新版本（${BUILD_VERSION}）`;
    case "available":
      return `发现新版本 ${updater.version}（当前 ${updater.currentVersion}）`;
    case "downloading":
      return `正在下载 ${updater.version}… ${progressText(updater.downloadedBytes, updater.totalBytes)}`;
    case "installing":
      return `正在安装 ${updater.version}…`;
    case "installed":
      return `已安装 ${updater.version}，重启应用后生效`;
    case "error":
      return "没能完成检查。";
    default: {
      // 状态多了一种却没写文案时，类型检查会在这里报错。
      const unhandled: never = updater.status;
      return unhandled;
    }
  }
});

/** 发布仓库还是私有的（或还没发布过版本）时拿不到更新清单：错误说明里带着 404。 */
const privateRepoHint = computed(() => /\b404\b/u.test(updater.error));
const PRIVATE_REPO_HINT =
  "拿不到更新清单（404）：发布仓库还是私有的，或者还没有发布版本。怎么办见项目 README 的「发版与更新通道」。";

const showNotes = computed(
  () =>
    updater.notes !== "" &&
    (updater.status === "available" ||
      updater.status === "downloading" ||
      updater.status === "installing"),
);
</script>

<template>
  <section class="update-settings" data-testid="update-settings">
    <div class="update-row">
      <span class="current" data-testid="update-current-version">当前版本 {{ BUILD_VERSION }}</span>
      <span class="spacer"></span>
      <button
        v-if="updater.status === 'available'"
        type="button"
        class="primary"
        data-testid="update-install"
        @click="installUpdate"
      >
        下载并安装
      </button>
      <button type="button" data-testid="update-check" :disabled="busy" @click="checkForUpdates()">
        检查更新
      </button>
    </div>

    <p class="status" data-testid="update-status">{{ statusText }}</p>
    <details v-if="showNotes" class="notes" data-testid="update-notes">
      <summary>更新说明</summary>
      <pre>{{ updater.notes }}</pre>
    </details>
    <p v-if="updater.error !== ''" class="error" data-testid="update-error">
      {{ updater.error }}<template v-if="privateRepoHint">{{ ` ${PRIVATE_REPO_HINT}` }}</template>
    </p>
  </section>
</template>

<style scoped>
.update-settings {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.update-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.current {
  font-size: 13px;
}

.spacer {
  flex: 1 1 auto;
}

.update-row button {
  border: 1px solid var(--color-border);
  background-color: transparent;
  color: var(--color-text);
  border-radius: 6px;
  padding: 5px 12px;
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
}

.update-row button:hover:not(:disabled) {
  background-color: var(--color-surface-hover);
}

.update-row button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.update-row button.primary {
  background-color: var(--color-accent);
  border-color: var(--color-accent);
  color: #fff;
}

.update-row button.primary:hover:not(:disabled) {
  background-color: color-mix(in srgb, var(--color-accent) 85%, #000);
}

.status,
.error {
  margin: 0;
  font-size: 12px;
  overflow-wrap: anywhere;
}

.status {
  color: var(--color-text-secondary);
}

.error {
  color: #d04545;
}

.notes {
  font-size: 12px;
}

.notes pre {
  margin: 6px 0 0;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background-color: var(--color-bg);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-family: inherit;
  max-height: 200px;
  overflow: auto;
}
</style>
