<script setup lang="ts">
/**
 * 模型输出的展示组件（T6.6）：Markdown → 消毒后的 HTML → 进 DOM 后高亮代码、展开公式。
 * 流式期间源文本每变一次就整体重渲染一次（见 src/ai/render.ts）。
 */
import { computed, onMounted, ref, watch } from "vue";
import { openUrl } from "@tauri-apps/plugin-opener";
import { enhanceRendered, renderMarkdown } from "./render";
import "./markdown.css";

const props = defineProps<{
  /** 模型输出的 Markdown 原文 */
  source: string;
}>();

const root = ref<HTMLElement | null>(null);
const html = computed(() => renderMarkdown(props.source));

function enhance() {
  if (root.value) {
    enhanceRendered(root.value);
  }
}

onMounted(enhance);
// flush: "post"——等 v-html 把新内容写进 DOM 之后再处理。
watch(html, enhance, { flush: "post" });

/** 链接只放行 http(s) / mailto 并交给系统浏览器；tauri:// 之类的内部地址不跟着走。 */
function onClick(event: MouseEvent) {
  const target = event.target;
  const anchor = target instanceof HTMLElement ? target.closest("a") : null;
  if (!anchor) {
    return;
  }
  event.preventDefault();
  const href = anchor.getAttribute("href") ?? "";
  if (/^(https?:|mailto:)/i.test(href)) {
    // 没有 Tauri 环境（浏览器里调试）时打不开，忽略即可。
    openUrl(href).catch(() => undefined);
  }
}
</script>

<template>
  <!-- eslint-disable-next-line vue/no-v-html -- 内容已经过 DOMPurify 白名单消毒（见 render.ts） -->
  <div ref="root" class="md" @click="onClick" v-html="html"></div>
</template>
