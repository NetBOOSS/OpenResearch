# OpenResearch v0.4.6 验收修复（第 2 / 4 条）

> 范围：只修 v0.4.6 验收意见的第 2 条与第 4 条——R-GCN《Modeling Relational Data with Graph
> Convolutional Networks》译文页的标题块作者名错位、脚注 1/2 编号格式与公式 (3) 下方段落的
> 公式重复 / 符号错位。其余条目不动。

## 1. 结论

**第 2、4 条修完，逐条取证过；门禁全绿。**

- 第 2 条：标题块只译标题（`用图卷积网络建模关系数据`）；`Michael Schlichtkrull∗`、
  `Thomas N. Kipf∗` 各自成块、各在自己的行上，与原文的标题 / 作者 / 单位三排结构一致；
  标题译文里不再混进人名，译文区也没有重复或错位的人名。
- 第 4 条：脚注 1/2 的编号按上标（`sup`）排（`¹ R 既包含…`、`² 注意，这是…`），编号与正文里
  贴着的标记一一对应；公式 (3) 的译文里不再重复 `$$…\tag{3}$$`，`(l+1)×d(l)` 不再出现在句首，
  公式 (5) 的版面文字（`L = − ∑ i∈Y K∑ k=1 …, (5)`）不再回显在译文开头——公式一律用原版渲染，
  译文块只排正文与行内公式。
- 顺手修了取证中暴露的一个真竞态：整篇翻译跑得极快时（本机假上游 26ms 跑完 18 段），开场事件
  触发的缓存读取可能晚于命令返回，把最新的段落列表盖回旧快照，界面永远停在「翻译剩余 N 段」。
  现在段落列表带版本号，晚到的旧快照不再生效。

**取证方式**：屏幕锁定期间先用联调桥（`m5_ui_bridge`，正是为「拿不到可见窗口」的场景准备的：
真实命令本体 + 真实 pdf.js 抽取 + 真实 `translate_paper` / 对账补译 + Playwright WebKit 渲染）
出第一轮逐条读数；屏幕解锁后又用 Tauri / WebKit 真窗口（devDrive 驱动 + `orca computer` 整窗截图）
按同一套读数补拍了标题 / 作者、脚注 1/2、公式 3/5、正文范围与 Attention / MetaR 回归（见
第 4 节「Tauri / WebKit 真窗口补拍」）。两轮模型都是本机假上游（按原文给几段像样的译文，脚本在
`assets/v046fix/upstream-script.json`）。

## 2. 根因

### 第 2 条：作者行被当成公式行

R-GCN 标题块的版面（pdf.js 抽取）：

```
y=688.5 size=14.3 | Modeling Relational Data with Graph Convolutional Networks
y=666.3 size=12.0 | Michael Schlichtkrull∗      ← 同等贡献的 ∗（U+2217，上标小字）
y=666.3 size=12.0 | Thomas N. Kipf∗
...
```

`looksLikeMathLine` / `isFormulaParagraph` 用 `MATH_GLYPH` 认公式记号，区间 `\u2200-\u22ff`
把 ∗（星号算符）算了进去；作者名全是人名（没有小写起头的实词），于是「Michael Schlichtkrull∗」
被当成公式行：

- `bridgeFormulas` 把它并进上一段没收尾的标题段——缓存里第 0 段的原文变成了
  `Modeling Relational Data with Graph Convolutional Networks Michael Schlichtkrull∗`；
  版面块只盖标题那一行，译文却是整段（含人名），原版人名行又原样留着 → 人名既在译文里、
  又露在作者区。
- `Thomas N. Kipf∗` 接不上前面的段，整个被当公式段丢掉——连翻译段都没有。

修法：认公式记号时把**贴在词上的** ∗/⋆（脚注、同等贡献标记）去掉；两侧留空的 `f ∗ g`
（卷积）照旧算公式。修完两位作者名各成一段、各成一块。

### 第 4 条：脚注编号并进句子、公式行回显进译文

三个独立的坑叠在一起：

