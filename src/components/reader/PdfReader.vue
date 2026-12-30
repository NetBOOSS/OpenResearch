<script setup lang="ts">
/**
 * PDF 阅读器容器。
 * T4.1 加载与出图；T4.2 连续滚动/单页双模式、缩放与适宽、页码跳转、
 * ←/→/+/− 快捷键、按需渲染（视口外页面只占位不出图）。
 *
 * 性能打点：字节加载 / 文档解析 / 首页渲染 耗时写入隐藏 DOM（perf-timing）。
 */
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
  type CSSProperties,
} from "vue";
import PdfPage, { type RenderablePage } from "./PdfPage.vue";
import OutlineNode, { type OutlineNavItem } from "./OutlineNode.vue";
import SelectionContextMenu from "./SelectionContextMenu.vue";
import SearchBar from "./SearchBar.vue";
import AppIcon from "../common/AppIcon.vue";
import TranslateConfirm from "./TranslateConfirm.vue";
import TranslateOverlay from "./TranslateOverlay.vue";
import TranslationPinRail from "./TranslationPinRail.vue";
import TranslatedPageLayer, { type TranslatedBlockMark } from "./TranslatedPageLayer.vue";
import NoteEditor from "./NoteEditor.vue";
import NoteFlag from "./NoteFlag.vue";
import NotePin from "./NotePin.vue";
import type { NoteRecord } from "../../api/annotations";
import type { HighlightColor, HighlightRecord } from "../../api/highlights";
import type { PdfDocument } from "../../reader/pdfjs";
import { loadPdf } from "../../reader/pdfjs";
import {
  itemsToText,
  joinPages,
  type PageBounds,
  type PageTextIndex,
  pageTextIndex,
  type PageTextSource,
  type TextItem,
} from "../../reader/text";
import type { SearchItem } from "../../reader/textSearch";
import { createTextSearch } from "../../reader/useTextSearch";
import { matchTitleZh, segmentsOnPage } from "../../reader/outlineZh";
import { translateOutlineTitles } from "../../api/outline";
import {
  blockViewOf,
  buildPageLayouts,
  sliceByFraction,
  translationTextWithoutTables,
  type LayoutBlock,
  type PageLayout,
} from "../../reader/translateLayout";
import {
  mapRange,
  mapSelectionAcrossBlocks,
  type AlignmentBlock,
} from "../../reader/translationAlign";
import {
  anchorRect,
  clearMarks,
  endRectOf,
  lineTextOf,
  offsetsIntoQuote,
  pageTextOf as layerTextOf,
  placeAnchor,
  quoteRangeIntoPage,
  rangeOffsets,
  rectOf,
  resolveMarkOffsets,
  wrapRange,
} from "../../reader/textMarks";
import {
  concurrency,
  concurrencyError,
  includeTables,
  includeTablesError,
  jobCanStart,
  jobOf,
  jobProgress,
  jobProgressLabel,
  jobStartLabel,
  cancelTranslation,
  openTranslation,
  resyncTranslation,
  saveConcurrency,
  saveIncludeTables,
  startTranslation,
} from "../../ai/translationStore";
import { CONCURRENCY_CHOICES } from "../../api/translation";
import { hasActiveModelProvider } from "../../api/providers";
import type { PaperRecord } from "../../api/library";
import { countWords, estimateTranslationText } from "../../reader/translationEstimate";
import {
  closeSelectionTranslation,
  openPinnedTranslation,
  prefillFromSelection,
  registerReader,
  reportReaderPage,
  selection,
  selectionPins,
  translateSelection,
  useSelectionTranslations,
} from "../../ai/store";
import {
  NO_NOTE_COLOR,
  createNoteAt,
  createTextNote,
  isTextNote,
  loadNotes,
  moveNote,
  noteStore,
  noteUi,
  notesOf,
  removeNote,
  requestNoteFocus,
  saveNoteContent,
} from "../../reader/annotationStore";
import { knowledgeJump } from "../../reader/knowledgeStore";
import { clearReaderNav, publishReaderNav } from "../../reader/readerNav";
import { destPointOf, type DestPoint } from "../../reader/sectionMap";
import { useSectionEmphasis } from "./useSectionEmphasis";
import { useSectionOutline } from "./useSectionOutline";
// 知识跳转的落点（P5B3/E2；五期 UX2/A 重做底色定位）：在文本层 / 缓存页文本 / 版面里找命中与
// 它所在的段落，量出蓝框与底色的行矩形。
import {
  frameBoxOf,
  hitLineRects,
  landingTagOf,
  landingTierOf,
  nearestBlockFor,
  outsetRect,
  unionRects,
  LANDING_FRAME_BORDER,
  LANDING_FRAME_PAD,
  type LandingState,
  type PxRect,
} from "../../reader/knowledgeLanding";
import type { TextRange } from "../../reader/textMarks";
import {
  addHighlight,
  highlightsOf,
  highlightsOverlapping,
  highlightStore,
  loadHighlights,
  removeHighlight,
} from "../../reader/highlightStore";

const props = defineProps<{
  paper: PaperRecord;
  /** dev/性能实测通道：直接从 URL 取字节（绕过 Tauri IPC），仅浏览器调试用 */
  devSourceUrl?: string;
  /** 一打开就展开译文面板、直接开始整篇翻译（文献列表行尾菜单的「全文翻译」） */
  translateOnOpen?: boolean;
  /** 外部要的跳页（二期 E1/E2：引用芯片与 open_paper）；nonce 变一次跳一次。 */
  jump?: { page: number; nonce: number } | null;
  /**
   * 被设置页盖住（三期 R1/T4）：设置页铺在中间区上面，阅读器不卸载、版面不动，只是看不见。
   * 盖着时不响应快捷键（焦点在设置页的按钮 / 下拉框上，方向键不该翻底下这一页）。
   */
  covered?: boolean;
}>();

const emit = defineEmits<{
  close: [];
  /** 没配模型：确认浮层上的「去设置」要 App 打开独立设置页（v0.4.6/#8） */
  "open-settings": [];
}>();

// ---------- 跳页（引用芯片 / open_paper，二期 E1/E2）----------
// 文档还没加载完时先记下，加载完成再跳。见下方「加载」一节里的 watch（它要在 loading
// 之后建：挂载时就带着目标页的话，回调会立刻执行）。

// ---------- 加载 ----------
// pdf.js 对象必须 shallowRef：深度 reactive 代理会破坏其内部私有字段。
const pdfDoc = shallowRef<PdfDocument | null>(null);
let pdfDestroy: (() => Promise<void>) | null = null;
const loading = ref(true);
const errorMessage = ref("");
const openStart = ref<number | null>(null);
const perf = ref({ loadMs: 0, parseMs: 0, renderMs: 0 });

// 文档还没加载完时先记下的跳页请求（引用芯片 / open_paper，二期 E1/E2）。
let pendingJump: { page: number; nonce: number } | null = null;
watch(
  () => props.jump ?? null,
  (jump) => {
    if (jump === null) {
      return;
    }
    if (loading.value) {
      pendingJump = jump;
      return;
    }
    goToPage(jump.page);
  },
  // immediate：阅读器是因为跳转才换的这一篇时（App 按文献 id 重建阅读器），挂载那一刻
  // 目标页就已经在 props 里，不立刻看一眼就会丢。
  { immediate: true },
);

const perfSummary = computed(
  () =>
    `load=${perf.value.loadMs}ms parse=${perf.value.parseMs}ms render=${perf.value.renderMs}ms total=${
      perf.value.loadMs + perf.value.parseMs + perf.value.renderMs
    }ms`,
);

/** 页对象缓存（getPage 很轻，但避免重复解析）。 */
const pageCache = new Map<number, RenderablePage>();

async function getPage(pageNumber: number): Promise<RenderablePage> {
  const cached = pageCache.get(pageNumber);
  if (cached) {
    return cached;
  }
  const doc = pdfDoc.value;
  if (!doc) {
    throw new Error("文档未加载");
  }
  const page = (await doc.getPage(pageNumber)) as unknown as RenderablePage;
  pageCache.set(pageNumber, page);
  return page;
}

// ---------- 视图状态 ----------
/** 阅读模式：连续滚动 / 单页。 */
const mode = ref<"continuous" | "single">("continuous");
/** 手动缩放倍率。 */
const manualScale = ref(1.2);
/** 适宽模式（默认开；手动缩放后自动关闭）。 */
const fitWidth = ref(true);
/** 滚动容器内容宽（适宽计算用，随窗口缩放更新）。 */
const containerWidth = ref(0);
/** 基础页宽（第一页 scale=1 时的宽度）。 */
const basePageWidth = ref<number | null>(null);
/** 页码（1 起；打开时恢复上次阅读位置，超界钳制）。 */
const currentPageNumber = ref(1);
/** 页码跳转输入框。 */
const pageNumberInput = ref("");
/** 页码指示器被点了一下：换成输入框（原型工具条上只有 mono 的「3 / 9」，输入是点出来的）。 */
const editingPage = ref(false);
const pageInputEl = ref<HTMLInputElement | null>(null);

function startPageEdit() {
  editingPage.value = true;
  pageNumberInput.value = String(currentPageNumber.value);
  void nextTick(() => {
    pageInputEl.value?.focus({ preventScroll: true });
    pageInputEl.value?.select();
  });
}

function endPageEdit() {
  editingPage.value = false;
  pageNumberInput.value = "";
}

/** 输入框里按 Esc：不动页码，回到指示器（不让它冒到阅读器的快捷键上去）。 */
function cancelPageEdit(event: Event) {
  event.stopPropagation();
  endPageEdit();
}

const scrollEl = ref<HTMLElement | null>(null);

/** 实际渲染缩放：适宽 = 容器宽 / 基础页宽，否则手动倍率。 */
const effectiveScale = computed(() => {
  if (fitWidth.value && basePageWidth.value && containerWidth.value > 0) {
    return Math.max((containerWidth.value - 32) / basePageWidth.value, 0.3);
  }
  return manualScale.value;
});

const zoomPercent = computed(() => `${Math.round(effectiveScale.value * 100)}%`);

const pageCount = computed(() => pdfDoc.value?.numPages ?? 0);

/** 这一模式下该出图的页：连续滚动是全部页，单页模式只有当前页。 */
const renderedPages = computed(() =>
  mode.value === "single"
    ? [currentPageNumber.value]
    : Array.from({ length: pageCount.value }, (_, i) => i + 1),
);

// ---------- 适宽 ----------
let resizeObserver: ResizeObserver | null = null;

/**
 * 适宽跟着滚动区的宽度走。滚动区要等 PDF 加载完才渲染出来（v-else），之后还会随侧栏开关、
 * AI 栏收放变宽变窄，所以盯着模板 ref：元素出现就挂观察器，宽度变化就更新。
 *
 * 原先观察器是在 onMounted 里挂的，那时滚动区还不存在，从来没挂上，containerWidth 一直是 0，
 * 「适宽」一直回退成固定的手动倍率（按钮亮着，实际是 120%）；侧栏一开，页面就被挤出滚动区。
 *
 * 宽度为 0 是滚动区被藏起来了（对照视图），不是真的变窄：不记，页面比例也就不动。
 */
watch(scrollEl, (el) => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  containerWidth.value = el?.clientWidth ?? 0;
  if (el && typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => {
      const width = scrollEl.value?.clientWidth ?? 0;
      if (width > 0) {
        containerWidth.value = width;
      }
      // 窗口 / 侧栏变了宽度：知识跳转的落点按当前文本层重量一遍（五期 UX2/A）。
      scheduleLandingRelayout();
    });
    resizeObserver.observe(el);
  }
});

// ---------- 比例变化时保住阅读位置 ----------
/**
 * 比例一变（缩放按钮、侧栏开关改变了滚动区宽度、窗口缩放），每一页在文档里的高度都跟着变。
 * WebKit 没有浏览器的滚动锚定：scrollTop 按像素原样留着，看到的内容就跳到别处。
 * 这里自己锚定——记下滚动区顶端落在哪一页的第几个百分点，排版更新后把同一位置放回顶端。
 */
interface ReadingAnchor {
  page: number;
  /** 滚动区顶端在这一页里的相对位置（0 = 页首，1 = 页尾）。 */
  ratio: number;
}

/** 锚定带来的那一次滚动事件不改页码：它没有改变正在读的位置。 */
let anchorHoldUntil = 0;

function captureAnchor(): ReadingAnchor | null {
  const scroller = scrollEl.value;
  if (!scroller || scroller.clientHeight === 0 || landingPage !== null) {
    return null;
  }
  const top = scroller.getBoundingClientRect().top;
  for (const el of pageElements()) {
    const rect = el.getBoundingClientRect();
    if (rect.height === 0) {
      continue;
    }
    if (rect.top <= top && top < rect.bottom) {
      return { page: pageNumberOf(el), ratio: (top - rect.top) / rect.height };
    }
    if (rect.top > top) {
      // 顶端落在页间空隙上：以下一页的页首为准。
      return { page: pageNumberOf(el), ratio: 0 };
    }
  }
  return null;
}

function restoreAnchor(anchor: ReadingAnchor | null) {
  const scroller = scrollEl.value;
  const el = anchor ? pageElementOf(anchor.page) : null;
  if (!scroller || !anchor || !el) {
    return;
  }
  const rect = el.getBoundingClientRect();
  if (rect.height === 0) {
    return;
  }
  const want = rect.top + rect.height * anchor.ratio;
  scroller.scrollTop += want - scroller.getBoundingClientRect().top;
  anchorHoldUntil = performance.now() + 150;
}

watch(effectiveScale, async () => {
  if (mode.value !== "continuous") {
    return;
  }
  // 占位尺寸在 PdfPage 的 scale 监听里同步更新：等这一轮渲染落完再放回锚点，赶在浏览器绘制之前。
  const anchor = captureAnchor();
  await nextTick();
  restoreAnchor(anchor);
});

/** 对照栏开着吗：有固定下来的译文才开。 */
const pinRailOpen = computed(() => selectionPins.items.length > 0);

/** 点正文上「固定过的划线译文」的标记（三期 R4/T7）：那一条重新打开成翻译卡。 */
function onReaderClick(event: MouseEvent) {
  // 点在正文的空白上（滚动区底、页边、没字的纸面）：知识跳转留下的框和底色收掉（五期 UX2/A）。
  if (landing.value !== null && isBlankReaderClick(event)) {
    clearLanding();
    return;
  }
  const mark =
    event.target instanceof Element ? event.target.closest<HTMLElement>(".pin-mark") : null;
  const pinId = Number(mark?.dataset.pinId);
  if (!mark || !Number.isInteger(pinId)) {
    return;
  }
  const rect = mark.getBoundingClientRect();
  openPinnedTranslation(pinId, { left: rect.left, top: rect.top, bottom: rect.bottom });
}

/**
 * 这一下点在正文的空白上吗：落在滚动区里（滚动区自己的底、页盒、没字的纸面、文本层的空隙），
 * 但不在任何标记 / 按钮 / 备注 / 文字上。点在字上（文本层的片段）不算空白——那是划选、定位光标。
 */
function isBlankReaderClick(event: MouseEvent): boolean {
  const target = event.target;
  if (!(target instanceof Element)) {
    return false;
  }
  if (target === scrollEl.value) {
    return true;
  }
  if (!target.closest(".pdf-page")) {
    return false;
  }
  return (
    target.closest(
      "button, a, input, textarea, select, [data-text-mark], .textLayer span, .textLayer br, .note-pin, .note-flag-anchor, .note-pop, .ctx-menu, .hl-pop, .annotation-layer, .sec-title-bar",
    ) === null
  );
}

// ---------- 整篇译文（T6.5；M7 F6 分栏；三期 R3/T1 起默认是排版保真视图）----------
/** 译文开着吗（开着就是左原文右译文的并排双栏，R5-B/B1）。 */
const translateOpen = ref(false);

// ---------- 并排译文栏（R5-B/B1）：左=原文页，右=排版保真译文页 ----------
/** 右栏的滚动区（译文页那一栏；右栏不挂时为 null）。 */
const translateScrollEl = ref<HTMLElement | null>(null);
/** 右栏滚动区此刻的宽度：译文页的适宽比例跟着它走（左右两栏宽度可以不同）。 */
const translatePaneWidth = ref(0);
/** 左栏占阅读区宽度的比例，默认一半；分割条拖着改，两边都夹在 30%。 */
const SPLIT_MIN = 0.3;
const SPLIT_MAX = 0.7;
const translateSplit = ref(0.5);
const splitDragging = ref(false);

function clampSplit(ratio: number): number {
  return Math.min(Math.max(ratio, SPLIT_MIN), SPLIT_MAX);
}

/** 右栏在开吗：开着译文就开。 */
const translatePaneOpen = computed(() => translateOpen.value);

// ---------- 收起原文（五期 UX1/G1，owner 意见 5） ----------
/** 收起原文、译文全宽：全局记一份（与分割比例一样是视图习惯，不按文献分）。
 *
 *  收起不是卸载，也不是 display:none：左栏移出文档流、藏起来，但布局和宽度都不变
 *  （R4 同款「盖住而不是卸载」）。display:none 会拿掉布局盒——跳页（工具条翻页、书签、
 *  笔记）滚不动、页码跟踪没有视口可量，每条路径都得分支；藏着但保持布局，滚动容器
 *  一直活着，双向同步、页码跟踪、翻页 / 跳页照旧走左栏，一行不用分支。读者在译文栏
 *  读到哪，藏着的左栏就跟到哪；恢复并排时宽度没变，原文的滚动位置原样回来。 */
const ORIGINAL_COLLAPSED_KEY = "paper-reader.translate-original-collapsed";
const originalCollapsed = ref(
  (() => {
    try {
      return localStorage.getItem(ORIGINAL_COLLAPSED_KEY) === "1";
    } catch {
      return false;
    }
  })(),
);

function toggleOriginalCollapsed() {
  originalCollapsed.value = !originalCollapsed.value;
  try {
    localStorage.setItem(ORIGINAL_COLLAPSED_KEY, originalCollapsed.value ? "1" : "0");
  } catch {
    // 隐私模式：记不住就记不住，本次会话内还生效。
  }
  scheduleTranslateSync();
}

/** 左栏的宽度：并排时按分割比例；收起原文时移出文档流、不可见，宽度仍是那个比例。 */
const leftPaneStyle = computed<CSSProperties>(() => {
  if (!translatePaneOpen.value) {
    return {};
  }
  if (originalCollapsed.value) {
    // 绝对定位相对 .reader-body（它自己是 position: relative）：宽度取同一个比例，
    // 上下贴满，和在文档流里时一模一样大——页面不重排，滚动位置才有意义。
    return {
      position: "absolute",
      left: "0",
      top: "0",
      bottom: "0",
      width: `${(translateSplit.value * 100).toFixed(2)}%`,
      visibility: "hidden",
    };
  }
  return { flex: `0 0 ${(translateSplit.value * 100).toFixed(2)}%` };
});

/** 右栏（排版保真译文页）的缩放：按右栏自己的宽度适宽；还没量到宽度时先跟着左栏。 */
const translateScale = computed(() => {
  if (basePageWidth.value && translatePaneWidth.value > 0) {
    return Math.max((translatePaneWidth.value - 32) / basePageWidth.value, 0.3);
  }
  return effectiveScale.value;
});

/** 右栏宽度变了要重适宽；两栏各自的页面重新排版后，滚动位置按左栏对齐一次。 */
let translateResizeObserver: ResizeObserver | null = null;
watch(translateScrollEl, (el) => {
  translateResizeObserver?.disconnect();
  translateResizeObserver = null;
  translatePaneWidth.value = el?.clientWidth ?? 0;
  if (el && typeof ResizeObserver !== "undefined") {
    translateResizeObserver = new ResizeObserver(() => {
      translatePaneWidth.value = translateScrollEl.value?.clientWidth ?? 0;
      scheduleTranslateSync();
    });
    translateResizeObserver.observe(el);
  }
});

/**
 * 任一侧滚到哪、另一侧跟到哪（R6-B/D1：双向同步——owner 意见 1，原来只有左带右）。
 * 两栏的页面堆是同构的（同样的页序），按页对齐：主栏视口顶线压在哪一页的什么位置，
 * 随动栏就滚到它同一页的同一位置（见 alignedScrollTop）。文档不满一屏的那侧停在顶端。
 */
function syncPanes(master: "left" | "right") {
  const left = scrollEl.value;
  const right = translateScrollEl.value;
  if (!left || !right) {
    return;
  }
  const masterEl = master === "left" ? left : right;
  const follower = master === "left" ? right : left;
  const want = alignedScrollTop(masterEl, follower) ?? progressAlignedTop(masterEl, follower);
  // 已经在位（差不到 1px）就不动：少制造一次会冒回声的赋值。
  if (Math.abs(follower.scrollTop - want) < 1) {
    return;
  }
  // 这次赋值是程序带出来的：记下 follower 与它的目标位置，它随后冒出的滚动事件是回声，不反向联动。
  markPaneSyncEcho(master === "left" ? "right" : "left", want);
  follower.scrollTop = want;
}

