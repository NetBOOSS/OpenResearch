import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import type { TranslationProgress, TranslationSegment } from "../../../api/translation";

const mocks = vi.hoisted(() => ({
  getPaperTranslation: vi.fn(),
  translatePaper: vi.fn(),
  retryTranslationSegment: vi.fn(),
  getTranslationConcurrency: vi.fn(),
  setTranslationConcurrency: vi.fn(),
}));

vi.mock("../../../api/translation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/translation")>();
  return { ...actual, ...mocks };
});

enableAutoUnmount(afterEach);

/** store 是模块级单例：每个用例前取一份干净的实例。 */
async function fresh() {
  vi.resetModules();
  const store = await import("../../../ai/translationStore");
  const { default: TranslateView } = await import("../TranslateView.vue");
  // 先把异步的 Markdown 组件加载好。
  await import("../../../ai/MarkdownContent.vue");
  return { store, TranslateView };
}

const fullText = vi.fn();

async function mountView() {
  const { store, TranslateView } = await fresh();
  const wrapper = mount(TranslateView, { props: { paperId: 7, getFullText: fullText } });
  await settle(wrapper);
  return { wrapper, store };
}

/** 译文是经异步加载的 Markdown 组件渲染的：等缓存读完、所有已完成段落都渲染出来。 */
async function settle(wrapper: VueWrapper) {
  for (let round = 0; round < 200; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    await flushPromises();
    const view = wrapper.find('[data-testid="translate-view"]');
    const rows = wrapper.findAll('[data-testid="translate-view"] .segment-row');
    const pending = rows.some(
      (row) =>
        row.attributes("data-status") === "done" && !row.find(".segment-target .md").exists(),
    );
    if (!pending && view.attributes("data-loading") === "false") {
      return;
    }
  }
}

const segment = (
  index: number,
  overrides: Partial<TranslationSegment> = {},
): TranslationSegment => ({
  paperId: 7,
  segmentIndex: index,
  sourceText: `Source paragraph ${index}.`,
  translatedText: "",
  status: "pending",
  model: "",
  updatedAt: "",
  ...overrides,
});

const done = (index: number) =>
  segment(index, { translatedText: `第 ${index} 段的译文。`, status: "done", model: "qwen" });

const cached = (): TranslationSegment[] => [
  done(0),
  done(1),
  segment(2, { status: "failed" }),
  segment(3),
];

const sources = (wrapper: VueWrapper) => wrapper.findAll(".segment-source").map((el) => el.text());
const targets = (wrapper: VueWrapper) =>
  wrapper.findAll(".segment-target .md").map((el) => el.text());

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getTranslationConcurrency.mockResolvedValue(2);
  mocks.setTranslationConcurrency.mockResolvedValue(undefined);
  mocks.retryTranslationSegment.mockResolvedValue(done(2));
  fullText.mockResolvedValue("全文文本");
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("TranslateView：缓存优先（T6.4 重开不重译）", () => {
  it("还没有翻译过：显示说明，「翻译全文」可以点", async () => {
    mocks.getPaperTranslation.mockResolvedValue([]);
    const { wrapper } = await mountView();

    expect(wrapper.find('[data-testid="translate-empty"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="translate-start"]').text()).toBe("翻译全文");
    expect(wrapper.find('[data-testid="translate-start"]').attributes("disabled")).toBeUndefined();
    expect(mocks.translatePaper).not.toHaveBeenCalled();
  });

  it("已有缓存：直接显示译文，不发起任何翻译请求", async () => {
    mocks.getPaperTranslation.mockResolvedValue(cached());
    const { wrapper } = await mountView();

    expect(mocks.getPaperTranslation).toHaveBeenCalledWith(7);
    expect(mocks.translatePaper).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="translate-progress-text"]').text()).toBe("已译 2 / 4 段");
    expect(wrapper.find('[data-testid="translate-start"]').text()).toBe("翻译剩余 2 段");
  });
});

