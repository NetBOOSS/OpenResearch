# P5UX2 验收报告：脉络页两条体验修复（A 底色定位 / B 右栏层次）

- 日期：2026-12-30　开发：codex worker（Orca 派工 task_b9771eb97720）　分支：`main`（基于 `de777a0`，
  即 v0.4.4；未提交、未推送）
- 任务：① 点脉络条目后正文上的落点——蓝框框住命中文字块（2–3px 内边距），底色只染条目指向的句子 /
  范围（跨行一行一矩形，multiply 12–16%），属于正文文档坐标系、跟着滚动 / 缩放 / 翻页走，滚动停下
  再上、保持到下一次跳转 / 点空白 / Esc / 换文献，滚动 / 缩放 / 并排 / 重排 / 字体加载后按当前文本层
  重算（rAF 合并、不存像素）；段锚点只画框标「定位到段」，页锚点框页首块标「定位到页」，找不到不画
  提示「未找到出处」。② 右栏节一张卡（当前节 13px/600 + surface-1 + 1px 边框 + 左缘 3px 强调条，
  非当前透明），分组标签 11px/600 弱化色 + 发丝线，条目行 13px/400 行高 1.5，页码右对齐 11px/500，
  术语 chip 12px，关系默认折叠一行。
- **总结论：两件都做完，门禁全绿（第七节）；A 组 20 条逐点 20/20，滚动 / 缩放 / resize 的每一帧
  底色都压在命中文字上（最大偏差 0.02px）、全程只有一层一个框；段 / 页 / 未找到三档降级各一镜；
  B 组三档宽度 × 三档窗口脉络栏 0 处溢出（Chrome 与 WebKit 各九格），双主题 191 段有信息的字
  最低 4.95:1，灰度眯眼卡面与栏底 1.10–1.14:1。** 真窗口（Tauri / WebKit）这一轮**拍不到**：
  会话锁屏（`orca computer` 报 `screen_locked`、`screencapture` 全黑，WKWebView 不渲染），见第三节；
  同一族 WebKit 引擎的读数用 Playwright WebKit 补齐，真窗口的驱动与复现步骤留在仓库里。

## 〇、怎么跑（复现）

```sh
pnpm verify                                   # format:check + lint + typecheck + vitest + sidecar + clippy

# 单测：落点三档 / 行矩形合并 / 阅读器里的落地流程（10 条）
npx vitest run src/reader/__tests__/knowledgeLanding.test.ts
npx vitest run src/components/reader/__tests__/PdfReader.test.ts -t "知识跳转的落点"

# 取证（不是门禁；设了 OVERFLOW_OUT_DIR 才跑）。假后端：样本 PDF + 假图谱 / 假要点
OVERFLOW_OUT_DIR=/tmp/p5ux2-fake P5UX2_MULTILINE_STRICT=0 \
  npx vitest run src/__tests__/overflow/p5ux2Evidence.test.ts
# 联调桥（真实命令本体 + 隔离副本库，Key 清空）：A 组 20 条逐点核对要真实要点与真实锚
cd src-tauri && ./target/debug/examples/m5_ui_bridge 18002 http://127.0.0.1:18000/v1 test-model /tmp/p5ux2/lib &
PAPER_READER_BRIDGE=http://127.0.0.1:18002 OVERFLOW_OUT_DIR=/tmp/p5ux2-bridge \
  P5UX2_PAPER_KEYWORD="Evidential Graph Reasoning" P5UX2_CASES=smoke,entries,alignment,paragraph,page,rapid,layers \
  npx vitest run src/__tests__/overflow/p5ux2Evidence.test.ts
# 同一套在 WebKit 上再跑一遍（与 Tauri 窗口的 WKWebView 同一族引擎）
npx playwright install webkit   # 一次
OVERFLOW_BROWSER=webkit PAPER_READER_BRIDGE=... npx vitest run src/__tests__/overflow/p5ux2Evidence.test.ts

# B 组溢出护栏：三档宽度 × 三档窗口（九格）+ 并排视图在 1440 的三档宽度（脚本见第六节）
OVERFLOW_OUT_DIR=/tmp/p5ux2-overflow zsh /tmp/p5ux2/overflow-matrix.sh
OVERFLOW_BROWSER=webkit OVERFLOW_OUT_DIR=/tmp/p5ux2-overflow zsh /tmp/p5ux2/overflow-matrix.sh
```