/**
 * 按页对齐的目标位置。两栏的页面各自适宽，页高可以差一倍（原文栏窄、译文栏宽，或者
 * 原文收着时译文全宽——UX1/G1）；页间距和上下留白却是不随比例缩放的定值，所以「滚动
 * 进度比例」在这种时候会偏出大半页。这里以页为锚点分段线性映射：锚点串是文档起点、
 * 每页的页首与页尾、文档终点（滚动到底的位置），锚点之间按比例插值。
 * 量不到布局（页高为 0，测试环境）或两栏页数对不上时返回 null，调用方退回按进度比例。
 */
function alignedScrollTop(master: HTMLElement, follower: HTMLElement): number | null {
  const masterPages = master.querySelectorAll<HTMLElement>('[data-testid^="pdf-page-"]');
  const followerPages = follower.querySelectorAll<HTMLElement>('[data-testid^="pdf-page-"]');
  if (masterPages.length === 0 || masterPages.length !== followerPages.length) {
    return null;
  }
  const y = master.scrollTop;
  // 滚动原点（scrollTop = 0 的那一行）此刻的屏幕位置；页的 rect 减它就是内容坐标。
  const masterOrigin = master.getBoundingClientRect().top - master.scrollTop;
  const followerOrigin = follower.getBoundingClientRect().top - follower.scrollTop;
  // 主栏顶线落在 [from, to] 这一段的什么位置，随动栏就取对应段 [targetFrom, targetTo] 的同一位置。
  const between = (from: number, to: number, targetFrom: number, targetTo: number) => {
    const span = to - from;
    const ratio = span <= 0 ? 0 : Math.min(Math.max((y - from) / span, 0), 1);
    return targetFrom + ratio * (targetTo - targetFrom);
  };
  // 顺着锚点串往下走：文档起点、每页的页首与页尾。走到顶线所在的段就停——
  // 长文档滚动时的开销只与读到第几页有关，不必量完全部页。
  let source = 0;
  let target = 0;
  for (let index = 0; index < masterPages.length; index += 1) {
    const masterRect = masterPages[index]!.getBoundingClientRect();
    const followerRect = followerPages[index]!.getBoundingClientRect();
    if (masterRect.height <= 0 || followerRect.height <= 0) {
      return null;
    }
    for (const edge of ["top", "bottom"] as const) {
      const nextSource = masterRect[edge] - masterOrigin;
      const nextTarget = followerRect[edge] - followerOrigin;
      if (y <= nextSource) {
        return between(source, nextSource, target, nextTarget);
      }
      source = nextSource;
      target = nextTarget;
    }
  }
  // 最后一页之后：到文档终点（滚动到底的位置）。
  return between(
    source,
    Math.max(master.scrollHeight - master.clientHeight, source),
    target,
    Math.max(follower.scrollHeight - follower.clientHeight, target),
  );
}

/** 退路：按滚动进度（scrollTop 占最大可滚动量的比例）对齐；文档不满一屏的那侧停在顶端。 */
function progressAlignedTop(master: HTMLElement, follower: HTMLElement): number {
  const maxMaster = Math.max(master.scrollHeight - master.clientHeight, 0);
  const maxFollower = Math.max(follower.scrollHeight - follower.clientHeight, 0);
  return maxMaster <= 0 ? 0 : (master.scrollTop / maxMaster) * maxFollower;
}

/**
 * 防回环（R6-B/D1）：程序给某一侧赋 scrollTop 后，那一侧会冒一次滚动事件（回声）。
 * 两条判据，任一成立就当回声吞掉、不反向联动：
 * - 时间窗：程序赋值后 60ms 内这一侧的滚动事件都算回声（顺手兜住目标被滚到头的钳制：
 *   那种情况实际的 scrollTop 和给的值差着，下面的值判据认不出来）；
 * - 值：这一侧的 scrollTop 仍等于上一次程序赋给它的那个值——长平滑滚动（跳页、点书签）途中，
 *   引擎会把滚动事件攒到下一帧甚至更晚才冒出来，隔开 60ms 以上很常见；只按时间窗判，
 *   迟到的回声会被当成「读者滚了这一侧」，再把正在平滑滚动的那一侧拽回来，跳页就停在半路
 *   （五期 P5B2/D 真窗口取证撞到：并排里跳第 13 页，两栏停在 8–9 页）。
 * 不加回声续期：读者随后真去滚、滚到别的值上，照常联动，两栏不会互相带着停不下来。
 */
const paneEchoUntil: Record<"left" | "right", number> = { left: 0, right: 0 };
/** 上一次程序赋给各侧的 scrollTop 目标；null = 还没赋过。 */
const paneEchoTarget: Record<"left" | "right", number | null> = { left: null, right: null };
const PANE_ECHO_MS = 60;

function markPaneSyncEcho(side: "left" | "right", target: number) {
  paneEchoUntil[side] = performance.now() + PANE_ECHO_MS;
  paneEchoTarget[side] = target;
}

function isPaneEcho(side: "left" | "right", el: HTMLElement): boolean {
  if (performance.now() < paneEchoUntil[side]) {
    return true;
  }
  const target = paneEchoTarget[side];
  return target !== null && Math.abs(el.scrollTop - target) < 1;
}

/** 左栏（原文）滚了：不是回声就带着右栏走。 */
function onLeftPaneScroll() {
  if (!translatePaneOpen.value) {
    return;
  }
  const el = scrollEl.value;
  if (!el || isPaneEcho("left", el)) {
    return;
  }
  syncPanes("left");
}

/** 右栏（译文）滚了：不是回声就带着左栏走（R6-B/D1）。 */
function onRightPaneScroll() {
  const el = translateScrollEl.value;
  if (!el || isPaneEcho("right", el)) {
    return;
  }
  syncPanes("right");
}

/** 两栏的排版都落定之后再对齐（重适宽是异步的：先让 Vue 刷完 DOM 再量）。 */
function scheduleTranslateSync() {
  void nextTick(() => {
    if (translatePaneOpen.value) {
      syncPanes("left");
    }
  });
}

// 右栏开合、两栏各自的比例变化：都以左栏为准对齐一次。
watch([translatePaneOpen, translateScale, effectiveScale], () => scheduleTranslateSync());

/** 拖分割条：比例跟着指针走（夹在 30%–70%）；松手（或取消）结束。 */
function onSplitterPointerDown(event: PointerEvent) {
  if (!(event.currentTarget instanceof HTMLElement)) {
    return;
  }
  event.currentTarget.setPointerCapture?.(event.pointerId);
  splitDragging.value = true;
}

function onSplitterPointerMove(event: PointerEvent) {
  if (!splitDragging.value) {
    return;
  }
  const body = translateScrollEl.value?.closest<HTMLElement>(".reader-body");
  const rect = body?.getBoundingClientRect();
  if (!rect || rect.width <= 0) {
    return;
  }
  translateSplit.value = clampSplit((event.clientX - rect.left) / rect.width);
}

function onSplitterPointerUp() {
  if (splitDragging.value) {
    splitDragging.value = false;
    scheduleTranslateSync();
  }
}

/** 各页的文字、段落锚点和页面范围：全文提取过一次才有。 */
let pageIndex: PageTextIndex[] | null = null;
/** 各页的原文素材（文字片段 + 页面范围）：排版保真的段落几何从这里来（R3/T1）。 */
let pageSources: PageTextSource[] | null = null;
/** 全文抽完的信号（五期 E-2）：pageSources 是普通变量，脉络页的节范围靠这个计数器知道素材有了。 */
const layoutRevision = ref(0);

/**
 * 每页的排版保真块（段落几何 + 段落 ↔ 翻译段的对位）。段落几何来自全文提取，
 * 对位取决于翻译段的原文，所以段落原文变了要重建；段落状态与译文变了不用重建
 * （覆盖层按 segmentIndex 现取现用）。
 */
const translateLayouts = shallowRef<Map<number, PageLayout>>(new Map());

function rebuildTranslateLayouts() {
  if (pageSources === null) {
    translateLayouts.value = new Map();
    return;
  }
  translateLayouts.value = new Map(
    buildPageLayouts(
      pageSources,
      translationJob.segments.map((segment) => segment.sourceText),
      { includeTables: includeTables.value },
    ).map((page) => [page.pageNumber, page]),
  );
}

function pageLayoutOf(pageNumber: number): PageLayout | undefined {
  return translateLayouts.value.get(pageNumber);
}

// 「包含表格翻译」开关（R5-B/B2；R7/F6 起也管图表标题）：开了之后表格段与图表题也出译文块——版面要按它重建。
watch(includeTables, () => rebuildTranslateLayouts());

/**
 * 工具栏「全文翻译」：只开 / 收并排译文栏，不发请求（发请求的是译文条上的
 * 「翻译全文 / 重新翻译」，那两颗先弹确认，见 askTranslate）。收着时点一下展开，
 * 开着时点一下收起。
 */
function toggleTranslateView() {
  if (translateOpen.value) {
    closeTranslation();
    return;
  }
  void openTranslationPane().then(() => {
    // 缓存全译完了、却对不上现在的切段规则时（P5B2/C1），接着把差的那几段译掉。
    if (translateOpen.value) {
      void resyncTranslation(props.paper.id, translationTextOf);
    }
  });
}

/** 收起译文。 */
function closeTranslation() {
  translateOpen.value = false;
}

/** 这篇文献的翻译任务状态（段落缓存、进度）。 */
const translationJob = jobOf(props.paper.id);

// ---------- 排版保真的工具条（三期 R3/T1）：进度、开始、视图切换 ----------
const inplaceProgress = computed(() => jobProgress(translationJob));
const inplaceCanStart = computed(() => jobCanStart(translationJob));
const inplaceStartLabel = computed(() => jobStartLabel(translationJob));
const inplaceProgressLabel = computed(() =>
  translationJob.cancelling ? "正在取消…" : jobProgressLabel(translationJob),
);

// ---------- 整篇翻译的确认浮层（v0.4.6/#8） ----------
/** 全文词数（确认浮层报数用）：全文抽出来时更新。 */
const fullTextWords = ref(0);

/** 浮层现在问的是哪一件事：开始翻 / 重译 / 没配模型去设置；null = 关着。 */
const translateAskKind = ref<"translate" | "restart" | "settings" | null>(null);
/** 贴着哪一颗按钮摆（工具栏的「全文翻译」或译文条上的开始 / 重新翻译）。 */
const translateAskAnchor = shallowRef<HTMLElement | null>(null);
/** 确认键按下去到请求真正发出之间：连点只发一次。 */
const translateConfirmBusy = ref(false);
/** 译文条上的开始按钮：从文献列表「全文翻译」进来时，确认浮层贴在它旁边。 */
const translateStartButton = ref<HTMLButtonElement | null>(null);

const translateDoneCount = computed(
  () => translationJob.segments.filter((segment) => segment.status === "done").length,
);
const translateRemainingCount = computed(
  () => translationJob.segments.filter((segment) => segment.status !== "done").length,
);

const translateAskMessage = computed(() => {
  const pages = pageCount.value > 0 ? `${pageCount.value} 页` : "页数待定";
  const words =
    fullTextWords.value > 0 ? `约 ${fullTextWords.value.toLocaleString("en-US")} 词` : "词数待定";
  const base = `共 ${pages}、${words}，${estimateTranslationText(fullTextWords.value, concurrency.value)}。`;
  if (translateAskKind.value === "translate" && translateDoneCount.value > 0) {
    return `${base}已译 ${translateDoneCount.value} 段，这次只译剩下的 ${translateRemainingCount.value} 段。`;
  }
  return base;
});

/** 已译过、又要重来：明确说会覆盖旧译文（只有「重新翻译」会覆盖）。 */
const translateAskWarning = computed(() =>
  translateAskKind.value === "restart" && translateDoneCount.value > 0
    ? `这篇已有 ${translateDoneCount.value} 段译文，重新翻译会把它们全部覆盖。`
    : "",
);

/**
 * 打开并排译文栏：只读缓存、抽全文，不发起翻译。发不发请求由调用方在读完缓存后决定
 * （确认浮层确认之后才开始；缓存全译完只是看）。
 */
async function openTranslationPane(): Promise<void> {
  translateOpen.value = true;
  // 放置备注要点的是 PDF 页面，地方变小了就先退出放置模式。
  annotateMode.value = false;
  // 读翻译缓存；再把全文要来（版面的段落几何靠它；页级缓存那条路通常已经抽完，立即返回）。
  await openTranslation(props.paper.id).catch(() => undefined);
  void fullTextOf().catch(() => undefined);
}

/**
 * 点了会发整篇翻译请求的按钮（v0.4.6/#8）：先弹按钮旁的确认浮层。
 * 没配模型不问「翻译全文？」，直接换成「去设置」那一块浮层；正在跑则什么都不做（不并发）。
 */
async function askTranslate(kind: "translate" | "restart", anchor: HTMLElement) {
  if (translationJob.translating || translationJob.loading || translateConfirmBusy.value) {
    return;
  }
  if (kind === "translate" && translationJob.segments.length === 0) {
    // 第一次翻也要报「已译几段」：先把缓存读出来（有的话）。
    await openTranslation(props.paper.id).catch(() => undefined);
    if (translationJob.translating) {
      return;
    }
  }
  // 全文在后台抽着；浮层先出来，词数到了会自己补上。
  void fullTextOf().catch(() => undefined);
  if (!(await hasActiveModelProvider())) {
    translateAskKind.value = "settings";
    translateAskAnchor.value = anchor;
    return;
  }
  translateAskKind.value = kind;
  translateAskAnchor.value = anchor;
}

function closeTranslateAsk() {
  translateAskKind.value = null;
  translateAskAnchor.value = null;
}

/** 没配模型那块浮层上的「去设置」：App 打开独立设置页。 */
function openTranslateSettings() {
  closeTranslateAsk();
  emit("open-settings");
}

/** 确认浮层上的「翻译 / 重新翻译 / 去设置」。 */
async function confirmTranslateAsk() {
  const kind = translateAskKind.value;
  if (kind === null || translateConfirmBusy.value) {
    return;
  }
  translateConfirmBusy.value = true;
  closeTranslateAsk();
  try {
    if (kind === "settings") {
      emit("open-settings");
      return;
    }
    if (kind === "translate") {
      await openTranslationPane();
      if (!translateOpen.value || translationJob.translating) {
        return;
      }
      if (jobCanStart(translationJob)) {
        await startTranslation(props.paper.id, translationTextOf);
      } else {
        // 展开后缓存读出来发现全译完（或对不上切段）：走对账，不重复发整篇。
        await resyncTranslation(props.paper.id, translationTextOf);
      }
      return;
    }
    await startTranslation(props.paper.id, translationTextOf, { overwrite: true });
  } finally {
    translateConfirmBusy.value = false;
  }
}

function onInplaceConcurrencyChange(event: Event) {
  void saveConcurrency(Number((event.target as HTMLSelectElement).value));
}

/** 「包含表格翻译」开关（R5-B/B2）：翻了之后版面按新开关重建（见上方 watch）。 */
function toggleIncludeTables() {
  void saveIncludeTables(!includeTables.value);
}

/**
 * 送译的全文（R5-B 验收修正）：表格不译（默认）时把表格段剔掉——表格区域不产生翻译
 * 请求（省 token），译文页保持原文；开了「包含表格」才照常送译。页级缓存（cachePageTexts）
 * 与对话上下文仍用完整全文（fullTextOf），别处不受影响。
 */
async function translationTextOf(): Promise<string> {
  const full = await fullTextOf();
  if (includeTables.value || pageSources === null) {
    return full;
  }
  const filtered = translationTextWithoutTables(pageSources);
  // 全篇剔完只剩空白（整篇都是表格的极端情形）：退回全文，别把段落缓存清空。
  return filtered.trim() === "" ? full : filtered;
}

/** 译文条上的「翻译全文」：先确认（v0.4.6/#8），确认才发请求。 */
function startInplaceTranslation(event: MouseEvent) {
  if (translationJob.translating) {
    return;
  }
  void askTranslate("translate", event.currentTarget as HTMLElement);
}

/** 丢掉缓存重跑整篇：先确认会覆盖旧译文，进度和完成状态继续复用同一条任务反馈。 */
function restartInplaceTranslation(event: MouseEvent) {
  if (translationJob.translating) {
    return;
  }
  void askTranslate("restart", event.currentTarget as HTMLElement);
}

/** 翻译中那颗按钮点下去是取消：已译完的页留在缓存里，后面排着的段不再发。 */
function cancelInplaceTranslation() {
  void cancelTranslation(props.paper.id);
}

// 译文段落变了（第一次切好段、重译后重读缓存）：排版保真的对位跟着重建。
watch(
  () => translationJob.segments.map((segment) => segment.sourceText).join("\u0000"),
  () => {
    rebuildTranslateLayouts();
  },
);

// ---------- 备注（T7.1 / T7.2；M7 F4 放置模式；R1/T3 列表在工具箱备注标签；三期 R4/T5 图钉 / 行尾角标 / 底色）----------
/**
 * 放置模式：工具栏点「备注」或工具箱备注面板点「新增备注」进入，页面上的光标变成十字；
 * 在页面上点一下，那个位置钉上一枚图钉并打开输入浮层。放一条就退出（不再连续点着插入）；
 * Esc 或再点工具栏也可以退出。
 *
 * 三期 R4/T5 起备注分两种形态（原型 page-7）：位置备注 = 图钉（26px，可拖），文字备注 =
 * 选区末尾的行尾角标（偏移是页文本层的字符偏移，见 reader/textMarks.ts）。两种都不带色板，
 * 悬停出预览卡，编辑走同一款输入浮层。底色（highlights）是独立的东西：只给文字上色，
 * 走选区右键菜单，增删改都不碰备注。
 */
const annotateMode = ref(false);

/** 还没存库的新位置备注：点页面后钉在那个位置的图钉。 */
interface NoteDraft {
  page: number;
  x: number;
  y: number;
  /** 正在存库：这时先不收起，等结果 */
  saving: boolean;
}

const noteDraft = ref<NoteDraft | null>(null);

/** 草稿图钉用的假 id：真正的 id 要等存库之后才有。 */
const DRAFT_NOTE_ID = -1;

const draftNote = computed<NoteRecord | null>(() => {
  const draft = noteDraft.value;
  if (!draft) {
    return null;
  }
  return {
    id: DRAFT_NOTE_ID,
    paperId: props.paper.id,
    page: draft.page,
    anchorType: "position",
    posX: draft.x,
    posY: draft.y,
    color: NO_NOTE_COLOR,
    content: "",
    textStart: null,
    textEnd: null,
    textQuote: "",
    side: "original",
    createdAt: "",
  };
});

/**
 * 还没存库的新文字备注：右键菜单 / 选区浮条的「添加备注」。
 * `start` / `end` 是选区在该页文本层里的字符偏移；`x` / `y` 是选区行尾在页面里的像素位置
 * （输入浮层挂在那里）。
 */
interface TextNoteDraft {
  page: number;
  start: number;
  end: number;
  quote: string;
  x: number;
  y: number;
  /** 正在存库：这时先不收起，等结果 */
  saving: boolean;
}

const textDraft = ref<TextNoteDraft | null>(null);

/** 正在编辑的已有备注（同一时间只有一条）：它的输入浮层开着。 */
const editingNoteId = ref<number | null>(null);
const noteSaving = ref(false);
const editingNote = computed(
  () => notes.value.find((note) => note.id === editingNoteId.value) ?? null,
);

/** 从侧栏跳过来时闪一下的那条。 */
const highlightNoteId = ref<number | null>(null);
let highlightTimer: ReturnType<typeof setTimeout> | null = null;
let jumpTimer: ReturnType<typeof setTimeout> | null = null;

const notes = computed(() => notesOf(props.paper.id));
/** 这篇文献的底色（三期 R4/T5）：画在文本层里，与备注无关。 */
const highlights = computed(() => highlightsOf(props.paper.id));

// ---------- 工具箱备注面板发来的动作（R1/T3，信号见 annotationStore.noteUi） ----------
// 面板点「新增备注」：进入放置模式（与工具栏按钮同一条路径）。
watch(
  () => noteUi.placeNonce,
  () => {
    if (!annotateMode.value) {
      toggleAnnotateMode();
    }
  },
);
// 面板点某条备注：翻到那一页并高亮（只认当前文献的；面板也只列当前文献的）。
watch(
  () => noteUi.jump,
  (request) => {
    if (request !== null && request.note.paperId === props.paper.id) {
      jumpToNote(request.note);
    }
  },
);