describe("TranslateView：对照与纯译文（T6.5）", () => {
  it("对照模式：每一行左边是原文、右边是它的译文，按段序一一对应", async () => {
    const list = cached();
    mocks.getPaperTranslation.mockResolvedValue(list);
    const { wrapper } = await mountView();

    const rows = wrapper.findAll(".segment-row");
    expect(rows).toHaveLength(4);
    // 每一行的原文与译文取自同一个段落记录。
    for (const [index, row] of rows.entries()) {
      expect(row.find(".segment-index").text()).toBe(String(index + 1));
      expect(row.find(".segment-source").text()).toBe(list[index]?.sourceText);
    }
    expect(sources(wrapper)).toEqual(list.map((s) => s.sourceText));
    expect(targets(wrapper)).toEqual(["第 0 段的译文。", "第 1 段的译文。"]);
  });

  it("切到纯译文：只剩译文一栏，顺序不变；切回对照恢复", async () => {
    mocks.getPaperTranslation.mockResolvedValue(cached());
    const { wrapper } = await mountView();

    await wrapper.find('[data-testid="translate-mode-translation"]').trigger("click");
    expect(wrapper.find(".segment-source").exists()).toBe(false);
    expect(wrapper.find(".segment-index").exists()).toBe(false);
    expect(wrapper.findAll(".segment-row").map((row) => row.attributes("data-segment"))).toEqual([
      "0",
      "1",
      "2",
      "3",
    ]);
    expect(targets(wrapper)).toEqual(["第 0 段的译文。", "第 1 段的译文。"]);

    await wrapper.find('[data-testid="translate-mode-compare"]').trigger("click");
    expect(sources(wrapper)).toHaveLength(4);
  });

  it("未译与失败的段落：右侧显示状态；失败段显示原因和「重译」", async () => {
    mocks.getPaperTranslation.mockResolvedValue(cached());
    const { wrapper, store } = await mountView();
    store.jobOf(7).failures[2] = "请求超时";
    await flushPromises();

    const rows = wrapper.findAll(".segment-row");
    expect(rows[3]?.find('[data-testid="translate-segment-pending"]').text()).toBe("等待翻译…");
    expect(rows[2]?.find('[data-testid="translate-segment-failed"]').text()).toBe(
      "翻译失败：请求超时",
    );
    expect(rows[2]?.find('[data-testid="translate-segment-retry"]').exists()).toBe(true);
    // 已译完的段落也能单独重译（对译文不满意时）。
    expect(rows[0]?.find('[data-testid="translate-segment-retry"]').exists()).toBe(true);
    expect(rows[3]?.find('[data-testid="translate-segment-retry"]').exists()).toBe(false);
  });
});

