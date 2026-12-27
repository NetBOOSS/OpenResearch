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
