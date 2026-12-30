# v0.4.3 C 线质量快照：「数据与结果」区块（第 5 条【重点】）

供幕僚长总验收单。与 P5E2/F5 快照同一套办法：隔离副本库（只带这一篇的 PDF，供应商配置
原样带走、Key 只在副本里、联调桥运行时读）+ 联调桥（PAPER_READER_BRIDGE_DIGEST=1）+
无头 Chrome 把这一篇打开，让要点管线按新口径重新生成，读数从库里那一份真实状态上取。

## 选篇理由

第 9 篇（Evidential Graph Reasoning for LLM Factuality，27 节有正文）。这是全库实验密度
最高的一篇：AVeriTeC 与 PubHealth 双数据集贯穿，实验章（3.0 / 3.1 / 3.2 / 4.x）覆盖
覆盖率、macro-F1、准确率、承诺率、REJ 精确率等指标；且有 v0.4.2 时代的 27 节旧要点，
顺带量到「schema 版本不匹配 → 整篇重新生成」的真实代价。第 6、7 篇是方法综述、数据集
单一；第 2 篇没抽过。

## 重新生成（schema v1 → v2）

- 打开文献时 sync 发现缓存行 schema_version = 1（v0.4.2 生成）≠ 当前 2 → 27 节全部
  重新排队（旧要点不硬解析，直接重排）——迁移 0025 之后第一次打开就是这条路径，实测通过。
- 27 节全部 done、失败 0；总用时 230.5 秒（每节约 8.5 秒）；prompt 66,892 /
  completion 13,891 token（glm-5.3-flash，digest 调用走 low 档）。

## 读数（27 节，统计脚本 `v043c-stats.py`，原始读数 `v043c-snapshot-stats.txt`）

| 项 | 数 |
| --- | --- |
| 要点：直接显示（前 5 条） | 127 条 |
| 要点：折叠进「展开更多」（第 6 条起） | 44 条（合计 171；第 6 条上限的受益面就是这些） |
| 数据集条目 | 43 条（上限 8 / 节） |
| 实验结果条目 | 32 条（上限 8 / 节） |
| 出处命中率（数据与结果） | 75 / 105 = 71.4%（见下面的口径） |
| 失败节数 | 0 |

丢弃记录（防编造与上限的账，全部在 `dropped_json` 里可查）：要点超长 43、要点没过校验 6、
要点超 8 条上限 34、小结被拒 1、数据集没过校验 1、结果没过校验 29。

**命中率口径**：留下的数据与结果条目 75 条 ÷（75 + 因「名称或数值在所标段落里找不到」
被防编造丢掉的 30 条）= 71.4%。30 条里 29 条是结果——多数是模型把数值写成约数或换写法
（如原文「59–92%」要点写「六成上下」这类），按主理人定的规矩「名字与数字必须真的出自
所引段落」如实丢掉；宁缺毋错，这一档没有放宽。

## 样本（17 节有数据与结果；完整清单 `v043c-snapshot-samples.json`）

| 节 | 数据集 | 结果（指标 数值） |
| --- | --- | --- |
| 3.0 Experimental Setup | AVeriTeC、PubHealth | 覆盖率（Answer）99.7%；覆盖率（PubHealth）95.7%；覆盖率（Docs）84.4% |
| 3.1 Experiments | Gold、Docs、Answer、PubHealth | PubHealth macro-F1（RAG）59.51；Docs 准确率（GraphRAG）24.11%；Docs LLM judge 正确率 20.6% |
| 3.2 Analysis | PubHealth、Docs、Gold、Answer | 准确率 (H-GBF) 67.75；准确率 (Vanilla-LLM) 67.07；承诺准确率 70.98%；承诺率 55.6% |
| 2.1 Graph Belief Function | Gold、Answer、Docs、PubHealth | Docs 准确率下降 2.1 个百分点；Docs macro-F1 下降 3.7 个百分点 |
| 5.0 Evidence Context Const. | OIE2016、Wikidata | —（该节无指标） |

真窗口里的样子（真实数据集名 + 指标数值 + 出处页码）：`v043c-win-content-dark.png`（暗色）、
`v043c-win-content-light.png`（亮色，第 4 条双主题）；同图的「我的标记」块已不在（第 3 条，
读数 `v043c-content-analysis.json`：marksBlocks = 0）；要点开关照旧生效
（`v043c-switch.json`：拨到关再拨回，库里 `brain.auto_digest` on）。

## 证据文件

`v043c-snapshot-stats.txt`（逐节统计）、`v043c-snapshot-samples.json`（17 节样本）、
`v043c-content-section0.json` / `v043c-content-analysis.json`（真窗口读数：引言 2 条数据集、
分析节 4 数据集 + 5 结果）、`v043c-switch.json`（开关）、三张真窗口截图。
