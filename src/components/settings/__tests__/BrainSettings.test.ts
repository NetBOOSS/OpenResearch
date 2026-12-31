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
  kgSetBrainAutoDigest: vi.fn(),
}));

vi.mock("../../../api/brain", () => ({
  kgBrainStatus: mocks.kgBrainStatus,
  kgSetBrainAuto: mocks.kgSetBrainAuto,
  kgSetBrainQueuePaused: mocks.kgSetBrainQueuePaused,
  kgRetryFailedExtractions: mocks.kgRetryFailedExtractions,
  kgSetBrainBackfillZh: mocks.kgSetBrainBackfillZh,
  kgSetBrainAutoDigest: mocks.kgSetBrainAutoDigest,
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
    zhTotal: 0,
    zhDone: 0,
    zhBatches: 0,
    zhBatch: 0,
    // v0.4.7 起两个开关缺省都关：知识图谱 / 脉络要点默认不自动抽取。
    autoDigest: false,
    autoExtract: false,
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
  mocks.kgSetBrainAutoDigest.mockResolvedValue(undefined);
});

afterEach(async () => {
  await dropTimer();
});

describe("BrainSettings（四期 M1：进度 + 暂停/继续 + 自动开关 + 失败重抽）", () => {
  it("说明句固定，进度是 X/Y 篇", async () => {
    mocks.kgBrainStatus.mockResolvedValue(status({ done: 2, pending: 1 }));
    const wrapper = await open();
    expect(wrapper.find('[data-testid="brain-desc"]').text()).toBe(
      "文献的知识图谱（科研大脑的数据来源，用来回答「这几篇方法之间什么关系」这类问题）默认不自动抽取：在文献的「知识」或「脉络」页点「立即抽取」才跑。打开「自动抽取新文献」后，导入和打开过的文献才在后台自动整理，可暂停。",
    );
    expect(wrapper.find('[data-testid="brain-summary"]').text()).toBe(
      "已抽取 2 / 3 篇，1 篇排队中，自动抽取已关，手动点的篇照常抽",
    );
    expect(wrapper.find('[data-testid="brain-progress"]').attributes("aria-valuenow")).toBe("67");
  });

  it("自动抽取开着时（库里存了 on）：排队就是排队，不多那句；勾选框勾着", async () => {
    mocks.kgBrainStatus.mockResolvedValue(status({ done: 2, pending: 1, autoExtract: true }));
    const wrapper = await open();
    expect(wrapper.find('[data-testid="brain-summary"]').text()).toBe(
      "已抽取 2 / 3 篇，1 篇排队中",
    );
    expect(
      (wrapper.find('[data-testid="brain-auto"] input').element as HTMLInputElement).checked,
    ).toBe(true);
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

  it("自动抽取开关缺省不勾、发布尔；没有失败时重抽按钮不出现，有失败才出现并列出失败篇", async () => {
    const wrapper = await open();
    expect(wrapper.find('[data-testid="brain-retry"]').exists()).toBe(false);
    expect(
      (wrapper.find('[data-testid="brain-auto"] input').element as HTMLInputElement).checked,
    ).toBe(false);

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

    // 开关是翻转语义：初始关（v0.4.7 缺省不自动抽取），点一下发 true；拨完重读一次总览。
    const readsBefore = mocks.kgBrainStatus.mock.calls.length;
    await wrapper.find('[data-testid="brain-auto"] input').trigger("change");
    await flushPromises();
    expect(mocks.kgSetBrainAuto).toHaveBeenCalledWith(true);
    expect(mocks.kgBrainStatus.mock.calls.length).toBeGreaterThanOrEqual(readsBefore + 1);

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

  it("补译名进度条（五期 B1/B2）：已完成 / 总数、正在翻第 k 批；跑完停在 100%", async () => {
    // 从没跑过（没有底数）：不摆进度条。
    const fresh = await open();
    expect(fresh.find('[data-testid="brain-zh-bar"]').exists()).toBe(false);
    fresh.unmount();

    // 起始：总数是开关打开那一刻记下的 94（3 批），一个还没翻。
    mocks.kgBrainStatus.mockResolvedValue(
      status({ zhRunning: true, zhPending: 94, zhTotal: 94, zhDone: 0, zhBatches: 3, zhBatch: 1 }),
    );
    const wrapper = await open();
    const summary = () => wrapper.find('[data-testid="brain-zh-summary"]');
    const batch = () => wrapper.find('[data-testid="brain-zh-batch"]');
    const bar = () => wrapper.find('[data-testid="brain-zh-bar"]');
    const fill = () => bar().find(".progress-fill").attributes("style") ?? "";
    expect(summary().text()).toContain("译名 已完成 0 / 94");
    expect(batch().text()).toBe("正在翻第 1 / 3 批");
    expect(bar().attributes("aria-valuenow")).toBe("0");
    expect(fill()).toContain("width: 0%");

    // 中途：头一批有两个名字没翻出来，已完成 38（不足一批），第二批已经在翻。
    // 批次序号是后端记的（每开翻一批加一），不是拿 38 ÷ 40 折算出来的「第 1 批」。
    mocks.kgBrainStatus.mockResolvedValue(
      status({ zhRunning: true, zhPending: 56, zhTotal: 94, zhDone: 38, zhBatches: 3, zhBatch: 2 }),
    );
    await new Promise((resolve) => setTimeout(resolve, 2100)); // 等轮询刷新
    await flushPromises();
    expect(summary().text()).toContain("译名 已完成 38 / 94");
    expect(batch().text()).toBe("正在翻第 2 / 3 批");
    expect(bar().attributes("aria-valuenow")).toBe("40");
    expect(fill()).toContain("width: 40%");

    // 后端还没报批次序号（0）时兜底报第 1 批，不出现「第 0 批」。
    mocks.kgBrainStatus.mockResolvedValue(
      status({ zhRunning: true, zhPending: 94, zhTotal: 94, zhDone: 0, zhBatches: 3, zhBatch: 0 }),
    );
    await new Promise((resolve) => setTimeout(resolve, 2100)); // 等轮询刷新
    await flushPromises();
    expect(batch().text()).toBe("正在翻第 1 / 3 批");

    // 完成：94 / 94，停在 100%，不再报批次；按钮与「译名剩」收起，话留下。
    const note = "译名已补齐；14 个名字没有通行译名，保留原文";
    mocks.kgBrainStatus.mockResolvedValue(
      status({
        zhRunning: false,
        zhPending: 0,
        zhTotal: 94,
        zhDone: 94,
        zhBatches: 3,
        zhNote: note,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 2100)); // 等轮询刷新
    await flushPromises();
    expect(summary().text()).toContain("译名 已完成 94 / 94");
    expect(batch().exists()).toBe(false);
    expect(bar().attributes("aria-valuenow")).toBe("100");
    expect(fill()).toContain("width: 100%");
    expect(wrapper.find('[data-testid="brain-backfill-zh"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="brain-zh-progress"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="brain-zh-note"]').text()).toBe(`补译名：${note}`);
  }, 15_000); // 三次等轮询刷新（每次 2.1s）超过默认的 5s

  it("「自动生成要点」（五期 E-2/F6）：勾选框以总览里的开关为准，缺省不勾（v0.4.7）", async () => {
    const on = await open();
    const box = on.find('[data-testid="brain-auto-digest"] input');
    expect(on.find('[data-testid="brain-auto-digest"]').text()).toBe("自动生成要点");
    expect((box.element as HTMLInputElement).checked).toBe(false);
    on.unmount();

    // 库里存的是开（读者打开过）：勾选框是勾的。
    mocks.kgBrainStatus.mockResolvedValue(status({ autoDigest: true }));
    const checked = await open();
    expect(
      (checked.find('[data-testid="brain-auto-digest"] input').element as HTMLInputElement).checked,
    ).toBe(true);
    checked.unmount();

    // 库里存的是关：重新打开设置页，勾选框是不勾的。
    mocks.kgBrainStatus.mockResolvedValue(status({ autoDigest: false }));
    const off = await open();
    expect(
      (off.find('[data-testid="brain-auto-digest"] input').element as HTMLInputElement).checked,
    ).toBe(false);
  });

  it("拨一下「自动生成要点」：发命令、转告设置页（changed）", async () => {
    mocks.kgBrainStatus.mockResolvedValue(status({ autoDigest: true }));
    const wrapper = await open();
    await wrapper.find('[data-testid="brain-auto-digest"] input').setValue(false);
    await flushPromises();
    expect(mocks.kgSetBrainAutoDigest).toHaveBeenCalledTimes(1);
    expect(mocks.kgSetBrainAutoDigest).toHaveBeenCalledWith(false);
    // 脉络页的状态行据此改口：设置页要转告 App。
    expect(wrapper.emitted("changed")).toHaveLength(1);

    mocks.kgSetBrainAutoDigest.mockClear();
    await wrapper.find('[data-testid="brain-auto-digest"] input').setValue(true);
    await flushPromises();
    expect(mocks.kgSetBrainAutoDigest).toHaveBeenCalledWith(true);
    expect(wrapper.emitted("changed")).toHaveLength(2);
  });

  it("「自动生成要点」没拨成：勾回去、报错，不转告", async () => {
    mocks.kgBrainStatus.mockResolvedValue(status({ autoDigest: true }));
    mocks.kgSetBrainAutoDigest.mockRejectedValue(new Error("库正忙"));
    const wrapper = await open();
    await wrapper.find('[data-testid="brain-auto-digest"] input').setValue(false);
    await flushPromises();
    expect(
      (wrapper.find('[data-testid="brain-auto-digest"] input').element as HTMLInputElement).checked,
    ).toBe(true);
    expect(wrapper.find('[data-testid="brain-error"]').text()).toContain("库正忙");
    expect(wrapper.emitted("changed")).toBeUndefined();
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
