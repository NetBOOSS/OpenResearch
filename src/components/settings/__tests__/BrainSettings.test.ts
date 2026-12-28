import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import BrainSettings from "../BrainSettings.vue";
import type { BrainStatus } from "../../../api/brain";

const mocks = vi.hoisted(() => ({
  kgBrainStatus: vi.fn(),
  kgSetBrainAuto: vi.fn(),
  kgSetBrainQueuePaused: vi.fn(),
  kgRetryFailedExtractions: vi.fn(),
  kgSetBrainBackfillZh: vi.fn(),
}));

vi.mock("../../../api/brain", () => ({
  kgBrainStatus: mocks.kgBrainStatus,
  kgSetBrainAuto: mocks.kgSetBrainAuto,
  kgSetBrainQueuePaused: mocks.kgSetBrainQueuePaused,
  kgRetryFailedExtractions: mocks.kgRetryFailedExtractions,
  kgSetBrainBackfillZh: mocks.kgSetBrainBackfillZh,
  kgExtractPaperNow: vi.fn(),
  kgPaperSubgraph: vi.fn(),
  kgLibraryGraph: vi.fn(),
}));

enableAutoUnmount(afterEach);

function status(partial: Partial<BrainStatus>): BrainStatus {
  return {
    pending: 0,
    running: 0,
    done: 0,
    failed: 0,
    notEnqueued: 0,
    current: null,
    failedPapers: [],
    totalTriples: 0,
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    zhRunning: false,
    zhPending: 0,
    zhNote: "",
    ...partial,
  };
}

async function open() {
  const wrapper = mount(BrainSettings, { attachTo: document.body });
  await flushPromises();
  return wrapper;
}

/** 轮询的 setInterval 在 jsdom 里会挂起用例；跑完一轮就清掉。 */
function dropTimer() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.kgBrainStatus.mockResolvedValue(status({}));
  mocks.kgSetBrainAuto.mockResolvedValue(undefined);
  mocks.kgSetBrainQueuePaused.mockResolvedValue(undefined);
  mocks.kgRetryFailedExtractions.mockResolvedValue(0);
  mocks.kgSetBrainBackfillZh.mockResolvedValue(undefined);
});

afterEach(async () => {
  await dropTimer();
});

