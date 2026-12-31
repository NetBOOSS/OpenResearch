# MinerU 接入评估 spike 报告

- 日期：2027-01-01　开发：codex worker（Orca 派工 task_fb0dc73b2397）
- 分支：`spike/mineru-evaluation`（基于 `origin/main` `1f72a047`）
- 任务：1 天 spike，评测 MinerU 本地服务与现有 pdf.js 文本层的差距，产出接入决策数据；不改产品代码。
- **结论：建议接入 MinerU 本地 `basic` / ONNX 服务，并把现有 pdf.js 文本层保留为兜底。**
  32 个用例、82 页真实论文页上，MinerU 平均 1.16 秒/页完成解析；扫描件从 0 字文本变成可读文本，OCR 相似度均值 0.917；
  公式和表格分别产出 484 段 LaTeX 与 315 个结构化表格。现有 pdf.js 路线快（71 ms/页），但扫描件为 0 字、公式与表格基本失去结构。
  自研“轻量抽取 + VLM 兜底”本轮未实现，按工程复杂度估为 2–3 周 MVP、4–6 周产品化，且质量不可控，不建议作为首选。

## 〇、范围与口径

1. `origin/main` 当前不包含 `docs/design/MinerU接入评估.md`；本报告按任务描述中的五条建议执行，未另建设计文档。
2. 评测分三组：
   - **digital**：16 篇 arXiv 数字论文，每篇取前 3 页，共 48 页。
   - **scanned**：6 篇真实论文的第 2 页，按 200 DPI 转成 image-only PDF，共 6 页。
   - **table**：10 篇论文中表格最密集的 5–9 页区间，共 28 页。
3. 现状基线不是裸 pdf.js，而是复用产品现用的 `itemsToText` 规整链路（`src/reader/text.ts`），保证对比贴近真实产品。
4. 自研路线本轮不写代码、不接 VLM；只按架构复杂度和已知风险给出决策估分。
5. 新增文件仅限本报告与 `docs/reports/assets/mineru-evaluation/`，不改 `src/`、`src-tauri/`、`sidecar/` 产品代码。

## 一、安装与本地服务证据

### 1.1 安装

| 项 | 读数 |
| --- | --- |
| MinerU | 4.5.8 |
| Python | 3.12.16 |
| 安装耗时 | 94.99 s |
| 依赖体积 | 1,123,852 KiB（1.15 GB / 1.07 GiB） |
| 模型体积 | 443,644 KiB（454 MB / 433 MiB） |
| 合计 | 1,567,496 KiB（1.61 GB / 1.49 GiB） |
| 模型来源 | ModelScope（Hugging Face 首次超时后按文档切换） |
| 模型下载耗时 | 154.98 s |
| 磁盘余量 | 548 GiB |

安装命令：

```sh
uv venv --python 3.12 ~/.mineru-eval-venv
uv pip install --python ~/.mineru-eval-venv/bin/python 'mineru>=4,<5'
```

模型下载与校验：

```sh
export MINERU_HOME="$HOME/.mineru-eval"
~/.mineru-eval-venv/bin/mineru-kit models download \
  --tier basic --small-backend onnx --vlm-engine llama-cpp --source modelscope
~/.mineru-eval-venv/bin/mineru-kit models verify \
  --tier basic --small-backend onnx --vlm-engine llama-cpp
```

### 1.2 本地服务

```sh
export MINERU_HOME="$HOME/.mineru-eval"
export MINERU_MODEL_SOURCE=local
export MINERU_MODEL_SMALL_BACKEND=onnx
~/.mineru-eval-venv/bin/mineru-kit api-server \
  --host 127.0.0.1 --port 18000 --tier basic
```

服务证据：

| 项 | 读数 |
| --- | --- |
| 服务地址 | `http://127.0.0.1:18000` |
| 健康检查 | `{"status":"ok","version":"4.5.8"}` |
| 32 用例任务 ID | `job_e8854242145af33d4155605c` |
| 单页冒烟任务 ID | `job_d6ba3d99a8376b1a95a794e6` |
| 单页内存采样任务 ID | `job_9a8eba4505c68c97891c6232` |
| 服务 RSS | 4,427,648 KiB（4.22 GiB） |
| 服务空闲 CPU | 0.1% |
| 结果格式 | `default`、`docx`、`html`、`latex` |
| 输入方式 | `upload`、`url` |

