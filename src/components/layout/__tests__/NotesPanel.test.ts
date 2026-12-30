import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import NotesPanel from "../NotesPanel.vue";
import {
  noteStore,
  noteUi,
  notesOf,
  requestNoteFocus,
  requestNoteJump,
  requestPlaceNote,
} from "../../../reader/annotationStore";
import type { NoteRecord } from "../../../api/annotations";
import type { PaperRecord } from "../../../api/library";

enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({
  listNotes: vi.fn(),
  deleteNote: vi.fn(),
}));

vi.mock("../../../api/annotations", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/annotations")>();
  return { ...actual, listNotes: mocks.listNotes, deleteNote: mocks.deleteNote };
});

function paper(id = 7): PaperRecord {
  return {
    id,
    collectionId: null,
    title: "Attention Is All You Need",
    authors: "",
    year: 2017,
    journal: "",
    remarks: "",
    filePath: "papers/a.pdf",
    currentPage: 1,
    totalPages: 15,
    progressPercent: null,
    createdAt: "2026-12-24 12:00:00",
  };
}

function note(overrides: Partial<NoteRecord>): NoteRecord {
  return {
    id: 1,
    paperId: 7,
    page: 1,
    anchorType: "position",
    posX: 0.5,
    posY: 0.5,
    color: "#ffd54a",
    content: "一条备注",
    textStart: null,
    textEnd: null,
    textQuote: "",
    side: "original",
    createdAt: "2026-12-25 10:00:00",
    ...overrides,
  };
}

function mountPanel(props: { paper: PaperRecord | null } = { paper: paper() }) {
  return mount(NotesPanel, { props });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listNotes.mockResolvedValue([]);
  mocks.deleteNote.mockResolvedValue(undefined);
  noteStore.byPaper = {};
  noteStore.error = "";
  noteUi.placeNonce = 0;
  noteUi.jump = null;
  noteUi.focus = null;
});

