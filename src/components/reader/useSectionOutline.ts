/**
 * 阅读器里的「节范围」与「要点输入」（五期 E-2，P5E2/F1、F3）。
 *
 * 版面块只有阅读器有（全文抽完才有素材），所以这些活都放在阅读器里做，算完经 readerNav
 * 交给右栏的脉络面板；面板只读、只画。阅读器只在全文抽完（layoutRevision 加一）时叫它一声。
 *
 * - 节范围（F1）：节目录（书签 / 认标题）落到版面块表上（sectionMap 的 resolveSections），
 *   连同节标题的中文名（与书签栏同一条解析链：零成本匹配优先、兜底表其次）一起报上去。
 * - 要点（F3）：每个目录节点配一份输入（sectionDigest），报给后端；缺输入的节补送。
 *   整篇翻译进行中、缓存还在读时先不算——译文一段一段到，指纹会一直变；停稳再算。
 *
 * 读到哪里算哪一节、标题的强调，在 useSectionEmphasis（P5E2/F4）。
 */
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import type { Ref, ShallowRef } from "vue";
import {
  outlineDigestFocus,
  outlineDigestPutInputs,
  outlineDigestStatus,
  outlineDigestSync,
  type DigestState,
} from "../../api/digest";
import type { TranslationSegment } from "../../api/translation";
import { outlineTitleZh } from "../../reader/outlineZh";
import {
  flattenOutline,
  recognizeHeadings,
  type OutlineTreeItem,
} from "../../reader/outlineSections";
import {
  buildDocBlocks,
  resolveSections,
  type DestPoint,
  type DocBlock,
  type Located,
  type SectionSpan,
} from "../../reader/sectionMap";
import { digestPlanOf } from "../../reader/sectionDigest";
import {
  digestRefreshRequest,
  publishDigest,
  publishSectionNav,
  readerAnchors,
  readerBlocks,
  readerPageTextOf,
} from "../../reader/readerNav";
import { buildPageLayouts, type PageLayout } from "../../reader/translateLayout";
import type { PageTextIndex, PageTextSource } from "../../reader/text";

/** 阅读器给这个 composable 的口子（都是读数）。 */
export interface SectionOutlineDeps {
  paperId: () => number;
  /** 解析好的书签树（空数组 = 没有书签）。 */
  outline: () => OutlineTreeItem[];
  /** 书签目标坐标，按节键（阅读器解析书签时顺手记的）。 */
  dests: () => Readonly<Record<string, DestPoint>>;
  pageCount: () => number;
  /** 全文抽完的信号：阅读器每抽完一次加一。 */
  layoutRevision: () => number;
  sources: () => PageTextSource[] | null;
  pageIndex: () => PageTextIndex[] | null;
  segments: () => readonly TranslationSegment[];
  translating: () => boolean;
  /** 翻译段缓存正在读：读完再算要点输入（不然按英文算了、译文一到又得重来）。 */
  translationLoading: () => boolean;
  /**
   * 读一遍翻译段缓存（只是读，不发起翻译）：版面建好之后调用一次——节标题的中文名
   * （零成本匹配）和要点输入里「有译文的段用译文」都要它。失败就算了。
   */
  ensureTranslationCache: () => Promise<unknown>;
  /** 批量译名兜底表（书签栏打开时才有）；脉络侧只读它，不发起批量译名。 */
  titleFallback: () => Readonly<Record<string, string>>;
  /** 当前所在的节（useSectionEmphasis 报的）：它排在生成队列的最前面。 */
  currentKey: () => string | null;
}

/** 要点状态多久刷新一次（有节在排队、在生成的时候）。 */
const DIGEST_POLL_MS = 1500;
/** 没配模型、或者「自动生成要点」关着时慢一些看一眼（配好了 / 开开了要点能接着生成）。 */
const DIGEST_IDLE_POLL_MS = 8000;
/** 翻译段每到一段指纹都会变：停稳这么久再算要点输入。 */
const DIGEST_SETTLE_MS = 600;

const noLocated = (): Record<Located, number> => ({ title: 0, dest: 0, page: 0, none: 0 });

