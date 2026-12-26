<script setup lang="ts">
/**
 * PDF 阅读器容器。
 * T4.1 加载与出图；T4.2 连续滚动/单页双模式、缩放与适宽、页码跳转、
 * ←/→/+/− 快捷键、按需渲染（视口外页面只占位不出图）。
 *
 * 性能打点：字节加载 / 文档解析 / 首页渲染 耗时写入隐藏 DOM（perf-timing）。
 */
import {
  type ComponentPublicInstance,
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
} from "vue";
import PdfPage, { type RenderablePage } from "./PdfPage.vue";
import OutlineNode, { type OutlineNavItem } from "./OutlineNode.vue";
import SelectionToolbar, { type SelectionAnchor } from "./SelectionToolbar.vue";
import TranslateOverlay from "./TranslateOverlay.vue";
import TranslateView from "./TranslateView.vue";
import AnnotationBox from "./AnnotationBox.vue";
import type { NoteRecord } from "../../api/annotations";
import type { PdfDocument } from "../../reader/pdfjs";
import { loadPdf } from "../../reader/pdfjs";
import {
  itemsToText,
  joinPages,
  type PageBounds,
  type PageTextIndex,
  pageTextIndex,
  type TextItem,
} from "../../reader/text";
import { createLocator, type Locator, type PagePosition } from "../../reader/locate";
import { jobOf } from "../../ai/translationStore";
import type { PaperRecord } from "../../api/library";
import {
  closeSelectionTranslation,
  prefillFromSelection,
  registerReader,
  reportReaderPage,
  selection,
  translateSelection,
} from "../../ai/store";
import {
  DEFAULT_NOTE_COLOR,
  createNoteAt,
  loadNotes,
  moveNote,
  noteStore,
  notesOf,
  removeNote,
  saveNoteContent,
  setNoteColor,
} from "../../reader/annotationStore";

const props = defineProps<{
  paper: PaperRecord;
  /** dev/性能实测通道：直接从 URL 取字节（绕过 Tauri IPC），仅浏览器调试用 */
  devSourceUrl?: string;
  /** 一打开就展开译文面板、直接开始整篇翻译（文献列表行尾菜单的「全文翻译」） */
  translateOnOpen?: boolean;
  /** 外部要的跳页（二期 E1/E2：引用芯片与 open_paper）；nonce 变一次跳一次。 */
  jump?: { page: number; nonce: number } | null;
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
// 翻译：译文流式出现在贴着选区的浮层里；解释 / 提问：预填进右栏对话的输入框。
function onSelectionAction(
  kind: "translate" | "explain" | "ask",
  text: string,
  anchor: SelectionAnchor,
) {
  if (kind === "translate") {
    void translateSelection(text, anchor);
  } else {
    prefillFromSelection(kind, text, anchor.pageNumber);
  }
}

// ---------- 整篇译文：PDF 左、译文右的左右分栏（T6.5；M7 F6 改成分栏 + 滚动联动）----------
/** 译文面板是否展开：展开时 PDF 在左、逐段译文在右，两边滚动联动。 */
const translateOpen = ref(false);
/** 只看译文：PDF 藏起来，译文占满阅读区。 */
const translationOnly = ref(false);
/** PDF 那边正读到的段（译文面板里高亮它）。 */
const activeSegment = ref<number | null>(null);
const translatePanel = ref<InstanceType<typeof TranslateView> | null>(null);
/** 下一次展开译文面板时自动开始翻译。只用一次：面板收起就清掉，再展开不会重新发起。 */
const autostartTranslation = ref(false);

/** 各页的文字、段落锚点和页面范围：全文提取过一次才有。 */
let pageIndex: PageTextIndex[] | null = null;
let pageBounds: Array<PageBounds | undefined> = [];
/** 译文段落 ↔ PDF 位置的对照表；全文和段落都有了才建得出来。 */
let locator: Locator | null = null;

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
  // 已经有译文的话，联动要靠全文里每段的位置：先把它算出来。
  // 打开文献时页级缓存可能已经把全文抽完（fullTextOf 立即返回），这时
  // extractFullText 结尾那次对齐赶不上面板打开——这里等文本到手再对齐一次，
  // 两种时序（先抽完 / 后抽完）都覆盖。
  void fullTextOf()
    .catch(() => undefined)
    .then(() => {
      if (translateOpen.value) {
        void nextTick(() => syncTranslationFromPdf(true));
      }
    });
}