单页冷启动解析 4.036 s，服务热身后同样页面 0.434 s；32 用例批任务总墙钟 96.57 s。

## 二、评测集

本地样本路径：

- 数字样本：`~/.mineru-eval-corpus/digital/`
- 扫描样本：`~/.mineru-eval-corpus/scanned/`
- MinerU 结果：`~/.mineru-eval/mineru-results/`
- MinerU 解包结果：`~/.mineru-eval/mineru-extracted/`

### 2.1 digital：16 篇 / 48 页

| 样本 | 页码 | 标签 |
| --- | --- | --- |
| `1301.3781.pdf` | 1-3 | 双栏、公式、表格 |
| `1310.4546.pdf` | 1-3 | 双栏、公式、表格 |
| `1406.2661.pdf` | 1-3 | 双栏、公式 |
| `1412.6980.pdf` | 1-3 | 双栏、公式 |
| `1505.04597.pdf` | 1-3 | 双栏、表格 |
| `1506.02640.pdf` | 1-3 | 双栏、公式、表格 |
| `1512.03385.pdf` | 1-3 | 双栏、公式、表格 |
| `1703.10593.pdf` | 1-3 | 双栏、公式、表格 |
| `1706.03762.pdf` | 1-3 | 双栏、公式、表格 |
| `1810.04805.pdf` | 1-3 | 双栏、表格 |
| `1901.02860.pdf` | 1-3 | 双栏、公式、表格 |
| `1902.10197.pdf` | 1-3 | 双栏、公式、表格 |
| `2005.11401.pdf` | 1-3 | 双栏、公式、表格 |
| `2010.11929.pdf` | 1-3 | 双栏、表格 |
| `2106.09685.pdf` | 1-3 | 双栏、公式 |
| `2201.11903.pdf` | 1-3 | 双栏、表格 |

### 2.2 scanned：6 篇 / 6 页

| 样本 | 源页 | 标签 |
| --- | --- | --- |
| `1406.2661-scan.pdf` | 2 | 扫描、OCR |
| `1412.6980-scan.pdf` | 2 | 扫描、OCR、公式 |
| `1512.03385-scan.pdf` | 2 | 扫描、OCR |
| `1706.03762-scan.pdf` | 2 | 扫描、OCR |
| `1810.04805-scan.pdf` | 2 | 扫描、OCR |
| `2005.11401-scan.pdf` | 2 | 扫描、OCR |

### 2.3 table：10 篇 / 28 页

| 样本 | 页码 | 标签 |
| --- | --- | --- |
| `1301.3781.pdf` | 6-8 | 表格密集 |
| `1310.4546.pdf` | 5-7 | 表格密集 |
| `1505.04597.pdf` | 6-7 | 表格密集 |
| `1506.02640.pdf` | 6-7 | 表格密集 |
| `1512.03385.pdf` | 6-8 | 表格密集 |
| `1706.03762.pdf` | 6-8 | 表格密集 |
| `1810.04805.pdf` | 6-8 | 表格密集 |
| `1901.02860.pdf` | 6-8 | 表格密集 |
| `2005.11401.pdf` | 6-8 | 表格密集 |
| `1703.10593.pdf` | 7-9 | 表格密集 |

完整样本清单见 `docs/reports/assets/mineru-evaluation/manifest.json`。

## 三、对比矩阵

评分口径：5 分最好，1 分最差。自研列是工程估分，非实测。

