# OpenResearch v0.4.7 验收修复（译文排版第 5 / 6 条）

> 范围：只修 v0.4.7 验收意见的第 5 条与第 6 条——译文里公式仍被截断（R-GCN 第 3 页公式 (4)
> 下方的块对角矩阵行）、译文出现「渐渐消失」的低对比渐隐（Grounding 第 8 页 5.4 标题下的小字）。
> 其余条目不动。

## 1. 结论

**第 5、6 条修完，真窗口逐条取证过；门禁全绿。**

- 第 5 条：R-GCN 第 3 页公式 (4) 下方那一行（`因此，W_r^(l) 是块对角矩阵：`）与它下面原样留着的
  `diag(Q_1r^(l), …, Q_Br^(l)) with Q_br^(l) ∈ R^(…)` 公式行都完整显示；不再缩成 6px 的蚂蚁字，
  不再被右缘切掉，也不再被相邻译块的遮白盖掉上标。
- 第 6 条：Grounding 第 8 页 `5.4 运行示例` 标题下的 `对于 Lou Seal 问题，一条观测路径可以写作。`
  按正常字号、全对比显示；不再缩成 5px、不再挂横向渐隐遮罩。下面的路径公式行（原样留着）完整。
- 两条共用同一个根因：**原文一行的块里带着「页面上原样留着的公式行」的回显**。回显被强行塞进
  一行，收字号收到下限还放不下，于是右缘截断 + 渐隐遮罩；相邻块的遮白内边距又会盖到公式行的
  上下标，看着就是公式被截。

## 2. 根因

### 共同根因：一行块里的公式回显

排版保真把公式行留在原位（不遮白、不覆盖），译文块只排正文。但整篇翻译的段是按段落送的：
段里既有正文行、也有公式行，模型照着整段译，回译文时把公式行也带了回来——v0.4.6 只收口了
**独立公式**（`$$…$$`）和**头尾回显的版面文字**，行内公式（`$…$`）和夹在正文中间的公式回显
没有去掉。

更麻烦的是，这种段的正文部分常常只有一行：`Thereby, W_r^(l) are block-diagonal matrices:`
（下一行是公式 `diag(…)`），`For the Lou Seal question, an observed path can be written`
（下面是路径公式）。正文块的 `lineCount` 是 1，渲染层按 R7/F8 的规则把它当「一行块」——
译文横排不折行，宽度放不下就收字号，收到原文字号的 0.5 倍还放不下就右缘截断 +「展开」。
公式回显一进来，这一行就变成了：

| 块 | 修前译文（含回显） | 修前字号 / 状态 |
| --- | --- | --- |
| R-GCN `3-2-0` | `因此，$W^{(l)}_r$ 是块对角矩阵：$\operatorname{diag}(Q^{(l)}_{1r}, \ldots, Q^{(l)}_{Br})$，其中 $Q^{(l)}_{br} \in \mathbb{R}^{…}$` | 6.57px、`truncated-x`、横向渐隐遮罩 |
| Grounding `8-9-0` | `对于 Lou Seal 问题，一条观测路径可以写作 LOU SEAL $\xrightarrow{\text{MASCOT\_OF}}$ SAN FRANCISCO GIANTS $\xrightarrow{…}$ 2014 WORLD SERIES。` | 5.19px、`truncated-x`、横向渐隐遮罩 |

第 5 条的截图红框正是这一行：公式回显被压成 6px、右缘切掉，看着就是「块对角矩阵那行被截」。
第 6 条的截图红框是同一件事的另一个样本：5.4 标题下的路径行被压成 5px，再被
`.translate-block.truncated.truncated-x` 的 `mask-image: linear-gradient(to right, #000 82%,
transparent 100%)` 从 82% 处淡到透明——低对比、渐渐消失。

### 第 5 条的另一半：相邻遮白盖住公式行

公式行原样留着，但它的上标 / 下标会比行框高出 / 低出几磅。正文块的遮白按行框加 1.8pt 内边距，
上一块的遮白底边会盖到下面公式行的上标，下一块的遮白顶边会盖到公式行的下标——公式行本身没被
遮，露出来的却是被切掉一截的样子。R-GCN 第 3 页的 `diag(…)` 行正好卡在 `因此…` 块和
`基函数分解 (3)…` 块之间，两边都盖到了它。

