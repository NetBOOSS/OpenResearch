import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import type { ChatOutcome, StreamHandlers } from "../../api/chat";
import type { TranslationSegment } from "../../api/translation";
import {
  closeSelectionTranslation,
  openPinnedTranslation,
  pinSelectionTranslation,
  selection,
  selectionPins,
  translateSelection,
  unpinTranslation,
  useSelectionTranslations,
} from "../selectionTranslation";

const mocks = vi.hoisted(() => ({
  streamTranslation: vi.fn(),
  getPaperTranslation: vi.fn(),
}));

vi.mock("../../api/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/chat")>();
  return { ...actual, streamTranslation: mocks.streamTranslation };
});

vi.mock("../../api/translation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/translation")>();
  return { ...actual, getPaperTranslation: mocks.getPaperTranslation };
});

const ANCHOR = { left: 200, top: 300, bottom: 320 };
const PAPER = { paperId: 7, pageNumber: 2, start: 3, end: 8, quote: "apply " };
const outcome = (content: string): ChatOutcome => ({
  content,
  reasoning: "",
  finishReason: "stop",
});

beforeEach(() => {
  mocks.streamTranslation.mockReset();
  mocks.getPaperTranslation.mockReset();
  useSelectionTranslations(1);
  useSelectionTranslations(null);
});

afterEach(() => {
  vi.useRealTimers();
  useSelectionTranslations(null);
});

describe("划选翻译：缓存（三期 R4/T7）", () => {
  it("同一段第二次划到：直接给上次的译文，不再调模型", async () => {
    mocks.streamTranslation.mockResolvedValue(outcome("注意力就是你所需要的一切。"));
    await translateSelection("attention is all you need", ANCHOR, PAPER);
    expect(mocks.streamTranslation).toHaveBeenCalledTimes(1);
    closeSelectionTranslation();

    await translateSelection("attention is\nall you need", ANCHOR);
    expect(mocks.streamTranslation).toHaveBeenCalledTimes(1);
    expect(selection).toMatchObject({
      open: true,
      status: "done",
      content: "注意力就是你所需要的一切。",
    });
  });

  it("整篇翻译的段落缓存里有这一段（空白不计）：直接给缓存的译文，缓存只读一次", async () => {
    const segments: TranslationSegment[] = [
      {
        paperId: 7,
        segmentIndex: 0,
        sourceText: "We apply   R-GCNs\nto two tasks.",
        translatedText: "我们把 R-GCN 用到两个任务上。",
        status: "done",
        model: "m",
        updatedAt: "",
      },
      {
        paperId: 7,
        segmentIndex: 1,
        sourceText: "Still translating",
        translatedText: "",
        status: "running",
        model: "m",
        updatedAt: "",
      },
    ];
    mocks.getPaperTranslation.mockResolvedValue(segments);

    // 选区就是页面上的原文：除了空白，连大小写都和段落里的一样。
    await translateSelection("We apply R-GCNs to two tasks.", ANCHOR, PAPER);
    expect(mocks.getPaperTranslation).toHaveBeenCalledTimes(1);
    expect(mocks.getPaperTranslation.mock.calls[0]?.[0]).toBe(7);
    expect(mocks.streamTranslation).not.toHaveBeenCalled();
    expect(selection).toMatchObject({
      open: true,
      status: "done",
      content: "我们把 R-GCN 用到两个任务上。",
    });

    // 没译完的段、别的文字：照常调模型；缓存不再读。
    closeSelectionTranslation();
    mocks.streamTranslation.mockResolvedValue(outcome("还在译"));
    await translateSelection("Still translating", ANCHOR);
    expect(mocks.getPaperTranslation).toHaveBeenCalledTimes(1);
    expect(mocks.streamTranslation).toHaveBeenCalledTimes(1);
  });

  it("读不到段落缓存不影响翻译", async () => {
    mocks.getPaperTranslation.mockRejectedValue(new Error("数据库正忙"));
    mocks.streamTranslation.mockResolvedValue(outcome("译文"));
    await translateSelection("some text", ANCHOR, PAPER);
    expect(selection).toMatchObject({ status: "done", content: "译文" });
  });
});

