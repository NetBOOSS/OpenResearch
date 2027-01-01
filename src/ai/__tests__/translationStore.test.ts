import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TranslationProgress, TranslationSegment } from "../../api/translation";

const mocks = vi.hoisted(() => ({
  getPaperTranslation: vi.fn(),
  translatePaper: vi.fn(),
  getTranslationConcurrency: vi.fn(),
  setTranslationConcurrency: vi.fn(),
  translationNeedsResync: vi.fn(),
  cancelTranslatePaper: vi.fn(),
}));

vi.mock("../../api/translation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/translation")>();
  return { ...actual, ...mocks };
});

/** store 是模块级单例：每个用例前取一份干净的实例。 */
async function freshStore() {
  vi.resetModules();
  return import("../translationStore");
}

const segment = (
  index: number,
  overrides: Partial<TranslationSegment> = {},
): TranslationSegment => ({
  paperId: 7,
  segmentIndex: index,
  sourceText: `段落 ${index}`,
  translatedText: "",
  status: "pending",
  model: "",
  updatedAt: "",
  ...overrides,
});

const finished = (index: number, text: string): TranslationSegment =>
  segment(index, { translatedText: text, status: "done", model: "qwen", updatedAt: "t" });

const fullText = vi.fn(async () => "全文文本");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getTranslationConcurrency.mockResolvedValue(3);
  mocks.setTranslationConcurrency.mockResolvedValue(undefined);
  mocks.cancelTranslatePaper.mockResolvedValue(true);
  fullText.mockResolvedValue("全文文本");
});

describe("openTranslation：缓存优先（T6.4 重开不重译）", () => {
  it("读出已缓存的译文直接显示，不发起翻译；并发度来自设置", async () => {
    mocks.getPaperTranslation.mockResolvedValue([finished(0, "第一段"), finished(1, "第二段")]);
    const store = await freshStore();

    await store.openTranslation(7);

    const job = store.jobOf(7);
    expect(job.segments.map((s) => s.translatedText)).toEqual(["第一段", "第二段"]);
    expect(job.loading).toBe(false);
    expect(job.translating).toBe(false);
    expect(store.concurrency.value).toBe(3);
    expect(mocks.translatePaper).not.toHaveBeenCalled();
  });

  it("还没有缓存时是空列表；缓存读不出来时给出原因", async () => {
    mocks.getPaperTranslation.mockResolvedValue([]);
    const store = await freshStore();
    await store.openTranslation(8);
    expect(store.jobOf(8).segments).toEqual([]);

    mocks.getPaperTranslation.mockRejectedValue(new Error("no ipc"));
    await store.openTranslation(9);
    expect(store.jobOf(9).error).toContain("读取翻译缓存失败");
    expect(store.jobOf(9).loading).toBe(false);
  });
});