隔离副本库：真实库只读 `.backup` 到 `/tmp/p5ux2/lib/library.db`，`library/` 整目录拷过去，
`update model_providers set api_key = ''`（三家配置的 Key 清空，0 个非空）；全程没有用 shell 打印过
任何 Key，取证输出里只有模型名。

## 一、A：底色定位

### 根因（改之前）

- 落点是一次的「闪」：命中框（一个外接矩形、普通合成、35% 蓝）+ 段落框，亮 900ms、淡 500ms，
  1.5 秒整收掉——没有「保持到下一次跳转」这回事。
- `watch(effectiveScale, clearKnowledgeLanding)`：只要缩放 / 适宽比例变一下就把浮层清掉。阅读器
  滚动区的滚动条出没、侧栏开合都会让适宽比例变一次，落地刚停稳往往就撞上，落点当场消失；
  没有任何「按当前文本层重算」。
- 底色是一个外接框，跨行时是一个大矩形（不是一行一个）；`Range` 量不出宽度就整个退回段落框，
  页锚点（只给页码）什么都不画，段落兜底也不说明只定位到段；点空白、Esc 都不管它。

### 做了什么

- **三档落点**（`knowledgeLanding.ts` 的 `landingTierOf`，纯函数）：文本层里找到命中是 hit；没有、
  缓存页文本认出了段且段在版面里有块是 paragraph；只剩页（没给字、或这一页哪里都没有）是 page；
  连版面块都没有返回 null（不画，提示「未找到出处」）。标签只有降级的两档有：「定位到段」「定位到页」。
- **画在页盒里**（`PdfReader.vue` 的 `#overlay` 槽，`kg-landing` 一层）：蓝框 `kg-frame` = 版面块 ∪
  命中那几行的外接框，四周放出 3px 内边距 + 2px 线（`box-sizing: border-box`，内缘离文字 3px）；
  底色 `kg-tint` = 命中范围此刻在文本层里的**行矩形**（`Range.getClientRects` 按行合并：同一行上
  pdf.js 切出的几个片段并成一个，上下标竖向重叠过半算同一行），一行一个，`rgba(96,165,250,0.14)`
  + `mix-blend-mode: multiply`（黑字压不糊、白纸染浅蓝）。容器故意不带 z-index：底色要和 canvas 在
  同一个合成组里才乘得到纸面（文本层自己是 z-index 0 的一组，放进去就只乘得到透明）。
- **状态**：`landing`（页、档、命中偏移 + 原文——与像素无关）、`landingShown`（滚动停稳才亮）、
  `landingView`（重量出来的像素：框、每行底色、滚动目标；不缓存）。隐形时也占位：滚动目标
  `kg-probe` 就是它。
- **重量**（`scheduleLandingRelayout`，rAF 合并）：滚动、缩放（`effectiveScale`）、并排开关与版面
  重排（`translatePaneOpen` / `translateLayouts`）、滚动区 ResizeObserver、字体加载
  （`document.fonts` 的 `loadingdone` / `ready`）、页出图 / 文本层画好（`onRendered` / `onTextLayer`）
  都触发；每次按当前文本层重新对位（`resolveMarkOffsets` 拿原文兜底，与底色标记同一套对法）。
- **不画残影**：缩放时先收（`landingView = null`）；页在重画（PdfPage 的 `rendered` 为 false）整层
  不渲染；hit 档的文本层还是旧比例（`--total-scale-factor` 对不上）或刚被清空（画新层前
  `replaceChildren` 的那一拍）也不画——等新的一层画好再按它重量。
- **清**：新的一次跳转一开始就清（旧高亮立刻没）；点正文空白（滚动区底、页边、没字的纸面、文本层
  空隙；点在字上 / 标记 / 按钮 / 备注上不算）、Esc、换文献都清。「未找到出处」走阅读区顶部的提示条，
  3.2 秒自己收。

### 读数（联调桥 · Chrome · 第 9 篇「Evidential Graph Reasoning」；WebKit 同一套，见括号）

**A1 二十条逐点核对**（`p5ux2-a1-entries.json`，截图 `p5ux2-a1-01..20.png`；每条点脉络里的节名页码 /
要点 / 数据 / 结果 / 关系，面板发了什么就落什么）：

