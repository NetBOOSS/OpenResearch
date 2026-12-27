/**
 * 文档内搜索的状态与动作（三期 R4/T6；原型 shared.js「文档内搜索」那一段的做法）。
 *
 * 检索的是「每页 pdf.js 文字片段拼出来的文本」（reader/textSearch.ts），所以文档里
 * 没渲染的页也搜得到、计数是整篇的；命中画回文本层、翻到那一页这两件事阅读器来做
 * （host 的两个回调）。第一次检索时把全篇的文字片段读一遍建成索引，之后复用。
 *
 * 与 Vue 组件解耦：阅读器建一份，自己管生命周期；纯逻辑在 textSearch.ts 里单测。
 */
import { computed, reactive } from "vue";
import {
  buildSearchPage,
  findInPage,
  queryPattern,
  type SearchItem,
  type SearchPage,
} from "./textSearch";

/** 一处命中：在哪一页、页文本层里的起止偏移。 */
export interface PageHit {
  page: number;
  start: number;
  end: number;
}

/** 阅读器要提供的四样东西。 */
export interface TextSearchHost {
  /** 文档一共几页 */
  pageCount: () => number;
  /** 第 page 页的文字片段（pdf.js getTextContent().items）；拿不到给空数组 */
  getPageItems: (page: number) => Promise<SearchItem[]>;
  /** 这些页上的命中变了（新查询、换了当前命中、清空）：文本层里的标记要重画 */
  onHitsChange: (pages: number[]) => void;
  /** 把第 index 条命中滚到视口中间（翻页、等页面渲染都由阅读器做） */
  revealHit: (index: number) => void;
}

/** 输入停顿多久再检索（原型是 200ms）。 */
export const SEARCH_DEBOUNCE_MS = 200;