describe("startTranslation：逐段翻译与进度（T6.4）", () => {
  it("进度按钮的字：没开场事件前是「翻译中…·取消」，有进度就报百分比（v0.4.6/#8）", async () => {
    const store = await freshStore();
    mocks.getPaperTranslation.mockResolvedValue([]);
    let push: ((update: TranslationProgress) => void) | null = null;
    mocks.translatePaper.mockImplementation(
      (_paperId: number, _fullText: string, onProgress: (update: TranslationProgress) => void) => {
        push = onProgress;
        return new Promise<TranslationSegment[]>(() => undefined);
      },
    );

    void store.startTranslation(7, fullText);
    await vi.waitFor(() => expect(mocks.translatePaper).toHaveBeenCalledTimes(1));
    const job = store.jobOf(7);
    expect(store.jobProgressLabel(job)).toBe("翻译中…·取消");

    push!({
      done: 43,
      total: 100,
      segmentIndex: 0,
      started: false,
      ok: true,
      error: null,
      translated: "译文",
    });
    expect(store.jobProgressLabel(job)).toBe("翻译中43%·取消");
  });

  it("empty translations are failures and do not complete progress", async () => {
    const store = await freshStore();
    mocks.getPaperTranslation.mockResolvedValue([segment(0), segment(1), segment(2)]);
    let push: ((update: TranslationProgress) => void) | null = null;
    mocks.translatePaper.mockImplementation(
      (_paperId: number, _fullText: string, onProgress: (update: TranslationProgress) => void) => {
        push = onProgress;
        return new Promise<TranslationSegment[]>(() => undefined);
      },
    );

    void store.startTranslation(7, fullText);
    await vi.waitFor(() => expect(push).toBeDefined());
    const emit = push as unknown as (update: TranslationProgress) => void;
    emit({
      done: 0,
      total: 3,
      segmentIndex: -1,
      started: false,
      ok: true,
      error: null,
      translated: null,
    });
    await vi.waitFor(() => expect(store.jobOf(7).segments).toHaveLength(3));
    emit({
      done: 0,
      total: 3,
      segmentIndex: 0,
      started: false,
      ok: false,
      error: "译文为空，不能标记为成功。",
      translated: null,
    });

    const job = store.jobOf(7);
    expect(store.jobProgress(job)).toMatchObject({ total: 3, done: 0, percent: 0 });
    expect(store.jobProgressLabel(job)).toBe("翻译中0%·取消");
    expect(job.segments[0]?.status).toBe("failed");
    expect(job.segments[0]?.translatedText).toBe("");
    expect(job.failures[0]).toBe("译文为空，不能标记为成功。");
  });

  it("取消：只发一次 cancel；失败时把原因给出来、cancelling 清回去", async () => {
    const store = await freshStore();
    mocks.getPaperTranslation.mockResolvedValue([]);
    mocks.translatePaper.mockImplementation(
      () => new Promise<TranslationSegment[]>(() => undefined),
    );
    void store.startTranslation(7, fullText);
    await vi.waitFor(() => expect(mocks.translatePaper).toHaveBeenCalledTimes(1));

    mocks.cancelTranslatePaper.mockRejectedValue(new Error("IPC 断了"));
    const first = store.cancelTranslation(7);
    const second = store.cancelTranslation(7);
    await Promise.all([first, second]);
    expect(mocks.cancelTranslatePaper).toHaveBeenCalledTimes(1);
    expect(store.jobOf(7).cancelling).toBe(false);
    expect(store.jobOf(7).error).toContain("取消翻译失败");
  });

  it("开场事件的缓存读取比整轮返回还晚到（快模型）：旧快照不盖掉命令的最终列表", async () => {
    const store = await freshStore();
    /** 慢一拍的缓存读取：返回的是开场时刻的快照（都还没译）。 */
    mocks.getPaperTranslation.mockImplementation(
      () =>
        new Promise<TranslationSegment[]>((resolve) => {
          setTimeout(() => resolve([segment(0), segment(1)]), 50);
        }),
    );
    mocks.translatePaper.mockImplementation(
      (_paperId: number, _text: string, onProgress: (p: TranslationProgress) => void) =>
        new Promise<TranslationSegment[]>((resolve) => {
          onProgress({
            done: 0,
            total: 2,
            segmentIndex: -1,
            started: false,
            ok: true,
            error: null,
            translated: null,
          });
          setTimeout(() => resolve([finished(0, "第一段"), finished(1, "第二段")]), 10);
        }),
    );

    await store.startTranslation(7, fullText);
    expect(store.jobOf(7).segments.map((s) => s.translatedText)).toEqual(["第一段", "第二段"]);
    // 晚到的读取这时才 resolve：最终列表要活过它。
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(store.jobOf(7).segments.map((s) => s.translatedText)).toEqual(["第一段", "第二段"]);
    expect(store.jobOf(7).translating).toBe(false);
  });

  it("提取全文后发起整篇翻译；每段完成即显示译文，失败的段记下原因", async () => {
    const store = await freshStore();
    mocks.getPaperTranslation.mockResolvedValue([segment(0), segment(1), segment(2)]);
    /** 后端推进度用的回调与结束用的 resolve，由假实现交出来。 */
    let report: ((progress: TranslationProgress) => void) | undefined;
    let finish: (segments: TranslationSegment[]) => void = () => undefined;
    mocks.translatePaper.mockImplementation(
      (_paperId: number, _text: string, onProgress: (p: TranslationProgress) => void) =>
        new Promise<TranslationSegment[]>((resolve) => {
          report = onProgress;
          finish = resolve;
        }),
    );

    const running = store.startTranslation(7, fullText);
    expect(store.jobOf(7).translating).toBe(true);
    expect(store.jobOf(7).extracting).toBe(true);

    await vi.waitFor(() => expect(report).toBeDefined());
    expect(fullText).toHaveBeenCalledTimes(1);
    expect(mocks.translatePaper).toHaveBeenCalledWith(7, "全文文本", expect.any(Function), {
      overwrite: false,
    });
    expect(store.jobOf(7).extracting).toBe(false);
    // 后端还没切分段落之前不读缓存（读了也是旧的）。
    expect(mocks.getPaperTranslation).not.toHaveBeenCalled();
    expect(store.jobOf(7).segments).toEqual([]);

    // 开场事件：段落已切好并写入缓存，这时读出来就是这一轮的段（待译状态）。
    report?.({
      done: 0,
      total: 3,
      segmentIndex: -1,
      started: false,
      ok: true,
      error: null,
      translated: null,
    });
    await vi.waitFor(() => expect(store.jobOf(7).segments).toHaveLength(3));
    expect([store.jobOf(7).done, store.jobOf(7).total]).toEqual([0, 3]);
    expect(store.jobOf(7).segments.map((s) => s.status)).toEqual(["pending", "pending", "pending"]);

    // 后端派发一段推一条「开始」事件（T7.4）：这两段是「翻译中」，第三段还在排队。
    const started = (segmentIndex: number): TranslationProgress => ({
      done: 0,
      total: 3,
      segmentIndex,
      started: true,
      ok: true,
      error: null,
      translated: null,
    });
    report?.(started(0));
    report?.(started(1));
    expect(store.jobOf(7).segments.map((s) => s.status)).toEqual(["running", "running", "pending"]);
    expect(store.jobOf(7).running).toEqual({ 0: true, 1: true });

    report?.({
      done: 1,
      total: 3,
      segmentIndex: 0,
      started: false,
      ok: true,
      error: null,
      translated: "第一段译文",
    });
    report?.({
      done: 1,
      total: 3,
      segmentIndex: 1,
      started: false,
      ok: false,
      error: "请求超时",
      translated: null,
    });

    const job = store.jobOf(7);
    expect([job.done, job.total]).toEqual([1, 3]);
    expect(job.segments.map((s) => s.status)).toEqual(["done", "failed", "pending"]);
    expect(job.segments[0]?.translatedText).toBe("第一段译文");
    expect(job.failures[1]).toBe("请求超时");
    // 收到结果的段不再算「正在译」。
    expect(job.running).toEqual({});
    expect(job.translating).toBe(true);

    // 整篇结束：以后端返回的完整列表为准。
    finish([
      finished(0, "第一段译文"),
      segment(1, { status: "failed" }),
      finished(2, "第三段译文"),
    ]);
    await running;
    expect(store.jobOf(7).translating).toBe(false);
    expect(store.jobOf(7).segments.map((s) => s.status)).toEqual(["done", "failed", "done"]);
    expect(store.jobOf(7).segments[2]?.translatedText).toBe("第三段译文");
    // 这一轮结束，进度不再指着上一轮的计数（改由段落状态说话）。
    expect([store.jobOf(7).done, store.jobOf(7).total]).toEqual([0, 0]);
  });

  it("这一轮结束后才到的进度事件不再记：之后重译的那一段不会被它顶回旧译文", async () => {
    const store = await freshStore();
    let report: ((progress: TranslationProgress) => void) | undefined;
    let finish: (segments: TranslationSegment[]) => void = () => undefined;
    mocks.translatePaper.mockImplementation(
      (_paperId: number, _text: string, onProgress: (p: TranslationProgress) => void) =>
        new Promise<TranslationSegment[]>((resolve) => {
          report = onProgress;
          finish = resolve;
        }),
    );
    mocks.getPaperTranslation.mockResolvedValue([segment(0), segment(1)]);

    const running = store.startTranslation(7, fullText);
    await vi.waitFor(() => expect(report).toBeDefined());
    report?.({
      done: 0,
      total: 2,
      segmentIndex: -1,
      started: false,
      ok: true,
      error: null,
      translated: null,
    });
    await vi.waitFor(() => expect(store.jobOf(7).segments).toHaveLength(2));
    report?.({
      done: 0,
      total: 2,
      segmentIndex: 1,
      started: true,
      ok: true,
      error: null,
      translated: null,
    });

    // 命令的返回值先到：这一轮结束，段落以返回的那份为准（第二段还没译完）。
    finish([finished(0, "第一段"), segment(1)]);
    await running;
    expect(store.jobOf(7).translating).toBe(false);
    // 第二段的完成事件这才到：不改段落，也不把进度计数拨回去。
    report?.({
      done: 2,
      total: 2,
      segmentIndex: 1,
      started: false,
      ok: true,
      error: null,
      translated: "这一轮里译出来的第二段",
    });
    expect(store.jobOf(7).segments[1]?.translatedText).toBe("");
    expect([store.jobOf(7).done, store.jobOf(7).total]).toEqual([0, 0]);
  });

  it("「开始」事件比段落列表先到也记得住；视图关了再开、列表重读，「翻译中」还在", async () => {
    const store = await freshStore();
    let report: ((progress: TranslationProgress) => void) | undefined;
    let finish: (segments: TranslationSegment[]) => void = () => undefined;
    mocks.translatePaper.mockImplementation(
      (_paperId: number, _text: string, onProgress: (p: TranslationProgress) => void) =>
        new Promise<TranslationSegment[]>((resolve) => {
          report = onProgress;
          finish = resolve;
        }),
    );
    // 第一次读缓存攥在手里：让「开始」事件先于段落列表到达。
    let releaseList: (segments: TranslationSegment[]) => void = () => undefined;
    mocks.getPaperTranslation.mockImplementation(
      () => new Promise<TranslationSegment[]>((resolve) => (releaseList = resolve)),
    );

    const running = store.startTranslation(7, fullText);
    await vi.waitFor(() => expect(report).toBeDefined());
    report?.({
      done: 0,
      total: 2,
      segmentIndex: -1,
      started: false,
      ok: true,
      error: null,
      translated: null,
    });
    await vi.waitFor(() => expect(mocks.getPaperTranslation).toHaveBeenCalledTimes(1));
    report?.({
      done: 0,
      total: 2,
      segmentIndex: 1,
      started: true,
      ok: true,
      error: null,
      translated: null,
    });
    // 列表还没读出来：先记着是哪一段在跑。
    expect(store.jobOf(7).segments).toEqual([]);
    expect(store.jobOf(7).running).toEqual({ 1: true });

    releaseList([segment(0), segment(1)]);
    await vi.waitFor(() =>
      expect(store.jobOf(7).segments.map((s) => s.status)).toEqual(["pending", "running"]),
    );

    // 对照视图重新打开会重读缓存：缓存里没有「正在译」这个状态，按 running 补回去。
    mocks.getPaperTranslation.mockResolvedValue([segment(0), segment(1)]);
    await store.openTranslation(7);
    expect(store.jobOf(7).segments.map((s) => s.status)).toEqual(["pending", "running"]);

    report?.({
      done: 1,
      total: 2,
      segmentIndex: 1,
      started: false,
      ok: true,
      error: null,
      translated: "第二段译文",
    });
    expect(store.jobOf(7).segments.map((s) => s.status)).toEqual(["pending", "done"]);
    expect(store.jobOf(7).running).toEqual({});

    finish([segment(0), finished(1, "第二段译文")]);
    await running;
  });

  it("这一轮中途失败：还挂着「翻译中」的段退回「等待翻译」", async () => {
    const store = await freshStore();
    mocks.getPaperTranslation.mockResolvedValue([segment(0), segment(1)]);
    let report: ((progress: TranslationProgress) => void) | undefined;
    let fail: (error: unknown) => void = () => undefined;
    mocks.translatePaper.mockImplementation(
      (_paperId: number, _text: string, onProgress: (p: TranslationProgress) => void) =>
        new Promise<TranslationSegment[]>((_resolve, reject) => {
          report = onProgress;
          fail = reject;
        }),
    );

    const running = store.startTranslation(7, fullText);
    await vi.waitFor(() => expect(report).toBeDefined());
    report?.({
      done: 0,
      total: 2,
      segmentIndex: -1,
      started: false,
      ok: true,
      error: null,
      translated: null,
    });
    await vi.waitFor(() => expect(store.jobOf(7).segments).toHaveLength(2));
    for (const segmentIndex of [0, 1]) {
      report?.({
        done: 0,
        total: 2,
        segmentIndex,
        started: true,
        ok: true,
        error: null,
        translated: null,
      });
    }
    expect(store.jobOf(7).segments.map((s) => s.status)).toEqual(["running", "running"]);

    fail({ kind: "network", message: "连接被拒绝。" });
    await running;

    expect(store.jobOf(7).error).toContain("连接被拒绝");
    expect(store.jobOf(7).segments.map((s) => s.status)).toEqual(["pending", "pending"]);
    expect(store.jobOf(7).running).toEqual({});
    expect(store.jobOf(7).translating).toBe(false);
  });

  it("同一篇文献同一时间只跑一轮；视图关了再开进度不丢", async () => {
    const store = await freshStore();
    mocks.getPaperTranslation.mockResolvedValue([]);
    const resolvers: Array<(segments: TranslationSegment[]) => void> = [];
    mocks.translatePaper.mockImplementation(
      () => new Promise<TranslationSegment[]>((r) => resolvers.push(r)),
    );

    const running = store.startTranslation(7, fullText);
    await vi.waitFor(() => expect(mocks.translatePaper).toHaveBeenCalledTimes(1));
    await store.startTranslation(7, fullText);
    expect(mocks.translatePaper).toHaveBeenCalledTimes(1);

    // 对照视图重新打开：只是重读缓存，不影响进行中的翻译。
    await store.openTranslation(7);
    expect(store.jobOf(7).translating).toBe(true);

    resolvers[0]?.([finished(0, "译文")]);
    await running;
    expect(store.jobOf(7).translating).toBe(false);
    expect(store.jobOf(7).segments[0]?.translatedText).toBe("译文");
  });

  it("重新翻译仍防并发，并把 overwrite 交给后端", async () => {
    const store = await freshStore();
    mocks.getPaperTranslation.mockResolvedValue([finished(0, "旧译文")]);
    let resolveRestart: (segments: TranslationSegment[]) => void = () => undefined;
    mocks.translatePaper.mockImplementation(
      () =>
        new Promise<TranslationSegment[]>((resolve) => {
          resolveRestart = resolve;
        }),
    );
    await store.openTranslation(7);

    const running = store.startTranslation(7, fullText, { overwrite: true });
    await store.startTranslation(7, fullText, { overwrite: true });
    expect(mocks.translatePaper).toHaveBeenCalledTimes(1);
    expect(mocks.translatePaper).toHaveBeenCalledWith(7, "全文文本", expect.any(Function), {
      overwrite: true,
    });

    resolveRestart([finished(0, "新译文")]);
    await running;
    expect(store.jobOf(7).segments[0]?.translatedText).toBe("新译文");
  });

  it("失败时给出原因，并恢复到可再次开始的状态", async () => {
    const store = await freshStore();
    mocks.getPaperTranslation.mockResolvedValue([]);
    mocks.translatePaper.mockRejectedValue({
      kind: "notConfigured",
      message: "尚未启用任何模型服务。",
    });

    await store.startTranslation(7, fullText);

    expect(store.jobOf(7).error).toBe("未配置：尚未启用任何模型服务。");
    expect(store.jobOf(7).translating).toBe(false);
    expect(store.jobOf(7).extracting).toBe(false);

    mocks.translatePaper.mockResolvedValue([finished(0, "译文")]);
    await store.startTranslation(7, fullText);
    expect(store.jobOf(7).error).toBe("");
    expect(store.jobOf(7).segments).toHaveLength(1);
  });

  it("全文提取失败也算这一轮失败", async () => {
    const store = await freshStore();
    mocks.getPaperTranslation.mockResolvedValue([]);
    fullText.mockRejectedValueOnce(new Error("文档未加载"));

    await store.startTranslation(7, fullText);

    expect(store.jobOf(7).error).toContain("文档未加载");
    expect(mocks.translatePaper).not.toHaveBeenCalled();
    expect(store.jobOf(7).translating).toBe(false);
  });
});

