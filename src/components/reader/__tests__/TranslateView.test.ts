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

async function mountView(props: Record<string, unknown> = {}) {
  const { store, TranslateView } = await fresh();
  const wrapper = mount(TranslateView, {
    props: { paperId: 7, getFullText: fullText, ...props },
  });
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
  vi.unstubAllGlobals();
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

describe("TranslateView：显示方式（M7 F6：和 PDF 并排，译文在左）", () => {
  it("默认每段只有译文——原文就是左边的 PDF；段序、序号和各段的状态照旧", async () => {
    mocks.getPaperTranslation.mockResolvedValue(cached());
    const { wrapper } = await mountView();

    expect(wrapper.findAll(".segment-row").map((row) => row.attributes("data-segment"))).toEqual([
      "0",
      "1",
      "2",
      "3",
    ]);
    expect(wrapper.find(".segment-source").exists()).toBe(false);
    expect(wrapper.findAll(".segment-index").map((el) => el.text())).toEqual(["1", "2", "3", "4"]);
    expect(targets(wrapper)).toEqual(["第 0 段的译文。", "第 1 段的译文。"]);
    expect(wrapper.find('[data-testid="translate-mode-compare"]').exists()).toBe(false);
  });

  it("点「原文」：每段译文上方显示这一段的原文（原来的对照视图并进了这里）；再点收起", async () => {
    const list = cached();
    mocks.getPaperTranslation.mockResolvedValue(list);
    const { wrapper } = await mountView();

    await wrapper.find('[data-testid="translate-show-source"]').trigger("click");
    const toggle = wrapper.find('[data-testid="translate-show-source"]');
    expect(toggle.classes()).toContain("active");
    expect(sources(wrapper)).toEqual(list.map((s) => s.sourceText));
    // 原文在自己的译文上方，一一对应。
    const row = wrapper.find('.segment-row[data-segment="1"]');
    expect(row.find(".segment-source").text()).toBe(list[1]?.sourceText);
    expect(row.find(".segment-target .md").text()).toBe("第 1 段的译文。");

    await toggle.trigger("click");
    expect(wrapper.find(".segment-source").exists()).toBe(false);
  });

  it("「只看译文」和收起都是告诉父组件的：PDF 显示不显示由阅读器决定", async () => {
    mocks.getPaperTranslation.mockResolvedValue(cached());
    const { wrapper } = await mountView();

    await wrapper.find('[data-testid="translate-only"]').trigger("click");
    expect(wrapper.emitted("update:translationOnly")?.[0]).toEqual([true]);
    await wrapper.setProps({ translationOnly: true });
    expect(wrapper.find('[data-testid="translate-only"]').classes()).toContain("active");
    // 占满宽度。
    expect(wrapper.find('[data-testid="translate-view"]').classes()).toContain("full");

    await wrapper.find('[data-testid="translate-close"]').trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("PDF 那边正读到的段高亮显示", async () => {
    mocks.getPaperTranslation.mockResolvedValue(cached());
    const { wrapper } = await mountView({ activeSegment: 1 });

    expect(wrapper.find('.segment-row[data-segment="1"]').classes()).toContain("active");
    expect(wrapper.find('.segment-row[data-segment="0"]').classes()).not.toContain("active");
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
    expect(wrapper.findAll(".segment-row").map((row) => row.attributes("data-segment"))).toEqual([
      "0",
      "1",
    ]);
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
    expect(wrapper.findAll(".segment-row")).toHaveLength(2);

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

describe("TranslateView：滚动位置 ↔ 段（M7 F6 滚动联动的两头）", () => {
  const rect = (top: number, bottom: number) =>
    ({ top, bottom, height: bottom - top, left: 0, right: 0, width: 0 }) as DOMRect;
  /** 给面板和各段指定几何位置：面板顶端在 100px；每段 [上沿, 下沿]。传函数时每次读取重新取。 */
  function stubPanel(
    rows: Record<string, [number, number]> | (() => Record<string, [number, number]>),
  ) {
    return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.getAttribute("data-testid") === "translate-scroll") {
        return rect(100, 500);
      }
      const table = typeof rows === "function" ? rows() : rows;
      const spec = table[this.getAttribute("data-segment") ?? ""];
      return spec ? rect(spec[0], spec[1]) : rect(0, 0);
    });
  }
  const eventFrame = () => new Promise((resolve) => setTimeout(resolve, 40));

  async function mountWithSegments() {
    mocks.getPaperTranslation.mockResolvedValue(cached());
    const { wrapper } = await mountView();
    const panel = () => wrapper.find('[data-testid="translate-scroll"]');
    return { wrapper, panel };
  }

  it("滚动后报出最上面露出来的是哪一段（viewing）；停在同一段上不重复报", async () => {
    const { wrapper, panel } = await mountWithSegments();
    let rows: Record<string, [number, number]> = {
      "0": [90, 150],
      "1": [150, 300],
      "2": [300, 350],
      "3": [350, 420],
    };
    stubPanel(() => rows);

    await panel().trigger("scroll");
    await eventFrame();
    expect(wrapper.emitted("viewing")?.[0]).toEqual([0]);

    // 读者往下滚：第 0 段滚出去了，第 1 段在最上面。
    rows = { "0": [-60, 0], "1": [0, 150], "2": [150, 220], "3": [220, 290] };
    await panel().trigger("scroll");
    await eventFrame();
    expect(wrapper.emitted("viewing")).toEqual([[0], [1]]);

    // 再滚一点，最上面的还是第 1 段：不重复报。
    rows = { "0": [-100, -40], "1": [-40, 130], "2": [130, 200], "3": [200, 270] };
    await panel().trigger("scroll");
    await eventFrame();
    expect(wrapper.emitted("viewing")).toEqual([[0], [1]]);
  });

  it("scrollToSegment：把那一段滚到面板顶端留一点空的地方；已经在那儿就不动", async () => {
    const { wrapper, panel } = await mountWithSegments();
    const scroller = panel().element as HTMLElement;
    const state = { top: 0 };
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => state.top,
      set: (value: number) => {
        state.top = value;
      },
    });
    // 滚动位置会让各段整体上移。
    stubPanel(() => ({
      "0": [40 - state.top, 100 - state.top],
      "1": [100 - state.top, 160 - state.top],
      "2": [160 - state.top, 230 - state.top],
      "3": [230 - state.top, 300 - state.top],
    }));

    (wrapper.vm as unknown as { scrollToSegment(i: number): void }).scrollToSegment(2);
    expect(state.top).toBe(48);
    // 再对齐同一段：不动。
    (wrapper.vm as unknown as { scrollToSegment(i: number): void }).scrollToSegment(2);
    expect(state.top).toBe(48);
    // 这次滚动是我们自己发起的：不报 viewing。
    await panel().trigger("scroll");
    await eventFrame();
    expect(wrapper.emitted("viewing")).toBeUndefined();
    // 没有这一段：什么都不做。
    (wrapper.vm as unknown as { scrollToSegment(i: number): void }).scrollToSegment(9);
    expect(state.top).toBe(48);
  });

  it("对齐之后那一段的上沿比留白线低了不到 1 像素（scrollTop 只能落整数）：仍然是这一段，不报成上一段", async () => {
    const { wrapper, panel } = await mountWithSegments();
    const scroller = panel().element as HTMLElement;
    const state = { top: 0 };
    // 浏览器会把 scrollTop 舍入到整数像素。
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => state.top,
      set: (value: number) => {
        state.top = Math.round(value);
      },
    });
    // 行高是小数（一行 22.4px 的那种）。
    stubPanel(() => ({
      "0": [100 - state.top, 160 - state.top],
      "1": [160 - state.top, 245.313 - state.top],
      "2": [245.313 - state.top, 308.188 - state.top],
      "3": [308.188 - state.top, 371.063 - state.top],
    }));

    (wrapper.vm as unknown as { scrollToSegment(i: number): void }).scrollToSegment(2);
    // 想滚 133.313，实际停在 133：第 2 段的上沿落在留白线（12px）下方 0.313px。
    expect(state.top).toBe(133);
    await panel().trigger("scroll");
    await eventFrame();
    // 这次滚动是我们自己发起的，最上面露出来的仍然是第 2 段：不报 viewing（更不能报成第 1 段）。
    expect(wrapper.emitted("viewing")).toBeUndefined();
  });

  it("容差只有 1 像素：上一段的底边明显还在留白线下面时，它仍然算最上面露出来的那一段", async () => {
    const { wrapper, panel } = await mountWithSegments();
    let rows: Record<string, [number, number]> = {
      "0": [88, 114],
      "1": [114, 180],
      "2": [180, 250],
      "3": [250, 320],
    };
    stubPanel(() => rows);

    // 面板顶端在 100px，留白线在 112px。第 0 段的底边比留白线低 2px：算它。
    await panel().trigger("scroll");
    await eventFrame();
    expect(wrapper.emitted("viewing")?.[0]).toEqual([0]);

    // 第 0 段的底边只比留白线低 0.9px（在容差里）：算第 1 段。
    rows = { "0": [80, 112.9], "1": [112.9, 180], "2": [180, 250], "3": [250, 320] };
    await panel().trigger("scroll");
    await eventFrame();
    expect(wrapper.emitted("viewing")).toEqual([[0], [1]]);
  });

  it("面板宽度变了（切「只看译文」、窗口缩放）：行重新折行后，刚才在最上面的那一段还在最上面", async () => {
    const state = { top: 0, wide: false };
    // 窄面板一行放得少，每段都高；宽面板同样的字占的行少，每段都矮。
    const heights = () => (state.wide ? [60, 90, 60, 60] : [60, 170, 120, 90]);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.getAttribute("data-testid") === "translate-scroll") {
        return {
          top: 100,
          bottom: 500,
          left: 0,
          right: 0,
          width: state.wide ? 800 : 300,
        } as DOMRect;
      }
      const index = Number(this.getAttribute("data-segment"));
      if (Number.isNaN(index)) {
        return rect(0, 0);
      }
      let top = 100;
      for (const height of heights().slice(0, index)) {
        top += height;
      }
      return rect(top - state.top, top + heights()[index] - state.top);
    });
    // 浏览器报尺寸变化的回调（jsdom 里没有 ResizeObserver）。组件是挂载时去找它的，所以要先备好。
    const resized: Array<() => void> = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resized.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );

    const { wrapper, panel } = await mountWithSegments();
    const scroller = panel().element as HTMLElement;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => state.top,
      set: (value: number) => {
        state.top = Math.round(value);
      },
    });

    const api = wrapper.vm as unknown as { scrollToSegment(i: number): void };
    /** 某一段的上沿离面板顶端多远。 */
    const offsetOf = (index: number) =>
      Math.round(
        (
          scroller.querySelector(`.segment-row[data-segment="${index}"]`) as HTMLElement
        ).getBoundingClientRect().top - scroller.getBoundingClientRect().top,
      );
    api.scrollToSegment(2);
    expect(state.top).toBe(218);
    expect(offsetOf(2)).toBe(12);

    // 变宽：没有任何人滚过面板，可第 2 段已经跑到面板上面看不见的地方了。
    state.wide = true;
    expect(offsetOf(2)).toBe(-68);
    // 内容变短，浏览器把 scrollTop 往回夹了一下，先冒出一个滚动事件。这是折行带来的，不是读者在滚：
    // 这时报出去的是折行后碰巧排在顶端的那一段，PDF 会被它带跑。不报。
    await panel().trigger("scroll");
    await eventFrame();
    expect(wrapper.emitted("viewing")).toBeUndefined();
    resized[0]();
    await flushPromises();
    // 变完又对回第 2 段：它的上沿仍在留白线上。
    expect(state.top).toBe(138);
    expect(offsetOf(2)).toBe(12);
    // 这次滚动是面板自己发起的：不报 viewing。
    await panel().trigger("scroll");
    await eventFrame();
    expect(wrapper.emitted("viewing")).toBeUndefined();

    // 只有高度变了、宽度没变（比如把窗口拉高）：不动。
    resized[0]();
    await flushPromises();
    expect(state.top).toBe(138);
  });

  it("点某一段：请阅读器把 PDF 滚到这一段（seek）；点的是重译按钮时不算", async () => {
    const { wrapper } = await mountWithSegments();

    await wrapper.find('.segment-row[data-segment="2"]').trigger("click");
    expect(wrapper.emitted("seek")?.[0]).toEqual([2]);
    await wrapper
      .find('.segment-row[data-segment="2"] [data-testid="translate-segment-retry"]')
      .trigger("click");
    expect(wrapper.emitted("seek")).toHaveLength(1);
    expect(mocks.retryTranslationSegment).toHaveBeenCalledWith(7, 2);
  });

  it("「排版保真」按钮：请阅读器切到按原版式覆盖的译文页（三期 R3/T1）", async () => {
    const { wrapper } = await mountWithSegments();
    await wrapper.find('[data-testid="translate-view-switch"]').trigger("click");
    expect(wrapper.emitted("switch-presentation")?.[0]).toEqual(["inplace"]);
  });

  it("autostart：一打开就自动开始整篇翻译；没有说 autostart 就只读缓存", async () => {
    mocks.getPaperTranslation.mockResolvedValue([]);
    const { wrapper } = await mountView({ autostart: true });
    await settle(wrapper);
    expect(fullText).toHaveBeenCalledTimes(1);
    expect(mocks.translatePaper).toHaveBeenCalledWith(7, "全文文本", expect.any(Function));

    vi.clearAllMocks();
    mocks.getTranslationConcurrency.mockResolvedValue(2);
    mocks.getPaperTranslation.mockResolvedValue([]);
    await mountView();
    expect(mocks.translatePaper).not.toHaveBeenCalled();
  });

  it("autostart 但这一篇已经全部译完：不重复发起", async () => {
    mocks.getPaperTranslation.mockResolvedValue([done(0), done(1)]);
    const { wrapper } = await mountView({ autostart: true });
    await settle(wrapper);
    expect(mocks.translatePaper).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="translate-start"]').text()).toBe("已全部译完");
  });
});