| 维度 | 现状 pdf.js 文本层 | MinerU 本地 basic / ONNX | 自研轻量 + VLM 兜底 |
| --- | --- | --- | --- |
| 扫描件 OCR | **1 / 5**（6 个扫描样本全为 0 字） | **4.5 / 5**（OCR 相似度均值 0.917，最低 0.642） | **3.5 / 5**（需自建 OCR 或依赖 VLM） |
| 公式转 LaTeX | **1 / 5**（只有散落文本，无 LaTeX） | **4 / 5**（484 段 LaTeX，Adam 页 50 段） | **3 / 5**（需 VLM 兜底，稳定性待验） |
| 表格结构化 | **1 / 5**（表格被压平成行） | **4.5 / 5**（315 个结构化表格） | **3 / 5**（需版面 + 表格还原） |
| 翻译下游可用性 | **2 / 5**（段落短碎、公式表格易误译） | **4 / 5**（段落更长、标题/公式/表格保留） | **3 / 5**（可定制，但质量不稳定） |
| 耗时 | **5 / 5**（71 ms/页） | **3 / 5**（1.16 s/页，扫描 3.04 s/页） | **2 / 5**（VLM 兜底更慢且波动） |
| 安装 / 维护 | **5 / 5**（无额外服务） | **3 / 5**（1.61 GB、4.22 GiB RSS） | **2 / 5**（需维护四条能力） |
| 综合 | **15 / 30** | **24 / 30** | **18 / 30** |

### 3.1 扫描件 OCR

- 现状：6 个 image-only 样本 `pdfjs_chars = 0`。
- MinerU：6 个样本合计抽出 23,733 字，64 段，65 段公式。
- OCR 相似度（与源 PDF 第 2 页文本层比）：均值 0.917，最低 0.642，最高 0.998。
- 代表样本：`~/.mineru-eval/mineru-extracted/scanned-1706.03762.pdf/markdown.md`。

### 3.2 公式转 LaTeX

- 现状：公式散落在普通文本里，无 `$...$` 或 `\begin{equation}` 结构。
- MinerU：32 用例合计 484 段 LaTeX；`digital-1412.6980.pdf` 单样本 89 段。
- 代表样本：`~/.mineru-eval/mineru-extracted/digital-1412.6980.pdf/markdown.md`。

### 3.3 表格结构化

- 现状：表格内容被拍平成文本行，列关系丢失。
- MinerU：32 用例合计 315 个结构化表格；`table-1512.03385.pdf` 单样本 7 个表格。
- 代表样本：`~/.mineru-eval/mineru-extracted/table-1512.03385.pdf/markdown.md`。

### 3.4 翻译下游可用性

| 组 | MinerU 段落数 | MinerU 平均字符/段 | pdf.js 段落数 | pdf.js 平均字符/段 |
| --- | ---: | ---: | ---: | ---: |
| digital | 547 | 297.32 | 707 | 213.67 |
| scanned | 64 | 370.83 | 0 | 0 |
| table | 365 | 288.87 | 612 | 147.04 |

MinerU 的段落更长、标题更完整，公式和表格不会被拆碎；这对整篇翻译和“按段回填”更友好。

## 四、耗时与资源

| 组 | 页数 | MinerU 解析均耗 | pdf.js 均耗 |
| --- | ---: | ---: | ---: |
| digital | 48 | 1,156.81 ms/页 | 81.38 ms/页 |
| scanned | 6 | 3,042.17 ms/页 | 0.31 ms/页 |
| table | 28 | 758.39 ms/页 | 68.16 ms/页 |
| **合计** | **82** | **1,158.72 ms/页** | **70.93 ms/页** |

32 用例总读数：

- MinerU 墙钟：96.57 s
- MinerU 解析累计：95.015 s
- pdf.js 总耗时：5.816 s
- MinerU 输出字符：291,804
- pdf.js 输出字符：287,820

MinerU 字符量略少的原因：去掉页眉页脚、图形轴标签和重复噪声，但结构化块更完整。

## 五、证据文件