describe("BrainSettings（四期 M1：进度 + 暂停/继续 + 自动开关 + 失败重抽）", () => {
  it("说明句固定，进度是 X/Y 篇", async () => {
    mocks.kgBrainStatus.mockResolvedValue(status({ done: 2, pending: 1 }));
    const wrapper = await open();
    expect(wrapper.find('[data-testid="brain-desc"]').text()).toBe(
      "打开过的文献会在后台自动整理成知识图谱（科研大脑的数据来源），用来回答「这几篇方法之间什么关系」这类问题。后台自动进行，可暂停。",
    );
    expect(wrapper.find('[data-testid="brain-summary"]').text()).toBe(
      "已抽取 2 / 3 篇，1 篇排队中",
    );
    expect(wrapper.find('[data-testid="brain-progress"]').attributes("aria-valuenow")).toBe("67");
  });

  it("正在抽的篇写到状态行里（题名 + 段进度）", async () => {
    mocks.kgBrainStatus.mockResolvedValue(
      status({
        done: 1,
        running: 1,
        current: { paperId: 8, title: "Grounding", segmentsDone: 12, segmentsTotal: 37 },
      }),
    );
    const wrapper = await open();
    expect(wrapper.find('[data-testid="brain-summary"]').text()).toBe(
      "已抽取 1 / 2 篇，正在抽《Grounding》第 12/37 段",
    );
  });

  it("暂停按钮：发命令、翻面、读数变「已暂停」；继续再翻回来", async () => {
    const wrapper = await open();
    expect(wrapper.find('[data-testid="brain-pause"]').text()).toBe("暂停");
    expect(wrapper.find('[data-testid="brain-meta"]').text()).toBe("100%");

    await wrapper.find('[data-testid="brain-pause"]').trigger("click");
    await flushPromises();
    expect(mocks.kgSetBrainQueuePaused).toHaveBeenCalledWith(true);
    expect(wrapper.find('[data-testid="brain-pause"]').text()).toBe("继续");
    expect(wrapper.find('[data-testid="brain-meta"]').text()).toBe("已暂停");

    await wrapper.find('[data-testid="brain-pause"]').trigger("click");
    await flushPromises();
    expect(mocks.kgSetBrainQueuePaused).toHaveBeenCalledWith(false);
    expect(wrapper.find('[data-testid="brain-pause"]').text()).toBe("暂停");
  });

  it("自动抽取开关发布尔；没有失败时重抽按钮不出现，有失败才出现并列出失败篇", async () => {
    const wrapper = await open();
    expect(wrapper.find('[data-testid="brain-retry"]').exists()).toBe(false);

    mocks.kgBrainStatus.mockResolvedValue(
      status({
        done: 1,
        failed: 2,
        failedPapers: [
          { paperId: 9, title: "Evidential", error: "段 3 两次调用都失败：超时" },
          { paperId: 12, title: "别的论文", error: "网络错误" },
        ],
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 2100)); // 等轮询刷新
    await flushPromises();
    expect(wrapper.find('[data-testid="brain-retry"]').exists()).toBe(true);
    const failed = wrapper.findAll('[data-testid="brain-failed-paper"]');
    expect(failed.map((node) => node.text())).toEqual([
      "《Evidential》抽取失败",
      "《别的论文》抽取失败",
    ]);
    expect(wrapper.find('[data-testid="brain-summary"]').text()).toContain("2 篇失败");

    // 开关是翻转语义：初始开，点一下发 false。
    await wrapper.find('[data-testid="brain-auto"] input').trigger("change");
    await flushPromises();
    expect(mocks.kgSetBrainAuto).toHaveBeenCalledWith(false);

    await wrapper.find('[data-testid="brain-retry"]').trigger("click");
    await flushPromises();
    expect(mocks.kgRetryFailedExtractions).toHaveBeenCalled();
  });

  it("补中文译名（UX1/G3）：界面只发开 / 关，进度与「跑完 / 停下的话」都读状态", async () => {
    // 名字都补齐、也没在跑：不摆这两个控件。
    const quiet = await open();
    expect(quiet.find('[data-testid="brain-backfill-zh"]').exists()).toBe(false);
    expect(quiet.find('[data-testid="brain-zh-progress"]').exists()).toBe(false);
    quiet.unmount();

    // 有名字没译：按钮与进度都读自状态；点一下发「开」，worker 在 Rust 侧接手。
    mocks.kgBrainStatus.mockResolvedValue(status({ zhPending: 1219 }));
    const wrapper = await open();
    expect(wrapper.find('[data-testid="brain-backfill-zh"]').text()).toBe("补中文译名");
    expect(wrapper.find('[data-testid="brain-zh-progress"]').text()).toBe("译名剩 1219");

    mocks.kgBrainStatus.mockResolvedValue(status({ zhRunning: true, zhPending: 1139 }));
    await wrapper.find('[data-testid="brain-backfill-zh"]').trigger("click");
    await flushPromises();
    expect(mocks.kgSetBrainBackfillZh).toHaveBeenLastCalledWith(true);
    expect(wrapper.find('[data-testid="brain-backfill-zh"]').text()).toBe("暂停补译名");
    expect(wrapper.find('[data-testid="brain-zh-progress"]').text()).toBe("译名剩 1139");

    // 再点：发「关」= 暂停。worker 自己收尾后留下话，轮询读到就显示出来。
    await wrapper.find('[data-testid="brain-backfill-zh"]').trigger("click");
    await flushPromises();
    expect(mocks.kgSetBrainBackfillZh).toHaveBeenLastCalledWith(false);
    const note = "剩下 5 个名字这一批没翻出译名，已停下；再点一次可重试";
    mocks.kgBrainStatus.mockResolvedValue(status({ zhPending: 5, zhNote: note }));
    await new Promise((resolve) => setTimeout(resolve, 2100)); // 等轮询刷新
    await flushPromises();
    expect(wrapper.find('[data-testid="brain-backfill-zh"]').text()).toBe("补中文译名");
    expect(wrapper.find('[data-testid="brain-zh-note"]').text()).toBe(`补译名：${note}`);

    // 命令本身失败：错误行可见。
    mocks.kgSetBrainBackfillZh.mockRejectedValueOnce(new Error("没有启用中的模型配置"));
    await wrapper.find('[data-testid="brain-backfill-zh"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="brain-error"]').text()).toContain("没有启用中的模型配置");
  });

  it("命令不可用（浏览器调试）：显示错误、不再轮询", async () => {
    mocks.kgBrainStatus.mockRejectedValue(new Error("invoke 只在应用里可用"));
    const wrapper = await open();
    await flushPromises();
    expect(wrapper.find('[data-testid="brain-error"]').text()).toContain("invoke 只在应用里可用");
    const calls = mocks.kgBrainStatus.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 2200));
    expect(mocks.kgBrainStatus.mock.calls.length).toBe(calls);
  });
});
