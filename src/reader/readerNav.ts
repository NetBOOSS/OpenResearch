/**
 * 阅读器 → 「脉络」一侧的读数（五期第 3 批 E 线，P5B3/E1、E3）。
 *
 * 书签树、总页数、当前页只有阅读器知道（pdf.js 现读；当前页按滚动停稳后的视口中线算）。
 * 脉络面板在右栏的工具箱里，隔着 App，经这里拿一份。单向只读：阅读器写，面板读。
 */
import { reactive } from "vue";
import type { OutlineTreeItem } from "./outlineSections";

export const readerNav = reactive({
  /** 正开着的那篇文献；null = 没开文献（阅读器卸载时清掉）。 */
  paperId: null as number | null,
  /** 解析好的 PDF 书签树；空数组 = 这篇没有书签（脉络改从页文本里认标题）。 */
  outline: [] as OutlineTreeItem[],
  /** 总页数；文档还没加载完是 0。 */
  pageCount: 0,
  /** 当前页。 */
  page: 1,
});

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

/** 阅读器卸载：清掉它报的那一份。只清自己那篇的——换篇时新阅读器可能已经报上了新的。 */
export function clearReaderNav(paperId: number | null): void {
  if (readerNav.paperId !== paperId) {
    return;
  }
  readerNav.paperId = null;
  readerNav.outline = [];
  readerNav.pageCount = 0;
  readerNav.page = 1;
}
