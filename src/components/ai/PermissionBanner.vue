<script setup lang="ts">
/**
 * 自动通过档的常驻提示条（三期 R5-A/A4，owner 验收意见 18 的「替我批准」）：会话是「替我批准」
 * 或「完全访问」时一直挂着一条，写明哪些操作不再逐次确认；右边「收回」一键退回「请求批准」。
 * 右栏 AI 面板里它是消息区最上面的一条、吸顶（ChatPanel 的 scroll-banner），聊天视图里挂在
 * 输入框上方；同一个时刻只有一处显示——聊天视图开着时工具箱不挂载。
 *
 * 还没有会话时看的是设置里的默认档（发第一条消息建出来的会话就跟它），所以默认档是自动通过
 * 档时也挂一条，文案说成「新会话会按…」。这时没有会话可以记档，「收回」改的是设置里的默认档
 * （按钮的悬停说明里写明）；有会话之后只动这一个会话。
 *
 * 提示条窄时（右栏里最宽也只有 510 出头）整句要占两三行，换成一句话「X 档：不再逐次确认」，
 * 整条只占一行；整句挂在悬停提示上。聊天视图里那一栏宽，照旧显示整句。
 */
import { computed } from "vue";
import { chat, effectivePermission, setSessionPermission } from "../../ai/store";
import {
  PERMISSION_LEVEL_INFO,
  approvesAutomatically,
  setPermissionDefault,
} from "../../ai/permissionLevels";
import AppIcon from "../common/AppIcon.vue";

const level = computed(() => effectivePermission());
const info = computed(() => PERMISSION_LEVEL_INFO[level.value]);
const active = computed(() => approvesAutomatically(level.value));

/** 还没有会话：生效的是设置里的默认档（下一条消息发出去才建会话）。 */
const noSession = computed(() => chat.session === null);

/** 一句话：有会话说「本会话是…」，还没有会说「新会话会按…（设置里的默认档）」。 */
const text = computed(() =>
  noSession.value
    ? `新会话会按「${info.value.label}」档：${info.value.banner}（设置里的默认档）`
    : `本会话是「${info.value.label}」档：${info.value.banner}`,
);

/** 窄的时候那一句（两档的差别在联网检索要不要问，留在整句与菜单里）。 */
const shortText = computed(
  () => `${noSession.value ? "新会话按" : ""}${info.value.label}档：不再逐次确认`,
);

async function revoke() {
  if (noSession.value) {
    await setPermissionDefault("ask");
  } else {
    await setSessionPermission("ask");
  }
}
</script>

<template>
  <p v-if="active" class="permission-banner" data-testid="permission-banner" :title="text">
    <AppIcon :name="info.icon" :size="12" class="banner-icon" />
    <span class="banner-text banner-text-long" data-testid="permission-banner-text">{{
      text
    }}</span>
    <span class="banner-text banner-text-short" data-testid="permission-banner-text-short">{{
      shortText
    }}</span>
    <button
      type="button"
      class="banner-revoke"
      data-testid="permission-revoke"
      :title="
        noSession
          ? '设置里的新会话权限改回「请求批准」：存笔记、入库、联网检索都逐次确认'
          : '这个会话退回「请求批准」：存笔记、入库、联网检索重新逐次确认'
      "
      @click="revoke"
    >
      收回
    </button>
  </p>
</template>

<style scoped>
.permission-banner {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 0 8px;
  padding: 5px 8px;
  border: 1px solid color-mix(in srgb, var(--permission-accent) 45%, var(--border));
  border-radius: var(--radius-sm);
  color: var(--fg);
  font-size: 12px;
  line-height: 1.5;
  /* 强调色（照 owner 参考图的琥珀色）：深色底上亮一点、浅色底上深一点。 */
  --permission-accent: #d9a44a;
  /* 自己当容器：显示整句还是一句话，按这条提示自己的宽度定。 */
  container: permission-banner / inline-size;
}

:global(html[data-theme="light"]) .permission-banner {
  --permission-accent: #a16207;
}

.banner-icon {
  flex: none;
  color: var(--permission-accent);
}

.banner-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow-wrap: anywhere;
}

.banner-text-short {
  display: none;
}

/* 窄的那一半（右栏里：最窄 260 时这条宽 235，最宽 560 时 535）：整句要占两三行，换成一句话，
   整条只占一行——右栏又窄又矮时（最小窗口 600 高）省下的这两三行就是消息区还在不在。
   聊天视图里这一栏至少 660 宽，照旧显示整句。 */
@container permission-banner (max-width: 560px) {
  .banner-text-long {
    display: none;
  }

  .banner-text-short {
    display: inline;
  }
}

.banner-revoke {
  flex: none;
  padding: 1px 8px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg);
  font-family: inherit;
  font-size: 11px;
  cursor: pointer;
}

.banner-revoke:hover {
  background-color: var(--surface-hover);
}
</style>
