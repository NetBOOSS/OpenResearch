import { describe, expect, it, vi } from "vitest";
import { readUpdaterLog } from "../../api/updater";
import {
  MIN_INSTALL_SAMPLE,
  formatDiagnostics,
  parseEvent,
  sourceFromManifest,
  summarizeUpdaterLog,
} from "../telemetry";

vi.mock("../../api/updater", () => ({ readUpdaterLog: vi.fn() }));

const giteeUrl =
  "https://gitee.com/netboss/OpenResearch/releases/download/v0.4.5/OpenResearch.app.tar.gz";
const githubUrl =
  "https://github.com/NetBOOSS/OpenResearch/releases/download/v0.4.5/OpenResearch.app.tar.gz";

function manifest(...urls: string[]) {
  return {
    version: "0.4.5",
    platforms: Object.fromEntries(
      urls.map((url, index) => [`target-${index}`, { url, signature: "S" }]),
    ),
  };
}

describe("更新来源：从清单里的下载地址推", () => {
  it("全在 gitee.com → gitee；全在 GitHub → github", () => {
    expect(sourceFromManifest(manifest(giteeUrl))).toBe("gitee");
    expect(sourceFromManifest(manifest(githubUrl))).toBe("github");
    expect(
      sourceFromManifest(
        manifest(
          "https://github.com/x/y/releases/download/v1/a.tar.gz",
          "https://objects.githubusercontent.com/x",
        ),
      ),
    ).toBe("github");
  });

  it("混着、空的、没有地址、地址不合法 → other", () => {
    expect(sourceFromManifest(manifest(giteeUrl, githubUrl))).toBe("other");
    expect(sourceFromManifest({})).toBe("other");
    expect(sourceFromManifest({ platforms: {} })).toBe("other");
    expect(sourceFromManifest({ platforms: { a: { url: "not a url" } } })).toBe("other");
    expect(sourceFromManifest(null)).toBe("other");
    expect(sourceFromManifest(undefined)).toBe("other");
  });
});

function check(outcome: string, source: string | null) {
  return JSON.stringify({
    ts: "2026-12-31T00:00:00.000Z",
    kind: "check",
    outcome,
    silent: true,
    source,
    version: "0.4.5",
    currentVersion: "0.4.4",
    ms: 1200,
    error: null,
  });
}

function install(outcome: string, source: string | null = "gitee") {
  return JSON.stringify({
    ts: "2026-12-31T00:00:00.000Z",
    kind: "install",
    outcome,
    source,
    version: "0.4.5",
    currentVersion: "0.4.4",
    ms: 40_000,
    bytes: 51_316_016,
    speedBps: 1_282_900,
    error: outcome === "error" ? "Minisign(InvalidSignature)" : null,
  });
}

describe("两周判定线：更新成功率 ≥ 95%、镜像命中率 ≥ 70%", () => {
  it("空日志：比率为 n/a，样本不足，两条判定线都是 insufficient-sample", () => {
    const summary = summarizeUpdaterLog([]);
    expect(summary).toMatchObject({
      installEvents: 0,
      installSuccessRate: null,
      mirrorHitRate: null,
      sample: "insufficient-sample",
      successVerdict: "insufficient-sample",
      mirrorHitVerdict: "insufficient-sample",
    });
  });

  it(`install 事件不足 ${MIN_INSTALL_SAMPLE} 条：比率照算，但不给达标 / 未达标结论`, () => {
    const lines = Array.from({ length: MIN_INSTALL_SAMPLE - 1 }, () => install("installed"));
    const summary = summarizeUpdaterLog(lines);
    expect(summary.installSuccessRate).toBe(1);
    expect(summary.sample).toBe("insufficient-sample");
    expect(summary.successVerdict).toBe("insufficient-sample");
    expect(summary.mirrorHitVerdict).toBe("insufficient-sample");
  });

  it("刚好 30 条：样本 ok；29 成功（96.7%）达标，28 成功（93.3%）未达标", () => {
    const good = [...Array(29).fill(install("installed")), install("error")];
    expect(good.length).toBe(MIN_INSTALL_SAMPLE);
    const passing = summarizeUpdaterLog(good);
    expect(passing.sample).toBe("ok");
    expect(passing.successVerdict).toBe("pass");
    const bad = [...Array(28).fill(install("installed")), install("error"), install("error")];
    expect(summarizeUpdaterLog(bad).successVerdict).toBe("fail");
  });

  it("镜像命中率只看 check 成功的那些：21/30 = 70% 达标，20/30 未达标；故障与未启用的 check 不进分母", () => {
    const gitee = Array(21).fill(check("upToDate", "gitee"));
    const github = Array(9).fill(check("available", "github"));
    const noise = [check("error", null), check("unavailable", null), check("upToDate", "other")];
    const installs = Array(MIN_INSTALL_SAMPLE).fill(install("installed"));
    const summary = summarizeUpdaterLog([...gitee, ...github, ...noise, ...installs]);
    expect(summary.checkEvents).toBe(33);
    expect(summary.checkSuccesses).toBe(31);
    expect(summary.mirrorHits).toBe(21);
    expect(summary.mirrorHitRate).toBeCloseTo(21 / 31, 10);
    expect(summary.mirrorHitVerdict).toBe("fail");

    const hit = summarizeUpdaterLog([
      ...Array(20).fill(check("upToDate", "gitee")),
      ...Array(8).fill(check("upToDate", "github")),
      ...Array(2).fill(check("error", null)),
      ...installs,
    ]);
    expect(hit.mirrorHitRate).toBeCloseTo(20 / 28, 10);
    expect(hit.mirrorHitVerdict).toBe("pass");
  });

  it("坏行（不是 JSON、不是对象、kind 不对）直接跳过", () => {
    expect(
      summarizeUpdaterLog(["", "{", "42", JSON.stringify({ kind: "toast" }), install("installed")]),
    ).toMatchObject({
      installEvents: 1,
      installSuccesses: 1,
    });
    expect(parseEvent("{")).toBeNull();
    expect(parseEvent(JSON.stringify({ kind: "x" }))).toBeNull();
  });
});

describe("复制诊断信息", () => {
  it("文本先给结论再附原始行；样本不足时写明 insufficient-sample", async () => {
    const lines = [install("installed"), check("available", "gitee")];
    vi.mocked(readUpdaterLog).mockResolvedValue(lines);
    const { collectDiagnostics } = await import("../telemetry");
    const text = await collectDiagnostics(50);
    expect(readUpdaterLog).toHaveBeenCalledWith(50);
    expect(text).toContain("insufficient-sample");
    expect(text).toContain("更新成功率：1/1 = 100.0%（目标 ≥ 95%）");
    expect(text).toContain("镜像命中率：1/1");
    expect(text.endsWith(`${lines[1]}\n`)).toBe(true);
  });

  it("formatDiagnostics：比率为 n/a 时不写成 NaN%", () => {
    const text = formatDiagnostics(summarizeUpdaterLog([]), []);
    expect(text).toContain("更新成功率：0/0 = n/a");
    expect(text).not.toContain("NaN");
  });
});
