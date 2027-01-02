# MinerU 内置融合第一阶段：basic ONNX 精简运行时

## 结论与边界

本阶段落地「内置 MinerU basic ONNX 解析 + pdf.js 兜底」的最小可跑链路：

- **只替换解析 / 文本抽取层**：打开文献和后台补齐优先调用 MinerU，结果写入既有 `paper_pages` 页文本缓存。
- **pdf.js 继续负责页面渲染**：`PdfPage.vue` 的 canvas 与官方 TextLayer 不改；划选、搜索、备注、高亮和渲染几何继续用 pdf.js。
- **pdf.js 文本层保留为兜底**：MinerU worker、模型、解析或超时失败时，打开路径回退 `getTextContent() → itemsToText()`，后台补齐回退同一套前端抽取。
- **只做 CPU basic ONNX**：强制 `MINERU_MODEL_SOURCE=local`、`MINERU_MODEL_SMALL_BACKEND=onnx`、`MINERU_MODEL_ONNX_DEVICE=cpu`；不接 GPU、MPS、VLM。
- **暂不改动翻译链路**：整篇翻译的切段、表格剔除和排版保真对位仍使用现有 pdf.js 全文管线，等条目 60 的翻译修复收口后再把 MinerU 文本接入翻译素材，避免两套文本坐标系互相踩。

## 现有解析链路盘点

| 位置 | 现状 | 第一阶段处理 |
| --- | --- | --- |
| `src/reader/pdfjs.ts` | 唯一 pdf.js 加载入口，负责 worker 初始化 | 保留，页面渲染与兜底共用 |
| `src/components/reader/PdfPage.vue` | 页面渲染、官方 TextLayer、划选与搜索几何 | 不改 |
| `src/components/reader/PdfReader.vue` | `pageItems()` / `extractFullText()` 逐页取 pdf.js 文本；`cachePageTexts()` 写页缓存 | `cachePageTexts()` 先走 MinerU，失败回退 pdf.js；翻译用 `extractFullText()` 暂不改 |
| `src/reader/backfill.ts` | 未打开文献用 pdf.js 隐藏补齐 | 每篇先 MinerU，失败回退原 pdf.js 抽取 |
| `src-tauri/src/paper/pages.rs` | `paper_pages` 页文本缓存与 SHA-256 指纹 | 继续作为 MinerU/pdf.js 共用结果缓存 |
| `src-tauri/src/paper/metadata.rs` | 导入识别的首页元数据用 `pdf-extract` | 本阶段不替换，避免导入元数据行为漂移 |
| 科研大脑、FTS、Agent 页上下文 | 从 `paper_pages` 或前端注册的页文本读取 | 页缓存由 MinerU 优先提供；前端注册文本仍由 pdf.js 提供，待翻译收口后统一切换 |

## 组件目录

```text
src-tauri/resources/mineru/
├── README.md
├── runtime/
│   └── parse_worker.py          # stdio 行式 JSON worker
└── models/
    ├── .gitkeep
    └── MinerU-4.5_models_onnx/  # pnpm mineru:ensure 生成，约 435MB，不入库
```

`src-tauri/src/mineru/mod.rs` 是 Rust 宿主侧运行时；`src/api/library.ts` 暴露前端命令；`scripts/mineru-ensure.mjs` 负责下载并校验 basic ONNX 模型。模型目录被 `.gitignore` 排除，Tauri bundle 通过 `resources/mineru` 带入。

## Worker 协议

宿主 → worker（stdin，一行 JSON）：

```json
{"type":"parse","id":"mineru-1","path":"/path/to.pdf","pages":"all"}
{"type":"shutdown"}
```

worker → 宿主（stdout，一行 JSON）：

```json
{"type":"ready","protocol":1}
{"type":"parse_done","id":"mineru-1","pages":[{"pageNo":1,"text":"..."}]}
{"type":"parse_error","id":"mineru-1","message":"..."}
{"type":"fatal","message":"..."}
```

MinerU 日志与进度走 stderr，追加到 `<app_data>/logs/mineru.log`，不污染协议通道。

## 生命周期

1. **懒启动**：第一次 `mineru_parse_paper` 才启动 worker；应用启动只注册 runtime，不预加载 435MB 模型。
2. **握手**：等待 `ready`，20 秒未握手或启动即退出则报错，前端走兜底。
3. **串行解析**：同一 worker 一次只处理一篇，避免并发 CPU ONNX 推理和模型会争抢。
4. **超时**：单篇 10 分钟；超时后优雅关闭失败即 kill，下次请求重新拉起。
5. **显式停止**：`stop_mineru_runtime` 可停止；应用 `RunEvent::Exit` 也会发送 `shutdown`，3 秒内未退出则 kill。
6. **无网络**：模型 source 固定 `local`，缺失资产直接失败，不隐式下载。

