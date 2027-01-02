# MinerU 内置融合第二阶段：便携 CPU basic 运行时

## 交付结论

第二阶段把第一阶段的外部 Python 依赖推进为可随 Tauri 资源分发的便携包：

- **Slim Python runtime**：使用 uv 管理的 CPython 3.12.16 standalone 安装，按精确版本清单安装 76 个 CPU basic 依赖；明确排除 Torch、torchvision、llama.cpp、VLM、WebUI、FastAPI/Uvicorn 服务端和 ModelScope 运行时依赖。
- **模型包**：仅包含 `MinerU-4.5_models_onnx`，不再携带下载缓存、锁文件或派生缓存。
- **分发形态**：两个 `tar.gz` 归档加一个 `bundle.json` 清单；构建后由 Tauri resource 目录带入安装包。
- **首次启动**：第一次解析时懒解压到应用数据目录，SHA-256 校验通过才落位，失败即走 pdf.js 兜底。
- **语义不变**：pdf.js 仍负责渲染和 TextLayer；`paper_pages` 指纹缓存、打开文献缓存、后台补齐和失败回退均保持第一阶段行为。

## 体积实测

| 组件 | 压缩后 | 解压后 |
| --- | ---: | ---: |
| Python runtime（macOS aarch64） | 108.2 MiB | 388.3 MiB |
| MinerU basic ONNX models | 374.8 MiB | 433.2 MiB |
| **合计** | **483.0 MiB** | **821.5 MiB** |

压缩形态为 `tar.gz`，tar 保留 Unix 执行位；Windows 使用 `python.exe`。最终 DMG / NSIS 还会再压缩一次，安装包实际增量可能低于 483.0 MiB，但资源目录按该上限规划。

## 目录与构建

```text
src-tauri/resources/mineru/
├── README.md
├── runtime/
│   ├── parse_worker.py
│   └── requirements.txt        # 精确版本，入 Git
├── models/.gitkeep
├── python-runtime-<platform>.tar.gz   # 生成，不入 Git
├── mineru-models.tar.gz              # 生成，不入 Git
└── bundle.json                        # 生成，不入 Git
```

命令：

```bash
pnpm mineru:package               # 下载/校验模型并重建完整 bundle
pnpm mineru:package -- --ensure   # 已有且哈希正确时跳过
pnpm mineru:package -- --skip-models
pnpm mineru:package -- --skip-selftest
```

`tauri.conf.json` 的 `beforeBuildCommand` 已接入 `pnpm mineru:package -- --ensure`。发布工作流在 macOS / Windows 分别安装 uv，因此 fresh CI 机器会自动构建本平台 runtime；本地开发没有 bundle 时仍可走 `python3` 或环境变量指定的解释器，并保持 pdf.js 兜底。

## 首次启动 staging

1. 读取 resource 根下的 `bundle.json`，校验 `schema=1` 与平台。
2. 计算 runtime / models 归档 SHA-256，必须与清单一致。
3. 在 `<app_data>/mineru` 下创建权限 `0700` 的私有目录。
4. 解压到 `.<component>.unpacking.<pid>` 临时目录；tar 解析失败、形状不对或哈希不符都不落正式目录。
5. 校验 runtime 必须包含 `python/`，models 必须包含 `MinerU-4.5_models_onnx/`。
6. 原子替换到 `<app_data>/mineru/runtime` 与 `<app_data>/mineru/models`，写 `.stage.json` 指纹标记。
7. 后续请求读取标记并跳过 staging；worker 环境固定 `local + onnx + cpu`，不会隐式联网下载。

staging 在 `spawn_blocking` 中执行，不占数据库锁，也不阻塞 UI 线程。第一次成功解析前的解压耗时会计入该次 MinerU 命令；失败时前端继续走 pdf.js。

## Windows 验证

- 本机已安装 `x86_64-pc-windows-msvc` Rust target，但交叉 `cargo check` 在 `ring` / `aws-lc-sys` 的 C 构建处因宿主机没有 Windows SDK / MSVC 头文件失败；这是交叉工具链限制，不是 Rust 代码类型错误。
- CI 新增：
  - `rust-windows` 继续在 Windows runner 上运行全部 Rust 测试。
  - `mineru-windows-package` 在 Windows runner 上安装 uv，实际构建 CPython + MinerU 依赖 + 模型归档，并校验 manifest 平台与两个归档存在。
  - 发布工作流的 macOS / Windows build 均安装 uv，保证 `beforeBuildCommand` 可执行。
- 尚未在本机真实 Windows 系统上运行 15 页 PDF 解析；这是剩余风险，而非已验收结论。

## 验证结果

- `pnpm mineru:package`：构建 108.2 MiB runtime + 374.8 MiB models，总计 483.0 MiB。
- `pnpm mineru:package -- --ensure`：两次哈希校验通过并跳过重复构建。
- Rust 单测：新增归档哈希不匹配拒绝、成功解压与幂等 staging、无 bundle 的开发路径兼容、平台 Python 可执行名测试。
- 忽略型端到端测试：从 `bundle.json` + 两个归档懒解压，使用便携 Python 解析 `1706.03762.pdf` 全 15 页，首页包含 “Attention Is All You Need”。
- `cargo test --manifest-path src-tauri/Cargo.toml --lib`、`cargo clippy ... -D warnings`、`pnpm typecheck`、`pnpm format:check` 通过（第二阶段最终值见提交时验证记录）。

## 剩余风险

1. **Windows 真机解析未跑**：CI 能构建包和跑 Rust 测试，但没有在本机 Windows 上执行 ONNX 推理；需要后续 Windows 真机或带 fixture 的 CI 解析用例。
2. **首次解压占用约 821.5 MiB 磁盘**：压缩包 483.0 MiB 保留在资源目录，解压后再占用 821.5 MiB；后续可研究按需删除资源归档或共享模型目录。
3. **构建供应链**：Python 归档哈希在生成后锁定，但 `requirements.txt` 是精确版本而非每个 wheel 的 SHA-256 锁；后续可引入 `uv lock` / 内部镜像进一步固化。
4. **安装包最终增量未实测**：DMG / NSIS 会对 tar.gz 二次压缩，483.0 MiB 是保守资源增量，不是最终安装包实测值。
5. **模型未裁剪**：保留完整 basic 模型组合（layout、OCR、公式、表格）；如果后续确认 tiny OCR 或 seal 模型可裁，仍有少量空间。
6. **更新迁移未做**：应用更新会按新 manifest 重新 staging，但没有清理旧版本或做增量下载；发布前需要磁盘预算和清理策略。

## 边界

不合并 `main`，不发版，不改翻译链路，不引入 GPU / MPS / VLM / standard / advanced。pdf.js 渲染、TextLayer、划选、搜索、备注、高亮、`paper_pages` 指纹缓存和失败回退语义均保持不变。
