import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";

const args = new Set(process.argv.slice(2));
const ensureOnly = args.has("--ensure");
const skipModels = args.has("--skip-models");
const skipSelftest = args.has("--skip-selftest");
const resourceRoot = resolve(process.env.PAPER_READER_MINERU_ROOT ?? "src-tauri/resources/mineru");
const stageRoot = resolve(".tmp/mineru-package");
const pythonVersion = process.env.MINERU_PYTHON_VERSION ?? "3.12";
const defaultUv = `${process.env.HOME ?? ""}/.local/bin/uv`;
const uv = process.env.UV_BIN ?? (existsSync(defaultUv) ? defaultUv : "uv");

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    stdio: "inherit",
    ...options,
  });
  if (result.error) {
    throw new Error(`无法执行 ${command}：${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`${command} ${commandArgs.join(" ")} 退出码 ${result.status}`);
  }
}

function platformTriple() {
  if (process.platform === "darwin") {
    return process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
  }
  if (process.platform === "win32") {
    return "x86_64-pc-windows-msvc";
  }
  return `${process.arch}-unknown-linux-gnu`;
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function removeIfExists(path) {
  rmSync(path, { recursive: true, force: true });
}

function flattenPythonInstall(installRoot) {
  const children = readdirSync(installRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => join(installRoot, entry.name));
  if (children.length !== 1) {
    throw new Error(`uv Python 安装目录形状异常：${installRoot}`);
  }
  const managedRoot = children[0];
  for (const entry of readdirSync(managedRoot)) {
    renameSync(join(managedRoot, entry), join(installRoot, entry));
  }
  removeIfExists(managedRoot);
  for (const entry of readdirSync(installRoot, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      removeIfExists(join(installRoot, entry.name));
    }
  }
  removeIfExists(join(installRoot, ".lock"));
  removeIfExists(join(installRoot, ".gitignore"));
  removeIfExists(join(installRoot, ".temp"));
}

function pruneRuntime(pythonRoot) {
  removeIfExists(join(pythonRoot, "include"));
  removeIfExists(join(pythonRoot, "share"));
  if (existsSync(join(pythonRoot, "bin"))) {
    for (const entry of readdirSync(join(pythonRoot, "bin"))) {
      if (/^(2to3|idle|pydoc)/.test(entry)) {
        removeIfExists(join(pythonRoot, "bin", entry));
      }
    }
  }
  const stdlib =
    process.platform === "win32"
      ? join(pythonRoot, "Lib")
      : join(pythonRoot, "lib", `python${pythonVersion}`);
  for (const name of ["idlelib", "tkinter", "turtledemo", "ensurepip", "lib2to3"]) {
    removeIfExists(join(stdlib, name));
  }
  const sitePackages =
    process.platform === "win32" ? join(stdlib, "site-packages") : join(stdlib, "site-packages");
  for (const entry of readdirSync(sitePackages)) {
    if (/^(pip|setuptools|wheel)(\.|$)/.test(entry)) {
      removeIfExists(join(sitePackages, entry));
    }
  }
  for (const entry of [
    "tcl9",
    "tcl9.0",
    "tk9.0",
    "itcl4.3.8",
    "thread3.0.6",
    "libtcl9.0.dylib",
    "libtcl9tk9.0.dylib",
  ]) {
    removeIfExists(join(pythonRoot, "lib", entry));
  }
}

function archive(sourceRoot, entry, outputPath) {
  removeIfExists(outputPath);
  mkdirSync(dirname(outputPath), { recursive: true });
  run("tar", [
    ...(process.platform === "win32" ? ["--force-local"] : []),
    "-czf",
    outputPath,
    "-C",
    sourceRoot,
    entry,
  ]);
}

function directorySize(path) {
  let total = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    total += entry.isDirectory() ? directorySize(child) : statSync(child).size;
  }
  return total;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function validExistingBundle(manifestPath, expectedPlatform) {
  if (!existsSync(manifestPath)) {
    return false;
  }
  try {
    const manifest = readJson(manifestPath);
    if (manifest.schema !== 1 || manifest.platform !== expectedPlatform) {
      return false;
    }
    const runtimePath = join(resourceRoot, manifest.runtimeArchive);
    if (!existsSync(runtimePath) || sha256(runtimePath) !== manifest.runtimeSha256) {
      return false;
    }
    if (!manifest.modelsArchive || !manifest.modelsSha256) {
      return false;
    }
    const modelsPath = join(resourceRoot, manifest.modelsArchive);
    return existsSync(modelsPath) && sha256(modelsPath) === manifest.modelsSha256;
  } catch {
    return false;
  }
}

const triple = platformTriple();
const manifestPath = join(resourceRoot, "bundle.json");
if (ensureOnly && validExistingBundle(manifestPath, triple)) {
  const manifest = readJson(manifestPath);
  const runtimeBytes = statSync(join(resourceRoot, manifest.runtimeArchive)).size;
  const modelBytes = statSync(join(resourceRoot, manifest.modelsArchive)).size;
  console.log(
    `MinerU bundle is ready: runtime ${(runtimeBytes / 1024 / 1024).toFixed(1)}MB, ` +
      `models ${(modelBytes / 1024 / 1024).toFixed(1)}MB, ` +
      `compressed total ${((runtimeBytes + modelBytes) / 1024 / 1024).toFixed(1)}MB`,
  );
  process.exit(0);
}

mkdirSync(resourceRoot, { recursive: true });
if (!skipModels) {
  run(process.execPath, [resolve("scripts/mineru-ensure.mjs")], {
    env: {
      ...process.env,
      PAPER_READER_MINERU_ROOT: resourceRoot,
    },
  });
}

removeIfExists(stageRoot);
const pythonRoot = join(stageRoot, "python");
mkdirSync(pythonRoot, { recursive: true });
run(uv, [
  "python",
  "install",
  pythonVersion,
  "--install-dir",
  pythonRoot,
  "--no-bin",
  "--no-registry",
  "--compile-bytecode",
]);
flattenPythonInstall(pythonRoot);

const pythonExecutable =
  process.platform === "win32"
    ? join(pythonRoot, "python.exe")
    : join(pythonRoot, "bin", "python3");
const sitePackages =
  process.platform === "win32"
    ? join(pythonRoot, "Lib", "site-packages")
    : join(pythonRoot, "lib", `python${pythonVersion}`, "site-packages");
run(uv, [
  "pip",
  "install",
  "--no-deps",
  "--python",
  pythonExecutable,
  "--target",
  sitePackages,
  "-r",
  resolve("src-tauri/resources/mineru/runtime/requirements.txt"),
]);
pruneRuntime(pythonRoot);

if (!skipSelftest) {
  run(pythonExecutable, ["-c", "from mineru.parser import parse"], {
    env: {
      ...process.env,
      MINERU_HOME: skipModels ? resourceRoot : resourceRoot,
      MINERU_MODEL_SOURCE: "local",
      MINERU_MODEL_SMALL_BACKEND: "onnx",
      MINERU_MODEL_ONNX_DEVICE: "cpu",
      MINERU_UPDATE_CHECK_ENABLED: "false",
    },
  });
}

const runtimeArchive = `python-runtime-${triple}.tar.gz`;
archive(stageRoot, "python", join(resourceRoot, runtimeArchive));

const modelArchive = "mineru-models.tar.gz";
const modelsUncompressedBytes = skipModels
  ? null
  : directorySize(join(resourceRoot, "models", "MinerU-4.5_models_onnx"));
if (!skipModels) {
  archive(join(resourceRoot, "models"), "MinerU-4.5_models_onnx", join(resourceRoot, modelArchive));
}

if (!skipModels) {
  const modelsRoot = join(resourceRoot, "models");
  removeIfExists(modelsRoot);
  mkdirSync(modelsRoot, { recursive: true });
  writeFileSync(join(modelsRoot, ".gitkeep"), "\n");
}

const manifest = {
  schema: 1,
  mineruVersion: "4.5.8",
  pythonVersion,
  platform: triple,
  runtimeArchive,
  runtimeSha256: sha256(join(resourceRoot, runtimeArchive)),
  runtimeUncompressedBytes: directorySize(pythonRoot),
  modelsArchive: skipModels ? null : modelArchive,
  modelsSha256: skipModels ? null : sha256(join(resourceRoot, modelArchive)),
  modelsUncompressedBytes,
};
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

const runtimeBytes = statSync(join(resourceRoot, runtimeArchive)).size;
const modelBytes = skipModels ? 0 : statSync(join(resourceRoot, modelArchive)).size;
console.log(
  `MinerU bundle: runtime ${runtimeArchive} ${(runtimeBytes / 1024 / 1024).toFixed(1)}MB, ` +
    `models ${modelArchive} ${(modelBytes / 1024 / 1024).toFixed(1)}MB, ` +
    `compressed total ${((runtimeBytes + modelBytes) / 1024 / 1024).toFixed(1)}MB`,
);
console.log(`Manifest: ${manifestPath}`);
