# P5B3E：第 3 批 E 线（脉络页底座 + 跟到段落）验收报告

分支 `feature/p5-b3-outline`，基点 main 的 aeba471（v0.4.1）。提交按 E1–E5 分开，另有真窗口 / 差分
抓出来后补的两枚修正；文档提交在分支末尾。未推送，等 PM 验收。

中途 rebase 过两次，都没有冲突：先是 0c09731（A 线），后是 aeba471（B 线 + v0.4.1）。rebase 前的
两个状态各留了一个备份分支（`backup/p5b3e-pre-rebase`、`backup/p5b3e-pre-rebase2`），合并后请 PM 删。

| 提交    | 内容                                                                  | 尾注       |
| ------- | --------------------------------------------------------------------- | ---------- |
| 1f9f42e | feat(reader): pure functions for the outline sections                 | P5B3/E1    |
| d3d72b0 | feat(reader): knowledge jumps land on the paragraph, not just the page | P5B3/E2    |
| c985f89 | feat(outline): section list pane with the current section following the reader | P5B3/E3 |
| 160e6a8 | feat(outline): outline tab shell with side switcher for outline and graph panes | P5B3/E4 |
| b98189d | feat(brain): entity origins with page/segment per paper, jump to source from the brain detail panel | P5B3/E5 |
| efbb022 | fix(reader): keep a knowledge jump landing alive across zoom changes   | P5B3/E2    |
| fdcd353 | fix(brain): take entity origins from the earliest triple               | P5B3/E5    |

## 先读

1. E1–E5 做完，门禁全绿；WebKit 真窗口证据齐（隔离副本，没碰 owner 的真实库和密钥）。
2. **真窗口和差分核对各抓到一处缺陷，都已修，各一枚提交**：
   - E2（efbb022）：没有开着文献时从科研大脑点来源行，文献翻到了出处页，落点（闪 + 段落框）不出现。
     阅读器已经开着时同一条跳转是好的，所以点脉络节名、知识标签的「跳出处」都没暴露。
   - E5（fdcd353）：实体出处有 2 个的页与段不是同一条三元组的（页取自边、段取自实体行）。
3. **真窗口证据拍在 rebase 到 aeba471 之前、也早于 E5 那枚修正的树上**（0c09731 + E1–E5 与 E2 修正，
   共 6 枚）。rebase 后门禁与溢出护栏都重跑全绿，真窗口没有重拍——取证做完两分钟后显示器就不再
   活动、会话锁屏了。E5 修正只改 origins 里段号的来源、页码不变，证据里那个实体的出处修正前后
   都是 p.1 / 段 1；B 线改了球体引擎（镜头、节点按度数定大小）、科研大脑视图的 Esc / 重置、设置页
   与状态字段，没碰脉络标签、阅读区的落点、详情面板的来源行——全库视图那张整窗截图
   （`p5b3e-brain-detail.png`）背景里的球体在 rebase 后的树上会和截图不一样。但这是「没重拍」的
   证据，请 PM 知情。
4. 要 PM 知情或拍板的：
   - 当前节高亮第一版按页判定。同一页上有多节起始时取最深的子节：点「2 Evidential Graph
     Reasoning」（p.3），高亮落在 2.1「Graph Belief Function」，父节只加粗为路径（见第三节）。
   - D 线的中文名没有接线：`sectionTitleZh` 恒为 null，只显英文（接线点见第八节）。
   - 标题规则按任务书「无逗号」执行，带逗号的真标题会被剔（见第一节）。
5. 过程里的三件事（经过见「环境与测法」末尾）：停车守卫起来后的头 19 分钟因路径写错等于没开
   （其中第一段证据窗口在屏的 11 分钟——那一段只在窗口出现时核过一次位置，显示器布局前后一致）；
   hub / Vite / 焦点守卫三个后台服务被后台时限停掉；tauri dev 连同证据窗口被带走过一次（同一
   时刻另一工位的 dev 进程也不在了）。

## 纪律自查

- heredoc：**0 次**。收尾用脚本扫了会话记录里执行过的 Bash 命令（`scan-heredoc.py`，共 606 条）：
  2026-12-29 起的命令里没有 `<<` / `<<<` / `cat >>`；命中的 11 条都是这条会话更早的阶段（P3R5C）。