/** 收起译文面板：显示方式也复位，下次打开还是「PDF 左、译文右」。 */
function closeTranslation() {
  translateOpen.value = false;
  translationOnly.value = false;
  activeSegment.value = null;
  activeFromPanel = false;
  autostartTranslation.value = false;
}

/** 这篇文献的翻译任务状态（段落缓存、进度）。 */
const translationJob = jobOf(props.paper.id);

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

/** PDF 滚到了别处：把译文面板滚到正读到的这一段（同一段就不动）。 */
function syncTranslationFromPdf(force = false) {
  const position = readingPosition();
  if (!locator || !position || translationOnly.value) {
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

// 译文段落变了（第一次切好段、重译后重读缓存）：对照表跟着重建，并按 PDF 当前的位置对齐一次。
watch(
  () => translationJob.segments.map((segment) => segment.sourceText).join("\u0000"),
  async () => {
    rebuildLocator();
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

// ---------- 页内原位备注（T7.1 / T7.2；M7 F4 改成「放置模式」）----------
/** 备注侧栏是否展开。 */
const annotationsOpen = ref(false);
/**
 * 放置模式：工具栏点「备注」进入，页面上的光标变成十字；在页面上点一下，那个位置出现一条
 * 新备注的输入框并聚焦。放一条就退出（不再连续点着插入）；Esc 或再点工具栏也可以退出。
 */
const annotateMode = ref(false);
/** 正在编辑的备注（同一时间只有一条）。 */
const editingNoteId = ref<number | null>(null);

/** 还没存库的新备注：点页面后出现在那个位置、正在输入的那一条。 */
interface NoteDraft {
  page: number;
  x: number;
  y: number;
  color: string;
  /** 正在存库：这时先不收起，等结果 */
  saving: boolean;
}

const noteDraft = ref<NoteDraft | null>(null);
/** 页面上那个草稿框（保存失败时要让它可以再存一次）。 */
const draftBox = ref<InstanceType<typeof AnnotationBox> | null>(null);

function setDraftBox(el: Element | ComponentPublicInstance | null) {
  draftBox.value = el as InstanceType<typeof AnnotationBox> | null;
}

/** 草稿框用的假 id：真正的 id 要等存库之后才有。 */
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
    posX: draft.x,
    posY: draft.y,
    color: draft.color,
    content: "",
    createdAt: "",
  };
});
/** 从侧栏跳过来时闪一下的那条。 */
const highlightNoteId = ref<number | null>(null);
let highlightTimer: ReturnType<typeof setTimeout> | null = null;
let jumpTimer: ReturnType<typeof setTimeout> | null = null;

const notes = computed(() => notesOf(props.paper.id));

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
 * 工具栏「备注」：开始添加——打开侧栏并进入放置模式；放置中点它是「退出放置」。
 * 侧栏用它标题栏上的 × 收起。
 */
function toggleAnnotations() {
  if (annotateMode.value) {
    annotateMode.value = false;
    return;
  }
  annotationsOpen.value = true;
  annotateMode.value = true;
}

/** 侧栏里的「在页面上添加」：放置模式的第二个入口，同样放一条就退出。 */
function toggleAnnotateMode() {
  annotateMode.value = !annotateMode.value;
  if (annotateMode.value) {
    closeTranslation();
  }
}

/** 收起备注侧栏（顺带退出放置模式）。 */
function closeAnnotations() {
  annotationsOpen.value = false;
  annotateMode.value = false;
}

function clearNoteError() {
  noteStore.error = "";
}

function clamp01(value: number) {
  return Math.min(Math.max(value, 0), 1);
}

/** 从侧栏跳到备注所在页：连续模式把框滚到视口中间，停下后闪一下；单页模式切到那一页再闪。 */
function jumpToNote(note: NoteRecord) {
  clearNoteTimers();
  highlightNoteId.value = null;
  currentPageNumber.value = clampPage(note.page);
  if (mode.value === "continuous") {
    const el = noteBoxOf(note.id);
    if (el) {
      // 连续模式下所有页都在文档里，框一定找得到：一次滚动直接到位。
      landOn(note.page, note.id);
      el.scrollIntoView?.({ block: "center", behavior: "smooth" });
      return;
    }
  }
  // 单页模式：页码已经切过去，等新页面挂出来、框出现，再滚过去高亮。
  const reveal = (triesLeft: number) => {
    const el = noteBoxOf(note.id);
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

function noteBoxOf(id: number): HTMLElement | null {
  return scrollEl.value?.querySelector(`[data-testid="note-box-${id}"]`) ?? null;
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
    color: DEFAULT_NOTE_COLOR,
    saving: false,
  };
}

/** 草稿里写了东西（Enter / 点别处 / Esc）：连同位置、颜色一起存库。 */
function onDraftSave(content: string) {
  const draft = noteDraft.value;
  if (!draft) {
    return;
  }
  draft.saving = true;
  void createNoteAt(props.paper.id, draft.page, draft.x, draft.y, content, draft.color)
    .then(() => {
      if (noteDraft.value === draft) {
        noteDraft.value = null;
      }
    })
    .catch(() => {
      // 存不进去：草稿留在页面上，写好的字不丢（原因显示在侧栏）；框可以接着改、再存。
      if (noteDraft.value === draft) {
        draft.saving = false;
        draftBox.value?.rearm();
      }
    });
}

/** 草稿框收起（没写内容，或输入法外的 Esc / × / 点别处触发的空保存）：没在存库就丢弃。 */
function onDraftDone() {
  const draft = noteDraft.value;
  if (!draft || draft.saving) {
    return;
  }
  noteDraft.value = null;
}

function discardDraft() {
  noteDraft.value = null;
}

/** 草稿换颜色：先记在草稿上，存库时一起写进去。 */
function onDraftRecolor(color: string) {
  if (noteDraft.value) {
    noteDraft.value.color = color;
  }
}

function endEditing() {
  editingNoteId.value = null;
}

function onNoteSave(id: number, content: string) {
  void saveNoteContent(id, content);
  endEditing();
}

function onNoteMoved(id: number, posX: number, posY: number) {
  void moveNote(id, posX, posY);
}

function onNoteRemove(id: number) {
  if (editingNoteId.value === id) {
    endEditing();
  }
  if (highlightNoteId.value === id) {
    highlightNoteId.value = null;
  }
  void removeNote(id);
}

/** 侧栏里显示的一句话摘要。 */
function noteSnippet(note: NoteRecord): string {
  const first = note.content.split("\n").find((line) => line.trim() !== "") ?? "";
  const text = first.trim();
  return text === "" ? "（空备注）" : text.length > 40 ? `${text.slice(0, 40)}…` : text;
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

// ---------- 给 AI 用的文本（对话上下文、补充全文、整篇翻译）----------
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
    bounds: { top: viewBox[3], bottom: viewBox[1] },
  };
}

/** 当前页的文本（对话上下文）。取不到不影响提问：按没有页文本处理。 */
async function pageTextOf(pageNumber: number): Promise<string> {
  const page = await pageItems(pageNumber);
  return itemsToText(page.items, page.bounds);
}

let fullTextRequest: Promise<string> | null = null;

/** 全文文本（「补充全文」与整篇翻译共用）；只提取一次，失败后可重试。 */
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
  const pages = [];
  for (let n = 1; n <= pageCount.value; n++) {
    pages.push(await pageItems(n));
  }
  // 顺手记下每页的段落位置：译文面板和 PDF 滚动联动时要靠它互相找位置。
  pageIndex = pageTextIndex(pages);
  pageBounds = pages.map((page) => page.bounds);
  rebuildLocator();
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
  void open();
  void loadNotes(props.paper.id);
  registerReader({
    currentPage: () => currentPageNumber.value,
    pageText: pageTextOf,
    fullText: fullTextOf,
  });
  window.addEventListener("keydown", onKeydown);
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown);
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
      // 文献列表行尾菜单的「全文翻译」：一进来就是分栏，并直接开始整篇翻译。
      autostartTranslation.value = true;
      translateOpen.value = true;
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
  manualScale.value = Math.min(Math.max(scale, 0.5), 3);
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
      if (annotateMode.value) {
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
  <section class="pdf-reader">
    <header class="reader-toolbar">
      <button type="button" class="back-btn" data-testid="reader-close" @click="emit('close')">
        ← 返回列表
      </button>
      <span class="reader-title">
        {{ paper.title.trim() !== "" ? paper.title : "（未命名）" }}
      </span>

      <button
        type="button"
        class="tool-btn"
        :class="{ active: translateOpen }"
        data-testid="translate-toggle"
        :title="translateOpen ? '收起译文面板' : '整篇翻译：PDF 在左、逐段译文在右，滚动联动'"
        @click="toggleTranslateView"
      >
        {{ translateOpen ? "收起译文" : "对照翻译" }}
      </button>

      <button
        type="button"
        class="tool-btn"
        :class="{ active: annotationsOpen || annotateMode }"
        data-testid="annotations-toggle"
        :title="
          annotateMode
            ? '正在添加备注：点击页面上的位置放一条备注；Esc 或再点这里退出'
            : '添加备注：点一下，再点页面上的位置。已有的备注点开就能编辑'
        "
        @click="toggleAnnotations"
      >
        {{ annotateMode ? "点页面放备注…" : notes.length > 0 ? `备注 ${notes.length}` : "备注" }}
      </button>

      <button
        v-if="outlineItems.length > 0"
        type="button"
        class="tool-btn"
        :class="{ active: outlineOpen }"
        data-testid="outline-toggle"
        title="书签导航"
        @click="toggleOutline"
      >
        书签
      </button>

      <button
        type="button"
        class="tool-btn"
        data-testid="mode-toggle"
        :title="modeHint"
        @click="switchMode"
      >
        {{ mode === "continuous" ? "上下滚动" : "一次一页" }}
      </button>

      <div class="zoom-group">
        <button
          type="button"
          class="tool-btn"
          data-testid="zoom-out"
          title="缩小（−）"
          @click="zoomOut"
        >
          −
        </button>
        <span class="zoom-indicator" data-testid="zoom-indicator">{{ zoomPercent }}</span>
        <button
          type="button"
          class="tool-btn"
          data-testid="zoom-in"
          title="放大（+）"
          @click="zoomIn"
        >
          ＋
        </button>
        <button
          type="button"
          class="tool-btn"
          :class="{ active: fitWidth }"
          data-testid="fit-width"
          title="适宽"
          @click="toggleFitWidth"
        >
          适宽
        </button>
      </div>

      <div class="page-group">
        <button
          type="button"
          class="tool-btn"
          data-testid="prev-page"
          title="上一页（←）"
          @click="prevPage"
        >
          ‹
        </button>
        <form class="page-jump" @submit.prevent="submitPageNumber">
          <input
            v-model="pageNumberInput"
            type="number"
            min="1"
            :max="pageCount"
            class="page-input"
            data-testid="page-input"
            :placeholder="String(currentPageNumber)"
          />
          <span class="page-indicator" data-testid="page-indicator">
            {{ currentPageNumber }} / {{ pageCount || "…" }}
          </span>
        </form>
        <button
          type="button"
          class="tool-btn"
          data-testid="next-page"
          title="下一页（→）"
          @click="nextPage"
        >
          ›
        </button>
      </div>
    </header>

    <div v-if="loading" class="reader-state" data-testid="reader-loading">加载中…</div>
    <div v-else-if="errorMessage !== ''" class="reader-state error" data-testid="reader-error">
      {{ errorMessage }}
    </div>

    <div v-else class="reader-body">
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

      <!-- 备注侧栏（T7.2）：这篇文献的全部备注按页分组，点击跳转 -->
      <aside
        v-if="annotationsOpen && !translateOpen"
        class="annotations-panel"
        data-testid="annotations-panel"
      >
        <div class="annotations-head">
          <h3>备注（{{ notes.length }}）</h3>
          <div class="header-actions">
            <button
              type="button"
              class="tool-btn annotation-add"
              :class="{ active: annotateMode }"
              data-testid="annotation-add"
              :title="annotateMode ? '退出放置' : '点页面上的任意位置放一条备注'"
              @click="toggleAnnotateMode"
            >
              {{ annotateMode ? "退出放置" : "在页面上添加" }}
            </button>
            <button
              type="button"
              class="pane-toggle annotation-close"
              data-testid="annotations-close"
              title="收起备注栏"
              aria-label="收起备注栏"
              @click="closeAnnotations"
            >
              ×
            </button>
          </div>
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
        <div
          v-if="noteStore.error !== ''"
          class="annotations-error"
          data-testid="annotations-error"
        >
          {{ noteStore.error }}
          <button
            type="button"
            class="annotation-error-close"
            title="关掉提示"
            @click="clearNoteError"
          >
            ×
          </button>
        </div>
        <div v-if="notes.length === 0" class="annotations-empty" data-testid="annotations-empty">
          还没有备注。点「在页面上添加」，再点页面上的任意位置。
        </div>
        <template v-for="group in notesByPage" :key="group.page">
          <div class="annotations-page">第 {{ group.page }} 页</div>
          <button
            v-for="note in group.notes"
            :key="note.id"
            type="button"
            class="annotation-item"
            :data-testid="`annotation-item-${note.id}`"
            :title="`跳到第 ${note.page} 页的这条备注`"
            @click="jumpToNote(note)"
          >
            <span class="annotation-dot" :style="{ background: note.color }"></span>
            <span class="annotation-snippet">{{ noteSnippet(note) }}</span>
          </button>
        </template>
      </aside>

      <!-- 整篇译文面板（T6.5；M7 F6 分栏）：停靠在 PDF 右边，两边滚动联动 -->
      <TranslateView
        v-if="translateOpen"
        ref="translatePanel"
        v-model:translation-only="translationOnly"
        :paper-id="paper.id"
        :get-full-text="fullTextOf"
        :active-segment="activeSegment"
        :autostart="autostartTranslation"
        @viewing="onTranslationViewing"
        @seek="onTranslationSeek"
        @close="toggleTranslateView"
      />

      <!-- 上下滚动：全部页占位，按需渲染。只看译文时藏起来（保留在原地，切回来不用重新出图） -->
      <div
        v-show="!translationOnly"
        ref="scrollEl"
        class="reader-scroll"
        :class="{ single: mode === 'single' }"
        data-testid="reader-scroll"
        @scroll="onReaderScroll"
      >
        <!-- 连续滚动：全部页占位，按需渲染；单页模式：只渲染当前页（key 带模式，切页即重挂） -->
        <PdfPage
          v-for="n in renderedPages"
          :key="`${mode}-${n}`"
          :get-page="getPage"
          :page-number="n"
          :scale="effectiveScale"
          @rendered="onRendered"
        >
          <template #overlay="{ pageNumber }">
            <div
              class="annotation-layer"
              :class="{ inserting: annotateMode }"
              :data-testid="`annotation-layer-${pageNumber}`"
              :title="annotateMode ? '点击这个位置放一条备注' : undefined"
              @click="onLayerClick($event, pageNumber)"
            >
              <!-- 还没存库的新备注：刚点出来的那个位置上的输入框 -->
              <AnnotationBox
                v-if="noteDraft !== null && noteDraft.page === pageNumber"
                :ref="setDraftBox"
                :note="draftNote!"
                editing
                :highlight="false"
                escape-saves
                placeholder="写点备注…（Enter 或点别处保存）"
                @done="onDraftDone"
                @save="onDraftSave"
                @recolor="onDraftRecolor"
                @remove="discardDraft"
              />
              <AnnotationBox
                v-for="note in notesForPage(pageNumber)"
                :key="note.id"
                :note="note"
                :editing="editingNoteId === note.id"
                :highlight="highlightNoteId === note.id"
                @edit="editingNoteId = note.id"
                @done="endEditing"
                @save="onNoteSave(note.id, $event)"
                @recolor="setNoteColor(note.id, $event)"
                @remove="onNoteRemove(note.id)"
                @moved="(posX, posY) => onNoteMoved(note.id, posX, posY)"
              />
            </div>
          </template>
        </PdfPage>
      </div>
    </div>

    <!-- 文本选中浮条：翻译 / 解释 / 提问 -->
    <SelectionToolbar @action="onSelectionAction" />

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

.reader-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--color-border);
  background-color: var(--color-surface);
  flex: 0 0 auto;
  flex-wrap: nowrap;
}

