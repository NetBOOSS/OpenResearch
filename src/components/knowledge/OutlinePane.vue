<script setup lang="ts">
/**
 * 「脉络」一侧：节目录（五期第 3 批 E 线，P5B3/E1、E3；owner 反馈 6 的底座）。
 *
 * 「一边读一边看」：右栏列出这篇分几节、每节从第几页起，当前读到哪一节就高亮哪一节，
 * 点一节翻到那一页并落到那一节的开头（落点到段，P5B3/E2）。
 *
 * - 节的来源：有 PDF 书签用书签（阅读器经 readerNav 报上来）；没有的从页文本缓存里认
 *   「像小节标题的短段落」（outlineSections 的 recognizeHeadings）。
 * - 页文本缓存：没有书签时用来认标题；有书签时也读，给节标题配中文名用。
 * - 当前节：阅读器报的当前页落在哪一节的页码范围里（第一版按页码判定；定稿说明若有更细
 *   口径到时再改）。祖先节标成「在读的这一路」。
 * - 每节下面留一个内容槽位，空态写「内容整理中」——每节里具体放什么等产品经理的定稿
 *   说明，这里不自己发挥；三元组归节的纯函数（groupBySection）已经备好。
 * - 节标题的中文名：与书签栏同一个匹配（D 线的 outlineTitleZh，P5E2/F0 接线），配不上显英文。
 */
import { computed, nextTick, ref, watch } from "vue";
import { getPageTexts, type PaperRecord, type PageTextRecord } from "../../api/library";
import { jobOf, openTranslation } from "../../ai/translationStore";
import { requestOpenPaper } from "../../ai/refs";
import { requestKnowledgeJump } from "../../reader/knowledgeStore";
import {
  ancestorsOf,
  flattenOutline,
  recognizeHeadings,
  sectionAtPage,
  sectionTitleZh,
  type OutlineSection,
} from "../../reader/outlineSections";
import { readerNav } from "../../reader/readerNav";

const props = defineProps<{ paper: PaperRecord }>();

/** 页文本缓存（没有书签时用来认标题；有书签时给节标题配中文名用）。 */
const pageTexts = ref<PageTextRecord[]>([]);
const readingPages = ref(false);
const pageTextError = ref("");
const listEl = ref<HTMLElement | null>(null);
/** 页文本请求的序号：换篇 / 书签到了之后，上一轮的请求作废。 */
let pageRequest = 0;

/** 阅读器报上来的读数是不是这篇的（换篇的瞬间会差一拍）。 */
const synced = computed(() => readerNav.paperId === props.paper.id);
const hasBookmarks = computed(() => readerNav.outline.length > 0);

const sections = computed<OutlineSection[]>(() => {
  if (!synced.value) {
    return [];
  }
  return hasBookmarks.value
    ? flattenOutline(readerNav.outline, readerNav.pageCount)
    : recognizeHeadings(pageTexts.value);
});

/** 当前节：当前页落在哪一节里（最深的那一节）。 */
const current = computed<OutlineSection | null>(() =>
  sections.value.length > 0 ? sectionAtPage(sections.value, readerNav.page) : null,
);

/** 当前节往上的各级祖先：列表里标成「在读的这一路」。 */
const pathKeys = computed(
  () => new Set(current.value ? ancestorsOf(sections.value, current.value).map((s) => s.key) : []),
);

const sourceText = computed(() => (hasBookmarks.value ? "PDF 书签" : "从页文本认出的标题"));

/** 状态行的一句话（加载中 / 出错）；没有要说的就是空。 */
const noteText = computed(() => {
  if (!synced.value) {
    return "正在读目录…";
  }
  if (pageTextError.value !== "") {
    return `页文本没读出来：${pageTextError.value}`;
  }
  if (!hasBookmarks.value && readingPages.value) {
    return "正在读页文本…";
  }
  return "";
});