- 密钥：**未碰**。真窗口用的是隔离副本（kgm2 的副本，identifier `com.netboss.paper-reader.p5b3e`），
  启动前把 `model_providers.api_key` 整列写成空串（只写不读，脚本不查、不打印原值）。取证期间
  `brain.auto_extract` 是关的，队列与批次行数前后一致（没有调过模型）。证据里出现过的只有供应商
  名与模型名（图谱一侧截图的状态条），没有 Key。
- 权限被拒不绕：无。
- pkill：没有按模式杀过进程。收尾全按本工位自己的 PID 逐个停，停后核对端口（1423 / 19998 已空）
  与窗口列表（没有 p5b3e 窗口）。
- 范围：产品代码动了 `PdfReader.vue`（知识跳转区、报给脉络的读数、它们的卸载钩子）、
  `KnowledgeDetail.vue`（加一个可选 prop）、`BrainView.vue`、`ToolDock.vue`、新文件
  （`outlineSections.ts` / `knowledgeLanding.ts` / `readerNav.ts` / `OutlinePane.vue` / `OutlineTab.vue`）、
  `brain/query.rs`、`brain/mod.rs`、`migrations.rs` 与 0022。任务书划的红线文件（`textMarks.ts`、
  `translateLayout.ts`、 `TranslatedPageLayer.ts`、译文锚定 / 右键、书签栏 aside、备注 side、设置页）
  一行没动。`KnowledgePanel.vue` 一行没改（整块挪进脉络标签的图谱一侧）。因为 `GraphNode` /
  `Subgraph` 多了字段，三个旧测试文件的样本补了 `firstSeenPage`（KnowledgePanel / KnowledgeFullscreen /
  MiniGraph2d），断言没动。
- 资源复用（owner 的规矩）：见第九节。

## 〇、环境与测法

- **门禁**：每枚代码提交提交前各跑一轮 `pnpm verify`。rebase 之后又逐枚复核了一遍——在每枚提交的
  树上各跑一遍 `pnpm vitest run`，读数由脚本从日志汇进 `assets/p5b3e-evidence.txt`：

  | 提交    | 前端用例（复核） | 相对上一枚            |
  | ------- | ---------------- | --------------------- |
  | 基点 aeba471 | 1227 过 / 8 跳 | —                |
  | E1 1f9f42e | 1282 过 / 8 跳 | +55（节目录表驱动）   |
  | E2 d3d72b0 | 1295 过 / 8 跳 | +13（落点纯函数 8、阅读器 5） |
  | E3 c985f89 | 1311 过 / 8 跳 | +16（脉络面板 13、阅读器报读数 3） |
  | E4 160e6a8 | 1327 过 / 8 跳 | +16（标签壳 5、工具箱 3、溢出护栏 8） |
  | E5 b98189d | 1328 过 / 8 跳 | +1（大脑详情来源行）   |
  | 修正 efbb022 | 1329 过 / 8 跳 | +1（缩放途中落地不中断） |
  | 修正 fdcd353 | 1329 过 / 8 跳 | 0（Rust 侧，用例在 query.rs 里） |

  本批新增前端用例 102 条。分支代码头的整条门禁：`pnpm verify` 退出码 0（prettier / eslint / vue-tsc /
  vitest 1329 过 / 8 跳 / sidecar 42 过 / clippy `-D warnings`），`cargo test` 410 过 / 0 败 / 7 忽略
  （3 个测试二进制；本批新增 3 条：迁移 0022、落库写页码、origins）。那一轮跑在带文档之前的树上；
  带文档的那一轮在提交时跑，读数报在 worker_done 里。
- **溢出护栏**：最终树上另跑一遍并落盘——26 组 × 深浅 × 1440×900 / 960×600 共 104 份读数，findings 0、
  页面报错 0。新壳的三个视图都在里面：`outline`（脉络一侧 · PDF 书签）、`outline-headings`（脉络一侧 ·
  页文本认出的标题）、`knowledge`（图谱一侧）；`brain-detail`、`knowledge-detail` 两个详情面板视图
  是 0。`knowledge` 视图改为「先进脉络标签、再点图谱一侧」。
