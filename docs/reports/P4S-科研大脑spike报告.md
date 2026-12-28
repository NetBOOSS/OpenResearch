# P4S：科研大脑 spike 报告（知识图谱：抽取管线 + 3D 渲染选型）

- 日期：2026-12-30　开发：claude worker（四期「科研大脑」设计工位）
- 分支：`feature/p4-brain-spike`（基于 main `974039b`）。
- 任务：owner 拍板的四期第一工位——S1 用科研助手同一条供应商链路在真实论文上抽三元组看质量与成本；S2 验证 3D 图谱渲染选型在 WebKit 真窗口的交互帧率与三个必备交互；S3 出设计文档 `docs/design/四期-科研大脑.md`。
- **总结论：两条验证线都过，建议按设计文档进 M1（数据层 + 抽取管线）。**
  两篇 Grounding/Evidential 论文真抽 920 条三元组，前 40 条 × 2 人工评审目测准确率 97.5%（判据 ≥70%）；
  全程 78 次调用 0 重试 0 解析失败；每篇 8.3 万 / 9.1 万 tokens。
  WebKit 真窗口 500 节点/1500 边五阶段交互（空转/环绕/缩放/视角拖拽/节点拖拽）最低 71.6 fps（阈值 30），
  真实数据 1159 节点/891 边同样全阶段 ~60 fps；深浅双主题都过；悬停卡片、点节点聚焦邻域、按文献来源着色三件齐。

## 〇、spike 怎么跑

**S1 复跑（真实供应商，会计费；Key 走库里的供应商配置，绝不打印）：**

```sh
sqlite3 -readonly "$HOME/Library/Application Support/com.netboss.paper-reader/library.db" \
  ".backup /tmp/p4s/library.db"
P4S_DB=/tmp/p4s/library.db cargo test --manifest-path src-tauri/Cargo.toml \
  real_extraction -- --ignored --nocapture
```

ignored 测试（`src-tauri/src/brain/mod.rs`）会在**库副本**上跑迁移（owner 真实库只读，
spike 全程未动——事后核对真实库仍在 schema 15、无 kg_* 表）、读启用中的供应商配置、
对 paper 8/9 逐段抽取、落库、回读、把证据 JSON 写进 `docs/reports/assets/`。

**S2 复跑：**

```sh
pnpm dev            # 或 pnpm tauri dev（真窗口）
# 浏览器/真窗口打开 http://localhost:1420/kg-spike.html
# ?data=stress|real  ?theme=dark|light  ?autobench=1（自动跑基准）  ?demo=1（基准后自动演示悬停+聚焦）
```

真窗口用隔离 identifier 起（不碰 owner 数据目录）：

```sh
pnpm tauri dev --config '{"identifier":"com.netboss.paper-reader.kgspike","build":{"devUrl":"http://localhost:1420/kg-spike.html?data=stress&autobench=1&theme=dark"}}'
```

**代码落点。** 数据层与抽取链路进产品目录：`src-tauri/src/brain/`（extract.rs 纯函数：分段/提示词/解析/归一；
mod.rs：抽取编排、落库去重、子图回读、全库总览），迁移 `0016_p4_brain.sql`（工单写的 0014 已被 R5 占用，
现库在 0015，顺延为 0016），`llm::ChatOutcome` 增加
`usage`（token 用量，snake/camel 双兼容）。spike 页 `kg-spike.html` + `src/spike/kg/`（data/graph/bench/main），
与 smoke-bridge.html 同待遇：只有开发服务器提供，`vite build` 不打包。依赖 `3d-force-graph@^1.82.0`
（MIT，锁 three 0.188.0）进 package.json（pnpm 为它在 pnpm-workspace.yaml 里生成了 minimumReleaseAgeExclude，
随 S2 提交入库，合并时可复核）。

## 一、S1：抽取管线真抽读数

**链路**：页级文本缓存（`paper_pages`）→ 按空行分段（目标 ~2800 字符，不跨页，超长块按句子硬切）
→ `llm::chat_once`（科研助手同一条 OpenAI 兼容链路；系统段约束谓词 ≤6 字中文、实体保留原文、
只输出 JSON）→ 容错解析（围栏/前后解释文字/裸数组）→ 谓词同义归一（12 组）+ 实体归一键 → 落库去重。

供应商：DeepSeek `deepseek-flash`（owner 应用内启用中的配置；Key 只在测试运行时读取，输出零 Key 内容）。

