import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import UpdateSettings from "../UpdateSettings.vue";
import { BUILD_VERSION } from "../../../api/updater";
import { checkSilentlyOnStartup, resetUpdater } from "../../../updater/store";

enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({
  checkForUpdate: vi.fn(),
  isDebugBuild: vi.fn(),
  recordUpdaterEvent: vi.fn(),
  readUpdaterLog: vi.fn(),
}));

vi.mock("../../../api/updater", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/updater")>();
  return {
    ...actual,
    checkForUpdate: mocks.checkForUpdate,
    isDebugBuild: mocks.isDebugBuild,
    recordUpdaterEvent: mocks.recordUpdaterEvent,
    readUpdaterLog: mocks.readUpdaterLog,
  };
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
    notes: "- 修复划选翻译偶尔不出现\n- 新增供应商预设",
    manifest: {
      platforms: {
        "darwin-aarch64": {
          signature: "SIG",
          url: "https://gitee.com/netboss/OpenResearch/releases/download/v0.2.0/OpenResearch.app.tar.gz",
        },
      },
    },
    install: vi.fn(async (onProgress?: Report) => {
      await script?.(onProgress ?? (() => undefined));
    }),
  };
}

type Wrapper = ReturnType<typeof mount>;

async function open(): Promise<Wrapper> {
  const wrapper = mount(UpdateSettings);
  await flushPromises();
  return wrapper;
}

/** 版本行下面的说明（详细情形）。 */
const statusText = (wrapper: Wrapper) => wrapper.find('[data-testid="update-status"]').text();

/** 按钮右边的读数（一句话的结论）。 */
const resultText = (wrapper: Wrapper) => wrapper.find('[data-testid="update-result"]').text();

beforeEach(() => {
  vi.clearAllMocks();
  resetUpdater();
  mocks.recordUpdaterEvent.mockResolvedValue(undefined);
});

