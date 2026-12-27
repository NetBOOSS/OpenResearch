<script setup lang="ts">
/**
 * 设置页的「外观」分区（R5/C4，owner 意见 12/13）：主题三选——深色 / 浅色 / 跟随系统。
 * 跟随系统监听 prefers-color-scheme 实时切（见 theme.ts）；选它时下面一行写明系统
 * 此刻要的是哪一档。左下角的太阳 / 月亮钮保持二态切，这里管三档。
 */
import { computed } from "vue";
import { setTheme, theme, type ThemePreference } from "../../theme";

const OPTIONS: Array<{ value: ThemePreference; label: string }> = [
  { value: "dark", label: "深色" },
  { value: "light", label: "浅色" },
  { value: "system", label: "跟随系统" },
];

const currentText = computed(() =>
  theme.preference === "system"
    ? `跟随系统 · 系统此刻是${theme.current === "light" ? "浅色" : "深色"}`
    : theme.preference === "light"
      ? "浅色"
      : "深色",
);

function pick(preference: ThemePreference) {
  void setTheme(preference);
}
</script>

<template>
  <div class="cache-row theme-row" data-testid="theme-settings">
    <div class="cache-info">
      <div class="cache-line">
        界面配色
        <span class="mono" data-testid="theme-current">{{ currentText }}</span>
      </div>
      <p class="meta-note">跟随系统时，系统的深浅色一切换，应用实时跟着切。</p>
    </div>
    <div class="cache-actions">
      <div class="seg" role="radiogroup" aria-label="界面配色">
        <button
          v-for="option in OPTIONS"
          :key="option.value"
          type="button"
          class="seg-btn"
          role="radio"
          :class="{ 'is-active': theme.preference === option.value }"
          :aria-checked="theme.preference === option.value"
          :data-testid="`theme-option-${option.value}`"
          @click="pick(option.value)"
        >
          {{ option.label }}
        </button>
      </div>
    </div>
  </div>
</template>
