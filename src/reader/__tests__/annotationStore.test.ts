import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NoteRecord } from "../../api/annotations";

const mocks = vi.hoisted(() => ({
  listNotes: vi.fn(),
  createNote: vi.fn(),
  updateNote: vi.fn(),
  deleteNote: vi.fn(),
}));

vi.mock("../../api/annotations", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/annotations")>();
  return { ...actual, ...mocks };
});

/** store 是模块级单例：每个用例前取一份干净的实例。 */
async function freshStore() {
  vi.resetModules();
  return import("../annotationStore");
}

const record = (overrides: Partial<NoteRecord> = {}): NoteRecord => ({
  id: 1,
  paperId: 7,
  page: 1,
  anchorType: "position",
  posX: 0.25,
  posY: 0.1,
  color: "#ffd54a",
  content: "",
  textStart: null,
  textEnd: null,
  textQuote: "",
  side: "original",
  createdAt: "2026-12-25 08:00:00",
  ...overrides,
});

const created = (page: number, overrides: Partial<NoteRecord> = {}): NoteRecord =>
  record({ page, id: page * 10, ...overrides });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listNotes.mockResolvedValue([]);
  mocks.createNote.mockImplementation(async (_paperId: number, input: { page: number }) =>
    record({ page: input.page, id: 100 + input.page }),
  );
  mocks.updateNote.mockImplementation(async (id: number, input: Partial<NoteRecord>) =>
    record({ id, ...input }),
  );
  mocks.deleteNote.mockResolvedValue(undefined);
});

describe("loadNotes / notesOf", () => {
  it("读出后按后端给的顺序缓存；加载过一次的文献再读会覆盖", async () => {
    const store = await freshStore();
    mocks.listNotes.mockResolvedValue([created(2), created(1)]);

    await store.loadNotes(7);
    expect(store.notesOf(7).map((note) => note.page)).toEqual([2, 1]);
    expect(store.noteStore.loading[7]).toBe(false);

    mocks.listNotes.mockResolvedValue([created(1)]);
    await store.loadNotes(7);
    expect(store.notesOf(7)).toHaveLength(1);
    expect(store.notesOf(9)).toEqual([]);
  });

  it("读不出来时给出原因，不炸", async () => {
    const store = await freshStore();
    mocks.listNotes.mockRejectedValue(new Error("no ipc"));
    await store.loadNotes(7);
    expect(store.noteStore.error).toContain("读取备注失败");
    expect(store.notesOf(7)).toEqual([]);
  });
});

describe("createNoteAt：插入后保持（页, 创建顺序）有序", () => {
  it("新备注插到列表正确位置并返回；后端拒绝时置错误并抛出", async () => {
    const store = await freshStore();
    mocks.listNotes.mockResolvedValue([created(1), created(3)]);
    await store.loadNotes(7);

    const note = await store.createNoteAt(7, 2, 0.5, 0.4);
    expect(note.page).toBe(2);
    const pages = store.notesOf(7).map((note) => note.page);
    expect(pages).toEqual([1, 2, 3]);

    mocks.createNote.mockRejectedValue(new Error("不支持的颜色"));
    await expect(store.createNoteAt(7, 4, 0.1, 0.1)).rejects.toThrow("不支持的颜色");
    expect(store.noteStore.error).toContain("添加备注失败");
    expect(store.notesOf(7)).toHaveLength(3);
  });

  it("写好的正文和颜色一起存库（M7 F4：读者先在草稿里写，保存时才建这一条）", async () => {
    const store = await freshStore();
    const saved = record({
      id: 103,
      page: 3,
      posX: 0.5,
      posY: 0.4,
      color: "#90caf9",
      content: "这里要回头再看",
    });
    mocks.createNote.mockResolvedValueOnce(saved);
    const note = await store.createNoteAt(7, 3, 0.5, 0.4, "这里要回头再看", "#90caf9");
    expect(mocks.createNote).toHaveBeenCalledWith(7, {
      page: 3,
      posX: 0.5,
      posY: 0.4,
      color: "#90caf9",
      content: "这里要回头再看",
    });
    expect(note).toEqual(saved);
    expect(store.notesOf(7)[0]?.content).toBe("这里要回头再看");
  });
});

