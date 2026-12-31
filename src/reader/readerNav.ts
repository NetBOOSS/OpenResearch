/**
 * 阅读器 → 「脉络」一侧的读数（五期第 3 批 E 线，P5B3/E1、E3；五期 E-2 扩到节范围、当前节、要点）。
 *
 * 书签树、总页数、当前页只有阅读器知道（pdf.js 现读；当前页按滚动停稳后的视口中线算）。
 * 脉络面板在右栏的工具箱里，隔着 App，经这里拿一份。单向只读：阅读器写，面板读。
 *
 * 五期 E-2（P5E2/F1、F3、F4）加了四样，都由阅读器里的 useSectionOutline 写：
 * - `spans`：节目录落到版面块上的范围（同页两节分得开）；
 * - `currentKey`：当前节，按阅读线判（视口顶往下三分之一那条线上方最近的节标题）；
 * - `titleZh`：节标题的中文名（与书签栏同一条解析链）；
 * - `digest`：每一节的小结与要点（后台 worker 生成，这里只是读数）。
 *
 * 版面块表、每段正文的锚、按页取页文本的函数数据量大或不参与响应式，单独放在
 * [`readerBlocks`]、[`readerAnchors`]、[`readerPageTextOf`]。
 */
import { reactive, ref, shallowRef } from "vue";
import type { DigestState } from "../api/digest";
import type { OutlineTreeItem } from "./outlineSections";
import type { Located, DocBlock, SectionSpan } from "./sectionMap";
import type { ParagraphAnchor } from "./sectionDigest";

/** 要点这一块的读数：各节的状态与结果，连同几个数得出来的计数。 */
export interface DigestReadout {
  /** 有没有启用中的模型配置：没有时要点生成不了（术语、标记、关系照常）。 */
  modelConfigured: boolean;
  /**
   * 设置里的「自动生成要点」开着吗（五期 E-2/F6）；没给按关着算（v0.4.7 起缺省关）。
   * 关着时后台只生成读者点过的篇 / 节，其余排队的节等着，已有的要点照常显示。
   */
  autoDigest?: boolean;
  /** 读者点过、还在排队 / 在生成的节数（v0.4.7）：开关关着时它大于 0 就是有人在生成。 */
  manualPending?: number;
  /** 目录上报过的节里，已有要点的节数 / 要生成的节数。 */
  done: number;
  total: number;
  /** 还在排队、在生成的节数。 */
  pending: number;
  failed: number;
  byKey: Readonly<Record<string, DigestState>>;
}

const emptyDigest = (): DigestReadout => ({
  modelConfigured: true,
  autoDigest: false,
  manualPending: 0,
  done: 0,
  total: 0,
  pending: 0,
  failed: 0,
  byKey: {},
});

export const readerNav = reactive({
  /** 正开着的那篇文献；null = 没开文献（阅读器卸载时清掉）。 */
  paperId: null as number | null,
  /** 解析好的 PDF 书签树；空数组 = 这篇没有书签（脉络改从页文本里认标题）。 */
  outline: [] as OutlineTreeItem[],
  /** 总页数；文档还没加载完是 0。 */
  pageCount: 0,
  /** 当前页。 */
  page: 1,
  /** 节目录落到版面块上的范围（五期 E-2/F1）；版面还没建好是空数组。 */
  spans: [] as SectionSpan[],
  /** 节范围算过了没有：全文抽完、节目录到位才真；真了之后 spans 为空就是这篇没有节。 */
  spansReady: false,
  /** 书签各是怎么落到块上的（title / dest / page / none 的条数；验收证据用）。 */
  located: { title: 0, dest: 0, page: 0, none: 0 } as Record<Located, number>,
  /** 当前节的键（阅读线判定，五期 E-2/F4）；目录没就绪、或还在全文第一个标题之前是 null。 */
  currentKey: null as string | null,
  /** 节标题的中文名，按节键；配不上中文名的节不在表里。 */
  titleZh: {} as Record<string, string>,
  /** 每一节的小结与要点（五期 E-2/F3）。 */
  digest: emptyDigest(),
});

/** 版面块表（全文一份；阅读器建好换一份）。 */
export const readerBlocks = shallowRef<readonly DocBlock[]>([]);
/**
 * 某一页的规整页文本（阅读器现抽的那一份，与后端分抽取段用的是同一条管线）；
 * 版面没就绪时返回 undefined。脉络页把关系归到节里要拿它对分段范围。
 */
export const readerPageTextOf = shallowRef<(page: number) => string | undefined>(() => undefined);
/** 每个节的正文各段在版面上的锚：点击要点时落到出处。键是节键。 */
export const readerAnchors = shallowRef<ReadonlyMap<string, readonly ParagraphAnchor[]>>(new Map());
/** 面板要阅读器重新读一次要点状态（设置页里配好模型回来之后）。加一即请求。 */
export const digestRefreshRequest = ref(0);

/** 阅读器报一次读数（挂载时与三项里任何一项变了的时候）。 */
export function publishReaderNav(patch: {
  paperId: number;
  outline: OutlineTreeItem[];
  pageCount: number;
  page: number;
}): void {
  readerNav.paperId = patch.paperId;
  readerNav.outline = patch.outline;
  readerNav.pageCount = patch.pageCount;
  readerNav.page = patch.page;
}

/** 阅读器报节范围（节目录或版面块表变了的时候）。 */
export function publishSectionNav(patch: {
  spans: SectionSpan[];
  ready: boolean;
  located: Record<Located, number>;
  titleZh: Record<string, string>;
}): void {
  readerNav.spans = patch.spans;
  readerNav.spansReady = patch.ready;
  readerNav.located = patch.located;
  readerNav.titleZh = patch.titleZh;
}

/** 阅读器报当前节（随滚动变）。 */
export function publishCurrentSection(key: string | null): void {
  readerNav.currentKey = key;
}

/** 阅读器报要点这一块的读数。 */
export function publishDigest(readout: DigestReadout): void {
  readerNav.digest = readout;
}

/** 阅读器卸载：清掉它报的那一份。只清自己那篇的——换篇时新阅读器可能已经报上了新的。 */
export function clearReaderNav(paperId: number | null): void {
  if (readerNav.paperId !== paperId) {
    return;
  }
  readerNav.paperId = null;
  readerNav.outline = [];
  readerNav.pageCount = 0;
  readerNav.page = 1;
  readerNav.spans = [];
  readerNav.spansReady = false;
  readerNav.located = { title: 0, dest: 0, page: 0, none: 0 };
  readerNav.currentKey = null;
  readerNav.titleZh = {};
  readerNav.digest = emptyDigest();
  readerBlocks.value = [];
  readerPageTextOf.value = () => undefined;
  readerAnchors.value = new Map();
}

/** 测试用：把读数清回「没开文献」。 */
export function resetReaderNavForTests(): void {
  readerNav.paperId = null;
  clearReaderNav(null);
}
