<script setup lang="ts">
/**
 * 设置页的「软件更新」分区（三期 R2/T3；三期 R4/T8 按原型 06 页排成「当前版本 + 说明 + 检查更新 + 读数」）。
 * 状态在 updater/store——右下角的提示条读的也是同一份。
 * 「更新来源」与「复制诊断信息」（Gitee 镜像验收）：埋点只落本机，复制由读者主动触发。
 */
import { computed, ref } from "vue";
import { BUILD_VERSION } from "../../api/updater";
import { checkForUpdates, installUpdate, progressText, updater } from "../../updater/store";
import { SOURCE_LABEL, collectDiagnostics } from "../../updater/telemetry";

/** 「复制诊断信息」的结果：没点过 / 已复制 / 复制失败（没有剪贴板或读不到日志）。 */
const diagnostics = ref<"idle" | "copied" | "failed">("idle");

async function copyDiagnostics(): Promise<void> {
  try {
    const text = await collectDiagnostics(50);
    if (!navigator.clipboard) {
      throw new Error("no clipboard");
    }
    await navigator.clipboard.writeText(text);
    diagnostics.value = "copied";
  } catch {
    diagnostics.value = "failed";
  }
}

/** 检查、下载、安装进行中：按钮暂时点不动（字样不变，进行中写在右边的读数里）。 */
const busy = computed(
  () =>
    updater.status === "checking" ||
    updater.status === "downloading" ||
    updater.status === "installing",
);

/** 版本行下面的一句话：此刻的详细情形（通道没启用、发现了哪个版本、下载进度……）。 */
const statusText = computed(() => {
  switch (updater.status) {
    case "idle":
      return updater.channelPending
        ? "更新通道未启用（首次发布后自动开启）"
        : "应用启动后会在后台自动检查更新，也可以现在手动检查";
    case "checking":
      return "正在检查…";
    case "upToDate":
      return `没有比 v${BUILD_VERSION} 更新的版本`;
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

/** 按钮右边的读数：一句话的结论，细节在左边的说明里。 */
const resultText = computed(() => {
  switch (updater.status) {
    case "checking":
      return "检查中…";
    case "upToDate":
      return "✓ 已是最新版本";
    case "available":
      return "✓ 有新版本";
    case "downloading":
      // 进度（字节数与百分比）写在左边的说明里，这里只报状态。
      return "下载中…";
    case "installing":
      return "安装中…";
    case "installed":
      return "✓ 已安装";
    case "error":
      return "✗ 检查失败";
    default:
      return "";
  }
});

const showNotes = computed(
  () =>
    updater.notes !== "" &&
    (updater.status === "available" ||
      updater.status === "downloading" ||
      updater.status === "installing"),
);
</script>

<template>
  <div class="cache-row" data-testid="update-settings">
    <div class="cache-info">
      <div class="cache-line">
        当前版本 <span class="mono" data-testid="update-current-version">v{{ BUILD_VERSION }}</span
        >（启动后自动检查更新）
      </div>
      <p class="meta-note" data-testid="update-status">{{ statusText }}</p>
      <details v-if="showNotes" class="update-notes" data-testid="update-notes">
        <summary>更新说明</summary>
        <pre>{{ updater.notes }}</pre>
      </details>
      <p v-if="updater.error !== ''" class="meta-note is-error" data-testid="update-error">
        {{ updater.error }}
      </p>
      <p v-if="updater.lastSource !== null" class="meta-note" data-testid="update-source">
        本次更新来源：{{ SOURCE_LABEL[updater.lastSource] }}（国内走 Gitee 镜像，拿不到时回退
        GitHub）
      </p>
    </div>
    <div class="cache-actions">
      <button
        v-if="updater.status === 'available'"
        type="button"
        class="btn btn-primary btn-sm"
        data-testid="update-install"
        @click="installUpdate"
      >
        下载并安装
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        data-testid="update-check"
        :disabled="busy"
        @click="checkForUpdates()"
      >
        检查更新
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        data-testid="update-copy-diagnostics"
        title="把本机的更新日志（最近 50 条）汇总后复制到剪贴板；只在你点的时候才复制"
        @click="copyDiagnostics"
      >
        复制诊断信息
      </button>
      <span
        v-if="diagnostics !== 'idle'"
        class="mono cache-meta"
        :class="{ 'is-ok': diagnostics === 'copied', 'is-failed': diagnostics === 'failed' }"
        data-testid="update-diagnostics-result"
      >
        {{ diagnostics === "copied" ? "✓ 已复制" : "✗ 复制失败" }}
      </span>
      <span
        class="mono cache-meta"
        :class="{
          'is-ok': updater.status === 'upToDate' || updater.status === 'installed',
          'is-failed': updater.status === 'error',
        }"
        data-testid="update-result"
      >
        {{ resultText }}
      </span>
    </div>
  </div>
</template>