async function loadPageTexts(): Promise<void> {
  const token = ++pageRequest;
  readingPages.value = true;
  pageTextError.value = "";
  try {
    const pages = await getPageTexts(props.paper.id, 1, Math.max(readerNav.pageCount, 1));
    if (token === pageRequest) {
      pageTexts.value = pages;
    }
  } catch (cause) {
    if (token !== pageRequest) {
      return;
    }
    pageTexts.value = [];
    pageTextError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (token === pageRequest) {
      readingPages.value = false;
    }
  }
}

// 阅读器的读数到位（文档加载完、书签解析完）才读页文本：没有书签的篇用来认标题；
// 有书签的篇也要读——节标题配中文名时要拿这一页的页文本判「同一页」（P5E2/F0）。
// 源用签名字符串：阅读器会连着报好几次（页码、书签各一次），值没变就不重读。
watch(
  () => `${props.paper.id}|${readerNav.paperId}|${readerNav.outline.length}|${readerNav.pageCount}`,
  () => {
    pageRequest += 1;
    pageTexts.value = [];
    pageTextError.value = "";
    readingPages.value = false;
    if (!synced.value || readerNav.pageCount === 0) {
      return;
    }
    void loadPageTexts();
  },
  { immediate: true },
);

// 翻译段缓存只是读出来（不发起翻译）：节标题的中文名靠它配（P5E2/F0）。
// 已经读出过、正在读、或正在译的篇不重复读——译文的进度事件会自己落到缓存里。
watch(
  () => props.paper.id,
  () => {
    const job = jobOf(props.paper.id);
    if (job.segments.length > 0 || job.loading || job.translating) {
      return;
    }
    void openTranslation(props.paper.id);
  },
  { immediate: true },
);

// 当前节变了（读者滚到别的节）：把它那一行滚进目录的可视范围——目录比面板长时，
// 高亮的那一行不能留在看不见的地方。
watch(current, async (section, before) => {
  if (!section || section.key === before?.key) {
    return;
  }
  await nextTick();
  listEl.value
    ?.querySelector<HTMLElement>(".op-item.is-current .op-row")
    ?.scrollIntoView?.({ block: "nearest" });
});

const pageTextByNo = computed(
  () => new Map(pageTexts.value.map((page) => [page.pageNo, page.text])),
);

/**
 * 节标题的中文名（P5E2/F0 接线）：与书签栏同一个匹配（D 线的 outlineTitleZh）——同一页上
 * 去编号后逐字相等的那一段的译文；配不上显英文。
 */
const labelOf = (section: OutlineSection): string =>
  sectionTitleZh(section, {
    segments: jobOf(props.paper.id).segments,
    pageTextOf: (page) => pageTextByNo.value.get(page),
  }) ?? section.title;

/** 点一节：翻到那一页（openRequest 总线），并落到这一节开头的那一段（knowledgeJump）。 */
function jumpTo(section: OutlineSection): void {
  if (section.page === null) {
    return;
  }
  requestOpenPaper(props.paper.id, section.page);
  // 拿原文标题去正文里找（中文名在 PDF 里搜不到）。
  requestKnowledgeJump(props.paper.id, section.page, section.title);
}

const INDENT_PX = 12;
</script>

