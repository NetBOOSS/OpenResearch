<script setup lang="ts">
/**
 * PDF 阅读器容器。
 * T4.1 加载与出图；T4.2 连续滚动/单页双模式、缩放与适宽、页码跳转、
 * ←/→/+/− 快捷键、按需渲染（视口外页面只占位不出图）。
 *
 * 性能打点：字节加载 / 文档解析 / 首页渲染 耗时写入隐藏 DOM（perf-timing）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import PdfPage, { type RenderablePage } from "./PdfPage.vue";
import OutlineNode, { type OutlineNavItem } from "./OutlineNode.vue";
import SelectionToolbar, {
  type SelectionAction,
  type SelectionAnchor,
} from "./SelectionToolbar.vue";
import SelectionContextMenu from "./SelectionContextMenu.vue";
import SearchBar from "./SearchBar.vue";
import AppIcon from "../common/AppIcon.vue";
import TranslateOverlay from "./TranslateOverlay.vue";
import TranslationPinRail from "./TranslationPinRail.vue";
import TranslateView from "./TranslateView.vue";
import TranslatedPageLayer from "./TranslatedPageLayer.vue";
import NoteEditor from "./NoteEditor.vue";
import NoteFlag from "./NoteFlag.vue";
import NotePin from "./NotePin.vue";
import type { NoteRecord } from "../../api/annotations";
import type { HighlightColor } from "../../api/highlights";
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
import { createLocator, type Locator, type PagePosition } from "../../reader/locate";
import type { SearchItem } from "../../reader/textSearch";
import { createTextSearch } from "../../reader/useTextSearch";
import { buildPageLayouts, type PageLayout } from "../../reader/translateLayout";
import {
  anchorRect,
  clearMarks,
  endRectOf,
  lineTextOf,
  pageTextOf as layerTextOf,
  placeAnchor,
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
  jobStartLabel,
  openTranslation,
  saveConcurrency,
  saveIncludeTables,
  startTranslation,
} from "../../ai/translationStore";
import { CONCURRENCY_CHOICES } from "../../api/translation";
import type { PaperRecord } from "../../api/library";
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

// ---------- 划选动作（T6.1 / T6.2）----------
// 翻译：译文流式出现在贴着选区的浮层里；解释 / 问 AI：预填进右栏对话的输入框；
// 加备注（三期 R4/T5）：在选区行尾打开备注输入浮层。
function onSelectionAction(kind: SelectionAction, text: string, anchor: SelectionAnchor) {
  if (kind === "translate") {
    startSelectionTranslation(text, anchor);
  } else if (kind === "note") {
    const target = selectionTarget();
    if (target) {
      openTextDraft(target);
    }
  } else {
    prefillFromSelection(kind, text, anchor.pageNumber);
  }
}

/**
 * 划选翻译（三期 R4/T7）：连同选区在页里的落点一起交给翻译卡——固定之后要在正文上画标记。
 * 选区还在文本层里就按它量落点；量不到（选区已经没了）只按浮条报上来的位置摆卡片。
 */
function startSelectionTranslation(
  text: string,
  fallback: { left: number; top: number; bottom: number; pageNumber: number | null },
): void {
  const target = selectionTarget();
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
    return;
  }
  void translateSelection(
    text,
    { left: fallback.left, top: fallback.top, bottom: fallback.bottom },
    {
      paperId: props.paper.id,
      pageNumber: fallback.pageNumber,
      start: null,
      end: null,
      quote: null,
    },
  );
}

/** 对照栏开着吗：有固定下来的译文才开；列表对照开着、只看译文时让位。 */
const pinRailOpen = computed(
  () =>
    selectionPins.items.length > 0 &&
    !(translateOpen.value && translatePresentation.value === "list") &&
    !translationOnly.value,
);

/** 点正文上「固定过的划线译文」的标记（三期 R4/T7）：那一条重新打开成翻译卡。 */
function onReaderClick(event: MouseEvent) {
  const mark =
    event.target instanceof Element ? event.target.closest<HTMLElement>(".pin-mark") : null;
  const pinId = Number(mark?.dataset.pinId);
  if (!mark || !Number.isInteger(pinId)) {
    return;
  }
  const rect = mark.getBoundingClientRect();
  openPinnedTranslation(pinId, { left: rect.left, top: rect.top, bottom: rect.bottom });
}