export function createTextSearch(host: TextSearchHost) {
  const state = reactive({
    open: false,
    query: "",
    hits: [] as PageHit[],
    /** 当前命中在 hits 里的序号；没有命中是 -1 */
    current: -1,
    /** 「高亮全部」：关掉后正文里只留当前这一条的高亮 */
    highlightAll: true,
    /** 正在读全篇文字建索引 */
    indexing: false,
    /** 每次打开 +1：查找栏把焦点交给输入框 */
    focusNonce: 0,
  });

  /** 每页的可检索文本（第一次检索时建）。 */
  let pages: SearchPage[] | null = null;
  let indexing: Promise<void> | null = null;
  /** 建索引这一轮的号：中途换了文献（reset），这一轮建好的就不作数。 */
  let indexToken = 0;
  let debounce: ReturnType<typeof setTimeout> | null = null;
  /** 每次检索一个号：等索引的时候输入又变了，旧的那次作废。 */
  let runToken = 0;

  const countText = computed(
    () => `${state.hits.length > 0 ? state.current + 1 : 0}/${state.hits.length}`,
  );

  function hitPages(): number[] {
    return [...new Set(state.hits.map((hit) => hit.page))];
  }

  /** 让阅读器重画这些页上的命中标记；没有页要重画就不打扰它。 */
  function notifyChanged(pages: number[]) {
    const unique = [...new Set(pages)];
    if (unique.length > 0) {
      host.onHitsChange(unique);
    }
  }

  /** 第一次检索时读全篇文字（页多要几秒，这期间查找栏显示「索引中…」）。 */
  async function ensureIndex(): Promise<void> {
    if (pages) {
      return;
    }
    if (!indexing) {
      const token = indexToken;
      state.indexing = true;
      indexing = (async () => {
        const built: SearchPage[] = [];
        for (let page = 1; page <= host.pageCount(); page += 1) {
          let items: SearchItem[] = [];
          try {
            items = await host.getPageItems(page);
          } catch {
            // 这一页读不出文字：当它没有可检索的文本。
          }
          built.push(buildSearchPage(items));
        }
        if (token === indexToken) {
          pages = built;
        }
      })().finally(() => {
        if (token === indexToken) {
          state.indexing = false;
          indexing = null;
        }
      });
    }
    await indexing;
  }

  /** 按当前的查询检索整篇；有命中就翻到第一条。 */
  async function run() {
    const token = ++runToken;
    // 等索引的这段时间里输入可能又变了（新的那次还没到防抖的点）：记下这次的查询。
    const query = state.query;
    const pattern = queryPattern(query);
    const before = hitPages();
    state.hits = [];
    state.current = -1;
    if (!pattern) {
      notifyChanged(before);
      return;
    }
    try {
      await ensureIndex();
    } catch {
      return; // 建索引失败：什么都没画，下一次输入会再试。
    }
    if (token !== runToken || query !== state.query) {
      return; // 输入又变了（或关掉了）：以最新那次为准。
    }
    const hits: PageHit[] = [];
    pages?.forEach((page, index) => {
      for (const hit of findInPage(page, pattern)) {
        hits.push({ page: index + 1, ...hit });
      }
    });
    state.hits = hits;
    state.current = hits.length > 0 ? 0 : -1;
    notifyChanged([...before, ...hitPages()]);
    if (hits.length > 0) {
      host.revealHit(0);
    }
  }

  /** 输入变了：停 200ms 再检索。 */
  function setQuery(query: string) {
    state.query = query;
    if (debounce !== null) {
      clearTimeout(debounce);
    }
    debounce = setTimeout(() => {
      debounce = null;
      void run();
    }, SEARCH_DEBOUNCE_MS);
  }

  function goTo(index: number) {
    const hit = state.hits[index];
    if (!hit) {
      return;
    }
    const from = state.current;
    state.current = index;
    // 当前那一条换了：旧的那一页和新的那一页都要重画（它的底色要让出来）。
    const changed = new Set<number>();
    if (from >= 0) {
      changed.add(state.hits[from]?.page);
    }
    changed.add(hit.page);
    host.onHitsChange([...changed]);
    host.revealHit(index);
  }

  /**
   * 下一条（delta = 1）/ 上一条（delta = -1），首尾循环。
   * 输入刚改、还没来得及检索时先检索再走。
   */
  async function step(delta: number) {
    if (debounce !== null) {
      clearTimeout(debounce);
      debounce = null;
      await run();
    }
    const total = state.hits.length;
    if (total === 0) {
      return;
    }
    goTo((state.current + delta + total) % total);
  }

  /** 某一页上的命中（重画那一页的文本层时用），带「是不是当前这一条」。 */
  function hitsOn(page: number): Array<{ start: number; end: number; current: boolean }> {
    return state.hits.flatMap((hit, index) =>
      hit.page === page
        ? [{ start: hit.start, end: hit.end, current: index === state.current }]
        : [],
    );
  }

  function cancelPending() {
    runToken += 1;
    if (debounce !== null) {
      clearTimeout(debounce);
      debounce = null;
    }
  }

  function open() {
    state.open = true;
    state.focusNonce += 1;
  }

  /** 关掉：命中清空（正文里的高亮一起撤掉），查询也清掉。 */
  function close() {
    state.open = false;
    cancelPending();
    const before = hitPages();
    state.hits = [];
    state.current = -1;
    state.query = "";
    notifyChanged(before);
  }

  function toggle() {
    if (state.open) {
      close();
    } else {
      open();
    }
  }

  function setHighlightAll(on: boolean) {
    state.highlightAll = on;
  }

  /** 换了一篇文献：清掉命中，索引作废（正在建的那一轮也作废，下一次检索重建）。 */
  function reset() {
    close();
    indexToken += 1;
    pages = null;
    indexing = null;
    state.indexing = false;
  }

  return {
    state,
    countText,
    setQuery,
    step,
    hitsOn,
    open,
    toggle,
    close,
    setHighlightAll,
    reset,
  };
}
