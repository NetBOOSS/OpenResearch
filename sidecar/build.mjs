import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SCRIPT_PATH), "..");
const OUTPUT = join(tmpdir(), "openresearch-sidecar-build");
const MINIMUM_REAL_SIDECAR_BYTES = 1024 * 1024;

export function targetTriple(
  platform = process.platform,
  arch = process.arch,
  override = process.env.SIDECAR_TARGET_TRIPLE,
) {
  if (override) {
    return override;
  }
  const architecture = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch;
  if (platform === "darwin") {
    return `${architecture}-apple-darwin`;
  }
  if (platform === "win32") {
    return `${architecture}-pc-windows-msvc`;
  }
  if (platform === "linux") {
    return `${architecture}-unknown-linux-gnu`;
  }
  throw new Error(`不支持的构建平台：${platform}-${arch}`);
}

export function sidecarTargetPath(root = ROOT, triple = targetTriple()) {
  const extension = triple.includes("windows") ? ".exe" : "";
  return join(root, "src-tauri", "binaries", `pi-agent-${triple}${extension}`);
}

export function isBuiltSidecar(path, minimumBytes = MINIMUM_REAL_SIDECAR_BYTES) {
  return existsSync(path) && statSync(path).size >= minimumBytes;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    ...options,
  });
  if (result.error || result.status !== 0) {
    throw result.error ?? new Error(`${command} ${args.join(" ")} 退出码 ${result.status}`);
  }
}

function printSize(path) {
  return statSync(path).size;
}

async function bundle() {
  const { build } = await import("esbuild");
  await build({
    entryPoints: [join(ROOT, "sidecar", "src", "main.mjs")],
    absWorkingDir: join(ROOT, "sidecar"),
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: join(OUTPUT, "sidecar.cjs"),
    minify: true,
    banner: {
      js: "var __SIDECAR_IMPORT_META_URL__ = require('url').pathToFileURL(process.execPath).href;",
    },
    define: { "import.meta.url": "__SIDECAR_IMPORT_META_URL__" },
  });
  console.log(`bundle exit=0 size=${printSize(join(OUTPUT, "sidecar.cjs"))}`);
}

async function main() {
  const ensure = process.argv.includes("--ensure");
  const target = sidecarTargetPath();
  if (ensure && isBuiltSidecar(target)) {
    console.log(`sidecar 已存在，--ensure 跳过构建：${target}`);
    return;
  }
  if (!existsSync(join(ROOT, "sidecar", "node_modules"))) {
    run("pnpm", ["install", "--frozen-lockfile"], {
      cwd: join(ROOT, "sidecar"),
      shell: process.platform === "win32",
    });
  }
  rmSync(OUTPUT, { recursive: true, force: true });
  mkdirSync(OUTPUT, { recursive: true });
  mkdirSync(dirname(target), { recursive: true });

  await bundle();
  const seaConfig = join(OUTPUT, "sea-config.json");
  const seaBlob = join(OUTPUT, "sea-prep.blob");
  writeFileSync(
    seaConfig,
    `${JSON.stringify(
      {
        main: join(OUTPUT, "sidecar.cjs"),
        output: seaBlob,
        disableExperimentalSEAWarning: true,
      },
      null,
      2,
    )}\n`,
  );
  run(process.execPath, ["--build-sea", seaConfig]);
  copyFileSync(seaBlob, target);

  if (process.platform === "darwin") {
    run("codesign", ["--force", "--sign", "-", target]);
    const stripped = join(OUTPUT, "pi-agent-stripped");
    copyFileSync(target, stripped);
    run("strip", [stripped]);
    run("codesign", ["--force", "--sign", "-", stripped]);
    copyFileSync(stripped, target);
  }

  console.log(`build-sea exit=0 size=${printSize(target)} target=${target}`);
  const selftest = spawnSync(target, ["--selftest"], { encoding: "utf8", input: "" });
  if (selftest.error || selftest.status !== 0 || !selftest.stdout.includes('"ok"')) {
    throw selftest.error ?? new Error(`sidecar 自检失败：${selftest.stdout}${selftest.stderr}`);
  }
  console.log(`selftest: ${selftest.stdout.slice(0, 200)}`);
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  main().catch((error) => {
    console.error(error?.stack ?? error);
    process.exitCode = 1;
  });
}
