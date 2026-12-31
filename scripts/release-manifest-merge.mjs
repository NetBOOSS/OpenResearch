// 合并两个单平台更新清单：
//   node scripts/release-manifest-merge.mjs --macos <darwin-aarch64.json> \
//     --windows <windows-x86_64.json> --out latest.json
//
// 两份输入来自同一版本的 GitHub 权威 Release。version / notes / pub_date（以及 platforms
// 之外的任何元数据）必须完全一致；platforms 里只允许平台各自的 url 和 signature，输出保留两边。
import { readFileSync, writeFileSync } from "node:fs";

export const MACOS_TARGET = "darwin-aarch64";
export const WINDOWS_TARGET = "windows-x86_64";

export class ManifestMergeError extends Error {
  constructor(message) {
    super(message);
    this.name = "ManifestMergeError";
  }
}

export function parseArgs(argv) {
  const options = { macos: null, windows: null, out: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length || argv[index].startsWith("--")) {
        throw new ManifestMergeError(`${arg} 后面少了一个值`);
      }
      return argv[index];
    };
    if (arg === "--macos") {
      options.macos = next();
    } else if (arg === "--windows") {
      options.windows = next();
    } else if (arg === "--out") {
      options.out = next();
    } else {
      throw new ManifestMergeError(`不认识的参数 ${arg}（用法见文件头部注释）`);
    }
  }
  for (const [name, value] of Object.entries(options)) {
    if (!value) {
      throw new ManifestMergeError(`缺 --${name} <manifest.json>`);
    }
  }
  return options;
}

function readManifest(path) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new ManifestMergeError(`${path} 不是合法 JSON`);
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new ManifestMergeError(`${path} 不是一个 JSON 对象`);
  }
  return manifest;
}

function validatePlatform(manifest, expectedTarget, path) {
  const { platforms, ...metadata } = manifest;
  if (!platforms || typeof platforms !== "object" || Array.isArray(platforms)) {
    throw new ManifestMergeError(`${path} 缺 platforms 对象`);
  }
  const targets = Object.keys(platforms);
  if (targets.length !== 1 || targets[0] !== expectedTarget) {
    throw new ManifestMergeError(
      `${path} 的 platforms 必须只有一个键：${expectedTarget}（实际是 ${targets.join("、") || "空"}）`,
    );
  }
  const entry = platforms[expectedTarget];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new ManifestMergeError(`${path} 的 ${expectedTarget} 不是一个对象`);
  }
  const keys = Object.keys(entry).sort();
  if (keys.join(",") !== "signature,url") {
    throw new ManifestMergeError(
      `${path} 的 ${expectedTarget} 只能有 signature 和 url（实际是 ${keys.join("、") || "空"}）`,
    );
  }
  if (typeof entry.signature !== "string" || !entry.signature.trim()) {
    throw new ManifestMergeError(`${path} 的 ${expectedTarget}.signature 不能为空`);
  }
  if (typeof entry.url !== "string") {
    throw new ManifestMergeError(`${path} 的 ${expectedTarget}.url 不是字符串`);
  }
  try {
    if (!basename(new URL(entry.url).pathname)) {
      throw new Error("empty");
    }
  } catch {
    throw new ManifestMergeError(`${path} 的 ${expectedTarget}.url 不是带文件名的合法地址`);
  }
  return { metadata, entry };
}

function sameMetadata(left, right, field) {
  if (left[field] !== right[field]) {
    throw new ManifestMergeError(
      `两份清单的 ${field} 不一致：${JSON.stringify(left[field])} / ${JSON.stringify(right[field])}`,
    );
  }
}

export function mergeManifests(macosPath, windowsPath) {
  const macos = readManifest(macosPath);
  const windows = readManifest(windowsPath);
  const macosPart = validatePlatform(macos, MACOS_TARGET, macosPath);
  const windowsPart = validatePlatform(windows, WINDOWS_TARGET, windowsPath);
  for (const field of ["version", "notes", "pub_date"]) {
    sameMetadata(macosPart.metadata, windowsPart.metadata, field);
  }
  const metadataKeys = [
    ...new Set([...Object.keys(macosPart.metadata), ...Object.keys(windowsPart.metadata)]),
  ].sort();
  for (const key of metadataKeys) {
    if (!Object.hasOwn(macosPart.metadata, key) || !Object.hasOwn(windowsPart.metadata, key)) {
      throw new ManifestMergeError(`两份清单的元数据键不一致：${key}`);
    }
    if (JSON.stringify(macosPart.metadata[key]) !== JSON.stringify(windowsPart.metadata[key])) {
      throw new ManifestMergeError(`两份清单的 ${key} 不一致`);
    }
  }
  for (const field of ["version", "notes", "pub_date"]) {
    if (typeof macosPart.metadata[field] !== "string") {
      throw new ManifestMergeError(`两份清单的 ${field} 必须是字符串`);
    }
  }
  return {
    ...macosPart.metadata,
    platforms: {
      [MACOS_TARGET]: macosPart.entry,
      [WINDOWS_TARGET]: windowsPart.entry,
    },
  };
}

function basename(path) {
  return path.split("/").pop() ?? "";
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  try {
    const options = parseArgs(args);
    const merged = mergeManifests(options.macos, options.windows);
    writeFileSync(options.out, `${JSON.stringify(merged, null, 2)}\n`);
    console.log(`已合并 ${options.out}：${MACOS_TARGET} + ${WINDOWS_TARGET}`);
  } catch (error) {
    console.error(`release-manifest-merge：${error.message}`);
    process.exit(1);
  }
}
