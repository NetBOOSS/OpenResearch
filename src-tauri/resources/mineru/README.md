# MinerU basic ONNX portable bundle

`runtime/parse_worker.py` is the only process boundary. `runtime/requirements.txt`
is the exact CPU basic package set: MinerU 4.5.8 and its ONNX dependencies,
without Torch, llama.cpp, VLM, WebUI, or server-only packages.

Build the distributable bundle with `pnpm mineru:package`. It creates:

- `python-runtime-<platform>.tar.gz` — relocatable CPython 3.12 plus the slim package set.
- `mineru-models.tar.gz` — `MinerU-4.5_models_onnx`.
- `bundle.json` — archive names, platform, SHA-256 fingerprints, and byte counts.

The macOS aarch64 measurement is 108.2 MiB runtime + 374.8 MiB models =
483.0 MiB compressed (about 821.5 MiB unpacked). Archives, the manifest, models,
and any generated Python directory are intentionally not committed. `tauri build`
runs `pnpm mineru:package -- --ensure`; `--ensure` rebuilds only when the bundle
is absent or its hash no longer matches.

At first parse, the Rust host verifies both archive hashes, unpacks into
`<app_data>/mineru` through a temporary directory, writes `.stage.json` markers,
and only then starts the worker with `MINERU_MODEL_SOURCE=local`,
`MINERU_MODEL_SMALL_BACKEND=onnx`, and `MINERU_MODEL_ONNX_DEVICE=cpu`.
