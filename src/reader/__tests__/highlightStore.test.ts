import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HighlightRecord } from "../../api/highlights";

const mocks = vi.hoisted(() => ({
  listHighlights: vi.fn(),
  createHighlight: vi.fn(),
  setHighlightColor: vi.fn(),
  deleteHighlight: vi.fn(),
}));

vi.mock("../../api/highlights", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/highlights")>();
  return { ...actual, ...mocks };
});

/** store 是模块级单例：每个用例前取一份干净的实例。 */
async function freshStore() {
  vi.resetModules();
  return import("../highlightStore");
}

const mark = (overrides: Partial<HighlightRecord> = {}): HighlightRecord => ({
  id: 1,
  paperId: 7,
  page: 1,
  color: "yellow",
  textStart: 0,
  textEnd: 10,
  textQuote: "",
  createdAt: "",
  updatedAt: "",
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listHighlights.mockResolvedValue([]);
  mocks.createHighlight.mockImplementation(async (paperId: number, input) =>
    mark({ id: 500, paperId, ...input }),
  );
  mocks.setHighlightColor.mockImplementation(async (id: number, color) => mark({ id, color }));
  mocks.deleteHighlight.mockResolvedValue(undefined);
});

describe("highlightStore：读", () => {
  it("读出后按后端给的顺序缓存；没加载过的文献是空数组", async () => {
    const store = await freshStore();
    mocks.listHighlights.mockResolvedValue([mark({ id: 2 }), mark({ id: 1 })]);
    await store.loadHighlights(7);
    expect(store.highlightsOf(7).map((item) => item.id)).toEqual([2, 1]);
    expect(store.highlightStore.loading[7]).toBe(false);
    expect(store.highlightsOf(9)).toEqual([]);
  });

  it("读不出来时给出原因，不炸", async () => {
    const store = await freshStore();
    mocks.listHighlights.mockRejectedValue(new Error("no ipc"));
    await store.loadHighlights(7);
    expect(store.highlightStore.error).toContain("读取底色失败");
    expect(store.highlightStore.error).toContain("no ipc");
    expect(store.highlightsOf(7)).toEqual([]);
  });
});

describe("highlightStore：按范围找底色", () => {
  it("有交集的 / 完全盖住的；只在同一页里找", async () => {
    const store = await freshStore();
    store.highlightStore.byPaper[7] = [
      mark({ id: 1, page: 2, textStart: 0, textEnd: 10 }),
      mark({ id: 2, page: 2, textStart: 20, textEnd: 30 }),
      mark({ id: 3, page: 3, textStart: 5, textEnd: 40 }),
    ];
    // [5, 25)：压到 1 和 2；第 3 页的那条不算。
    expect(store.highlightsOverlapping(7, 2, 5, 25).map((item) => item.id)).toEqual([1, 2]);
    expect(store.highlightsOverlapping(7, 2, 10, 20).map((item) => item.id)).toEqual([]);
    expect(store.highlightsOverlapping(7, 2, 0, 30).map((item) => item.id)).toEqual([1, 2]);
    // 完全盖住 [2, 8) 的只有 1。
    expect(store.highlightCovering(7, 2, 2, 8)?.id).toBe(1);
    expect(store.highlightCovering(7, 2, 2, 15)).toBeNull();
    expect(store.highlightCovering(7, 2, 20, 30)?.id).toBe(2);
  });
});

describe("highlightStore：添加 / 换色 / 清除", () => {
  it("addHighlight：存库后按（页, 选区起点）插进缓存，之后按范围找得到", async () => {
    const store = await freshStore();
    store.highlightStore.byPaper[7] = [
      mark({ id: 1, page: 2, textStart: 20, textEnd: 30 }),
      mark({ id: 2, page: 3, textStart: 0, textEnd: 5 }),
    ];

    const saved = await store.addHighlight(7, 2, 3, 9, "green", "apply ");
    expect(mocks.createHighlight).toHaveBeenCalledWith(7, {
      page: 2,
      color: "green",
      textStart: 3,
      textEnd: 9,
      textQuote: "apply ",
    });
    expect(saved?.id).toBe(500);
    expect(store.highlightsOf(7).map((item) => item.id)).toEqual([500, 1, 2]);
    expect(store.highlightsOverlapping(7, 2, 8, 22).map((item) => item.id)).toEqual([500, 1]);
    expect(store.highlightStore.error).toBe("");
  });

  it("选区已经被一条底色完全盖住：只是给那条换色，不叠新的", async () => {
    const store = await freshStore();
    store.highlightStore.byPaper[7] = [mark({ id: 61, page: 2, textStart: 0, textEnd: 24 })];
    // 后端换色后把整条记录返回（范围不变）。
    mocks.setHighlightColor.mockImplementation(async (id: number, color) =>
      mark({ id, color, page: 2, textStart: 0, textEnd: 24 }),
    );

    const saved = await store.addHighlight(7, 2, 3, 9, "pink", "apply ");
    expect(mocks.createHighlight).not.toHaveBeenCalled();
    expect(mocks.setHighlightColor).toHaveBeenCalledWith(61, "pink");
    expect(saved).toMatchObject({ id: 61, color: "pink" });
    expect(store.highlightsOf(7)).toHaveLength(1);
    expect(store.highlightsOf(7)[0]).toMatchObject({ id: 61, color: "pink", textEnd: 24 });
  });

  it("空范围不建；存不进去时给出原因、不动缓存、返回 null", async () => {
    const store = await freshStore();
    expect(await store.addHighlight(7, 2, 5, 5, "blue", "")).toBeNull();
    expect(await store.addHighlight(7, 2, 9, 3, "blue", "")).toBeNull();
    expect(mocks.createHighlight).not.toHaveBeenCalled();

    mocks.createHighlight.mockRejectedValue(new Error("database is locked"));
    expect(await store.addHighlight(7, 2, 3, 9, "blue", "apply ")).toBeNull();
    expect(store.highlightStore.error).toContain("添加底色失败");
    expect(store.highlightStore.error).toContain("database is locked");
    expect(store.highlightsOf(7)).toEqual([]);
  });

  it("removeHighlight：删库后从缓存里拿掉；不存在的 id 什么都不发", async () => {
    const store = await freshStore();
    store.highlightStore.byPaper[7] = [mark({ id: 1 }), mark({ id: 2 })];

    await store.removeHighlight(1);
    expect(mocks.deleteHighlight).toHaveBeenCalledWith(1);
    expect(store.highlightsOf(7).map((item) => item.id)).toEqual([2]);

    await store.removeHighlight(99);
    expect(mocks.deleteHighlight).toHaveBeenCalledTimes(1);
  });

  it("removeHighlight 删不掉：给出原因，缓存里还留着", async () => {
    const store = await freshStore();
    store.highlightStore.byPaper[7] = [mark({ id: 1 })];
    mocks.deleteHighlight.mockRejectedValue(new Error("no ipc"));
    await store.removeHighlight(1);
    expect(store.highlightStore.error).toContain("清除底色失败");
    expect(store.highlightsOf(7)).toHaveLength(1);
  });
});
