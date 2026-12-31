<script setup lang="ts">
/**
 * 「脉络」一侧：节目录 + 每一节的内容（五期第 3 批 E 线底座 P5B3/E1、E3；五期 E-2 按产品
 * 经理的定稿说明做成伴读形态，P5E2/F0、F2）。
 *
 * 「一边读一边看」：右栏列出这篇分几节，读到哪里哪一节亮起并展开——这节讲什么（小结、
 * 要点）、有哪些术语、自己标过什么、关系有几条；点了就落到正文那一段。
 *
 * 数据都是别人算好的，这里只读、只画：
 * - 节范围、当前节、节标题的中文名、要点：阅读器经 readerNav 报上来（useSectionOutline）。
 *   当前节按阅读线判（视口顶往下三分之一那条线上方最近的节标题）。
 * - 术语、标记、关系怎么归到节里：sectionContent 的纯函数，在这里现算（图谱、底色、备注
 *   哪个变了都即时刷新；重抽之后术语和关系跟着变，要点不重算）。
 * - 页码、要点、术语、标记、关系点了往哪落：knowledgeJump 总线（落点到段）与备注的跳转。
 *
 * 展开和收起：当前节自动展开；不再是当前节的那一节自动收起，除非读者手动点开过（手动状态
 * 保持到自己收起或换文献）。点行是展开收起，不跳走；点页码、要点才是跳转，跳转后面板不收。
 * 当前节变了把它那一行滚进可见范围——只滚自己这个列表，不动页面、不抢键盘焦点；
 * 读者正在这个列表里滚动时不抢。
 *
 * 层次（五期 UX2/B）：节一张卡。当前节的卡有卡面（surface-1）、1px 边框、左缘 3px 强调条，
 * 节名 13px/600；非当前节的卡透明。卡内按块分组，分组标签 11px/600 弱化色带一道发丝线；
 * 条目行（要点、数据与结果、关系）13px/400、行高 1.5，页码靠右 11px/500；术语 chip 12px；
 * 关系默认折叠成一行。
 *
 * 状态行（P5E2/F0）：抽取状态在脉络一侧也能看、能用（节内的术语和关系靠它）；
 * 要点生成的进度、没配模型或「自动生成要点」关着时去设置的入口（P5E2/F3、F6）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import {
  kgExtractPaperNow,
  kgPaperExtraction,
  kgPaperSubgraph,
  kgReextractPaper,
  type PaperExtraction,
  type Subgraph,
} from "../../api/brain";
import {
  kgSegmentSpans,
  outlineDigestRetry,
  type DigestDataset,
  type DigestPoint,
  type DigestResult,
  type DigestState,
  type SegmentSpan,
} from "../../api/digest";
import type { PaperRecord } from "../../api/library";
import { requestOpenPaper } from "../../ai/refs";
import { notesOf } from "../../reader/annotationStore";
import { highlightsOf } from "../../reader/highlightStore";
import { requestKnowledgeJump } from "../../reader/knowledgeStore";
import {
  buildContentIndex,
  groupRelations,
  sectionJumpOf,
  termJumpOf,
  type SectionRelation,
  type Term,
} from "../../reader/sectionContent";
import {
  digestRefreshRequest,
  readerAnchors,
  readerBlocks,
  readerNav,
  readerPageTextOf,
} from "../../reader/readerNav";
import type { SectionSpan } from "../../reader/sectionMap";

const props = defineProps<{
  paper: PaperRecord;
  /** 设置页里改动了配置（App 递增）：要点那一块据此重新读一次状态。 */
  settingsVersion?: number;
}>();

const emit = defineEmits<{
  /** 状态行「配置模型后生成要点」：App 打开独立设置页。 */
  "open-settings": [];
}>();

/** 显示层级：超过 3 级的并到第 3 级。 */
const MAX_INDENT_LEVEL = 3;
const INDENT_PX = 12;
/** 卡的内边距（左右）：层级的缩进从它起算。 */
const CARD_PAD_X = 10;
/** 读者在这个列表里滚动之后这么久之内，不跟着当前节滚。 */
const USER_SCROLL_HOLD_MS = 1200;
/** 抽取排队中 / 进行中多久看一次进度。 */
const EXTRACTION_POLL_MS = 2000;

// ── 节目录与当前节（阅读器报上来的）────────────────────────────

/** 阅读器报上来的读数是不是这篇的（换篇的瞬间会差一拍）。 */
const synced = computed(() => readerNav.paperId === props.paper.id);
const spans = computed<SectionSpan[]>(() => (synced.value ? readerNav.spans : []));
const currentKey = computed(() => (synced.value ? readerNav.currentKey : null));
const hasBookmarks = computed(() => readerNav.outline.length > 0);
const sourceText = computed(() => (hasBookmarks.value ? "PDF 书签" : "从页文本认出的标题"));

/** 节名：中文优先，没有中文名显英文（与书签栏同一条解析链，阅读器报上来的）。 */
const labelOf = (span: SectionSpan): string => readerNav.titleZh[span.key] ?? span.title;

/** 状态行下面的一句话（加载中 / 出错）；没有要说的就是空。 */
const noteText = computed(() => {
  if (!synced.value) {
    return "正在读目录…";
  }
  if (!readerNav.spansReady) {
    return "正在读版面…";
  }
  if (loadError.value !== "") {
    return `图谱没读出来：${loadError.value}`;
  }
  return "";
});