- **变异检查**（提交前做的，脚本 `mutate-e2.sh` / `mutate-e2b.sh` / `mutate-e3.sh`，按行号改代码，
  rebase 之后没有重跑）：E2 7 条全部变红、1 条存活（`needle !== ""` 的守卫，`paragraphInPageText`
  对空串本来就返回 null，属冗余，已删）；E3 5 条全部变红。两枚修正是提交后做的，读数在合订本里：
  E2 修正改回「等待计时器挂浮层计时器」→ 回归用例红（`expected [] to have a length of 1`）；
  E5 修正改回「逐项取小」→ 回归用例红（`(19, 15)` 对 `(19, 26)`）。每条做完还原并核对一致。
- **WebKit 真窗口**（任务书的硬要求）：`pnpm tauri dev --config <覆盖>.json --no-dev-server`，仓库
  工作区一个文件没改。覆盖里写了 identifier、devUrl（本工位另起的 Vite，1423）、窗口位置（外接屏
  右缘只露 6pt、置顶），并把 `beforeDevCommand` 置空——1420 被另一工位占着，原样会起不来。隔离
  数据目录 `com.netboss.paper-reader.p5b3e`（kgm2 的副本，5 篇文献、3 个目录，schema 19），应用
  启动时自动升到 22 并回填。窗口 1280×800、dpr 1、深色；引擎自报 `webkit=true / chromium=false`。
  页内代理轮询 hub 取 JS 执行，截图按窗口号 `screencapture -l`。
- **差分核对**（E5 的后端改动）：把后端返回的整份合并图对照独立 SQL 算出的期望值，口径不照 Rust
  的循环写——实体出处 = 涉及它的三元组里 `(source_page, source_segment)` 最小的一条（没有三元组
  才退实体行），边出处 = 同一合并键各篇那条三元组的页 / 段。整份图由仓库外的临时集成测试
  （`src-tauri/tests/zz_p5b3e_audit.rs`，只读打开隔离库、直接调 `library_graph`，跑完即删，没进过
  提交）在修正前后两枚提交上各落一份。
- **过程记录**（守卫日志，细节在合订本第七节）：
  1. 停车守卫第一次起来时二进制路径写错（工具箱这次放在子目录里，脚本还按旧布局找），报错
     22:54:57–23:13:45，这一段等于没开。第一段窗口（22:55–23:06）只在出现时核过一次位置（屏缘）；
     起窗口之前手工记下的显示器布局与 23:13:56 守卫记下的完全一致，期间布局没变，窗口没有理由
     挪。修好之后到收工，守卫没有挪回过窗口。
  2. 23:06 证据窗口连同 tauri dev 一起退出（日志没有报错；同一时刻另一工位的 dev 进程也不在了，
     推断是被按进程名清理时一并带走——这是推断，没有直接证据）。23:13 重启后把整轮取证重拍了一遍
     （当时的树：0c09731 + E1–E5 与 E2 修正；早于 E5 修正与第二次 rebase），报告里的截图都出自
     这一轮。
  3. 23:17:56 起显示器不再活动（23:24 核对时会话处于锁屏）。截图取证 23:15 已完成；之后要做的
     origins 差分复核改走上面的临时集成测试，不依赖窗口。
  4. hub、Vite、焦点守卫三个后台任务到了后台时限被 harness 停掉（hub / Vite 23:24 前后，锁屏之后
     已经用不到）；tauri dev、停车守卫是收工时按 PID 停的。
  5. 焦点守卫还回过 2 次焦点（23:06:28 还给了当时在前台的另一个 paper_reader 进程，它也在退出；
     23:13:48 还给了 Orca）。没有动过 owner 的光标。

## 一、E1：节目录（1f9f42e）

- **做法**：纯函数在 `src/reader/outlineSections.ts`。有 PDF 书签时 `flattenOutline` 把书签树摊平
  （先序、键是路径下标、父节点没有页码时取第一个后代的、解析不出页码的空壳丢掉、另给有标题
  无页码的照列出来但不可点）；没有书签时 `recognizeHeadings` 从页文本缓存里认「像小节标题的短
  段落」。
