import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(process.env.PAPER_READER_MINERU_ROOT ?? "src-tauri/resources/mineru");
const marker = resolve(root, "models/.ready");
const modelDir = resolve(root, "models/MinerU-4.5_models_onnx");

mkdirSync(modelDir, { recursive: true });
if (existsSync(marker) && existsSync(modelDir)) {
  console.log(`MinerU basic ONNX models are ready: ${modelDir}`);
  process.exit(0);
}

const defaultUv = `${process.env.HOME ?? ""}/.local/bin/uv`;
const uv = process.env.UV_BIN ?? (existsSync(defaultUv) ? defaultUv : "uv");
const result = spawnSync(
  uv,
  [
    "tool",
    "run",
    "--python",
    "3.12",
    "--from",
    "mineru==4.5.8",
    "mineru-models-download",
    "--tier",
    "basic",
    "--small-backend",
    "onnx",
    "--source",
    "modelscope",
  ],
  {
    stdio: "inherit",
    env: {
      ...process.env,
      MINERU_HOME: root,
      MINERU_MODEL_SMALL_BACKEND: "onnx",
      MINERU_MODEL_ONNX_DEVICE: "cpu",
      MINERU_UPDATE_CHECK_ENABLED: "false",
    },
  },
);

if (result.error) {
  console.error(`Cannot run uv (${uv}): ${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
if (!existsSync(modelDir)) {
  console.error(`Model download did not create ${modelDir}`);
  process.exit(1);
}

const now = new Date().toISOString();
writeFileSync(marker, `${now}\n`);
console.log(`MinerU basic ONNX models are ready: ${modelDir}`);
