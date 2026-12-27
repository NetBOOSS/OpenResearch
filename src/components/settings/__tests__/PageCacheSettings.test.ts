import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import PageCacheSettings from "../PageCacheSettings.vue";
import { pageCache } from "../../../reader/backfill";

const mocks = vi.hoisted(() => ({
  papersMissingPageTexts: vi.fn(),
  readPaper: vi.fn(),
  savePageTexts: vi.fn(),
}));

vi.mock("../../../api/library", () => ({
  papersMissingPageTexts: mocks.papersMissingPageTexts,
  readPaper: mocks.readPaper,
  savePageTexts: mocks.savePageTexts,
}));

enableAutoUnmount(afterEach);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.papersMissingPageTexts.mockResolvedValue([]);
  pageCache.status = "idle";
  pageCache.filled = 0;
  pageCache.failed = 0;
  pageCache.remaining = 0;
  pageCache.currentTitle = "";
  pageCache.error = "";
  pageCache.pausedFlag = false;
});

type Wrapper = ReturnType<typeof mount>;

const text = (wrapper: Wrapper, testId: string) => wrapper.find(`[data-testid="${testId}"]`).text();

/** 进度条的两个读数：无障碍属性和填充宽度。 */
function progress(wrapper: Wrapper): { now: string; width: string } {
  const bar = wrapper.find('[data-testid="page-cache-progress"]');
  return {
    now: bar.attributes("aria-valuenow") ?? "",
    width: bar.find(".progress-fill").attributes("style") ?? "",
  };
}

async function open() {
  const wrapper = mount(PageCacheSettings);
  await flushPromises();
  return wrapper;
}

describe("PageCacheSettings（R5/C4 起：大白话说明句 + 状态行 + 进度条 + 暂停 / 继续 + 读数）", () => {
  it("固定的大白话说明句一直在：不用「缓存 / 补齐」这类术语（owner 意见 12）", async () => {
    mocks.papersMissingPageTexts.mockResolvedValue([{ id: 1 }]);
    const wrapper = await open();
    expect(text(wrapper, "page-cache-desc")).toBe(
      "为还没打开过的文献提前保存每页文字，这样全文检索能搜到它们、科研助手也能读它们的原文。后台自动进行，可暂停。",
    );
  });

  it("还没开始：写明要处理几篇，进度条是空的，按钮是「立即处理」", async () => {
    mocks.papersMissingPageTexts.mockResolvedValue([{ id: 1 }, { id: 2 }, { id: 3 }]);
    const wrapper = await open();

    expect(text(wrapper, "page-cache-summary")).toBe("还没开始，要处理 3 篇");
    expect(progress(wrapper)).toEqual({ now: "0", width: "width: 0%;" });
    expect(text(wrapper, "page-cache-meta")).toBe("");
    expect(text(wrapper, "page-cache-resume")).toBe("立即处理");
    expect(wrapper.find('[data-testid="page-cache-pause"]').exists()).toBe(false);
  });

  it("进行中：已处理 / 总数、进度条、百分比都对得上；写着正在处理哪一篇和最近的错误；能暂停", async () => {
    pageCache.status = "running";
    pageCache.currentTitle = "正在处理的一篇";
    pageCache.filled = 2;
    pageCache.failed = 1;
    pageCache.remaining = 3;
    pageCache.error = "「坏的一篇」没能处理：Invalid PDF";
    const wrapper = await open();

    expect(text(wrapper, "page-cache-summary")).toBe("进行中 3 / 6 篇");
    expect(progress(wrapper)).toEqual({ now: "50", width: "width: 50%;" });
    expect(text(wrapper, "page-cache-meta")).toBe("50%");
    expect(text(wrapper, "page-cache-current")).toBe("正在处理：正在处理的一篇");
    expect(text(wrapper, "page-cache-error")).toContain("坏的一篇");
    expect(text(wrapper, "page-cache-pause")).toBe("暂停");
    expect(wrapper.find('[data-testid="page-cache-resume"]').exists()).toBe(false);
  });

  it("点「暂停」停得下来；暂停后读数写「已暂停」，按钮换成「继续」，点了接着处理", async () => {
    pageCache.status = "running";
    pageCache.filled = 2;
    pageCache.remaining = 4;
    const wrapper = await open();

    await wrapper.find('[data-testid="page-cache-pause"]').trigger("click");
    expect(pageCache.pausedFlag).toBe(true);

    pageCache.status = "paused";
    await flushPromises();
    expect(text(wrapper, "page-cache-meta")).toBe("已暂停");
    expect(text(wrapper, "page-cache-summary")).toBe("已暂停 2 / 6 篇");
    expect(text(wrapper, "page-cache-resume")).toBe("继续");

    // 继续 = 再跑一轮（替身返回空列表：这一轮没有要处理的，直接结束）。
    mocks.papersMissingPageTexts.mockResolvedValue([]);
    await wrapper.find('[data-testid="page-cache-resume"]').trigger("click");
    await flushPromises();
    expect(pageCache.pausedFlag).toBe(false);
    expect(mocks.papersMissingPageTexts).toHaveBeenCalled();
    expect(pageCache.status).toBe("done");
  });

  it("处理完了但有几篇处理不了：不写成「都处理完了」，还能再来一次", async () => {
    pageCache.status = "done";
    pageCache.filled = 5;
    pageCache.failed = 3;
    const wrapper = await open();

    const summary = text(wrapper, "page-cache-summary");
    expect(summary).toContain("处理完 5 篇");
    expect(summary).toContain("3 篇处理不了");
    expect(text(wrapper, "page-cache-meta")).toBe("有处理不了的");
    expect(progress(wrapper).now).toBe("100");
    expect(text(wrapper, "page-cache-resume")).toBe("立即处理");
  });

  it("全部处理完：如实说没有要处理的了，进度条走满", async () => {
    pageCache.status = "done";
    const wrapper = await open();
    expect(text(wrapper, "page-cache-summary")).toBe("都处理完了，没有要处理的文献");
    expect(text(wrapper, "page-cache-meta")).toBe("已完成");
    expect(progress(wrapper)).toEqual({ now: "100", width: "width: 100%;" });
  });

  it("读不到状态（没连上应用命令）：写「还没开始」，进度条是空的，不假装走满", async () => {
    mocks.papersMissingPageTexts.mockRejectedValue("no ipc");
    const wrapper = await open();
    expect(text(wrapper, "page-cache-summary")).toBe("还没开始");
    expect(progress(wrapper)).toEqual({ now: "0", width: "width: 0%;" });
    expect(text(wrapper, "page-cache-meta")).toBe("");
    // 读不到也能手动来一次。
    expect(text(wrapper, "page-cache-resume")).toBe("立即处理");
  });

  it("不可用：写明原因", async () => {
    pageCache.status = "unavailable";
    const wrapper = await open();
    expect(text(wrapper, "page-cache-summary")).toBe("不可用（没连上应用命令）");
    expect(text(wrapper, "page-cache-meta")).toBe("不可用");
  });
});