| 项 | 读数 |
| --- | --- |
| 落到锚所在的那一页 | 20 / 20（WebKit 20 / 20） |
| 档 | hit 19、page 1（第 18 条：关系的主语在这一页上没有，页锚点降级，标「定位到页」） |
| hit 档底色条数 | 1–2 行一条（跨行的 2 个矩形）；底色下的字含条目指的那段 19 / 19 |
| 底色与命中行矩形的外接框偏差 | 最大 0.0px（WebKit 0.0） |
| 蓝框四边留出的内边距 | 最小 4.98px（= 3px 内边距 + 2px 线，取整） |
| 整份文档层数 / 框数 | 20 条都是 1 / 1 |
| 点了到亮 | 564–941 ms |

**A2 滚动 / 缩放 / resize 无残影**（`p5ux2-a2-alignment.json`，截图 `p5ux2-a2-*.png`；落在「2 相关工作」
一条跨行的要点上，每一帧记一笔）：

| 阶段 | 帧数 / 亮着的帧 | 最多几层 / 几个框 | 亮着的帧里底色与命中行矩形的最大偏差 |
| --- | --- | --- | --- |
| 滚 320 再滚回 | 87 / 87（WebKit 82 / 82） | 1 / 1 | 0.006px（0.019） |
| 放大一档 | 56 / 53（58 / 54） | 1 / 1 | 0.008px（0.023） |
| 缩小一档 | 56 / 54（56 / 52） | 1 / 1 | 0.008px（0.023） |
| 窗口 1440→1280→1440 | 85 / 85（86 / 86） | 1 / 1 | 0.006px（0.019） |

做完四步落点还亮着、底色 2 行、最终偏差 0.0px。缩放那两步「亮着的帧」少了几帧：页面重画的那一段
整层按设计先收（不是残影）。

**A3 段锚点降级**（`p5ux2-a3-paragraph.*`）：把第 2 页的文本层从文档里摘掉再点那一页的要点——
档 paragraph、标签「定位到段」、只有蓝框、底色 0 条、落在第 2 页。

**A4 页锚点**（`p5ux2-a4-page.*`）：直接发一次这一页上没有的字——档 page、标签「定位到页」、
框页首块（第 2 页第一块）、底色 0 条。

**A5 未找到出处**（假后端，`p5ux2-a5-notfound.*`）：仓库里新添一份手写的两页样本 `blank-page.pdf`
（第 2 页整页空白），落到第 2 页——什么都不画（层数 0），提示条「未找到出处」，3 秒多自己收。

**A6 连点不叠框**（`p5ux2-a6-rapid.*`）：五节连着点页码、不等停稳——97 帧里最多 1 层 1 个框，
停稳后是最后那一条（第 3 页「3.1 证据上下文构建」）。

## 二、B：右栏层次

### 根因（改之前）

- 目录是一列平的行：每个节一行，当前节只有一层 5% 的底色和行里一根 14px 的小条；卡没有边界，
  当前与非当前在灰度里几乎一个样。
- 分组标题、要点、页码、术语 chip、关系行全是 12px；分组标题和页码用 `--muted`——浅色主题下压在
  卡面上只有 3.1:1，深色 4.6:1 刚擦线。

### 做了什么（`OutlinePane.vue`）

- **节一张卡**：`.op-item` 1px 透明边框 + 6px 圆角；当前节 `--surface-warm`（surface-1）+ `--border`
  边框 + 左缘 3px 强调条（`::before`，压在左边框上，上下各缩 7px）；非当前节透明无边。当前节名
  13px/600，其余 13px/400。
- **分组标签**（要点 / 数据与结果 / 术语 / 关系里的谓词）11px/600 `--fg-2`，右边一道发丝线
  （`--border-soft`）。
- **条目行**（要点、数据集、结果、关系行、折叠钮）13px/400、行高 1.5；**页码** 11px/500 靠右
  （卡头的页码钮、要点的行尾页码、关系的出处页）。
- **术语 chip** 12px；**关系默认折叠成一行**（「全部关系 N 条 ›」，不折行）。
- **颜色**：分组标签、页码、来源行、关系谓词与页码由 `--muted` 改 `--fg-2`——两套主题都 ≥ 4.5:1，
  又比条目的 `--fg` 弱一档（标签 8.3 vs 条目 15.6 深色；5.3 vs 13.0 浅色）。