## 输出规整

- 页号 = MinerU `page_idx + 1`，按页号升序。
- 按 MinerU reading order 遍历顶层 block。
- `aside_text`、`header`、`footer`、`page_number` 不进入正文。
- 行内 text / inline equation 按顺序拼接；顶层 block 之间用空行分隔，保持 `paper_pages` 现有“段落间空行”约定。
- 表格、列表和公式的文字内容按 block 树递归保留为纯文本；本阶段不把 Markdown 结构写入数据库。

## 结果缓存与回退

1. Rust 命令完成 MinerU 解析后直接调用 `save_page_texts()`；同页 SHA-256 未变则跳过。
2. 写入成功且发生变更时，沿用现有科研大脑 `enqueue_missing()` 入队逻辑。
3. 打开文献时：`cachePageTexts()` 先调 `mineru_parse_paper`；成功即结束，失败静默回退 pdf.js `fullTextOf()` 并调用 `save_page_texts()`。
4. 隐藏补齐时：每篇先 MinerU；MinerU 失败再用原 `extractPages()`；两者都失败才计入 `failed` 并展示合并后的错误。
5. 页渲染、TextLayer、划选、搜索、备注、高亮和翻译排版保真不依赖 MinerU 成败。

## 打包策略

- **当前提交**：worker 源码、Rust supervisor、命令接线、模型下载脚本和设计文档；435MB 模型不入 Git。
- **构建准备**：执行 `pnpm mineru:ensure`，用 ModelScope 下载 `MinerU-4.5_models_onnx` 到资源目录并写 `.ready` 标记。
- **macOS 本地验证**：可用 `PAPER_READER_MINERU_PYTHON` 指向已安装 MinerU 的 Python 解释器，`PAPER_READER_MINERU_HOME` 指向本地模型根。
- **后续硬化**：发布包内置跨平台 Python runtime（python-build-standalone 或等价方案）、签名 / 权限校验、Windows path / console-window 测试、更新包增量复用模型。Windows 代码已预留 `CREATE_NO_WINDOW` 与最小环境变量集合，但不在本阶段验收。

## 测试计划

### 自动化

- `src-tauri/src/mineru/mod.rs`：
  - 环境变量必须强制 local + ONNX + CPU。
  - 忽略型端到端测试用 `1706.03762.pdf` 全文解析，断言 15 页且首页包含标题。
- `src/reader/__tests__/backfill.test.ts`：
  - MinerU 成功时不加载 PDF、不重复 `save_page_texts`。
  - MinerU 失败时走 pdf.js 兜底并保存规整文本。
- `src/components/reader/__tests__/PdfReader.test.ts`：
  - MinerU 成功时直接写页缓存，pdf.js 仍完成渲染。
  - MinerU 失败时既有 pdf.js 页缓存用例继续通过。
- 全量：`pnpm typecheck`、`cargo test --manifest-path src-tauri/Cargo.toml --lib`、目标 Vitest 用例。

### 手动验收

```bash
pnpm mineru:ensure
PAPER_READER_MINERU_ROOT="$PWD/src-tauri/resources/mineru" \
PAPER_READER_MINERU_HOME="$PWD/.tmp/mineru-home" \
PAPER_READER_MINERU_PYTHON="<已装 mineru 的 python>" \
cargo test --manifest-path src-tauri/Cargo.toml mineru --lib -- --ignored
```

验收点：

1. 首次打开一篇未缓存论文，`logs/mineru.log` 出现 ONNX CPU 日志，`paper_pages` 有整页文本。
2. 删除 / 改名模型目录后打开论文，不弹错、不阻塞阅读，pdf.js 兜底写缓存。
3. 打开扫描版或解析失败样例，阅读器正常渲染，后台状态报告失败原因。
4. 关闭应用后 `ps` 中没有 `parse_worker.py`。

## 本阶段不做

- 不合并 `main`，不发版，不更新 release manifest。
- 不替换 pdf.js 渲染层和 TextLayer。
- 不接入 GPU / MPS / VLM / standard / advanced 档。
- 不把 MinerU Markdown、表格 HTML 或图片资源写入库。
- 不改整篇翻译的切段与对位；等条目 60 收口后进入第二阶段。
