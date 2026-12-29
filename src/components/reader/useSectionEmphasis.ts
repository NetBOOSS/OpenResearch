/**
 * 阅读器里的「当前节」与标题强调（五期 E-2，P5E2/F4）。
 *
 * 定稿说明第 6 节：阅读线 = 滚动区顶边往下三分之一；当前节 = 阅读线上方（含压线）最近的节标题
 * 所在的节（判定本身是 readingLine.ts 的纯函数）。按原文栏量，并排时也是；原栏收起（量不出
 * 尺寸）就保持上一次的。
 *
 * 节范围来自 useSectionOutline（版面块只有阅读器有）。这里的活：
 * - 阅读线：把屏幕上的位置换算到页面上（哪一页、用户空间的哪个高度）；
 * - 当前节：判定出来经 readerNav 报给脉络面板，并告诉 useSectionOutline 把它排到要点队列最前面；
 * - 标题强调：当前节的标题行首一条强调条（overlay 里画，见 titleMarker），标题的字加粗
 *   （给文本层里落在标题矩形上的片段加一个类，规则在阅读器的样式里）。
 * 阅读器在滚动、跳转到位、缩放、文本层画好的时候叫它一声。
 */
import { computed, nextTick, onBeforeUnmount, shallowRef, watch } from "vue";
import type { ComputedRef, Ref, ShallowRef } from "vue";
import { publishCurrentSection } from "../../reader/readerNav";
import {
  currentSectionAt,
  readingLineAt,
  sectionStartsOf,
  type PageProbe,
  type SectionStart,
} from "../../reader/readingLine";
import type { DocBlock, SectionSpan } from "../../reader/sectionMap";

/** 阅读器给这个 composable 的口子（都是读数，除了 textLayerOf 是取 DOM）。 */
export interface SectionEmphasisDeps {
  /** 节范围与版面块表（useSectionOutline 报的）。 */
  spans: ShallowRef<SectionSpan[]>;
  blocks: ShallowRef<DocBlock[]>;
  ready: Ref<boolean>;
  scale: () => number;
  scrollEl: () => HTMLElement | null;
  textLayerOf: (page: number) => HTMLElement | null;
}

/** 当前节标题的字加粗用的类（规则在阅读器的样式里：文本层的字本来是透明的）。 */
export const TITLE_EMPHASIS_CLASS = "sec-title-emphasis";

/** 阅读线在滚动区的哪个高度：顶边往下三分之一。 */
const READING_LINE_FRACTION = 1 / 3;