describe("UpdateSettings：设置页的「软件更新」分区（R2/T3；R4/T8 排成当前版本 + 说明 + 检查更新 + 读数）", () => {
  it("显示当前版本号（带 v）和「检查更新」；还没检查时说明启动后会自动检查", async () => {
    const wrapper = await open();
    expect(wrapper.find('[data-testid="update-current-version"]').text()).toBe(`v${BUILD_VERSION}`);
    expect(wrapper.find('[data-testid="update-check"]').text()).toBe("检查更新");
    expect(statusText(wrapper)).toContain("自动检查");
    // 还没有结论；没有新版本时没有安装按钮，也不报错。
    expect(resultText(wrapper)).toBe("");
    expect(wrapper.find('[data-testid="update-install"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="update-error"]').exists()).toBe(false);
  });

  it("点「检查更新」：已是最新", async () => {
    mocks.checkForUpdate.mockResolvedValue(null);
    const wrapper = await open();
    await wrapper.find('[data-testid="update-check"]').trigger("click");
    await flushPromises();
    expect(mocks.checkForUpdate).toHaveBeenCalledTimes(1);
    expect(resultText(wrapper)).toBe("✓ 已是最新版本");
    expect(wrapper.find('[data-testid="update-result"]').classes()).toContain("is-ok");
    expect(statusText(wrapper)).toBe(`没有比 v${BUILD_VERSION} 更新的版本`);
  });

  it("检查进行中：按钮字样不变、暂时点不动，读数写「检查中…」", async () => {
    let release: (value: null) => void = () => {};
    mocks.checkForUpdate.mockImplementationOnce(
      () => new Promise<null>((resolve) => (release = resolve)),
    );
    const wrapper = await open();
    await wrapper.find('[data-testid="update-check"]').trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="update-check"]').text()).toBe("检查更新");
    expect(
      (wrapper.find('[data-testid="update-check"]').element as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(resultText(wrapper)).toBe("检查中…");
    expect(statusText(wrapper)).toBe("正在检查…");

    release(null);
    await flushPromises();
    expect(resultText(wrapper)).toBe("✓ 已是最新版本");
  });

  it("点「检查更新」：有新版本 → 读数提示、说明里写新旧版本号和更新说明，出「下载并安装」；点了才开始下载", async () => {
    const update = fakeUpdate("0.2.0");
    mocks.checkForUpdate.mockResolvedValue(update);
    const wrapper = await open();
    await wrapper.find('[data-testid="update-check"]').trigger("click");
    await flushPromises();

    expect(resultText(wrapper)).toBe("✓ 有新版本");
    expect(statusText(wrapper)).toBe(`发现新版本 0.2.0（当前 ${BUILD_VERSION}）`);
    expect(wrapper.find('[data-testid="update-notes"]').text()).toContain("新增供应商预设");
    expect(update.install).not.toHaveBeenCalled();

    await wrapper.find('[data-testid="update-install"]').trigger("click");
    await flushPromises();
    expect(update.install).toHaveBeenCalledTimes(1);
    expect(statusText(wrapper)).toBe("已安装 0.2.0，重启应用后生效");
    expect(resultText(wrapper)).toBe("✓ 已安装");
  });

  it("下载与安装过程中显示进度，按钮暂时点不动", async () => {
    // 让下载挂在半路直到放行：这样抓得到「下载中」的一瞬。
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    mocks.checkForUpdate.mockResolvedValue(
      fakeUpdate("0.2.0", async (report) => {
        report("downloading", 1_000_000, 4_000_000);
        await gate;
        report("installing", 4_000_000, 4_000_000);
      }),
    );

    const wrapper = await open();
    await wrapper.find('[data-testid="update-check"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="update-install"]').trigger("click");
    await flushPromises();

    expect(statusText(wrapper)).toContain("正在下载 0.2.0");
    expect(statusText(wrapper)).toContain("977 KB / 3.8 MB（25%）");
    expect(resultText(wrapper)).toBe("下载中…");
    expect(
      (wrapper.find('[data-testid="update-check"]').element as HTMLButtonElement).disabled,
    ).toBe(true);

    release();
    await flushPromises();
    expect(statusText(wrapper)).toBe("已安装 0.2.0，重启应用后生效");
  });

  it("清单还不存在（404，首次发布前）：中性文案说明通道未启用，不报红（R3/T2）", async () => {
    mocks.checkForUpdate.mockRejectedValue(
      "an error occurred while checking for updates: https://github.com/acme/reader/releases/latest/download/latest.json: HTTP status client error (404 Not Found)",
    );
    const wrapper = await open();
    await wrapper.find('[data-testid="update-check"]').trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="update-error"]').exists()).toBe(false);
    expect(statusText(wrapper)).toContain("更新通道未启用（首次发布后自动开启）");
    // 不算失败：读数里没有红叉。
    expect(resultText(wrapper)).toBe("");
  });

  it("检查失败（与通道启用无关的真故障）：读数报红，说明里只写原因", async () => {
    mocks.checkForUpdate.mockRejectedValue("网络不可达");
    const wrapper = await open();
    await wrapper.find('[data-testid="update-check"]').trigger("click");
    await flushPromises();
    const error = wrapper.find('[data-testid="update-error"]').text();
    expect(error).toBe("检查更新失败：网络不可达");
    expect(statusText(wrapper)).toBe("没能完成检查。");
    expect(resultText(wrapper)).toBe("✗ 检查失败");
    expect(wrapper.find('[data-testid="update-result"]').classes()).toContain("is-failed");
  });

  it("启动时的静默检查失败过（真故障）：还没手动检查时也把原因摆出来", async () => {
    mocks.checkForUpdate.mockRejectedValue("网络不可达");
    await checkSilentlyOnStartup();
    const wrapper = await open();
    const error = wrapper.find('[data-testid="update-error"]').text();
    expect(error).toContain("上次检查没能完成");
    expect(error).toContain("网络不可达");
  });

  it("启动时的静默检查拿到 404（首次发布前）：不算故障，中性文案不报红（R3/T2）", async () => {
    mocks.checkForUpdate.mockRejectedValue("HTTP 404");
    await checkSilentlyOnStartup();
    const wrapper = await open();
    expect(wrapper.find('[data-testid="update-error"]').exists()).toBe(false);
    expect(statusText(wrapper)).toContain("更新通道未启用");
  });

  it("安装失败：说明原因，新版本还留着可以再试", async () => {
    mocks.checkForUpdate.mockResolvedValue(
      fakeUpdate("0.2.0", () => {
        throw new Error("signature mismatch");
      }),
    );
    const wrapper = await open();
    await wrapper.find('[data-testid="update-check"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="update-install"]').trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="update-error"]').text()).toBe(
      "安装失败：signature mismatch",
    );
    expect(wrapper.find('[data-testid="update-install"]').exists()).toBe(true);
    expect(statusText(wrapper)).toContain("发现新版本 0.2.0");
  });

  it("拿到清单后显示更新来源（Gitee 镜像）；没检查过时不显示", async () => {
    const wrapper = await open();
    expect(wrapper.find('[data-testid="update-source"]').exists()).toBe(false);
    mocks.checkForUpdate.mockResolvedValue(fakeUpdate("0.2.0"));
    await wrapper.find('[data-testid="update-check"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="update-source"]').text()).toContain("Gitee 镜像");
  });

  it("复制诊断信息：把最近 50 条汇总后写进剪贴板，读数显示已复制；不点不复制", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    mocks.readUpdaterLog.mockResolvedValue([
      JSON.stringify({ kind: "install", outcome: "installed", source: "gitee" }),
    ]);
    const wrapper = await open();
    expect(mocks.readUpdaterLog).not.toHaveBeenCalled();
    await wrapper.find('[data-testid="update-copy-diagnostics"]').trigger("click");
    await flushPromises();
    expect(mocks.readUpdaterLog).toHaveBeenCalledWith(50);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toContain("OpenResearch 更新诊断");
    expect(writeText.mock.calls[0][0]).toContain("insufficient-sample");
    expect(wrapper.find('[data-testid="update-diagnostics-result"]').text()).toBe("✓ 已复制");
    vi.unstubAllGlobals();
  });

  it("复制诊断信息：读不到日志（没有 Tauri IPC）时显示复制失败，不抛错", async () => {
    mocks.readUpdaterLog.mockRejectedValue("no ipc");
    const wrapper = await open();
    await wrapper.find('[data-testid="update-copy-diagnostics"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="update-diagnostics-result"]').text()).toBe("✗ 复制失败");
  });
});