### 读数（联调桥 · 第 9 篇；`p5ux2-b1-layers.json`，截图 `p5ux2-b1-{dark,light}-{expanded,list}[-gray].png`）

| 项 | 深色 | 浅色 |
| --- | --- | --- |
| 当前卡：卡面 / 边框 / 强调条 | `rgba(255,255,255,0.05)` / 1px `rgba(255,255,255,0.1)` / 3px | `rgba(31,34,40,0.05)` / 1px / 3px |
| 非当前卡：卡面 / 边框 | 透明 / 透明 | 透明 / 透明 |
| 当前节名 | 13px / 600 | 13px / 600 |
| 要点行 | 13px / 400 / 19.5px | 同 |
| 页码（卡头 / 行尾） | 11px / 500 / 右对齐 | 同 |
| 分组标签 | 11px / 600 | 同 |
| 术语 chip | 12px | 同 |
| 关系折叠钮 | 26px 高 = 1 行 | 同 |
| 对比度：展开 + 目录两态里有信息的字 | 191 段，最低 **6.90:1** | 191 段，最低 **4.95:1** |
| 分组标签 vs 条目（同一张卡） | 8.32 vs 15.59 | 5.34 vs 12.97 |
| 灰度：卡面 vs 栏底 | 1.14:1 | 1.10:1 |

WebKit 上同一套读数一致（`p5ux2-webkit-b1-layers.json`：191 段最低 6.90 / 4.95，卡面 1.14 / 1.10，
标签 8.32 vs 15.59 / 5.34 vs 12.97）。

**溢出护栏九格**（`outline` 节目录 + `outline-content` 展开态 × 深 / 浅；并排视图只在 1440 量；
读数 `p5ux2-overflow-matrix.md`）：

| 右栏宽度 \ 窗口 | 1100×800 | 1280×800 | 1440×900 | 并排 @1440 |
| --- | --- | --- | --- | --- |
| 260 | 绿 4/4 | 绿 4/4 | 绿 4/4 | 绿 2/2 |
| 340 | 绿 4/4 | 绿 4/4 | 绿 4/4 | 绿 2/2 |
| 560 | 绿 4/4 | 绿 4/4 | 绿 4/4 | 绿 2/2 |

Chrome 九格全绿、脉络视图 0 处问题；WebKit 同一套：九格全绿 4/4、并排三格全绿 2/2，脉络视图 0 处问题。

护栏里顺带改了一处（`overflow.test.ts`）：「右栏历史会话很多」「工具确认框」「权限菜单与提示条」
三组量的是 AI 面板在默认宽度下的布局，外面用 `OVERFLOW_TOOLBOX_WIDTH` 把宽度钉死时它们量的
就不是自己要的东西（权限菜单那组自己还要把宽度拖到 260 / 340，和钉死的宽度打架：第一轮九格
在 260 / 560 上红的就是它）——改成钉了宽度就跳过。这三组在改动前的 `de777a0` 上用 WebKit
（`git worktree` 基线，只换 harness 的引擎开关）重跑也是红的（260×1100 一格 4 条全红），
是 AI 面板在 WebKit 上的既有差异，不是脉络栏的事、也不是本轮引入的；门禁以 Chrome 为准。

## 三、真窗口（Tauri / WebKit）

这一轮**没拍到**：会话锁屏。`orca computer` 报 `screen_locked`，`screencapture` 全黑，WKWebView 在
锁屏下是 hidden（不渲染、rAF 不跑）——P5E2 的报告里也记过同一种情况（那时也是改走联调桥）。

做了两件代替：
1. **同一族引擎的读数**：Playwright 的 WebKit（`npx playwright install webkit`，与 Tauri 窗口的
   WKWebView 同一族）把 A 组六样、B 组的对比度 / 排版、九格溢出各跑了一遍，读数与 Chrome 一致
   （上文括号里与 `p5ux2-webkit-*`）；`mix-blend-mode: multiply`、`Range.getClientRects` 的行矩形在
   WebKit 上也量到了。
