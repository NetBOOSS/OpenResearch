import { beforeEach, describe, expect, it, vi } from "vitest";
import { BUILD_VERSION } from "../../api/updater";
import {
  checkForUpdates,
  checkSilentlyOnStartup,
  dismissUpdateToast,
  formatBytes,
  installUpdate,
  progressText,
  resetUpdater,
  updater,
} from "../store";

const mocks = vi.hoisted(() => ({
  checkForUpdate: vi.fn(),
  isDebugBuild: vi.fn(),
  recordUpdaterEvent: vi.fn(),
  relaunchApp: vi.fn(),
}));

const GITEE_MANIFEST = {
  platforms: {
    "darwin-aarch64": {
      signature: "SIG",
      url: "https://gitee.com/netboss/OpenResearch/releases/download/v0.2.0/OpenResearch.app.tar.gz",
    },
  },
};
const GITHUB_MANIFEST = {
  platforms: {
    "darwin-aarch64": {
      signature: "SIG",
      url: "https://github.com/NetBOOSS/OpenResearch/releases/download/v0.2.0/OpenResearch.app.tar.gz",
    },
  },
};

vi.mock("../../api/updater", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/updater")>();
  return {
    ...actual,
    checkForUpdate: mocks.checkForUpdate,
    isDebugBuild: mocks.isDebugBuild,
    recordUpdaterEvent: mocks.recordUpdaterEvent,
    relaunchApp: mocks.relaunchApp,
  };
});

type Report = (
  phase: "downloading" | "installing",
  downloaded: number,
  total: number | null,
) => void;