<template>
  <div class="outline-pane" data-testid="outline-pane">
    <div class="op-head">
      <span class="op-title">节目录</span>
      <span class="op-source mono" data-testid="outline-source">{{ sourceText }}</span>
    </div>
    <p v-if="noteText !== ''" class="meta-note op-note" data-testid="outline-note">
      {{ noteText }}
    </p>

    <ul v-if="sections.length > 0" ref="listEl" class="op-list" data-testid="outline-list">
      <li
        v-for="section in sections"
        :key="section.key"
        class="op-item"
        :class="{
          'is-current': current?.key === section.key,
          'is-path': pathKeys.has(section.key),
        }"
        :data-level="section.level"
      >
        <button
          type="button"
          class="op-row"
          :style="{ paddingLeft: `${8 + Math.min(section.level, 4) * INDENT_PX}px` }"
          :disabled="section.page === null"
          :data-testid="`outline-item-${section.key}`"
          :data-page="section.page ?? undefined"
          :aria-current="current?.key === section.key ? 'true' : undefined"
          :title="
            section.page === null
              ? '目标页解析不出来'
              : `跳到第 ${section.page} 页 · ${labelOf(section)}`
          "
          @click="jumpTo(section)"
        >
          <span class="op-label">{{ labelOf(section) }}</span>
          <span class="op-page mono">{{ section.page === null ? "—" : `p.${section.page}` }}</span>
        </button>
        <!-- 每节的内容槽位：每节里放什么等定稿说明，空态先写「内容整理中」；只在读的这一节下面展开。 -->
        <div
          v-show="current?.key === section.key"
          class="op-slot"
          :data-testid="`outline-slot-${section.key}`"
        >
          内容整理中
        </div>
      </li>
    </ul>
    <template v-else-if="synced && pageTextError === '' && !readingPages">
      <!-- 没有书签，页文本里也没认出标题（或页缓存还没写好：刚导入的文献打开一会儿才有）。 -->
      <p class="meta-note" data-testid="outline-empty">
        {{
          hasBookmarks
            ? "书签都解析不出目标页。"
            : "这篇没有 PDF 书签，也没从页文本里认出小节标题。"
        }}
      </p>
      <button
        v-if="!hasBookmarks"
        type="button"
        class="btn btn-ghost btn-sm op-retry"
        data-testid="outline-retry"
        @click="loadPageTexts()"
      >
        重新读页文本
      </button>
    </template>
  </div>
</template>

<style scoped>
.outline-pane {
  display: flex;
  flex-direction: column;
  gap: var(--space-2, 8px);
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  padding: var(--space-3, 12px);
}

.op-head {
  display: flex;
  align-items: baseline;
  gap: var(--space-2, 8px);
}

.op-title {
  flex: 1 1 0;
  min-width: 0;
  font-size: var(--text-sm, 13px);
  font-weight: 600;
  color: var(--fg-2);
}

.op-source {
  flex: none;
  font-size: var(--text-xs, 12px);
  color: var(--muted);
  white-space: nowrap;
}

.op-note {
  margin: 0;
}

.op-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.op-row {
  display: flex;
  align-items: baseline;
  gap: var(--space-2, 8px);
  width: 100%;
  padding: 5px 8px;
  border: none;
  border-radius: var(--radius-lg, 4px);
  background: transparent;
  color: var(--fg-2);
  font-family: inherit;
  font-size: var(--text-sm, 13px);
  text-align: left;
  cursor: pointer;
  transition:
    color var(--motion-fast, 120ms) var(--ease-standard, ease),
    background-color var(--motion-fast, 120ms) var(--ease-standard, ease);
}

.op-row:hover:not(:disabled),
.op-item.is-path .op-row {
  color: var(--fg);
}

.op-row:hover:not(:disabled) {
  background: var(--surface);
}

.op-row:disabled {
  color: var(--muted);
  cursor: default;
}

/* 当前节（跟着阅读滚动切换）：与工具箱标签选中同一副面孔。 */
.op-item.is-current .op-row {
  background: var(--surface-warm);
  color: var(--fg);
  font-weight: 600;
}

.op-label {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.op-page {
  flex: none;
  font-size: var(--text-xs, 12px);
  color: var(--muted);
}

/* 内容槽位：虚线框 + 灰字，一看就是「还没填」。 */
.op-slot {
  margin: 0 8px 6px 20px;
  padding: 7px 10px;
  border: 1px dashed var(--border);
  border-radius: var(--radius-lg, 4px);
  font-size: var(--text-xs, 12px);
  color: var(--muted);
}

.op-retry {
  align-self: flex-start;
}
</style>