1. **嵌套上标被拆成独立一行**。`R^d^{(l+1)×d(l)}` 里高出一层的那截 `(l+1)×d(l)`（6.97pt，
   基线比正文高 6.6pt）被 pdf.js 拆成独立「行」，拼句规则把它接到后面小写起头的
   `with coefficients…` 上——段落原文成了 `(l+1)×d(l) with coefficients…`，模型照着译，译文
   句首就冒出 `(l+1)×d(l)`。修法：紧贴上一行行尾、基线差不到四分之三字号的小字行并回上一行
   （`Rd(l+1)×d(l)`，公式行原样留着）。
2. **脚注编号并进句子**。脚注行的上标编号（6pt 的 `1`/`2`）与脚注正文拼成 `1 R contains…`、
   `2 Note that…` 直接送译，模型把编号当句子的一部分（`1 中，R 既包含…`、`2 注意，…`）。修法：
   段首的上标编号在段文本里写成脚注记号 `[^1]`，与句子分开；渲染层把模型照抄的编号（`[^2] `、
   `2 `、`² `）去掉，块首按真正的上标 `sup` 排。
3. **页面上原样留着的公式行在译文里又排一遍**。排版保真把公式行留在原位不遮白，但翻译段的
   原文里带着这几行——模型按 prompt 把它们放回译文：
   - 公式 (3)：`$$W^{(l)}_r = \sum_{b=1}^{B} … \tag{3}$$` 被塞进公式下方那一行正文块里，
     原版 Σ 的上下限全乱、公式在页面上出现两次；
   - 公式 (5)：模型把版面文字原样回显在译文开头（`L = − ∑ i∈Y K∑ k=1 …, (5) 其中…`）。

   修法：段落里被原样留着的公式行记下来（连续几行拼成一截）；这一段的译文里 `$$…$$` /
   `\[…\]` 整条去掉，头尾上回显的版面文字（空白多寡不拘、减号写法不拘）也去掉。行内公式
   （`$…$`）照旧交给 KaTeX。没有公式行的段不受影响。

### 附带竞态（取证中暴露）

整篇翻译的返回值是段落列表的最新一版；开场事件会触发一次缓存读取，给界面先上「这一轮的段落
（待译）」。假上游把整轮 18 段 26ms 就跑完了，缓存读取 resolve 得比命令还晚，把最终列表盖回
读库那一刻的旧快照——界面停在「翻译剩余 11 段」，页面上挂着 11 个「待译」角标（数据库其实
全译完）。修法：段落列表带 `segmentsVersion`，命令返回时升版，晚到的读取发现版本变了就丢弃。

## 3. 改动文件

| 文件 | 改了什么 |
| --- | --- |
| `src/reader/text.ts` | 贴词的 ∗/⋆ 不当数学记号；嵌套上标行并回上一行；段首上标编号写成 `[^N]`（新增 `footnoteMarkerOf` / `lineText`） |
| `src/reader/translateLayout.ts` | `piecesOf` 记录被原样留着的公式行原文与段首编号；`blockViewOf` 去掉译文里的独立公式 / 头尾回显的版面文字 / 照抄的编号，脚注编号排成 `sup` 片段；正文里贴句末的同一编号也排成上标 |
| `src/ai/mathSpans.ts` | `MathPart` 增加 `sup`（上标记号）片段类型 |
| `src/components/reader/TranslatedPageLayer.vue` | 渲染 `sup` 片段（不撑行高）；展开浮层同款；量字号 / 底色切分认得它 |
| `src/ai/translationStore.ts` | 段落列表版本号：晚到的开场缓存读取不盖掉命令返回的最终列表 |
| `src-tauri/examples/fake_upstream.py` | 假上游支持第三参数「按原文给译文」的脚本（取证用，都不命中照旧回演示译文） |
| `src-tauri/examples/m5_ui_bridge.rs` | 桥例把每条命令的耗时打到 stderr（排取证时序用） |
| `src/reader/__tests__/text.test.ts` | 标题块作者名各成一段、`f ∗ g` 照旧是公式、嵌套上标并回、脚注编号记号、小节编号不算 |
| `src/reader/__tests__/translateLayout.test.ts` | 脚注编号上标（`2`/`[^2]`/`²`/`2.` 都收口）、正文贴句末编号上标、公式 (3)/(5) 两种形状不再重复排、没有公式行的段照旧 |
| `src/components/reader/__tests__/TranslatedPageLayer.test.ts` | `sup` 上屏不并入正文、不露 `[^2]` / `²`，展开浮层同样 |
| `src/ai/__tests__/translationStore.test.ts` | 晚到的开场缓存读取不盖掉命令结果 |
| `src/__tests__/overflow/v046FixEvidence.test.ts` | 逐条取证（设 `OVERFLOW_OUT_DIR` 才跑）：R-GCN 第 1/2/3 页 + Attention / MetaR 回归，读数写 `v046fix-readings.json`、截图照 `v046fix-*.png` |