/** 一个假的更新包：`install` 按脚本回调进度（脚本里可以顺手断言那一刻的界面状态）。 */
function fakeUpdate(
  version = "0.2.0",
  script?: (report: Report) => Promise<void> | void,
  manifest: Record<string, unknown> = GITEE_MANIFEST,
) {
  return {
    version,
    currentVersion: BUILD_VERSION,
    notes: "修复了一些问题",
    manifest,
    install: vi.fn(async (onProgress?: Report) => {
      if (script) {
        await script(onProgress ?? (() => undefined));
      }
    }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetUpdater();
  mocks.isDebugBuild.mockResolvedValue(false);
  mocks.relaunchApp.mockResolvedValue(undefined);
  mocks.recordUpdaterEvent.mockResolvedValue(undefined);
});

describe("updater 静默检查（应用启动时）", () => {
  it("调试构建（tauri dev）不做启动时的静默检查", async () => {
    mocks.isDebugBuild.mockResolvedValue(true);
    await checkSilentlyOnStartup();
    expect(mocks.checkForUpdate).not.toHaveBeenCalled();
    expect(updater.status).toBe("idle");
  });

  it("已是最新：状态记为 upToDate", async () => {
    mocks.checkForUpdate.mockResolvedValue(null);
    await checkSilentlyOnStartup();
    expect(updater.status).toBe("upToDate");
    expect(updater.toastDismissed).toBe(false);
  });

  it("有新版本：状态记为 available，右下角的提示条留给用户决定；不去下载", async () => {
    const update = fakeUpdate("0.2.0");
    mocks.checkForUpdate.mockResolvedValue(update);
    await checkSilentlyOnStartup();
    expect(updater.status).toBe("available");
    expect(updater.version).toBe("0.2.0");
    expect(updater.currentVersion).toBe(BUILD_VERSION);
    expect(updater.notes).toBe("修复了一些问题");
    // 「用户点才下载」：检查本身一个字节都不下。
    expect(update.install).not.toHaveBeenCalled();
  });

  it("检查失败（真故障，比如断网）：不出声，状态回到检查之前，原因留给设置页", async () => {
    updater.status = "upToDate";
    mocks.checkForUpdate.mockRejectedValue("网络不可达");
    await checkSilentlyOnStartup();
    expect(updater.status).toBe("upToDate");
    expect(updater.toastDismissed).toBe(false);
    expect(updater.error).toBe("上次检查没能完成：网络不可达");
    expect(updater.channelPending).toBe(false);
  });

  it("清单 404（首次发布前 / 通道没启用）：不算故障——channelPending 记上、没有红字（R3/T2）", async () => {
    mocks.checkForUpdate.mockRejectedValue("HTTP 404");
    await checkSilentlyOnStartup();
    expect(updater.channelPending).toBe(true);
    expect(updater.error).toBe("");
    expect(updater.status).toBe("idle");
  });

  it.each([
    // owner 意见 11 截图里的原句：插件把非成功状态码（没发版的 GitHub Pages 给 404 页）收拢成它。
    ["插件收拢的 ReleaseNotFound", "Could not fetch a valid release JSON from the remote"],
    // 清单地址上是一份 HTML（配错地址）：文本不是合法 JSON，serde 的解析错误。
    ["清单不是合法 JSON", "expected value at line 1 column 1"],
    ["合法 JSON 但不是更新清单的形状", "missing field `version` at line 3 column 2"],
  ])("通道未启用的第三种情形（%s）：同样中性，不报红（R5/C6）", async (_name, message) => {
    mocks.checkForUpdate.mockRejectedValue(message);
    await checkSilentlyOnStartup();
    expect(updater.channelPending).toBe(true);
    expect(updater.error).toBe("");
    expect(updater.status).toBe("idle");
  });

  it.each([
    ["真断网", "网络不可达"],
    ["超时", "request timed out"],
    ["签名校验失败", "signature mismatch after verifying minisign signature"],
  ])("真异常（%s）不走中性：报红、原因写明（R5/C6）", async (_name, message) => {
    mocks.checkForUpdate.mockRejectedValue(message);
    await checkForUpdates();
    expect(updater.channelPending).toBe(false);
    expect(updater.status).toBe("error");
    expect(updater.error).toBe(`检查更新失败：${message}`);
  });

  it("中性情形之后手动再查一次遇到真异常：「未启用」清掉，换成报红的原因（R5/C6）", async () => {
    mocks.checkForUpdate.mockRejectedValueOnce(
      "Could not fetch a valid release JSON from the remote",
    );
    await checkForUpdates();
    expect(updater.channelPending).toBe(true);
    expect(updater.error).toBe("");
    mocks.checkForUpdate.mockRejectedValueOnce("网络不可达");
    await checkForUpdates();
    expect(updater.channelPending).toBe(false);
    expect(updater.status).toBe("error");
    expect(updater.error).toBe("检查更新失败：网络不可达");
  });
});

describe("updater 手动检查（设置页的按钮）", () => {
  it("已是最新：upToDate", async () => {
    mocks.checkForUpdate.mockResolvedValue(null);
    await checkForUpdates();
    expect(updater.status).toBe("upToDate");
  });

  it("发现新版本：不弹右下角的提示条（设置页里已经写了）", async () => {
    mocks.checkForUpdate.mockResolvedValue(fakeUpdate("0.2.0"));
    await checkForUpdates();
    expect(updater.status).toBe("available");
    expect(updater.toastDismissed).toBe(true);
  });

  it("失败：状态 error，原因显示出来", async () => {
    mocks.checkForUpdate.mockRejectedValue(new Error("网络不可达"));
    await checkForUpdates();
    expect(updater.status).toBe("error");
    expect(updater.error).toBe("检查更新失败：网络不可达");
  });

  it("失败原因不是字符串也不是 Error 也不会显示成 [object Object]", async () => {
    mocks.checkForUpdate.mockRejectedValue({ message: "签名不对" });
    await checkForUpdates();
    expect(updater.error).toBe("检查更新失败：签名不对");
  });

  it("上一次失败的原因在下一次检查成功后清掉（404 的「未启用」也一样）", async () => {
    mocks.checkForUpdate.mockRejectedValueOnce("HTTP 404");
    await checkForUpdates();
    expect(updater.channelPending).toBe(true);
    expect(updater.error).toBe("");
    mocks.checkForUpdate.mockResolvedValue(fakeUpdate("0.2.0"));
    await checkForUpdates();
    expect(updater.status).toBe("available");
    expect(updater.channelPending).toBe(false);
    expect(updater.error).toBe("");
  });

  it("上一次真故障的原因在下一次检查成功后清掉", async () => {
    mocks.checkForUpdate.mockRejectedValueOnce("网络不可达");
    await checkForUpdates();
    expect(updater.error).toBe("检查更新失败：网络不可达");
    mocks.checkForUpdate.mockResolvedValue(null);
    await checkForUpdates();
    expect(updater.status).toBe("upToDate");
    expect(updater.error).toBe("");
  });

  it("清单 404 之后的下一次是真故障：「未启用」清掉，换成报红的原因（R3/T2）", async () => {
    mocks.checkForUpdate.mockRejectedValueOnce("HTTP 404");
    await checkForUpdates();
    expect(updater.channelPending).toBe(true);
    mocks.checkForUpdate.mockRejectedValueOnce("网络不可达");
    await checkForUpdates();
    expect(updater.channelPending).toBe(false);
    expect(updater.status).toBe("error");
    expect(updater.error).toBe("检查更新失败：网络不可达");
  });

  it("检查进行中不重复发请求", async () => {
    let release: (value: null) => void = () => {};
    mocks.checkForUpdate.mockImplementationOnce(
      () => new Promise<null>((resolve) => (release = resolve)),
    );
    const first = checkForUpdates();
    expect(updater.status).toBe("checking");
    const second = checkForUpdates();
    expect(mocks.checkForUpdate).toHaveBeenCalledTimes(1);
    release(null);
    await Promise.all([first, second]);
    expect(updater.status).toBe("upToDate");
  });
});

describe("updater 下载并安装", () => {
  it("进度分下载、安装两个阶段，装完是 installed", async () => {
    mocks.checkForUpdate.mockResolvedValue(
      fakeUpdate("0.2.0", (report) => {
        report("downloading", 0, 4_000_000);
        expect(updater.status).toBe("downloading");
        report("downloading", 1_000_000, 4_000_000);
        expect(updater.downloadedBytes).toBe(1_000_000);
        expect(updater.totalBytes).toBe(4_000_000);
        report("installing", 4_000_000, 4_000_000);
        expect(updater.status).toBe("installing");
      }),
    );
    await checkForUpdates();
    await installUpdate();
    expect(updater.status).toBe("installed");
    expect(updater.downloadedBytes).toBe(4_000_000);
    // 装完自动重启（R7/F1，owner 意见 1）。
    expect(mocks.relaunchApp).toHaveBeenCalledTimes(1);
  });

  it("Windows 安装器自己管退出 / 重启语义，前端不再额外 relaunch", async () => {
    vi.stubGlobal("navigator", { ...window.navigator, platform: "Win32" });
    try {
      mocks.checkForUpdate.mockResolvedValue(fakeUpdate("0.2.0"));
      await checkForUpdates();
      await installUpdate();
      expect(updater.status).toBe("installed");
      expect(mocks.relaunchApp).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("自动重启发不出去：不算安装失败，退回「重启后生效」的手动提示（R7/F1）", async () => {
    mocks.checkForUpdate.mockResolvedValue(fakeUpdate("0.2.0"));
    mocks.relaunchApp.mockRejectedValue(new Error("命令没接上"));
    await checkForUpdates();
    await installUpdate();
    expect(updater.status).toBe("installed");
    expect(updater.error).toBe("");
  });

  it("下载或安装失败：回到 available（还能再试一次），原因显示出来", async () => {
    mocks.checkForUpdate.mockResolvedValue(
      fakeUpdate("0.2.0", () => {
        throw new Error("signature mismatch");
      }),
    );
    await checkForUpdates();
    await installUpdate();
    expect(updater.status).toBe("available");
    expect(updater.error).toBe("安装失败：signature mismatch");
    expect(updater.version).toBe("0.2.0");
  });

  it("还没有待装的更新包时什么都不做", async () => {
    await installUpdate();
    expect(updater.status).toBe("idle");
  });

  it("服务端没给总长度：已下载照常累计，总长度记为未知", async () => {
    mocks.checkForUpdate.mockResolvedValue(
      fakeUpdate("0.2.0", (report) => {
        report("downloading", 500, null);
        report("downloading", 900, null);
      }),
    );
    await checkForUpdates();
    await installUpdate();
    expect(updater.downloadedBytes).toBe(900);
    expect(updater.totalBytes).toBeNull();
  });
});

describe("updater 提示条", () => {
  it("收起之后这次运行里不再自己弹出来", async () => {
    mocks.checkForUpdate.mockResolvedValue(fakeUpdate());
    await checkSilentlyOnStartup();
    expect(updater.toastDismissed).toBe(false);
    dismissUpdateToast();
    expect(updater.toastDismissed).toBe(true);
    // 状态没动：新版本还在，设置页里照样能装。
    expect(updater.status).toBe("available");
  });
});

describe("进度文案", () => {
  it.each([
    [0, "0 B"],
    [512, "512 B"],
    [1536, "2 KB"],
    [1_500_000, "1.4 MB"],
    [1_048_576 * 3, "3.0 MB"],
    [1_073_741_824 * 2.5, "2.50 GB"],
    [-1, "未知"],
    [Number.NaN, "未知"],
  ] as const)("formatBytes(%d) → %s", (bytes, text) => {
    expect(formatBytes(bytes)).toBe(text);
  });

  it("有总长度：已下载 / 总量（百分比）；没有就只报已下载", () => {
    expect(progressText(1_000_000, 4_000_000)).toBe("977 KB / 3.8 MB（25%）");
    expect(progressText(4_100_000, 4_000_000)).toBe("3.9 MB / 3.8 MB（100%）");
    expect(progressText(1_000_000, 0)).toBe("已下载 977 KB");
    expect(progressText(1_000_000, null)).toBe("已下载 977 KB");
  });
});

describe("updater 埋点（本机 updater-log.jsonl；Gitee 镜像验收）", () => {
  type Event = Record<string, unknown>;
  const events = () => mocks.recordUpdaterEvent.mock.calls.map(([event]) => event as Event);
  const last = () => events()[events().length - 1] as Event;

  it("检查结束各记一条：没有新版 → upToDate、source 为空", async () => {
    mocks.checkForUpdate.mockResolvedValue(null);
    await checkForUpdates();
    expect(events()).toHaveLength(1);
    expect(last()).toMatchObject({
      kind: "check",
      outcome: "upToDate",
      source: null,
      version: null,
      silent: false,
      error: null,
      currentVersion: BUILD_VERSION,
    });
    expect(typeof last().ts).toBe("string");
    expect(last().ms).toBeGreaterThanOrEqual(0);
  });

  it("有新版：来源按清单里的下载地址推（Gitee 镜像 / GitHub），设置页读的 lastSource 同步更新", async () => {
    mocks.checkForUpdate.mockResolvedValue(fakeUpdate("0.2.0"));
    await checkForUpdates();
    expect(last()).toMatchObject({
      kind: "check",
      outcome: "available",
      source: "gitee",
      version: "0.2.0",
    });
    expect(updater.lastSource).toBe("gitee");

    mocks.checkForUpdate.mockResolvedValue(fakeUpdate("0.2.0", undefined, GITHUB_MANIFEST));
    await checkForUpdates();
    expect(last()).toMatchObject({ outcome: "available", source: "github" });
    expect(updater.lastSource).toBe("github");
  });

  it("静默检查记 silent: true；通道未启用记 unavailable；真故障记 error 和原因", async () => {
    mocks.checkForUpdate.mockRejectedValue("HTTP 404");
    await checkSilentlyOnStartup();
    expect(last()).toMatchObject({
      kind: "check",
      outcome: "unavailable",
      silent: true,
      source: null,
    });

    mocks.checkForUpdate.mockRejectedValue("网络不可达");
    await checkForUpdates({ silent: true });
    expect(last()).toMatchObject({ outcome: "error", silent: true, error: "网络不可达" });
  });

  it("安装成功：记字节数、用时和平均速度；安装失败：记 error 和原因", async () => {
    mocks.checkForUpdate.mockResolvedValue(
      fakeUpdate("0.2.0", (report) => {
        report("downloading", 4_000_000, 4_000_000);
      }),
    );
    await checkForUpdates();
    await installUpdate();
    expect(last()).toMatchObject({
      kind: "install",
      outcome: "installed",
      source: "gitee",
      version: "0.2.0",
      bytes: 4_000_000,
      error: null,
    });
    expect(last().ms).toBeGreaterThanOrEqual(0);
    // 速度 = 字节 / 秒；测试里几乎瞬间完成，可能为 0 或 null，但不能是负数或 NaN。
    const speed = last().speedBps;
    expect(speed === null || (typeof speed === "number" && speed >= 0)).toBe(true);

    mocks.checkForUpdate.mockResolvedValue(
      fakeUpdate("0.2.0", () => {
        throw new Error("signature mismatch");
      }),
    );
    await checkForUpdates();
    await installUpdate();
    expect(last()).toMatchObject({
      kind: "install",
      outcome: "error",
      error: "signature mismatch",
    });
  });

  it("埋点写不进去（没有 IPC、磁盘满）不影响检查与安装", async () => {
    mocks.recordUpdaterEvent.mockRejectedValue(new Error("no ipc"));
    mocks.checkForUpdate.mockResolvedValue(null);
    await expect(checkForUpdates()).resolves.toBeUndefined();
    expect(updater.status).toBe("upToDate");
  });
});