// ── 展开和收起 ─────────────────────────────────────────────────

/** 读者手动点开的节（不再是当前节时也保持展开）。 */
const pinned = ref<ReadonlySet<string>>(new Set());
/** 当前节被读者手动收起（下一次滚进这一节时照常自动展开）。 */
const dismissed = ref<ReadonlySet<string>>(new Set());
/** 展开了「全部关系」的节。 */
const relationsOpen = ref<ReadonlySet<string>>(new Set());
/** 展开了「展开更多」的节（第 6 条起的要点；v0.4.3 C 线第 6 条）。 */
const pointsOpen = ref<ReadonlySet<string>>(new Set());
/** 直接显示的要点条数，其余折叠进「展开更多」。 */
const POINTS_SHOWN = 5;

const isOpen = (key: string): boolean =>
  key === currentKey.value ? !dismissed.value.has(key) : pinned.value.has(key);

/** 点行：展开收起，看内容，不跳走。 */
function toggleRow(key: string): void {
  if (isOpen(key)) {
    if (key === currentKey.value) {
      dismissed.value = new Set(dismissed.value).add(key);
    } else {
      const next = new Set(pinned.value);
      next.delete(key);
      pinned.value = next;
    }
    return;
  }
  if (key === currentKey.value) {
    const next = new Set(dismissed.value);
    next.delete(key);
    dismissed.value = next;
  } else {
    pinned.value = new Set(pinned.value).add(key);
  }
}

function toggleRelations(key: string): void {
  const next = new Set(relationsOpen.value);
  if (next.has(key)) {
    next.delete(key);
  } else {
    next.add(key);
  }
  relationsOpen.value = next;
}

function togglePoints(key: string): void {
  const next = new Set(pointsOpen.value);
  if (next.has(key)) {
    next.delete(key);
  } else {
    next.add(key);
  }
  pointsOpen.value = next;
}

const listEl = ref<HTMLElement | null>(null);
/** 读者在这个列表里滚动过的时间戳 + 缓冲：这之前不跟着当前节滚。 */
let holdUntil = 0;

function noteUserScroll(): void {
  holdUntil = performance.now() + USER_SCROLL_HOLD_MS;
}

/**
 * 把某一节的那一行滚进列表的可见范围。只改这个列表自己的 scrollTop：不动页面、不抢键盘
 * 焦点，连续翻页时也不抖。`toTop`（刚换到这一节）把它那一行滚到列表顶上——展开的内容
 * 跟在下面；否则只在不完全露出来的时候挪最短的一段。
 */
async function revealRow(key: string, toTop: boolean): Promise<void> {
  const list = listEl.value;
  if (list === null) {
    return;
  }
  await nextTick();
  if (performance.now() < holdUntil) {
    return;
  }
  const row = Array.from(list.children).find((child) => (child as HTMLElement).dataset.key === key);
  const box = list.getBoundingClientRect();
  const rect = (row as HTMLElement | undefined)?.getBoundingClientRect();
  if (!row || !rect || box.height === 0) {
    return;
  }
  if (toTop) {
    list.scrollTop += rect.top - box.top - 2;
    return;
  }
  if (rect.top < box.top) {
    list.scrollTop += rect.top - box.top - 2;
  } else if (rect.bottom > box.bottom) {
    list.scrollTop += rect.bottom - box.bottom + 2;
  }
}

// 当前节变了：不再是当前节的那一节自动收起（手动点开过的保持）；它被手动收起的记录也清掉。
watch(currentKey, async (key, before) => {
  if (before !== null && before !== key && dismissed.value.has(before)) {
    const next = new Set(dismissed.value);
    next.delete(before);
    dismissed.value = next;
  }
  if (key !== null) {
    await revealRow(key, key !== before);
  }
});

// ── 图谱、抽取状态（术语和关系靠它）────────────────────────────

const graph = shallowRef<Subgraph | null>(null);
const extraction = ref<PaperExtraction | null>(null);
/** 抽取段的页文本范围：把关系按来源段归到节里用。 */
const segmentSpans = shallowRef<SegmentSpan[]>([]);
const loadError = ref("");
const actionError = ref("");
/** 换篇 / 重来之后，上一轮的请求回来作废。 */
let requestToken = 0;
let pollTimer: ReturnType<typeof setTimeout> | null = null;

/** 读图谱、抽取状态、分段范围。抽取排队中 / 进行中时过一会儿再看（抽完这一次也就刷新了术语和关系）。 */
async function loadGraph(): Promise<void> {
  const token = ++requestToken;
  const paperId = props.paper.id;
  try {
    const [subgraph, status, ranges] = await Promise.all([
      kgPaperSubgraph(paperId),
      kgPaperExtraction(paperId),
      kgSegmentSpans(paperId),
    ]);
    if (token !== requestToken) {
      return;
    }
    graph.value = subgraph;
    extraction.value = status;
    segmentSpans.value = ranges;
    loadError.value = "";
  } catch (cause) {
    if (token !== requestToken) {
      return;
    }
    graph.value = null;
    extraction.value = null;
    segmentSpans.value = [];
    loadError.value = cause instanceof Error ? cause.message : String(cause);
  }
  schedulePoll();
}

