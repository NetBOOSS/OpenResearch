import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 页文本缓存的隐藏补齐（二期 E0）：挑活、逐页抽取、按篇原子保存、暂停不打半篇。
 * pdf.js 与 api 都换成假的；itemsToText 用真的（纯函数，抽出来的文本就是它的输出）。
 */

const mocks = vi.hoisted(() => ({
  papersMissingPageTexts: vi.fn(),
  readPaper: vi.fn(),
  savePageTexts: vi.fn(),
  loadPdf: vi.fn(),
}));

vi.mock("../../api/library", () => ({
  papersMissingPageTexts: mocks.papersMissingPageTexts,
  readPaper: mocks.readPaper,
  savePageTexts: mocks.savePageTexts,
}));

vi.mock("../pdfjs", () => ({
  loadPdf: mocks.loadPdf,
}));

import { pageCache, pausePageTextBackfill, runPageTextBackfill } from "../backfill";
import type { PaperRecord } from "../../api/library";

function paper(id: number, title: string): PaperRecord {
  return {
    id,
    collectionId: null,
    title,
    authors: "",
    year: null,
    journal: "",
    remarks: "",
    filePath: `papers/p${id}.pdf`,
    currentPage: 1,
    totalPages: null,
    progressPercent: null,
    createdAt: "2026-12-26 08:00:00",
  };
}

/** 一页里的一行文字（pdf.js TextItem 的最小形态；基线 y=700、字号 10）。 */
function item(text: string): {
  str: string;
  transform: number[];
  width: number;
  height: number;
  hasEOL: boolean;
} {
  return { str: text, transform: [10, 0, 0, 10, 0, 700], width: 10, height: 10, hasEOL: true };
}

/** 假 pdf.js 文档：每页给一组文字片段。`onPage` 在开始抽某一页时被调（测试里用来暂停）。 */
function fakeDoc(pages: string[][], onPage?: (pageNumber: number) => void) {
  return {
    numPages: pages.length,
    async getPage(pageNumber: number) {
      onPage?.(pageNumber);
      return {
        async getTextContent() {
          return { items: pages[pageNumber - 1].map(item) };
        },
        getViewport() {
          return { viewBox: [0, 0, 612, 792] };
        },
        cleanup() {},
      };
    },
  };
}

function armedLoad(doc: unknown) {
  mocks.loadPdf.mockResolvedValue({ doc, destroy: () => Promise.resolve() });
}

/** 跑完补齐循环（fake timers 之下把页间隙都走完）。 */
async function drain(ms = 60_000): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  vi.clearAllMocks();
  pageCache.status = "idle";
  pageCache.filled = 0;
  pageCache.failed = 0;
  pageCache.remaining = 0;
  pageCache.currentTitle = "";
  pageCache.error = "";
  pageCache.pausedFlag = false;
  mocks.savePageTexts.mockResolvedValue({ written: 1, skipped: 0 });
});