2. **真窗口的驱动留在仓库里**：`src/__tests__/overflow/devDrive.ts`（页面里轮询本机 18010 取步骤）
   + `p5ux2Window.test.ts`（起驱动服务、走场景、按窗口号截图）。屏幕开着时照文件头的五步跑：
   隔离 identifier `com.netboss.paper-reader.p5ux2` 的数据目录（真实库只读备份 + library/ 整目录，Key 清空）、
   index.html 临时挂一行 devDrive、
   `pnpm tauri dev --config '{"identifier":"com.netboss.paper-reader.p5ux2"}'`、窗口号、
   `P5UX2_WINDOW=1 P5UX2_PID=<pid> npx vitest run src/__tests__/overflow/p5ux2Window.test.ts`。
   本轮起过一次（隔离目录、隔离 identifier 都对：应用起来后 `~/Library/Application Support/com.netboss.paper-reader.p5ux2/`
   里生成了 bridge.runtime / logs），锁屏下截图全黑，没往报告里放黑图。

## 四、改动文件

| 文件 | 改了什么 |
| --- | --- |
| `src/reader/knowledgeLanding.ts` | 三档落点 `landingTierOf` / 标签 `landingTagOf`；行矩形合并 `mergeLineRects`、`hitLineRects`（按当前文本层重新对位）、`frameBoxOf`（块 ∪ 命中行 + 内边距 + 线）、`nearestBlockFor`、`outsetRect` / `unionRects`、常量 |
| `src/components/reader/PdfReader.vue` | 知识跳转区重做：`landing` / `landingShown` / `landingView`、`relayoutLanding`（rAF 合并）、三档落地流程、`layerIsCurrent`（旧比例 / 空层不画）、点空白 `isBlankReaderClick`、Esc、换文献、提示条；页盒里的 `kg-landing` 一层 + 样式；缩放 / 并排 / 重排 / 字体 / 滚动 / 出图 / 文本层的触发 |
| `src/components/reader/PdfPage.vue` | overlay 槽多给一个 `rendered`（重画时整层先收） |
| `src/components/knowledge/OutlinePane.vue` | 节一张卡、分组标签发丝线、条目行 / 页码 / chip / 关系的字号字重行高、`--muted` → `--fg-2` |
| `src/components/reader/__tests__/PdfReader.test.ts` | 落点 10 条重写（三档、停稳才亮、保持到 Esc / 点空白、连点不叠、缩放后按新层重量、挂载即接） |
| `src/reader/__tests__/knowledgeLanding.test.ts` | 三档 / 行矩形合并 / 块与框的纯函数 17 条 |
| `src/__tests__/overflow/p5ux2Evidence.test.ts`、`p5ux2PageFns.ts` | 取证：A1 二十条、A2 逐帧对齐、A3–A6、B1 排版 / 对比度 / 灰度 |
| `src/__tests__/overflow/p5ux2Window.test.ts`、`devDrive.ts` | 真窗口驱动与场景（屏幕开着时跑） |
| `src/__tests__/overflow/harness.ts` | `OVERFLOW_BROWSER=webkit`（Playwright WebKit） |
| `src/__tests__/overflow/fakeBackend.ts`、`fixtures/blank-page.pdf` | 假后端多一篇「Blank Page Sample」（第 2 页空白），给「未找到出处」取证 |
| `README.md` | 脉络页那一行补上落点与层次 |
| `docs/reports/P5UX2-验收报告.md`、`docs/reports/assets/p5ux2-*` | 本报告与证据 |

产品代码动了 `PdfReader.vue`、`PdfPage.vue`、`OutlinePane.vue`、`knowledgeLanding.ts` 四个文件；
备注 / 底色 / 译文 / 阅读线 / 节范围的数据层一行没动。没有 Rust 改动。

## 五、取舍与如实报

- **蓝框框的是「命中文字块」**：版面块 ∪ 命中那几行的外接框。文本层量出来的字比版面块的几何宽出
  两三像素（pdf.js 片段的 scaleX 与字形盒不完全一致）时不并进来就会伸出框，所以并进来再放内边距。
- **页锚点的滚动目标**是页顶（与原来「只翻页」一致），框的是页首块；段锚点 / hit 的滚动目标是
  命中（底色外接框）或框，滚到视口中间。
- **「未找到出处」只在整页没有版面块时出**（没字的页、版面一直没建出来）。给了字但这一页哪里都
  没有，走页锚点如实标「定位到页」，不报未找到。