## 4. 逐条取证（桥：真实命令本体 + WebKit）

环境：Playwright WebKit 1280×800；`m5_ui_bridge`（真实 Rust 命令）+ 真实库只读副本（Key 清空、
聊天 / 备注 / 知识图谱清空，指向本机假上游 `127.0.0.1:24650`）；R-GCN 打开译文后对账补译
18 段（假上游按 `upstream-script.json` 命中 8 段、其余回演示译文），按钮回到「已全部译完」。
页面里的读数由取证用例在真实 WebView 里 `evaluate` 读出；截图是 WebView 整窗图。

### 第 2 条：标题 / 作者块（第 1 页）

| 要求 | 读数 / 截图 |
| --- | --- |
| 标题块只译标题 | `1-0-0`（top 109）：`用图卷积网络建模关系数据`；不含 `Schlichtkrull` |
| 作者名各自成块、按原文行位 | `1-1-0`（top 135，与标题差 26pt）：`Michael Schlichtkrull∗`；`1-3-0`（top 135）：`Thomas N. Kipf∗`；`1-2-0` / `1-4-0`（top 148）：`阿姆斯特丹大学 m.s.schlichtkrull@uva.nl` / `阿姆斯特丹大学 t.n.kipf@uva.nl` —— 标题排、作者名排、单位排与原文一致 |
| 人名不重复 | 第 1 页含 `Michael Schlichtkrull` 的译文块只有 1 个（就是作者名块自己） |
| 截图 | `v046fix-01a-title-authors-side-by-side.png`（并排总览）、`v046fix-01b-title-authors.png`（收起原文后整页）、`v046fix-01-title-authors.png` |

### 第 4 条 a：脚注 1 / 2（第 2 页左下）

| 要求 | 读数 / 截图 |
| --- | --- |
| 脚注 1 | `2-9-0`：`sups=["1"]`，正文 `既包含规范方向的关系（如 born in），也包含逆方向的关系（如 born in inv）。`（`$R$` 按行内公式交给 KaTeX）；不含 `[^`，不再是 `1 中，…` |
| 脚注 2 | `2-10-0`：`sups=["2"]`，正文 `注意，这是对 (Gilmer et al. 2017) 中提出的消息传递神经网络的一种简化，但足以将上述模型作为特例包含在内。` |
| 编号与正文对应 | 脚注块首的上标与原文行首的上标编号同为 1 / 2；正文里贴句末的 `。1` / `。²` 同样按上标排（用例断言原文有贴着的编号才转） |
| 截图 | `v046fix-02-footnotes.png` |

### 第 4 条 b：公式 (3) 下方的段落（第 2 页右下）

| 要求 | 读数 / 截图 |
| --- | --- |
| 公式不再重复 | 该页所有译文块：`$$`、`\tag`、`\sum` 都是 0，`displayMath=0`——公式 (3) 用原版渲染（截图里 Σ 的上下限原样） |
| `(l+1)×d(l)` 不再进句子 | 没有块以 `(l+1)×d(l)` 开头；原文并成 `…V (l)b ∈ Rd(l+1)×d(l)`，是公式行、原样留着 |
| 下方段落照译 | `2-19-0`：`即表示为基变换` + 行内公式 `V^{(l)}_b \in \mathbb{R}^{d^{(l+1)\times d^{(l)}}}`；`2-21-0`：`其系数为 a^{(l)}_{rb}，使得只有系数依赖于 r。在块对角分解中，我们` |
| 截图 | `v046fix-03-eq3.png` |

