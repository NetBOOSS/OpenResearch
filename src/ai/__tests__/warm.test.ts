import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KEEP_WARM_INTERVAL_MS, MIN_PING_GAP_MS, startModelWarmUp } from "../warm";
import { warmModel } from "../../api/chat";

const mocks = vi.hoisted(() => ({
  getCurrentWindow: vi.fn(),
  onFocusChanged: vi.fn(),
  unlisten: vi.fn(),
}));

vi.mock("../../api/chat", () => ({ warmModel: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: mocks.getCurrentWindow,
}));

type FocusHandler = (event: { payload: boolean }) => void;
/** Tauri 那头登记的焦点回调：测试里用它模拟窗口获得 / 失去焦点。 */
let focusHandler: FocusHandler | null = null;

function focusChanged(focused: boolean) {
  focusHandler?.({ payload: focused });
}

const pings = () => vi.mocked(warmModel).mock.calls.length;
const MINUTE = 60 * 1000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-25T10:00:00Z"));
  vi.clearAllMocks();
  focusHandler = null;
  mocks.onFocusChanged.mockImplementation(async (handler: FocusHandler) => {
    focusHandler = handler;
    return mocks.unlisten;
  });
  mocks.getCurrentWindow.mockImplementation(() => ({ onFocusChanged: mocks.onFocusChanged }));
  vi.mocked(warmModel).mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("本地模型预热与保温（T6.1）", () => {
  it("打开文献就预热一次", () => {
    startModelWarmUp();
    expect(pings()).toBe(1);
  });

  it("保温间隔短于本地服务 10 分钟的闲置回收时间", () => {
    expect(KEEP_WARM_INTERVAL_MS).toBeLessThan(10 * MINUTE);
  });

  it("在前台期间每隔一个间隔再热一次", () => {
    startModelWarmUp();
    vi.advanceTimersByTime(KEEP_WARM_INTERVAL_MS - 1000);
    expect(pings()).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(pings()).toBe(2);
    vi.advanceTimersByTime(KEEP_WARM_INTERVAL_MS);
    expect(pings()).toBe(3);
  });

  it("切到后台就停；回到前台立刻热一次，再续上", async () => {
    startModelWarmUp();
    await Promise.resolve(); // 焦点订阅到位
    focusChanged(false);
    vi.advanceTimersByTime(30 * MINUTE);
    expect(pings()).toBe(1);

    focusChanged(true);
    expect(pings()).toBe(2);
    vi.advanceTimersByTime(KEEP_WARM_INTERVAL_MS);
    expect(pings()).toBe(3);
  });

  it("焦点来回切、刚热过就不重复发", async () => {
    startModelWarmUp();
    await Promise.resolve();
    vi.advanceTimersByTime(MIN_PING_GAP_MS - 1000);
    focusChanged(false);
    focusChanged(true);
    expect(pings()).toBe(1);
    // 间隔够了才发。
    vi.advanceTimersByTime(1000);
    focusChanged(false);
    focusChanged(true);
    expect(pings()).toBe(2);
  });

  it("离开阅读器后不再发（定时器清掉、焦点事件也不再理会），并退订", async () => {
    const stop = startModelWarmUp();
    await Promise.resolve();
    // 此刻窗口还在前台、保温定时器还在走：停止必须把它清掉。
    stop();
    expect(mocks.unlisten).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(30 * MINUTE);
    focusChanged(false);
    focusChanged(true);
    vi.advanceTimersByTime(30 * MINUTE);
    expect(pings()).toBe(1);
  });

  it("订阅还没到手就停止：到手后立刻退订", async () => {
    /** 订阅的「到手」由测试说了算：先攥着 resolve，等停止之后再放行。 */
    const subscription: ((unlisten: () => void) => void)[] = [];
    mocks.onFocusChanged.mockImplementation(
      () =>
        new Promise<() => void>((resolve) => {
          subscription.push(resolve);
        }),
    );
    const stop = startModelWarmUp();
    stop();
    subscription[0]?.(mocks.unlisten);
    await Promise.resolve();
    expect(mocks.unlisten).toHaveBeenCalledTimes(1);
    focusHandler = null;
  });

  it("一次预热失败不算事，下一次照常发（也不留下未处理的异常）", () => {
    vi.mocked(warmModel).mockRejectedValueOnce(new Error("本地服务没开"));
    startModelWarmUp();
    vi.advanceTimersByTime(KEEP_WARM_INTERVAL_MS);
    expect(pings()).toBe(2);
  });

  it("没有 Tauri 环境（浏览器里开发）：拿不到焦点事件，也照常按间隔保温", () => {
    mocks.getCurrentWindow.mockImplementation(() => {
      throw new TypeError("window.__TAURI_INTERNALS__ is undefined");
    });
    expect(() => startModelWarmUp()).not.toThrow();
    vi.advanceTimersByTime(KEEP_WARM_INTERVAL_MS);
    expect(pings()).toBe(2);
  });
});