function stopPolling(): void {
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function schedulePoll(): void {
  stopPolling();
  const status = extraction.value?.status;
  if (status === "pending" || status === "running") {
    pollTimer = setTimeout(() => void loadGraph(), EXTRACTION_POLL_MS);
  }
}

const runAction = async (action: () => Promise<void>): Promise<void> => {
  actionError.value = "";
  try {
    await action();
  } catch (cause) {
    actionError.value = cause instanceof Error ? cause.message : String(cause);
  }
  await loadGraph();
};

/**
 * 没抽取（或抽取失败）时的「立即抽取本文」：入队并唤醒后台。读者点了这一篇，脉络里没要点的节
 * 也标成了手动节（v0.4.7）——叫阅读器立刻重读一次要点状态（它上一次可能按「没人在生成」的
 * 慢节奏排了 8 秒后的那一拍）。
 */
function extractNow(): void {
  void runAction(async () => {
    await kgExtractPaperNow(props.paper.id);
    digestRefreshRequest.value += 1;
  });
}

/** 抽过之后的「重新抽取」：按当前内容重抽，人工编辑过的三元组保留；要点同样立刻重读。 */
function reextract(): void {
  void runAction(async () => {
    await kgReextractPaper(props.paper.id);
    digestRefreshRequest.value += 1;
  });
}

/** 要点生成失败的节，读者点了「重试」。 */
function retryDigest(key: string): void {
  void runAction(async () => {
    await outlineDigestRetry(props.paper.id, key);
    digestRefreshRequest.value += 1;
  });
}

/**
 * 状态行上去设置的入口（「配置模型后生成要点」「自动生成要点已关 · 去设置」）：去设置页；
 * 回来之后设置一变（App 把 settingsVersion 加一），这里让阅读器重读一次状态。
 */
function openSettings(): void {
  emit("open-settings");
}

watch(
  () => props.settingsVersion,
  () => {
    digestRefreshRequest.value += 1;
  },
);

onMounted(() => {
  void loadGraph();
  // 面板打开时阅读器已经在某一节里：把它那一行滚到可见范围。
  const key = currentKey.value;
  if (key !== null) {
    void revealRow(key, true);
  }
});

onBeforeUnmount(() => {
  requestToken += 1;
  stopPolling();
});

watch(
  () => props.paper.id,
  () => {
    // 换文献：手动点开的状态不带走。
    pinned.value = new Set();
    dismissed.value = new Set();
    relationsOpen.value = new Set();
    pointsOpen.value = new Set();
    actionError.value = "";
    graph.value = null;
    extraction.value = null;
    segmentSpans.value = [];
    void loadGraph();
  },
);

// ── 节内内容：术语、标记、关系（现算；哪个变了都即时刷新）────────

const content = computed(() =>
  buildContentIndex(spans.value, [...readerBlocks.value], readerPageTextOf.value, {
    nodes: graph.value?.nodes ?? [],
    edges: graph.value?.edges ?? [],
    segmentSpans: segmentSpans.value,
    highlights: highlightsOf(props.paper.id),
    notes: notesOf(props.paper.id),
  }),
);

interface Row {
  key: string;
  span: SectionSpan;
  label: string;
  /** 显示层级（超过 3 级的并到第 3 级）。 */
  level: number;
  current: boolean;
  open: boolean;
  /** 要点生成的状态；这一节不生成（参考文献、没有自己的正文）时没有。 */
  state: DigestState | undefined;
  summary: string;
  points: DigestPoint[];
  datasets: DigestDataset[];
  results: DigestResult[];
  terms: Term[];
  relationGroups: Array<{ predicate: string; rows: SectionRelation[] }>;
  relationCount: number;
}

const rows = computed<Row[]>(() =>
  spans.value.map((span) => {
    const key = span.key;
    const item = content.value.bySection.get(key);
    const state = synced.value ? readerNav.digest.byKey[key] : undefined;
    return {
      key,
      span,
      label: labelOf(span),
      level: Math.min(span.level, MAX_INDENT_LEVEL),
      current: key === currentKey.value,
      open: isOpen(key),
      state,
      summary: state?.status === "done" ? state.summary : "",
      points: state?.status === "done" ? state.points : [],
      datasets: state?.status === "done" ? (state.datasets ?? []) : [],
      results: state?.status === "done" ? (state.results ?? []) : [],
      terms: item?.terms ?? [],
      relationGroups: item ? groupRelations(item.relations) : [],
      relationCount: item?.relations.length ?? 0,
    };
  }),
);

// ── 跳转（落点到段；面板不收起）────────────────────────────────

/** 每节正文各段的锚（阅读器报上来的）：要点标了来源段号，点击时靠它落到出处。 */
const anchors = computed(() => readerAnchors.value);

function jumpTo(page: number, text: string, scope?: "paragraph"): void {
  requestOpenPaper(props.paper.id, page);
  // 没有 scope 就照旧发三个参数（节名 / 术语 / 关系的跳转与以前一模一样）。
  if (scope === undefined) {
    requestKnowledgeJump(props.paper.id, page, text);
    return;
  }
  requestKnowledgeJump(props.paper.id, page, text, scope);
}

/** 点页码：落到这一节开头（标题所在的块）。 */
function jumpToSection(span: SectionSpan): void {
  const target = sectionJumpOf(span);
  if (target) {
    jumpTo(target.page, target.text);
  }
}

/**
 * 点要点 / 数据 / 结果：落到来源段（这一节输入里第 n 段所在的版面块）；锚还没报上来就落到
 * 节开头。锚记的原文只是段头（头一两行），不是要点说的那一句：按 "paragraph" 发，阅读器
 * 盖不住整段时只画蓝框、不拿段头冒充那一句（v0.4.5 验收第 3 条）。
 */
function jumpToPoint(row: Row, point: DigestPoint): void {
  const anchor = anchors.value.get(row.key)?.[point.source - 1];
  if (anchor) {
    jumpTo(anchor.page, anchor.needle, "paragraph");
    return;
  }
  jumpToSection(row.span);
}

/** 要点来源段所在的页（行尾的页码）；锚还没报上来是空串。 */
function pointPage(row: Row, point: { source: number }): string {
  const page = anchors.value.get(row.key)?.[point.source - 1]?.page;
  return page === undefined ? "" : `p${page}`;
}

/** 点术语：落到它在本节里的第一处出处。 */
function jumpToTerm(row: Row, term: Term): void {
  const target = termJumpOf(term, readerBlocks.value, row.span);
  if (target) {
    jumpTo(target.page, target.text);
  }
}

/** 点关系：落到出处（在文本层里闪主语原名，找不到闪宾语）。 */
function jumpToRelation(relation: SectionRelation): void {
  jumpTo(relation.sourcePage, relation.subject || relation.object);
}

/** 关系里的一端：中文优先，没有译名显原名。 */
const endOf = (name: string, nameZh: string): string => nameZh || name;

/** 术语的双语写法：译名为空、或与原名相同（音译不了的缩写）就只写原名。 */
const termLabel = (term: Term): string =>
  term.nameZh && term.nameZh !== term.name ? `${term.nameZh} · ${term.name}` : term.name;

// ── 状态行 ─────────────────────────────────────────────────────

const extractionStatus = computed(() => extraction.value?.status ?? null);

/** 状态条的彩色状态点（与图谱一侧同一副面孔）。 */
const extractionDot = computed<{ cls: string; title: string }>(() => {
  switch (extractionStatus.value) {
    case "done":
      return { cls: "dot dot-green", title: "抽取完成" };
    case "running":
      return { cls: "dot dot-yellow", title: "抽取中" };
    case "pending":
      return { cls: "dot dot-yellow", title: "排队中" };
    case "failed":
      return { cls: "dot dot-red", title: "抽取失败" };
    default:
      return { cls: "dot dot-grey", title: "还没抽取" };
  }
});

/** 抽取状态的一句话（比图谱一侧的短：这一行还要放要点的进度）。 */
const extractionText = computed(() => {
  const status = extraction.value;
  switch (extractionStatus.value) {
    case "pending":
      // 自动抽取关着（缺省）、这一篇也不是读者点的：队列里没人会来抽它，说清楚。
      if (status && !status.manual && !status.autoExtract) {
        return "排队中·自动抽取已关";
      }
      return "抽取排队中";
    case "running":
      return `抽取中 ${status!.segmentsDone}/${status!.segmentsTotal}`;
    case "failed":
      return "抽取失败";
    case "done":
      return `已抽取 ${status!.triples} 条`;
    default:
      return "未抽取";
  }
});

/**
 * 抽取这一块的动作：没抽取 → 立即抽取本文；抽过 → 重新抽取；失败 → 重试抽取。
 * 读者点的这一下同时管脉络：这一篇还没有要点的节也标成手动节（v0.4.7：「自动生成要点」
 * 缺省关，点了才给这一篇生成）。
 */
const extractionAction = computed<{ act: "extract" | "reextract" | "retry"; label: string } | null>(
  () => {
    switch (extractionStatus.value) {
      case null:
        return { act: "extract", label: "立即抽取本文" };
      case "failed":
        return { act: "retry", label: "重试抽取" };
      case "done":
        return { act: "reextract", label: "重新抽取" };
      default:
        return null;
    }
  },
);

/** 按钮的悬停说明：读者点的这一下同时管图谱和脉络（v0.4.7：默认都不自动跑）。 */
const extractionTitle = computed(() => {
  switch (extractionAction.value?.act) {
    case "reextract":
      return "按当前内容重新抽取，新一轮的结果替换本文现在的三元组（你编辑过的保留）；脉络里还没生成的要点也一并生成";
    case "retry":
      return "重新排队抽取本文；脉络里还没生成的要点也一并生成";
    default:
      return "抽取本文的知识图谱，脉络里还没生成的要点也一并生成。手动触发：不点不会自动跑";
  }
});

function onExtractionAction(): void {
  const act = extractionAction.value?.act;
  if (act === "extract" || act === "retry") {
    extractNow();
  } else if (act === "reextract") {
    reextract();
  }
}

const digest = computed(() => (synced.value ? readerNav.digest : null));

/** 要点这一块还没有可生成的节（目录没就绪、或这篇没有要生成的节）。 */
const digestIdle = computed(() => digest.value === null || digest.value.total === 0);

/** 没配模型、还有节没生成：状态行给去设置的入口（术语、标记、关系照常）。 */
const needsModel = computed(() => {
  const readout = digest.value;
  return readout !== null && !readout.modelConfigured && readout.done < readout.total;
});

/**
 * 设置里的「自动生成要点」关着（五期 E-2/F6；v0.4.7 起缺省关）、还有节没生成、也没有谁在
 * 生成（读者点过的篇正在做时不提）：入口是同一个按钮，话不一样。
 */
const autoDigestOff = computed(() => {
  const readout = digest.value;
  return (
    readout !== null &&
    readout.modelConfigured &&
    readout.autoDigest === false &&
    (readout.manualPending ?? 0) === 0 &&
    readout.done < readout.total
  );
});

/**
 * 有没有谁在往后生成要点：开关开着，或者读者对这一篇点过、还有节在排队 / 在生成；
 * 没配模型、开关关着又没人点过，都没有。
 */
const digestGenerating = computed(() => {
  const readout = digest.value;
  if (!readout || !readout.modelConfigured) {
    return false;
  }
  // autoDigest 没给（老发布方 / 用例）按开着算，与以前一样。
  return (readout.autoDigest ?? true) || (readout.manualPending ?? 0) > 0;
});

const digestText = computed(() => {
  const readout = digest.value;
  if (readout === null || digestIdle.value || readout.done >= readout.total) {
    return "";
  }
  if (readout.failed > 0) {
    return `${readout.failed} 节要点生成失败`;
  }
  // 没配模型、或者「自动生成要点」关着时没有什么在生成：进度那一句不出，只留去设置的入口
  // （五期 E-2 真窗口预演时抓到「要点生成 0/20 · 配置模型后生成要点」并排出现）。
  if (needsModel.value || autoDigestOff.value) {
    return "";
  }
  if (readout.pending > 0) {
    return `要点生成 ${readout.done}/${readout.total}`;
  }
  return "";
});
</script>

<template>
  <div class="outline-pane" data-testid="outline-pane">
    <!-- 状态行：抽取状态（能用）· 要点生成的进度 / 去设置 -->
    <div class="op-status" data-testid="outline-status">
      <span
        class="op-dot"
        :class="extractionDot.cls"
        data-testid="outline-extraction-dot"
        :title="extractionDot.title"
      ></span>
      <span class="op-status-text" data-testid="outline-extraction-text">{{ extractionText }}</span>
      <button
        v-if="extractionAction"
        type="button"
        class="btn btn-ghost btn-sm op-action"
        :data-testid="`outline-${extractionAction.act}`"
        :title="extractionTitle"
        @click="onExtractionAction"
      >
        {{ extractionAction.label }}
      </button>
      <template v-if="digestText !== '' || needsModel || autoDigestOff">
        <span class="op-status-sep">·</span>
        <span v-if="digestText !== ''" class="op-status-text" data-testid="outline-digest-text">
          {{ digestText }}
        </span>
        <button
          v-if="needsModel || autoDigestOff"
          type="button"
          class="btn btn-ghost btn-sm op-action"
          data-testid="outline-digest-settings"
          @click="openSettings"
        >
          {{ autoDigestOff ? "自动生成要点已关 · 去设置" : "配置模型后生成要点" }}
        </button>
      </template>
    </div>
    <p v-if="actionError !== ''" class="meta-note op-note" data-testid="outline-action-error">
      {{ actionError }}
    </p>
    <p v-if="noteText !== ''" class="meta-note op-note" data-testid="outline-note">
      {{ noteText }}
    </p>
    <p v-else class="op-source mono" data-testid="outline-source">
      {{ sourceText }} · {{ spans.length }} 节
    </p>

    <ul
      v-if="spans.length > 0"
      ref="listEl"
      class="op-list"
      data-testid="outline-list"
      @wheel="noteUserScroll"
      @touchmove="noteUserScroll"
      @pointerdown="noteUserScroll"
    >
      <li
        v-for="row in rows"
        :key="row.key"
        class="op-item"
        :class="{ 'is-current': row.current, 'is-open': row.open }"
        :data-key="row.key"
        :data-level="row.level"
        :data-located="row.span.located"
      >
        <!-- 节一张卡（五期 UX2/B）：当前节 = 卡面（surface-1）+ 1px 边框 + 左缘 3px 强调条；
             非当前节的卡是透明的，只剩一行节名。卡头：节名（中文优先）+ 页码。点行展开收起，
             不跳走；页码是按钮，点了落到这一节开头。 -->
        <div
          class="op-row"
          :style="{ paddingLeft: `${CARD_PAD_X + row.level * INDENT_PX}px` }"
          role="button"
          tabindex="-1"
          :aria-expanded="row.open"
          :data-testid="`outline-item-${row.key}`"
          :data-page="row.span.page ?? undefined"
          @click="toggleRow(row.key)"
        >
          <span class="op-label" :title="row.label">{{ row.label }}</span>
          <button
            type="button"
            class="op-page mono"
            tabindex="-1"
            :disabled="row.span.page === null"
            :data-testid="`outline-page-${row.key}`"
            :title="
              row.span.page === null
                ? '目标页解析不出来'
                : `跳到第 ${row.span.page} 页 · ${row.label} 的开头`
            "
            @click.stop="jumpToSection(row.span)"
          >
            {{ row.span.page === null ? "—" : `p.${row.span.page}` }}
          </button>
        </div>
        <!-- 一级节折叠时也显示一句话小结，最多两行；小节折叠时只有节名和页码。 -->
        <div
          v-if="!row.open && row.level === 0 && row.summary !== ''"
          class="op-summary op-summary-clamp"
          role="button"
          tabindex="-1"
          :style="{ paddingLeft: `${CARD_PAD_X + row.level * INDENT_PX}px` }"
          :data-testid="`outline-summary-${row.key}`"
          :aria-expanded="false"
          @click="toggleRow(row.key)"
        >
          {{ row.summary }}
        </div>

        <!-- 展开块（当前节，或读者手动点开的节）：小结 → 要点 → 术语 → 全部关系。
             「我的标记」按主理人的意见（2026-12-30，v0.4.3 C 线第 3 条）不再显示——标记还在
             备注与底色那一侧，这里只少一个块，数据层没动。 -->
        <div
          v-if="row.open"
          class="op-detail"
          :style="{ paddingLeft: `${CARD_PAD_X + row.level * INDENT_PX}px` }"
          :data-testid="`outline-slot-${row.key}`"
        >
          <p
            v-if="row.summary !== ''"
            class="op-summary"
            :data-testid="`outline-summary-full-${row.key}`"
          >
            {{ row.summary }}
          </p>
          <!-- 没配模型、或者「自动生成要点」关着时没有什么在生成：不写「要点生成中…」（去设置的入口在状态行上）。 -->
          <p
            v-else-if="
              digestGenerating &&
              row.state &&
              row.state.status !== 'done' &&
              row.state.status !== 'failed'
            "
            class="meta-note op-pending"
            :data-testid="`outline-digest-pending-${row.key}`"
          >
            要点生成中…
          </p>

          <section v-if="row.points.length > 0" class="op-block" data-testid="outline-points">
            <h4 class="op-block-title">要点</h4>
            <!-- v0.4.3 C 线第 6 条：上限放宽到 8 条；前 5 条直接显示，第 6 条起折叠进
                 「展开更多」（与「全部关系」同一副面孔）。 -->
            <button
              v-for="(point, at) in row.points"
              v-show="at < POINTS_SHOWN || pointsOpen.has(row.key)"
              :key="at"
              type="button"
              class="op-point"
              tabindex="-1"
              :data-testid="`outline-point-${row.key}-${at}`"
              :title="
                pointPage(row, point) === ''
                  ? undefined
                  : `落到来源段（第 ${pointPage(row, point)} 页）`
              "
              @click="jumpToPoint(row, point)"
            >
              <span class="op-point-text">{{ point.text }}</span>
              <span class="op-point-page mono" data-testid="outline-point-page">
                {{ pointPage(row, point) || "…" }}
              </span>
            </button>
            <button
              v-if="row.points.length > POINTS_SHOWN"
              type="button"
              class="op-relations-toggle"
              tabindex="-1"
              :aria-expanded="pointsOpen.has(row.key)"
              :data-testid="`outline-points-toggle-${row.key}`"
              @click="togglePoints(row.key)"
            >
              展开更多（还有 {{ row.points.length - POINTS_SHOWN }} 条）
              <span class="op-chevron" aria-hidden="true">{{
                pointsOpen.has(row.key) ? "⌄" : "›"
              }}</span>
            </button>
          </section>

          <!-- 数据与结果（v0.4.3 C 线第 5 条）：数据集一行一条，结果 = 指标名 + 数值 + 出处；
               都是校验过的（名称/数值原样出自所标的段），点了落到出处段。 -->
          <section
            v-if="row.datasets.length > 0 || row.results.length > 0"
            class="op-block"
            data-testid="outline-data"
          >
            <h4 class="op-block-title">数据与结果</h4>
            <button
              v-for="(dataset, at) in row.datasets"
              :key="`d-${at}`"
              type="button"
              class="op-point"
              tabindex="-1"
              :data-testid="`outline-dataset-${row.key}-${at}`"
              :title="
                pointPage(row, { source: dataset.source }) === ''
                  ? undefined
                  : `落到出处段（第 ${pointPage(row, { source: dataset.source })} 页）`
              "
              @click="jumpToPoint(row, { text: dataset.name, source: dataset.source })"
            >
              <span class="op-point-text">数据集：{{ dataset.name }}</span>
              <span class="op-point-page mono" data-testid="outline-point-page">
                {{ pointPage(row, { source: dataset.source }) || "…" }}
              </span>
            </button>
            <button
              v-for="(result, at) in row.results"
              :key="`r-${at}`"
              type="button"
              class="op-point"
              tabindex="-1"
              :data-testid="`outline-result-${row.key}-${at}`"
              :title="
                pointPage(row, { source: result.source }) === ''
                  ? undefined
                  : `落到出处段（第 ${pointPage(row, { source: result.source })} 页）`
              "
              @click="
                jumpToPoint(row, {
                  text: `${result.metric} ${result.value}`,
                  source: result.source,
                })
              "
            >
              <span class="op-point-text">结果：{{ result.metric }} {{ result.value }}</span>
              <span class="op-point-page mono" data-testid="outline-point-page">
                {{ pointPage(row, { source: result.source }) || "…" }}
              </span>
            </button>
          </section>

          <section v-if="row.terms.length > 0" class="op-block" data-testid="outline-terms">
            <h4 class="op-block-title">术语</h4>
            <div class="op-terms">
              <button
                v-for="term in row.terms"
                :key="term.id"
                type="button"
                class="op-term"
                tabindex="-1"
                :title="`${termLabel(term)} · 落到它在本节的第一处出处`"
                @click="jumpToTerm(row, term)"
              >
                {{ termLabel(term) }}
              </button>
            </div>
          </section>

          <!-- 本节没有标记时这一块不出现；按主理人的意见（2026-12-30，v0.4.3 C 线第 3 条）
               脉络页不再显示「我的标记」——标记仍在备注/底色那一侧，数据层没动。 -->
          <!-- 关系默认折叠；展开后按谓词分组，每条可跳出处。只读：编辑、删除在「图谱」一侧。 -->
          <section v-if="row.relationCount > 0" class="op-block" data-testid="outline-relations">
            <button
              type="button"
              class="op-relations-toggle"
              tabindex="-1"
              :aria-expanded="relationsOpen.has(row.key)"
              :data-testid="`outline-relations-toggle-${row.key}`"
              @click="toggleRelations(row.key)"
            >
              全部关系 {{ row.relationCount }} 条
              <span class="op-chevron" aria-hidden="true">{{
                relationsOpen.has(row.key) ? "⌄" : "›"
              }}</span>
            </button>
            <div
              v-if="relationsOpen.has(row.key)"
              class="op-relations"
              data-testid="outline-relations-open"
            >
              <div v-for="group in row.relationGroups" :key="group.predicate" class="op-rel-group">
                <span class="op-rel-predicate">{{ group.predicate }}</span>
                <button
                  v-for="relation in group.rows"
                  :key="relation.id"
                  type="button"
                  class="op-rel-row"
                  tabindex="-1"
                  :title="`${relation.subject} ${relation.predicate} ${relation.object} · 跳到出处`"
                  @click="jumpToRelation(relation)"
                >
                  <span class="op-rel-text">{{ endOf(relation.subject, relation.subjectZh) }}</span>
                  <span class="op-rel-end">{{ endOf(relation.object, relation.objectZh) }}</span>
                  <span class="op-rel-page mono">p{{ relation.sourcePage }} ↗</span>
                </button>
              </div>
            </div>
          </section>

          <p
            v-if="row.state?.status === 'failed'"
            class="op-failed"
            data-testid="outline-digest-failed"
          >
            要点生成失败
            <span class="op-failed-sep">·</span>
            <button
              type="button"
              class="btn btn-ghost btn-sm op-action"
              tabindex="-1"
              :data-testid="`outline-digest-retry-${row.key}`"
              @click="retryDigest(row.key)"
            >
              重试
            </button>
          </p>
        </div>
      </li>
    </ul>
    <template v-else-if="synced && readerNav.spansReady && loadError === ''">
      <!-- 没有书签，页文本里也没认出标题（或版面还没建好：刚导入的文献打开一会儿才有）。 -->
      <p class="meta-note" data-testid="outline-empty">
        {{
          hasBookmarks
            ? "书签都解析不出目标页。"
            : "这篇没有 PDF 书签，也没从页文本里认出小节标题。"
        }}
      </p>
    </template>
  </div>
</template>

<style scoped>
.outline-pane {
  display: flex;
  flex-direction: column;
  gap: var(--space-1, 4px);
  min-height: 0;
  min-width: 0;
  flex: 1;
  overflow: hidden;
  padding: var(--space-2, 8px) var(--space-2, 8px) var(--space-3, 12px);
}

/* 状态行：放不下就换行，不横向溢出。 */
.op-status {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  min-width: 0;
  padding: 2px 4px;
  font-size: var(--text-xs, 12px);
  color: var(--fg-2);
}

.op-dot {
  flex: none;
  width: 8px;
  height: 8px;
}

.op-status-text {
  min-width: 0;
  overflow-wrap: anywhere;
}

.op-status-sep {
  color: var(--muted);
}

.op-action {
  min-width: 0;
  max-width: 100%;
  white-space: normal;
  text-align: left;
}

.op-source {
  flex: none;
  margin: 0;
  padding: 0 4px;
  font-size: var(--text-xs, 12px);
  color: var(--fg-2);
}

.op-note {
  margin: 0;
  padding: 0 4px;
}

/* 列表自己滚：状态行压在上面不跟着滚；跟随当前节时只改它的 scrollTop。 */
.op-list {
  list-style: none;
  margin: 0;
  padding: 0 2px 0 0;
  display: flex;
  flex-direction: column;
  /* 节一张卡：卡与卡之间留一点缝，当前节的卡面才看得出是一张卡 */
  gap: 3px;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
}

/* 节 = 一张卡（五期 UX2/B）：非当前节的卡透明无边；当前节的卡 = 卡面 + 1px 边框 + 左缘强调条 */
.op-item {
  position: relative;
  min-width: 0;
  border: 1px solid transparent;
  border-radius: 6px;
}

/* 当前节（跟着阅读滚动切换）：卡面 surface-1 + 1px 边框，节名加粗；其余节的卡透明不变淡。 */
.op-item.is-current {
  border-color: var(--border);
  background: var(--surface-warm);
}

/* 左缘 3px 强调条（只有当前节有；与正文上当前节标题的强调条同一个意思）：压在卡的左边框上 */
.op-item.is-current::before {
  content: "";
  position: absolute;
  left: -1px;
  top: 7px;
  bottom: 7px;
  width: 3px;
  border-radius: 2px;
  background: rgba(96, 165, 250, 0.95);
  pointer-events: none;
}

/* 卡头：节名 13px + 页码。点行展开收起，不跳走。 */
.op-row {
  display: flex;
  align-items: baseline;
  gap: var(--space-2, 8px);
  min-width: 0;
  width: 100%;
  padding: 6px 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--fg-2);
  font-family: inherit;
  font-size: var(--text-sm, 13px);
  font-weight: 400;
  line-height: 1.5;
  text-align: left;
  cursor: pointer;
  user-select: none;
  transition:
    color var(--motion-fast, 120ms) var(--ease-standard, ease),
    background-color var(--motion-fast, 120ms) var(--ease-standard, ease);
}