| 文件 | 内容 |
| --- | --- |
| `docs/reports/assets/mineru-evaluation/manifest.json` | 32 个样本的路径、页码、分类和标签 |
| `docs/reports/assets/mineru-evaluation/results.json` | MinerU 任务状态、耗时、结果 ZIP 路径 |
| `docs/reports/assets/mineru-evaluation/analysis.json` | MinerU 结构化指标与 pdf.js 对比字段 |
| `docs/reports/assets/mineru-evaluation/pdfjs-results.json` | 现状 pdf.js 提取结果与耗时 |
| `docs/reports/assets/mineru-evaluation/summary.json` | 汇总读数、安装体积、内存、推荐结论 |

本地未入库的原始结果：

- 样本 PDF：`~/.mineru-eval-corpus/`
- MinerU 结果 ZIP：`~/.mineru-eval/mineru-results/`
- MinerU Markdown / JSON：`~/.mineru-eval/mineru-extracted/`
- 服务内存采样：`~/.mineru-eval/service-memory-samples.txt`

## 六、决策建议

### 6.1 接哪种

**首选 MinerU 本地 `basic` / ONNX 服务。**

理由：

1. 扫描件从不可用到可用，是现状路线无法补齐的最大缺口。
2. 公式与表格天然产出 LaTeX / 结构化表格，直接改善翻译下游质量。
3. 1.16 s/页的 CPU 速度在本地阅读器场景可接受。
4. 433 MiB 模型 + 1.15 GB 依赖在授权范围内，且可按需启动。

### 6.2 工期

| 阶段 | 估算 |
| --- | --- |
| MVP 接入 | 3 个工作日 |
| 服务生命周期 + 结果缓存 + Markdown/JSON 映射 | 1.5 天 |
| 翻译分段与公式/表格回填 | 1 天 |
| 回归与失败兜底 | 0.5 天 |
| 打包与发布硬化 | 另加 2 天 |
| **合计** | **3–5 个工作日** |

### 6.3 预期收益

- 扫描件：0 字 → 23,733 字 / 6 页
- 公式：散落文本 → 484 段 LaTeX
- 表格：拍平文本 → 315 个结构化表格
- 翻译分段：平均 213 字 → 297 字/段

### 6.4 风险与对策

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| 依赖与模型体积 | 1.61 GB 磁盘 | 按需安装，支持“未装则回落 pdf.js” |
| 服务内存 | 4.22 GiB RSS | 按需启动、空闲自动退出、任务级并发限制 |
| 解析耗时 | 1–3 s/页 | 后台预解析 + 结果缓存 |
| 服务失败 | 用户不可用 | 保留 pdf.js 文本层兜底 |
| 模型下载 | 网络波动 | ModelScope 优先，Hugging Face 备选 |

### 6.5 自研路线

不建议优先自研。若后续要做，建议只在以下条件同时成立时启动：

1. MinerU 的结构化输出仍无法满足翻译回填。
2. 愿意接受 2–3 周 MVP、4–6 周产品化的投入。
3. 能接受 VLM 兜底带来的成本、隐私和延迟。

## 七、复现

```sh
# 1. 安装
uv venv --python 3.12 ~/.mineru-eval-venv
uv pip install --python ~/.mineru-eval-venv/bin/python 'mineru>=4,<5'

# 2. 下载并校验模型
export MINERU_HOME="$HOME/.mineru-eval"
~/.mineru-eval-venv/bin/mineru-kit models download \
  --tier basic --small-backend onnx --vlm-engine llama-cpp --source modelscope
~/.mineru-eval-venv/bin/mineru-kit models verify \
  --tier basic --small-backend onnx --vlm-engine llama-cpp

# 3. 启动本地服务
export MINERU_MODEL_SOURCE=local
export MINERU_MODEL_SMALL_BACKEND=onnx
~/.mineru-eval-venv/bin/mineru-kit api-server \
  --host 127.0.0.1 --port 18000 --tier basic
```

评测脚本与原始输出在本机 `~/.mineru-eval/`，未作为产品代码入库。

## 八、交付边界

- 未实现 MinerU 接入代码。
- 未修改 `src/`、`src-tauri/`、`sidecar/` 产品代码。
- 未提交 PDF 原文与完整模型，只提交指标、样本清单和结果摘要。
- 自研路线未实现，估分仅用于决策排序。
