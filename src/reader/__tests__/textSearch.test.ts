import { describe, expect, it, vi } from "vitest";
import { buildSearchPage, findInPage, queryPattern, type SearchItem } from "../textSearch";
import { createTextSearch, SEARCH_DEBOUNCE_MS, type TextSearchHost } from "../useTextSearch";

/** 一页的文字片段（和 pdf.js getTextContent().items 同形）：两行，中间一个行尾，带一个连字。 */
const ITEMS: SearchItem[] = [
  { str: "The dominant sequence ", hasEOL: false },
  { str: "transduction models", hasEOL: true },
  { str: "are based on", hasEOL: true },
  { str: " re\ufb01ne." },
];
/** 页文本（pdf.js 文本层里的文字：没有换行，连字还是那一个字符）。 */
const LAYER = ITEMS.map((item) => item.str ?? "").join("");
const at = (piece: string) => LAYER.indexOf(piece);

/** 等到停顿时间过去（检索是 200ms 防抖）。 */
const waitDebounce = () => new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 150));

describe("textSearch：可检索文本与落点", () => {
  it("片段直接相接，行尾补一个零宽的换行；每个码元记它在页文本里的起止", () => {
    const page = buildSearchPage(ITEMS);
    expect(page.text).toBe("The dominant sequence transduction models\nare based on\n refine.");
    expect(page.starts).toHaveLength(page.text.length);
    expect(page.ends).toHaveLength(page.text.length);

    // 「models」的每个字母落在页文本里同一个字母上。
    const models = page.text.indexOf("models");
    expect([page.starts[models], page.ends[models + 5]]).toEqual([at("models"), at("models") + 6]);
    // 行尾换行是零宽：起 = 止 = 前一个字母的后面；下一行的第一个字母紧跟着（页文本里没有换行）。
    const eol = page.text.indexOf("\n");
    expect([page.starts[eol], page.ends[eol]]).toEqual([at("models") + 6, at("models") + 6]);
    expect(page.starts[eol + 1]).toBe(at("are based"));
    // 最后一行末尾没有换行（最后一个片段没有 hasEOL）。
    expect(page.text.endsWith("refine.")).toBe(true);
  });

  it("连字拆成普通字母、代理对按字符算：落在页文本里同一个字符上", () => {
    const page = buildSearchPage(ITEMS);
    const ligature = at("\ufb01");
    const fine = page.text.indexOf("refine");
    // ﬁ 在页文本里是 1 个码元，检索文本里是 f、i 两个字母。
    expect(page.starts[fine + 2]).toBe(ligature);
    expect(page.ends[fine + 2]).toBe(ligature + 1);
    expect([page.starts[fine + 3], page.ends[fine + 3]]).toEqual([ligature, ligature + 1]);
    // 之后的字符落点照常往前走。
    expect(page.starts[fine + 4]).toBe(ligature + 1);

    const emoji = buildSearchPage([{ str: "a😀b" }]);
    expect(emoji.text).toBe("a😀b");
    expect([emoji.starts[1], emoji.ends[1]]).toEqual([1, 3]);
    expect([emoji.starts[2], emoji.ends[2]]).toEqual([1, 3]);
    expect(emoji.starts[3]).toBe(3);
  });

  it("查询 → 正则：大小写不敏感、特殊字符按字面、一段空白对应一段空白（含跨行）", () => {
    const page = buildSearchPage(ITEMS);
    const hits = (query: string) => {
      const pattern = queryPattern(query);
      return pattern ? findInPage(page, pattern) : null;
    };
    expect(queryPattern("   ")).toBeNull();
    expect(queryPattern("")).toBeNull();

    // 一处命中：起止都是页文本里的偏移。
    expect(hits("MODELS")).toEqual([{ start: at("models"), end: at("models") + 6 }]);
    // 同一行里多处命中，不重叠。
    const twice = buildSearchPage([{ str: "abab ab" }]);
    expect(findInPage(twice, queryPattern("ab")!)).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
      { start: 5, end: 7 },
    ]);
    // 跨片段：片段之间没有字符，直接接上。
    expect(hits("sequence transduction")).toEqual([
      { start: at("sequence"), end: at("transduction") + 12 },
    ]);
    // 跨行：查询里的空格匹配行尾换行；换行是零宽，范围正好是两头的文字。
    expect(hits("models are")).toEqual([{ start: at("models"), end: at("are based") + 3 }]);
    // 查询里连写多个空格也一样。
    expect(hits("models    are")).toEqual(hits("models are"));
    // 连字：查询写普通字母就能命中。
    expect(hits("refine.")).toEqual([{ start: LAYER.length - 6, end: LAYER.length }]);
    // 特殊字符按字面：不会当成正则。
    expect(hits("e.")).toEqual([{ start: LAYER.length - 2, end: LAYER.length }]);
    expect(hits("a+b")).toEqual([]);
    expect(hits("zzz")).toEqual([]);
  });
});