// ---------- 知识跳转的落点（四期 M2 建；五期第 3 批 E 线 P5B3/E2 升级到段；五期 UX2/A 重做）----------
// 「脉络」点节名 / 要点 / 术语 / 关系、「知识」标签 / 3D 全屏点「跳出处」、科研大脑详情的来源行，
// 都发 knowledgeJump：翻到那一页，把命中的原文滚到视口中间，滚动停下之后正文上留下两样东西，
// 一直留到下一次跳转、点正文空白、Esc、换文献：
// - 蓝框：框住命中文字块（版面块，2px 线 + 3px 内边距）；
// - 底色：只染条目指向的那一句 / 范围——按当前文本层量出的行矩形，跨行一行一个，multiply 14%
//   （黑字压不糊，白纸染成浅蓝）。
// 两样都画在页盒里（正文文档坐标系）：跟着滚动、缩放、翻页走；滚动、缩放、并排开关、重排、
// 字体加载之后按当前文本层重量一遍（rAF 合并，不存像素坐标）。文本层还没按当前比例重画出来
// 的时候先不画（不然底色落在旧位置上，就是残影）。三档降级：文本层里找到命中是 hit；只有缓存
// 页文本认出了段是 paragraph（只画框，标「定位到段」）；只剩页是 page（框页首块，标「定位到页」）；
// 这一页连版面块都没有就什么都不画、提示「未找到出处」。纯视觉提示，不碰备注 / 底色的标记。
watch(
  knowledgeJump,
  (request) => {
    if (request === null || request.paperId !== props.paper.id) {
      return;
    }
    // 接下了就从总线上摘掉：换篇后阅读器重新挂载时不重放上一次的。
    knowledgeJump.value = null;
    // 阅读器刚挂载（下面的 immediate）时，这一段要用的东西还没初始化完：让出一拍再落地。
    void Promise.resolve().then(() => landKnowledgeJump(request.page, request.text));
  },
  // immediate：从科研大脑跳到另一篇文献时，请求先于阅读器发出——App 打开那一篇、阅读器
  // 重新挂载的那一刻请求已经在总线上，不等「变化」这一下就永远接不到。
  { immediate: true },
);

/**
 * 这一次落地的状态（与像素无关）：
 * - landing：落在哪一页、哪一档、命中在哪（文本层偏移 + 原文）——重量时拿它按当前文本层重新对位；
 * - landingShown：滚动停下之前是 false（框和底色都隐形，只当滚动目标），停下才亮；
 * - landingView：重量出来的页内像素（框、每行的底色、滚动目标），不缓存——每次触发都重量。
 * 新的一次跳转一开始就 clearLanding（旧高亮立刻清）；中途又来一次，前一次靠 token 作废。
 */
const landing = shallowRef<LandingState | null>(null);
const landingShown = shallowRef(false);
const landingView = shallowRef<LandingView | null>(null);
/** 「未找到出处」的提示（阅读区顶部，几秒后自己收）；空串不显示。 */
const landingNotice = ref("");
let landingNoticeTimer: ReturnType<typeof setTimeout> | null = null;
let landingToken = 0;

interface LandingView {
  page: number;
  frame: PxRect | null;
  /** 底色：命中范围此刻的行矩形（一行一个）。 */
  tints: PxRect[];
  /** 滚动目标（隐形的）：hit 是底色那几行的外接框，paragraph / page 是框。 */
  probe: PxRect | null;
}

/** 等滚动停稳：每 60ms 量一次，至少等 180ms（给平滑滚动起步），最多 1.5 秒。 */
const LANDING_STEP_MS = 60;
const LANDING_MIN_MS = 180;
const LANDING_MAX_MS = 1500;
/** 那一页没在视口里时要等它渲染出文本层，最多等这么久。 */
const LANDING_RENDER_MS = 5000;
/** 「未找到出处」停留的时长。 */
const LANDING_NOTICE_MS = 3200;

/** 清掉这一次的落点（框、底色、滚动目标一起没了）。 */
function clearLanding(): void {
  landing.value = null;
  landingShown.value = false;
  landingView.value = null;
}

function showLandingNotice(text: string): void {
  landingNotice.value = text;
  if (landingNoticeTimer !== null) {
    clearTimeout(landingNoticeTimer);
  }
  landingNoticeTimer = setTimeout(() => {
    landingNoticeTimer = null;
    landingNotice.value = "";
  }, LANDING_NOTICE_MS);
}

/** 落点的标签：只有降级的两档才标（hit 的框和底色已经说明落在哪）。 */
const landingTag = computed(() => (landing.value ? landingTagOf(landing.value.tier) : ""));

// 卸载：清落点、让还在等的那一次作废（等它的计时器最多再跳一拍就停）。
onBeforeUnmount(() => {
  landingToken += 1;
  clearLanding();
  if (landingNoticeTimer !== null) {
    clearTimeout(landingNoticeTimer);
  }
});
// 卸载时把报给「脉络」的读数收走（P5B3/E3）：挂在自己的区域里，不并进下面共用的卸载钩子。
onBeforeUnmount(() => clearReaderNav(props.paper.id));
// 换文献：上一次的落点不带走。
watch(() => props.paper.id, clearLanding);

/** 这一页现挂着的文本层（单页模式下换页会留下上一层：已从文档里摘掉的不算）。 */
function liveLayerOf(page: number): HTMLElement | null {
  const layer = textLayers.get(page);
  return layer?.isConnected ? layer : null;
}

/** 每 LANDING_STEP_MS 问一次 condition；这次落地已被新的一次顶掉、或到时限就不再等。 */
function landingWait(
  alive: () => boolean,
  condition: () => boolean,
  timeout: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const tick = () => {
      if (!alive()) {
        resolve(false);
        return;
      }
      if (condition()) {
        resolve(true);
        return;
      }
      if (performance.now() - startedAt >= timeout) {
        resolve(false);
        return;
      }
      setTimeout(tick, LANDING_STEP_MS);
    };
    tick();
  });
}

/**
 * 等一次平滑滚动到位：盯目标的位置，连续两拍不动、或已经落在视口中间，就算到了。
 * 平滑滚动没有统一的「滚完」事件（scrollend 要新系统才一定有）。
 */
function landingSettled(alive: () => boolean, target: HTMLElement): Promise<void> {
  return new Promise((resolve) => {
    let last: number | null = null;
    let still = 0;
    let waited = 0;
    const tick = () => {
      if (!alive()) {
        resolve();
        return;
      }
      const rect = target.getBoundingClientRect();
      waited += LANDING_STEP_MS;
      still = last !== null && Math.abs(rect.top - last) < 1 ? still + 1 : 0;
      last = rect.top;
      const port = scrollEl.value?.getBoundingClientRect();
      const centered =
        !port || Math.abs((rect.top + rect.bottom) / 2 - (port.top + port.height) / 2) < 24;
      if ((waited >= LANDING_MIN_MS && (centered || still >= 2)) || waited >= LANDING_MAX_MS) {
        resolve();
        return;
      }
      setTimeout(tick, LANDING_STEP_MS);
    };
    setTimeout(tick, LANDING_STEP_MS);
  });
}

/**
 * 这一页此刻的渲染比例与页面在页盒里的偏移：量页面的实际宽度（比用 effectiveScale 稳，
 * 适宽之后也是对的）；量不出（没排版的测试环境）就按 effectiveScale。
 */
function renderedScaleOf(
  host: HTMLElement,
  layout: PageLayout,
): { scale: number; offsetX: number; offsetY: number } {
  const paper = (host.querySelector(".page-placeholder") as HTMLElement | null) ?? host;
  const paperRect = paper.getBoundingClientRect();
  const base = host.getBoundingClientRect();
  return {
    scale:
      paperRect.width > 0 && layout.pageWidth > 0
        ? paperRect.width / layout.pageWidth
        : effectiveScale.value,
    offsetX: paperRect.left - base.left,
    offsetY: paperRect.top - base.top,
  };
}

/**
 * 文本层是不是按当前比例画的那一层：PdfPage 画文本层时把总缩放写在它的 --total-scale-factor 上，
 * 缩放之后新的一层还没出来时旧层的字都还在，但位置已经是旧比例的——拿它量底色就落在旧位置
 * （残影）。量不出比例（没排版的测试环境）当作是新的。
 */
function layerIsCurrent(
  layer: HTMLElement,
  host: HTMLElement,
  layout: PageLayout | undefined,
): boolean {
  // 画新层的那一刻 PdfPage 先把挂载点清空（replaceChildren）再摆新片段：中间这一拍层是空的，
  // 拿它量底色就是空的——当作旧层，等 onTextLayer 再量。
  if (layerTextOf(layer).trim() === "") {
    return false;
  }
  const declared = layer.style.getPropertyValue("--total-scale-factor");
  const value = declared === "" ? NaN : Number.parseFloat(declared);
  if (!Number.isFinite(value) || value <= 0) {
    return true;
  }
  const scale = layout ? renderedScaleOf(host, layout).scale : effectiveScale.value;
  return Math.abs(scale - value) < 0.01;
}

const rectStyle = (rect: PxRect): Record<string, string> => ({
  left: `${rect.left}px`,
  top: `${rect.top}px`,
  width: `${rect.width}px`,
  height: `${rect.height}px`,
});

/**
 * 按当前文本层重量一遍：框从版面块（按此刻的渲染比例换算）来；底色从文本层里命中范围此刻的
 * 行矩形来；滚动目标是底色的外接框（hit）或框（另两档）。页还没出图、或 hit 档的文本层还是旧
 * 比例的：先不画（view 置空），等 onRendered / onTextLayer 再量。
 */
function relayoutLanding(): void {
  const state = landing.value;
  if (state === null) {
    landingView.value = null;
    return;
  }
  const host = pageElementOf(state.page);
  if (!host || host.dataset.rendered !== "true") {
    landingView.value = null;
    return;
  }
  const layout = pageLayoutOf(state.page);
  const layer = liveLayerOf(state.page);
  const current = layer !== null && layerIsCurrent(layer, host, layout);
  if (state.tier === "hit" && !current) {
    landingView.value = null;
    return;
  }
  const scale = layout ? renderedScaleOf(host, layout).scale : effectiveScale.value;
  const tints = state.tier === "hit" && layer ? hitLineRects(layer, state, host) : [];
  const near = unionRects(tints);
  let frame: PxRect | null = null;
  if (state.tier === "page") {
    frame = frameBoxOf(layout, layout?.blocks[0], host, effectiveScale.value);
  } else if (state.tier === "paragraph") {
    frame = frameBoxOf(
      layout,
      nearestBlockFor(layout, state.text, null, scale),
      host,
      effectiveScale.value,
    );
  } else {
    // 命中的块：版面里包含这段原文、离命中最近的那一块，并把命中那几行并进来（框一定框得住字）；
    // 版面里对不上就拿底色那几行的外接框。
    frame =
      frameBoxOf(
        layout,
        nearestBlockFor(layout, state.text, near, scale),
        host,
        effectiveScale.value,
        near,
      ) ?? (near ? outsetRect(near, LANDING_FRAME_PAD + LANDING_FRAME_BORDER) : null);
  }
  landingView.value = {
    page: state.page,
    frame,
    tints,
    // 滚动目标：底色那几行的外接框；量不出底色（没排版的测试环境）就滚框。
    probe: near ?? frame,
  };
}

let landingRelayoutFrame = 0;

/** 把落点重量一遍（rAF 合并：一拍里来的几个触发只量一次）。没有落点就什么都不做。 */
function scheduleLandingRelayout(): void {
  if (landing.value === null || landingRelayoutFrame !== 0) {
    return;
  }
  landingRelayoutFrame = requestAnimationFrame(() => {
    landingRelayoutFrame = 0;
    relayoutLanding();
  });
}

// 缩放：页面马上按新比例重排，旧文本层的字就落在旧位置上——先把框和底色收掉，等新的一层
// 画好（onTextLayer）再按它重量。落地流程本身不作废。
watch(effectiveScale, () => {
  landingView.value = null;
});
// 并排开关、版面重排：重量一次（框从版面来，版面换了框也得换）。
watch([translatePaneOpen, translateLayouts], scheduleLandingRelayout);

/**
 * 一次知识跳转的落地：等文献加载完 → 那一页不在视口里就先翻过去、等文本层画出来 →
 * 定档（hit / paragraph / page）→ 摆好隐形的框和底色当滚动目标 → 滚到视口中间、停稳 → 亮。
 * 中途又来一次新的跳转，这一次就地作废（token 对不上）。
 */
async function landKnowledgeJump(page: number, text: string): Promise<void> {
  const token = ++landingToken;
  const alive = () => token === landingToken;
  // 旧高亮立刻清，新的一次从干净的开始。
  clearLanding();
  landingNotice.value = "";
  // 文献还在加载（换篇后跟着 openRequest 一起进来的跳转）：等它加载完。
  if (!(await landingWait(alive, () => !loading.value, LANDING_RENDER_MS * 4))) {
    return;
  }
  const target = clampPage(page);
  // 那一页的文本层还没画（不在视口里，按需渲染；或单页模式下还没切过去）：先翻过去。
  // 已经有一次奔向这一页的滚动在路上（openRequest 的跳页）就不重复发起。
  if (!liveLayerOf(target) && landingPage !== target) {
    goToPage(target);
  }
  await landingWait(alive, () => liveLayerOf(target) !== null, LANDING_RENDER_MS);
  if (!alive()) {
    return;
  }
  const needle = text.trim();
  // 段落矩形取自排版保真的版面：版面还在建（全文还在抽）就等它一下，等不到也先把页翻到位。
  if (needle !== "" && pageLayoutOf(target) === undefined) {
    await landingWait(alive, () => pageLayoutOf(target) !== undefined, LANDING_RENDER_MS);
  }
  if (!alive()) {
    return;
  }
  const host = pageElementOf(target);
  const layer = liveLayerOf(target);
  const state = landingTierOf(
    target,
    needle,
    layer ? layerTextOf(layer) : null,
    pageIndex?.[target - 1] ?? null,
    pageLayoutOf(target),
  );
  // 这一页连版面块都没有（没字的页、或版面一直没建出来）：什么都不画，提示没找到。
  if (!state || !host) {
    if (alive()) {
      showLandingNotice("未找到出处");
    }
    return;
  }
  landing.value = state;
  await nextTick();
  relayoutLanding();
  await nextTick();
  if (!alive()) {
    return;
  }
  // 滚到视口中间（page 档滚页顶）；停稳之前框和底色都是隐形的。
  const probe = host.querySelector<HTMLElement>('[data-testid="kg-probe"]');
  if (state.tier === "page") {
    scrollToPage(target, true);
    await landingSettled(alive, host);
  } else if (probe) {
    probe.scrollIntoView?.({ block: "center", behavior: "smooth" });
    await landingSettled(alive, probe);
  } else {
    await landingSettled(alive, host);
  }
  if (!alive()) {
    return;
  }
  landingShown.value = true;
  // 滚动途中版面 / 比例可能又变了：亮之前再按当前文本层量一次。
  relayoutLanding();
}

const notesByPage = computed(() => {
  const groups = new Map<number, NoteRecord[]>();
  for (const note of notes.value) {
    const list = groups.get(note.page);
    if (list) {
      list.push(note);
    } else {
      groups.set(note.page, [note]);
    }
  }
  return [...groups.entries()].map(([page, list]) => ({ page, notes: list }));
});

function notesForPage(pageNumber: number): NoteRecord[] {
  return notesByPage.value.find((group) => group.page === pageNumber)?.notes ?? [];
}

/**
 * 工具栏「备注」：切换放置模式——进入后页面光标变十字，点一下放一条。
 * 备注列表本身在工具箱的备注标签里（R1/T3）。
 */
function toggleAnnotateMode() {
  annotateMode.value = !annotateMode.value;
  if (annotateMode.value) {
    closeTranslation();
  }
}

/** 提示条上的原因：备注与底色两边的错误，谁有报谁（都有就并排）。 */
const noteErrorText = computed(() =>
  [noteStore.error, highlightStore.error].filter((message) => message !== "").join("；"),
);

function clearNoteError() {
  noteStore.error = "";
  highlightStore.error = "";
}

function clamp01(value: number) {
  return Math.min(Math.max(value, 0), 1);
}

/**
 * 从侧栏跳到备注所在页：连续模式把图钉 / 角标滚到视口中间，停下后闪一下；
 * 单页模式切到那一页再闪。文字备注的角标要等那一页的文本层画出来才有（按需渲染）：
 * 先把那一页滚进视口，等角标出现再对准。
 */
function jumpToNote(note: NoteRecord) {
  clearNoteTimers();
  highlightNoteId.value = null;
  currentPageNumber.value = clampPage(note.page);
  if (mode.value === "continuous") {
    const marker = noteMarkerOf(note.id);
    if (marker) {
      // 连续模式下所有页都在文档里：一次滚动直接到位。
      landOn(note.page, note.id);
      marker.scrollIntoView?.({ block: "center", behavior: "smooth" });
      return;
    }
    // 连续模式但这一页还没出文本层（滚到才渲染）：先把这一页滚进来。
    pageElementOf(note.page)?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    landOn(note.page, note.id);
  }
  // 等图钉 / 角标出现（翻过去的页刚挂出来，或者那一页的文本层刚画好），再滚过去高亮。
  const reveal = (triesLeft: number) => {
    const el = noteMarkerOf(note.id);
    if (!el) {
      if (triesLeft > 0) {
        jumpTimer = setTimeout(() => reveal(triesLeft - 1), 100);
      }
      return;
    }
    el.scrollIntoView?.({ block: "center", behavior: "smooth" });
    flashNote(note.id);
  };
  jumpTimer = setTimeout(() => reveal(15), 150);
}

/** 备注在页面上那枚东西（位置备注的图钉 / 文字备注的行尾角标）。 */
function noteMarkerOf(id: number): HTMLElement | null {
  return (
    scrollEl.value?.querySelector(
      `[data-testid="note-pin-${id}"], [data-testid="note-flag-${id}"]`,
    ) ?? null
  );
}

function flashNote(id: number) {
  highlightNoteId.value = id;
  highlightTimer = setTimeout(() => {
    highlightNoteId.value = null;
  }, 1600);
}

function clearNoteTimers() {
  if (jumpTimer !== null) {
    clearTimeout(jumpTimer);
    jumpTimer = null;
  }
  if (highlightTimer !== null) {
    clearTimeout(highlightTimer);
    highlightTimer = null;
  }
}

// ---------- 当前页与跳转落点 ----------
function pageElements(): HTMLElement[] {
  return Array.from(
    scrollEl.value?.querySelectorAll<HTMLElement>('[data-testid^="pdf-page-"]') ?? [],
  );
}

const pageNumberOf = (el: HTMLElement) => Number(el.dataset.pageNumber);

function pageElementOf(page: number): HTMLElement | null {
  return scrollEl.value?.querySelector<HTMLElement>(`[data-testid="pdf-page-${page}"]`) ?? null;
}

/**
 * 「到达第 landingPage 页」的一次滚动（页码跳转、书签、备注侧栏）。
 * 平滑滚动的一两秒里会路过别的页面；按位置算出来的页码会一路闪过途经的页。
 * 所以滚动途中不按位置算页码，滚动停下（最后一次 scroll 之后 180ms）再以目标页为准。
 */
let landingPage: number | null = null;
/** 到位后要闪一下的备注（从侧栏跳过来时）。 */
let landingNoteId: number | null = null;
let landingTimer: ReturnType<typeof setTimeout> | null = null;

function landOn(page: number, noteId: number | null = null) {
  landingPage = page;
  landingNoteId = noteId;
  armLanding();
}

function armLanding() {
  if (landingTimer !== null) {
    clearTimeout(landingTimer);
  }
  landingTimer = setTimeout(finishLanding, 180);
}

function finishLanding() {
  landingTimer = null;
  const page = landingPage;
  const noteId = landingNoteId;
  landingPage = null;
  landingNoteId = null;
  if (page === null || mode.value !== "continuous") {
    return;
  }
  // 没等滚完就自己滚走了：不硬改回目标页，按视口中线所在的页算。
  currentPageNumber.value = pageIsInView(page) ? page : (pageAtViewportMiddle() ?? page);
  if (noteId !== null) {
    flashNote(noteId);
  }
  // 跳转途中不算当前节（上面的滚动处理直接返回），停稳了在这里重量；打开文献回到上次
  // 那一页也走这条路（五期 E-2/F4）。
  void nextTick(sectionEmphasis.updateCurrent);
}

/** 这一页有没有露在滚动区里。 */
function pageIsInView(page: number): boolean {
  const scroller = scrollEl.value;
  const el = pageElementOf(page);
  if (!scroller || !el) {
    return false;
  }
  const box = scroller.getBoundingClientRect();
  const rect = el.getBoundingClientRect();
  return rect.height > 0 && rect.bottom > box.top && rect.top < box.bottom;
}

/**
 * 滚动区竖向中线落在哪一页（落在页间空隙上算下面那一页）——连续模式的「当前页」。
 *
 * 以前是「最后进入视口的那一页」：只露一个页头的邻页也会抢走页码，而且取决于滚动方向——
 * 往下滚到第 7 页靠下的备注时页码是 8，往上滚到同一条却是 7；页面比视口矮、两页同屏时更乱。
 */