describe("页文本缓存的隐藏补齐（E0）", () => {
  it("挑没缓存的文献，逐页抽文本并整篇保存；补完收口成 done", async () => {
    vi.useFakeTimers();
    mocks.papersMissingPageTexts
      .mockResolvedValueOnce([paper(3, "第三篇")])
      .mockResolvedValueOnce([]);
    mocks.readPaper.mockResolvedValue(new ArrayBuffer(8));
    armedLoad(
      fakeDoc([
        ["Hello ", "world"],
        ["second ", "page"],
      ]),
    );

    const running = runPageTextBackfill();
    await drain();
    await running;

    expect(mocks.readPaper).toHaveBeenCalledWith(3);
    const saved = mocks.savePageTexts.mock.calls[0];
    expect(saved?.[0]).toBe(3);
    expect(saved?.[1].map((page: { pageNo: number }) => page.pageNo)).toEqual([1, 2]);
    expect(saved?.[1][0].text).toContain("Hello");
    expect(saved?.[1][1].text).toContain("second");
    expect(pageCache.filled).toBe(1);
    expect(pageCache.status).toBe("done");
    expect(pageCache.remaining).toBe(0);
    expect(pageCache.currentTitle).toBe("");
    vi.useRealTimers();
  });

  it("暂停打在半篇里：那一篇不落库（下次还会被挑到），状态是已暂停", async () => {
    vi.useFakeTimers();
    mocks.papersMissingPageTexts.mockResolvedValue([paper(7, "暂停这一篇")]);
    mocks.readPaper.mockResolvedValue(new ArrayBuffer(8));
    armedLoad(
      fakeDoc([["first"], ["second"]], (pageNumber) => {
        if (pageNumber === 2) {
          pausePageTextBackfill();
        }
      }),
    );

    const running = runPageTextBackfill();
    await drain();
    await running;

    expect(mocks.savePageTexts).not.toHaveBeenCalled();
    expect(pageCache.status).toBe("paused");
    expect(pageCache.filled).toBe(0);
    // 挑活那一次看到的待补数还留着，界面能显示「还有没补的」。
    expect(pageCache.remaining).toBe(1);
    vi.useRealTimers();
  });

  it("一篇抽取失败计入 failed，不影响后面的文献", async () => {
    vi.useFakeTimers();
    mocks.papersMissingPageTexts
      .mockResolvedValueOnce([paper(1, "坏的一篇"), paper(2, "好的一篇")])
      .mockResolvedValueOnce([]);
    mocks.readPaper
      .mockRejectedValueOnce(new Error("读不了"))
      .mockResolvedValue(new ArrayBuffer(8));
    armedLoad(fakeDoc([["good"]]));

    const running = runPageTextBackfill();
    await drain();
    await running;

    expect(pageCache.failed).toBe(1);
    expect(pageCache.filled).toBe(1);
    expect(mocks.savePageTexts.mock.calls[0]?.[0]).toBe(2);
    expect(pageCache.status).toBe("done");
    expect(pageCache.error).toContain("坏的一篇");
    vi.useRealTimers();
  });

  it("补不了的文献（文件没了 / 不是 PDF）会一直留在待补列表里：这一轮只试一次，循环收得住", async () => {
    vi.useFakeTimers();
    // 真实行为：补不了的文献没有缓存行，每次挑活都还会被挑到（联调库里那篇假 PDF
    // 导入用的就一直被挑到）；补好的那篇存完就从列表里消失。
    let missing = [paper(1, "文件没了"), paper(4, "好的一篇"), paper(3, "不是 PDF")];
    mocks.papersMissingPageTexts.mockImplementation(async () => missing);
    mocks.savePageTexts.mockImplementation(async (id: number) => {
      missing = missing.filter((pending) => pending.id !== id);
      return { written: 1, skipped: 0 };
    });
    mocks.readPaper.mockImplementation(async (id: number) => {
      if (id === 1) {
        throw new Error("no such file");
      }
      return new ArrayBuffer(id === 3 ? 32 : 8);
    });
    mocks.loadPdf.mockImplementation(async (bytes: ArrayBuffer) => {
      if (bytes.byteLength === 32) {
        throw new Error("Invalid PDF structure");
      }
      return { doc: fakeDoc([["good"]]), destroy: () => Promise.resolve() };
    });

    const running = runPageTextBackfill();
    await drain(10_000);
    await running;

    expect(pageCache.status).toBe("done");
    expect(pageCache.filled).toBe(1);
    expect(pageCache.failed).toBe(2);
    expect(mocks.savePageTexts).toHaveBeenCalledTimes(1);
    // 每篇只读一次：不重试。否则循环永远停不下来，后台一直空转。
    expect(mocks.readPaper.mock.calls.map(([id]) => id)).toEqual([1, 4, 3]);
    vi.useRealTimers();
  });

  it("命令不可用（不在应用里跑）：状态收口成不可用，不抛出", async () => {
    vi.useFakeTimers();
    mocks.papersMissingPageTexts.mockRejectedValue(new Error("no invoke"));

    const running = runPageTextBackfill();
    await drain();
    await running;

    expect(pageCache.status).toBe("unavailable");
    expect(pageCache.error).toContain("no invoke");
    vi.useRealTimers();
  });

  it("循环重入：已在跑时再调一次不会起第二条", async () => {
    vi.useFakeTimers();
    let release!: (value: unknown) => void;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    mocks.papersMissingPageTexts.mockImplementationOnce(() => gate.then(() => []));
    const first = runPageTextBackfill();
    void runPageTextBackfill(); // 应当直接返回
    release(undefined);
    await drain();
    await first;
    expect(mocks.papersMissingPageTexts).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});