.op-row:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.op-row:hover {
  color: var(--fg);
  background: var(--surface);
}

/* 当前节的卡头不另上底色（卡面已经在卡上），节名 13px/600 */
.op-item.is-current > .op-row {
  background: transparent;
  color: var(--fg);
  font-weight: 600;
}

.op-item.is-current > .op-row:hover {
  background: var(--surface-hover);
}

.op-label {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

/* 页码：靠右、11px/500；用 fg-2 而不是 muted——muted 在浅色主题的卡面上只有 3.1:1（UX2/B 对比度） */
.op-page {
  flex: none;
  padding: 1px 5px;
  border: 1px solid transparent;
  border-radius: 4px;
  background: transparent;
  color: var(--fg-2);
  font-family: inherit;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.5;
  text-align: right;
  cursor: pointer;
}

.op-page:hover:not(:disabled) {
  color: var(--fg);
  border-color: var(--border);
  background: var(--surface);
}

.op-page:disabled {
  color: var(--fg-2);
  cursor: default;
}

/* 一句话小结 */
.op-summary {
  width: 100%;
  min-width: 0;
  margin: 0;
  padding: 0 10px 6px;
  border: none;
  background: transparent;
  color: var(--fg-2);
  font-family: inherit;
  font-size: var(--text-xs, 12px);
  font-weight: 400;
  line-height: 1.5;
  text-align: left;
  overflow-wrap: anywhere;
}

/* 折叠时最多两行，超出省略。 */
.op-summary-clamp {
  cursor: pointer;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}

/* 展开块 */
.op-detail {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 0 10px 8px;
}

.op-detail > :last-child {
  margin-bottom: 0;
}

.op-pending {
  margin: 0;
}

/* 卡内的分组标签（要点 / 数据与结果 / 术语）：11px/600 弱化色（fg-2：比条目的 fg 弱、两套主题都 ≥ 4.5:1），
   右边一道发丝线 */
.op-block-title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 2px 0 2px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.5;
  color: var(--fg-2);
}