describe("TranslateView：开始翻译与进度（T6.4）", () => {
  it("点「翻译全文」：提取全文后发起翻译，进度与译文逐段出现", async () => {
    mocks.getPaperTranslation.mockResolvedValue([]);
    let report: ((progress: TranslationProgress) => void) | undefined;
    let finish: (segments: TranslationSegment[]) => void = () => undefined;
    mocks.translatePaper.mockImplementation(
      (_paperId: number, _text: string, onProgress: (p: TranslationProgress) => void) =>
        new Promise<TranslationSegment[]>((resolve) => {
          report = onProgress;
          finish = resolve;
        }),
    );
    const { wrapper } = await mountView();

    await wrapper.find('[data-testid="translate-start"]').trigger("click");
    await vi.waitFor(() => expect(report).toBeDefined());

    expect(fullText).toHaveBeenCalledTimes(1);
    expect(mocks.translatePaper).toHaveBeenCalledWith(7, "全文文本", expect.any(Function));
    expect(wrapper.find('[data-testid="translate-start"]').text()).toBe("翻译中…");
    expect(wrapper.find('[data-testid="translate-start"]').attributes("disabled")).toBeDefined();
    expect(
      wrapper.find('[data-testid="translate-concurrency"]').attributes("disabled"),
    ).toBeDefined();

    // 后端切好段落后先发一条开场事件：这时列表（待译状态）就能读出来。
    mocks.getPaperTranslation.mockResolvedValue([segment(0), segment(1)]);
    report?.({
      done: 0,
      total: 2,
      segmentIndex: -1,
      started: false,
      ok: true,
      error: null,
      translated: null,
    });
    await settle(wrapper);
    expect(sources(wrapper)).toEqual(["Source paragraph 0.", "Source paragraph 1."]);
    expect(
      wrapper.findAll('[data-testid="translate-segment-pending"]').map((el) => el.text()),
    ).toEqual(["等待翻译…", "等待翻译…"]);

    // 后端派发一段推一条「开始」事件（T7.4）：这一段从「等待翻译…」变成「翻译中…」，
    // 还在排队的照旧。以前只有完成事件，正在跑的和排队的长得一样。
    report?.({
      done: 0,
      total: 2,
      segmentIndex: 0,
      started: true,
      ok: true,
      error: null,
      translated: null,
    });
    await settle(wrapper);
    expect(wrapper.find('[data-testid="translate-segment-running"]').text()).toBe("翻译中…");
    expect(wrapper.findAll('[data-testid="translate-segment-running"]')).toHaveLength(1);
    expect(
      wrapper.findAll('[data-testid="translate-segment-pending"]').map((el) => el.text()),
    ).toEqual(["等待翻译…"]);
    expect(wrapper.find('.segment-row[data-segment="0"]').attributes("data-status")).toBe(
      "running",
    );

    report?.({
      done: 1,
      total: 2,
      segmentIndex: 0,
      started: false,
      ok: true,
      error: null,
      translated: "第一段译文",
    });
    report?.({
      done: 1,
      total: 2,
      segmentIndex: 1,
      started: true,
      ok: true,
      error: null,
      translated: null,
    });
    await settle(wrapper);

    expect(wrapper.find('[data-testid="translate-progress-text"]').text()).toBe("已翻译 1 / 2 段");
    expect(wrapper.find('[role="progressbar"]').attributes("aria-valuenow")).toBe("50");
    expect(targets(wrapper)).toEqual(["第一段译文"]);
    // 译完的那段不再挂着「翻译中」；下一段接上了。
    expect(
      wrapper.findAll('[data-testid="translate-segment-running"]').map((el) => el.text()),
    ).toEqual(["翻译中…"]);
    expect(
      wrapper
        .find('.segment-row[data-segment="1"] [data-testid="translate-segment-running"]')
        .exists(),
    ).toBe(true);
    expect(wrapper.findAll(".segment-source").map((el) => el.text())).toEqual([
      "Source paragraph 0.",
      "Source paragraph 1.",
    ]);

    finish([done(0), done(1)]);
    await settle(wrapper);
    expect(wrapper.find('[data-testid="translate-start"]').text()).toBe("已全部译完");
    expect(wrapper.find('[data-testid="translate-progress-text"]').text()).toBe("已译 2 / 2 段");
  });

  it("翻译失败：显示原因，按钮恢复可用", async () => {
    mocks.getPaperTranslation.mockResolvedValue([]);
    mocks.translatePaper.mockRejectedValue({
      kind: "notConfigured",
      message: "尚未启用任何模型服务。",
    });
    const { wrapper } = await mountView();

    await wrapper.find('[data-testid="translate-start"]').trigger("click");
    await vi.waitFor(() =>
      expect(wrapper.find('[data-testid="translate-error"]').text()).toBe(
        "未配置：尚未启用任何模型服务。",
      ),
    );
    expect(wrapper.find('[data-testid="translate-start"]').attributes("disabled")).toBeUndefined();
  });

  it("失败段点「重译」只重译这一段", async () => {
    mocks.getPaperTranslation.mockResolvedValue(cached());
    const { wrapper } = await mountView();

    await wrapper
      .findAll(".segment-row")[2]
      ?.find('[data-testid="translate-segment-retry"]')
      .trigger("click");
    await settle(wrapper);

    expect(mocks.retryTranslationSegment).toHaveBeenCalledWith(7, 2);
    expect(mocks.translatePaper).not.toHaveBeenCalled();
    expect(targets(wrapper)).toEqual(["第 0 段的译文。", "第 1 段的译文。", "第 2 段的译文。"]);
  });

  it("并发度可调并保存", async () => {
    mocks.getPaperTranslation.mockResolvedValue(cached());
    const { wrapper } = await mountView();
    const select = wrapper.find('[data-testid="translate-concurrency"]');
    expect((select.element as HTMLSelectElement).value).toBe("2");

    await select.setValue("3");
    expect(mocks.setTranslationConcurrency).toHaveBeenCalledWith(3);
  });

  it("缓存读不出来时显示原因", async () => {
    mocks.getPaperTranslation.mockRejectedValue(new Error("no ipc"));
    const { wrapper } = await mountView();
    expect(wrapper.find('[data-testid="translate-error"]').text()).toContain("读取翻译缓存失败");
  });
});