// ---------- 整篇译文（T6.5；M7 F6 分栏；三期 R3/T1 起默认是排版保真视图）----------
/** 译文开着吗。 */
const translateOpen = ref(false);
/**
 * 译文的展示方式：排版保真（默认；R5-B/B1 起是左原文右译文的并排双栏）/
 * 列表对照（逐段译文在左、PDF 在右，滚动联动）。收起译文再开会回到排版保真。
 */
const translatePresentation = ref<"inplace" | "list">("inplace");
/** 只看译文（列表对照里）：PDF 藏起来，译文占满阅读区。 */
const translationOnly = ref(false);
/** PDF 那边正读到的段（译文面板里高亮它）。 */
const activeSegment = ref<number | null>(null);
const translatePanel = ref<InstanceType<typeof TranslateView> | null>(null);
/** 下一次展开译文面板时自动开始翻译。只用一次：面板收起就清掉，再展开不会重新发起。 */
const autostartTranslation = ref(false);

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

/** 右栏在开吗：开着译文、是排版保真、PDF 没藏起来（「只看译文」是列表对照的概念）。 */
const translatePaneOpen = computed(
  () => translateOpen.value && translatePresentation.value === "inplace" && !translationOnly.value,
);

/** 左栏的宽度：并排时按分割比例，其余时候占满（列表对照 / 译文收起）。 */
const leftPaneStyle = computed(() =>
  translatePaneOpen.value ? { flex: `0 0 ${(translateSplit.value * 100).toFixed(2)}%` } : {},
);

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
 * 左栏滚到哪、右栏跟到哪（同步翻页以左为主，右侧跟随）。两栏的页面堆是同构的
 * （同样的页序、同样的边距，只是各自适宽的比例不同），按滚动进度（scrollTop 占
 * 最大可滚动量的比例）对齐；文档不满一屏时都停在顶端。
 */
function syncTranslatePane() {
  const left = scrollEl.value;
  const right = translateScrollEl.value;
  if (!left || !right) {
    return;
  }
  const maxLeft = left.scrollHeight - left.clientHeight;
  const maxRight = right.scrollHeight - right.clientHeight;
  right.scrollTop = maxLeft <= 0 ? 0 : (left.scrollTop / maxLeft) * maxRight;
}