| 读数 | paper 8《Grounding LLM Reasoning under Incomplete Graph Evidence》 | paper 9《Evidential Graph Reasoning for LLM Factuality…》 |
| --- | --- | --- |
| 页级缓存 | 26 页 | 21 页 |
| 分段 | 37 段 | 41 段 |
| 原始三元组 | 430 条 | 490 条 |
| 落库（去重后） | 实体 598 / 关系 412 | 实体 581 / 关系 479 |
| prompt tokens | 26,808 | 32,975 |
| completion tokens | 56,422 | 57,635 |
| 合计 tokens | **83,230** | **90,610** |
| 重试 / 解析失败段 / 跳过条目 | 0 / 0 / 18 | 0 / 0 / 4 |

两篇总耗时 419.81 秒（cargo test 计时，含编译外全程）。折算每段 ~0.8k prompt + ~1.4k completion tokens
（输出偏高的原因与对策见「五、遗留 3」），成本随页数线性；单价按 owner 的 DeepSeek 套餐自查
（token 数是完整口径，报告不替服务商报价）。

**质量评审（前 40 条人工逐条看，判据目测准确率 ≥70%）：**

- paper 8：40 条里 38 条成形且忠于原文；2 条形劣但非捏造（#19 对象抽成了列举串「linked entities, retrieved
  subgraphs, …」、#23 主语是从句「failure to find such a path」）。两条初看可疑的（「supported route 锚定
  LOU SEAL」「遵循 mascot relation」）回查原文是论文自己的 worked example（"Lou Seal is the mascot for the
  team that last won the World Series…"，引用 Lewis & Berant 2018）——是准确的。**38/40 = 95%。**
- paper 9：40/40 成形且忠于原文（多为「DS reasoner 使用 compositional soft-logic operators」「EGR 评估于
  AVeriTeC / PubHealth」这类可直接核对的事实）。**40/40。**
- **合计 78/80 = 97.5%**，远过 70% 判据。全部三元组在 `p4s-triples-8/9.json`，此处引前几条样例：
  `Knowledge graphs —引导→ large language models (LLMs)`（0.9）、`KL-regularized deformation —作用于→ LLM prior`、
  `Dempster–Shafer reasoner —评估于→ AVeriTeC`、`compositional operators —包含→ causal chains`。

**跨文献合并（软件级视图的雏形）**：两篇按归一名合并出 **20 个共享实体**（1159 节点 / 891 边的合并图，
`p4s-graph-both.json`），样例：`GraphRAG`（9 次）、`abstention`（7）、`RAG`（6）、`Knowledge graphs`（4）、
`retrieval`（4）——两篇正好是同一方向，合并结果符合直觉。噪声也现身了：`Table 4`、`Figure 2`、`template`、
`R` 混进共享实体——**M1 要加引用停用过滤**（见遗留）。

**落库与回读验证**：同指纹整批跳过、跨批次实体计数累加/谓词同义合并、级联删除、约束拦截（置信度越界、
非法 status）都有单测（`cargo test --lib brain::` 18 条全绿）；真实库副本完成了 v15→v16 升级路径
（`upgrading_a_v15_database_adds_knowledge_graph_tables` 之外又跑了一遍真数据）。

## 二、S2：3D 渲染选型与真窗口帧率

**选型**：主选 `3d-force-graph@1.82.0`（vasturiano，MIT，three.js/WebGL，自带 TS 类型）落进 package.json。
备选 pure three.js + 自己写力导向没有启用的必要：封装层没带来可感知开销（见读数），交互（悬停射线、
节点拖拽回热、zoomToFit）都是现成的。

**基准方法**：页面自驱动五阶段（每阶段 5 秒、0.5 秒一个采样窗），rAF 计帧（与库渲染共用主线程，
量到的是用户实际帧率）：idle（空转基线）→ orbit（OrbitControls 自动环绕）→ zoom（相机距离正弦脉冲）
→ drag（合成 pointer 拖拽视角，同时触发悬停射线拾取）→ nodeDrag（按住度数最高节点拖，仿真回热，最重一档）。
WebKit 真窗口（Tauri dev，WKWebView），窗口 1280×800。

**读数（截图即证据，`docs/reports/assets/`）：**

