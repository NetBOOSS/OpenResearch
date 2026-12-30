/**
 * 更新通道的本地埋点与两周判定线（Gitee 镜像验收）。
 *
 * - 每次 check / install 结束写一行 JSON 到应用数据目录的 `updater-log.jsonl`（Rust 侧 `record_updater_event`
 *   落盘）。只在本机、不上传：应用是 local-first 的，没有遥测后端。设置页的「复制诊断信息」由读者主动带出去。
 * - 更新来源（`source`）从清单里每个平台的下载地址推：全在 gitee.com → `gitee`，全在 GitHub → `github`，否则 `other`。
 *   清单来自哪个端点，地址就指向哪里（Gitee 清单的 url 指向 Gitee 的 tar.gz），所以它如实反映命中的源。
 * - 判定线：更新成功率 ≥ 95%、镜像命中率 ≥ 70%。install 事件不足 30 条时只报 `insufficient-sample`，不下结论。
 */
import { readUpdaterLog } from "../api/updater";

export type UpdaterSource = "gitee" | "github" | "other";

export const SOURCE_LABEL: Record<UpdaterSource, string> = {
  gitee: "Gitee 镜像",
  github: "GitHub",
  other: "其他来源",
};

export const SUCCESS_RATE_TARGET = 0.95;
export const MIRROR_HIT_RATE_TARGET = 0.7;
export const MIN_INSTALL_SAMPLE = 30;

/** check 的四种结局：没有新版 / 有新版 / 通道未启用（清单 404 或认不出，不算故障）/ 真故障。 */
export type CheckOutcome = "upToDate" | "available" | "unavailable" | "error";
export type InstallOutcome = "installed" | "error";

interface EventBase {
  /** ISO 时间 */
  ts: string;
  /** 更新来源；没拿到清单（通道未启用 / 网络故障）时为 null */
  source: UpdaterSource | null;
  /** 清单里的新版本号；没拿到清单时为 null */
  version: string | null;
  currentVersion: string;
  /** 这一步用了多少毫秒 */
  ms: number;
  /** 失败原因；成功为 null */
  error: string | null;
}

export interface CheckEvent extends EventBase {
  kind: "check";
  outcome: CheckOutcome;
  /** 启动时的静默检查为 true，设置页手动点的是 false */
  silent: boolean;
}

export interface InstallEvent extends EventBase {
  kind: "install";
  outcome: InstallOutcome;
  /** 已下载的字节数 */
  bytes: number;
  /** 下载阶段的平均速度（字节 / 秒）；没下到东西为 null */
  speedBps: number | null;
}

export type UpdaterEvent = CheckEvent | InstallEvent;

export function nowIso(): string {
  return new Date().toISOString();
}

/** 从清单的 platforms.*.url 推更新来源。清单是空的 / 一个地址都没有 → other。 */
export function sourceFromManifest(
  manifest: Record<string, unknown> | null | undefined,
): UpdaterSource {
  const platforms = manifest?.platforms;
  if (!platforms || typeof platforms !== "object") {
    return "other";
  }
  const urls: string[] = [];
  for (const entry of Object.values(platforms as Record<string, unknown>)) {
    const url = (entry as { url?: unknown } | null)?.url;
    if (typeof url === "string") {
      urls.push(url);
    }
  }
  if (urls.length === 0) {
    return "other";
  }
  const hosts = urls.map((url) => {
    try {
      return new URL(url).host.toLowerCase();
    } catch {
      return "";
    }
  });
  if (hosts.every((host) => host === "gitee.com" || host.endsWith(".gitee.com"))) {
    return "gitee";
  }
  if (
    hosts.every(
      (host) =>
        host === "github.com" ||
        host.endsWith(".github.com") ||
        host.endsWith(".githubusercontent.com"),
    )
  ) {
    return "github";
  }
  return "other";
}

export type Verdict = "pass" | "fail" | "insufficient-sample";

export interface UpdaterLogSummary {
  installEvents: number;
  installSuccesses: number;
  /** install 成功占比；没有 install 事件为 null */
  installSuccessRate: number | null;
  checkEvents: number;
  /** check 成功（没有新版或有新版都算）的次数 */
  checkSuccesses: number;
  /** check 成功且来源是 Gitee 镜像的次数 */
  mirrorHits: number;
  /** 镜像命中率；没有成功的 check 为 null */
  mirrorHitRate: number | null;
  sample: "ok" | "insufficient-sample";
  /** 两条判定线的结论；样本不足时都是 insufficient-sample */
  successVerdict: Verdict;
  mirrorHitVerdict: Verdict;
}