function pageAtViewportMiddle(): number | null {
  const scroller = scrollEl.value;
  if (!scroller || scroller.clientHeight === 0) {
    return null;
  }
  const middle = scroller.getBoundingClientRect().top + scroller.clientHeight / 2;
  let pageBelow: number | null = null;
  let topBelow = Infinity;
  for (const el of pageElements()) {
    const rect = el.getBoundingClientRect();
    if (rect.top <= middle && middle < rect.bottom) {
      return pageNumberOf(el);
    }
    // 在中线以下才开始的那几页里记最靠上的一页：中线落在页间空隙上时算它。
    if (rect.top > middle && rect.top < topBelow) {
      topBelow = rect.top;
      pageBelow = pageNumberOf(el);
    }
  }
  return pageBelow;
}

function onLayerClick(event: MouseEvent, pageNumber: number) {
  if (!annotateMode.value) {
    return;
  }
  const layer = event.currentTarget as HTMLElement | null;
  if (!layer) {
    return;
  }
  const rect = layer.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) {
    return;
  }
  // 放置模式只管这一次点击：放完就退出，页面上接着点的位置不会再冒出输入框。
  annotateMode.value = false;
  noteDraft.value = {
    page: pageNumber,
    x: clamp01((event.clientX - rect.left) / rect.width),
    y: clamp01((event.clientY - rect.top) / rect.height),
    saving: false,
  };
}

/** 草稿图钉被拖了：新位置记在草稿上，存库时一起写进去。 */
function onDraftMoved(posX: number, posY: number) {
  if (noteDraft.value) {
    noteDraft.value.x = posX;
    noteDraft.value.y = posY;
  }
}

/** 位置备注存库（保存按钮 / Enter / 写了字点别处）。没写内容就只是收起，不建空备注。 */
function onDraftSave(content: string, color: string) {
  const draft = noteDraft.value;
  if (!draft) {
    return;
  }
  if (content.trim() === "") {
    noteDraft.value = null;
    return;
  }
  draft.saving = true;
  void createNoteAt(props.paper.id, draft.page, draft.x, draft.y, content, color)
    .then(() => {
      if (noteDraft.value === draft) {
        noteDraft.value = null;
      }
    })
    .catch(() => {
      // 存不进去：草稿留在页面上，写好的字不丢（原因显示在提示条）；可以接着改、再存。
      if (noteDraft.value === draft) {
        draft.saving = false;
      }
    });
}

function discardDraft() {
  noteDraft.value = null;
}

/** 文字备注存库：偏移与引文一起写进去（角标按它们落在选区行尾）；选的预设色跟着存。 */
function onTextDraftSave(content: string, color: string) {
  const draft = textDraft.value;
  if (!draft) {
    return;
  }
  if (content.trim() === "") {
    textDraft.value = null;
    return;
  }
  draft.saving = true;
  void createTextNote(props.paper.id, {
    page: draft.page,
    textStart: draft.start,
    textEnd: draft.end,
    textQuote: draft.quote,
    content,
    side: "original",
    color,
  })
    .then(() => {
      if (textDraft.value === draft) {
        textDraft.value = null;
      }
    })
    .catch(() => {
      if (textDraft.value === draft) {
        draft.saving = false;
      }
    });
}

function discardTextDraft() {
  textDraft.value = null;
}

/** 已有备注改完内容 / 换了色：存进去了才收浮层；没存进去浮层留着，字不丢。 */
async function onNoteEditSave(id: number, content: string, color: string) {
  noteSaving.value = true;
  const saved = await saveNoteContent(id, content, color);
  noteSaving.value = false;
  if (saved && editingNoteId.value === id) {
    editingNoteId.value = null;
  }
}

function closeNoteEditing() {
  editingNoteId.value = null;
}

function onNoteMoved(id: number, posX: number, posY: number) {
  void moveNote(id, posX, posY);
}

function onNoteRemove(id: number) {
  if (editingNoteId.value === id) {
    editingNoteId.value = null;
  }
  if (highlightNoteId.value === id) {
    highlightNoteId.value = null;
  }
  void removeNote(id);
}

/** 点了行尾角标：备注面板里那一条亮着并滚过来（原型：flag 点击 → 列表条目 is-active）。 */
function onNoteLocate(id: number) {
  requestNoteFocus(id);
}

// ---------- 输入浮层的落点 ----------
/** 这一页的占位尺寸（CSS 像素）：算边缘规则用；没排版的环境里是 0。 */
function pageSizeOf(page: number): { width: number; height: number } {
  const el = pageElementOf(page)?.querySelector<HTMLElement>(".page-placeholder");
  return { width: el?.clientWidth ?? 0, height: el?.clientHeight ?? 0 };
}

const draftAnchorStyle = computed(() => {
  const draft = noteDraft.value;
  if (!draft) {
    return {};
  }
  return {
    left: `${(draft.x * 100).toFixed(3)}%`,
    top: `${(draft.y * 100).toFixed(3)}%`,
  };
});

/** 草稿图钉旁输入浮层的朝向。 */
const draftEditorSide = computed(() => {
  const draft = noteDraft.value;
  if (!draft) {
    return { placement: "above" as const, align: "right" as const };
  }
  const size = pageSizeOf(draft.page);
  return editorPlacement(draft.page, draft.x * size.width, draft.y * size.height, true);
});

/** 备注输入浮层的宽度与高度（贴边规则用，见 annotations.css 的 .note-input-pop）。 */
const NOTE_POP_WIDTH = 320;
const NOTE_POP_HEIGHT = 190;

/**
 * 输入浮层摆在锚点的哪一侧：贴着页顶的放下面，贴着左右边缘的换一侧对齐
 * （内容不伸出显示范围）。`pin`：锚点是图钉（默认右缘对齐，原型的 is-above is-right）。
 *
 * align 说的是浮层的哪条缘对齐锚点（NoteEditor 把它换成 is-left / is-right）：left = 左缘对齐、
 * 往右伸；right = 右缘对齐、往左伸。图钉默认浮层在图钉左边，太靠左才伸到右边；文字备注
 * 默认在选区行尾的右边，伸到页外才换到左边（R7/F3 修正：这两条以前写反了，选区行尾离页右缘
 * 不到 320px 时浮层往右伸到页外，真窗口里被栏边裁得只剩一条）。
 */
function editorPlacement(page: number, x: number, y: number, pin: boolean) {
  const width = pageSizeOf(page).width;
  const extendsRight = pin ? x < NOTE_POP_WIDTH + 20 : !(width > 0 && x + NOTE_POP_WIDTH > width);
  return {
    placement: y < NOTE_POP_HEIGHT ? ("below" as const) : ("above" as const),
    align: extendsRight ? ("left" as const) : ("right" as const),
  };
}

/** 编辑已有备注时浮层的锚点：图钉的中心 / 行尾角标的中心。 */
function editorAnchorStyle(note: NoteRecord) {
  if (isTextNote(note)) {
    const position = flagPositions.value.get(note.id) ?? { x: 0, y: 0 };
    return { left: `${position.x + 8}px`, top: `${position.y + 8}px` };
  }
  return {
    left: `${(note.posX * 100).toFixed(3)}%`,
    top: `${(note.posY * 100).toFixed(3)}%`,
  };
}

function editorSide(note: NoteRecord) {
  const size = pageSizeOf(note.page);
  if (isTextNote(note)) {
    const position = flagPositions.value.get(note.id) ?? { x: 0, y: 0 };
    return editorPlacement(note.page, position.x + 8, position.y + 8, false);
  }
  return editorPlacement(note.page, note.posX * size.width, note.posY * size.height, true);
}

/** 这一页上开着输入浮层：图层提到最上面（浮层伸到相邻页上也不会被盖住）。 */
function editorOnPage(pageNumber: number): boolean {
  return (
    (noteDraft.value !== null && noteDraft.value.page === pageNumber) ||
    (textDraft.value !== null && textDraft.value.page === pageNumber) ||
    (editingNote.value !== null && editingNote.value.page === pageNumber)
  );
}

// ---------- 文档内搜索（三期 R4/T6）----------
/**
 * 检索与翻命中在 useTextSearch 里；这里给它四样东西：页数、每页的文字片段、
 * 「命中变了重画这些页」、把某一条命中滚到视口中间。
 */
const search = createTextSearch({
  pageCount: () => pageCount.value,
  getPageItems: async (pageNumber) => {
    const page = await getPage(pageNumber);
    return ((await page.getTextContent?.())?.items ?? []) as SearchItem[];
  },
  onHitsChange: (pages) => rebuildMarks(pages),
  revealHit: (index) => revealSearchHit(index),
});

let searchRevealTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * 把第 index 条命中滚到视口中间。它那一页还没出文本层（按需渲染）时：先把那一页滚进来，
 * 等命中标记画出来再对准——和从备注面板跳过去是同一套做法。
 */
function revealSearchHit(index: number) {
  const hit = search.state.hits[index];
  if (!hit) {
    return;
  }
  if (searchRevealTimer !== null) {
    clearTimeout(searchRevealTimer);
    searchRevealTimer = null;
  }
  if (mode.value === "single") {
    currentPageNumber.value = clampPage(hit.page);
  }
  const markerOf = () =>
    (scrollEl.value?.querySelector(".search-hit.is-current") as HTMLElement | null) ?? null;
  const scroll = (el: HTMLElement) => el.scrollIntoView?.({ block: "center", behavior: "smooth" });
  const found = markerOf();
  if (found) {
    landOn(hit.page);
    scroll(found);
    return;
  }
  pageElementOf(hit.page)?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  landOn(hit.page);
  const reveal = (triesLeft: number) => {
    const el = markerOf();
    if (!el) {
      if (triesLeft > 0) {
        searchRevealTimer = setTimeout(() => reveal(triesLeft - 1), 100);
      }
      return;
    }
    scroll(el);
  };
  searchRevealTimer = setTimeout(() => reveal(25), 150);
}

/** 窗口标题跟着文献走（原型的标题栏写着文件名）；浏览器 / 测试里没有 Tauri，跳过。 */
async function syncWindowTitle(title: string | null) {
  if (!("__TAURI_INTERNALS__" in window)) {
    return;
  }
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setTitle(title === null ? "文献阅读器" : `文献阅读器 — ${title}`);
  } catch {
    // 改不了标题不影响阅读。
  }
}

onMounted(() => {
  void syncWindowTitle(props.paper.title.trim() !== "" ? props.paper.title : null);
});
onBeforeUnmount(() => {
  if (searchRevealTimer !== null) {
    clearTimeout(searchRevealTimer);
  }
  void syncWindowTitle(null);
});

// ---------- 正文上的标记（三期 R4/T5）：底色 + 文字备注的行尾角标 ----------
/**
 * 各页的文本层：PdfPage 画好时报上来（缩放后是新的一层，会再报），标记打在它里面。
 * 视口外的页按需渲染，所以没画过文本层的页先没有标记；画好那一层时补上。
 */
const textLayers = new Map<number, HTMLElement>();
/**
 * 文字备注的角标在各自页面里的像素位置（noteId → 位置 + 预览卡朝向）；文本层画好 / 重画后重量。
 */
interface FlagPosition {
  x: number;
  y: number;
  /** 贴着页顶：预览卡放角标下面（上面放不下） */
  below: boolean;
  /** 预览卡怎么对齐：靠页面右缘时右缘对齐、靠左缘时左缘对齐，否则居中 */
  align: "left" | "center" | "right";
}

/** 预览卡的大小（见 annotations.css 的 .note-pop）。 */
const NOTE_CARD_WIDTH = 230;
const NOTE_CARD_HEIGHT = 150;

const flagPositions = ref<Map<number, FlagPosition>>(new Map());

function onTextLayer(pageNumber: number, layer: HTMLElement) {
  textLayers.set(pageNumber, layer);
  // 这一层是刚按当前比例画的：落点在这一页上就按它重量（缩放、翻页回来、按需渲染都走这里）。
  if (landing.value?.page === pageNumber) {
    scheduleLandingRelayout();
  }
  // 当前节的标题在这一页上：它的字要加粗（五期 E-2/F4）。
  sectionEmphasis.onTextLayer(pageNumber);
  // 这一页有底色 / 文字备注，或者有搜索命中（文档内搜索，三期 R4/T6），才要重画。
  if (
    markedPages.value.has(pageNumber) ||
    pinPages.value.has(pageNumber) ||
    search.hitsOn(pageNumber).length > 0
  ) {
    rebuildMarks([pageNumber]);
  }
}

/** 有底色或文字备注的那些页。 */
const markedPages = computed(() => {
  const pages = new Set<number>();
  for (const mark of highlights.value) {
    pages.add(mark.page);
  }
  for (const note of notes.value) {
    if (isTextNote(note)) {
      pages.add(note.page);
    }
  }
  return pages;
});

/** 正文上画着「固定过的划线译文」标记的那些页（三期 R4/T7）。 */
const pinPages = computed(() => {
  const pages = new Set<number>();
  for (const pin of selectionPins.items) {
    if (pin.pageNumber !== null && pin.start !== null && pin.end !== null) {
      pages.add(pin.pageNumber);
    }
  }
  return pages;
});

// 标记增删改：受影响的页重打——新集合里的（画上）和旧集合里的（撤掉）都算。
watch(markedPages, (pages, before) => {
  rebuildMarks(new Set([...pages, ...(before ?? [])]));
});
watch(pinPages, (pages, before) => {
  rebuildMarks(new Set([...pages, ...(before ?? [])]));
});

// ---------- 译文侧的标记映射（R6-B/D3、P5B2/C2）：备注计数与底色按原文锚对到译文块上 ----------

/**
 * 这一块对位用的原文（对齐层的一头）与它在块原文里的起点。一般是整块的原文；同一段被栏切成
 * 几块时（键只差末位的几块：原文是同一段，译文按份额分给它们）只取按同一份额切出来的那一截——
 * 不切的话后一块里的选区会对到整段的开头。这一块的译文就是整段译文（没切开）时照旧对整段。
 */
function alignmentSourceOf(page: number, block: LayoutBlock): { text: string; start: number } {
  const whole = { text: block.sourceText, start: 0 };
  const stem = block.key.slice(0, block.key.lastIndexOf("-"));
  const view = blockViewOf(block, translationJob.segments);
  const split =
    view.text !== "" &&
    view.text !== view.fullText &&
    pageLayoutOf(page)?.blocks.some(
      (other) => other.key !== block.key && other.key.startsWith(`${stem}-`),
    ) === true;
  if (!split) {
    return whole;
  }
  const text = sliceByFraction(block.sourceText, block.from, block.to);
  const start = text === "" ? -1 : block.sourceText.indexOf(text);
  return start < 0 ? whole : { text, start };
}

/**
 * 原文上一条底色盖住了本块译文的哪些子范围（清洗后译文的偏移，与渲染层切开正文的坐标一致）。
 * 原文范围按骨架折回块的原文（对不上才按比例），只取落进这一块对位的那一截原文里的部分，
 * 再经对齐层映到块的上屏译文里；同色的相邻段并成一条。
 */
function translatedTints(
  page: number,
  block: LayoutBlock,
  range: TextRange,
  pageText: string,
  highlights: HighlightRecord[],
): TranslatedBlockMark["tints"] {
  const span = range.end - range.start;
  if (block.sourceText === "" || span <= 0) {
    return [];
  }
  const slice = blockViewOf(block, translationJob.segments).text;
  if (slice === "") {
    return [];
  }
  const source = alignmentSourceOf(page, block);
  const sourceEnd = source.start + source.text.length;
  const byColor = new Map<HighlightColor, Array<[number, number]>>();
  for (const mark of highlights) {
    if (mark.textStart === null || mark.textEnd === null) {
      continue;
    }
    if (!(mark.textStart < range.end && range.start < mark.textEnd)) {
      continue;
    }
    const clippedFrom = Math.max(range.start, mark.textStart);
    const clippedTo = Math.min(range.end, mark.textEnd);
    // 页文本 → 块原文的偏移：按骨架逐字对（文本层与拼行后的段落原文长短不一），对不上才按比例。
    const exact = offsetsIntoQuote(pageText, range, block.sourceText, clippedFrom, clippedTo);
    const from =
      exact?.start ?? Math.round(((clippedFrom - range.start) / span) * block.sourceText.length);
    const to =
      exact?.end ?? Math.round(((clippedTo - range.start) / span) * block.sourceText.length);
    const sourceFrom = Math.max(from, source.start);
    const sourceTo = Math.min(to, sourceEnd);
    if (sourceTo <= sourceFrom) {
      continue;
    }
    const mapped = mapRange(source.text, slice, sourceFrom - source.start, sourceTo - source.start);
    const ranges = byColor.get(mark.color) ?? [];
    ranges.push([mapped.start, mapped.end]);
    byColor.set(mark.color, ranges);
  }
  return [...byColor.entries()].map(([color, ranges]) => ({
    color,
    ranges: mergeRanges(ranges),
  }));
}

/** 同色的范围排好、重叠或相接的并成一条。 */
function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [from, to] of sorted) {
    const last = merged[merged.length - 1];
    if (last && from <= last[1]) {
      last[1] = Math.max(last[1], to);
    } else {
      merged.push([from, to]);
    }
  }
  return merged;
}

/**
 * 每页每个译文块上挂着哪些标记：把块的原文段在原文文本层里找到落点（与右键锚定同一条
 * 路），与备注 / 底色的原文范围算交集。译文栏据此画角标与行内底色（P5B2/C2）；备注的存储
 * 与原文栏完全同一套，两侧显示互不干扰。
 */
const translatedMarks = computed<Record<number, Record<string, TranslatedBlockMark>>>(() => {
  const result: Record<number, Record<string, TranslatedBlockMark>> = {};
  const noteList = notes.value.filter(isTextNote);
  const highlightList = highlights.value;
  if (noteList.length === 0 && highlightList.length === 0) {
    return result;
  }
  for (const [page, layout] of translateLayouts.value) {
    const layer = textLayers.get(page);
    if (!layer) {
      continue;
    }
    const pageText = layerTextOf(layer);
    const pageNotes = noteList.filter((note) => note.page === page);
    const pageHighlights = highlightList.filter((mark) => mark.page === page);
    if (pageNotes.length === 0 && pageHighlights.length === 0) {
      continue;
    }
    const marks: Record<string, TranslatedBlockMark> = {};
    for (const block of layout.blocks) {
      const range = resolveMarkOffsets(pageText, 0, 0, block.sourceText);
      if (!range) {
        continue;
      }
      const noteCount = pageNotes.filter(
        (note) =>
          note.textStart !== null &&
          note.textEnd !== null &&
          note.textStart < range.end &&
          range.start < note.textEnd,
      ).length;
      const tints = translatedTints(page, block, range, pageText, pageHighlights);
      if (noteCount > 0 || tints.length > 0) {
        marks[block.key] = { notes: noteCount, tints };
      }
    }
    if (Object.keys(marks).length > 0) {
      result[page] = marks;
    }
  }
  return result;
});

/** 某一页译文块上的标记（没有就空表）。 */
function translatedMarksOf(page: number): Record<string, TranslatedBlockMark> {
  return translatedMarks.value[page] ?? {};
}

function rebuildMarks(pages: Iterable<number>) {
  for (const page of pages) {
    const layer = textLayers.get(page);
    if (!layer) {
      continue;
    }
    if (!layer.isConnected) {
      // 那一页卸载了（单页模式翻走）：记着的这层作废。
      textLayers.delete(page);
      continue;
    }
    clearMarks(layer);
    const pageText = layerTextOf(layer);
    // 固定过的划线译文（三期 R4/T7）画在最外层（底色、备注、搜索命中都套在它里面）。
    for (const pin of selectionPins.items) {
      if (pin.pageNumber !== page || pin.start === null || pin.end === null) {
        continue;
      }
      // 按原文照抄找落点：规整过的文字（行尾断词已接回）在文本层里不一定对得上。
      const range = resolveMarkOffsets(pageText, pin.start, pin.end, pin.quote ?? pin.source);
      if (range) {
        wrapRange(layer, range.start, range.end, "pin-mark", { pinId: String(pin.id) });
      }
    }
    for (const mark of highlights.value) {
      if (mark.page !== page) {
        continue;
      }
      const range = resolveMarkOffsets(pageText, mark.textStart, mark.textEnd, mark.textQuote);
      if (range) {
        wrapRange(layer, range.start, range.end, `hl-${mark.color}`, {
          highlightId: String(mark.id),
        });
      }
    }
    for (const note of notes.value) {
      if (note.page !== page || !isTextNote(note)) {
        continue;
      }
      if (note.textStart === null || note.textEnd === null) {
        continue;
      }
      const range = resolveMarkOffsets(pageText, note.textStart, note.textEnd, note.textQuote);
      if (!range) {
        continue;
      }
      const wraps = wrapRange(layer, range.start, range.end, "note-hl", {
        noteId: String(note.id),
      });
      if (wraps.length > 0) {
        placeAnchor(wraps[wraps.length - 1], { noteId: String(note.id) });
      }
    }
    // 文档内搜索的命中（三期 R4/T6）画在最里层（底色与备注的外面套着它）。
    for (const hit of search.hitsOn(page)) {
      wrapRange(
        layer,
        hit.start,
        hit.end,
        hit.current ? "search-hit is-current" : "search-hit",
        {},
        "mark",
      );
    }
  }
  void nextTick(measureFlags);
}

