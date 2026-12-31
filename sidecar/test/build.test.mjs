import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { isBuiltSidecar, sidecarTargetPath, targetTriple } from "../build.mjs";

test("构建目标按平台解析 triple，Windows 产物带 .exe", () => {
  assert.equal(targetTriple("win32", "x64", undefined), "x86_64-pc-windows-msvc");
  assert.equal(
    sidecarTargetPath("/repo", "x86_64-pc-windows-msvc"),
    join("/repo", "src-tauri", "binaries", "pi-agent-x86_64-pc-windows-msvc.exe"),
  );
  assert.equal(
    sidecarTargetPath("/repo", "aarch64-apple-darwin"),
    join("/repo", "src-tauri", "binaries", "pi-agent-aarch64-apple-darwin"),
  );
});

test("--ensure 不会把 build.rs 的 101 字节占位产物当成真 sidecar", () => {
  const dir = mkdtempSync(join(tmpdir(), "sidecar-build-test-"));
  try {
    const placeholder = join(dir, "pi-agent.exe");
    const real = join(dir, "pi-agent-real.exe");
    writeFileSync(placeholder, "#!/bin/sh\nexit 1\n");
    writeFileSync(real, "x".repeat(1024 * 1024));
    assert.equal(isBuiltSidecar(placeholder), false);
    assert.equal(isBuiltSidecar(real), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