export function useSectionEmphasis(
  deps: SectionEmphasisDeps,
  hooks: {
    /** 当前节换了（变成了 null 也算）：useSectionOutline 据此调整要点队列的次序。 */
    onChange: (key: string | null) => void;
  },
) {
  const currentKey = shallowRef<string | null>(null);
  /** 加过类的文本层片段：换了一节先摘掉。 */
  let emphasized: HTMLElement[] = [];

  const starts = computed<SectionStart[]>(() =>
    sectionStartsOf(deps.spans.value, deps.blocks.value),
  );

  /** 各页纸面在用户空间里的宽度与上沿：把屏幕上的阅读线换算到页面上用（取每页第一个块带的）。 */
  const pageGeometry = computed(() => {
    const geometry = new Map<number, { pageWidth: number; pageTop: number }>();
    for (const block of deps.blocks.value) {
      if (!geometry.has(block.page)) {
        geometry.set(block.page, { pageWidth: block.pageWidth, pageTop: block.pageTop });
      }
    }
    return geometry;
  });

  /** 滚动区里各页此刻在屏幕上的位置。 */
  function probePages(scroller: HTMLElement): PageProbe[] {
    const probes: PageProbe[] = [];
    for (const element of scroller.querySelectorAll<HTMLElement>('[data-testid^="pdf-page-"]')) {
      const page = Number(element.dataset.pageNumber);
      const rect = element.getBoundingClientRect();
      const paper = (
        element.querySelector<HTMLElement>(".page-placeholder") ?? element
      ).getBoundingClientRect();
      const geometry = pageGeometry.value.get(page);
      probes.push({
        page,
        top: rect.top,
        bottom: rect.bottom,
        paperTop: paper.top,
        paperWidth: paper.width,
        pageWidth: geometry?.pageWidth ?? 0,
        pageTop: geometry?.pageTop ?? 0,
      });
    }
    return probes;
  }

  /** 按阅读线重算当前节：滚动、跳转到位、缩放、节范围变了之后调。 */
  function updateCurrent(): void {
    const scroller = deps.scrollEl();
    // 原栏收起、或还没排出来：量不出阅读线，保持上一次的当前节。
    if (!scroller || scroller.clientHeight === 0) {
      return;
    }
    const lineY =
      scroller.getBoundingClientRect().top + scroller.clientHeight * READING_LINE_FRACTION;
    const line = readingLineAt(probePages(scroller), lineY);
    const key = line === null ? null : currentSectionAt(starts.value, line);
    if (key === currentKey.value) {
      return;
    }
    currentKey.value = key;
    publishCurrentSection(key);
    hooks.onChange(key);
    void nextTick(applyTitleEmphasis);
  }

  /** 当前节标题所在的块。 */
  function titleBlockOf(key: string | null): DocBlock | null {
    if (key === null) {
      return null;
    }
    const span = deps.spans.value.find((item) => item.key === key);
    return span?.titleBlock === undefined || span.titleBlock === null
      ? null
      : (deps.blocks.value[span.titleBlock] ?? null);
  }

  /**
   * 当前节标题的强调条（overlay 里画）：标题首行的行首一条竖条，在哪一页、什么位置。
   * 没有当前节（还在全文第一个标题之前）是 null。位置用版面块的用户空间坐标乘阅读器的
   * 缩放；缩放变了跟着重算。
   */
  const titleMarker = computed<{ page: number; key: string; style: Record<string, string> } | null>(
    () => {
      const key = currentKey.value;
      const block = titleBlockOf(key);
      if (key === null || !block) {
        return null;
      }
      const scale = deps.scale();
      const lineHeight =
        ((block.box.top - block.box.bottom) / Math.max(block.lineCount, 1)) * scale;
      return {
        page: block.page,
        key,
        style: {
          left: `${Math.max((block.box.left - block.pageLeft) * scale - 9, 2)}px`,
          top: `${(block.pageTop - block.box.top) * scale}px`,
          height: `${Math.max(lineHeight, 8)}px`,
        },
      };
    },
  );

  /** 文本层画好了：这一页上有当前节的标题就把它的字加粗（缩放后文本层是重新生成的）。 */
  function onTextLayer(page: number): void {
    const block = titleBlockOf(currentKey.value);
    if (block && block.page === page) {
      applyTitleEmphasis();
    }
  }

  /** 当前节标题的字加粗：文本层里落在标题矩形上的片段加一个类；上一次的先摘掉。 */
  function applyTitleEmphasis(): void {
    for (const span of emphasized) {
      span.classList.remove(TITLE_EMPHASIS_CLASS);
    }
    emphasized = [];
    const block = titleBlockOf(currentKey.value);
    const layer = block ? deps.textLayerOf(block.page) : null;
    // 单页模式下换页会留下上一层（已从文档里摘掉）：不往那种层上画。
    if (!block || !layer || !layer.isConnected) {
      return;
    }
    const box = layer.getBoundingClientRect();
    const scale = block.pageWidth > 0 ? box.width / block.pageWidth : 0;
    if (scale <= 0) {
      return;
    }
    for (const span of layer.querySelectorAll<HTMLElement>("span")) {
      const rect = span.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) {
        continue;
      }
      const left = (rect.left - box.left) / scale;
      const right = (rect.right - box.left) / scale;
      const middle = block.pageTop - (rect.top + rect.height / 2 - box.top) / scale;
      const inside =
        left >= block.box.left - 2 &&
        right <= block.box.right + 2 &&
        middle <= block.box.top + 1 &&
        middle >= block.box.bottom - 1;
      if (inside) {
        span.classList.add(TITLE_EMPHASIS_CLASS);
        emphasized.push(span);
      }
    }
  }

  // 节范围刚建好或变了（打开文献、全文抽完）：不滚动也算一次当前节。恢复到上次那一页时
  // 页码比版面先到位，等页码再变就等不到了（第 9 篇实测：开着停在第 6 页，当前节一直是空）。
  watch([deps.spans, deps.ready], () => void nextTick(updateCurrent), { immediate: true });

  onBeforeUnmount(() => {
    for (const span of emphasized) {
      span.classList.remove(TITLE_EMPHASIS_CLASS);
    }
    emphasized = [];
  });

  return {
    currentKey: currentKey as Ref<string | null>,
    starts,
    /** 滚动、跳转到位、缩放、切换单页 / 连续之后调。 */
    updateCurrent,
    onTextLayer,
    titleMarker: titleMarker as ComputedRef<{
      page: number;
      key: string;
      style: Record<string, string>;
    } | null>,
  };
}