| 数据 / 主题 | idle | orbit | zoom | drag | nodeDrag | 判 |
| --- | --- | --- | --- | --- | --- | --- |
| 压测 500 节点/1500 边 · 深色（`p4s-fps-stress-dark.png`） | 72.1 / 71.7 | 72.0 / 71.9 | 72.0 / 71.9 | 72.0 / 71.9 | 71.9 / 71.6 | 全达标 |
| 压测 500 节点/1500 边 · 浅色（`p4s-fps-stress-light.png`） | 60.0 / 59.9 | 60.0 / 59.8 | 60.0 / 59.8 | 60.0 / 60.0 | 60.0 / 59.8 | 全达标 |
| 真实 1159 节点/891 边 · 深色（`p4s-fps-real-dark.png`） | 60.1 / 59.9 | 60.0 / 59.9 | 60.0 / 59.9 | 60.0 / 59.9 | 60.0 / 59.9 | 全达标 |

（格式：平均 fps / 最低 fps；阈值 30。）三次运行的数字都贴着当时的显示器刷新率上限（72Hz 外接屏 / 60Hz），
即**全程 vsync 封顶、没有掉帧**——包括节点拖拽这种最重的交互。真实数据节点数是任务口径（≤500）的 2.3 倍，
依然封顶，选型余量充足。更大的库（数千节点）后手：`optimizeNodeRendering` / `optimizeLinkRendering`
（合并 draw call，代价是节点不能拖），设计文档已记。

**三个必备交互（截图为证）**：

- 按文献来源着色：三簇三色（压测截图）；真实数据蓝=Grounding 篇、绿=Evidential 篇、金色=跨文献实体。
- 悬停卡片：深色截图里 `Concept-483`（压测文献 A · 提及 18 次 · 度 7 + 相关边表）、浅色截图里
  `Dataset-441`（提及 12 次 · 度 14）。
- 点节点聚焦邻域：真实数据演示聚焦 `H–GBF`（graph belief function，paper 9 的核心实体），
  横幅「已聚焦『H–GBF』的邻域：36 节点 / 38 边——点击空白处复位」，非邻域淡出（`p4s-fps-real-dark.png`）。

**顺手发现（产品化要修）**：聚焦后的 `zoomToFit` 取景偏远，邻域在屏上偏小——M3 把聚焦相机距离收紧
（按邻域包围盒而不是整图尺度）即可，spike 不改。

## 三、S3：设计文档

`docs/design/四期-科研大脑.md` 已交：数据层（0016 三张表 + 增量指纹 + 去重键）、抽取时机
（导入自动排队/可暂停/手动/失败重抽）、**软件级入口两案供 owner 挑**（A：左栏「一起科研吧」旁并排
「科研大脑」按钮——推荐；B：设置上方独立入口行）、软件级 3D 视图（含抽取状态总览条、搜索定位）、
文档级「知识」标签页（**建议标签页内 2D 力导向小图 + 一键放大 3D 全屏**，理由：340px 窄栏施展不开 3D
交互、概览用 2D 足够、owner 要的 3D 在放大态与软件级都成立）、三元组列表（编辑/删除/跳出处段落）、
`get_knowledge_graph` 只读工具三档作用域（M4）、里程碑 M1–M4 与每期验收标准。

## 四、门禁与红线自查

- `pnpm verify`（format:check + lint + typecheck + test + clippy -D warnings）全绿后提交；
  Rust 侧 362 过 2 ignored（新增：brain 模块 18 过 + 1 ignored 真跑用例、迁移升级用例 1 条；
  llm usage 既有用例更新）。
- spike 代码无 `console.log`（grep 核对；Rust ignored 测试里的 `println!` 只打供应商名/模型/地址与计数）。
- 禁 heredoc：本批违 1 次（第二条提交的 commit message 用了 `<<'EOF'`；后续提交已改走消息文件）。不碰密钥：Key 仅测试进程运行时从库副本读取，全部输出无 Key 内容。
- 真实 PDF / owner 库只读：抽取跑在 `.backup` 出来的副本上；真窗口用隔离 identifier
  （`com.netboss.paper-reader.kgspike`）起，owner 的数据目录全程未动（事后核对：真实库 schema 仍为 15）。

## 五、遗留（进 M1 清单）

1. **引用噪声过滤**：`Table 4` / `Figure 2` / `Section` / `Eq.` 一类实体落库前拦掉（spike 已在合并图里现身）。
2. **别名不归并**：GraphRAG / RAG / Retrieval-augmented generation 是三个节点；一期用搜索框子串匹配兜底，
   规则式归并等使用反馈。
3. **completion 偏高**（~1.4k tokens/段）：JSON 输出冗长是主因；M1 可试「每段 ≤10 条」或裁掉 confidence
   小数位，压一半输出成本（质量换成本的实验留给 M1 验收时定）。
4. **聚焦取景偏远**（见二）。
5. 谓词同义表 12 组起步，滚动扩充。
