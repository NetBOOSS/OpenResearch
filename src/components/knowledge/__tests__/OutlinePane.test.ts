import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { nextTick } from "vue";
import OutlinePane from "../OutlinePane.vue";
import type { PaperRecord } from "../../../api/library";
import { openRequest } from "../../../ai/refs";
import { knowledgeJump } from "../../../reader/knowledgeStore";
import { readerNav } from "../../../reader/readerNav";

const mocks = vi.hoisted(() => ({
  getPageTexts: vi.fn(),
  jobOf: vi.fn(),
  openTranslation: vi.fn(),
}));

vi.mock("../../../api/library", () => ({
  getPageTexts: mocks.getPageTexts,
}));

vi.mock("../../../ai/translationStore", () => ({
  jobOf: mocks.jobOf,
  openTranslation: mocks.openTranslation,
}));

enableAutoUnmount(afterEach);

/** 空的翻译任务（缓存没读出来）。 */
function emptyJob() {
  return {
    segments: [],
    loading: false,
    extracting: false,
    translating: false,
    done: 0,
    total: 0,
    error: "",
    failures: {},
    running: {},
    retrying: {},
  };
}

function paper(id = 9): PaperRecord {
  return {
    id,
    collectionId: null,
    title: "Evidential Graph Reasoning for LLM Factuality",
    authors: "",
    year: null,
    journal: "",
    remarks: "",
    filePath: "papers/evidential.pdf",
    currentPage: 1,
    totalPages: 21,
    progressPercent: null,
    createdAt: "2026-12-24 12:00:00",
  };
}

/** 第 9 篇的书签形状（阅读器经 readerNav 报上来的 OutlineNavItem 树）。 */
const BOOKMARKS = [
  { title: "Introduction", pageNumber: 1, children: [] },
  { title: "Related Work", pageNumber: 2, children: [] },
  {
    title: "Evidential Graph Reasoning",
    pageNumber: 3,
    children: [
      { title: "Evidence Context Construction", pageNumber: 3, children: [] },
      { title: "Graph Belief Function", pageNumber: 3, children: [] },
    ],
  },
  {
    title: "Evaluation",
    pageNumber: 6,
    children: [
      { title: "Experimental Setup", pageNumber: 6, children: [] },
      { title: "Experiments", pageNumber: 7, children: [] },
      { title: "Analysis", pageNumber: 8, children: [] },
    ],
  },
  { title: "Conclusion", pageNumber: 9, children: [] },
];

/** R-GCN 那篇（owner 库第 6 篇）的页文本：没有书签，靠认标题。 */
const RGcn_PAGES = [
  { pageNo: 1, text: ["1 Introduction", "We study relational data."].join("\n\n") },
  {
    pageNo: 2,
    text: [
      "2 Neural relational modeling",
      "2.1 Relational graph convolutional networks",
      "A paragraph.",
    ].join("\n\n"),
  },
  { pageNo: 4, text: ["5 Empirical evaluation", "Results follow."].join("\n\n") },
];

async function open(props: { paper: PaperRecord }) {
  const wrapper = mount(OutlinePane, { props });
  await flushPromises();
  return wrapper;
}

const item = (wrapper: ReturnType<typeof mount>, key: string) =>
  wrapper.find(`[data-testid="outline-item-${key}"]`);
/** 每行的「节名 + 起始页」（节名与页码是并排的两个格子，中间由间距隔开）。 */
const titles = (wrapper: ReturnType<typeof mount>) =>
  wrapper
    .findAll("[data-testid^='outline-item-']")
    .map((row) => `${row.find(".op-label").text()} ${row.find(".op-page").text()}`);
const currentKeys = (wrapper: ReturnType<typeof mount>) =>
  wrapper
    .findAll(".op-item.is-current")
    .map((row) => row.find(".op-row").attributes("data-testid"));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getPageTexts.mockResolvedValue([]);
  mocks.jobOf.mockReturnValue(emptyJob());
  mocks.openTranslation.mockResolvedValue(undefined);
  openRequest.value = null;
  knowledgeJump.value = null;
  readerNav.paperId = null;
  readerNav.outline = [];
  readerNav.pageCount = 0;
  readerNav.page = 1;
});