/** 按文本层里的零宽锚点量出每枚角标的位置（选区最后一行的行尾：上提半个角标、右挪 3px）。 */
function measureFlags() {
  const positions = new Map<number, FlagPosition>();
  for (const layer of textLayers.values()) {
    const base = layer.closest<HTMLElement>(".page-placeholder")?.getBoundingClientRect();
    if (!base) {
      continue;
    }
    for (const anchor of layer.querySelectorAll<HTMLElement>('[data-text-mark="anchor"]')) {
      const noteId = Number(anchor.dataset.noteId);
      const rect = anchorRect(anchor);
      if (!Number.isFinite(noteId) || !rect) {
        continue;
      }
      const x = Math.max(0, rect.right - base.left + 3);
      const y = Math.max(0, rect.top - base.top + rect.height / 2 - 8);
      // 页面还没量出宽度（没排版的环境）：按居中。
      const align =
        base.width <= 0
          ? "center"
          : x + NOTE_CARD_WIDTH / 2 > base.width
            ? "right"
            : x - NOTE_CARD_WIDTH / 2 < 0
              ? "left"
              : "center";
      positions.set(noteId, { x, y, below: y < NOTE_CARD_HEIGHT, align });
    }
  }
  flagPositions.value = positions;
}

// ---------- 选区右键菜单（三期 R4/T5）----------
/** 阅读器文本层里的当前选区及其落点：右键菜单与选区浮条的「加备注」共用。 */
interface SelectionTarget {
  page: number;
  start: number;
  end: number;
  /** 选中的文字，行尾带换行（送去翻译、规整用） */
  text: string;
  /** 这段选区在页文本里的原文照抄（行尾没有换行符）：底色 / 备注的引文、固定过的译文找落点用 */
  quote: string;
  /** 选区行尾在页面里的像素位置：备注输入浮层挂在这里 */
  endX: number;
  endY: number;
  /** 整个选区的框（视口坐标）：翻译卡贴着它 */
  left: number;
  /** 选区左缘：翻译卡的左缘对齐它 */
  x0: number;
  top: number;
  bottom: number;
}

function selectionTarget(): SelectionTarget | null {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
  const range = selection.getRangeAt(0);
  const root = range.commonAncestorContainer;
  const layer = (root instanceof Element ? root : root.parentElement)?.closest<HTMLElement>(
    ".textLayer",
  );
  if (!layer || !scrollEl.value?.contains(layer)) {
    return null;
  }
  const offsets = rangeOffsets(layer, range);
  if (!offsets || offsets.text.trim() === "") {
    return null;
  }
  const pageNumber = Number(layer.closest("[data-page-number]")?.getAttribute("data-page-number"));
  const pageRect = layer.closest<HTMLElement>(".page-placeholder")?.getBoundingClientRect();
  const box = rectOf(range);
  const end = endRectOf(range) ?? box;
  return {
    page: pageNumber,
    start: offsets.start,
    end: offsets.end,
    text: lineTextOf(layer, offsets.start, offsets.end),
    quote: layerTextOf(layer).slice(offsets.start, offsets.end),
    // 行尾换算成页面里的像素；没排版时按视口坐标（都是 0）。
    endX: pageRect && end ? end.right - pageRect.left : 0,
    endY: pageRect && end ? end.top - pageRect.top + end.height / 2 - 8 : 0,
    left: (box?.left ?? 0) + (box?.width ?? 0) / 2,
    x0: box?.left ?? 0,
    top: box?.top ?? 0,
    bottom: box?.bottom ?? 0,
  };
}

/** 右键菜单开着时的选区（菜单里的动作都对着它）。 */
interface ContextMenuState {
  x: number;
  y: number;
  /** 原文栏的选区（完整落点：页码、偏移、引文、选区框）。 */
  target: SelectionTarget;
  /**
   * 译文栏里选中的文字（R5-B/B3 起）：复制 / 问 AI 对着选中的译文；备注 / 底色锚定到
   * 对应原文位置（R6-B/D3 的 source：这个译文块盖住的原文段在原文文本层里的落点）。
   */
  translated: {
    text: string;
    page: number | null;
    /** 选区所在的译文块（R7/F3）：备注输入浮层开在这一块上，不是这一页的第一块。 */
    blockKey: string | null;
    /** 锚得到的原文落点；null = 对不上（块已不在 / 原文层没画），备注与底色不出现在菜单里。 */
    source: SelectionTarget | null;
  } | null;
}

const contextMenu = ref<ContextMenuState | null>(null);

/** 正文里右键：选着文字就出自己的菜单（翻译 / 复制 / 添加备注 / 添加底色）；没选就交给系统。 */
function onReaderContextMenu(event: MouseEvent) {
  const target = selectionTarget();
  if (!target) {
    return;
  }
  event.preventDefault();
  contextMenu.value = { x: event.clientX, y: event.clientY, target, translated: null };
}

/** 译文块里上屏片段的「译文长度」：正文按字数，公式按 `$…$` / `$$…$$` 记号长度
 *  （与 translateLayout 的拼法一致，不数 KaTeX 渲染出来的字）；角标、按钮不算。 */
function contentLengthOf(node: Node): number {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent?.length ?? 0;
  }
  if (!(node instanceof Element)) {
    return 0;
  }
  if (node.classList.contains("math")) {
    const display = node.getAttribute("data-display") === "1";
    return (node.getAttribute("data-tex") ?? "").length + (display ? 4 : 2);
  }
  if (
    node.classList.contains("translate-note-badge") ||
    node.classList.contains("translate-expand")
  ) {
    return 0;
  }
  let total = 0;
  for (const child of Array.from(node.childNodes)) {
    total += contentLengthOf(child);
  }
  return total;
}

/** 从 `from` 开头到 (node, offset) 的文字长度（量不出来返回 null）。 */
function prefixLengthOf(from: Node, node: Node, offset: number): number | null {
  const prefix = document.createRange();
  try {
    prefix.setStart(from, 0);
    prefix.setEnd(node, offset);
  } catch {
    return null;
  }
  return prefix.toString().length;
}

/**
 * 译文块里一个选区端点 → 它在块内清洗后译文里的偏移（P5B2/C2）。
 * 端点落在公式里（KaTeX 生成的文字）时按前后一半归到记号的这头或那头；块外的端点钳到首尾。
 */
function blockTextOffset(block: Node, node: Node, offset: number): number | null {
  const caret = document.createRange();
  try {
    caret.setStart(node, offset);
    caret.collapse(true);
  } catch {
    return null;
  }
  let position = 0;
  const walk = (parent: Node): number | null => {
    for (const child of Array.from(parent.childNodes)) {
      const length = contentLengthOf(child);
      if (length === 0) {
        continue;
      }
      const endIndex =
        child.nodeType === Node.TEXT_NODE
          ? (child.textContent?.length ?? 0)
          : child.childNodes.length;
      if (caret.comparePoint(child, endIndex) <= 0) {
        // 整个片段都在端点之前。
        position += length;
        continue;
      }
      if (caret.comparePoint(child, 0) >= 0) {
        return position;
      }
      if (child.nodeType === Node.TEXT_NODE) {
        const prefix = prefixLengthOf(child, node, offset);
        return prefix === null ? position : position + Math.min(prefix, length);
      }
      if (child instanceof Element && child.classList.contains("math")) {
        const before = prefixLengthOf(child, node, offset) ?? 0;
        const total = child.textContent?.length ?? 0;
        return before * 2 < total ? position : position + length;
      }
      // 别的行内包装（mark 等）：往里找。
      return walk(child) ?? position + length;
    }
    return position;
  };
  return walk(block);
}

/**
 * 选区在译文里盖住的一块：`blockKey` 这一块的译文里，选中的部分落在它对位的那一截原文
 * （见 [`alignmentSourceOf`]）的 `[start, end)`。
 */
interface TranslatedPiece {
  blockKey: string;
  start: number;
  end: number;
}

/** 译文块的对位素材（对齐层的输入）：这一块对位的原文与这一块上屏的译文切片。 */
function alignmentBlockOf(page: number, blockKey: string | undefined): AlignmentBlock | null {
  const block = pageLayoutOf(page)?.blocks.find((item) => item.key === blockKey);
  return block
    ? {
        sourceText: alignmentSourceOf(page, block).text,
        translatedText: blockViewOf(block, translationJob.segments).text,
      }
    : null;
}

/**
 * 选区盖住的各译文块 → 原文文本层里的一个落点（R6-B/D3、P5B2/C2）。每一块按原文照抄找到它盖住的
 * 原文段（块的 sourceText 是拼行后的原文，空白、行尾连字符与文本层有出入——resolveMarkOffsets
 * 的宽松匹配与去空白兜底接得住），选区在这一块里的部分已经由对齐层映成它对位的那一截原文里的
 * 子范围，按骨架逐字折到文本层上；跨几块时取第一块的头、最后一块的尾，中间整段算进来
 * （与原文栏跨段选区同一个口径）。
 * 找不到落点返回 null，译文侧的备注 / 底色就不给（复制 / 问 AI 照常）。
 */
function translatedSourceTarget(page: number, pieces: TranslatedPiece[]): SelectionTarget | null {
  const first = pieces[0];
  const last = pieces[pieces.length - 1];
  const layer = textLayers.get(page);
  if (!first || !last || !layer) {
    return null;
  }
  const pageText = layerTextOf(layer);
  const locate = (piece: TranslatedPiece): TextRange | null => {
    const block = pageLayoutOf(page)?.blocks.find((item) => item.key === piece.blockKey);
    if (!block) {
      return null;
    }
    const whole = resolveMarkOffsets(pageText, 0, 0, block.sourceText);
    if (!whole) {
      return null;
    }
    const source = alignmentSourceOf(page, block);
    return quoteRangeIntoPage(
      pageText,
      whole,
      block.sourceText,
      source.start + piece.start,
      source.start + piece.end,
    );
  };
  const head = locate(first);
  const tail = pieces.length === 1 ? head : locate(last);
  // 译文块在层里的先后不一定等于原文在文本层里的先后（分栏）：两头里取靠前的起、靠后的止。
  const start = Math.min(head?.start ?? Infinity, tail?.start ?? Infinity);
  const end = Math.max(head?.end ?? -Infinity, tail?.end ?? -Infinity);
  if (!head || !tail || end <= start) {
    return null;
  }
  return {
    page,
    start,
    end,
    // 引文存文本层里的原样（与原文侧划选存的是同一种）：存下来的偏移对得上时第一步就命中，
    // 不必每次都走拼行原文的那几步回退。
    text: pageText.slice(start, end),
    quote: pageText.slice(start, end),
    endX: 0,
    endY: 0,
    left: 0,
    x0: 0,
    top: 0,
    bottom: 0,
  };
}

/** 译文栏里右键（R5-B/B3；R6-B/D3 起菜单是完整的一套）。 */
function onTranslatedContextMenu(event: MouseEvent) {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return;
  }
  const range = selection.getRangeAt(0);
  const root =
    (range.commonAncestorContainer instanceof Element
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement
    )?.closest(".translate-page-layer") ?? null;
  const text = selection.toString();
  if (!root || text.trim() === "") {
    return;
  }
  event.preventDefault();
  const page = Number(root.closest("[data-page-number]")?.getAttribute("data-page-number"));
  const pageNumber = Number.isInteger(page) && page > 0 ? page : 0;
  // 选区首尾所在的译文块（从选区节点往上找，不是从层往上——层不是块的子孙）。
  const blockAt = (node: Node) =>
    (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(
      ".translate-block",
    ) ?? null;
  const blocksInLayer = [...root.querySelectorAll<HTMLElement>(".translate-block")];
  const firstIndex = blocksInLayer.indexOf(blockAt(range.startContainer) as HTMLElement);
  const lastIndex = blocksInLayer.indexOf(blockAt(range.endContainer) as HTMLElement);
  const blockEl = firstIndex >= 0 ? blocksInLayer[firstIndex]! : null;
  const blockKey = blockEl?.dataset.block ?? null;
  // 选区级锚定（P5B2/C2）：选区在它盖住的每一块译文里定出偏移，各块经对齐层映成自己的原文子范围。
  let pieces: TranslatedPiece[] | null = null;
  if (firstIndex >= 0 && lastIndex >= firstIndex) {
    const chosen = blocksInLayer.slice(firstIndex, lastIndex + 1);
    const startAt = blockTextOffset(chosen[0]!, range.startContainer, range.startOffset);
    const endAt = blockTextOffset(chosen[chosen.length - 1]!, range.endContainer, range.endOffset);
    const materials: AlignmentBlock[] = [];
    for (const element of chosen) {
      const material = alignmentBlockOf(pageNumber, element.dataset.block);
      if (material) {
        materials.push(material);
      }
    }
    if (startAt !== null && endAt !== null && materials.length === chosen.length) {
      pieces = mapSelectionAcrossBlocks(materials, 0, startAt, chosen.length - 1, endAt).map(
        (mapped) => ({
          blockKey: chosen[mapped.blockIndex]!.dataset.block ?? "",
          start: mapped.start,
          end: mapped.end,
        }),
      );
    }
  }
  const source = pieces ? translatedSourceTarget(pageNumber, pieces) : null;
  contextMenu.value = {
    x: event.clientX,
    y: event.clientY,
    // 复制 / 问 AI 只要文字；备注 / 底色走 source（锚到对应原文位置）。
    target: {
      page: pageNumber,
      start: 0,
      end: 0,
      text,
      quote: "",
      endX: 0,
      endY: 0,
      left: 0,
      x0: 0,
      top: 0,
      bottom: 0,
    },
    translated: {
      text,
      page: pageNumber > 0 ? pageNumber : null,
      blockKey,
      source,
    },
  };
}

/** 选区压到了已有的底色：菜单里多一项「清除底色」（译文栏按它锚到的原文范围算）。 */
const contextOverHighlight = computed(() => {
  const menu = contextMenu.value;
  if (menu === null) {
    return false;
  }
  const target = menu.translated?.source ?? menu.target;
  if (menu.translated !== null && target === menu.target) {
    return false; // 译文栏但没锚到原文：没有底色一说。
  }
  return highlightsOverlapping(props.paper.id, target.page, target.start, target.end).length > 0;
});

function closeContextMenu() {
  contextMenu.value = null;
}

/** 复制选中文字。剪贴板不可用（老 WebKit、没权限）时静默：菜单照常关掉。 */
function copySelectionText(text: string) {
  try {
    void navigator.clipboard?.writeText(text)?.catch(() => {});
  } catch {
    // 同上：复制失败不打扰阅读。
  }
}

function contextTarget(): SelectionTarget | null {
  const target = contextMenu.value?.target ?? null;
  closeContextMenu();
  return target;
}

function onContextTranslate() {
  const target = contextTarget();
  if (target) {
    void translateSelection(
      target.text,
      { left: target.x0, top: target.top, bottom: target.bottom },
      {
        paperId: props.paper.id,
        pageNumber: target.page,
        start: target.start,
        end: target.end,
        quote: target.quote,
      },
    );
  }
}

/** 解释（R5-B/B6，浮条退役后进右键菜单）：选中的文字带着页码预填进输入框。 */
function onContextExplain() {
  const target = contextTarget();
  if (target) {
    prefillFromSelection("explain", target.text, target.page);
  }
}

function onContextCopy() {
  const translated = contextMenu.value?.translated ?? null;
  const target = contextTarget();
  if (translated) {
    copySelectionText(translated.text);
    return;
  }
  if (target) {
    copySelectionText(target.text);
  }
}

/** 问 AI（R5-B/B3）：选中的文字（译文栏选的是译文）预填进 AI 栏的输入框。 */
function onContextAsk() {
  const translated = contextMenu.value?.translated ?? null;
  const target = contextTarget();
  if (translated) {
    prefillFromSelection("ask", translated.text, translated.page);
    return;
  }
  if (target) {
    prefillFromSelection("ask", target.text, target.page);
  }
}

function onContextNote() {
  const translated = contextMenu.value?.translated ?? null;
  const target = contextTarget();
  if (translated?.source && target) {
    openTranslatedDraft(translated.source, translated.blockKey);
    return;
  }
  if (target && !translated) {
    openTextDraft(target);
  }
}

/** 添加底色：这段选区已经被一条底色完全盖住时，那条换色（不叠新的）。译文侧锚到对应原文。 */
function onContextColor(color: HighlightColor) {
  const translated = contextMenu.value?.translated ?? null;
  const target = contextTarget();
  if (translated && (!translated.source || !target)) {
    return;
  }
  if (target) {
    const anchor = translated?.source ?? target;
    void addHighlight(props.paper.id, anchor.page, anchor.start, anchor.end, color, anchor.quote);
  }
}

/** 清除底色：与选区有交集的底色都清掉（译文侧按它锚到的原文范围清）。 */
async function onContextClearHighlight() {
  const translated = contextMenu.value?.translated ?? null;
  const target = contextTarget();
  if (!target || (translated && !translated.source)) {
    return;
  }
  const anchor = translated?.source ?? target;
  const marks = highlightsOverlapping(props.paper.id, anchor.page, anchor.start, anchor.end);
  for (const mark of marks) {
    await removeHighlight(mark.id);
  }
}

/** 在一段选区上新建文字备注：输入浮层落在选区行尾。 */
function openTextDraft(target: SelectionTarget) {
  closeNoteEditing();
  translatedDraft.value = null;
  textDraft.value = {
    page: target.page,
    start: target.start,
    end: target.end,
    quote: target.quote.slice(0, 2000),
    x: target.endX,
    y: target.endY,
    saving: false,
  };
}

// ---------- 译文侧的备注草稿（R6-B/D3）：浮层浮在译文栏里，锚存在原文上 ----------
/**
 * 还没存库的译文侧文字备注。start / end / quote 是它锚到的原文落点（存库与原文侧
 * 完全同一套）；x / y 是译文块右下角在译文页里的像素位置（输入浮层挂在那里），
 * 布局全程不切换。
 */
interface TranslatedNoteDraft {
  page: number;
  start: number;
  end: number;
  quote: string;
  /** 浮层锚点在译文页里的像素位置（右键的那一块的上沿附近）。 */
  x: number;
  y: number;
  /** true = 浮层伸到左边（右缘对齐块右缘）；false = 往右伸（左缘对齐块左缘）。 */
  toLeft: boolean;
  saving: boolean;
}

const translatedDraft = ref<TranslatedNoteDraft | null>(null);

/**
 * 译文块上右键「添加备注」：锚到这个块盖住的原文段，浮层开在译文栏里。
 * 浮层开在右键的那一块上（R7/F3）：早先取的是这一页的第一块，页面往下滚过之后第一块
 * 已经滚出译文栏，浮层开在看不见的地方——点了「添加备注」像什么都没发生。
 */
function openTranslatedDraft(source: SelectionTarget, blockKey: string | null) {
  closeNoteEditing();
  textDraft.value = null;
  const pane = translateScrollEl.value;
  const block =
    (blockKey !== null
      ? pane?.querySelector<HTMLElement>(
          `[data-page-number="${source.page}"] .translate-block[data-block="${blockKey}"]`,
        )
      : null) ??
    pane?.querySelector<HTMLElement>(`[data-page-number="${source.page}"] .translate-block`) ??
    null;
  // 块的定位是译文层里的绝对坐标，正好当页内像素用。
  const left = block?.offsetLeft ?? 16;
  const right = block ? block.offsetLeft + block.offsetWidth : 336;
  const y = block ? block.offsetTop + Math.min(block.offsetHeight, 18) : 16;
  // 横向与原文侧文字备注同一套边缘规则（锚点取块的左缘）：默认左缘对齐、往右伸，
  // 伸出到译文页外面才换成右缘对齐块的右缘、往左伸——浮层整个落在译文页里。
  // （R6-B/D3 时反了：左缘挂在块的右缘上，整块宽的段浮层全伸到译文页右边的外面。）
  const width = translatedPageSizeOf(source.page).width;
  const toLeft = width > 0 && left + NOTE_POP_WIDTH > width;
  translatedDraft.value = {
    page: source.page,
    start: source.start,
    end: source.end,
    quote: source.quote,
    x: toLeft ? right : left,
    y,
    toLeft,
    saving: false,
  };
  // 浮层往上伸约 190px：块贴着译文栏上沿时它整个在栏外，滚一下让它露出来。
  void nextTick(() => {
    const pop = pane?.querySelector<HTMLElement>(
      `[data-page-number="${source.page}"] [data-testid="note-input-pop"]`,
    );
    const paneRect = pane?.getBoundingClientRect();
    const rect = pop?.getBoundingClientRect();
    if (!pane || !paneRect || !rect) {
      return;
    }
    if (rect.top < paneRect.top) {
      pane.scrollTop -= paneRect.top - rect.top + 8;
    } else if (rect.bottom > paneRect.bottom) {
      pane.scrollTop += rect.bottom - paneRect.bottom + 8;
    }
  });
}