describe("划选翻译：固定进对照栏（三期 R4/T7）", () => {
  it("固定后卡片关掉、换了一段：对照栏里那一条接着长完", async () => {
    vi.useFakeTimers();
    const resolvers: Array<(value: ChatOutcome) => void> = [];
    mocks.streamTranslation.mockImplementation(
      () => new Promise<ChatOutcome>((resolve) => resolvers.push(resolve)),
    );

    const first = translateSelection("first", ANCHOR, PAPER);
    await vi.advanceTimersByTimeAsync(0);
    const firstHandlers = mocks.streamTranslation.mock.calls[0]?.[1] as StreamHandlers;
    firstHandlers.onDelta("第");
    expect(pinSelectionTranslation()).toBe(1);
    closeSelectionTranslation();
    expect(selection.open).toBe(false);

    const second = translateSelection("second", ANCHOR);
    await vi.advanceTimersByTimeAsync(0);
    firstHandlers.onDelta("一段");
    await vi.advanceTimersByTimeAsync(100);
    // 卡片显示的是第二路；对照栏里那一条接着长。
    expect(selection.content).toBe("");
    expect(selectionPins.items[0]).toMatchObject({
      source: "first",
      content: "第一段",
      status: "streaming",
    });

    resolvers[0]?.(outcome("第一段译文"));
    await first;
    expect(selectionPins.items[0]).toMatchObject({ content: "第一段译文", status: "done" });
    resolvers[1]?.(outcome("第二段译文"));
    await second;
    expect(selection.content).toBe("第二段译文");
    expect(selectionPins.items).toHaveLength(1);
  });

  it("固定的那一条记着选区在页里的落点；卡片上取消固定、对照栏里关掉单条都拿得掉", async () => {
    mocks.streamTranslation.mockResolvedValue(outcome("译文"));
    await translateSelection("some text", ANCHOR, PAPER);
    await flushPromises();

    const id = pinSelectionTranslation();
    expect(id).toBe(1);
    // 落点连同原文照抄一起记着（正文上画标记要用）。
    expect(selectionPins.items[0]).toMatchObject({
      pageNumber: 2,
      start: 3,
      end: 8,
      quote: "apply ",
    });
    expect(selection.pinnedId).toBe(1);
    // 已经固定了：再点不重复加。
    expect(pinSelectionTranslation()).toBe(1);
    expect(selectionPins.items).toHaveLength(1);

    // 卡片上取消固定。
    unpinTranslation(id!);
    expect(selectionPins.items).toHaveLength(0);
    expect(selection.pinnedId).toBeNull();

    // 对照栏里关掉单条：卡片正开着那一条时，它变成没固定的。
    await translateSelection("other text", ANCHOR, PAPER);
    await flushPromises();
    const secondId = pinSelectionTranslation();
    expect(secondId).toBe(2);
    unpinTranslation(secondId!);
    expect(selection).toMatchObject({ open: true, pinnedId: null, source: "other text" });
  });

  it("点正文上的标记：那一条重新打开成卡片；还在译的接着显示", async () => {
    vi.useFakeTimers();
    const resolvers: Array<(value: ChatOutcome) => void> = [];
    mocks.streamTranslation.mockImplementation(
      () => new Promise<ChatOutcome>((resolve) => resolvers.push(resolve)),
    );
    void translateSelection("first", ANCHOR, PAPER);
    await vi.advanceTimersByTimeAsync(0);
    const firstId = pinSelectionTranslation();
    closeSelectionTranslation();

    openPinnedTranslation(firstId!, { left: 10, top: 20, bottom: 30 });
    expect(selection).toMatchObject({
      open: true,
      source: "first",
      pinnedId: firstId,
      left: 10,
      top: 20,
    });
    const handlers = mocks.streamTranslation.mock.calls[0]?.[1] as StreamHandlers;
    handlers.onDelta("接着");
    await vi.advanceTimersByTimeAsync(100);
    expect(selection.content).toBe("接着");
    expect(selectionPins.items[0]?.content).toBe("接着");
    resolvers[0]?.(outcome("接着长完"));
    await vi.advanceTimersByTimeAsync(0);
    expect(selection).toMatchObject({ content: "接着长完", status: "done" });
  });

  it("固定过的同一段再划到：卡片打开那一条，不重新调模型", async () => {
    mocks.streamTranslation.mockResolvedValue(outcome("译文"));
    await translateSelection("some text", ANCHOR, PAPER);
    await flushPromises();
    const id = pinSelectionTranslation();
    closeSelectionTranslation();

    await translateSelection("some text", ANCHOR, PAPER);
    expect(mocks.streamTranslation).toHaveBeenCalledTimes(1);
    expect(selection).toMatchObject({ open: true, pinnedId: id, content: "译文" });
  });

  it("译失败的不能固定；换了一篇文献，对照栏和记着的译文都清空", async () => {
    mocks.streamTranslation.mockRejectedValue({ kind: "network", message: "连接被拒绝。" });
    await translateSelection("fails", ANCHOR, PAPER);
    expect(pinSelectionTranslation()).toBeNull();

    mocks.streamTranslation.mockResolvedValue(outcome("译文"));
    await translateSelection("some text", ANCHOR, PAPER);
    await flushPromises();
    expect(pinSelectionTranslation()).toBe(1);

    useSelectionTranslations(8);
    expect(selectionPins).toMatchObject({ paperId: 8, items: [] });
    expect(selection.open).toBe(false);
    mocks.streamTranslation.mockClear();
    await translateSelection("some text", ANCHOR, { paperId: 8 });
    await flushPromises();
    expect(mocks.streamTranslation).toHaveBeenCalledTimes(1);
  });
});