- **认标题的规则**：起头与 `text.ts` 拼句用的 `SECTION_HEADING` 同一个式子（那边没有导出，这里
  照抄一份，改规则时两处一起改）；再加任务书说的过滤——长度 ≤ 80 字符、≤ 14 词、不含
  逗号 / 分号 / @ / 网址 / 目录引导点。另加三条：以句末标点收尾的不算（带数字脚注标记的脚注长得
  跟标题一样）；括号必须配对（公式碎片）；单位 / 资助行里的词（University、Institute、Group…）
  不算（作者脚注 "2 Alibaba Group"）。一页认出超过 8 个候选视为目录页，整页不要；同一句标题
  只认第一次（下一页页眉里重复的）。
- **真实页文本复核**（kgm2 只读，`headings-check.mjs`，收尾时重跑）：5 篇共认出 89 节——第 2 篇
  20 节（与它的 20 条书签逐条对上）、第 6 篇 13 节、第 7 篇 16 节、第 8 篇 30 节、第 9 篇 10 节。
- **已知取舍**：带逗号的真标题按「无逗号」规则被剔——第 8 篇的 "8 Stability, Coverage, and
  Abstention" 认不出（那篇有书签，不走这条路，实际不受影响）。
- **中文名**：`sectionTitleZh` 是 D 线接口的唯一接线点，合并前恒为 null（见第八节）。
- **测试**：`outlineSections.test.ts` 55 条表驱动（摊平的各种形状、标题规则的正反例、按页找当前
  节、祖先链、三元组归节；含第 6 / 7 / 9 篇真实页文本的期望形状）。

## 二、E2：落点只承诺到段（d3d72b0，修正 efbb022）

- **做法**：`PdfReader.vue` 的知识跳转区重写，新模块 `src/reader/knowledgeLanding.ts` 放纯函数
  （在文本层里找命中：先原样、再空白宽松、再大小写不敏感的骨架；按缓存页文本认段落；从排版保真
  的版面里取包含命中的块）。落地的顺序：等文献加载完 → 那一页没在视口里就先翻过去、等文本层画出来
  （最多 5 秒）→ 找到命中就先把命中滚到视口中间、等滚动停稳（至少 180ms，最多 1.5 秒）→ 闪 +
  把包含命中的原文块框出来 1.5 秒（亮 900ms、淡 500ms）。文本层里找不到命中就退回按缓存页文本
  认段落，把那一段滚到视口中间并框出来；再找不到就只翻页。浮层是纯视觉提示，不碰备注 / 底色标记。
- **请求先于阅读器**：watch 带 `immediate`，换篇时请求在总线上等着、阅读器挂载那一刻接住；接下
  就从总线摘掉，重新挂载不重放。中途又来一次新的跳转，前一次就地作废（token）。
- **真窗口抓到的缺陷与修正**（efbb022）：等待用的计时器和浮层停留计时器原先共用一个变量，阅读器
  刚挂载时适宽比例会变一次，「缩放后收浮层」的 watch 把等待计时器一起清掉，落地流程永远挂着。
  改成等待各用各的计时器、由 token 作废；卸载时 token 加一。回归用例「落地还在等加载时缩放变了」
  用文档还在加载时点一下放大来复现。
- **真窗口读数**（第 9 篇，从第 1 页点脉络里的「Evidential Graph Reasoning」p.3）：

  |                                  | 读数                                                            |
  | -------------------------------- | --------------------------------------------------------------- |
  | 翻到目标页                       | 84 ms（页码 3 / 21）                                            |
  | 落点标记出现                     | 539 ms（重拍那一次 288 ms）                                     |
  | 命中「2 Evidential Graph Reasoning」 | box left 610.5 / top 394.8 / 183.7×21.9；中心离阅读区中线 −0.2 px |
  | 段落框（标题这一块）             | left 604.1 / top 396.9 / 175.1×16；中心离中线 −1.1 px；在视口内 |
  | 1.9 秒后                         | 闪与框都已收掉；页码仍是 3 / 21                                 |

  另点过「3.1 Experiments」p.7（落到第 7 页标题行，框中心偏移 −1.1 px，当前节跟着换）。
- **边界**：命中在第 1 页页首时滚不到视口中间——页面已经在最顶上，标题留在视口上部（第五节
  那个场景就是）。
- **测试**：`knowledgeLanding.test.ts` 8 条；`PdfReader.test.ts` 6 条（命中滚入视口并闪 + 框、段落
  兜底、只翻页、请求先于挂载、别的文献的请求不接、落地途中缩放变了）。

