<script setup lang="ts">
/**
 * 线性描边图标（三期 R4/T1）：形状照抄原型（见 icons.ts），描边样式走全局
 * svg.od-icon 规则（1.5px currentColor）。默认 14px，可用 size 覆盖。
 */
import { computed } from "vue";
import { ICONS, type IconName } from "./icons";

const props = withDefaults(
  defineProps<{
    name: IconName;
    /** 图标边长（px），默认 14。 */
    size?: number;
  }>(),
  { size: 14 },
);

const markup = computed(() => ICONS[props.name]);
const sizeStyle = computed(() =>
  props.size === 14 ? undefined : { width: `${props.size}px`, height: `${props.size}px` },
);
</script>

<template>
  <!-- 内容是 icons.ts 里我们自己维护的常量（原型路径），不含任何用户输入：v-html 安全。 -->
  <!-- eslint-disable-next-line vue/no-v-html -->
  <svg class="od-icon" viewBox="0 0 24 24" aria-hidden="true" :style="sizeStyle" v-html="markup" />
</template>