### 第 4 条 c：公式 (5) 下方（第 3 页）

| 要求 | 读数 / 截图 |
| --- | --- |
| 回显的版面文字去掉 | `3-11-0` 正文以 `其中` 开头，不含 `L = −`；`$Y$`、`$h(L)ik$`、`$k$`、`$tik$` 按行内公式交给 KaTeX |
| 公式用原版 | 公式 (5) 原样留在页面上（不遮白、不覆盖） |
| 截图 | `v046fix-04-eq5.png` |

### 回归：标题 / 作者 / 公式 / 脚注

- **Attention Is All You Need**（第一次翻：确认浮层 → 全部译完，531 次假上游请求）：
  标题块不含作者名；页底 `∗Equal contribution.` 照译成 `\*同等贡献。`（`1-17-0`）；第 3 页公式旁
  段落照常译、译文块没有独立公式。截图 `v046fix-05-regress-attention-title.png`、
  `v046fix-06-regress-attention-eq.png`。
- **Meta Relational Learning**（有旧缓存：对账补译）：标题 `知识图谱少样本链接预测的元关系学习`、
  作者行照旧成块；作者单位行 `1/2/3` 的上标编号也按上标排（`1-3-0`/`1-4-0`/`1-5-0` 的
  `sups=["1"/"2"/"3"]`）；第 2 页公式旁段落照常译。截图 `v046fix-07-regress-metar-title.png`、
  `v046fix-08-regress-metar-eq.png`。

读数全量：`docs/reports/assets/v046fix/v046fix-readings.json`。

### Tauri / WebKit 真窗口补拍

环境：Tauri dev 窗口（1280×800，identifier `com.netboss.paper-reader.v046fix`，真实库只读副本、
Key 清空）；页面由 devDrive（本机驱动服务）驱动，读数在真实 WebView 里 `evaluate` 读出，
截图用 `orca computer` 按窗口整窗截取。R-GCN 打开译文后点「翻译剩余 1 段」确认，按钮回到
「已全部译完」（172/172 段）；两轮合计 840 次假上游翻译请求（含 Attention 全文翻译与各篇补译、
收尾复查）。

| 要求 | 真窗口读数 / 截图 |
| --- | --- |
| 第 2 条：标题 / 作者块 | `1-0-0`（top 81）：`用图卷积网络建模关系数据`；`1-1-0`（top 98）：`Michael Schlichtkrull∗`；`1-3-0`（top 98）：`Thomas N. Kipf∗`；`1-2-0`/`1-4-0`（top 108）：两所大学的单位行——标题排、作者名排、单位排与原文一致。截图 `v046fix-tauri-01a-title-authors-side-by-side.png`（左右并排总览）、`v046fix-tauri-01b-title-authors.png`（收起原文） |
| 第 4 条：脚注 1 / 2 | `2-9-0`：`sups=["1"]`，正文 `既包含规范方向的关系（如 born in）…`；`2-10-0`：`sups=["2"]`，正文 `注意，这是对 (Gilmer et al. 2017) …`。截图 `v046fix-tauri-02-footnotes.png` |
| 第 4 条：公式 (3) 下方 | `2-19-0`：`即表示为基变换` + 行内公式 `V^{(l)}_b \in \mathbb{R}^{d^{(l+1)\times d^{(l)}}}`；`2-21-0`：`其系数为 a^{(l)}_{rb}，使得只有系数依赖于 r…`；`display=0`、无 `\tag`/`\sum`——公式 (3) 用原版渲染。截图 `v046fix-tauri-03-eq3.png` |
| 第 4 条：公式 (5) 下方 | `3-11-0`：正文以 `其中` 开头，`Y`、`h(L)ik`、`k`、`tik` 按行内公式交给 KaTeX；`display=0`。截图 `v046fix-tauri-04-eq5.png` |
| 正文范围 | `2-5-0`：`我们的模型主要是将作用于局部图邻域的 GCN…`（正文块照常折行、行内公式原样）。截图 `v046fix-tauri-05-body.png` |
| 回归：Attention | 标题块（`1-0-0`）不含作者名；页底 `∗Equal contribution.`（`1-17-0`）译为 `\*同等贡献。`；第 3 页公式区原样渲染。截图 `v046fix-tauri-06-regress-attention-title.png`、`v046fix-tauri-06b-regress-attention-eq.png` |
| 回归：MetaR | 标题 `知识图谱少样本链接预测的元关系学习`（`1-0-0`）照常成块；单位行 `1/2/3` 的上标编号 `sups=["1"/"2"/"3"]`；第 5 页公式旁段落照常带行内公式（`x^l = \sigma(W^l x^{l-1} + b^l)` 等）。截图 `v046fix-tauri-07-regress-metar-title.png`、`v046fix-tauri-07b-regress-metar-eq.png` |