function discardTranslatedDraft() {
  translatedDraft.value = null;
}

/** 译文侧备注存库：偏移与引文是原文口径（原文栏的角标 / 高亮照常画得出）；预设色跟着存。 */
function onTranslatedDraftSave(content: string, color: string) {
  const draft = translatedDraft.value;
  if (!draft) {
    return;
  }
  if (content.trim() === "") {
    translatedDraft.value = null;
    return;
  }
  draft.saving = true;
  void createTextNote(props.paper.id, {
    page: draft.page,
    textStart: draft.start,
    textEnd: draft.end,
    textQuote: draft.quote.slice(0, 2000),
    content,
    side: "translated",
    color,
  })
    .then(() => {
      if (translatedDraft.value === draft) {
        translatedDraft.value = null;
      }
    })
    .catch(() => {
      if (translatedDraft.value === draft) {
        draft.saving = false;
      }
    });
}

/** 译文页的占位尺寸（备注浮层贴边规则用；两栏各自适宽，不能用左栏的）。 */
function translatedPageSizeOf(page: number): { width: number; height: number } {
  const el = translateScrollEl.value?.querySelector<HTMLElement>(
    `[data-page-number="${page}"] .page-placeholder`,
  );
  return { width: el?.clientWidth ?? 0, height: el?.clientHeight ?? 0 };
}

/** 译文侧备注浮层的朝向：左右在 openTranslatedDraft 里按译文页的宽度定好了；贴着页顶放下面。 */
const translatedDraftSide = computed(() => {
  const draft = translatedDraft.value;
  if (!draft) {
    return { placement: "above" as const, align: "left" as const };
  }
  return {
    placement: draft.y < NOTE_POP_HEIGHT ? ("below" as const) : ("above" as const),
    align: draft.toLeft ? ("right" as const) : ("left" as const),
  };
});

/** 滚动：选区离开原位就关掉翻译浮层；并按位置更新当前页；译文面板开着时带着它滚。 */
function onReaderScroll() {
  if (selection.open) {
    closeSelectionTranslation();
  }
  // 落点画在页盒里，滚动不改它在页内的位置；重量一遍是与其它触发同一套路（rAF 合并）。
  scheduleLandingRelayout();
  // 并排译文栏（R6-B/D1 双向）：任一侧滚另一侧跟——平滑跳转的途中也跟着走，两栏始终对得上。
  onLeftPaneScroll();
  if (landingPage !== null) {
    // 跳转的滚动还在走：重新计时，停下来 180ms 后才算到位；途中不改页码。
    armLanding();
    return;
  }
  if (performance.now() < anchorHoldUntil) {
    // 比例变化后把阅读位置放回原处的那一次滚动：正在读的位置没变，页码也不变。
    return;
  }
  const page = pageAtViewportMiddle();
  if (page !== null) {
    currentPageNumber.value = page;
  }
  // 当前节按阅读线判（视口顶往下三分之一那条线上方最近的节标题，五期 E-2/F4）。
  sectionEmphasis.updateCurrent();
}

// ---------- 给 AI 用的文本（对话上下文、整篇翻译）----------
/** 某一页的文字片段与页面范围；没有文本层的页按空页处理。 */
async function pageItems(pageNumber: number): Promise<{ items: TextItem[]; bounds?: PageBounds }> {
  const page = await getPage(pageNumber);
  if (typeof page.getTextContent !== "function") {
    return { items: [] };
  }
  const [content, viewport] = await Promise.all([
    page.getTextContent(),
    Promise.resolve(page.getViewport({ scale: 1 })),
  ]);
  const viewBox = viewport.viewBox;
  return {
    items: content.items as TextItem[],
    bounds: { top: viewBox[3], bottom: viewBox[1], left: viewBox[0], right: viewBox[2] },
  };
}

/** 当前页的文本（对话上下文）。取不到不影响提问：按没有页文本处理。 */
async function pageTextOf(pageNumber: number): Promise<string> {
  const page = await pageItems(pageNumber);
  return itemsToText(page.items, page.bounds);
}

let fullTextRequest: Promise<string> | null = null;

/** 文献加载这一趟（open()）。加载完之前就被要全文的调用方先等它（见 extractFullText）。 */
let openTask: Promise<void> = Promise.resolve();

/** 全文文本（整篇翻译、译文 ↔ PDF 滚动联动、页级缓存共用）；只提取一次，失败后可重试。 */
function fullTextOf(): Promise<string> {
  if (!fullTextRequest) {
    fullTextRequest = extractFullText().catch((error: unknown) => {
      fullTextRequest = null;
      throw error;
    });
  }
  return fullTextRequest;
}

async function extractFullText(): Promise<string> {
  // 文献还没加载完就被要全文（刚打开就点了「全文翻译」）：等加载完再抽。不等的话这里按 0 页
  // 抽出一个空串，还会被 fullTextOf 记住——这一趟里排版保真再也没有版面可画，整篇翻译送出去的
  // 也是空文。
  if (loading.value) {
    await openTask;
  }
  const pages = [];
  for (let n = 1; n <= pageCount.value; n++) {
    pages.push(await pageItems(n));
  }
  // 顺手记下每页的规整文本：页级缓存（D1）写的和对话上下文用的都是它。
  pageIndex = pageTextIndex(pages);
  // 排版保真的段落几何与段落对位（三期 R3/T1）：素材就是这几页的原文。
  pageSources = pages;
  rebuildTranslateLayouts();
  // 脉络页的节范围、要点输入也要这份素材（五期 E-2/F1、F3）：加一告诉它素材换了。
  layoutRevision.value += 1;
  const fullText = joinPages(pageIndex.map((page) => page.text));
  // 确认浮层报的词数（v0.4.6/#8）：同一份全文，顺手数一遍。
  fullTextWords.value = countWords(fullText);
  return fullText;
}

/**
 * 页级文本缓存（二期前置 D1）：打开文献后把每页规整文本回传 Rust 落库。
 * 与整篇翻译共用同一次全文抽取（fullTextOf 只跑一遍），缓存的是同一条
 * 管线出来的文本；服务端按内容指纹跳过没变的页。后台执行，失败不影响阅读。
 */
async function cachePageTexts(): Promise<void> {
  try {
    await fullTextOf();
    if (!pageIndex) {
      return;
    }
    const { savePageTexts } = await import("../../api/library");
    await savePageTexts(
      props.paper.id,
      pageIndex.map((page, i) => ({ pageNo: i + 1, text: page.text })),
    );
  } catch {
    // 文献刚被删、命令没接上等都只意味着这次没缓存成，不影响阅读。
  }
}

onMounted(() => {
  openTask = open();
  useSelectionTranslations(props.paper.id);
  void loadNotes(props.paper.id);
  void loadHighlights(props.paper.id);
  registerReader({
    currentPage: () => currentPageNumber.value,
    pageText: pageTextOf,
  });
  window.addEventListener("keydown", onKeydown);
  // 字体加载完（正文栏的界面字体变了、行高跟着变）：落点按当前文本层重量一遍。
  document.fonts?.addEventListener("loadingdone", scheduleLandingRelayout);
  void document.fonts?.ready.then(scheduleLandingRelayout);
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown);
  document.fonts?.removeEventListener("loadingdone", scheduleLandingRelayout);
  closeSelectionTranslation();
  resizeObserver?.disconnect();
  registerReader(null);
  clearNoteTimers();
  if (landingTimer !== null) {
    clearTimeout(landingTimer);
    landingTimer = null;
  }
  // 冲刷未保存的阅读进度（不等结果）。
  void flushProgress();
  void pdfDestroy?.();
});

async function open() {
  const t0 = performance.now();
  openStart.value = t0;
  try {
    let bytes: ArrayBuffer;
    if (props.devSourceUrl) {
      bytes = await (await fetch(props.devSourceUrl)).arrayBuffer();
    } else {
      const { readPaper } = await import("../../api/library");
      bytes = await readPaper(props.paper.id);
    }
    const t1 = performance.now();
    perf.value.loadMs = Math.round(t1 - t0);

    const loaded = await loadPdf(bytes);
    const t2 = performance.now();
    perf.value.parseMs = Math.round(t2 - t1);
    pdfDoc.value = loaded.doc;
    pdfDestroy = loaded.destroy;

    const restored = Math.min(
      Math.max(props.paper.currentPage || 1, 1),
      Math.max(loaded.doc.numPages, 1),
    );
    currentPageNumber.value = restored;
    basePageWidth.value = (await getPage(1)).getViewport({ scale: 1 }).width;
    // 解析书签（T4.3）：无 outline 时入口直接不显示。
    outlineItems.value = await resolveOutline(loaded.doc);
    loading.value = false;
    // 页级文本缓存（二期前置 D1）：后台按页落库；开发直连源没有后端，跳过。
    if (!props.devSourceUrl) {
      void cachePageTexts();
    }
    if (props.translateOnOpen) {
      // 文献列表行尾菜单的「全文翻译」：一进来就是并排译文视图，但和手点一样先确认
      // （v0.4.6/#8）：确认浮层贴在译文条的「翻译全文」旁边，确认才发请求。
      void openTranslationPane().then(async () => {
        if (!translateOpen.value) {
          return;
        }
        if (jobCanStart(translationJob)) {
          await nextTick();
          const anchor = translateStartButton.value;
          if (anchor !== null) {
            await askTranslate("translate", anchor);
          }
        } else {
          // 缓存全译完了：对一下现在的切段规则，对不上就把差的那几段译掉（P5B2/C1）。
          void resyncTranslation(props.paper.id, translationTextOf);
        }
      });
    }
    // 恢复到上次的页（连续模式下滚动过去）。带着跳页请求的不恢复：目标页优先。
    if (restored > 1 && pendingJump === null) {
      requestAnimationFrame(() => {
        // 这一帧还没到就翻走了（跳转刚到）：别再把页面拉回上次的页。
        if (currentPageNumber.value === restored) {
          landOn(restored);
          scrollToPage(restored, false);
        }
      });
    }
    // 打开过程中（或挂载时）带了跳页请求（二期 E1/E2）：文档就绪了，现在跳。要等一帧：
    // loading 刚放下，连续模式的各页要到下一帧才画出来，现在找滚动目标会落空——落空的
    // 话「落定」时会按视口中线把页码算回去（浏览器 + 联调桥里实测：跳到第 3 页又被算回第 1 页）。
    if (pendingJump !== null) {
      const jump = pendingJump;
      pendingJump = null;
      requestAnimationFrame(() => goToPage(jump.page));
    }
  } catch (e) {
    errorMessage.value = `PDF 加载失败：${String(e)}`;
    loading.value = false;
  }
}

// ---------- 书签（outline，T4.3） ----------
/** 解析后的书签树；空数组 = 无书签（入口隐藏）。 */
const outlineItems = shallowRef<OutlineNavItem[]>([]);
/** 书签的目标坐标（PDF 用户空间），按节键：脉络页把书签落到版面块上时用（五期 E-2/F1）。 */
const outlineDests = shallowRef<Record<string, DestPoint>>({});
/** 书签侧栏开关。 */
const outlineOpen = ref(false);

/** pdf.js outline 原始条目（结构子集）。 */
interface RawOutlineItem {
  title: string | null;
  dest: unknown;
  items?: RawOutlineItem[];
}

async function resolveOutline(doc: PdfDocument): Promise<OutlineNavItem[]> {
  let raw: RawOutlineItem[] | null = null;
  try {
    raw = (await doc.getOutline()) as unknown as RawOutlineItem[] | null;
  } catch {
    raw = null;
  }
  if (!raw || raw.length === 0) {
    outlineDests.value = {};
    return [];
  }
  const dests: Record<string, DestPoint> = {};
  const convert = async (items: RawOutlineItem[], path: string): Promise<OutlineNavItem[]> =>
    Promise.all(
      items.map(async (item, index) => {
        // 节键与节目录（outlineSections 的 flattenOutline）同一个算法：树上的下标路径。
        const key = path === "" ? String(index) : `${path}.${index}`;
        const { pageNumber, point } = await resolveDest(item.dest, doc);
        if (point) {
          dests[key] = point;
        }
        return {
          title: (item.title ?? "").trim() || "（无标题）",
          pageNumber,
          children: item.items ? await convert(item.items, key) : [],
        };
      }),
    );
  const tree = await convert(raw, "");
  outlineDests.value = dests;
  return tree;
}

/** dest（命名目标或 [pageRef, ...] 数组）→ 页码，顺带读出目标坐标；解析失败页码是 null。 */
async function resolveDest(
  dest: unknown,
  doc: PdfDocument,
): Promise<{ pageNumber: number | null; point: DestPoint | null }> {
  try {
    let target = dest;
    if (typeof target === "string") {
      target = await doc.getDestination(target);
    }
    if (Array.isArray(target) && target[0] !== undefined && target[0] !== null) {
      const pageIndex = await doc.getPageIndex(target[0] as never);
      // 目标坐标（五期 E-2/F1）：XYZ / FitH 这类带坐标的才有；整页适配的是 null。
      return { pageNumber: pageIndex + 1, point: destPointOf(target) };
    }
  } catch {
    // 单条书签解析失败不影响整棵树。
  }
  return { pageNumber: null, point: null };
}

// ---------- 书签的中文译名（五期 P5B2/D2，owner 反馈 5 后半） ----------
/**
 * 批量译名兜底的结果：书签标题 → 中文名。面板第一次打开时按需取——整篇译文里配不上的
 * 书签标题一次交给后端（它有缓存 outline_zh，同一篇通常只有头一回真的调模型）。
 * 零成本匹配不靠它，见 [`outlineZhNames`]。
 */
const outlineZhFallback = ref<Record<string, string>>({});
/**
 * 让译名表重算的信号：判「同一页」用的页文本（pageIndex）是普通变量、不是响应式的，
 * 页文本就绪时要靠这个计数器通知；兜底结果到达时走 outlineZhFallback 自己的响应。
 */
const outlineZhRevision = ref(0);
/** 这一趟已经取过兜底译名的文献：一篇只取一次（取失败的不记，下次开书签栏再试）。 */
const outlineZhRequested = new Set<number>();

/** 这一页的规整文本（全文抽完才有；抽完之前或页码越界都是 undefined）。 */
function outlinePageText(page: number): string | undefined {
  return pageIndex?.[page - 1]?.text;
}

/**
 * 每条书签的中文名：先看整篇译文里配不配得到（零成本，见 reader/outlineZh.ts 的
 * matchTitleZh——译文一段一段译完，配到的会陆续出现），配不上的用兜底表里的；都没有不进表。
 */
const outlineZhNames = computed<Map<OutlineNavItem, string>>(() => {
  void outlineZhRevision.value;
  const fallback = outlineZhFallback.value;
  const segments = translationJob.segments;
  const names = new Map<OutlineNavItem, string>();
  /** 同一页上的翻译段只筛一次。 */
  const segmentsByPage = new Map<number, ReturnType<typeof segmentsOnPage>>();
  const visit = (items: OutlineNavItem[]) => {
    for (const item of items) {
      let zh: string | null = null;
      if (item.pageNumber !== null && pageIndex !== null) {
        const page = item.pageNumber;
        if (!segmentsByPage.has(page)) {
          segmentsByPage.set(page, segmentsOnPage(outlinePageText(page), segments));
        }
        zh = matchTitleZh(item.title, segmentsByPage.get(page) ?? []);
      }
      zh ||= fallback[item.title] ?? null;
      if (zh) {
        names.set(item, zh);
      }
      visit(item.children);
    }
  };
  visit(outlineItems.value);
  return names;
});

function outlineZhOf(item: OutlineNavItem): string {
  return outlineZhNames.value.get(item) ?? "";
}

/**
 * 书签的中文名（书签栏打开时叫）：先读整篇译文缓存——只是读，不发起翻译——做零成本匹配；
 * 还没有中文名的书签标题一次交给后端批量译名。一篇一趟只做一次；批量译名失败（没配模型、
 * 网络不通）时书签只显示英文，下次打开书签栏再试。
 */
async function ensureOutlineZh() {
  const paperId = props.paper.id;
  if (outlineZhRequested.has(paperId)) {
    return;
  }
  outlineZhRequested.add(paperId);
  try {
    // 页文本用来判「同一页」；翻译缓存是零成本匹配的来源。
    await fullTextOf();
    await openTranslation(paperId);
  } catch {
    // 取不到就只剩兜底那一条路。
  }
  outlineZhRevision.value += 1;
  const missing = new Set<string>();
  const collect = (items: OutlineNavItem[]) => {
    for (const item of items) {
      if (!outlineZhNames.value.has(item)) {
        missing.add(item.title);
      }
      collect(item.children);
    }
  };
  collect(outlineItems.value);
  if (missing.size === 0) {
    return;
  }
  try {
    const table = await translateOutlineTitles([...missing]);
    if (props.paper.id === paperId) {
      outlineZhFallback.value = { ...outlineZhFallback.value, ...table };
    }
  } catch {
    outlineZhRequested.delete(paperId);
  }
}

function toggleOutline() {
  outlineOpen.value = !outlineOpen.value;
  if (outlineOpen.value) {
    void ensureOutlineZh();
  }
}

/** 点一条书签：翻过去。浮层保持打开（v0.4.3/A1，owner 反馈：A3 的「点一条收起」作废）——
 * 一串书签之间来回跳，每次都把浮层收了太烦；手动收起照旧走工具箱里的「书签」钮。 */
function onOutlineNavigate(pageNumber: number) {
  goToPage(pageNumber);
}

// ---------- 翻页 / 跳页 ----------
// 「脉络」当前节高亮跟随：阅读器是 currentPageNumber 的唯一权威；挂载 / 页码变化时单向发出去，
// 右栏的脉络目录按这页的节范围高亮。阅读器不反向读取 readerNav.page（避免总线回环）。
watch(
  [pageCount, currentPageNumber, outlineItems],
  () => {
    publishReaderNav({
      paperId: props.paper.id,
      outline: outlineItems.value,
      pageCount: pageCount.value,
      page: currentPageNumber.value,
    });
  },
  { immediate: true },
);

// ---------- 脉络页的节范围与要点输入（五期 E-2，P5E2/F1、F3）----------
// 活都在 useSectionOutline 里；阅读器只给它读数、在全文抽完时叫它一声。
const sectionOutline = useSectionOutline({
  paperId: () => props.paper.id,
  outline: () => outlineItems.value,
  dests: () => outlineDests.value,
  pageCount: () => pageCount.value,
  layoutRevision: () => layoutRevision.value,
  sources: () => pageSources,
  pageIndex: () => pageIndex,
  segments: () => translationJob.segments,
  translating: () => translationJob.translating,
  translationLoading: () => translationJob.loading,
  ensureTranslationCache: () => openTranslation(props.paper.id),
  titleFallback: () => outlineZhFallback.value,
  // 当前所在的节（下面 useSectionEmphasis 报的）：要点队列里它排最前面。
  currentKey: () => sectionEmphasis.currentKey.value,
});

// ---------- 当前节与标题强调（五期 E-2，P5E2/F4）----------
// 阅读线按原文栏量；滚动、跳转到位、缩放、文本层画好时叫它一声。
const sectionEmphasis = useSectionEmphasis(
  {
    spans: sectionOutline.spans,
    blocks: sectionOutline.blocks,
    ready: sectionOutline.ready,
    scale: () => effectiveScale.value,
    scrollEl: () => scrollEl.value,
    textLayerOf: liveLayerOf,
  },
  { onChange: (key) => sectionOutline.focusDigest(key) },
);
// 当前节标题的强调条（模板里按页比）：单独拎出来，模板里的顶层 ref 才会自动解包。
const sectionTitleMarker = sectionEmphasis.titleMarker;

// 跳转到位、切换单页 / 连续、缩放之后阅读线落在别处了：当前节重量一次。
watch(
  [currentPageNumber, mode, effectiveScale],
  () => void nextTick(sectionEmphasis.updateCurrent),
);

function clampPage(n: number): number {
  return Math.min(Math.max(n, 1), Math.max(pageCount.value, 1));
}

function goToPage(n: number) {
  const target = clampPage(n);
  currentPageNumber.value = target;
  if (mode.value === "continuous") {
    landOn(target);
    scrollToPage(target, true);
  }
}

function scrollToPage(n: number, smooth: boolean) {
  const el = scrollEl.value?.querySelector(`[data-testid="pdf-page-${n}"]`);
  el?.scrollIntoView?.({ block: "start", behavior: smooth ? "smooth" : "auto" });
}

function prevPage() {
  goToPage(currentPageNumber.value - 1);
}

function nextPage() {
  goToPage(currentPageNumber.value + 1);
}

function submitPageNumber() {
  // type="number" 的 v-model 会给 number（空时为空字符串），统一按字符串处理。
  const raw = String(pageNumberInput.value ?? "").trim();
  const n = Number(raw);
  if (raw !== "" && Number.isInteger(n) && n >= 1) {
    goToPage(n);
  }
  editingPage.value = false;
  pageNumberInput.value = "";
}

