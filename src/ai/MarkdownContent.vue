<script setup lang="ts">
/**
 * 模型输出的展示组件（T6.6）：Markdown → 消毒后的 HTML → 进 DOM 后高亮代码、展开公式。
 * 流式期间源文本每变一次就整体重渲染一次（见 src/ai/render.ts）。
 *
 * 引用芯片（二期 E1）：`ref:12#p5` 渲染成可点击的芯片，点击发「打开文献到某页」的
 * 请求（App.vue 驱动阅读器）；文献标题缓存（refs.ts）到位后重画一次，芯片从
 * 「文献 12」变成真标题。
 */
import { computed, onMounted, ref, watch } from "vue";
import { openUrl } from "@tauri-apps/plugin-opener";
import { enhanceRendered, renderMarkdown } from "./render";
import { ensurePaperTitles, requestOpenPaper, titleVersion } from "./refs";
import "./markdown.css";

const props = defineProps<{
  /** 模型输出的 Markdown 原文 */
  source: string;
}>();

const root = ref<HTMLElement | null>(null);
// 读一下 titleVersion：标题缓存更新时这份 computed 会重算，芯片跟着重画。
const html = computed(() => {
  void titleVersion.value;
  return renderMarkdown(props.source);
});

function enhance() {
  if (root.value) {
    enhanceRendered(root.value);
  }
}

onMounted(() => {
  enhance();
  // 芯片要显示文献标题：把库里的标题读一遍（一次会话一遍）。
  void ensurePaperTitles();
});
// flush: "post"——等 v-html 把新内容写进 DOM 之后再处理。
watch(html, enhance, { flush: "post" });

/**
 * 链接只放行 http(s) / mailto 并交给系统浏览器；tauri:// 之类的内部地址不跟着走。
 * 引用芯片不走浏览器：读出 data-ref-paper / data-ref-page，发应用内跳转。
 */
function onClick(event: MouseEvent) {
  const target = event.target;
  const element = target instanceof HTMLElement ? target : null;
  const chip = element?.closest<HTMLElement>(".ref-chip");
  if (chip) {
    event.preventDefault();
    const paperId = Number(chip.dataset.refPaper);
    if (Number.isFinite(paperId) && paperId > 0) {
      const page = Number(chip.dataset.refPage);
      requestOpenPaper(paperId, Number.isFinite(page) && page > 0 ? page : 1);
    }
    return;
  }
  const anchor = element?.closest("a");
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