afterEach(() => {
  openRequest.value = null;
  knowledgeJump.value = null;
  readerNav.paperId = null;
  readerNav.outline = [];
  readerNav.pageCount = 0;
  readerNav.page = 1;
});

describe("OutlinePane：节目录（P5B3/E1）", () => {
  it("有 PDF 书签：按书签列出来（先序、带层级缩进与页码）；页文本照读，给节名配中文用", async () => {
    readerNav.paperId = 9;
    readerNav.outline = BOOKMARKS;
    readerNav.pageCount = 21;
    readerNav.page = 1;
    const wrapper = await open({ paper: paper() });

    expect(titles(wrapper)).toEqual([
      "Introduction p.1",
      "Related Work p.2",
      "Evidential Graph Reasoning p.3",
      "Evidence Context Construction p.3",
      "Graph Belief Function p.3",
      "Evaluation p.6",
      "Experimental Setup p.6",
      "Experiments p.7",
      "Analysis p.8",
      "Conclusion p.9",
    ]);
    expect(item(wrapper, "2.1").attributes("style")).toContain("padding-left: 20px");
    expect(item(wrapper, "3").attributes("style")).toContain("padding-left: 8px");
    expect(wrapper.find('[data-testid="outline-source"]').text()).toBe("PDF 书签");
    // P5E2/F0：有书签也读页文本（判「同一页」要靠它），节目录还是按书签列。
    expect(mocks.getPageTexts).toHaveBeenCalledWith(9, 1, 21);
    // 行的悬停提示里有完整节名（截断时看得见全文）。
    expect(item(wrapper, "2").attributes("title")).toBe("跳到第 3 页 · Evidential Graph Reasoning");
  });

  it("没有书签：读页文本缓存，从里面认小节标题", async () => {
    mocks.getPageTexts.mockResolvedValue(RGcn_PAGES);
    readerNav.paperId = 6;
    readerNav.pageCount = 9;
    readerNav.page = 2;
    const wrapper = await open({ paper: paper(6) });

    expect(mocks.getPageTexts).toHaveBeenCalledWith(6, 1, 9);
    expect(titles(wrapper)).toEqual([
      "1 Introduction p.1",
      "2 Neural relational modeling p.2",
      "2.1 Relational graph convolutional networks p.2",
      "5 Empirical evaluation p.4",
    ]);
    expect(wrapper.find('[data-testid="outline-source"]').text()).toBe("从页文本认出的标题");
  });

  it("节标题的中文名（P5E2/F0）：与书签栏同一个匹配——同一页上那段译文的译名；配不上显英文", async () => {
    readerNav.paperId = 9;
    readerNav.outline = BOOKMARKS;
    readerNav.pageCount = 21;
    // 缓存还没读出来：全是英文。
    const english = await open({ paper: paper() });
    expect(item(english, "0").text()).toContain("Introduction");
    expect(english.text()).not.toContain("引言");
    // 翻译段缓存只是读（openTranslation），不发起翻译。
    expect(mocks.openTranslation).toHaveBeenCalledWith(9);

    // 译文到了：第 1 页的 "1 Introduction" 配上 "1 引言"；第 2 页的 Related Work 没有译文。
    mocks.getPageTexts.mockResolvedValue([
      { pageNo: 1, text: "1 Introduction\n\nLarge language models are ubiquitous." },
      { pageNo: 2, text: "2 Related Work\n\nPrior work." },
    ]);
    mocks.jobOf.mockReturnValue({
      ...emptyJob(),
      segments: [{ sourceText: "1 Introduction", translatedText: "## 1 引言", status: "done" }],
    });
    const named = await open({ paper: paper() });
    expect(titles(named).slice(0, 3)).toEqual([
      "1 引言 p.1",
      "Related Work p.2",
      "Evidential Graph Reasoning p.3",
    ]);
    // 悬停提示里也是中文名。
    expect(item(named, "0").attributes("title")).toBe("跳到第 1 页 · 1 引言");
    // 缓存已经在手（segments 非空）：不再重复读。
    expect(mocks.openTranslation).toHaveBeenCalledTimes(1);

    // 页文本取不到：判不了「同一页」，显英文。
    mocks.getPageTexts.mockResolvedValue([]);
    const noPages = await open({ paper: paper() });
    expect(item(noPages, "0").text()).toContain("Introduction");
  });

  it("点一节：翻页走 openRequest，落点走 knowledgeJump（拿英文标题去正文里找）", async () => {
    readerNav.paperId = 9;
    readerNav.outline = BOOKMARKS;
    readerNav.pageCount = 21;
    const wrapper = await open({ paper: paper() });

    await item(wrapper, "3.2").trigger("click");
    expect(openRequest.value).toMatchObject({ paperId: 9, page: 8 });
    expect(knowledgeJump.value).toMatchObject({
      paperId: 9,
      page: 8,
      text: "Analysis",
    });
  });

  it("目标页解析不出的书签：按钮不可点，点了也不跳", async () => {
    readerNav.paperId = 9;
    readerNav.outline = [{ title: "Unresolved Dest", pageNumber: null, children: [] }];
    readerNav.pageCount = 21;
    const wrapper = await open({ paper: paper() });
    const row = item(wrapper, "0");
    expect(row.attributes("disabled")).toBeDefined();
    expect(row.text()).toContain("—");
    await row.trigger("click");
    expect(openRequest.value).toBeNull();
    expect(knowledgeJump.value).toBeNull();
  });
});