/** PdfPage 首次渲染完成：结算首页出图耗时。 */
function onRendered(pageNumber?: number) {
  if (perf.value.renderMs === 0 && openStart.value !== null) {
    perf.value.renderMs = Math.round(performance.now() - openStart.value);
  }
  // 页出图了（缩放后重画、翻回来、按需渲染）：落点在这一页上就按当前文本层重量一遍。
  if (pageNumber === undefined || landing.value?.page === pageNumber) {
    scheduleLandingRelayout();
  }
}

// ---------- 缩放 ----------
function setManualScale(scale: number) {
  fitWidth.value = false;
  // 手动缩放的范围与排版保真 spike 对齐（三期 R3/T1）：0.8–3 倍。
  manualScale.value = Math.min(Math.max(scale, 0.8), 3);
}

/** 缩放只管原文栏（译文栏按自己的宽度适宽）：原文收着时缩放钮没有看得见的效果，
 *  置灰，快捷键同样不动（UX1/G1）。 */
const zoomLocked = computed(() => translatePaneOpen.value && originalCollapsed.value);
const ZOOM_LOCKED_TITLE = "原文收着时缩放不可用：译文栏按自己的宽度适宽（恢复并排后可用）";

function zoomIn() {
  if (zoomLocked.value) {
    return;
  }
  setManualScale(effectiveScale.value + 0.2);
}

function zoomOut() {
  if (zoomLocked.value) {
    return;
  }
  setManualScale(effectiveScale.value - 0.2);
}

function toggleFitWidth() {
  if (zoomLocked.value) {
    return;
  }
  fitWidth.value = !fitWidth.value;
}

function switchMode() {
  mode.value = mode.value === "continuous" ? "single" : "continuous";
  if (mode.value === "continuous") {
    // 回到当前页。
    requestAnimationFrame(() => {
      landOn(currentPageNumber.value);
      scrollToPage(currentPageNumber.value, false);
    });
  }
}

/**
 * 一次一页：换了页（或刚切到这个模式）就从页首开始看。
 * 滚动位置属于滚动区，不属于页：上一页滚到了下半页，或者从上下滚动滚在中间时切过来，
 * 这个位置会原样留给新页面，新页面一出来顶部就在视口外面（M7 F8）。
 */
watch([mode, currentPageNumber], async () => {
  if (mode.value !== "single") {
    return;
  }
  await nextTick();
  if (scrollEl.value) {
    scrollEl.value.scrollTop = 0;
    scrollEl.value.scrollLeft = 0;
  }
});

/** 工具栏按钮上的一句话说明（按钮文字写的是当前模式）。 */
const modeHint = computed(() =>
  mode.value === "continuous"
    ? "现在是上下滚动：所有页连成一长条，滚动阅读。点一下换成一次一页。"
    : "现在是一次一页：一屏一页，用 ← → 翻页。点一下换成上下滚动。",
);

// ---------- 快捷键 ----------
function onKeydown(event: KeyboardEvent) {
  if (props.covered) {
    return;
  }
  // ⌘F / Ctrl+F：打开文档内搜索（焦点在别的输入框里也照开，开了就把焦点交给搜索框）。
  if (
    !event.shiftKey &&
    !event.altKey &&
    (event.metaKey || event.ctrlKey) &&
    event.key.toLowerCase() === "f"
  ) {
    event.preventDefault();
    search.open();
    return;
  }
  const target = event.target as HTMLElement | null;
  if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
    return;
  }
  switch (event.key) {
    case "ArrowLeft":
      prevPage();
      break;
    case "ArrowRight":
      nextPage();
      break;
    case "+":
    case "=":
      zoomIn();
      break;
    case "-":
      zoomOut();
      break;
    case "Escape":
      // 知识跳转留下的框和底色：Esc 收掉（五期 UX2/A）；下面几样照旧先关。
      clearLanding();
      // 查找栏开着（焦点不在它的输入框里）：先关查找栏。
      if (search.state.open) {
        search.close();
      } else if (annotateMode.value) {
        annotateMode.value = false;
      }
      break;
    default:
      break;
  }
}

// 单页模式下页码变化时保持 key 更新（PdfPage 以 pageNumber 为 key 重挂载）。
watch(currentPageNumber, () => {
  pageNumberInput.value = "";
  scheduleProgressSave();
  // 翻页即上报（二期 E8 打磨项）：get_session_context 里「读者在第几页」保持最新。
  // 防抖与进度保存共用节奏，别每滚一屏都发一条 IPC。
  scheduleContextReport();
});

// ---------- 界面状态上报（二期 D4/E8：翻页即上报，防抖 500ms） ----------
let contextReportTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleContextReport() {
  if (props.devSourceUrl) {
    return;
  }
  if (contextReportTimer !== null) {
    clearTimeout(contextReportTimer);
  }
  contextReportTimer = setTimeout(() => {
    contextReportTimer = null;
    reportReaderPage(props.paper.id, currentPageNumber.value);
  }, 500);
}

onBeforeUnmount(() => {
  if (contextReportTimer !== null) {
    clearTimeout(contextReportTimer);
  }
});

// ---------- 阅读进度（T4.4：防抖 2s 保存，卸载时冲刷） ----------
let progressTimer: ReturnType<typeof setTimeout> | null = null;
/** 最近一次已保存（或初始恢复）的页码。 */
let lastSavedPage = props.paper.currentPage || 1;

function scheduleProgressSave() {
  if (props.devSourceUrl || currentPageNumber.value === lastSavedPage) {
    return;
  }
  if (progressTimer !== null) {
    clearTimeout(progressTimer);
  }
  progressTimer = setTimeout(() => void flushProgress(), 2000);
}

async function flushProgress() {
  if (progressTimer !== null) {
    clearTimeout(progressTimer);
    progressTimer = null;
  }
  const page = currentPageNumber.value;
  if (props.devSourceUrl || page === lastSavedPage) {
    return;
  }
  lastSavedPage = page;
  try {
    const { updateReadingProgress } = await import("../../api/library");
    await updateReadingProgress(props.paper.id, page);
  } catch {
    // 保存失败静默：下次翻页/关闭时再试（lastSavedPage 不回退）。
    lastSavedPage = -1;
  }
}
</script>

<template>
  <section class="pdf-reader" :class="{ covered: props.covered }">
    <!-- 工具条（三期 R4/T6 照原型 page-1 的 .toolbar 重排）：
         关闭 ‖ ‹ 页码 › ‖ 搜索 ‖ − 缩放 ＋ 适宽 ……  全文翻译 / 备注 / 书签 / 阅读模式 -->
    <header class="reader-toolbar">
      <!-- 关闭当前文献（R6-A/E3，owner 意见 7）：图标从收起的双箭头换成 ✕；行为照旧是
           R4/T3 拍板的「关掉文献回首页」。 -->
      <button
        type="button"
        class="icon-btn back-btn"
        data-testid="reader-close"
        aria-label="关闭文献"
        title="关闭文献"
        @click="emit('close')"
      >
        <AppIcon name="x" :size="14" />
      </button>
      <span class="tb-divider"></span>

      <div class="page-group">
        <button
          type="button"
          class="icon-btn"
          data-testid="prev-page"
          aria-label="上一页"
          title="上一页（←）"
          @click="prevPage"
        >
          <AppIcon name="chevron-left" :size="14" />
        </button>
        <!-- 页码：mono 的「3 / 9」，点一下换成输入框 -->
        <form class="page-jump" @submit.prevent="submitPageNumber">
          <input
            v-show="editingPage"
            ref="pageInputEl"
            v-model="pageNumberInput"
            type="number"
            min="1"
            :max="pageCount"
            class="page-input mono"
            data-testid="page-input"
            aria-label="跳到第几页"
            @blur="endPageEdit"
            @keydown.esc.stop="cancelPageEdit"
          />
          <button
            v-show="!editingPage"
            type="button"
            class="page-ind mono"
            data-testid="page-indicator"
            title="点一下输入页码"
            @click="startPageEdit"
          >
            {{ currentPageNumber }} / {{ pageCount || "…" }}
          </button>
        </form>
        <button
          type="button"
          class="icon-btn"
          data-testid="next-page"
          aria-label="下一页"
          title="下一页（→）"
          @click="nextPage"
        >
          <AppIcon name="chevron-right" :size="14" />
        </button>
      </div>
      <span class="tb-divider"></span>

      <button
        type="button"
        class="icon-btn"
        :class="{ 'is-active': search.state.open }"
        data-testid="search-toggle"
        aria-label="文档内搜索"
        title="文档内搜索（⌘F / Ctrl+F）"
        :aria-pressed="search.state.open"
        @click="search.toggle()"
      >
        <AppIcon name="search" :size="14" />
      </button>
      <span class="tb-divider"></span>

      <!-- 缩放只管原文栏：原文收着时（UX1/G1）三钮置灰——点了也看不见效果。 -->
      <div class="zoom-group">
        <button
          type="button"
          class="icon-btn"
          data-testid="zoom-out"
          aria-label="缩小"
          :disabled="zoomLocked"
          :title="zoomLocked ? ZOOM_LOCKED_TITLE : '缩小（−）'"
          @click="zoomOut"
        >
          <AppIcon name="minus" :size="14" />
        </button>
        <span class="mono zoom-level zoom-indicator" data-testid="zoom-indicator">{{
          zoomPercent
        }}</span>
        <button
          type="button"
          class="icon-btn"
          data-testid="zoom-in"
          aria-label="放大"
          :disabled="zoomLocked"
          :title="zoomLocked ? ZOOM_LOCKED_TITLE : '放大（+）'"
          @click="zoomIn"
        >
          <AppIcon name="plus" :size="14" />
        </button>
        <button
          type="button"
          class="seg-btn"
          :class="{ 'is-active': fitWidth }"
          data-testid="fit-width"
          :aria-pressed="fitWidth"
          :disabled="zoomLocked"
          :title="zoomLocked ? ZOOM_LOCKED_TITLE : '页面宽度铺满阅读区'"
          @click="toggleFitWidth"
        >
          适宽
        </button>
      </div>
      <div class="tb-spacer"></div>

      <button
        type="button"
        class="seg-btn"
        :class="{ 'is-active': translateOpen }"
        data-testid="translate-toggle"
        :title="
          translateOpen
            ? '收起译文'
            : '整篇翻译：左原文右译文并排，译文按原版式排版，图表公式在原位'
        "
        @click="toggleTranslateView"
      >
        <AppIcon name="globe" :size="13" />
        <span class="tb-optional">{{ translateOpen ? "收起译文" : "全文翻译" }}</span>
      </button>
      <button
        type="button"
        class="seg-btn"
        :class="{ 'is-active': annotateMode }"
        data-testid="annotations-toggle"
        :title="
          annotateMode
            ? '正在添加备注：点击页面上的位置放一条备注；Esc 或再点这里退出'
            : '添加备注：点一下，再点页面上的位置。已有的备注在右侧工具箱的「备注」标签里'
        "
        @click="toggleAnnotateMode"
      >
        <AppIcon name="note" :size="13" />
        <span class="tb-optional">{{
          annotateMode ? "点页面放备注…" : notes.length > 0 ? `备注 ${notes.length}` : "备注"
        }}</span>
      </button>
      <button
        v-if="outlineItems.length > 0"
        type="button"
        class="seg-btn"
        :class="{ 'is-active': outlineOpen }"
        data-testid="outline-toggle"
        title="书签导航"
        @click="toggleOutline"
      >
        书签
      </button>
      <!-- 阅读模式：按钮上写的是当前模式（二期 M7 F7 拍板的直白说法），点一下换 -->
      <button
        type="button"
        class="seg-btn is-active"
        data-testid="mode-toggle"
        :title="modeHint"
        @click="switchMode"
      >
        {{ mode === "continuous" ? "上下滚动" : "一次一页" }}
      </button>
    </header>

    <!-- 文档内搜索的查找栏（三期 R4/T6）：浮在工具条下面居中 -->
    <SearchBar
      v-if="search.state.open"
      :query="search.state.query"
      :count-text="search.countText.value"
      :indexing="search.state.indexing"
      :highlight-all="search.state.highlightAll"
      :focus-nonce="search.state.focusNonce"
      @update:query="search.setQuery"
      @next="search.step(1)"
      @prev="search.step(-1)"
      @toggle-all="search.setHighlightAll(!search.state.highlightAll)"
      @close="search.close"
    />

    <div v-if="loading" class="reader-state" data-testid="reader-loading">加载中…</div>
    <div v-else-if="errorMessage !== ''" class="reader-state error" data-testid="reader-error">
      {{ errorMessage }}
    </div>

    <!-- 并排译文的工具条（三期 R3/T1 起；R5-B/B1 起左右并排）：进度、表格开关、开始 -->
    <div
      v-if="!loading && errorMessage === '' && translateOpen"
      class="translate-inplace-bar"
      data-testid="translate-inplace-bar"
    >
      <span class="presentation-label" title="排版保真：左原文右译文并排，图表公式在原位"
        >排版保真：左原文右译文并排，图表公式在原位</span
      >
      <!-- 「包含表格翻译」开关（R6-B/D4，owner 意见 8：原来的按钮看不出选没选上）：
           复选框样式，勾上打勾着色，一眼可辨。 -->
      <button
        type="button"
        class="table-toggle"
        role="switch"
        :class="{ on: includeTables }"
        :aria-checked="includeTables"
        data-testid="translate-tables-toggle"
        :title="
          includeTables
            ? '正在翻译表格与图表标题（Figure/Table 题）：这些区域也会覆盖译文，开关已打开。点一下回到默认——原样保留原文'
            : '默认表格与图表标题（Figure/Table 题）不翻译（原样保留原文），开关关着。点一下把它们也译了（表格逐格摊回原位可能对不齐列）'
        "
        @click="toggleIncludeTables"
      >
        <span class="box" aria-hidden="true">{{ includeTables ? "✓" : "" }}</span>
        包含表格翻译
      </button>
      <!-- 收起原文（五期 UX1/G1，owner 意见 5）：收起后译文全宽，再点恢复原比例。
           左栏只是藏起来（移出文档流、布局不变），滚动位置与适宽全程保留。 -->
      <button
        type="button"
        class="table-toggle"
        role="switch"
        :class="{ on: originalCollapsed }"
        :aria-checked="originalCollapsed"
        data-testid="translate-original-toggle"
        :title="
          originalCollapsed
            ? '原文收着（译文全宽）。点一下恢复左右并排（比例与阅读位置原样回来）'
            : '收起原文：译文占满整个阅读区，再点一下恢复并排'
        "
        @click="toggleOriginalCollapsed"
      >
        <span class="box" aria-hidden="true">{{ originalCollapsed ? "✓" : "" }}</span>
        {{ originalCollapsed ? "显示原文" : "收起原文" }}
      </button>
      <span class="progress-text" data-testid="translate-progress-text">
        {{ inplaceProgress.text }}
      </span>
      <div
        v-if="inplaceProgress.total > 0"
        class="progress-bar"
        role="progressbar"
        aria-label="翻译进度"
        :aria-valuenow="inplaceProgress.percent"
        aria-valuemin="0"
        aria-valuemax="100"
      >
        <div class="progress-fill" :style="{ width: `${inplaceProgress.percent}%` }"></div>
      </div>
      <label class="concurrency" title="同时翻译的段数。本地模型算力有限时调小更稳">
        并发
        <select
          :value="concurrency"
          data-testid="translate-concurrency"
          :disabled="translationJob.translating"
          @change="onInplaceConcurrencyChange"
        >
          <option v-for="n in CONCURRENCY_CHOICES" :key="n" :value="n">{{ n }}</option>
        </select>
      </label>
      <button
        v-if="translationJob.translating"
        type="button"
        class="start-button progress-button"
        data-testid="translate-start"
        :disabled="translationJob.cancelling"
        title="取消这一轮翻译：已译完的页保留，后面排着的段不再发"
        @click="cancelInplaceTranslation"
      >
        {{ inplaceProgressLabel }}
      </button>
      <button
        v-else
        ref="translateStartButton"
        type="button"
        class="start-button"
        data-testid="translate-start"
        :disabled="!inplaceCanStart"
        @click="startInplaceTranslation"
      >
        {{ inplaceStartLabel }}
      </button>
      <button
        type="button"
        class="start-button"
        data-testid="translate-retry"
        :disabled="translationJob.translating || translationJob.loading"
        :title="
          translationJob.translating
            ? '这一轮翻译正在跑：进度在左边显示，完成后按钮恢复可用'
            : '丢掉当前译文缓存，从当前 PDF 重新翻译整篇并覆盖旧译文'
        "
        @click="restartInplaceTranslation"
      >
        {{ translationJob.translating ? "翻译中…" : "重新翻译" }}
      </button>
      <span
        v-if="translationJob.error !== '' || concurrencyError !== '' || includeTablesError !== ''"
        class="translate-error-text"
        data-testid="translate-error"
        role="alert"
      >
        {{
          translationJob.error !== ""
            ? translationJob.error
            : concurrencyError !== ""
              ? concurrencyError
              : includeTablesError
        }}
      </span>
    </div>

    <div v-if="!loading && errorMessage === ''" class="reader-body">
      <!-- 书签侧栏（无书签时整个入口不渲染）。并排译文开着时改成浮层（P5B1/A3，owner 反馈 5）：
           原先并排时整栏不渲染（按钮亮着、栏不出来）；常驻又会把译文栏挤没。浮层铺在原文栏
           左缘、不占两栏宽度。点一条跳页后浮层保持打开（v0.4.3/A1，覆盖 A3 的「点完收起」）；
           手动收起照旧走工具箱里的「书签」钮 -->
      <aside
        v-if="outlineOpen && outlineItems.length > 0"
        class="outline-panel"
        :class="{ 'is-floating': translatePaneOpen }"
        data-testid="outline-panel"
      >
        <h3>书签</h3>
        <ul class="outline-root">
          <OutlineNode
            v-for="(item, i) in outlineItems"
            :key="i"
            :item="item"
            :depth="0"
            :zh-of="outlineZhOf"
            :zh-first="translatePaneOpen"
            @navigate="onOutlineNavigate"
          />
        </ul>
      </aside>

      <!-- 备注的放置提示与出错提示（R1/T3 起备注列表在工具箱的备注标签里，这里只剩提示条） -->
      <div
        v-if="annotateMode || noteDraft !== null || noteErrorText !== '' || landingNotice !== ''"
        class="annotation-status"
        data-testid="annotation-status"
      >
        <div v-if="landingNotice !== ''" class="annotations-hint" data-testid="landing-notice">
          {{ landingNotice }}
        </div>
        <div v-if="annotateMode" class="annotations-hint" data-testid="annotations-hint">
          点页面上的任意位置放一条备注，写完点别处保存；Esc 取消放置。
        </div>
        <div
          v-else-if="noteDraft !== null"
          class="annotations-hint"
          data-testid="annotations-draft-hint"
        >
          写完点别处或按 Enter 保存；没写内容就收起，不会留下空备注。
        </div>
        <div v-if="noteErrorText !== ''" class="annotations-error" data-testid="annotations-error">
          {{ noteErrorText }}
          <button
            type="button"
            class="annotation-error-close"
            title="关掉提示"
            @click="clearNoteError"
          >
            ×
          </button>
        </div>
      </div>

      <!-- 左栏：原文页（并排译文开着时按分割条的宽度让位，R5-B/B1） -->
      <div
        ref="scrollEl"
        class="reader-scroll"
        :class="{ single: mode === 'single', 'search-all-off': !search.state.highlightAll }"
        :style="leftPaneStyle"
        data-testid="reader-scroll"
        @scroll="onReaderScroll"
        @contextmenu="onReaderContextMenu"
        @click="onReaderClick"
      >
        <!-- 连续滚动：全部页占位，按需渲染；单页模式：只渲染当前页（key 带模式，切页即重挂） -->
        <PdfPage
          v-for="n in renderedPages"
          :key="`${mode}-${n}`"
          :get-page="getPage"
          :page-number="n"
          :scale="effectiveScale"
          @rendered="onRendered"
          @textlayer="onTextLayer"
        >
          <template #overlay="{ pageNumber, rendered }">
            <!-- 原文栏只放备注层（可点可拖）；译文在右栏（R5-B/B1 起并排） -->
            <div
              class="annotation-layer"
              :class="{ inserting: annotateMode, 'has-editor': editorOnPage(pageNumber) }"
              :data-testid="`annotation-layer-${pageNumber}`"
              :title="annotateMode ? '点击这个位置放一条备注' : undefined"
              @click="onLayerClick($event, pageNumber)"
            >
              <!-- 位置备注 = 图钉；文字备注 = 选区行尾的角标（选中的文字与底色本身画在文本层里） -->
              <template v-for="note in notesForPage(pageNumber)" :key="note.id">
                <NoteFlag
                  v-if="isTextNote(note) && flagPositions.get(note.id) !== undefined"
                  :note="note"
                  :x="flagPositions.get(note.id)!.x"
                  :y="flagPositions.get(note.id)!.y"
                  :below="flagPositions.get(note.id)!.below"
                  :align="flagPositions.get(note.id)!.align"
                  :highlight="highlightNoteId === note.id"
                  :editing="editingNoteId === note.id"
                  @locate="onNoteLocate(note.id)"
                  @edit="editingNoteId = note.id"
                  @remove="onNoteRemove(note.id)"
                />
                <NotePin
                  v-else-if="!isTextNote(note)"
                  :note="note"
                  :highlight="highlightNoteId === note.id"
                  :editing="editingNoteId === note.id"
                  @edit="editingNoteId = note.id"
                  @remove="onNoteRemove(note.id)"
                  @moved="(posX, posY) => onNoteMoved(note.id, posX, posY)"
                />
              </template>
              <!-- 还没存库的位置备注：刚点出来的那个位置上的图钉 + 输入浮层（这时还没建备注） -->
              <template v-if="noteDraft !== null && noteDraft.page === pageNumber">
                <NotePin :note="draftNote!" editing :highlight="false" @moved="onDraftMoved" />
                <NoteEditor
                  :style="draftAnchorStyle"
                  :page="pageNumber"
                  position
                  :anchor-half="13"
                  :saving="noteDraft.saving"
                  v-bind="draftEditorSide"
                  @save="onDraftSave"
                  @cancel="discardDraft"
                />
              </template>
              <!-- 还没存库的文字备注：选区行尾的输入浮层 -->
              <NoteEditor
                v-if="textDraft !== null && textDraft.page === pageNumber"
                :style="{ left: `${textDraft.x}px`, top: `${textDraft.y}px` }"
                :page="pageNumber"
                :saving="textDraft.saving"
                v-bind="editorPlacement(pageNumber, textDraft.x, textDraft.y, false)"
                @save="onTextDraftSave"
                @cancel="discardTextDraft"
              />
              <!-- 编辑已有备注（图钉 / 角标都走这一款浮层）；色板带入现色，可换可保持（v0.4.3/B3） -->
              <NoteEditor
                v-if="editingNote !== null && editingNote.page === pageNumber"
                :key="editingNote.id"
                :style="editorAnchorStyle(editingNote)"
                :page="editingNote.page"
                :position="!isTextNote(editingNote)"
                :initial="editingNote.content"
                :initial-color="editingNote.color"
                :anchor-half="isTextNote(editingNote) ? 0 : 13"
                :saving="noteSaving"
                v-bind="editorSide(editingNote)"
                @save="(content, color) => onNoteEditSave(editingNote!.id, content, color)"
                @cancel="closeNoteEditing"
              />
            </div>
            <!-- 当前节标题行首的强调条（五期 E-2/F4）：读到哪一节，那一节标题的字加粗（文本层里的
                 片段加类，见 useSectionEmphasis）、行首一条竖条。只看不点，不挡备注层。 -->
            <div
              v-if="sectionTitleMarker && sectionTitleMarker.page === pageNumber"
              class="sec-title-bar"
              :style="sectionTitleMarker.style"
              :data-key="sectionTitleMarker.key"
              data-testid="section-title-bar"
            ></div>
            <!-- 知识跳转的落点（五期 UX2/A）：画在页盒里（正文文档坐标系）。底色一行一个矩形、
                 multiply；蓝框框住命中文字块（版面块 + 内边距）；降级时框上挂一枚标签。
                 滚动停下之前整层隐形（is-shown 才亮）；这一页在重画（rendered 为 false）时整层先收，
                 新的文本层画好再按它重量——旧层上的位置就是残影。只看不点，不挡备注层。 -->
            <div
              v-if="landingView && landingView.page === pageNumber && rendered"
              class="kg-landing"
              :class="{ 'is-shown': landingShown }"
              :data-tier="landing?.tier"
              data-testid="kg-landing"
            >
              <div
                v-for="(rect, at) in landingView.tints"
                :key="`tint-${at}`"
                class="kg-tint"
                :style="rectStyle(rect)"
                data-testid="kg-tint"
              ></div>
              <div
                v-if="landingView.frame"
                class="kg-frame"
                :style="rectStyle(landingView.frame)"
                data-testid="kg-frame"
              >
                <span v-if="landingTag !== ''" class="kg-frame-tag" data-testid="kg-frame-tag">{{
                  landingTag
                }}</span>
              </div>
              <div
                v-if="landingView.probe"
                class="kg-probe"
                :style="rectStyle(landingView.probe)"
                data-testid="kg-probe"
              ></div>
            </div>
          </template>
        </PdfPage>
      </div>

      <!-- 分割条（R5-B/B1）：左右两栏之间的那条，拖着改比例（默认一半，两边最少 30%） -->
      <div
        v-if="translatePaneOpen && !originalCollapsed"
        class="pane-divider"
        :class="{ dragging: splitDragging }"
        data-testid="translate-pane-divider"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整原文与译文的宽度"
        title="拖动调整原文与译文的宽度"
        @pointerdown="onSplitterPointerDown"
        @pointermove="onSplitterPointerMove"
        @pointerup="onSplitterPointerUp"
        @pointercancel="onSplitterPointerUp"
      ></div>

      <!-- 右栏（R5-B/B1）：排版保真译文页——遮白与译文按原版式盖在自己的那份页面渲染上，
           公式、图表与没有译文的行露出原版。滚动双向联动（R6-B/D1），自己的宽度适宽。
           不带 pdf.js 文本层：这一栏可选的文字是译文块（B3），原文层垫在底下只会一次拖选抓两份字 -->
      <div
        v-if="translatePaneOpen"
        ref="translateScrollEl"
        class="reader-scroll translate-pane"
        :class="{ single: mode === 'single' }"
        data-testid="translate-pane"
        @scroll="onRightPaneScroll"
        @contextmenu="onTranslatedContextMenu"
      >
        <PdfPage
          v-for="n in renderedPages"
          :key="`translate-${mode}-${n}`"
          :get-page="getPage"
          :page-number="n"
          :scale="translateScale"
          :text-layer="false"
          @rendered="onRendered"
        >
          <template #overlay="{ pageNumber, inView }">
            <!-- 只在页面露出来时挂：几十页的论文每次段状态变化只重算看得见的那几页 -->
            <TranslatedPageLayer
              v-if="inView && pageLayoutOf(pageNumber) !== undefined"
              :layout="pageLayoutOf(pageNumber)!"
              :scale="translateScale"
              :segments="translationJob.segments"
              :marks="translatedMarksOf(pageNumber)"
            />
            <!-- 译文侧的备注草稿（R6-B/D3）：浮层浮在译文栏里，布局全程不切换 -->
            <NoteEditor
              v-if="translatedDraft !== null && translatedDraft.page === pageNumber"
              :style="{ left: `${translatedDraft.x}px`, top: `${translatedDraft.y}px` }"
              :page="pageNumber"
              :saving="translatedDraft.saving"
              v-bind="translatedDraftSide"
              @save="onTranslatedDraftSave"
              @cancel="discardTranslatedDraft"
            />
          </template>
        </PdfPage>
      </div>

      <!-- 对照栏（三期 R4/T7）：从翻译卡上固定下来的几条划线译文，竖着堆在阅读区右边 -->
      <TranslationPinRail v-if="pinRailOpen" />
    </div>

    <!-- 选区右键菜单（三期 R4/T5；R5-B/B6 起选中动作只经右键）：原文栏是
         翻译 / 解释 / 问 AI / 复制 / 添加备注 / 添加底色；译文栏（R6-B/D3）是
         问 AI / 复制 / 添加备注 / 添加底色（锚到对应原文位置），没锚到时只剩前两项 -->
    <SelectionContextMenu
      v-if="contextMenu !== null"
      :x="contextMenu.x"
      :y="contextMenu.y"
      :over-highlight="contextOverHighlight"
      :translated="contextMenu.translated !== null"
      :translated-mapped="contextMenu.translated?.source != null"
      @translate="onContextTranslate"
      @explain="onContextExplain"
      @copy="onContextCopy"
      @ask="onContextAsk"
      @note="onContextNote"
      @color="onContextColor"
      @clear-highlight="onContextClearHighlight"
      @close="closeContextMenu"
    />

    <!-- 划选翻译的流式译文浮层 -->
    <TranslateOverlay />

    <!-- 整篇翻译的确认浮层（v0.4.6/#8）：贴着点的那颗按钮，默认焦点在「取消」；
         没配模型时同一块浮层换成「去设置」。划词翻译不走这里（照旧一键）。 -->
    <TranslateConfirm
      :open="translateAskKind !== null"
      :anchor="translateAskAnchor"
      :title="translateAskKind === 'settings' ? '尚未配置模型服务' : '翻译全文？'"
      :message="
        translateAskKind === 'settings'
          ? '整篇翻译要先配置模型服务。配置好之后再回来翻译。'
          : translateAskMessage
      "
      :warning="translateAskWarning"
      :confirm-text="
        translateAskKind === 'settings'
          ? '去设置'
          : translateAskKind === 'restart'
            ? '重新翻译'
            : '翻译全文'
      "
      :settings-action="translateAskKind === 'settings'"
      @confirm="confirmTranslateAsk"
      @settings="openTranslateSettings"
      @cancel="closeTranslateAsk"
    />

    <!-- 性能打点（视觉隐藏，验收实测读取） -->
    <span class="perf-timing" data-testid="perf-timing">{{ perfSummary }}</span>
  </section>