## 三、E3：当前节高亮跟随（c985f89）

- **做法**：阅读器把「书签树 / 总页数 / 当前页」报到一个模块级的小总线上（`src/reader/readerNav.ts`），
  卸载时收走；`OutlinePane.vue` 读它决定当前节（`sectionAtPage`：范围包含这一页的最后一节，也就是
  最深的那一节），祖先链加粗为「在读的这一路」，当前行滚进目录可视范围；每节下面一个内容槽位，
  只在读的那一节下面展开，空态写「内容整理中」。
- **真窗口读数**（第 9 篇）：

  | 滚动             | 当前节高亮                           | 当前行在目录可视范围内 |
  | ---------------- | ------------------------------------ | ---------------------- |
  | 第 1 页 → 第 6 页 | 0「Introduction」→ 3.0「Experimental Setup」 | 是 |
  | 第 6 页 → 第 9 页 | 3.0「Experimental Setup」→ 4「Conclusion」 | 是 |
  | 第 9 页 → 第 1 页 | 4「Conclusion」→ 0「Introduction」   | 是                      |

- **已知行为**：按页判定的局限——同一页上有多节起始时高亮是最深的子节。第 3 页上有 2、2.0、2.1
  三节起始，所以点「2 Evidential Graph Reasoning」落到第 3 页后，高亮是 2.1「Graph Belief Function」，
  2 只加粗。要精确到「读到这一页的哪一段」得让阅读器报页内位置，不在第一版范围，留给 PM 定。
- **测试**：`OutlinePane.test.ts` 13 条；`PdfReader.test.ts` 3 条（挂载即报、有书签原样报、翻页跟着
  报、卸载收走）。

## 四、E4：「脉络」标签的壳（160e6a8）

- **选型**：任务书给的两条路里取了「标签改名『脉络』、里面分两侧」——改名比分栏改动小：标签数不变，
  原来的知识面板整块挪到图谱一侧、一行不改，入口的 `data-testid="toolbox-tab-knowledge"` 保留，
  软件级「科研大脑」的入口也不动。
- **两侧**：顶部两个切换钮「脉络 / 图谱」，默认脉络，上次停在哪一侧记在本地
  （`paper-reader.outline-side`）。脉络一侧 = `OutlinePane`（E1–E3）；图谱一侧 = `KnowledgePanel`
  原样挪过来（抽取状态条、2D 小图、三元组列表与编辑 / 删除、详情面板、3D 全屏入口），
  `KnowledgePanel.vue` 一行没改。软件级「科研大脑」视图不动。
- **真窗口读数**（第 9 篇）：标签名「脉络」；脉络一侧来源 =「PDF 书签」、34 条、当前 0「Introduction」
  p.1、槽位「内容整理中」；图谱一侧三元组行 463、2D 小图与 3D 全屏入口都在。第 6 / 7 篇（没有书签）
  脉络一侧来源 =「从页文本认出的标题」，各 13 / 16 条。
- **测试**：`OutlineTab.test.ts` 5 条（默认落在脉络一侧、切到图谱一侧原面板在、图谱侧的 3D 全屏
  向上发 expand、停在哪一侧记在本地、两侧都只对这一篇）；`ToolDock.test.ts` 追加 3 条；溢出护栏加
  `outline` / `outline-headings` 两个视图，`knowledge` 视图改走图谱一侧（假后端补了页文本缓存的
  两个命令）。

## 五、E5：出处跟到段落（b98189d，修正 fdcd353）

- **迁移 0022**：`kg_entities` 加 `first_seen_page INTEGER NOT NULL DEFAULT 1`，回填存量——优先
  同 `first_seen_segment` 的那条三元组的页；没有就涉及它的三元组的最小页；再没有退 1。另加索引
  `(paper_id, first_seen_page, first_seen_segment)`。0020 / 0021 留给 D 线，版本号不连续是允许的。
- **写入点**：抽取时每条三元组已经带着段所在的页（`TripleInput::from_parsed`），所以页码在
  `brain/mod.rs store_triples` 落库时随最早的那一段一起写，`extract.rs` 没有动。
