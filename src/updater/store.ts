/**
 * 应用内更新的状态与动作（三期 R2/T3，owner 验收意见 3）。
 *
 * - 应用启动后在后台静默问一次有没有新版本（调试构建不问）。有 → 右下角出一条提示，
 *   设置页的「更新」分区里也写着；没有 → 什么都不显示。
 * - 下载与安装只由用户触发：点提示条或设置页里的「下载并安装」才开始。
 * - 检查、下载都可能失败（断网、清单地址配错……）。用户没要求的检查（静默那次）失败了
 *   不出声，原因记在 `error` 里由设置页摆出来；用户点了按钮的那次失败了就明说。
 *   例外：更新通道还没启用（清单 404 / 拿不到 / 不是合法清单）不是故障，给中性文案
 *   不报红（R3/T2；R5/C6 扩到无效 JSON / 无法解析，owner 意见 11）。
 * - 装完自动重启应用（R7/F1，owner 意见 1）；自动重启发不出去才退回
 *   「重启后生效」的手动提示，读者自己挑时间。
 *
 * 状态是模块级的（同一套界面里提示条和设置页读的是同一份）。
 */
import { reactive } from "vue";
import { describeLlmError } from "../api/providers";
import {
  BUILD_VERSION,
  checkForUpdate,
  isDebugBuild,
  recordUpdaterEvent,
  relaunchApp,
  type AvailableUpdate,
} from "../api/updater";
import { frontendPlatform } from "../platform";
import {
  nowIso,
  sourceFromManifest,
  type CheckEvent,
  type CheckOutcome,
  type InstallEvent,
  type InstallOutcome,
  type UpdaterEvent,
  type UpdaterSource,
} from "./telemetry";

export type UpdaterStatus =
  | "idle"
  | "checking"
  | "upToDate"
  | "available"
  | "downloading"
  | "installing"
  | "installed"
  | "error";

interface UpdaterState {
  status: UpdaterStatus;
  /** 新版本号（发现新版本后才有） */
  version: string;
  /** 当前运行的版本号 */
  currentVersion: string;
  /** 新版本的发布说明（更新清单里没有就是空串） */
  notes: string;
  /** 已下载多少字节、总共多少（服务端没给总长时为 null） */
  downloadedBytes: number;
  totalBytes: number | null;
  /** 最近一次失败的原因；成功一次就清掉。空串 = 没有要显示的错误。 */
  error: string;
  /**
   * 更新通道还没启用（三期 R3/T2；R5/C6 扩类）：清单拿不到（404、非成功状态码）或不是
   * 一份认得出的更新清单（无效 JSON / 解析不开）。这不是故障，设置页显示中性文案，
   * 不报红。真实的网络错误仍然走 error 报红。
   */
  channelPending: boolean;
  /** 右下角的提示条这次运行里被收起了 */
  toastDismissed: boolean;
  /**
   * 这次运行里命中的更新来源（Gitee 镜像 / GitHub）；拿到清单后才有。设置页显示，埋点也记它。
   * 清单来自哪个端点，下载地址就指向哪里，所以它就是「更新包从哪儿下载」。
   */
  lastSource: UpdaterSource | null;
}

function initialState(): UpdaterState {
  return {
    status: "idle",
    version: "",
    currentVersion: BUILD_VERSION,
    notes: "",
    downloadedBytes: 0,
    totalBytes: null,
    error: "",
    channelPending: false,
    toastDismissed: false,
    lastSource: null,
  };
}

export const updater = reactive<UpdaterState>(initialState());

/** 埋点只落本机；写失败（没有 Tauri IPC、磁盘满）不打扰读者，更新流程照常。 */
function writeEvent(event: UpdaterEvent): void {
  try {
    void Promise.resolve(recordUpdaterEvent(event)).catch(() => undefined);
  } catch {
    // 埋点永远不该影响更新流程。
  }
}

function baseEvent(update: AvailableUpdate | null, started: number, error: unknown) {
  return {
    ts: nowIso(),
    source: update === null ? null : sourceFromManifest(update.manifest),
    version: update === null ? null : update.version,
    currentVersion: updater.currentVersion,
    ms: Date.now() - started,
    error: error === null ? null : describeLlmError(error),
  };
}

function writeCheckEvent(
  outcome: CheckOutcome,
  update: AvailableUpdate | null,
  silent: boolean,
  started: number,
  error: unknown,
): void {
  const event: CheckEvent = {
    ...baseEvent(update, started, error),
    kind: "check",
    outcome,
    silent,
  };
  writeEvent(event);
}

function writeInstallEvent(
  outcome: InstallOutcome,
  update: AvailableUpdate,
  started: number,
  bytes: number,
  speedBps: number | null,
  error: unknown,
): void {
  const event: InstallEvent = {
    ...baseEvent(update, started, error),
    kind: "install",
    outcome,
    bytes,
    speedBps,
  };
  writeEvent(event);
}

/** 待装的更新包（带着插件那边的下载句柄）。界面状态之外的东西不放进 reactive。 */
let pending: AvailableUpdate | null = null;

/** 重置成刚启动的样子。只有测试该调：每个用例从干净状态开始。 */
export function resetUpdater(): void {
  pending = null;
  Object.assign(updater, initialState());
}

/** 现在能不能发起新的检查或安装。 */
function busy(): boolean {
  return (
    updater.status === "checking" ||
    updater.status === "downloading" ||
    updater.status === "installing"
  );
}

