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

describe("PageCacheSettings（二期 E0）", () => {
  it("收起时一行状态；展开后是已补 / 失败 / 剩余、最近一次错误和操作按钮", async () => {
    mocks.papersMissingPageTexts.mockResolvedValue([{ id: 1 }, { id: 2 }, { id: 3 }]);
    const wrapper = mount(PageCacheSettings);
    await flushPromises();
    expect(wrapper.find('[data-testid="page-cache-body"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="page-cache-summary"]').text()).toBe("待补 3 篇");

    await wrapper.find('[data-testid="page-cache-toggle"]').trigger("click");
    pageCache.status = "running";
    pageCache.currentTitle = "正在补的一篇";
    pageCache.filled = 2;
    pageCache.failed = 1;
    pageCache.error = "「坏的一篇」补齐失败：Invalid PDF";
    await flushPromises();

    expect(wrapper.find('[data-testid="page-cache-summary"]').text()).toBe("补齐中：正在补的一篇");
    expect(wrapper.find('[data-testid="page-cache-progress"]').text()).toBe(
      "已补 2 篇 · 失败 1 篇 · 剩余 3 篇",
    );
    expect(wrapper.find('[data-testid="page-cache-error"]').text()).toContain("坏的一篇");
    expect(wrapper.find('[data-testid="page-cache-pause"]').exists()).toBe(true);
  });

  it("补完了但有几篇补不了：不写成「没有待补齐的文献」，还能再补一次", async () => {
    pageCache.status = "done";
    pageCache.filled = 5;
    pageCache.failed = 3;
    const wrapper = mount(PageCacheSettings);
    await flushPromises();

    const summary = wrapper.find('[data-testid="page-cache-summary"]').text();
    expect(summary).toContain("3 篇补不了");
    expect(summary).not.toContain("没有待补齐");

    await wrapper.find('[data-testid="page-cache-toggle"]').trigger("click");
    expect(wrapper.find('[data-testid="page-cache-resume"]').text()).toBe("立即补齐");
  });

  it("全部补完：如实说没有待补的了", async () => {
    pageCache.status = "done";
    const wrapper = mount(PageCacheSettings);
    await flushPromises();
    expect(wrapper.find('[data-testid="page-cache-summary"]').text()).toBe("没有待补齐的文献");
  });
});