</template>

<style scoped>
.pdf-reader {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

/* 被设置页盖住（R1/T4）：只藏不撤——版面原样留着，滚动位置、缩放、译文面板都不动，
   回来还在原处。不能用 display: none（滚动位置会清零）也不能卸载重建（会重载 PDF）。 */
.pdf-reader.covered {
  visibility: hidden;
}

/* 工具条（三期 R4/T6 照原型 .toolbar）：44px 高；图标钮 + mono 读数，右侧一排 seg-btn。
   全文翻译 / 备注 的文字在窄窗口里收起（只留图标，说明在 title 里），内容不伸出显示范围。 */
.reader-toolbar {
  container-type: inline-size;
  display: flex;
  /* 放不下就换行，不被右缘切掉：最窄的窗口（960）里再手动展开 AI 栏，阅读区只剩 360px，
     窄到那个地步光靠藏文字标签（下面的容器查询）已经收不进一排（三期 R4 收尾轮的
     溢出护栏抓到）。一行放得下时和以前一样高（44px）。 */
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 8px;
  min-height: 44px;
  padding: 0 14px;
  border-bottom: 1px solid var(--border);
  flex: 0 0 auto;
}

.tb-spacer {
  flex: 1 1 0;
  min-width: 0;
}

.tb-divider {
  flex: none;
  width: 1px;
  height: 18px;
  background: var(--border);
  margin: 0 4px;
}

.zoom-group,
.page-group {
  display: flex;
  align-items: center;
  flex: none;
}

.zoom-indicator {
  min-width: 42px;
  text-align: center;
  font-size: 12px;
  color: var(--muted);
}

/* 原文收着时「适宽」置灰（UX1/G1）：与 .icon-btn[disabled] 同一副面孔。 */
.zoom-group .seg-btn[disabled] {
  opacity: 0.35;
  cursor: not-allowed;
}

.page-jump {
  display: flex;
  align-items: center;
}

.page-ind {
  font-family: var(--font-mono);
  font-size: 12px;
  letter-spacing: 0.06em;
  color: var(--muted);
  white-space: nowrap;
  background: none;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  padding: 3px 4px;
  cursor: text;
}

.page-ind:hover {
  color: var(--fg);
  background: var(--surface);
  border-color: var(--border);
}

.page-input {
  width: 64px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 2px 6px;
  font-size: 12px;
  font-family: inherit;
  color: var(--fg);
  background-color: var(--bg);
  text-align: center;
}

@container (max-width: 780px) {
  .tb-optional {
    display: none;
  }
}

.reader-state {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--fg-2);
}

.reader-state.error {
  color: var(--danger);
}

.reader-body {
  position: relative;
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.outline-panel {
  width: 220px;
  flex: 0 0 220px;
  border-right: 1px solid var(--border);
  background-color: var(--surface);
  overflow: auto;
  padding: 10px 8px;
}

.outline-panel h3 {
  margin: 0 0 8px;
  font-size: 12px;
  color: var(--fg-2);
}

/* 并排译文开着时（P5B1/A3，owner 反馈 5）：书签栏改浮层——绝对定位铺在原文栏左缘，不占两栏的
   宽度（常驻的 220px 会把译文栏挤没），铺画布色；点一条后收起。基准是 .reader-body（relative）。 */
.outline-panel.is-floating {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  z-index: 5;
  flex: none;
  border-right: 1px solid var(--border);
  background-color: var(--bg);
}

.outline-root {
  margin: 0;
  padding: 0;
}

/* 放置/出错的提示条（R1/T3）：浮在阅读区顶部居中，不再占一列侧栏 */
.annotation-status {
  position: absolute;
  top: 8px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 5;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: min(520px, 80%);
}

.annotations-hint {
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  font-size: 12px;
  line-height: 1.6;
  color: var(--fg);
  background-color: var(--surface-warm);
}

.annotations-error {
  display: flex;
  align-items: flex-start;
  gap: 4px;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  font-size: 12px;
  line-height: 1.5;
  color: var(--danger);
  background-color: color-mix(in srgb, var(--danger) 14%, var(--surface));
  overflow-wrap: anywhere;
}

.annotation-error-close {
  flex: 0 0 auto;
  border: none;
  background: transparent;
  color: inherit;
  font-size: 14px;
  line-height: 1;
  padding: 0 2px;
  cursor: pointer;
}

.annotation-layer {
  position: absolute;
  inset: 0;
  /* 默认不挡文本选择；插入模式才接住点击 */
  pointer-events: none;
  z-index: 2;
}

.annotation-layer.inserting {
  pointer-events: auto;
  cursor: crosshair;
}

/* 这一层上开着备注输入浮层（三期 R4/T5）：浮层会伸到相邻的页上，要盖在它们上面。 */
.annotation-layer.has-editor {
  z-index: 6;
}

.reader-scroll {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  padding: 16px 0;
  background-color: color-mix(in srgb, #808080 14%, var(--bg));
  /* 阅读位置由组件自己在比例变化时锚定（见 captureAnchor）；浏览器的滚动锚定在 WebKit 里没有，
     关掉它，两种引擎的行为才一致。 */
  overflow-anchor: none;
}

/* 一次一页：页面居中靠自动外边距，不用 align-items / justify-content 的 center。
   center 对齐在页面比滚动区高（或宽）的时候，会把超出的一半放到起点之前——页面顶部落在滚动原点
   上方，怎么滚也回不来，永远被遮着（M7 F8）。自动外边距放得下时居中，放不下时贴着起点。 */
.reader-scroll.single {
  display: flex;
}

.reader-scroll.single > :deep(.pdf-page) {
  margin: auto;
}

/* 分割条（R5-B/B1）：两栏之间 7px 的竖条，指针按列宽方向拖。 */
.pane-divider {
  flex: 0 0 7px;
  cursor: col-resize;
  background-color: var(--bg);
  border-left: 1px solid var(--border);
  border-right: 1px solid var(--border);
  touch-action: none;
}

.pane-divider:hover,
.pane-divider.dragging {
  background-color: var(--surface-hover);
}

/* 右栏（译文页）：与左栏同一套滚动容器样式（灰底、按需渲染），宽度吃剩余的全部。 */
.translate-pane {
  flex: 1 1 auto;
}

.perf-timing {
  position: absolute;
  left: -9999px;
}

/* 排版保真的工具条（三期 R3/T1）：与译文面板的工具条同一套控件的观感。 */
.translate-inplace-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 12px;
  border-bottom: 1px solid var(--border);
  background-color: var(--surface);
  flex: 0 0 auto;
  overflow: hidden;
}

.translate-inplace-bar .switch {
  flex: 0 0 auto;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--fg);
  font-family: inherit;
  font-size: 12px;
  padding: 3px 8px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  white-space: nowrap;
}

.translate-inplace-bar .switch:hover {
  background-color: var(--surface-hover);
}

/* 「包含表格翻译」开关（R6-B/D4）：复选框样式——框 + 勾，开着的时候框线、勾和文字
   都用强调色，关着的时候灰。两套主题里勾与未勾一眼分得开。 */
.table-toggle {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: none;
  background: transparent;
  color: var(--fg-2);
  font-family: inherit;
  font-size: 12px;
  padding: 3px 6px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  white-space: nowrap;
}

.table-toggle:hover {
  background-color: var(--surface-hover);
}

.table-toggle .box {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex: none;
  border: 1.5px solid var(--border-strong);
  border-radius: 3px;
  font-size: 11px;
  line-height: 1;
  color: transparent;
}

.table-toggle.on {
  color: var(--fg);
  font-weight: 600;
}

.table-toggle.on .box {
  border-color: var(--accent);
  background-color: var(--accent);
  color: var(--accent-on);
}

.presentation-label {
  font-size: 12px;
  color: var(--fg-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.translate-inplace-bar .progress-text {
  font-size: 12px;
  color: var(--fg-2);
  white-space: nowrap;
}

.translate-inplace-bar .progress-bar {
  /* 轨道必须是定位盒子：全局的 .progress-fill 是绝对定位（style.css），轨道不定位的话
     填充条会相对整个阅读器铺开，把工具栏和这条译文条自己都盖住（三期 R4 收尾轮的
     溢出护栏抓到，T1 引入）。 */
  position: relative;
  flex: 0 1 160px;
  min-width: 40px;
  height: 6px;
  border-radius: 3px;
  background-color: var(--surface-hover);
  overflow: hidden;
}

.translate-inplace-bar .progress-fill {
  height: 100%;
  background-color: var(--fg);
  transition: width 0.2s ease;
}

.translate-inplace-bar .concurrency {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--fg-2);
  white-space: nowrap;
}

.translate-inplace-bar .concurrency select {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background-color: var(--bg);
  color: var(--fg);
  font-family: inherit;
  font-size: 12px;
  padding: 2px 4px;
}

.translate-inplace-bar .start-button {
  flex: 0 0 auto;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg);
  font-family: inherit;
  font-size: 12px;
  padding: 3px 10px;
  cursor: pointer;
  white-space: nowrap;
}

.translate-inplace-bar .start-button:disabled {
  border-color: var(--border);
  color: var(--fg-2);
  cursor: default;
}

.translate-error-text {
  font-size: 12px;
  color: var(--danger);
  overflow-wrap: anywhere;
}

/* 当前节标题行首的强调条（五期 E-2/F4）：与知识跳转的落点框同一个蓝（纸面是白的，
   主题的强调色在纸上看不见）；只看不点，不挡下面的备注层。 */
.sec-title-bar {
  position: absolute;
  width: 3px;
  border-radius: 2px;
  background: rgba(96, 165, 250, 0.95);
  pointer-events: none;
  z-index: 3;
}

/* 知识跳转的落点（五期 UX2/A）：整层画在页盒里（正文文档坐标系），跟着滚动 / 缩放 / 翻页走。
   容器故意不带 z-index、不隔离：底色要 multiply 到纸面上，得和 canvas 在同一个合成组里
   （文本层自己是 z-index 0 的一组，底色放进它里面就只乘得到透明）。滚动停下之前整层隐形；
   隐形也占位、也量得出位置——滚动目标（kg-probe）就靠它。 */
.kg-landing {
  position: absolute;
  inset: 0;
  pointer-events: none;
  visibility: hidden;
}

.kg-landing.is-shown {
  visibility: visible;
}

/* 底色：只染命中的那一行行（一行一个矩形），multiply 14%——白纸染成浅蓝，黑字压不糊。 */
.kg-tint {
  position: absolute;
  border-radius: 2px;
  background: rgba(96, 165, 250, 0.14);
  mix-blend-mode: multiply;
}

/* 蓝框：框住命中文字块。内缘离文字 3px（内边距），线 2px 画在外面。 */
.kg-frame {
  position: absolute;
  box-sizing: border-box;
  padding: 3px;
  border: 2px solid #3b82f6;
  border-radius: 4px;
}

/* 降级的标签（「定位到段」/「定位到页」）：骑在框的上线上，纸面是白的，用深蓝底白字。 */
.kg-frame-tag {
  position: absolute;
  top: -10px;
  left: 8px;
  padding: 0 5px;
  border-radius: 3px;
  background: #1d4ed8;
  color: #ffffff;
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
}

.kg-probe {
  position: absolute;
  visibility: hidden;
}
</style>

<style>
/* 当前节标题的字加粗（五期 E-2/F4）：文本层里的字本来是透明的（只供划选）。给落在标题
   矩形上的片段描一圈边，压在纸面的字上就是加粗。类由 useSectionEmphasis 加减；片段是
   pdf.js 现生成的，不带本组件的 scoped 标记，所以这条规则不写 scoped。 */
.textLayer span.sec-title-emphasis {
  -webkit-text-stroke: 0.45px rgba(96, 165, 250, 0.95);
}
</style>