describe("编辑 / 拖动 / 删除", () => {
  it("saveNoteContent、setNoteColor、moveNote 用后端返回的记录替换本地", async () => {
    const store = await freshStore();
    mocks.listNotes.mockResolvedValue([record({ id: 5, content: "旧" })]);
    await store.loadNotes(7);

    mocks.updateNote.mockResolvedValue(
      record({ id: 5, content: "新", posX: 0.9, color: "#90caf9" }),
    );
    await store.saveNoteContent(5, "新");
    let note = store.notesOf(7)[0];
    expect(note.content).toBe("新");
    expect(note.posX).toBe(0.9);
    expect(note.color).toBe("#90caf9");

    mocks.updateNote.mockResolvedValue(record({ id: 5, posX: 0.1, posY: 0.2, content: "新" }));
    await store.moveNote(5, 0.1, 0.2);
    note = store.notesOf(7)[0];
    expect([note.posX, note.posY]).toEqual([0.1, 0.2]);
    expect(note.content).toBe("新");
  });

  it("编辑不存在的备注与后端失败都不动缓存，只记原因", async () => {
    const store = await freshStore();
    mocks.listNotes.mockResolvedValue([record({ id: 5, content: "在" })]);
    await store.loadNotes(7);

    await store.saveNoteContent(999, "不在");
    expect(store.notesOf(7)[0].content).toBe("在");
    expect(store.noteStore.error).toBe("");

    mocks.updateNote.mockRejectedValue(new Error("no ipc"));
    await store.saveNoteContent(5, "改");
    expect(store.notesOf(7)[0].content).toBe("在");
    expect(store.noteStore.error).toContain("保存备注失败");
  });

  it("removeNote 删掉本地缓存；重复删同一个 id 不抛错", async () => {
    const store = await freshStore();
    mocks.listNotes.mockResolvedValue([record({ id: 5 }), record({ id: 6 })]);
    await store.loadNotes(7);

    await store.removeNote(5);
    expect(store.notesOf(7).map((note) => note.id)).toEqual([6]);

    await store.removeNote(5);
    expect(store.notesOf(7)).toHaveLength(1);
    expect(store.noteStore.error).toBe("");
  });

  it("出错后，下一次成功的操作把错误清掉", async () => {
    const store = await freshStore();
    mocks.listNotes.mockResolvedValue([record({ id: 5 })]);
    await store.loadNotes(7);

    mocks.updateNote.mockRejectedValueOnce(new Error("no ipc"));
    await store.saveNoteContent(5, "改");
    expect(store.noteStore.error).toContain("保存备注失败");

    await store.saveNoteContent(5, "改");
    expect(store.noteStore.error).toBe("");
  });

  it("clearNotesOf 逐条删除整篇备注（R1/T2 工具箱「清空」在备注标签下的动作）", async () => {
    const store = await freshStore();
    mocks.listNotes.mockResolvedValue([record({ id: 5 }), record({ id: 6 })]);
    await store.loadNotes(7);

    await store.clearNotesOf(7);
    expect(mocks.deleteNote).toHaveBeenCalledTimes(2);
    expect(mocks.deleteNote).toHaveBeenCalledWith(5);
    expect(mocks.deleteNote).toHaveBeenCalledWith(6);
    expect(store.notesOf(7)).toEqual([]);
    expect(store.noteStore.error).toBe("");
  });

  it("noteSnippet：取第一条非空行，超 40 字截断，空备注给占位", async () => {
    const store = await freshStore();
    expect(store.noteSnippet(record({ content: "" }))).toBe("（空备注）");
    expect(store.noteSnippet(record({ content: "  \n  缩进的一行" }))).toBe("缩进的一行");
    const long = store.noteSnippet(record({ content: "字".repeat(41) }));
    expect(long).toHaveLength(41);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("三期 R4/T5：文字锚备注、无色默认、定位信号", () => {
  it("createTextNote：偏移与引文一起写进去、不带位置；按（页, 创建顺序）插进缓存", async () => {
    const store = await freshStore();
    mocks.createNote.mockImplementation(async (paperId: number, input: Partial<NoteRecord>) =>
      record({ id: 300, paperId, ...input, anchorType: "text", posX: 0, posY: 0, color: "" }),
    );
    mocks.listNotes.mockResolvedValue([created(1, { id: 10 }), created(3, { id: 30 })]);
    await store.loadNotes(7);

    const saved = await store.createTextNote(7, {
      page: 2,
      textStart: 3,
      textEnd: 15,
      textQuote: "apply R-GCNs",
      content: "两个任务的定义",
    });
    expect(mocks.createNote).toHaveBeenCalledWith(7, {
      page: 2,
      textStart: 3,
      textEnd: 15,
      textQuote: "apply R-GCNs",
      content: "两个任务的定义",
    });
    expect(saved.anchorType).toBe("text");
    expect(store.notesOf(7).map((note) => note.id)).toEqual([10, 300, 30]);
    expect(store.isTextNote(saved)).toBe(true);
    expect(store.isTextNote(created(1))).toBe(false);
    expect(store.noteStore.error).toBe("");
  });

  it("createTextNote 存不进去：给出原因、不动缓存，并把错抛给调用方（浮层留着）", async () => {
    const store = await freshStore();
    mocks.createNote.mockRejectedValue(new Error("database is locked"));
    await expect(
      store.createTextNote(7, {
        page: 2,
        textStart: 0,
        textEnd: 5,
        textQuote: "We ap",
        content: "x",
      }),
    ).rejects.toThrow("database is locked");
    expect(store.noteStore.error).toContain("添加备注失败");
    expect(store.notesOf(7)).toEqual([]);
  });

  it("新备注默认无色（R4/T5 起输入浮层没有色板）", async () => {
    const store = await freshStore();
    await store.createNoteAt(7, 2, 0.5, 0.5, "内容");
    expect(mocks.createNote).toHaveBeenCalledWith(7, {
      page: 2,
      posX: 0.5,
      posY: 0.5,
      color: "",
      content: "内容",
    });
    expect(store.NO_NOTE_COLOR).toBe("");
  });

  it("saveNoteContent 返回存没存进去（没存进去时输入浮层留着写好的字）", async () => {
    const store = await freshStore();
    mocks.listNotes.mockResolvedValue([record({ id: 5 })]);
    await store.loadNotes(7);
    mocks.updateNote.mockRejectedValueOnce(new Error("no ipc"));
    expect(await store.saveNoteContent(5, "改")).toBe(false);
    expect(await store.saveNoteContent(5, "改")).toBe(true);
    expect(store.notesOf(7)[0]?.content).toBe("改");
    // 备注已经不在了（被删）：什么都不发。
    expect(await store.saveNoteContent(99, "改")).toBe(false);
    expect(mocks.updateNote).toHaveBeenCalledTimes(2);
  });

  it("saveNoteContent 带色（B3）：给了 color 就随正文一起写库；不给只改正文", async () => {
    const store = await freshStore();
    mocks.listNotes.mockResolvedValue([record({ id: 6 })]);
    await store.loadNotes(7);
    expect(await store.saveNoteContent(6, "改", "#6fd3c2")).toBe(true);
    expect(mocks.updateNote).toHaveBeenLastCalledWith(6, { content: "改", color: "#6fd3c2" });
    expect(await store.saveNoteContent(6, "再改")).toBe(true);
    // 不给 color 就不发 color 键（后端 update 对没给的字段保持原值，见 Rust 端测试）。
    expect(mocks.updateNote).toHaveBeenLastCalledWith(6, { content: "再改" });
  });

  it("noteColorClass：旧备注的四种颜色 → 图钉的底色类；无色 / 不认识的颜色 → 空串", async () => {
    const store = await freshStore();
    expect(store.noteColorClass("#ffd54a")).toBe("hl-yellow");
    expect(store.noteColorClass("#a5d6a7")).toBe("hl-green");
    expect(store.noteColorClass("#90caf9")).toBe("hl-blue");
    expect(store.noteColorClass("#f8bbd0")).toBe("hl-pink");
    expect(store.noteColorClass("")).toBe("");
    expect(store.noteColorClass("#ff00ff")).toBe("");
  });

  it("noteMarker：v0.4.3 的六个预设色 → has-color + 内联色值；旧四色沿用 hl-*；无色 / 不认识 → 空类", async () => {
    const store = await freshStore();
    for (const preset of store.NOTE_PRESETS) {
      const marker = store.noteMarker(preset.value);
      expect(marker.class).toBe("has-color");
      expect(marker.style).toEqual({ background: preset.value });
    }
    // 旧四色不走内联：沿用 hl-* 类，旧渲染一字不动。
    expect(store.noteMarker("#ffd54a")).toEqual({ class: "hl-yellow" });
    expect(store.noteMarker("#f8bbd0")).toEqual({ class: "hl-pink" });
    expect(store.noteMarker("")).toEqual({ class: "" });
    expect(store.noteMarker("#ff00ff")).toEqual({ class: "" });
  });

  it("requestNoteFocus：认增量（阅读器点了角标 → 备注面板里那一条亮着）", async () => {
    const store = await freshStore();
    expect(store.noteUi.focus).toBeNull();
    store.requestNoteFocus(41);
    store.requestNoteFocus(41);
    expect(store.noteUi.focus).toEqual({ noteId: 41, nonce: 2 });
  });
});
