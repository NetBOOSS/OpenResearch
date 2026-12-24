import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type TextItem,
  pickTitleFromTextItems,
  refinePaperTitle,
  shouldRefine,
} from "../title-refine";
import type { PaperRecord } from "../../api/library";

const mocks = vi.hoisted(() => ({
  readPaper: vi.fn(),
  updatePaper: vi.fn(),
  loadPdf: vi.fn(),
  invoke: vi.fn(),
}));

vi.mock("../../api/library", () => ({
  readPaper: mocks.readPaper,
  updatePaper: mocks.updatePaper,
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}));

vi.mock("../pdfjs", () => ({
  loadPdf: mocks.loadPdf,
}));

/** 造一个文本项：字号 size，位置 (x, y)。 */
function item(str: string, size: number, x: number, y: number): TextItem {
  return { str, transform: [size, 0, 0, size, x, y] };
}

describe("pickTitleFromTextItems（字号线索）", () => {
  it("合并最大字号的跨行标题（M2 截断场景）", () => {
    const items = [
      item("A Benchmark and Comprehensive Survey on Knowledge", 18, 50, 700),
      item("Graph Entity Alignment via Representation Learning", 18, 60, 660),
      item("Weidong Hu et al.", 10, 80, 620),
      item("Abstract. Knowledge graph entity alignment...", 10, 50, 580),
      item("has attracted increasing attention", 10, 50, 560),
    ];
    expect(pickTitleFromTextItems(items)).toBe(
      "A Benchmark and Comprehensive Survey on Knowledge Graph Entity Alignment via Representation Learning",
    );
  });

  it("同一行内按 x 坐标排序拼接", () => {
    const items = [
      item("World", 20, 120, 700),
      item("Hello ", 20, 50, 700),
      item("body text here", 10, 50, 600),
    ];
    expect(pickTitleFromTextItems(items)).toBe("Hello World");
  });

  it("无显著字号差异时返回 null（不过拟合）", () => {
    const items = [
      item("just body text everywhere", 10, 50, 700),
      item("more body text", 10.5, 50, 660),
      item("even more", 9.8, 50, 620),
    ];
    expect(pickTitleFromTextItems(items)).toBeNull();
  });

  it("标题行数过多（>3）或过短时返回 null", () => {
    const manyLines = Array.from({ length: 5 }, (_, i) => item(`Line ${i}`, 18, 50, 700 - i * 40));
    const body = [item("body", 10, 50, 100)];
    expect(pickTitleFromTextItems([...manyLines, ...body])).toBeNull();

    const tooShort = [item("Ab", 18, 50, 700), item("body text", 10, 50, 600)];
    expect(pickTitleFromTextItems(tooShort)).toBeNull();
  });
});

describe("shouldRefine（保守替换策略）", () => {
  it("空标题或截断前缀允许替换；不同标题不替换", () => {
    const full = "A Survey of Knowledge Graph Construction";
    expect(shouldRefine("", full)).toBe(true);
    expect(shouldRefine("A Survey of Knowledge", full)).toBe(true);
    expect(shouldRefine("Totally Different Title", full)).toBe(false);
    expect(shouldRefine(full, full)).toBe(false);
  });
});

describe("refinePaperTitle（集成链路）", () => {
  const paper: PaperRecord = {
    id: 7,
    collectionId: null,
    title: "A Benchmark and Comprehensive Survey on Knowledge",
    authors: "Weidong Hu",
    year: 2021,
    journal: "",
    remarks: "keep me",
    filePath: "papers/a.pdf",
    currentPage: 1,
    totalPages: 20,
    progressPercent: 5,
    createdAt: "2026-12-24 12:00:00",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.invoke.mockResolvedValue(null); // 开关默认开
    mocks.readPaper.mockResolvedValue(new ArrayBuffer(8));
  });

  it("修正截断标题且回写保留其他字段", async () => {
    mocks.loadPdf.mockResolvedValue({
      doc: {
        getPage: () =>
          Promise.resolve({
            getTextContent: () =>
              Promise.resolve({
                items: [
                  item("A Benchmark and Comprehensive Survey on Knowledge", 18, 50, 700),
                  item("Graph Entity Alignment via Representation Learning", 18, 60, 660),
                  item("body", 10, 50, 600),
                ],
              }),
          }),
      },
      destroy: () => Promise.resolve(),
    });

    const changed = await refinePaperTitle(paper);
    expect(changed).toBe(true);
    expect(mocks.updatePaper).toHaveBeenCalledWith(7, {
      title:
        "A Benchmark and Comprehensive Survey on Knowledge Graph Entity Alignment via Representation Learning",
      authors: "Weidong Hu",
      year: 2021,
      journal: "",
      remarks: "keep me",
    });
  });

  it("开关关闭时不做任何事", async () => {
    mocks.invoke.mockResolvedValue("off");
    const changed = await refinePaperTitle(paper);
    expect(changed).toBe(false);
    expect(mocks.readPaper).not.toHaveBeenCalled();
    expect(mocks.updatePaper).not.toHaveBeenCalled();
  });

  it("加载失败静默返回 false", async () => {
    mocks.loadPdf.mockRejectedValue(new Error("bad pdf"));
    expect(await refinePaperTitle(paper)).toBe(false);
    expect(mocks.updatePaper).not.toHaveBeenCalled();
  });
});
