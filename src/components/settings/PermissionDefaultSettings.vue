<script setup lang="ts">
/**
 * 设置页「对话」分区里的新会话权限（三期 R5-A/A4，owner 验收意见 18）：新会话、以及没单独
 * 选过档的会话，科研助手按哪一档干活——请求批准 / 接受编辑 / 替我批准 / 完全访问
 * （四档的名字与图标和对话里的权限菜单是同一份，见 `src/ai/permissionLevels.ts`）。
 *
 * 这里只写设置表（agent_permission 键）；真正把关的是工具桥，每次工具调用现读。某个会话里
 * 用权限菜单临时换的档记在那个会话上，不改这里。
 */
import type { PermissionLevel } from "../../api/chat";
import {
  PERMISSION_LEVEL_INFO,
  PERMISSION_LEVELS,
  permissionDefault,
  setPermissionDefault,
} from "../../ai/permissionLevels";
import AppIcon from "../common/AppIcon.vue";

function pick(level: PermissionLevel) {
  void setPermissionDefault(level);
}
</script>

<template>
  <div class="cache-row permission-default-row" data-testid="permission-default-settings">
    <div class="cache-info">
      <div class="cache-line">
        新会话的权限
        <span class="mono" data-testid="permission-default-current">{{
          PERMISSION_LEVEL_INFO[permissionDefault.level].label
        }}</span>
      </div>
      <p class="meta-note" data-testid="permission-default-detail">
        科研助手存笔记、入库、联网检索之前要不要先问你。在对话里可以给单个会话换档。
        {{ PERMISSION_LEVEL_INFO[permissionDefault.level].detail }}
      </p>
    </div>
    <div class="cache-actions">
      <div class="seg" role="radiogroup" aria-label="新会话的权限">
        <button
          v-for="level in PERMISSION_LEVELS"
          :key="level"
          type="button"
          class="seg-btn"
          role="radio"
          :class="{ 'is-active': permissionDefault.level === level }"
          :aria-checked="permissionDefault.level === level"
          :data-testid="`permission-default-option-${level}`"
          @click="pick(level)"
        >
          <AppIcon :name="PERMISSION_LEVEL_INFO[level].icon" :size="12" />
          {{ PERMISSION_LEVEL_INFO[level].label }}
        </button>
      </div>
    </div>
  </div>
</template>
