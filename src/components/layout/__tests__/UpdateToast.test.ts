import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import UpdateToast from "../UpdateToast.vue";
import { BUILD_VERSION } from "../../../api/updater";
import {
  checkForUpdates,
  checkSilentlyOnStartup,
  installUpdate,
  resetUpdater,
  updater,
} from "../../../updater/store";

enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({
  checkForUpdate: vi.fn(),
  isDebugBuild: vi.fn(),
}));

vi.mock("../../../api/updater", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/updater")>();
  return { ...actual, checkForUpdate: mocks.checkForUpdate, isDebugBuild: mocks.isDebugBuild };
});

type Report = (
  phase: "downloading" | "installing",
  downloaded: number,
  total: number | null,
) => void;

function fakeUpdate(version = "0.2.0", script?: (report: Report) => void | Promise<void>) {
  return {
    version,
    currentVersion: BUILD_VERSION,
    notes: "",
    install: vi.fn(async (onProgress?: Report) => {
      await script?.(onProgress ?? (() => undefined));
    }),
  };
}

/** 挂上提示条，并让一次静默检查发现新版本。 */
async function openWithUpdate(script?: (report: Report) => void | Promise<void>) {
  const update = fakeUpdate("0.2.0", script);
  mocks.checkForUpdate.mockResolvedValue(update);
  const wrapper = mount(UpdateToast);
  await checkSilentlyOnStartup();
  await flushPromises();
  return { wrapper, update };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetUpdater();
  mocks.isDebugBuild.mockResolvedValue(false);
});

describe("UpdateToast：右下角的更新提示（R2/T3）", () => {
  it("没有新版本时不出现", async () => {
    mocks.checkForUpdate.mockResolvedValue(null);
    const wrapper = mount(UpdateToast);
    await checkSilentlyOnStartup();
    await flushPromises();
    expect(wrapper.find('[data-testid="update-toast"]').exists()).toBe(false);
  });

  it("静默检查发现新版本：出现，写着新旧版本号；只是提示，不去下载", async () => {
    const { wrapper, update } = await openWithUpdate();
    const toast = wrapper.find('[data-testid="update-toast"]');
    expect(toast.exists()).toBe(true);
    expect(toast.text()).toContain("发现新版本 0.2.0");
    expect(toast.text()).toContain(BUILD_VERSION);
    expect(toast.find('[data-testid="update-toast-install"]').exists()).toBe(true);
    expect(toast.find('[data-testid="update-toast-dismiss"]').exists()).toBe(true);
    expect(update.install).not.toHaveBeenCalled();
  });

  it("点「稍后」收起；新版本还在，设置页里照样能装", async () => {
    const { wrapper } = await openWithUpdate();
    await wrapper.find('[data-testid="update-toast-dismiss"]').trigger("click");
    expect(wrapper.find('[data-testid="update-toast"]').exists()).toBe(false);
    expect(updater.status).toBe("available");
  });

  it("点「下载并安装」：提示条里显示进度，装完变成「已安装，重启后生效」", async () => {
    // 让下载挂在半路直到放行：这样抓得到「下载中」的一瞬。
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { wrapper } = await openWithUpdate(async (report) => {
      report("downloading", 2_000_000, 4_000_000);
      await gate;
      report("installing", 4_000_000, 4_000_000);
    });

    await wrapper.find('[data-testid="update-toast-install"]').trigger("click");
    await flushPromises();
    let toast = wrapper.find('[data-testid="update-toast"]');
    expect(toast.text()).toContain("正在下载新版本 0.2.0");
    expect(toast.text()).toContain("50%");
    // 下载、安装进行中不能点第二次，也没有「稍后」可点。
    expect(wrapper.find('[data-testid="update-toast-install"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="update-toast-dismiss"]').exists()).toBe(false);

    release();
    await flushPromises();
    toast = wrapper.find('[data-testid="update-toast"]');
    expect(toast.text()).toContain("已安装 0.2.0");
    expect(toast.text()).toContain("重启应用后生效");
    await wrapper.find('[data-testid="update-toast-dismiss"]').trigger("click");
    expect(wrapper.find('[data-testid="update-toast"]').exists()).toBe(false);
  });

  it("从设置页里查到的新版本不弹提示条（那里已经写了）", async () => {
    mocks.checkForUpdate.mockResolvedValue(fakeUpdate("0.2.0"));
    const wrapper = mount(UpdateToast);
    await checkForUpdates();
    await flushPromises();
    expect(updater.status).toBe("available");
    expect(wrapper.find('[data-testid="update-toast"]').exists()).toBe(false);
  });

  it("安装失败：提示条里写明原因，「下载并安装」还能点", async () => {
    const { wrapper, update } = await openWithUpdate(() => {
      throw new Error("signature mismatch");
    });
    await wrapper.find('[data-testid="update-toast-install"]').trigger("click");
    await flushPromises();
    expect(update.install).toHaveBeenCalledTimes(1);
    const toast = wrapper.find('[data-testid="update-toast"]');
    expect(toast.exists()).toBe(true);
    expect(toast.text()).toContain("安装失败：signature mismatch");
    expect(wrapper.find('[data-testid="update-toast-install"]').exists()).toBe(true);
  });

  it("用户已经收起之后才开始下载（从设置页点的）：提示条不冒出来抢戏", async () => {
    mocks.checkForUpdate.mockResolvedValue(fakeUpdate("0.2.0"));
    const wrapper = mount(UpdateToast);
    await checkForUpdates();
    await installUpdate();
    await flushPromises();
    expect(updater.status).toBe("installed");
    expect(wrapper.find('[data-testid="update-toast"]').exists()).toBe(false);
  });
});