/** 两栏的排版都落定之后再对齐（重适宽是异步的：先让 Vue 刷完 DOM 再量）。 */
function scheduleTranslateSync() {
  void nextTick(() => {
    if (translatePaneOpen.value) {
      syncTranslatePane();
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
let pageBounds: Array<PageBounds | undefined> = [];
/** 各页的原文素材（文字片段 + 页面范围）：排版保真的段落几何从这里来（R3/T1）。 */
let pageSources: PageTextSource[] | null = null;
/** 译文段落 ↔ PDF 位置的对照表；全文和段落都有了才建得出来。 */
let locator: Locator | null = null;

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

// 「包含表格翻译」开关（R5-B/B2）：开了之后表格段落也出译文块——版面要按它重建。
watch(includeTables, () => rebuildTranslateLayouts());

/**
 * 正在被带着滚的那一侧。联动是双向的：PDF 滚动带着译文滚，译文滚动也带着 PDF 滚；
 * 被带着滚的那一侧自己也会冒滚动事件，它停下来（最后一次滚动之后 220ms）之前不能再反过来联动，
 * 否则两边互相带着滚，停不下来。
 */
let drivenSide: "pdf" | "translation" | null = null;
let drivenTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * 正读的这一段是不是译文面板刚点 / 刚滚到的（PDF 是被它带过去的）。是的话，PDF 这边随后冒出的滚动事件
 * 先不带着面板走，直到这一段的开头滚出滚动区顶部那一小段（见 syncTranslationFromPdf）。
 * PDF 自己带着面板走的时候用不着：那时参考线本来就在正读的这一段里。
 */
let activeFromPanel = false;

function markDriven(side: "pdf" | "translation") {
  drivenSide = side;
  if (drivenTimer !== null) {
    clearTimeout(drivenTimer);
  }
  drivenTimer = setTimeout(() => {
    drivenSide = null;
    drivenTimer = null;
  }, 220);
}

function toggleTranslateView() {
  if (translateOpen.value) {
    closeTranslation();
    return;
  }
  translateOpen.value = true;
  // 放置备注要点的是 PDF 页面，地方变小了就先退出放置模式。
  annotateMode.value = false;
  // 排版保真模式下没有译文面板，读翻译缓存这一步在这里做（列表模式是面板挂载时自己读）。
  if (translatePresentation.value === "inplace") {
    void openTranslation(props.paper.id).catch(() => undefined);
  }
  // 已经有译文的话，列表模式的联动要靠全文里每段的位置：先把它算出来。
  // 打开文献时页级缓存可能已经把全文抽完（fullTextOf 立即返回），这时
  // extractFullText 结尾那次对齐赶不上面板打开——这里等文本到手再对齐一次，
  // 两种时序（先抽完 / 后抽完）都覆盖。
  void fullTextOf()
    .catch(() => undefined)
    .then(() => {
      if (translateOpen.value && translatePresentation.value === "list") {
        void nextTick(() => syncTranslationFromPdf(true));
      }
    });
}

/**
 * 切换译文的展示方式。列表 → 排版保真：「只看译文」这个状态带不过去（排版保真里
 * 没有这个概念）；排版保真 → 列表：面板刚挂出来，按 PDF 现在读到的位置对齐一次。
 */
function setTranslatePresentation(value: "inplace" | "list") {
  if (translatePresentation.value === value) {
    return;
  }
  translatePresentation.value = value;
  if (value === "inplace") {
    translationOnly.value = false;
    return;
  }
  void fullTextOf()
    .catch(() => undefined)
    .then(() => {
      if (translateOpen.value && translatePresentation.value === "list") {
        void nextTick(() => syncTranslationFromPdf(true));
      }
    });
}

/** 收起译文：展示方式复位，下次打开还是排版保真。 */
function closeTranslation() {
  translateOpen.value = false;
  translatePresentation.value = "inplace";
  translationOnly.value = false;
  activeSegment.value = null;
  activeFromPanel = false;
  autostartTranslation.value = false;
}

/** 这篇文献的翻译任务状态（段落缓存、进度）。 */
const translationJob = jobOf(props.paper.id);

// ---------- 排版保真的工具条（三期 R3/T1）：进度、开始、视图切换 ----------
const inplaceProgress = computed(() => jobProgress(translationJob));
const inplaceCanStart = computed(() => jobCanStart(translationJob));
const inplaceStartLabel = computed(() => jobStartLabel(translationJob));

function onInplaceConcurrencyChange(event: Event) {
  void saveConcurrency(Number((event.target as HTMLSelectElement).value));
}

/** 「包含表格翻译」开关（R5-B/B2）：翻了之后版面按新开关重建（见上方 watch）。 */
function toggleIncludeTables() {
  void saveIncludeTables(!includeTables.value);
}

function startInplaceTranslation() {
  void startTranslation(props.paper.id, fullTextOf);
}

/** 重建对照表（全文的段落位置 × 当前的译文段落）。 */
function rebuildLocator() {
  locator = pageIndex
    ? createLocator(
        pageIndex,
        pageBounds,
        translationJob.segments.map((segment) => segment.sourceText),
      )
    : null;
}

/** PDF 这边正读到的位置：滚动区顶端往下五分之一处那一行所在的页和高度。 */
function readingPosition(): PagePosition | null {
  const scroller = scrollEl.value;
  const table = locator;
  if (!scroller || !table) {
    return null;
  }
  const box = scroller.getBoundingClientRect();
  if (box.height === 0) {
    return null;
  }
  const line = box.top + box.height * 0.2;
  for (const el of pageElements()) {
    const rect = el.getBoundingClientRect();
    if (rect.height > 0 && rect.top <= line && line < rect.bottom) {
      return table.positionOf(pageNumberOf(el), line - rect.top, effectiveScale.value);
    }
  }
  return null;
}

/**
 * 把某一段滚到 PDF 这边时，它的开头离滚动区顶端留这么多像素。
 * 也是「这一段还露在顶部」的保持窗口的起点：面板刚把 PDF 对到某一段之后，参考线（顶端往下五分之一处）
 * 本来就落在它后面的段落里；这一次对齐、以及随后的缩放重排和轻轻碰一下滚动条冒出的滚动事件，都不该让面板跳走。
 */
const ALIGN_OFFSET = 24;
const ALIGN_HOLD = 64;

/** 页面上的某个位置此刻在滚动区顶端往下多少像素；那一页还没排出来时 null。 */
function offsetInScroller(position: PagePosition): number | null {
  const el = pageElementOf(position.page);
  const scroller = scrollEl.value;
  const pageTop = pageBounds[position.page - 1]?.top;
  if (!el || !scroller || pageTop === undefined) {
    return null;
  }
  return (
    el.getBoundingClientRect().top +
    (pageTop - position.top) * effectiveScale.value -
    scroller.getBoundingClientRect().top
  );
}

/** PDF 滚到了别处：把译文面板滚到正读到的这一段（同一段就不动）。只在列表对照里联动。 */
function syncTranslationFromPdf(force = false) {
  const position = readingPosition();
  if (!locator || !position || translationOnly.value || translatePresentation.value !== "list") {
    return;
  }
  if (drivenSide === "pdf") {
    // 这次滚动是译文那边带出来的：不反过来再联动。
    markDriven("pdf");
    return;
  }
  const segment = locator.segmentAt(position, activeSegment.value);
  if (segment === null || (!force && segment === activeSegment.value)) {
    return;
  }
  if (!force && activeFromPanel && activeSegment.value !== null) {
    const top = locator.segmentPosition(activeSegment.value);
    const offset = top ? offsetInScroller(top) : null;
    if (offset !== null && offset >= -2 && offset <= ALIGN_HOLD) {
      // 这一段是面板刚把 PDF 对过来的，它的开头还露在滚动区顶部：参考线落在后面的段落里是正常的。
      // 这次对齐、随后的缩放重排和轻轻碰一下滚动条冒出的滚动事件，都不算读到了别处。
      return;
    }
  }
  activeFromPanel = false;
  activeSegment.value = segment;
  // 面板真的滚了，才需要挡住它接下来冒出的滚动事件。
  if (translatePanel.value?.scrollToSegment(segment)) {
    markDriven("translation");
  }
}

/** 把滚动区滚到某一页上的某个位置，让它在离顶端 ALIGN_OFFSET 像素的地方。 */
function scrollPageTo(position: PagePosition) {
  const offset = offsetInScroller(position);
  if (offset === null || !scrollEl.value) {
    return;
  }
  scrollEl.value.scrollTop += offset - ALIGN_OFFSET;
}

/** 译文面板读到了第 index 段：让 PDF 停在它所在的位置。 */
function revealSegment(index: number) {
  const position = locator?.segmentPosition(index);
  if (!position) {
    return;
  }
  activeFromPanel = true;
  activeSegment.value = index;
  if (translationOnly.value) {
    // PDF 藏着：先记下页码，切回来时再滚到这一段。
    currentPageNumber.value = position.page;
    return;
  }
  if (mode.value === "single") {
    // 一次一页：先翻到那一页；换了页的话，等新页挂出来、滚动归零之后再滚到这一段。
    currentPageNumber.value = position.page;
    void nextTick(() => requestAnimationFrame(() => scrollPageTo(position)));
    return;
  }
  // 这次跳转是译文那边带出来的：跳转停下后不再按参考线强制对齐（见 finishLanding）。
  landOn(position.page);
  landingFromTranslation = true;
  scrollPageTo(position);
}

function onTranslationViewing(index: number) {
  if (drivenSide === "translation") {
    // 这次滚动是 PDF 那边带出来的：不反过来再联动。
    markDriven("translation");
    return;
  }
  markDriven("pdf");
  revealSegment(index);
}

/** 读者点了译文里的某一段：PDF 滚到它所在的位置。 */
function onTranslationSeek(index: number) {
  markDriven("pdf");
  revealSegment(index);
}

// 译文段落变了（第一次切好段、重译后重读缓存）：对照表与排版保真的对位跟着重建，
// 列表模式再按 PDF 当前的位置对齐一次。
watch(
  () => translationJob.segments.map((segment) => segment.sourceText).join("\u0000"),
  async () => {
    rebuildLocator();
    rebuildTranslateLayouts();
    if (translateOpen.value) {
      await nextTick();
      syncTranslationFromPdf();
    }
  },
);

// 从「只看译文」切回分栏：PDF 滚到译文正读到的那一段。
watch(translationOnly, async (only) => {
  if (!only && translateOpen.value && activeSegment.value !== null) {
    await nextTick();
    onTranslationSeek(activeSegment.value);
  }
});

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
/** 这次跳转是译文面板带出来的（点 / 滚到了译文里的某一段）。 */
let landingFromTranslation = false;
/** 到位后要闪一下的备注（从侧栏跳过来时）。 */
let landingNoteId: number | null = null;
let landingTimer: ReturnType<typeof setTimeout> | null = null;

function landOn(page: number, noteId: number | null = null) {
  landingPage = page;
  landingNoteId = noteId;
  landingFromTranslation = false;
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
  const fromTranslation = landingFromTranslation;
  landingPage = null;
  landingFromTranslation = false;
  landingNoteId = null;
  if (page === null || mode.value !== "continuous") {
    return;
  }
  // 没等滚完就自己滚走了：不硬改回目标页，按视口中线所在的页算。
  currentPageNumber.value = pageIsInView(page) ? page : (pageAtViewportMiddle() ?? page);
  if (noteId !== null) {
    flashNote(noteId);
  }
  if (!translateOpen.value || drivenSide === "pdf") {
    // 跳转途中，或者这次跳转是译文那边带出来的：它的滚动事件本来就归它。
    return;
  }
  // 页码跳转、书签、备注侧栏带出来的跳转：停下来之后按参考线对齐。
  // 译文面板带出来的跳转慢了几帧才停下的：只在不偏离时对齐（面板刚把 PDF 对到的那一段还露在顶部时就留着）。
  syncTranslationFromPdf(!fromTranslation);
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
function onDraftSave(content: string) {
  const draft = noteDraft.value;
  if (!draft) {
    return;
  }
  if (content.trim() === "") {
    noteDraft.value = null;
    return;
  }
  draft.saving = true;
  void createNoteAt(props.paper.id, draft.page, draft.x, draft.y, content)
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

/** 文字备注存库：偏移与引文一起写进去（角标按它们落在选区行尾）。 */
function onTextDraftSave(content: string) {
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

/** 已有备注改完内容：存进去了才收浮层；没存进去浮层留着，字不丢。 */
async function onNoteEditSave(id: number, content: string) {
  noteSaving.value = true;
  const saved = await saveNoteContent(id, content);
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

/**
 * 输入浮层摆在锚点的哪一侧：贴着页顶的放下面，贴着左右边缘的换一侧对齐
 * （内容不伸出显示范围）。`pin`：锚点是图钉（默认右缘对齐，原型的 is-above is-right）。
 */
function editorPlacement(page: number, x: number, y: number, pin: boolean) {
  const POP_WIDTH = 320;
  const POP_HEIGHT = 190;
  const width = pageSizeOf(page).width;
  // 图钉：默认右缘对齐，太靠左才换左缘；文字备注：默认左缘对齐，伸出去才换右缘。
  const toLeft = pin ? x < POP_WIDTH + 20 : width > 0 && x + POP_WIDTH > width;
  return {
    placement: y < POP_HEIGHT ? ("below" as const) : ("above" as const),
    align: toLeft ? ("left" as const) : ("right" as const),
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

const selectionToolbar = ref<InstanceType<typeof SelectionToolbar> | null>(null);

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
  /** 译文栏里选中的文字（R5-B/B3）：菜单只给「复制 / 问 AI」，其余动作只作用于原文栏。 */
  translated: { text: string; page: number | null } | null;
}

const contextMenu = ref<ContextMenuState | null>(null);

/** 正文里右键：选着文字就出自己的菜单（翻译 / 复制 / 添加备注 / 添加底色）；没选就交给系统。 */
function onReaderContextMenu(event: MouseEvent) {
  const target = selectionTarget();
  if (!target) {
    return;
  }
  event.preventDefault();
  selectionToolbar.value?.hide();
  contextMenu.value = { x: event.clientX, y: event.clientY, target, translated: null };
}

/** 译文栏里右键（R5-B/B3）：选中的是译文块里的文字，菜单只给「复制 / 问 AI」。 */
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
  contextMenu.value = {
    x: event.clientX,
    y: event.clientY,
    // 译文栏的选区没有文本层偏移，落点用不上：给一份只够「复制 / 问 AI」用的空落点。
    target: {
      page: Number.isInteger(page) && page > 0 ? page : 0,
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
      page: Number.isInteger(page) && page > 0 ? page : null,
    },
  };
}

/** 选区压到了已有的底色：菜单里多一项「清除底色」（译文栏的选区没有底色一说）。 */
const contextOverHighlight = computed(
  () =>
    contextMenu.value !== null &&
    contextMenu.value.translated === null &&
    highlightsOverlapping(
      props.paper.id,
      contextMenu.value.target.page,
      contextMenu.value.target.start,
      contextMenu.value.target.end,
    ).length > 0,
);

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
  const target = contextTarget();
  if (target) {
    openTextDraft(target);
  }
}

/** 添加底色：这段选区已经被一条底色完全盖住时，那条换色（不叠新的）。 */
function onContextColor(color: HighlightColor) {
  const target = contextTarget();
  if (target) {
    void addHighlight(props.paper.id, target.page, target.start, target.end, color, target.quote);
  }
}

/** 清除底色：与选区有交集的底色都清掉。 */
async function onContextClearHighlight() {
  const target = contextTarget();
  if (!target) {
    return;
  }
  const marks = highlightsOverlapping(props.paper.id, target.page, target.start, target.end);
  for (const mark of marks) {
    await removeHighlight(mark.id);
  }
}

/** 在一段选区上新建文字备注：输入浮层落在选区行尾。 */
function openTextDraft(target: SelectionTarget) {
  closeNoteEditing();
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

/** 滚动：选区离开原位就关掉翻译浮层；并按位置更新当前页；译文面板开着时带着它滚。 */
function onReaderScroll() {
  if (selection.open) {
    closeSelectionTranslation();
  }
  // 跳转的平滑滚动途中会路过好几页：译文面板等滚动停下再对齐（见 finishLanding），不在半路跟着跳。
  if (translateOpen.value && landingPage === null) {
    syncTranslationFromPdf();
  }
  // 并排译文栏（R5-B/B1）：左栏滚到哪右栏跟到哪——平滑跳转的途中也跟着走，两栏始终对得上。
  if (translatePaneOpen.value) {
    syncTranslatePane();
  }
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
  // 顺手记下每页的段落位置：译文面板和 PDF 滚动联动时要靠它互相找位置。
  pageIndex = pageTextIndex(pages);
  pageBounds = pages.map((page) => page.bounds);
  // 排版保真的段落几何与段落对位（三期 R3/T1）：素材就是这几页的原文。
  pageSources = pages;
  rebuildLocator();
  rebuildTranslateLayouts();
  if (translateOpen.value) {
    // 译文缓存可能比全文先到（那次对齐时对照表还没建出来）：这里补一次。
    void nextTick(() => syncTranslationFromPdf(true));
  }
  return joinPages(pageIndex.map((page) => page.text));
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
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown);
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
      // 文献列表行尾菜单的「全文翻译」：一进来就是排版保真视图，并直接开始整篇翻译。
      autostartTranslation.value = true;
      translateOpen.value = true;
      void openTranslation(props.paper.id)
        .catch(() => undefined)
        .then(() => {
          if (
            translateOpen.value &&
            translatePresentation.value === "inplace" &&
            jobCanStart(translationJob)
          ) {
            void startTranslation(props.paper.id, fullTextOf);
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
    return [];
  }
  const convert = async (items: RawOutlineItem[]): Promise<OutlineNavItem[]> =>
    Promise.all(
      items.map(async (item) => ({
        title: (item.title ?? "").trim() || "（无标题）",
        pageNumber: await resolveDest(item.dest, doc),
        children: item.items ? await convert(item.items) : [],
      })),
    );
  return convert(raw);
}

/** dest（命名目标或 [pageRef, ...] 数组）→ 页码；解析失败返回 null。 */
async function resolveDest(dest: unknown, doc: PdfDocument): Promise<number | null> {
  try {
    let target = dest;
    if (typeof target === "string") {
      target = await doc.getDestination(target);
    }
    if (Array.isArray(target) && target[0] !== undefined && target[0] !== null) {
      const pageIndex = await doc.getPageIndex(target[0] as never);
      return pageIndex + 1;
    }
  } catch {
    // 单条书签解析失败不影响整棵树。
  }
  return null;
}

function toggleOutline() {
  outlineOpen.value = !outlineOpen.value;
}

// ---------- 翻页 / 跳页 ----------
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
function onRendered() {
  if (perf.value.renderMs === 0 && openStart.value !== null) {
    perf.value.renderMs = Math.round(performance.now() - openStart.value);
  }
}

// ---------- 缩放 ----------
function setManualScale(scale: number) {
  fitWidth.value = false;
  // 手动缩放的范围与排版保真 spike 对齐（三期 R3/T1）：0.8–3 倍。
  manualScale.value = Math.min(Math.max(scale, 0.8), 3);
}

function zoomIn() {
  setManualScale(effectiveScale.value + 0.2);
}

function zoomOut() {
  setManualScale(effectiveScale.value - 0.2);
}

function toggleFitWidth() {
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
         返回 ‖ ‹ 页码 › ‖ 搜索 ‖ − 缩放 ＋ 适宽 ……  全文翻译 / 备注 / 书签 / 阅读模式 -->
    <header class="reader-toolbar">
      <button
        type="button"
        class="icon-btn back-btn"
        data-testid="reader-close"
        aria-label="返回首页"
        title="返回首页"
        @click="emit('close')"
      >
        <AppIcon name="chevrons-left" :size="14" />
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

      <div class="zoom-group">
        <button
          type="button"
          class="icon-btn"
          data-testid="zoom-out"
          aria-label="缩小"
          title="缩小（−）"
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
          title="放大（+）"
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
          title="页面宽度铺满阅读区"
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
            : '整篇翻译：左原文右译文并排（译文按原版式排版，图表公式在原位；也可切到逐段对照列表）'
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

    <!-- 排版保真的工具条（三期 R3/T1）：译文覆盖在原页上时，进度与视图切换在这里 -->
    <div
      v-if="!loading && errorMessage === '' && translateOpen && translatePresentation === 'inplace'"
      class="translate-inplace-bar"
      data-testid="translate-inplace-bar"
    >
      <button
        type="button"
        class="switch"
        data-testid="translate-view-switch"
        title="切到逐段对照的列表视图（译文在左、PDF 在右）"
        @click="setTranslatePresentation('list')"
      >
        列表对照
      </button>
      <span class="presentation-label" title="排版保真：左原文右译文并排，图表公式在原位"
        >排版保真：左原文右译文并排，图表公式在原位</span
      >
      <button
        type="button"
        class="switch"
        :class="{ active: includeTables }"
        data-testid="translate-tables-toggle"
        :title="
          includeTables
            ? '正在翻译表格：表格区域也会覆盖译文。点一下回到默认——表格原样保留原文'
            : '默认表格不翻译（原样保留原文）。点一下把表格也译了（逐格摊回原位可能对不齐列）'
        "
        @click="toggleIncludeTables"
      >
        包含表格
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
        type="button"
        class="start-button"
        data-testid="translate-start"
        :disabled="!inplaceCanStart"
        @click="startInplaceTranslation"
      >
        {{ inplaceStartLabel }}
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
      <!-- 书签侧栏（无书签时整个入口不渲染） -->
      <aside
        v-if="outlineOpen && outlineItems.length > 0 && !translateOpen"
        class="outline-panel"
        data-testid="outline-panel"
      >
        <h3>书签</h3>
        <ul class="outline-root">
          <OutlineNode
            v-for="(item, i) in outlineItems"
            :key="i"
            :item="item"
            :depth="0"
            @navigate="goToPage"
          />
        </ul>
      </aside>

      <!-- 备注的放置提示与出错提示（R1/T3 起备注列表在工具箱的备注标签里，这里只剩提示条） -->
      <div
        v-if="annotateMode || noteDraft !== null || noteErrorText !== ''"
        class="annotation-status"
        data-testid="annotation-status"
      >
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

      <!-- 列表对照（三期 R3/T1）：逐段译文在左、PDF 在右（TranslateView 在 DOM 里排在阅读区前面），
           两边滚动联动。排版保真模式下不挂 -->
      <TranslateView
        v-if="translateOpen && translatePresentation === 'list'"
        ref="translatePanel"
        v-model:translation-only="translationOnly"
        :paper-id="paper.id"
        :get-full-text="fullTextOf"
        :active-segment="activeSegment"
        :autostart="autostartTranslation"
        @viewing="onTranslationViewing"
        @seek="onTranslationSeek"
        @switch-presentation="setTranslatePresentation"
        @close="toggleTranslateView"
      />

      <!-- 左栏：原文页（并排译文开着时按分割条的宽度让位，R5-B/B1）。只看译文时藏起来
           （保留在原地，切回来不用重新出图） -->
      <div
        v-show="!translationOnly"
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
          <template #overlay="{ pageNumber }">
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
              <!-- 编辑已有备注（图钉 / 角标都走这一款浮层） -->
              <NoteEditor
                v-if="editingNote !== null && editingNote.page === pageNumber"
                :key="editingNote.id"
                :style="editorAnchorStyle(editingNote)"
                :page="editingNote.page"
                :position="!isTextNote(editingNote)"
                :initial="editingNote.content"
                :anchor-half="isTextNote(editingNote) ? 0 : 13"
                :saving="noteSaving"
                v-bind="editorSide(editingNote)"
                @save="onNoteEditSave(editingNote.id, $event)"
                @cancel="closeNoteEditing"
              />
            </div>
          </template>
        </PdfPage>
      </div>

      <!-- 分割条（R5-B/B1）：左右两栏之间的那条，拖着改比例（默认一半，两边最少 30%） -->
      <div
        v-if="translatePaneOpen"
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
           公式、图表与没有译文的行露出原版。跟随左栏翻页 / 滚动（以左为主），自己的宽度适宽。
           不带 pdf.js 文本层：这一栏可选的文字是译文块（B3），原文层垫在底下只会一次拖选抓两份字 -->
      <div
        v-if="translatePaneOpen"
        ref="translateScrollEl"
        class="reader-scroll translate-pane"
        :class="{ single: mode === 'single' }"
        data-testid="translate-pane"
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
            />
          </template>
        </PdfPage>
      </div>

      <!-- 对照栏（三期 R4/T7）：从翻译卡上固定下来的几条划线译文，竖着堆在阅读区右边 -->
      <TranslationPinRail v-if="pinRailOpen" />
    </div>

    <!-- 文本选中浮条：翻译 / 解释 / 问 AI / 加备注 -->
    <SelectionToolbar ref="selectionToolbar" @action="onSelectionAction" />

    <!-- 选区右键菜单（三期 R4/T5）：翻译 / 复制 / 问 AI / 添加备注 / 添加底色；
         译文栏的选区（R5-B/B3）只给「复制 / 问 AI」 -->
    <SelectionContextMenu
      v-if="contextMenu !== null"
      :x="contextMenu.x"
      :y="contextMenu.y"
      :over-highlight="contextOverHighlight"
      :translated="contextMenu.translated !== null"
      @translate="onContextTranslate"
      @copy="onContextCopy"
      @ask="onContextAsk"
      @note="onContextNote"
      @color="onContextColor"
      @clear-highlight="onContextClearHighlight"
      @close="closeContextMenu"
    />

    <!-- 划选翻译的流式译文浮层 -->
    <TranslateOverlay />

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
</style>