.back-btn {
  border: 1px solid var(--color-border);
  background: transparent;
  color: var(--color-text);
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}

.reader-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
}

.tool-btn {
  border: 1px solid var(--color-border);
  background: transparent;
  color: var(--color-text);
  border-radius: 6px;
  padding: 3px 8px;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}

.tool-btn:hover {
  background-color: var(--color-surface-hover);
}

.tool-btn.active {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.zoom-group,
.page-group {
  display: flex;
  align-items: center;
  gap: 4px;
}

.zoom-indicator {
  min-width: 42px;
  text-align: center;
  font-size: 12px;
  color: var(--color-text-secondary);
}

.page-jump {
  display: flex;
  align-items: center;
  gap: 6px;
}

.page-input {
  width: 52px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  padding: 3px 6px;
  font-size: 12px;
  font-family: inherit;
  color: var(--color-text);
  background-color: var(--color-bg);
  text-align: center;
}

.page-indicator {
  color: var(--color-text-secondary);
  font-size: 12px;
  white-space: nowrap;
}

.reader-state {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--color-text-secondary);
}

.reader-state.error {
  color: #d04545;
}

.reader-body {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.outline-panel {
  width: 220px;
  flex: 0 0 220px;
  border-right: 1px solid var(--color-border);
  background-color: var(--color-surface);
  overflow: auto;
  padding: 10px 8px;
}

.outline-panel h3 {
  margin: 0 0 8px;
  font-size: 12px;
  color: var(--color-text-secondary);
}

.outline-root {
  margin: 0;
  padding: 0;
}

.annotations-panel {
  width: 240px;
  flex: 0 0 240px;
  border-right: 1px solid var(--color-border);
  background-color: var(--color-surface);
  overflow: auto;
  padding: 10px 8px;
}

.annotations-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 8px;
}

