# MinerU basic ONNX runtime

`runtime/parse_worker.py` is the only process boundary. The Tauri host starts it
with `MINERU_MODEL_SOURCE=local`, `MINERU_MODEL_SMALL_BACKEND=onnx`, and
`MINERU_MODEL_ONNX_DEVICE=cpu`, then exchanges line-delimited JSON on stdio.

`models/` is populated by `pnpm mineru:ensure` and is intentionally not checked
in. The complete basic ONNX bundle is about 435 MiB.
