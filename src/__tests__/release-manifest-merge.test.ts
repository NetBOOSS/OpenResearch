import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(process.cwd(), "scripts/release-manifest-merge.mjs");

let dir = "";
let files: Record<string, string> = {};

function run(args: string[]) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

function manifest(platform: "macos" | "windows", overrides: Record<string, unknown> = {}) {
  const target = platform === "macos" ? "darwin-aarch64" : "windows-x86_64";
  const file =
    platform === "macos" ? "OpenResearch.app.tar.gz" : "OpenResearch_0.2.0_x64-setup.exe";
  return {
    version: "0.2.0",
    notes: "- 同一份更新说明",
    pub_date: "2026-12-31T00:00:00Z",
    platforms: {
      [target]: {
        signature: `${platform.toUpperCase()}_SIGNATURE`,
        url: `https://github.com/NetBOOSS/OpenResearch/releases/download/v0.2.0/${file}`,
      },
    },
    ...overrides,
  };
}

function writeInputs(macos: Record<string, unknown>, windows: Record<string, unknown>) {
  writeFileSync(files.macos, `${JSON.stringify(macos, null, 2)}\n`);
  writeFileSync(files.windows, `${JSON.stringify(windows, null, 2)}\n`);
}

function merge() {
  return run(["--macos", files.macos, "--windows", files.windows, "--out", files.out]);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "paper-reader-manifest-merge-"));
  files = {
    macos: join(dir, "macos.json"),
    windows: join(dir, "windows.json"),
    out: join(dir, "latest.json"),
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("release-manifest-merge：双平台清单合并", () => {
  it("按稳定 CLI 合并 darwin-aarch64 与 windows-x86_64", () => {
    writeInputs(manifest("macos"), manifest("windows"));
    const result = merge();
    expect(result.err).toBe("");
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain("darwin-aarch64 + windows-x86_64");
    const latest = JSON.parse(readFileSync(files.out, "utf8"));
    expect(latest.version).toBe("0.2.0");
    expect(latest.notes).toBe("- 同一份更新说明");
    expect(latest.pub_date).toBe("2026-12-31T00:00:00Z");
    expect(Object.keys(latest.platforms)).toEqual(["darwin-aarch64", "windows-x86_64"]);
    expect(latest.platforms["darwin-aarch64"].signature).toBe("MACOS_SIGNATURE");
    expect(latest.platforms["windows-x86_64"].signature).toBe("WINDOWS_SIGNATURE");
  });

  it("version / notes / pub_date 任一不一致都大声失败，不写输出", () => {
    for (const field of ["version", "notes", "pub_date"]) {
      writeInputs(
        manifest("macos"),
        manifest("windows", { [field]: field === "version" ? "0.3.0" : `${field}-other` }),
      );
      const result = merge();
      expect(result.code, result.err).toBe(1);
      expect(result.err).toContain(`两份清单的 ${field} 不一致`);
      expect(result.err).not.toContain("已合并");
    }
  });

  it("平台键、平台字段和 platforms 之外的元数据都必须符合合同", () => {
    writeInputs(manifest("macos"), manifest("macos"));
    expect(merge().err).toContain("windows-x86_64");

    const extraField = JSON.parse(JSON.stringify(manifest("windows")));
    extraField.platforms["windows-x86_64"].extra = "not allowed";
    writeInputs(manifest("macos"), extraField);
    expect(merge().err).toContain("只能有 signature 和 url");

    writeInputs(manifest("macos", { channel: "stable" }), manifest("windows"));
    expect(merge().err).toContain("元数据键不一致：channel");
  });
});
