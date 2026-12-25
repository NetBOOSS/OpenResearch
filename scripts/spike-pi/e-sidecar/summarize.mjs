/**
 * A6 + A8-h 的证据汇总：读取 build.sh 的 measurements.txt、ask 结果，以及 Tauri 探针在
 * open / 最小环境两种启动下的输出，合成 docs/reports/assets/p2a-e.json 与 p2a-h-*.json。
 * 数字一律从测量文件里读，不在这里写死。
 */
import { existsSync, readFileSync } from "node:fs";
import { writeEvidence } from "../lib/common.mjs";

const SIDE = "/tmp/pr_smoke/p2a/sidecar";
const P2A = "/tmp/pr_smoke/p2a";
const APP = `${P2A}/tauri-target/release/bundle/macos/p2a-mini.app`;

function parseMeasurements() {
  const text = readFileSync(`${SIDE}/measurements.txt`, "utf8");
  const rows = {};
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const kv = line.match(/^([a-z_]+)=(\d+)$/);
    if (kv) {
      rows[kv[1]] = Number(kv[2]);
      continue;
    }
    const series = line.match(/^(node_bundle|sea_binary|sea_stripped):([\d ]+)$/);
    if (series) {
      current = series[1];
      rows[current] = series[2].trim().split(/\s+/).map(Number);
    }
  }
  return rows;
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    min: sorted[0],
    p50: sorted[Math.floor(sorted.length / 2)],
    max: sorted.at(-1),
    all: sorted,
  };
}

const measurements = parseMeasurements();
const askResult = JSON.parse(readFileSync(`${SIDE}/ask-result.txt`, "utf8"));
const askResultStripped = JSON.parse(readFileSync(`${SIDE}/ask-result-stripped.txt`, "utf8"));
const readProbe = (name) => JSON.parse(readFileSync(`${P2A}/app-probe-${name}.json`, "utf8"));

// Tauri 探针在 open / 最小环境两种启动下的结果（run-probe.sh 每启动一次拷一份）。
// 默认构建（未 strip 的 SEA）必有；strip 版是可选的第二次构建。
function bundleEvidence(suffix, label) {
  const meta = readProbe(`meta${suffix}`);
  const open = readProbe(`open${suffix}`);
  const minimalEnv = readProbe(`minimal${suffix}`);
  return {
    label,
    externalBinBytes: meta.externalBinBytes,
    appKib: meta.appKib,
    appMib: +(meta.appKib / 1024).toFixed(2),
    sidecarSelftestMsInsideApp: {
      open: open.sidecar.selftest.ms,
      minimalEnv: minimalEnv.sidecar.selftest.ms,
    },
    sidecarAskInsideApp: {
      open: open.sidecar.ask.ms,
      minimalEnv: minimalEnv.sidecar.ask.ms,
    },
  };
}

const builds = { sea: bundleEvidence("", "SEA 产物原样打进 .app") };
if (existsSync(`${P2A}/app-probe-meta-stripped.json`)) {
  builds.seaStripped = bundleEvidence("-stripped", "strip + 重签名后的 SEA 打进 .app");
}

const toMiB = (bytes) => +(bytes / 1024 / 1024).toFixed(2);

const evidence = {
  bundle: {
    tool: "esbuild --bundle --platform=node --format=cjs --minify",
    bytes: measurements.node_bundle_size,
    mib: toMiB(measurements.node_bundle_size),
  },
  sea: {
    tool: "node --build-sea（Node 26 内置；postject 1.0.0-alpha.6 的旧注法在 Node 26 上触发 SEA magic 断言，已弃用）",
    bytes: measurements.sea_size,
    mib: toMiB(measurements.sea_size),
    nodeBinaryBytes: measurements.node_binary_size,
    gzippedBytes: measurements.sea_gzip_size,
    coldStartSelftestMs: stats(measurements.sea_binary.slice(1)),
    firstRunMs: measurements.sea_binary[0],
    // strip + 重签名之后：体积小三成，selftest 与真模型轮都还能跑。
    stripped: {
      recipe: "strip <SEA 产物> && codesign --force --sign -",
      bytes: measurements.sea_stripped_size,
      mib: toMiB(measurements.sea_stripped_size),
      gzippedBytes: measurements.sea_stripped_gzip_size,
      coldStartSelftestMs: stats(measurements.sea_stripped.slice(1)),
      firstRunMs: measurements.sea_stripped[0],
    },
  },
  plainNodeBundle: { coldStartSelftestMs: stats(measurements.node_bundle) },
  fullStack: { askResult, askResultStripped },
  tauriBundle: {
    app: APP,
    externalBin: "Contents/MacOS/paper-reader-agent",
    builds,
  },
  finishedAt: new Date().toISOString(),
};
const path = writeEvidence("e", evidence);
console.log(`evidence: ${path}`);

// h 的证据：默认构建在两种启动方式下的原始探针输出。
writeEvidence("h-open", readProbe("open"));
writeEvidence("h-minimal", readProbe("minimal"));
console.log("evidence: docs/reports/assets/p2a-h-open.json, p2a-h-minimal.json");