describe("OutlinePane：当前节高亮跟随（P5B3/E3）", () => {
  function withBookmarksAt(page: number) {
    readerNav.paperId = 9;
    readerNav.outline = BOOKMARKS;
    readerNav.pageCount = 21;
    readerNav.page = page;
  }

  it("当前页落在哪一节，哪一节高亮（最深的那一节），它的祖先节标成在读的这一路", async () => {
    withBookmarksAt(7);
    const wrapper = await open({ paper: paper() });
    expect(currentKeys(wrapper)).toEqual(["outline-item-3.1"]);
    expect(item(wrapper, "3.1").attributes("aria-current")).toBe("true");
    expect(
      wrapper.findAll(".op-item.is-path .op-row").map((row) => row.attributes("data-testid")),
    ).toEqual(["outline-item-3"]);
  });

  it("阅读器报的页变了（读者滚到别的节）：高亮跟着换，并把新的当前行滚进目录的可视范围", async () => {
    const scrolled: unknown[] = [];
    (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView = function (
      this: Element,
      options?: unknown,
    ) {
      scrolled.push([this, options]);
    };
    try {
      withBookmarksAt(1);
      const wrapper = await open({ paper: paper() });
      expect(currentKeys(wrapper)).toEqual(["outline-item-0"]);
      // 挂载时的第一行就在眼前，不用滚。
      expect(scrolled).toEqual([]);

      readerNav.page = 9;
      await flushPromises(); // 面板先把当前行滚进可视范围（它内部还等一拍）
      expect(currentKeys(wrapper)).toEqual(["outline-item-4"]);
      expect(item(wrapper, "0").attributes("aria-current")).toBeUndefined();
      expect(scrolled).toEqual([[item(wrapper, "4").element, { block: "nearest" }]]);
    } finally {
      delete (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it("每节都留着一个内容槽位，空态写「内容整理中」；只在读的这一节下面展开", async () => {
    withBookmarksAt(7);
    const wrapper = await open({ paper: paper() });
    const slots = wrapper.findAll("[data-testid^='outline-slot-']");
    // 十节十个槽位，都在文档里（每节一个）。
    expect(slots).toHaveLength(10);
    const shown = slots.filter((slot) => (slot.element as HTMLElement).style.display !== "none");
    expect(shown.map((slot) => slot.attributes("data-testid"))).toEqual(["outline-slot-3.1"]);
    expect(shown[0]?.text()).toBe("内容整理中");

    // 滚到引言：引言下面的槽位展开，原来那个收起。
    readerNav.page = 1;
    await flushPromises();
    expect(
      slots
        .filter((slot) => (slot.element as HTMLElement).style.display !== "none")
        .map((slot) => slot.attributes("data-testid")),
    ).toEqual(["outline-slot-0"]);
  });
});

describe("OutlinePane：加载与空态", () => {
  it("阅读器还没把读数报上来（换篇的一瞬间）：写着正在读，不出列表", async () => {
    readerNav.paperId = 8;
    readerNav.pageCount = 3;
    const wrapper = await open({ paper: paper(9) });
    expect(wrapper.find('[data-testid="outline-note"]').text()).toBe("正在读目录…");
    expect(wrapper.find('[data-testid="outline-list"]').exists()).toBe(false);
    expect(mocks.getPageTexts).not.toHaveBeenCalled();
  });

  it("页文本还在读时写着正在读；读到一半阅读器报了书签：这一轮页文本作废，按书签列", async () => {
    readerNav.paperId = 6;
    readerNav.pageCount = 9;
    let release: (pages: typeof RGcn_PAGES) => void = () => {};
    mocks.getPageTexts.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    const wrapper = await open({ paper: paper(6) });
    expect(wrapper.find('[data-testid="outline-note"]').text()).toBe("正在读页文本…");

    readerNav.outline = BOOKMARKS;
    await nextTick();
    expect(wrapper.find('[data-testid="outline-note"]').exists()).toBe(false);
    // 迟到的页文本回来了也不认（请求已作废）。
    release(RGcn_PAGES);
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-source"]').text()).toBe("PDF 书签");
    expect(item(wrapper, "0").text()).toContain("Introduction");
    expect(wrapper.find('[data-testid="outline-item-h1.0"]').exists()).toBe(false);
  });

  it("页缓存里没有可认的标题：空态说明原因，可以重新读", async () => {
    mocks.getPageTexts.mockResolvedValue([]);
    readerNav.paperId = 6;
    readerNav.pageCount = 9;
    const wrapper = await open({ paper: paper(6) });
    expect(wrapper.find('[data-testid="outline-empty"]').text()).toBe(
      "这篇没有 PDF 书签，也没从页文本里认出小节标题。",
    );
    expect(wrapper.find('[data-testid="outline-retry"]').exists()).toBe(true);

    // 页缓存是打开文献后在后台写的：过一会儿再读就有了。
    mocks.getPageTexts.mockResolvedValue(RGcn_PAGES);
    await wrapper.find('[data-testid="outline-retry"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="outline-empty"]').exists()).toBe(false);
    expect(titles(wrapper)).toHaveLength(4);
  });

  it("页文本读失败：写明原因，不出列表", async () => {
    mocks.getPageTexts.mockRejectedValue(new Error("数据库正忙"));
    readerNav.paperId = 6;
    readerNav.pageCount = 9;
    const wrapper = await open({ paper: paper(6) });
    expect(wrapper.find('[data-testid="outline-note"]').text()).toBe("页文本没读出来：数据库正忙");
    expect(wrapper.find('[data-testid="outline-list"]').exists()).toBe(false);
  });

  it("换了一篇：上一篇的目录与页文本都清掉，等新阅读器的读数", async () => {
    mocks.getPageTexts.mockResolvedValue(RGcn_PAGES);
    readerNav.paperId = 6;
    readerNav.pageCount = 9;
    const wrapper = await open({ paper: paper(6) });
    expect(titles(wrapper)).toHaveLength(4);

    await wrapper.setProps({ paper: paper(7) });
    expect(wrapper.find('[data-testid="outline-list"]').exists()).toBe(false);
    readerNav.paperId = 7;
    readerNav.outline = BOOKMARKS.slice(0, 2);
    readerNav.pageCount = 10;
    await nextTick();
    expect(titles(wrapper)).toEqual(["Introduction p.1", "Related Work p.2"]);
  });
});