/**
 * 这条失败原因是不是「更新通道未启用」类（R5/C6，owner 意见 11）：更新清单拿不到或不是
 * 一份认得出的清单。三种情形都算通道没就绪，不是故障，给中性文案不报红：
 * - 404（清单地址给 404：仓库还没发过版 / 地址还没配好）；
 * - tauri-plugin-updater 把「非成功状态码（404 页、5xx、空响应）」收拢成的那一句
 *   ReleaseNotFound（"Could not fetch a valid release JSON from the remote"）；
 * - 清单内容解析不开（serde_json 的解析 / 结构错误：不是合法 JSON，或合法 JSON 但不是
 *   更新清单的形状——比如缺 version 字段）。
 * 真异常（网络不可达、超时、签名校验失败……）不在其中，照旧走 error 报红。
 */
function isChannelUnavailableMessage(message: string): boolean {
  return (
    /\b404\b/u.test(message) ||
    /could not fetch a valid release json/iu.test(message) ||
    // serde_json 解析错误的惯用句式（文本不是合法 JSON / 结构对不上）。
    /\b(expected value|EOF while parsing|trailing characters|invalid type|missing field|unknown field|key must be a string)\b/iu.test(
      message,
    )
  );
}

/**
 * 问一次有没有新版本。`silent`：不是用户点的（启动时的那次）——
 * 失败不出声，发现新版本时把右下角的提示条留给用户看。
 */
export async function checkForUpdates(options: { silent?: boolean } = {}): Promise<void> {
  if (busy()) {
    return;
  }
  const silent = options.silent === true;
  const previous = updater.status;
  const started = Date.now();
  updater.status = "checking";
  updater.error = "";
  try {
    const update = await checkForUpdate();
    updater.currentVersion = update ? update.currentVersion : BUILD_VERSION;
    updater.channelPending = false;
    if (update === null) {
      pending = null;
      updater.status = "upToDate";
      writeCheckEvent("upToDate", null, silent, started, null);
      return;
    }
    pending = update;
    updater.version = update.version;
    updater.notes = update.notes;
    updater.downloadedBytes = 0;
    updater.totalBytes = null;
    updater.lastSource = sourceFromManifest(update.manifest);
    // 手动查到的：设置页里已经写了新版本，右下角不再弹一遍。
    updater.toastDismissed = !silent;
    updater.status = "available";
    writeCheckEvent("available", update, silent, started, null);
  } catch (error) {
    const message = describeLlmError(error);
    if (isChannelUnavailableMessage(message)) {
      // 清单拿不到 / 认不出（404、非成功状态码、不是合法的更新清单）——「更新通道还没
      // 启用」，不是故障（三期 R3/T2；R5/C6 扩到无效 JSON / 无法解析）：给中性文案，
      // 不报红；等第一次发布后这条自然消失。
      updater.channelPending = true;
      updater.error = "";
      updater.status = silent ? previous : "idle";
      writeCheckEvent("unavailable", null, silent, started, error);
      return;
    }
    updater.channelPending = false;
    // 静默那次失败：读者没要求检查，不值得为它弹一条错；回到检查前的样子。
    updater.status = silent ? previous : "error";
    updater.error = `${silent ? "上次检查没能完成" : "检查更新失败"}：${message}`;
    writeCheckEvent("error", null, silent, started, error);
  }
}

/** 应用启动时的静默检查。调试构建（tauri dev）里不跑。 */
export async function checkSilentlyOnStartup(): Promise<void> {
  if (await isDebugBuild()) {
    return;
  }
  await checkForUpdates({ silent: true });
}

/** 下载并安装发现的新版本。没有待装的更新包、或已经在装了，就什么都不做。
 * 装完自动重启应用（R7/F1，owner 意见 1「更新完了之后自动重启」）；重启发不出去
 * （命令没接上之类）就退回现状——停在「已装好，重启后生效」，读者自己挑时间。 */
export async function installUpdate(): Promise<void> {
  const update = pending;
  if (update === null || busy()) {
    return;
  }
  const started = Date.now();
  let bytes = 0;
  updater.status = "downloading";
  updater.error = "";
  try {
    await update.install((phase, downloaded, total) => {
      updater.status = phase;
      updater.downloadedBytes = downloaded;
      updater.totalBytes = total;
      bytes = downloaded;
    });
    updater.status = "installed";
    const ms = Date.now() - started;
    writeInstallEvent(
      "installed",
      update,
      started,
      bytes,
      ms > 0 ? Math.round((bytes / ms) * 1000) : null,
      null,
    );
    // Windows 的 NSIS 安装器自己负责退出 / 重启语义，不再额外发 relaunch。
    // 其他平台装好了直接重启（不经确认）。这一步抛错不算安装失败：新版本已经
    // 就位，只是没能自动重启——留在 installed 状态走「重启后生效」的手动提示。
    if (frontendPlatform() !== "windows") {
      try {
        await relaunchApp();
      } catch {
        // 自动重启失败：保持现状（installed），设置页 / 提示条继续指路。
      }
    }
  } catch (error) {
    // 包没装上：新版本还在，原因写明，读者可以再试一次。
    updater.status = "available";
    writeInstallEvent("error", update, started, bytes, null, error);
    updater.error = `安装失败：${describeLlmError(error)}`;
  }
}

/** 收起右下角的提示条（这次运行内不再自己弹出来；新版本还在，设置页里照样能装）。 */
export function dismissUpdateToast(): void {
  updater.toastDismissed = true;
}

/** 字节数写成人看的短样子。非法值（负数、NaN）说「未知」。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "未知";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  if (bytes < 1024 ** 3) {
    return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  }
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

/** 下载进度的一行文案：知道总长就带百分比，不知道就只报已下载多少。 */
export function progressText(downloaded: number, total: number | null): string {
  if (total === null || total <= 0) {
    return `已下载 ${formatBytes(downloaded)}`;
  }
  const percent = Math.min(100, Math.round((downloaded / total) * 100));
  return `${formatBytes(downloaded)} / ${formatBytes(total)}（${percent}%）`;
}