/** 假的阅读器：记下「哪些页要重画」「翻到了第几条」「全篇文字读了几次」。 */
function makeHost(items: (page: number) => SearchItem[], pageCount = 3) {
  const host: TextSearchHost & {
    changed: number[][];
    revealed: number[];
    reads: number[];
  } = {
    pageCount: () => pageCount,
    getPageItems: vi.fn(async (page: number) => {
      host.reads.push(page);
      return items(page);
    }),
    onHitsChange: (pages) => {
      host.changed.push(pages);
    },
    revealHit: (index) => {
      host.revealed.push(index);
    },
    changed: [],
    revealed: [],
    reads: [],
  };
  return host;
}

describe("useTextSearch：检索、翻命中、关闭", () => {
  it("输入后停 200ms 才检索：整篇计数、第一条是当前并翻过去；全篇文字只读一遍", async () => {
    const host = makeHost((page) => [{ str: page === 2 ? "the cat and the hat" : "nothing here" }]);
    const search = createTextSearch(host);
    search.open();
    expect(search.state.open).toBe(true);
    expect(search.state.focusNonce).toBe(1);

    search.setQuery("the");
    // 还没到 200ms：不检索。
    await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS / 4));
    expect(search.countText.value).toBe("0/0");
    expect(host.reads).toEqual([]);

    await waitDebounce();
    expect(search.countText.value).toBe("1/2");
    expect(search.state.hits).toEqual([
      { page: 2, start: 0, end: 3 },
      { page: 2, start: 12, end: 15 },
    ]);
    expect(host.reads).toEqual([1, 2, 3]);
    expect(host.revealed).toEqual([0]);
    // 有命中的那一页要重画（之前没有别的命中）。
    expect(host.changed[host.changed.length - 1]).toEqual([2]);
    expect(search.hitsOn(1)).toEqual([]);
    expect(search.hitsOn(2)).toEqual([
      { start: 0, end: 3, current: true },
      { start: 12, end: 15, current: false },
    ]);

    // 下一条 / 上一条：首尾循环。
    await search.step(1);
    expect(search.countText.value).toBe("2/2");
    expect(host.revealed[host.revealed.length - 1]).toBe(1);
    await search.step(1);
    expect(search.countText.value).toBe("1/2");
    await search.step(-1);
    expect(search.countText.value).toBe("2/2");
    // 换当前命中：旧的那一页和新的那一页都要重画（同一页只报一次）。
    expect(host.changed[host.changed.length - 1]).toEqual([2]);

    // 换查询：索引复用（不再读全篇）。
    search.setQuery("nothing");
    await waitDebounce();
    expect(search.countText.value).toBe("1/2");
    expect(search.state.hits.map((hit) => hit.page)).toEqual([1, 3]);
    expect(host.reads).toEqual([1, 2, 3]);
    // 之前有命中的第 2 页、现在有命中的第 1 / 3 页都重画。
    expect([...(host.changed[host.changed.length - 1] ?? [])].sort()).toEqual([1, 2, 3]);
  });

  it("没等停顿就按 Enter：先检索再往下走；没有命中时 Enter 什么都不做", async () => {
    const host = makeHost(() => [{ str: "alpha beta" }]);
    const search = createTextSearch(host);
    search.setQuery("alpha");
    await search.step(1);
    // 三页各一处命中：检索后当前是第一条，再往下走是第二条。
    expect(search.countText.value).toBe("2/3");
    expect(host.reads).toEqual([1, 2, 3]);
    expect(host.revealed).toEqual([0, 1]);

    search.setQuery("zzz");
    await search.step(1);
    expect(search.countText.value).toBe("0/0");
    expect(host.revealed).toEqual([0, 1]);
  });

  it("查询清空：命中清掉、之前有命中的页重画", async () => {
    const host = makeHost(() => [{ str: "alpha" }]);
    const search = createTextSearch(host);
    search.setQuery("al");
    await waitDebounce();
    expect(search.state.hits).toHaveLength(3);
    host.changed.length = 0;

    search.setQuery("   ");
    await waitDebounce();
    expect(search.state.hits).toEqual([]);
    expect(search.countText.value).toBe("0/0");
    expect(host.changed).toEqual([[1, 2, 3]]);
  });

  it("关掉（Esc / 再点搜索钮）：高亮撤掉、查询清掉、挂着没到点的检索也不再执行", async () => {
    const host = makeHost(() => [{ str: "alpha" }]);
    const search = createTextSearch(host);
    search.open();
    search.setQuery("al");
    await waitDebounce();
    host.changed.length = 0;

    // 查找栏开着时再点搜索钮 = 关掉。
    search.toggle();
    expect(search.state.open).toBe(false);
    expect(search.state.query).toBe("");
    expect(search.state.hits).toEqual([]);
    expect(host.changed).toEqual([[1, 2, 3]]);

    host.changed.length = 0;
    search.setQuery("al");
    search.close();
    await waitDebounce();
    expect(host.changed).toEqual([]);
    expect(search.countText.value).toBe("0/0");

    // 再打开：焦点 nonce 递增（查找栏把焦点交回输入框）；「高亮全部」可关。
    search.open();
    expect(search.state.focusNonce).toBe(2);
    search.setHighlightAll(false);
    expect(search.state.highlightAll).toBe(false);
  });

  it("等索引的时候输入又变了：以最新那次为准；建索引期间显示「索引中」", async () => {
    // 第 2 页的放行开关（在闭包里赋值，装在对象里免得被类型收窄成 never）。
    const gate: { release: (() => void) | null } = { release: null };
    const host = makeHost(() => [{ str: "alpha" }]);
    host.getPageItems = vi.fn(
      (page: number) =>
        new Promise<SearchItem[]>((resolve) => {
          if (page === 2) {
            // 第 2 页卡住，等测试放行。
            gate.release = () => resolve([{ str: "alpha" }]);
          } else {
            resolve([{ str: "alpha" }]);
          }
        }),
    );
    const search = createTextSearch(host);
    search.setQuery("al");
    await waitDebounce();
    expect(search.state.indexing).toBe(true);
    expect(search.countText.value).toBe("0/0");

    // 索引还没建完，查询换了：旧的那次检索作废。
    search.setQuery("zz");
    gate.release?.();
    await waitDebounce();
    expect(search.state.indexing).toBe(false);
    expect(search.countText.value).toBe("0/0"); // zz 没命中
    expect(host.revealed).toEqual([]);
    expect(host.getPageItems).toHaveBeenCalledTimes(3);
  });

  it("某一页读不出文字：当它没有可检索的文本，别的页照常检索", async () => {
    const host = makeHost((page) => {
      if (page === 2) {
        throw new Error("no text");
      }
      return [{ str: "alpha" }];
    });
    const search = createTextSearch(host);
    search.setQuery("al");
    await waitDebounce();
    expect(search.state.hits.map((hit) => hit.page)).toEqual([1, 3]);
  });

  it("换了一篇文献（reset）：命中清掉、索引作废，下一次检索重建", async () => {
    let current = "alpha";
    const host = makeHost(() => [{ str: current }]);
    const search = createTextSearch(host);
    search.setQuery("al");
    await waitDebounce();
    expect(search.state.hits).toHaveLength(3);

    current = "gamma";
    search.reset();
    expect(search.state.hits).toEqual([]);
    search.setQuery("ga");
    await waitDebounce();
    expect(search.state.hits.map((hit) => hit.page)).toEqual([1, 2, 3]);
    expect(host.getPageItems).toHaveBeenCalledTimes(6);
  });
});