- **接口**：`kg_library_graph` 的节点加 `origins: [{paperId, page, segment, mentions}]`，边加
  `origins: [{paperId, page, segment}]`，都按 paperId 升序；`kg_paper_subgraph` 的节点加
  `firstSeenPage`。三级作用域图谱工具（`get_knowledge_graph`）走的是自己的 SQL，没有碰。
- **差分抓到的缺陷与修正**（fdcd353）：实体出处原先从实体行的 first_seen 起步、再与三元组逐项取小。
  存量里有 2 个实体的 `first_seen_segment` 已经没有对应的三元组（15 对 26、19 对 36），逐项取小
  拼出了「页来自边、段来自实体行」的对。改成：有关联边的以边里最早的那条为准（页、段同源），
  没有边的才留实体行上的。

  | 差分核对           | 实体（1055 个）         | 边（888 条） | 无法解释 |
  | ------------------ | ----------------------- | ------------ | -------- |
  | 修正前 b98189d     | 2 个段号对不上          | 全对         | 2        |
  | 修正后 fdcd353     | 全对                    | 全对         | 0        |

- **隔离库副本上的回填读数**（应用启动自动升级后只读查看）：版本 17 / 18 / 19 / 22；实体 1072 行，
  `first_seen_page != 1` 的 998 行、NULL 0；按篇 (8: 574 行，页 1–26)、(9: 498 行，页 1–21)。独立
  核对回填口径 1072 行：同段号有三元组的 1054、退到最小页的 2、退默认 1 的 16（没有任何三元组引用
  的存量实体），无法解释 = 0。
- **前端**：科研大脑详情面板的来源行从 `origins` 取各篇的出处页，显示 `p.N` 和「跳出处」；点来源行
  = 退出大脑 + `requestOpenPaper(paperId, page)` + `requestKnowledgeJump(paperId, page, 实体原名)`，
  由 E2 的落点接住。旧后端没有 `origins` 时退回只有文献、不带页码（单测钉着）。`KnowledgeDetail`
  加的可选 prop 只有 `BrainView` 传，论文级的知识面板与 3D 全屏行为不变。
- **真窗口读数**（没有开着文献，从科研大脑点「Evidential Graph Reasoning」）：详情面板来源行
  「p.1 · 跳出处」；点下去大脑退出 51 ms、阅读器出图 308 ms、落点标记出现 566 ms，打开的是第 9 篇
  第 1 页，命中在标题行（闪 210×25.5，段落框 486×18.9，`pdf-page-1`）。修正前这个场景落点不出现。
- **测试**：Rust 3 条（迁移 v19→v22 的回填口径与重放、落库写页码与回读、origins 的最小页 / 文献
  去重 / 排序 / 没有边退实体行 / 实体行对不上三元组）；`BrainView.test.ts` 来源行带页码与标签、
  点了发对的页、多篇各发各的、没有 origins 的旧后端退回。

## 六、验收对照

| 任务书条目                                   | 落点                                       | 证据                                                              |
| -------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------- |
| E1 有书签用书签，没有的从页文本认标题         | `outlineSections.ts`                       | 55 条表驱动；真实页文本 5 篇 89 节                                |
| E2 点节名 / 出处落到段，闪 1.5 秒、框段落     | `knowledgeLanding.ts`、阅读器跳转区        | 第二节读数；`p5b3e-outline-click-*.png`                            |
| E3 当前节高亮跟随                             | `readerNav.ts`、`OutlinePane.vue`          | 第三节读数；`p5b3e-outline-current-p6.png`、`-p9.png`              |
| E4 「脉络」标签壳，图谱一侧原样，单测全绿     | `OutlineTab.vue`、`ToolDock.vue`           | `p5b3e-outline-graph-side.png`；护栏 104 份 findings 0            |
| E5 迁移 0022 + origins + 来源行页码与跳出处   | 0022、`brain/query.rs`、`brain/mod.rs`、`BrainView.vue` | 第五节读数；`p5b3e-brain-*.png`；差分 0                           |
| 溢出护栏覆盖新壳（深浅 × 两尺寸）             | `overflow.test.ts`、`views.ts`             | 104 份，findings 0、页面报错 0                                     |
| 真窗口：第 9 篇书签、第 6/7 篇认标题           | —                                          | `p5b3e-outline-p9-bookmarks.png`、`-p6-headings.png`、`-p7-headings.png` |
| 真窗口：点节名落页到段的序列                  | —                                          | `p5b3e-outline-click-before.png` → `-landing.png` → `-after.png`   |
| 真窗口：从大脑点实体落正文的序列              | —                                          | `p5b3e-brain-detail.png`、`p5b3e-brain-panel-source.png` → `p5b3e-brain-jump-landing.png` → `-after.png` |
| 真窗口：当前节高亮随滚动切换                  | —                                          | `p5b3e-outline-current-p6.png`、`-p9.png`                          |
| 报告与证据                                   | —                                          | 本报告；`assets/p5b3e-*`（截图 13 张 + `p5b3e-evidence.txt`）       |

