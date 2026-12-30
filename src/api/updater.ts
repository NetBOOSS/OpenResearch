/**
 * 应用内更新（三期 R2/T3）：对 tauri-plugin-updater 的薄封装（便于测试 mock）。
 *
 * - 更新清单的地址和验签公钥在 tauri.conf.json 的 `plugins.updater`；更新包由发版机上的
 *   私钥签名（scripts/release.sh），应用只用公钥验——私钥不进仓库、不进应用。
 * - 这里只管「问一次有没有新版本」和「下载并安装」。什么时候问、装不装由 updater/store 决定：
 *   启动时静默问一次，用户点了才下载。
 */
import { invoke } from "@tauri-apps/api/core";
import { check as pluginCheck, type DownloadEvent } from "@tauri-apps/plugin-updater";

/** 这次构建的版本号：构建时从 package.json 注入（与 tauri.conf.json 的 version 一致，有用例守着）。 */
export const BUILD_VERSION: string = __APP_VERSION__;

/** 安装过程的两个阶段：先下载，再安装。 */
export type InstallPhase = "downloading" | "installing";

/** 进度回调：阶段、已下载的字节数、总字节数（服务端没给总长时为 null）。 */
export type ProgressReport = (
  phase: InstallPhase,
  downloaded: number,
  total: number | null,
) => void;

export interface AvailableUpdate {
  /** 新版本号 */
  version: string;
  /** 当前运行的版本号 */
  currentVersion: string;
  /** 发布说明；更新清单里没有就是空串 */
  notes: string;
  /** 更新器拿到的整份清单（`platforms.<target>.url` 指向哪个源，更新包就从哪里下载；埋点据此判断来源） */
  manifest: Record<string, unknown>;
  /**
   * 下载并安装。macOS 上装完不会自动重启，要重启应用才用上新版本。
   * `onProgress` 每收到一块数据回调一次，下载结束时带一次 `installing`。
   */
  install(onProgress?: ProgressReport): Promise<void>;
}

/** 问更新清单：有新版本就是它，没有（或当前已是最新）返回 null。 */
export async function checkForUpdate(): Promise<AvailableUpdate | null> {
  const update = await pluginCheck();
  if (update === null) {
    return null;
  }
  // 没有更新插件的环境（比如没接插件的联调页）不该被当成「有新版本」：形状不对就按出错处理。
  if (typeof update?.version !== "string" || typeof update?.currentVersion !== "string") {
    throw new Error("更新组件返回了认不出的结果（这个环境里可能没有更新插件）");
  }
  return {
    version: update.version,
    currentVersion: update.currentVersion,
    notes: typeof update.body === "string" ? update.body : "",
    manifest:
      update.rawJson && typeof update.rawJson === "object" && !Array.isArray(update.rawJson)
        ? update.rawJson
        : {},
    install: async (onProgress) => {
      let downloaded = 0;
      let total: number | null = null;
      await update.downloadAndInstall((event: DownloadEvent) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? null;
          onProgress?.("downloading", downloaded, total);
        } else if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
          onProgress?.("downloading", downloaded, total);
        } else if (event.event === "Finished") {
          onProgress?.("installing", downloaded, total);
        }
      });
    },
  };
}

/**
 * 是不是调试构建（`tauri dev`、`tauri build --debug`）。调试版不做启动时的静默更新检查
 * （见 updater/store）。拿不到 Tauri IPC（浏览器里开发、跑测试）时按 Vite 的开发模式算。
 */
export async function isDebugBuild(): Promise<boolean> {
  try {
    return (await invoke<unknown>("is_debug_build")) === true;
  } catch {
    return import.meta.env.DEV;
  }
}

/**
 * 重启应用（R7/F1）：更新装完自动重启。失败（命令没接上、环境不支持）抛错，
 * 调用方退回「重启后生效」的手动提示。
 */
export function relaunchApp(): Promise<void> {
  return invoke("relaunch_app");
}

/**
 * 更新埋点（Gitee 镜像验收）：追加一行到应用数据目录的 updater-log.jsonl。只落本机、不上传。
 * 事件的形状与判定线见 updater/telemetry。
 */
export function recordUpdaterEvent(event: object): Promise<void> {
  return invoke("record_updater_event", { event });
}

/** 读最近 tail 条更新埋点（设置页「复制诊断信息」）。 */
export function readUpdaterLog(tail: number): Promise<string[]> {
  return invoke("read_updater_log", { tail });
}