describe("NotesPanel：备注列表（R1/T3）", () => {
  it("没打开文献时给占位提示，不读备注", async () => {
    const wrapper = mountPanel({ paper: null });
    await flushPromises();
    expect(wrapper.find('[data-testid="notes-no-paper"]').exists()).toBe(true);
    expect(mocks.listNotes).not.toHaveBeenCalled();
  });

  it("打开文献时读入备注；列表每条是页码+摘要+时间（时区固定断言）", async () => {
    process.env.TZ = "Asia/Shanghai";
    mocks.listNotes.mockResolvedValue([
      note({ id: 11, page: 2, content: "第二页的备注", createdAt: "2026-12-25 10:00:05" }),
    ]);
    const wrapper = mountPanel();
    await flushPromises();
    expect(mocks.listNotes).toHaveBeenCalledWith(7);

    const item = wrapper.find('[data-testid="annotation-item-11"]');
    expect(item.exists()).toBe(true);
    expect(item.text()).toContain("P2");
    expect(item.text()).toContain("第二页的备注");
    expect(item.text()).toContain("2026-12-25 18:00");
    // 悬停提示与空态都不在。
    expect(wrapper.find('[data-testid="notes-empty"]').exists()).toBe(false);
  });

  it("一条备注都没有时说明怎么加；空备注显示占位摘要", async () => {
    const wrapper = mountPanel();
    await flushPromises();
    expect(wrapper.find('[data-testid="notes-empty"]').text()).toContain("新增备注");

    noteStore.byPaper[7] = [note({ id: 12, content: "" })];
    await flushPromises();
    expect(wrapper.find('[data-testid="annotation-item-12"]').text()).toContain("（空备注）");
  });

  it("长备注截到一行（40 字 + 省略号），多行取第一条非空行", async () => {
    mocks.listNotes.mockResolvedValue([
      note({ id: 12, content: `${"很长的备注".repeat(20)}\n第二行` }),
      note({ id: 13, page: 2, content: "  \n  缩进的一行" }),
    ]);
    const wrapper = mountPanel();
    await flushPromises();
    const snippet = wrapper.find('[data-testid="annotation-item-12"]').text();
    expect(snippet).toContain("…");
    expect(wrapper.find('[data-testid="annotation-item-13"]').text()).toContain("缩进的一行");
  });

  it("按页码排序（默认，后端顺序）与按时间排序（新的在前）可切", async () => {
    // 后端本来就按（页, 创建顺序）给：这里照它的顺序给。
    mocks.listNotes.mockResolvedValue([
      note({ id: 12, page: 1, content: "第一页", createdAt: "2026-12-25 11:00:00" }),
      note({ id: 13, page: 2, content: "第二页", createdAt: "2026-12-25 12:00:00" }),
      note({ id: 11, page: 3, content: "第三页", createdAt: "2026-12-25 09:00:00" }),
    ]);
    const wrapper = mountPanel();
    await flushPromises();

    const ids = () =>
      wrapper
        .findAll('[data-testid^="annotation-item-"]')
        .map((el) => el.attributes("data-testid"));
    // 默认按页码（后端顺序）。
    expect(ids()).toEqual(["annotation-item-12", "annotation-item-13", "annotation-item-11"]);
    expect(wrapper.find('[data-testid="notes-sort-page"]').classes()).toContain("is-active");

    // 按时间：新的在前（13 是 12:00，12 是 11:00，11 是 09:00）。
    await wrapper.find('[data-testid="notes-sort-time"]').trigger("click");
    expect(wrapper.find('[data-testid="notes-sort-time"]').classes()).toContain("is-active");
    expect(ids()).toEqual(["annotation-item-13", "annotation-item-12", "annotation-item-11"]);

    // 切回页码：恢复后端顺序。
    await wrapper.find('[data-testid="notes-sort-page"]').trigger("click");
    expect(ids()).toEqual(["annotation-item-12", "annotation-item-13", "annotation-item-11"]);
  });

  it("点一条备注：经 noteUi 信号请求阅读器跳转", async () => {
    const target = note({ id: 21, page: 2, content: "第二页" });
    mocks.listNotes.mockResolvedValue([target]);
    const wrapper = mountPanel();
    await flushPromises();

    await wrapper.find('[data-testid="annotation-item-21"]').trigger("click");
    expect(noteUi.jump).not.toBeNull();
    expect(noteUi.jump?.note.id).toBe(21);
    expect(noteUi.jump?.nonce).toBe(1);

    // 再点另一条：nonce 递增（阅读器认增量）。
    requestNoteJump(note({ id: 22, page: 3 }));
    await wrapper.find('[data-testid="annotation-item-21"]').trigger("click");
    expect(noteUi.jump?.note.id).toBe(21);
    expect(noteUi.jump?.nonce).toBe(3);
  });

  it("「新增备注」经 noteUi 信号请求阅读器进入放置模式", async () => {
    mocks.listNotes.mockResolvedValue([]);
    const wrapper = mountPanel();
    await flushPromises();

    await wrapper.find('[data-testid="notes-add"]').trigger("click");
    expect(noteUi.placeNonce).toBe(1);
    await wrapper.find('[data-testid="notes-add"]').trigger("click");
    expect(noteUi.placeNonce).toBe(2);
  });

  it("换一篇文献重新读它的备注；工具箱清空后（store 被清）列表跟着空", async () => {
    mocks.listNotes.mockResolvedValueOnce([note({ id: 11 })]);
    const wrapper = mountPanel({ paper: paper(7) });
    await flushPromises();
    expect(wrapper.find('[data-testid="annotation-item-11"]').exists()).toBe(true);

    await wrapper.setProps({ paper: paper(8) });
    await flushPromises();
    expect(mocks.listNotes).toHaveBeenLastCalledWith(8);
    expect(wrapper.find('[data-testid="annotation-item-11"]').exists()).toBe(false);

    noteStore.byPaper[8] = [];
    await flushPromises();
    expect(wrapper.find('[data-testid="notes-empty"]').exists()).toBe(true);
  });
});