.annotations-head h3 {
  margin: 0;
  font-size: 12px;
  color: var(--color-text-secondary);
  white-space: nowrap;
}

.annotation-add {
  flex: 0 0 auto;
}

.annotations-head .header-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.annotation-close {
  font-size: 15px;
}

.annotations-empty {
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1.6;
}

.annotations-hint {
  margin-bottom: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--color-text);
  background-color: color-mix(in srgb, var(--color-accent) 14%, transparent);
}

.annotations-error {
  display: flex;
  align-items: flex-start;
  gap: 4px;
  margin-bottom: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  font-size: 12px;
  line-height: 1.5;
  color: #a43030;
  background-color: color-mix(in srgb, #d04545 12%, transparent);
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

.annotations-page {
  margin: 10px 0 4px;
  font-size: 11px;
  color: var(--color-text-secondary);
}

.annotation-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  border: none;
  background: transparent;
  color: var(--color-text);
  text-align: left;
  font-size: 12px;
  padding: 5px 6px;
  border-radius: 6px;
  cursor: pointer;
}

.annotation-item:hover {
  background-color: var(--color-surface-hover);
}

.annotation-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex: 0 0 auto;
  border: 1px solid rgba(0, 0, 0, 0.2);
}

.annotation-snippet {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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

.reader-scroll {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  padding: 16px 0;
  background-color: color-mix(in srgb, #808080 14%, var(--color-bg));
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

.perf-timing {
  position: absolute;
  left: -9999px;
}
</style>