没有覆盖到的：并排译文开着时的落点、单页模式、浅色主题的真窗口（逻辑有单测、版面有 Chromium 的
溢出护栏，但真窗口里没有点过）。

## 七、遗留与已知行为

1. **当前节高亮按页判定**（第三节）：同页多节取最深的子节。要不要让阅读器报页内位置、改成按段落
   判定，等 PM 定。
2. **带逗号的标题被剔**（第一节）。
3. **书签标题原样显示**：第 9 篇的书签里有 "Sensitivity to  and"（公式被 PDF 吞掉）与
   "Entity Contextualization:"，照书签显示，没有修饰。
4. **D 线中文名没有接线**（第八节）。
5. **落点的框是「包含命中的那个版面块」**：命中是标题行时框的就是标题这一块，不是下面的整段正文。
6. **没有三元组引用的存量实体**（这份副本里 16 个）`first_seen_page` 是默认的 1；人工编辑新建的
   实体 `first_seen_segment` 记 0、页码默认 1（`edit.rs` 没有动；只要它有边，全库图里的出处就以
   边为准，不受影响）。
7. **并排译文时的落点没有在真窗口里点过**。并排时远距离平滑跳转会被两栏滚动联动打断是 P5B1A
   报告第六节记过的既有问题；落点的等停稳最多等 1.5 秒，被那种打断时可能停在半路就亮。
8. **真窗口证据没有在 rebase 到 aeba471 之后的树上重拍**（先读第 3 条）。

## 八、D 线中文名的接线点

`src/reader/outlineSections.ts` 的 `sectionTitleZh(section, context)` 是唯一接线点：函数体现在恒
返回 null，`OutlinePane` 已经把要的东西传进来了（`context.segments` = 这一篇的翻译段缓存，
`context.pageTextOf(page)` = 缓存的页文本）。D 线（`feature/p5-b2-notes` 的 `src/reader/outlineZh.ts`）
合并 main 之后，把函数体换成

```ts
return outlineTitleZh(section.title, section.page, context.segments, context.pageTextOf);
```

再补表驱动测试即可；列表的键、英文标题、落点用的原文都不受影响（落点拿的是 `section.title`
原文，不是中文名）。本线没有另写一份匹配。

## 九、资源复用与收尾（owner 的规矩）

- **续用现成的**：真窗口工具箱是 P5B1A 归档那套（复制到仓库外改端口 / 路径 / identifier），隔离数据
  是 kgm2 的副本；没有新起浏览器实例（溢出护栏用的是它自己那套 Chrome，跑完即关）。
- **工具箱这次改了三处**，连同场景脚本归档在会话草稿区 `p5b3e/window-toolkit/`（README 里记了）：
  `beforeDevCommand` 置空避开被占的 1420；焦点守卫按 cwd 认工位（`cargo run` 起的进程命令行是
  相对路径，按绝对路径认不出来）；停车守卫的二进制路径。
- **清理**（收尾时做，读数记在 worker_done）：隔离数据目录 `com.netboss.paper-reader.p5b3e`、
  `/tmp/p5b3e-evidence`（含 Vite 缓存与护栏落盘）删除；kgm2 原样留着。
- **Rust target**：按规矩 prune `src-tauri/target/debug/build/<包名>/` 只留最新一份（这份工作区里
  `paper_reader` 下攒了 48 份）。target 里的调试二进制最后一次是带隔离 identifier 编出来的，下一次
  正常 `cargo build` 会按正常配置重新生成。
- **备份分支**：`backup/p5b3e-pre-rebase`（基于 c78ffb0）、`backup/p5b3e-pre-rebase2`（基于 0c09731），
  合并后请 PM 删。