.op-block-title::after {
  content: "";
  flex: 1 1 0;
  height: 1px;
  background: var(--border-soft);
}

/* 要点：一条一行，行尾页码；整条可点，落到来源段。 */
.op-point {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: baseline;
  gap: var(--space-2, 8px);
  width: 100%;
  padding: 3px 4px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--fg);
  font-family: inherit;
  font-size: var(--text-sm, 13px);
  font-weight: 400;
  line-height: 1.5;
  text-align: left;
  cursor: pointer;
}

.op-point:hover {
  background: var(--surface);
}

.op-point-text {
  min-width: 0;
  overflow-wrap: anywhere;
}

.op-point-text::before {
  content: "·";
  margin-right: 6px;
  color: var(--muted);
}

.op-point-page {
  flex: none;
  color: var(--fg-2);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  text-align: right;
}

/* 术语：排不下就折行 */
.op-terms {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

/* 术语 chip：12px */
.op-term {
  max-width: 100%;
  padding: 1px 7px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: transparent;
  color: var(--fg-2);
  font-family: inherit;
  font-size: 12px;
  font-weight: 400;
  line-height: 1.5;
  overflow-wrap: anywhere;
  cursor: pointer;
}

.op-term:hover {
  color: var(--fg);
  background: var(--surface);
}

/* 关系：默认折叠，展开后按谓词分组 */
.op-relations-toggle {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  padding: 3px 4px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--fg-2);
  font-family: inherit;
  font-size: var(--text-sm, 13px);
  font-weight: 400;
  line-height: 1.5;
  text-align: left;
  cursor: pointer;
  /* 一行：折了就不再是「默认折叠一行」 */
  white-space: nowrap;
}