读数全量：`docs/reports/assets/v046fix/v046fix-tauri-readings.json`。

## 5. 门禁

- `pnpm verify` 退出码 0：`format:check`、`lint`（0 errors）、`typecheck`、`vitest`、sidecar 43 条、
  `cargo clippy --all-targets -- -D warnings`。
- `cargo test --manifest-path src-tauri/Cargo.toml`：476 过 / 8 忽略（3 个 suite）。
- 单独复跑 `vitest`：98 个文件过 / 12 跳（跳的是无 `OVERFLOW_OUT_DIR` 的取证用例）；
  1677 条过 / 28 跳。

## 6. 取舍与如实报

- **两轮取证互补**：屏幕锁定期间先用联调桥把逐条读数做出来（前端、命令本体、模型链路都是
  真的，只差 Tauri 自己那层 IPC 传输与窗口）；解锁后按同一套读数补拍了 Tauri / WebKit 整窗图。
- **去掉的是「页面上已经原样留着的公式」的译文回显**：只对段里确实有被留着的公式行的那一段生效
  （按段记录，同段几块看到同一份译文，处理一致）；没有公式行的段，译文里的 `$$…$$` 照排。
  回显的版面文字只在译文**头尾**认（夹在中间的分不出是公式还是正文，照旧留着）。
- **正文里贴句末的编号转上标**要求原文同一块里有贴着的同一编号（`relation type.1`、`max(0, ·).2`），
  编号后面直接跟数字的不动（`2.5 倍`不算）；模型写成 `²` 也认。脚注段的块首编号则一定按上标排。
- **假上游的脚本命中数是 8/18**：R-GCN 补译的 18 段里，标题、作者名、脚注、公式旁那几句给了
  像样的译文，其余按演示译文回（布局验证不受影响）。
- **Attention 的 531 次请求**是假上游的副作用：演示译文会触发 Rust 端「顺着往下写」判定，
  每段收尾复查（161 段 × 主译 + 复查 + 泄漏重译），不是应用的毛病。

## 7. 清理

- 两轮取证共用的隔离数据目录 `~/Library/Application Support/com.netboss.paper-reader.v046fix/`
  （真实库只读复制、Key 清空、聊天 / 备注 / 知识图谱清空；Attention 样本只在隔离副本里种了一份）
  已挪到 `/tmp/v046fix-appdata-removed/`（桥轮）与 `/tmp/v046fix-appdata-tauri-removed/`（真窗口轮）；
  真实用户库未动（已核对：真实库第 6 篇仍是旧 170 done + 1 failed，标题段原文还是旧的合并段）。
- 临时挂在 `index.html` 的 devDrive 钩子、`devDrive.ts` 的临时端口都已还原（`git status` 里不再有它们）；
  桥的库在 `/tmp`（`/tmp/v046fix/bridge-data`）；两轮的 Vite、Tauri dev、联调桥、假上游、驱动服务
  都已停（端口 1421 / 18003 / 24650 / 18012 均无监听；1420 / 18010 / 18011 是别的工位的进程，未动）。