export function useSectionOutline(deps: SectionOutlineDeps) {
  const blocks: ShallowRef<DocBlock[]> = shallowRef([]);
  const spans: ShallowRef<SectionSpan[]> = shallowRef([]);
  const ready = ref(false);

  /** 节标题的中文名：零成本匹配（同一页上的译文段）优先，兜底表其次；配不上的不在表里。 */
  const titleZh = computed<Record<string, string>>(() => {
    const segments = deps.segments();
    const pageIndex = deps.pageIndex();
    const fallback = deps.titleFallback();
    const names: Record<string, string> = {};
    for (const span of spans.value) {
      const zh =
        outlineTitleZh(span.title, span.page, segments, (page) => pageIndex?.[page - 1]?.text) ??
        fallback[span.title];
      if (zh) {
        names[span.key] = zh;
      }
    }
    return names;
  });

  /** 各节是怎么落到块上的（各档的条数）；中文名单独更新时原样带着。 */
  const locatedOf = (): Record<Located, number> => {
    const counts = noLocated();
    for (const span of spans.value) {
      counts[span.located] += 1;
    }
    return counts;
  };

  function publish(): void {
    publishSectionNav({
      spans: spans.value,
      ready: ready.value,
      located: locatedOf(),
      titleZh: titleZh.value,
    });
  }

  // ── 节范围（F1）──────────────────────────────────────────────

  function rebuild(): void {
    const sources = deps.sources();
    const outline = deps.outline();
    if (!sources) {
      blocks.value = [];
      spans.value = [];
      ready.value = false;
      readerBlocks.value = [];
      readerPageTextOf.value = () => undefined;
      publishSectionNav({ spans: [], ready: false, located: noLocated(), titleZh: {} });
      return;
    }
    // 有书签用书签；没有的从刚抽出来的页文本里认标题（不用等页级缓存落库）。
    const sections =
      outline.length > 0
        ? flattenOutline(outline, deps.pageCount())
        : recognizeHeadings(
            (deps.pageIndex() ?? []).map((page, index) => ({ pageNo: index + 1, text: page.text })),
          );
    const table = buildDocBlocks(sources);
    const resolved = resolveSections(sections, table, deps.dests()).spans;
    blocks.value = table;
    spans.value = resolved;
    ready.value = true;
    readerBlocks.value = table;
    // 面板按页取规整页文本（把关系归到节里时要对分段范围）：给的是阅读器现抽的那一份。
    const pageIndex = deps.pageIndex();
    readerPageTextOf.value = (page) => pageIndex?.[page - 1]?.text;
    publish();
    void nextTick(ensureTranslationCache);
  }

  watch(() => [deps.layoutRevision(), deps.outline(), deps.dests(), deps.pageCount()], rebuild, {
    immediate: true,
  });
  // 译文一段一段到，中文名会陆续配上：只更新这一项。
  watch(titleZh, () => publish());

  /** 这一趟读没读过翻译段缓存：读过（或在读、在译）就不重复读；读失败了也不再缠着读。 */
  let cacheRequested = false;

  function ensureTranslationCache(): void {
    if (
      cacheRequested ||
      deps.segments().length > 0 ||
      deps.translationLoading() ||
      deps.translating()
    ) {
      return;
    }
    cacheRequested = true;
    void deps.ensureTranslationCache().catch(() => undefined);
  }

  // ── 要点（F3）────────────────────────────────────────────────

  /** 「默认不译表格」口径的版面：只按素材和翻译段的原文建，译文到了不用重建。 */
  let digestLayouts: PageLayout[] = [];
  let digestLayoutKey: {
    sources: PageTextSource[];
    segments: readonly TranslationSegment[];
  } | null = null;

  function layoutsForDigest(
    sources: PageTextSource[],
    segments: readonly TranslationSegment[],
  ): PageLayout[] {
    if (digestLayoutKey?.sources !== sources || digestLayoutKey.segments !== segments) {
      digestLayouts = buildPageLayouts(
        sources,
        segments.map((segment) => segment.sourceText),
      );
      digestLayoutKey = { sources, segments };
    }
    return digestLayouts;
  }

  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  /** 换篇 / 重来之后，上一轮的请求回来作废。 */
  let token = 0;
  /** 还在排队、在生成的节数（当前节换了时要不要请后端调整次序，看它）。 */
  let digestQueued = 0;

  const digestSignature = (): string =>
    `${deps.layoutRevision()}|${deps.outline().length}|${deps.pageCount()}|${deps.translating()}|${deps.translationLoading()}|${deps
      .segments()
      .map((segment) => `${segment.status}:${segment.translatedText.length}`)
      .join(",")}`;

  watch(digestSignature, () => {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
    }
    settleTimer = setTimeout(() => void syncDigest(), DIGEST_SETTLE_MS);
  });

  /** 把每个目录节点的要点输入报给后端；缺输入的节补送段落；再读一次状态。 */
  async function syncDigest(): Promise<void> {
    if (!ready.value || deps.translating() || deps.translationLoading()) {
      return;
    }
    const paperId = deps.paperId();
    const sources = deps.sources();
    if (!sources) {
      return;
    }
    const mine = ++token;
    const segments = deps.segments();
    const plan = digestPlanOf(
      spans.value,
      blocks.value,
      layoutsForDigest(sources, segments),
      segments,
    );
    try {
      const report = await outlineDigestSync(paperId, plan.items, deps.currentKey());
      if (mine !== token) {
        return;
      }
      const missing = new Set(report.missingInput);
      const inputs = plan.inputs.filter((input) => missing.has(input.key));
      if (inputs.length > 0) {
        await outlineDigestPutInputs(paperId, inputs);
        if (mine !== token) {
          return;
        }
      }
      readerAnchors.value = new Map(plan.inputs.map((input) => [input.key, input.anchors]));
      await refreshDigest();
    } catch {
      // 命令没接上、库忙：这一趟没有要点，术语 / 标记 / 关系照常；下次节目录或译文变了再试。
    }
  }

  async function refreshDigest(): Promise<void> {
    const mine = token;
    let status;
    try {
      status = await outlineDigestStatus(deps.paperId());
    } catch {
      return;
    }
    if (mine !== token) {
      return;
    }
    const byKey: Record<string, DigestState> = {};
    for (const item of status.items) {
      byKey[item.key] = item;
    }
    const queued = status.items.filter(
      (item) => item.status === "queued" || item.status === "running",
    );
    digestQueued = queued.length;
    // 没配模型、或者「自动生成要点」关着且没人点过这一篇：没有谁在生成，慢一些看一眼
    // （配好了 / 开开了 / 读者点了「立即抽取」要点能接着生成）。
    const manualPending = status.manualPending ?? 0;
    // autoDigest 没给（老读数 / 用例）按开着算，与脉络面板同一口径。
    const autoDigest = status.autoDigest ?? true;
    const generating = status.modelConfigured && (autoDigest || manualPending > 0);
    publishDigest({
      modelConfigured: status.modelConfigured,
      autoDigest,
      manualPending,
      done: status.items.filter((item) => item.status === "done").length,
      total: status.items.length,
      pending: queued.length,
      failed: status.items.filter((item) => item.status === "failed").length,
      byKey,
    });
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (queued.length > 0) {
      pollTimer = setTimeout(
        () => void refreshDigest(),
        generating ? DIGEST_POLL_MS : DIGEST_IDLE_POLL_MS,
      );
    }
  }

  /** 当前所在的节换了：它（如果还在排队）排到最前面。 */
  function focusDigest(key: string | null): void {
    if (key === null || digestQueued === 0) {
      return;
    }
    outlineDigestFocus(deps.paperId(), key).catch(() => undefined);
  }

  /** 面板要阅读器重新读一次要点状态（设置页里配好模型回来之后）。 */
  watch(digestRefreshRequest, () => void refreshDigest());

  onBeforeUnmount(() => {
    token += 1;
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
    }
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
    }
  });

  return {
    blocks,
    spans,
    ready: ready as Ref<boolean>,
    titleZh,
    /** 当前所在的节换了之后调（useSectionEmphasis）。 */
    focusDigest,
    /** 手动补一次同步（联调 / 测试用）。 */
    syncDigest,
  };
}