.op-relations-toggle:hover {
  color: var(--fg);
  background: var(--surface);
}

.op-chevron {
  margin-left: auto;
  color: var(--muted);
}

.op-relations {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-left: 4px;
}

.op-rel-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

/* 关系组里的谓词 = 分组标签（11px/600 弱化色） */
.op-rel-predicate {
  font-size: 11px;
  font-weight: 600;
  line-height: 1.5;
  color: var(--fg-2);
}

.op-rel-row {
  display: grid;
  grid-template-columns: minmax(0, auto) auto minmax(0, 1fr) auto;
  align-items: baseline;
  gap: 4px;
  width: 100%;
  padding: 1px 4px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--fg);
  font-family: inherit;
  font-size: var(--text-sm, 13px);
  font-weight: 400;
  line-height: 1.5;
  text-align: left;
  cursor: pointer;
}

.op-rel-row:hover {
  background: var(--surface);
}

.op-rel-text {
  min-width: 0;
  overflow-wrap: anywhere;
}

.op-rel-end {
  min-width: 0;
  color: var(--fg-2);
  overflow-wrap: anywhere;
}

.op-rel-end::before {
  content: "→ ";
  color: var(--muted);
}

.op-rel-page {
  flex: none;
  color: var(--fg-2);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
}

.op-failed {
  margin: 0;
  font-size: var(--text-sm, 13px);
  line-height: 1.5;
  color: var(--danger);
}

.op-failed-sep {
  margin: 0 4px;
  color: var(--muted);
}
</style>