### 第 6 条的「渐渐消失」

`TranslatedPageLayer.vue` 里 `.translate-block.truncated` 用纵向渐隐、`.truncated.truncated-x`
用横向渐隐。渐隐本身是 R6-B/D5 的「弱化截断提示」，但对 5–6px 的蚂蚁字来说，渐隐直接把文字
淡到看不清，截图里就是「低对比渐隐」。

## 3. 改动文件

| 文件 | 改了什么 |
| --- | --- |
| `src/reader/translateLayout.ts` | `linearize(tex, pad)` 增加不补宽的调用；新增 `stripInlineEchoes`：按「字母数字记号」把一行块译文里回显的公式行整段抠掉（整条对不上时再认单条行内公式是不是公式行的一截），收口 `tidyEchoRemains`；只对 `lineCount === 1 && from === 0 && to === 1` 的块生效（多行块、跨公式切出来的半截块不动）；新增页级 `formulaBoxes`：紧挨着原样留着的公式行的正文块，遮白不盖公式行的上下沿，块顶落到公式下沿之下 |
| `src/components/reader/TranslatedPageLayer.vue` | 去掉 `.translate-block.truncated` / `.truncated.truncated-x` 的渐隐遮罩；一行块加 `text-overflow: ellipsis`；截断块的「⋯」常驻（opacity 0.55），不靠渐隐暗示还有下文 |
| `src/components/reader/__tests__/translateLayoutCss.test.ts` | 钉住「没有 mask-image、单行省略号、截断块 ⋯ 常驻」 |
| `src/reader/__tests__/translateLayout.test.ts` | 新增：一行块行内公式回显去掉、路径公式（词在正文 + 箭头在公式）整段回显去掉、多行块的行内公式照旧留着 |

## 4. 逐条取证（Tauri / WebKit 真窗口）

环境：Tauri dev 窗口（1280×800，identifier `com.netboss.paper-reader.v047fix`，真实库只读副本、
Key 清空，模型指向本机假上游 `127.0.0.1:24650`）；页面由 devDrive 驱动，读数在真实 WebView 里
`evaluate` 读出，截图用 `screencapture -l<窗口 id>` 按窗口整窗截取。译文栏拉到 525px 宽（拖动
分割条），两栏都看得见。修前 / 修后各拍一轮，同一位置、同一滚动点。

### 第 5 条：R-GCN 第 3 页公式 (4) 下方

| 要求 | 修前 | 修后 |
| --- | --- | --- |
| 块对角矩阵那行完整显示 | `因此，W 是块对角矩阵：` 6.57px，`diag(…)` 公式行被压成蚂蚁字、右缘切掉、上标被遮白盖住 | `因此，W 是块对角矩阵：` 9.41px（`3-2-0`，scroll 280×16 / client 280×15，无截断）；`diag(Q_1r^(l), …, Q_Br^(l)) with Q_br^(l) ∈ R^(…)` 原样留着、完整 |
| 不再截断 / 渐隐 | `truncated truncated-x` + 横向渐隐遮罩 | 无 `truncated`、无 `mask-image` |
| 截图 | `assets/v047fix/rgcn-eq4-before.png`、`assets/v047fix/rgcn-p3-before.png` | `assets/v047fix/rgcn-eq4-after.png`、`assets/v047fix/rgcn-p3-after.png` |

### 第 6 条：Grounding 第 8 页 5.4 标题下

| 要求 | 修前 | 修后 |
| --- | --- | --- |
| 5.4 标题下小字正常显示 | `对于 Lou Seal 问题，一条观测路径可以写作 LOU SEAL …` 5.19px、低对比渐隐 | `对于 Lou Seal 问题，一条观测路径可以写作。` 11.69px（`8-9-0`，scroll 275×20 / client 275×20，无截断）；下面路径公式行（原样留着）完整 |
| 不要渐隐效果 | `truncated truncated-x` + 横向渐隐遮罩 | 无 `truncated`、无 `mask-image`，文字全对比 |
| 截图 | `assets/v047fix/grounding-54-before.png`、`assets/v047fix/grounding-p8-before.png` | `assets/v047fix/grounding-54-after.png`、`assets/v047fix/grounding-p8-after.png` |