describe("并发度设置", () => {
  it("保存到设置；保存失败时给出原因", async () => {
    const store = await freshStore();
    await store.saveConcurrency(3);
    expect(store.concurrency.value).toBe(3);
    expect(mocks.setTranslationConcurrency).toHaveBeenCalledWith(3);

    mocks.setTranslationConcurrency.mockRejectedValue("数据库正忙");
    await store.saveConcurrency(1);
    expect(store.concurrency.value).toBe(1);
    expect(store.concurrencyError.value).toBe("保存并发度失败：数据库正忙");
  });
});

/**
 * 打开译文之后对账（P5B2/C1）：切段规则改了（被页界、公式切断的半句现在接成一段），译完的旧缓存
 * 按现在的切法对不上——全译完的缓存不会自己走回整篇翻译的流程（jobCanStart 为假），
 * 这里接着把差的那几段译掉。
 */
describe("resyncTranslation：缓存全译完、却对不上现在的切段", () => {
  it("对不上就接着译：走的还是整篇翻译那条路（后端只译对不上的段）", async () => {
    const store = await freshStore();
    mocks.getPaperTranslation.mockResolvedValue([finished(0, "第一段"), finished(1, "第二段")]);
    mocks.translationNeedsResync.mockResolvedValue(true);
    mocks.translatePaper.mockResolvedValue([finished(0, "并段之后的译文")]);
    await store.openTranslation(7);
    expect(store.jobCanStart(store.jobOf(7))).toBe(false);

    await store.resyncTranslation(7, fullText);

    expect(mocks.translationNeedsResync).toHaveBeenCalledWith(7, "全文文本");
    expect(mocks.translatePaper).toHaveBeenCalledWith(7, "全文文本", expect.any(Function), {
      overwrite: false,
    });
    expect(store.jobOf(7).segments.map((s) => s.translatedText)).toEqual(["并段之后的译文"]);
    expect(store.jobOf(7).translating).toBe(false);
    expect(store.jobOf(7).error).toBe("");
  });

  it("对得上、没缓存、还有没译完的段：都不动；对账失败也不打扰", async () => {
    const store = await freshStore();
    // 对得上：不译。
    mocks.getPaperTranslation.mockResolvedValue([finished(0, "第一段")]);
    mocks.translationNeedsResync.mockResolvedValue(false);
    await store.openTranslation(7);
    await store.resyncTranslation(7, fullText);
    expect(mocks.translationNeedsResync).toHaveBeenCalledTimes(1);
    expect(mocks.translatePaper).not.toHaveBeenCalled();

    // 还没有缓存、或者本来就有没译完的段：不查（那是正常流程的事）。
    mocks.getPaperTranslation.mockResolvedValue([]);
    await store.openTranslation(8);
    mocks.getPaperTranslation.mockResolvedValue([finished(0, "第一段"), segment(1)]);
    await store.openTranslation(9);
    await store.resyncTranslation(8, fullText);
    await store.resyncTranslation(9, fullText);
    expect(mocks.translationNeedsResync).toHaveBeenCalledTimes(1);

    // 对账本身失败：照旧显示缓存，不报错。
    mocks.getPaperTranslation.mockResolvedValue([finished(0, "缓存里的译文")]);
    mocks.translationNeedsResync.mockRejectedValue(new Error("no ipc"));
    await store.openTranslation(10);
    await store.resyncTranslation(10, fullText);
    expect(mocks.translatePaper).not.toHaveBeenCalled();
    expect(store.jobOf(10).segments.map((s) => s.translatedText)).toEqual(["缓存里的译文"]);
    expect(store.jobOf(10).error).toBe("");
  });
});