- **阅读器自己的滚动条出没会让适宽比例变一次**（落地刚停稳常撞上），页面整页重画。本轮的做法是
  重画期间整层先收、新层画好再亮（A2 缩放两步「亮着的帧」少几帧就是这个）；没有去改阅读器的
  适宽 / 滚动条那条既有逻辑。
- **右栏的颜色改在组件里**（`--fg-2` 代替 `--muted`），没有动全局令牌：`--muted` 在别处（源行、
  状态点）还在用。
- **heredoc 违规 0 次**；密钥没有打印过；真实库只读备份，副本在 `/tmp/p5ux2/lib`。

## 六、证据清单（`docs/reports/assets/`）

| 文件 | 内容 |
| --- | --- |
| `p5ux2-a1-entries.json`、`p5ux2-a1-01..20.png` | A 组二十条逐点：档 / 页 / 底色条数 / 偏差 / 内边距 / 用时，每条一张整窗截图 |
| `p5ux2-a2-alignment.json`、`p5ux2-a2-0-landed.png`、`p5ux2-a2-1..4-*.png` | 滚动 / 放大 / 缩小 / resize 每一帧的层数、框数、偏差；四步各一张 |
| `p5ux2-a3-paragraph.*` | 段锚点降级：只画框、「定位到段」 |
| `p5ux2-a4-page.*` | 页锚点：框页首块、「定位到页」 |
| `p5ux2-a5-notfound.*` | 未找到出处：不画、提示条 |
| `p5ux2-a6-rapid.*` | 连点五条不叠框 |
| `p5ux2-b1-layers.json`、`p5ux2-b1-{dark,light}-{expanded,list}.png`、`*-gray.png` | B 组排版 / 对比度 / 灰度读数，深浅两套主题各四张（展开 / 目录、彩色 / 灰度） |
| `p5ux2-webkit-a1-entries.json`、`p5ux2-webkit-a2-alignment.json`、`p5ux2-webkit-b1-layers.json`、`p5ux2-webkit-*.png` | 同一套在 WebKit 引擎上的读数与四张截图 |
| `p5ux2-overflow-matrix.md` | 九格溢出护栏：Chrome 与 WebKit 各一张表 |
| `p5ux2-smoke.json` | 冒烟读数（框内边距 3px / 线 2px / multiply） |

九格溢出护栏的跑法（`/tmp/p5ux2/overflow-matrix.sh`，内容也记在这里）：
`OVERFLOW_TOOLBOX_WIDTH∈{260,340,560} × OVERFLOW_WIDTH×HEIGHT∈{1100×800,1280×800,1440×900}`，
每格 `OVERFLOW_VIEWS=outline,outline-content`（并排视图另跑 `outline-split`，只在 1440），
读 `OVERFLOW_OUT_DIR/shots-*/**.json` 里脉络视图的 `report.findings`。

## 七、门禁

`pnpm verify`（format:check + lint + typecheck + vitest + sidecar + clippy）退出码 0：

| 项 | 读数 |
| --- | --- |
| `format:check` | All matched files use Prettier code style |
| `lint` | No issues found |
| `typecheck`（vue-tsc） | 通过 |
| `vitest` | 90 个文件过 / 9 跳；1587 条过 / 25 跳（跳的是要联调桥、要 Chrome 之外的环境、取证那一组） |
| sidecar 测试 | 通过 |
| `clippy -D warnings` | 通过（没有 Rust 改动） |

本轮新增 / 改写的用例：`knowledgeLanding.test.ts` +9（三档 / 行矩形 / 块与框）、
`PdfReader.test.ts` 落点 10 条重写、`p5ux2Evidence.test.ts` 8 条（取证，不进门禁）、
`p5ux2Window.test.ts` 1 条（真窗口，不进门禁）。

## 八、清理

- 联调桥进程已停；隔离副本 `/tmp/p5ux2/lib`、取证输出 `/tmp/p5ux2-*` 留在本机临时目录。
- 真窗口的隔离数据目录 `~/Library/Application Support/com.netboss.paper-reader.p5ux2/`（真实库的只读
  备份、Key 清空、加了一篇空白页样本）用完已从 Application Support 挪到 `/tmp/p5ux2-appdata-removed`；
  index.html 的临时挂钩已还原（`git checkout`）。
- `git worktree` 为 WebKit 基线临时加的那份已移除。