describe("NotesPanel 清空备注（R5/C4：从工具箱标签条收进面板顶行，owner 意见 13）", () => {
  it("顶行有一枚垃圾桶钮：没有备注时点不了；点它先弹确认，写明几条、哪篇", async () => {
    const wrapper = mountPanel();
    await flushPromises();
    expect(wrapper.find('[data-testid="notes-clear"]').attributes("disabled")).toBeDefined();

    mocks.listNotes.mockResolvedValue([note({ id: 11 }), note({ id: 12, page: 2 })]);
    const withNotes = mountPanel();
    await flushPromises();
    expect(withNotes.find('[data-testid="notes-clear"]').attributes("disabled")).toBeUndefined();

    await withNotes.find('[data-testid="notes-clear"]').trigger("click");
    expect(withNotes.find('[data-testid="confirm-dialog"]').text()).toContain("2 条备注");
    expect(withNotes.find('[data-testid="confirm-dialog"]').text()).toContain(
      "Attention Is All You Need",
    );
  });

  it("确认后逐条删除；取消则一条都不动", async () => {
    mocks.listNotes.mockResolvedValue([note({ id: 11 }), note({ id: 12, page: 2 })]);
    const wrapper = mountPanel();
    await flushPromises();

    await wrapper.find('[data-testid="notes-clear"]').trigger("click");
    await wrapper.find('[data-testid="confirm-cancel"]').trigger("click");
    expect(mocks.deleteNote).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="annotation-item-11"]').exists()).toBe(true);

    await wrapper.find('[data-testid="notes-clear"]').trigger("click");
    await wrapper.find('[data-testid="confirm-ok"]').trigger("click");
    await flushPromises();
    expect(mocks.deleteNote).toHaveBeenCalledTimes(2);
    expect(mocks.deleteNote).toHaveBeenCalledWith(11);
    expect(mocks.deleteNote).toHaveBeenCalledWith(12);
    expect(noteStore.byPaper[7]).toEqual([]);
    expect(wrapper.find('[data-testid="notes-empty"]').exists()).toBe(true);
  });

  it("没打开文献时没有清空钮可点（只有占位提示）", async () => {
    const wrapper = mountPanel({ paper: null });
    await flushPromises();
    expect(wrapper.find('[data-testid="notes-clear"]').exists()).toBe(false);
  });
});

// noteUi 的信号语义是面板与阅读器的契约，这里补两条 store 级断言钉住增量行为。
describe("noteUi 信号（R1/T3 契约）", () => {
  it("requestPlaceNote 让 placeNonce 递增", () => {
    const before = noteUi.placeNonce;
    requestPlaceNote();
    expect(noteUi.placeNonce).toBe(before + 1);
  });

  it("requestNoteJump 带上备注与递增的 nonce；notesOf 仍按文献读", () => {
    noteStore.byPaper[7] = [note({ id: 31 })];
    expect(notesOf(7)).toHaveLength(1);
    const before = noteUi.jump?.nonce ?? 0;
    requestNoteJump(note({ id: 31 }));
    expect(noteUi.jump?.note.id).toBe(31);
    expect(noteUi.jump?.nonce).toBe(before + 1);
  });
});

