import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TranslationProgress, TranslationSegment } from "../translation";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  Channel: class {
    onmessage: ((message: TranslationProgress) => void) | undefined;
  },
}));

function segment(index: number, overrides: Partial<TranslationSegment> = {}): TranslationSegment {
  return {
    paperId: 7,
    segmentIndex: index,
    sourceText: `段落 ${index}`,
    translatedText: `译文 ${index}`,
    status: "done",
    model: "qwen",
    updatedAt: "2026-12-25 10:00:00",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("translation API", () => {
  it("读缓存状态", async () => {
    const api = await import("../translation");
    mocks.invoke.mockResolvedValue([segment(0), segment(1)]);

    await expect(api.getPaperTranslation(7)).resolves.toHaveLength(2);
    expect(mocks.invoke).toHaveBeenLastCalledWith("get_paper_translation", { paperId: 7 });
  });

  it("整篇翻译：进度经 onProgress 逐段到达，返回全部段落", async () => {
    const api = await import("../translation");
    mocks.invoke.mockResolvedValue([segment(0), segment(1, { status: "failed" })]);
    const onProgress = vi.fn();

    const pending = api.translatePaper(7, "全文", onProgress);
    const args = mocks.invoke.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(mocks.invoke.mock.calls[0]?.[0]).toBe("translate_paper");
    expect(args).toMatchObject({ paperId: 7, fullText: "全文", overwrite: false });

    const channel = args.onProgress as { onmessage?: (p: TranslationProgress) => void };
    channel.onmessage?.({
      done: 0,
      total: 2,
      segmentIndex: 0,
      started: true,
      ok: true,
      error: null,
      translated: null,
    });
    channel.onmessage?.({
      done: 1,
      total: 2,
      segmentIndex: 0,
      started: false,
      ok: true,
      error: null,
      translated: "第一段译文",
    });
    channel.onmessage?.({
      done: 2,
      total: 2,
      segmentIndex: 1,
      started: false,
      ok: false,
      error: "超时",
      translated: null,
    });
    expect(onProgress).toHaveBeenCalledTimes(3);
    // 译文随进度事件一起到达，界面不必等整篇结束；「开始」事件原样透传（started=true）。
    expect(onProgress.mock.calls[0]?.[0]).toMatchObject({ started: true, translated: null });
    expect(onProgress.mock.calls[1]?.[0]).toMatchObject({
      started: false,
      ok: true,
      translated: "第一段译文",
    });
    expect(onProgress.mock.calls[2]?.[0]).toMatchObject({
      started: false,
      ok: false,
      error: "超时",
    });

    const result = await pending;
    expect(result.map((s) => s.status)).toEqual(["done", "failed"]);
  });

  it("重新翻译把 overwrite 传给后端", async () => {
    const api = await import("../translation");
    mocks.invoke.mockResolvedValue([segment(0)]);

    await api.translatePaper(7, "全文", vi.fn(), { overwrite: true });

    expect(mocks.invoke).toHaveBeenLastCalledWith("translate_paper", {
      paperId: 7,
      fullText: "全文",
      overwrite: true,
      onProgress: expect.any(Object),
    });
  });

  it("打开译文时的对账（P5B2/C1）：只读，带上按现在的切法要切的全文", async () => {
    const api = await import("../translation");
    mocks.invoke.mockResolvedValue(true);

    await expect(api.translationNeedsResync(7, "全文")).resolves.toBe(true);
    expect(mocks.invoke).toHaveBeenLastCalledWith("translation_needs_resync", {
      paperId: 7,
      fullText: "全文",
    });
  });

  it("并发度：读设置（缺省、非法时用默认值 2），写设置", async () => {
    const api = await import("../translation");

    for (const [stored, expected] of [
      [null, 2],
      ["3", 3],
      ["0", 2],
      ["99", 2],
      ["abc", 2],
    ] as const) {
      mocks.invoke.mockResolvedValue(stored);
      await expect(api.getTranslationConcurrency()).resolves.toBe(expected);
    }
    expect(mocks.invoke).toHaveBeenLastCalledWith("get_setting", {
      key: "translation_concurrency",
    });

    mocks.invoke.mockResolvedValue(undefined);
    await api.setTranslationConcurrency(3);
    expect(mocks.invoke).toHaveBeenLastCalledWith("set_setting", {
      key: "translation_concurrency",
      value: "3",
    });
  });
});