### 回归：标题 / 作者 / 脚注 / 公式 3、5

- R-GCN 第 1 页标题块 `1-0-0`：`用图卷积网络建模关系数据`；作者名 `Michael Schlichtkrull∗`、
  `Thomas N. Kipf∗` 各自成块、各在自己的行上（截图 `assets/v047fix/rgcn-title-after.png`）。
- 第 2 页脚注 1 / 2 的编号仍按上标排（`sups=["1"]` / `["2"]`），正文照译
  （截图 `assets/v047fix/rgcn-footnotes-after.png`）。
- 第 2 页公式 (3) 下方 `2-19-0`：`即表示为基变换` + 行内公式
  `V^{(l)}_b \in \mathbb{R}^{d^{(l+1)\times d^{(l)}}}`；译文块里没有独立公式
  （截图 `assets/v047fix/rgcn-eq3-after.png`）。
- 第 3 页公式 (5) 下方 `3-11-0` 仍以 `其中` 开头，`Y`、`h(L)ik`、`k`、`tik` 按行内公式交给
  KaTeX；公式 (5) 原样留着（截图 `assets/v047fix/rgcn-p3-after.png` 右栏）。
- 第 2 页整页、第 3 页整页的译文块没有 `truncated` / `mask-image`
  （读数见 `assets/v047fix/rgcn-after-readings.json`）。

## 5. 门禁

- `pnpm lint`：0 errors。
- `pnpm typecheck`：通过。
- `npx vitest run`：99 个文件过 / 14 跳（跳的是无 `OVERFLOW_OUT_DIR` 的取证用例）；1702 条过 /
  31 跳。
- `pnpm verify` 退出码 0：`format:check`、`lint`、`typecheck`、`vitest`、sidecar 43 条、
  `cargo clippy --all-targets -- -D warnings` 全过。

## 6. 取舍与如实报

- **只动「一行块 + 整段译文」**：`lineCount === 1 && from === 0 && to === 1` 才做行内公式回显
  去除。多行块（定理 / 命题里公式是句子的一部分）照旧留着行内公式；跨公式切出来的半截块
  （`from`/`to` 不是 0–1）也不动——半截译文里认不出公式行的边界，硬抠会剩下
  `() = ∈(,) (,,` 这种残骸。
- **整条公式行优先，单条公式兜底**：先按字母数字记号找整条公式行的回显（词在正文、箭头在公式
  也能对上）；整条对不上（`with` 译成「其中」）再认单条行内公式是不是公式行的一截，且要求
  从公式行开头起 / 到公式行结尾止 / 占公式行一半以上，避免把正文里顺带的 `$V_b$`、`$h(L)ik$`
  误删。
- **渐隐去掉后靠省略号 + 常驻「⋯」提示**：真截断的块仍然是硬裁，但文字全对比，右缘有省略号，
  右下角「⋯」常驻（opacity 0.55），悬停 / 聚焦变 1。没有再加别的遮罩或透明度。
- **第 5 条的遮白收口是页级的**：按 `bodyLines` 里 `displayMath` / `isEquationLine` 认出公式行，
  紧挨着（上下 2–4pt 内）的正文块才收遮白，不碰别处的块。

## 7. 清理

- 取证用的隔离数据目录 `~/Library/Application Support/com.netboss.paper-reader.v047fix/`
  （真实库只读复制、Key 清空、聊天 / 备注 / 知识图谱清空）已挪到
  `/tmp/v047fix-appdata-removed/`；真实用户库未动。
- 临时挂在 `index.html` 的 devDrive 钩子、`devDrive.ts` 的 `no-cors` 改动、
  `src-tauri/tauri.v047fix.conf.json` 都已还原 / 删除；Vite、Tauri dev、联调桥、假上游、
  devDrive 服务都已停。
