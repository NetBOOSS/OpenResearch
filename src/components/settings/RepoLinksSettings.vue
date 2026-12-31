<script setup lang="ts">
/**
 * 设置页的「项目仓库」分区（v0.4.8）：GitHub 主仓库与 Gitee 镜像的地址。
 *
 * 地址本身可复制；点地址（或「打开」）走系统浏览器——Tauri 的 opener 插件，不在应用里开网页。
 * 地址按字符断行，窄中间区也不横向溢出（v0.4.8 仓库地址验收）。
 */
import { ref } from "vue";
import { openUrl } from "@tauri-apps/plugin-opener";
import AppIcon from "../common/AppIcon.vue";

interface Repo {
  key: "github" | "gitee";
  label: string;
  note: string;
  url: string;
}

const REPOS: Repo[] = [
  {
    key: "github",
    label: "GitHub",
    note: "主仓库",
    url: "https://github.com/NetBOOSS/OpenResearch",
  },
  {
    key: "gitee",
    label: "Gitee",
    note: "国内镜像",
    url: "https://gitee.com/netboss/OpenResearch",
  },
];

/** 「复制」的结果：没点过 / 已复制 / 复制失败（没有剪贴板或写不进去）。 */
const copyState = ref<Record<Repo["key"], "idle" | "copied" | "failed">>({
  github: "idle",
  gitee: "idle",
});

function openRepo(repo: Repo): void {
  openUrl(repo.url).catch(() => undefined);
}

async function copyRepo(repo: Repo): Promise<void> {
  try {
    if (!navigator.clipboard) {
      throw new Error("no clipboard");
    }
    await navigator.clipboard.writeText(repo.url);
    copyState.value = { ...copyState.value, [repo.key]: "copied" };
  } catch {
    copyState.value = { ...copyState.value, [repo.key]: "failed" };
  }
}
</script>

<template>
  <div class="repo-settings" data-testid="repo-links-settings">
    <p class="meta-note repo-desc">
      源码、问题反馈与更新说明在 GitHub；国内访问慢时用 Gitee 镜像。点地址用系统浏览器打开。
    </p>
    <div
      v-for="repo in REPOS"
      :key="repo.key"
      class="repo-row"
      :data-testid="`repo-row-${repo.key}`"
    >
      <div class="repo-label">
        <AppIcon name="globe" />
        <span class="repo-name">{{ repo.label }}</span>
        <span class="repo-note">{{ repo.note }}</span>
      </div>
      <button
        type="button"
        class="repo-url mono"
        :data-testid="`repo-url-${repo.key}`"
        :title="`在系统浏览器中打开 ${repo.url}`"
        :aria-label="`在系统浏览器中打开 ${repo.label} 仓库 ${repo.url}`"
        @click="openRepo(repo)"
      >
        {{ repo.url }}
      </button>
      <div class="repo-actions">
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          :data-testid="`repo-open-${repo.key}`"
          :title="`用系统浏览器打开 ${repo.url}`"
          @click="openRepo(repo)"
        >
          打开
        </button>
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          :data-testid="`repo-copy-${repo.key}`"
          :title="`复制 ${repo.url}`"
          @click="copyRepo(repo)"
        >
          <AppIcon name="copy" :size="12" />
          复制
        </button>
        <span
          v-if="copyState[repo.key] !== 'idle'"
          class="mono repo-result"
          :class="{ 'is-ok': copyState[repo.key] === 'copied' }"
          :data-testid="`repo-copy-result-${repo.key}`"
          role="status"
        >
          {{ copyState[repo.key] === "copied" ? "✓ 已复制" : "✗ 复制失败" }}
        </span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.repo-settings {
  display: flex;
  flex-direction: column;
}

.repo-desc {
  margin-bottom: 6px;
}

.repo-row {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  grid-template-areas: "label url actions";
  gap: 4px 14px;
  align-items: center;
  padding: 9px 0;
  border-bottom: 1px solid var(--border-soft);
}

.repo-row:last-child {
  border-bottom: none;
}

.repo-label {
  grid-area: label;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 13px;
  color: var(--fg);
}

.repo-name {
  flex: none;
}

.repo-note {
  flex: none;
  font-size: 11px;
  color: var(--fg-2);
}

.repo-url {
  grid-area: url;
  min-width: 0;
  padding: 2px 0;
  border: none;
  background: none;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--fg-2);
  text-align: left;
  /* 仓库地址没有断行机会：按字符断，窄中间区也不横向溢出。 */
  overflow-wrap: anywhere;
  word-break: break-all;
  cursor: pointer;
  transition: color var(--motion-fast) var(--ease-standard);
}

.repo-url:hover {
  color: var(--fg);
  text-decoration: underline;
  text-underline-offset: 3px;
}

.repo-actions {
  grid-area: actions;
  display: flex;
  flex: none;
  align-items: center;
  gap: 8px;
}

.repo-result {
  font-size: 11px;
  color: var(--danger);
  white-space: nowrap;
}

.repo-result.is-ok {
  color: var(--fg);
}

/* 窄版（与页面缓存同一条 519px 断点）：地址独占一行，按钮靠右，不与标签抢宽度。 */
@container settings (max-width: 519px) {
  .repo-row {
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas:
      "label actions"
      "url url";
    row-gap: 6px;
  }

  .repo-actions {
    justify-self: end;
  }
}
</style>