describe("NotesPanel 三期 R4/T5：徽标与选中态", () => {
  it("文字备注的徽标是「P4」；位置备注是「P4 · ⌖位置」（带准星图标）；时间到分钟", async () => {
    // 面板挂出来会读一遍后端（覆盖缓存）：备注要从假后端给。
    mocks.listNotes.mockResolvedValue([
      note({ id: 1, page: 4, anchorType: "text", textStart: 3, textEnd: 15 }),
      note({ id: 2, page: 5, anchorType: "position" }),
    ]);
    const wrapper = mountPanel();
    await flushPromises();

    const text = wrapper.find('[data-testid="annotation-item-1"]');
    const pin = wrapper.find('[data-testid="annotation-item-2"]');
    expect(text.find(".note-badge").text()).toBe("P4");
    expect(text.find('[data-testid="note-badge-position"]').exists()).toBe(false);
    expect(text.attributes("data-anchor-type")).toBe("text");
    expect(pin.find('[data-testid="note-badge-position"]').exists()).toBe(true);
    expect(pin.find(".note-badge").text()).toContain("P5 · ");
    expect(pin.find(".note-badge").text()).toContain("位置");
    expect(pin.find(".note-badge svg").exists()).toBe(true);
    // 时间 "YYYY-MM-DD HH:MM"（库里是 UTC，显示成本地时间）。
    expect(text.find(".note-time").text()).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  it("颜色圆点（v0.4.3/B）：带色的备注有（预设色内联色值、旧四色走 hl-* 类）；无色的没有", async () => {
    mocks.listNotes.mockResolvedValue([
      note({ id: 31, color: "#6fd3c2", content: "预设色的" }),
      note({ id: 32, color: "#90caf9", content: "旧四色的" }),
      note({ id: 33, color: "", content: "无色的" }),
    ]);
    const wrapper = mountPanel();
    await flushPromises();

    const preset = wrapper.find(
      '[data-testid="annotation-item-31"] [data-testid="note-color-dot-#6fd3c2"]',
    );
    expect(preset.classes()).toContain("has-color");
    // jsdom 把色值序列化成 rgb()。
    expect(preset.attributes("style")).toContain("background: rgb(111, 211, 194)");
    expect(
      wrapper
        .find('[data-testid="annotation-item-32"] [data-testid="note-color-dot-#90caf9"]')
        .classes(),
    ).toContain("hl-blue");
    expect(
      wrapper.find('[data-testid="annotation-item-33"] [data-testid^="note-color-dot"]').exists(),
    ).toBe(false);
  });

  it("点一条：它亮着；阅读器里点了角标 / 图钉（noteUi.focus）：那一条亮着并滚到看得见的地方", async () => {
    mocks.listNotes.mockResolvedValue([note({ id: 1, page: 4 }), note({ id: 2, page: 5 })]);
    const scrolled: Element[] = [];
    (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView = function (
      this: Element,
      options?: unknown,
    ) {
      scrolled.push(this);
      void options;
    };
    try {
      const wrapper = mountPanel();
      await flushPromises();
      const item = (id: number) => wrapper.find(`[data-testid="annotation-item-${id}"]`);
      expect(item(1).classes()).not.toContain("is-active");

      await item(1).trigger("click");
      expect(item(1).classes()).toContain("is-active");
      expect(noteUi.jump?.note.id).toBe(1);

      requestNoteFocus(2);
      await flushPromises();
      expect(item(1).classes()).not.toContain("is-active");
      expect(item(2).classes()).toContain("is-active");
      expect(scrolled).toEqual([item(2).element]);

      // 不是这篇文献的备注：不动。
      requestNoteFocus(99);
      await flushPromises();
      expect(item(2).classes()).toContain("is-active");
      expect(scrolled).toHaveLength(1);
    } finally {
      delete (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });
});

describe("NotesPanel 五期 P5B2/D1：来源标签、搜索、筛选（owner 反馈 4）", () => {
  /**
   * 三条备注，照后端的顺序给（页升序）：12 = 第 1 页、译文侧（文字锚，11:00）；
   * 13 = 第 2 页、原文侧（12:00）；11 = 第 3 页、原文侧（10:00）。
   * 默认的「按页码」就是沿用这个顺序。
   */
  function seedThree() {
    mocks.listNotes.mockResolvedValue([
      note({
        id: 12,
        page: 1,
        anchorType: "text",
        textStart: 3,
        textEnd: 15,
        textQuote: "scaled dot-product attention",
        content: "这一段要回头看",
        side: "translated",
        createdAt: "2026-12-25 11:00:00",
      }),
      note({
        id: 13,
        page: 2,
        content: "第二页的备注",
        textQuote: "",
        createdAt: "2026-12-25 12:00:00",
      }),
      note({
        id: 11,
        page: 3,
        content: "第三页：Softmax 的作用",
        textQuote: "",
        createdAt: "2026-12-25 10:00:00",
      }),
    ]);
  }

  const ids = (wrapper: ReturnType<typeof mountPanel>) =>
    wrapper.findAll('[data-testid^="annotation-item-"]').map((el) => el.attributes("data-testid"));

  it("徽标旁有来源小标签：译文侧加的是实底的「译文」，原文侧是描边的「原文」", async () => {
    seedThree();
    const wrapper = mountPanel();
    await flushPromises();

    const translated = wrapper.find('[data-testid="annotation-item-12"]');
    const original = wrapper.find('[data-testid="annotation-item-13"]');
    expect(translated.find('[data-testid="note-side-translated"]').text()).toBe("译文");
    expect(translated.find('[data-testid="note-side-translated"]').classes()).toContain(
      "is-translated",
    );
    expect(translated.attributes("data-side")).toBe("translated");
    expect(original.find('[data-testid="note-side-original"]').text()).toBe("原文");
    expect(original.find('[data-testid="note-side-original"]').classes()).toContain("is-original");
    expect(original.attributes("data-side")).toBe("original");
    // 每条备注恰好一枚来源标签（两条原文、一条译文）；徽标照旧在。
    expect(wrapper.findAll('[data-testid="note-side-original"]')).toHaveLength(2);
    expect(wrapper.findAll('[data-testid="note-side-translated"]')).toHaveLength(1);
    expect(translated.find(".note-badge").text()).toBe("P1");
  });

  it("存量备注（库里一律按原文）显示「原文」；来源值缺了或不认识的也按原文，不会被滤没", async () => {
    mocks.listNotes.mockResolvedValue([
      note({ id: 11, side: "original" }),
      // 老缓存 / 手改过的库：来源字段缺了，或不是两档之一。
      note({ id: 12, side: undefined as unknown as "original" }),
      note({ id: 13, side: "weird" as unknown as "original" }),
    ]);
    const wrapper = mountPanel();
    await flushPromises();
    expect(wrapper.findAll('[data-testid="note-side-original"]')).toHaveLength(3);
    expect(wrapper.findAll('[data-testid="note-side-translated"]')).toHaveLength(0);
    await wrapper.find('[data-testid="notes-side-original"]').trigger("click");
    expect(ids(wrapper)).toEqual([
      "annotation-item-11",
      "annotation-item-12",
      "annotation-item-13",
    ]);
  });

  it("搜索：对正文与引文做大小写不敏感的包含过滤；命中留下、无命中给提示；清空恢复", async () => {
    seedThree();
    const wrapper = mountPanel();
    await flushPromises();
    const search = wrapper.find('[data-testid="notes-search"]');
    expect(search.exists()).toBe(true);
    expect(search.attributes("type")).toBe("search");
    // 没在筛：没有匹配计数那一行。
    expect(wrapper.find('[data-testid="notes-match-count"]').exists()).toBe(false);

    // 命中正文（大小写不敏感）：只有第 3 页那条。
    await search.setValue("softmax");
    expect(ids(wrapper)).toEqual(["annotation-item-11"]);
    expect(wrapper.find('[data-testid="notes-match-count"]').text()).toBe("匹配 1 条 · 共 3 条");

    // 命中引文：译文侧那条文字锚的引文里有 attention（大小写不敏感）。
    await search.setValue("ATTENTION");
    expect(ids(wrapper)).toEqual(["annotation-item-12"]);

    // 无命中：列表收起，说明没有匹配的；计数写明 0 / 3。
    await search.setValue("  没写过的词  ");
    expect(wrapper.find('[data-testid="notes-list"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="notes-no-match"]').text()).toContain("没有匹配");
    expect(wrapper.find('[data-testid="notes-match-count"]').text()).toBe("匹配 0 条 · 共 3 条");
    // 不是「还没有备注」的那种空。
    expect(wrapper.find('[data-testid="notes-empty"]').exists()).toBe(false);

    // 清空搜索词（只剩空白也算清空）：三条都回来。
    await search.setValue("   ");
    expect(ids(wrapper)).toEqual([
      "annotation-item-12",
      "annotation-item-13",
      "annotation-item-11",
    ]);
    expect(wrapper.find('[data-testid="notes-no-match"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="notes-match-count"]').exists()).toBe(false);
  });

  it("筛选：全部 / 原文 / 译文；和搜索可以叠加", async () => {
    seedThree();
    const wrapper = mountPanel();
    await flushPromises();
    const pressed = (testid: string) =>
      wrapper.find(`[data-testid="${testid}"]`).attributes("aria-pressed");

    // 默认「全部」：三条都在。
    expect(pressed("notes-side-all")).toBe("true");
    expect(ids(wrapper)).toEqual([
      "annotation-item-12",
      "annotation-item-13",
      "annotation-item-11",
    ]);

    await wrapper.find('[data-testid="notes-side-translated"]').trigger("click");
    expect(pressed("notes-side-translated")).toBe("true");
    expect(pressed("notes-side-all")).toBe("false");
    expect(ids(wrapper)).toEqual(["annotation-item-12"]);

    await wrapper.find('[data-testid="notes-side-original"]').trigger("click");
    expect(ids(wrapper)).toEqual(["annotation-item-13", "annotation-item-11"]);
    expect(wrapper.find('[data-testid="notes-match-count"]').text()).toBe("匹配 2 条 · 共 3 条");

    // 叠加搜索：原文侧里正文含「第二页」的那条。
    await wrapper.find('[data-testid="notes-search"]').setValue("第二页");
    expect(ids(wrapper)).toEqual(["annotation-item-13"]);

    // 筛选回到「全部」：搜索词还在，还是那一条。
    await wrapper.find('[data-testid="notes-side-all"]').trigger("click");
    expect(ids(wrapper)).toEqual(["annotation-item-13"]);
  });

  it("默认排序仍是按页码；筛过之后照样按页码；「按时间」入口一直看得见", async () => {
    seedThree();
    const wrapper = mountPanel();
    await flushPromises();

    // 入口可见：两行控件各带一个说明标签，排序那行是圆角分段按钮「按页码」「按时间」。
    expect(wrapper.findAll(".notes-control-label").map((el) => el.text())).toEqual([
      "来源",
      "排序",
    ]);
    const time = wrapper.find('[data-testid="notes-sort-time"]');
    expect(time.text()).toBe("按时间");
    expect(time.isVisible()).toBe(true);
    expect(time.attributes("aria-pressed")).toBe("false");
    expect(wrapper.find('[data-testid="notes-sort-page"]').text()).toBe("按页码");

    // 默认按页码：沿用后端的页序（第 1、2、3 页）。
    expect(wrapper.find('[data-testid="notes-sort-page"]').classes()).toContain("is-active");
    expect(ids(wrapper)).toEqual([
      "annotation-item-12",
      "annotation-item-13",
      "annotation-item-11",
    ]);

    // 按时间：新的在前（13 是 12:00，12 是 11:00，11 是 10:00）。
    await time.trigger("click");
    expect(time.classes()).toContain("is-active");
    expect(time.attributes("aria-pressed")).toBe("true");
    expect(ids(wrapper)).toEqual([
      "annotation-item-13",
      "annotation-item-12",
      "annotation-item-11",
    ]);

    // 切回页码再筛原文侧：仍是页序（第 2 页、第 3 页）；叠加搜索也不改顺序。
    await wrapper.find('[data-testid="notes-sort-page"]').trigger("click");
    await wrapper.find('[data-testid="notes-side-original"]').trigger("click");
    expect(ids(wrapper)).toEqual(["annotation-item-13", "annotation-item-11"]);
    await wrapper.find('[data-testid="notes-search"]').setValue("页");
    expect(ids(wrapper)).toEqual(["annotation-item-13", "annotation-item-11"]);
  });
});