/** 解析一行埋点；不是对象、kind 不对、outcome 不对的都当坏行丢掉。 */
export function parseEvent(line: string): UpdaterEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") {
    return null;
  }
  const event = value as Record<string, unknown>;
  if (event.kind === "check") {
    return { ...(event as unknown as CheckEvent), kind: "check" };
  }
  if (event.kind === "install") {
    return { ...(event as unknown as InstallEvent), kind: "install" };
  }
  return null;
}

/** 把本机日志汇总成两条判定线。样本不足时 verdict 是 insufficient-sample，但比率照算（给主理人看趋势）。 */
export function summarizeUpdaterLog(lines: string[]): UpdaterLogSummary {
  const events = lines.map(parseEvent).filter((event): event is UpdaterEvent => event !== null);
  const installs = events.filter((event): event is InstallEvent => event.kind === "install");
  const checks = events.filter((event): event is CheckEvent => event.kind === "check");
  const installSuccesses = installs.filter((event) => event.outcome === "installed").length;
  const checkSuccesses = checks.filter(
    (event) => event.outcome === "upToDate" || event.outcome === "available",
  );
  const mirrorHits = checkSuccesses.filter((event) => event.source === "gitee").length;
  const sample = installs.length < MIN_INSTALL_SAMPLE ? "insufficient-sample" : "ok";
  const installSuccessRate = installs.length === 0 ? null : installSuccesses / installs.length;
  const mirrorHitRate = checkSuccesses.length === 0 ? null : mirrorHits / checkSuccesses.length;
  return {
    installEvents: installs.length,
    installSuccesses,
    installSuccessRate,
    checkEvents: checks.length,
    checkSuccesses: checkSuccesses.length,
    mirrorHits,
    mirrorHitRate,
    sample,
    successVerdict:
      sample === "insufficient-sample"
        ? "insufficient-sample"
        : (installSuccessRate ?? 0) >= SUCCESS_RATE_TARGET
          ? "pass"
          : "fail",
    mirrorHitVerdict:
      sample === "insufficient-sample"
        ? "insufficient-sample"
        : (mirrorHitRate ?? 0) >= MIRROR_HIT_RATE_TARGET
          ? "pass"
          : "fail",
  };
}

function percent(ratio: number | null): string {
  return ratio === null ? "n/a" : `${(ratio * 100).toFixed(1)}%`;
}

const VERDICT_LABEL: Record<Verdict, string> = {
  pass: "达标",
  fail: "未达标",
  "insufficient-sample": "insufficient-sample（样本不足，不下结论）",
};

/** 「复制诊断信息」的文本：先给结论，再附原始行。 */
export function formatDiagnostics(summary: UpdaterLogSummary, lines: string[]): string {
  const head = [
    `OpenResearch 更新诊断（本机 updater-log.jsonl 最近 ${lines.length} 条；由读者主动复制）`,
    `样本：${summary.sample === "ok" ? "ok" : `insufficient-sample（install 事件 ${summary.installEvents} 条，不足 ${MIN_INSTALL_SAMPLE}）`}`,
    `更新成功率：${summary.installSuccesses}/${summary.installEvents} = ${percent(summary.installSuccessRate)}（目标 ≥ 95%）→ ${VERDICT_LABEL[summary.successVerdict]}`,
    `镜像命中率：${summary.mirrorHits}/${summary.checkSuccesses}（check 成功 ${summary.checkEvents} 次）= ${percent(summary.mirrorHitRate)}（目标 ≥ 70%）→ ${VERDICT_LABEL[summary.mirrorHitVerdict]}`,
  ];
  return `${head.join("\n")}\n\n${lines.join("\n")}\n`;
}

/** 读最近 tail 条埋点并汇总成可复制的文本。没有埋点命令（浏览器 / 联调页）时抛错，由界面提示「复制失败」。 */
export async function collectDiagnostics(tail = 50): Promise<string> {
  const lines = await readUpdaterLog(tail);
  return formatDiagnostics(summarizeUpdaterLog(lines), lines);
}
