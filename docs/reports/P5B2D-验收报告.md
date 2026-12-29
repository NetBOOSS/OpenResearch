# P5B2D 验收报告：五期 B2 D 线（备注来源标签+搜索 / 中文书签名 / 并排长跳页修复）

- 日期：2026-12-29（2026-12-30 追加 D2b、rebase）　开发：claude worker（五期第 2 批 D 线，工位 flatback）
- 分支：`feature/p5-b2-notes`——**已 rebase 到 main `05ac09e`**（E 底座；协调方通知 msg_02fd5462d25c），
  2026-12-30 00:20–00:24 完成，未推送。原基点 `c78ffb0` = v0.4.0；rebase 前的历史留在本地分支
  `backup/p5b2d-pre-rebase`（`fda6905`），PM 合并后删。冲突与解法见第四节。
- 代码提交（rebase 后的哈希；括号里是 rebase 前的）：
  - `20c6819`（`914cd9a`）`feat(notes): record which side a note was added on, with search and filter (P5B2/D1)`
  - `e67b014`（`f207f18`）`feat(reader): Chinese names for PDF bookmarks from the translated outline (P5B2/D2)`
  - `830ed6b`（`6bdece1`）修复并排长跳页弹回（回声判定加值判据）——方案 A 裁定随本批提交
  - `cc5a2d9`（`f1db842`）`feat(reader): Chinese-first bookmark rows in the side-by-side floating panel (P5B2/D2b)`
    ——验收口径核对后追加的小改（见第二节末「追加 D2b」）
  - `40852e6` `test(reader): cover Chinese-first bookmark rows in the floating outline (P5B2/D2b)`
    ——rebase 后补的阅读器层用例（并排浮层要 A3 在 main 上才可达；原计划请 PM 合并时放进去）
- 文档提交：`d59319e`（`3b04f36`，报告、证据合订本、10 张截图）+ `9f47572`（`fda6905`，D2b 小节、
  缺口记录、门禁偶发红灯记录）+ 本次（rebase 记录与哈希更新）
- 代码提交逐枚串「`pnpm verify` + `cargo test`」（pipefail、`&&` 接提交）；rebase 之后每一枚带冲突的
  提交做了对应抽查、整树跑了全量门禁；读数见第五节。
- 门禁偶发：追加文档提交的第一遍门禁撞到 `agent::pi::tests::process_death_ends_the_turn_right_away` 跑满
  60 秒（`agent/`、`sidecar/` 本批没动）；之后 rebase 前的树又跑了 30 遍、rebase 后的树也跑了全量门禁，
  以及 22000 遍进程内连跑，都没再出现，根因未定，见第六节。
- 任务：D1 备注来源标签 + 搜索 + 筛选（owner 反馈 4）；D2 中文书签名（owner 反馈 5 后半）；
  D2 验收口径核对后追加 D2b：并排浮层里中文为主（幕僚长转主理人：并排时译文侧看中文，
  点击可跳页）；另：D2 真窗口取证时撞到 main 上既有的并排长跳页弹回缺陷，已定位、修复并验绿，
  协调方裁定（msg_96f694384742）方案 A：随本批 D 分支提交。
- 接口约定：协调方（msg_2b8cd5b40273）要求把书签中文名匹配抽成纯函数
  `src/reader/outlineZh.ts` 的 `matchTitleZh` 供第 3 批 E 线复用；已按约定导出并把确切签名
  回给协调方（msg_9d4c211bc8cc），E 线按 `outlineTitleZh` 接线。
- **总结论：D1、D2 验收点全部通过；长跳页修复真窗口验到「修前 3 / 21、修后 13 / 21」；
  分支已 rebase 到 main `05ac09e`，rebase 后整树全量门禁全绿；
  D2b（浮层里中文为主）代码、单测、门禁与 jsdom 验证都过，只差一张真窗口截图——
  owner 屏幕锁定拍不了，协调方裁定（msg_cba391e04e45）先交、截图随发版前的真窗口补拍轮补（见第六节）。**
  证据：`docs/reports/assets/p5b2d-*`（10 张 WebKit 真窗口截图 + 证据合订本 `p5b2d-evidence.txt`）。

---

## 〇、环境与测法

- **门禁**：`pnpm verify`（prettier / eslint / vue-tsc / vitest / sidecar / clippy）+
  `cargo test`，提交前在同一命令里用 `&&`（pipefail）与 `git commit` 串联，输出落日志
  （`/tmp/p5b2d/gate-*.log`，读数见第五节）。
- **WebKit 真窗口**：`pnpm tauri dev`（debug 版，macOS 27.3），`screencapture -x -o -l <winid>`
  按窗口号截图；窗口摆在外接屏右缘只露一条（x=4066, y=60, 1280×800, alwaysOnTop，不打扰 owner）；
  驱动走页内代理（轮询本机 hub 127.0.0.1:19927）+ 脚本文件，开发端口 1427（避开 1420）。
- **隔离数据目录**：临时改 `tauri.conf.json` 的 identifier 为 `com.netboss.paper-reader.p5b2d`
  （窗口/端口改动同样只在临时 worktree 或测完即还原的 flatback 工作区）：
  - `library.db` 是 owner 库经 SQLite 备份接口做的一致副本，**建完立刻删光 `model_providers`
    行并 VACUUM**，只留一条指向本机假上游的假配置（`http://127.0.0.1:24673/v1`，假 key，
    模型名 `fake-p5b2d`）；`brain.auto_extract=off`、`brain.zh_backfill=off`；5 篇 PDF 复制进
    隔离库。脚本不读不打印任何 Key；owner 真实库全程只读，mtime 未变。隔离目录用完已删。
  - **假上游**（本机 24673，OpenAI 兼容）：书签标题名单请求回 `{"o":{"编号": 译名}}`（34 个
    已知标题手写译名，其余回「（待译）…」）；**零真实模型调用、零 token**。
- **合并预演**：并排态的真窗口证据取自临时 worktree（已删、不进任何分支）：
  `main 0c09731`（含 A 线 A3 书签浮层 `92f8639`）+ D1 + D2 的合并预演。
  原因：并排时书签栏成浮层是 A3 的改动，不在 D 线当时的基点 c78ffb0 上；D 分支单跑时书签栏只有
  常驻形态。D 分支单独的真窗口对照用于长跳页修复（见第三节）。预演冲突与解法见第四节。
- **rebase**：2026-12-30 收工时按协调方通知把分支 rebase 到 main `05ac09e`（E 底座，含 A3 与 E1–E5）。
  rebase 之后的分支本身就带并排浮层，阅读器层的浮层用例已补进分支（`40852e6`）；
  rebase 后的整树只有 jsdom（vitest 全量）与 Rust 测试，没有真窗口验证（锁屏）。

---

## 一、D1：备注来源标签 + 搜索 + 筛选（`20c6819`）

### 做了什么

- **迁移 0020**（`src-tauri/src/db/migrations/0020_p5b2_note_side.sql`）：
  `ALTER TABLE notes ADD COLUMN side TEXT NOT NULL DEFAULT 'original' CHECK (side IN ('original','translated'))`。
  存量备注一律按原文（默认值回填）；CHECK 兜住两档之外的值。
- **Rust**（`note.rs`）：`NoteRecord.side`、`NoteInput.side`（缺省 `original`；非法值返回
  「不支持的备注来源：…」）；`create` 落库、`COLUMNS` / `row_to_record` 同步；
  IPC 契约（serde 缺 `side` 字段按原文）有单测。`bridge/tools.rs` 只加了 `side: None` 一行
  （助手写的位置备注保持原文，纯编译所需）。
- **前端**：`api/annotations.ts` 加 `NoteSide`、`NoteRecord.side`、`NoteInput.side?`；
  `annotationStore.createTextNote` 入参加 `side?`。
  `PdfReader.vue` 三行：原文侧 `onTextDraftSave` 传 `side: "original"`；译文侧
  `onTranslatedDraftSave` **只加 `side: "translated"` 一个实参**（锚定逻辑一行未动）；
  草稿图钉的 `draftNote` 加 `side: "original"`。
- **`NotesPanel.vue`**：
  - 徽标旁来源小标签：原文描边、译文实底（主题 accent）；`data-testid="note-side-original|translated"`，
    条目上有 `data-side`；未知/缺失的 side 显示并筛为原文（老缓存安全）。
  - 搜索框（`notes-search`）：对正文与引文做大小写不敏感的包含过滤（备注全在内存）；
    筛选时显示「匹配 N 条 · 共 M 条」；无命中显示「没有匹配的备注。」（`notes-no-match`）。
  - 来源筛选分段：全部 / 原文 / 译文（`notes-side-all|original|translated`）。
  - **默认排序仍是按页码**（不变）；「来源」「排序」两行控件各带一个 mono 说明标签，
    分段按钮沿用全局 `.seg` 圆角样式（入口可见性）。
- 提醒：原文侧 `onTextDraftSave` 的 `createTextNote`（任务书行号 1132、D2 改动后现 1151 行）
  传 `side: "original"`；译文侧 `onTranslatedDraftSave` 的 `createTextNote`（任务书 1982、
  现 2002 行）只加 `side: "translated"` 一个实参。

### 单测与变异

- `note.rs` 3 条：`note_side_is_stored_and_defaults_to_original`、
  `note_side_rejects_values_outside_the_two`、`note_input_deserializes_with_and_without_side`。
- `migrations.rs` 1 条：`upgrading_a_v19_database_marks_existing_notes_as_original`
  （0019 库带位置/文字锚备注升级 → 均为 original；CHECK 拒非法值；重放不多记）。
- `NotesPanel.test.ts` +5 条（标签 / 存量与未知值按原文 / 搜索命中·引文·无命中·清空 /
  筛选叠加搜索 / 默认按页码 + 排序入口可见 + 按时间）。
- `PdfReader.test.ts`：原文侧文字备注断言 `side: "original"`（严格相等）；
  译文侧两处断言 `side: "translated"`。
- 变异检查 8 条（译文侧 side 改 original、原文侧不传、搜索区分大小写、不查引文、筛选不生效、
  来源一律当原文、默认排序改按时间、计数不随筛选变）**全部被测试咬住**。

### 真窗口读数（第 9 篇，隔离库）

- 隔离库 `notes` 回读：
  `10|1|position|original|P5B2D 原文侧备注：这里是原文上加的。`
  `11|1|text|translated|P5B2D 译文侧备注：在译文上加的。|301|818`
  （原文侧为放置模式位置备注；译文侧为译文栏选中文字后右键「添加备注」；锚仍是原文口径。）
- 备注面板 4 条：两条新的分别带「原文」「译文」标签；库副本里原有的 2 条（存量）均为「原文」。
- 搜索「译文侧」→ 1 条（`annotation-item-11`），「匹配 1 条 · 共 4 条」。
- 搜索「绝无此词 P5B2D」→ 0 条，显示「没有匹配的备注。」，「匹配 0 条 · 共 4 条」（不是空状态）。
- 清空搜索 → 4 条全回；点「按时间」→ 11(22:29) → 10(22:27) → 9 → 8（降序）；排序入口可见、
  `aria-pressed=true`。

### 截图

- `p5b2d-notes-sides.png`：备注面板，原文/译文侧标签可辨
- `p5b2d-search-hit.png`：搜索命中（「译文侧」→ 1 条）
- `p5b2d-search-miss.png`：搜索无命中（「没有匹配的备注。」）
- `p5b2d-time-sort.png`：按时间排序 + 「来源」「排序」两行控件

---

## 二、D2：中文书签名（`e67b014`）

### 做了什么

**A. 零成本匹配（纯函数，`src/reader/outlineZh.ts`）**

- `stripOutlineNumber`：去行首编号（`3.2`、`A.4.1`、`A` 这类后跟空白的编号；不认罗马数字；
  `5G Networks`、`L1 versus L2` 不误伤）；书签与段原文走同一个函数。
- `segmentsOnPage(pageText, segments)`：段原文（空白压一）与本页某个段落**整段相等**才算在这一页上。
- `matchTitleZh(title, pageSegments)`：去编号后不分大小写逐字相等 → 那一段经
  `cleanTranslatedText` 清洗、空白压一的译文；段原文 ≤ 90 字（`TITLE_SEGMENT_MAX_CHARS`）；
  `status` 给了必须 `done`；同文多条取第一条有译文的；配不上返回 null。
- `outlineTitleZh(title, page, segments, pageTextOf)`：上面两个连起来的便捷函数（E 线按它接线）。
- 表驱动单测 45 条（`src/reader/__tests__/outlineZh.test.ts`），含 90/91 字边界（写死数字）、
  未译完状态、markdown 清洗、折行、全角空格等。
- owner 库只读复核：92 条书签零成本配到 65 条（paper 8: 36/38、paper 9: 29/34、paper 2: 0/20
  无译文；另两篇无书签），与调研读数逐篇一致。

**B. 批量译名兜底（`src-tauri/src/outline_zh.rs` + 迁移 0021）**

- 迁移 0021（`0021_p5b2_outline_zh.sql`）：`outline_zh(title_hash PRIMARY KEY, title, zh, created_at)`；
  按规范化标题（空白压一）的 SHA-256 存，**跨文献共用**、先落库为准（`INSERT OR IGNORE`）。
- `translate_titles`：规范化去重、纯中文/空标题不送、缓存命中的不再送模型、缺的按
  `BATCH_TITLES = 60` 分批一次调用（编号名单进去、`{"o":{"编号":"译名"}}` 出来，照
  `brain/zh.rs` 的套路；容忍围栏与前后解释）、非空结果落库、按调用方原标题回表；
  出错整批不落半截。
- 命令 `translate_outline_titles`（薄壳 + `run_translate_outline_titles` 本体）：
  `api/outline.ts` 封装；`lib.rs` 登记；`examples/m5_ui_bridge.rs` 分发补上。
- 单测 11 条（MockServer 假服务）、迁移用例 1 条。

**C. 前端接线（`PdfReader.vue` + `OutlineNode.vue`；未动 `<aside class="outline-panel">` 的 v-if/class/定位）**

- 打开书签栏（`toggleOutline`）时 `ensureOutlineZh()`：`await fullTextOf()`（页文本判同页）→
  `await openTranslation(paperId)`（**只读**译文缓存，不发起翻译）→ 对还没有中文名的标题
  一次 `translateOutlineTitles([...missing])`。**一篇一趟**（每篇只请求一次）；批量失败
  （没配模型等）→ 书签只显示英文、清掉已请求记号，下次开书签栏重试；兜底也没译出的标题
  本趟不重复问。
- `outlineZhNames` computed：零成本匹配（按页缓存筛选结果）优先，兜底表其次；
  `outlineZhRevision` 让页文本就绪后重算（缓存读失败路径靠它）。
- `OutlineNode.vue`：每行英文（`outline-title`）+ 中文（`outline-title-zh`）两行，
  按钮 `data-has-zh`，悬停 `title` 含双语；`zhOf` 可选 prop 递归透传。
- `fakeBackend.ts`（溢出护栏）补 `translate_outline_titles` handler。
- `PdfReader.test.ts` +9 条：零成本+兜底一次+跳页+一篇一趟、全零成本不调批量、无译文整篇走批量、
  必须同一页、兜底没译出不重复问、批量失败只显英文且重开重试、慢抽取时等抽完再配不提前问兜底、
  缓存读失败但之前读过照样配、重复标题只问一次+解析不出页码的书签走兜底。

**D. 变异检查**

- 前端 17 条全部咬住：首轮 14 条里 10 咬住、4 条存活（不按页筛段 / 一篇一趟的守卫 /
  90 字常量 / 未译完状态），逐条补用例后全部咬住；另 3 条时序变异（不等 fullTextOf / 不读缓存 /
  不通知重算）也咬住。
- Rust 10 条最终全部有效咬住：首轮 `INSERT OR IGNORE → REPLACE` 存活（走缓存的路径到不了落库层）
  → 补 `store_never_overwrites_an_existing_row` 直接压落库层后咬住；「不查缓存」首轮变异本身
  编译失败（无效红），换成能编译的变异后 2 条失败咬住。

### 真窗口读数（合并预演窗口：main `0c09731` + D1 + D2；第 9 篇，21 页，34 条书签）

- 首次开书签栏（缓存空）：开栏中文 0 条 → 零成本先到 **29 条** → 兜底一次批量后 **34/34 条**。
- 假上游日志：app 请求 **1 次**、正好是那 5 个配不上的标题（`Evidence Context Construction Details`、
  `Details of Validation and Score Generation`、`Additional analyses`、`The Confidence Parameter`、
  `Sensitivity to and`）。日志里另一条 3 条标题的是手工探针请求，不是 app。
- 跨会话缓存：手动删掉 `outline_zh` 里 1 行并重载页面 → 33 条直接由缓存给出，只向假上游问了
  1 条（`Sensitivity to and` → 敏感性分析）→ 34/34；隔离库 `outline_zh` 回读 5 行。
- 不并排（常驻）：点「Experiments / 4.2 实验」→ 1 / 21 → **7 / 21**，书签栏照旧在，34 条中文行。
- 并排浮层（A3 的浮层 + D2 的中文名）：开并排后点「书签」→ `is-floating`、`position: absolute`、
  面板 220×688 盖在原文栏左缘；译文栏宽度开浮层前后都是 **333px**（没被挤）；双语行 34 条。
- 并排短跳：浮层里点「Related Work / 2 相关工作」→ 原文栏 2 / 21、译文栏顶第 2 页，浮层收起。
- 并排长跳（修后）：浮层里点「Appendix / A 附录」→ 原文栏 **13 / 21**、译文栏顶第 **13** 页，
  浮层收起、译文栏宽 333 不变。

### 截图

- `p5b2d-bookmarks-docked.png`：不并排常驻双语书签栏（34 行）
- `p5b2d-bookmarks-floating.png`：并排浮层双语书签栏（A3 浮层 + D2 中文名）
- `p5b2d-bookmark-jump-docked.png`：常驻模式点书签 → 工具条 7 / 21
- `p5b2d-bookmark-jump-short.png`：并排短跳 → 工具条 2 / 21
- `p5b2d-bookmark-jump-columns.png`：并排短跳后两栏都在第 2 页（原文 + 译文）
- `p5b2d-bookmark-jump-long.png`：并排长跳（修后）→ 工具条 13 / 21，两栏都在第 13 页

### 追加 D2b：并排浮层里中文为主（`cc5a2d9`）

验收口径核对后追加的小改（幕僚长转主理人：并排时「译文侧显示中文书签，点击可跳到对应页」）。

- **做了什么**：`OutlineNode` 加可选 prop `zhFirst`——为真时一行换主次：中文名在上、主字号，
  英文标题退为小字在下；按钮带 `is-zh-first` 类，样式据此互换主次（中文行用行的前景色，
  解析不出页码的灰行还是灰的）。没有中文名的行不换；prop 递归透传给子书签。
  `PdfReader` 传 `:zh-first="translatePaneOpen"`（与 A3 浮层的 `is-floating` 同一个信号）。
  **常驻书签栏不传它，照旧英文在上**；点击跳页、两栏联动、浮层定位都没动，`<aside>` 仍没碰。
- **单测**：`OutlineNode.test.ts` 5 条（常驻英文在上 / 浮层中文在上且带 `is-zh-first` /
  无中文名不换 / 子书签跟着换 / 点击与悬停提示不变）；`PdfReader.test.ts` +1 条常驻态回归
  （英文在前、不带主次互换的类）。变异 5 条（浮层不换位、无中文名也换、类不挂、
  子书签不透传、常驻也换）**全部咬住**（rebase 之前在 D 分支上跑的）。
- **阅读器层的浮层用例（rebase 后补，`40852e6`）**：`zhFirst` 的接线只有并排浮层（A3 合入后）才可达，
  D 分支原来单独跑时并排不渲染书签栏。分支 rebase 到 main `05ac09e` 之后这条路径可达，用例补进了
  `PdfReader.test.ts` 的 T4.3 describe：并排时点「书签」→ 浮层里中文行在前、按钮带 `is-zh-first`；
  收起译文回常驻 → 英文在前、类消失。接线变异 3 条（删 `:zh-first` / 恒真 / 恒假）在 rebase 后的
  分支上**全部咬住**（失败 1 / 2 / 1 条；此前在合并预演 worktree 上也是 1 / 2 / 1）。
- **真窗口截图：没有拍**——取证时 owner 的屏幕锁定（`CGSSessionScreenIsLocked=1`，
  `screencapture` 报 `could not create image`，锁屏下 WebKit 页面也不渲染）。
  协调方裁定（msg_cba391e04e45）方案 B：先交，这一张图随第 2 批发版前的真窗口补拍轮补拍
  （协调方记在批次台账）。补拍步骤见第六节。

---

## 三、并排长跳页弹回修复（`830ed6b`，方案 A 裁定随本批）

### 现场（D2 验收时撞到）

- 预演窗口（修前），并排浮层里点第 13 页「Appendix」：指示器先到 13 / 21，两栏滚动停在
  634 / 620 px（约第 2–3 页），约 0.4 秒后落定把页码算回 **3 / 21**。
- 对照（排除本批引入）：
  - 预演、不开书签浮层、直接调 `goToPage(13)`（与书签点的是同一个函数）：止步 9 / 21。
  - **D 分支（只有 D1/D2、无 A3、书签栏没开、D2 代码没被调用）**，页码输入框跳 13：同样
    13 / 21 → 3 / 21，滚动冻在 642 / 628。
  - 预渲染 42 页后再跳：到了 5212 px（第 13 页）后约 96ms 被程序拨回 3369 px，止步 9 / 21。
  - 结论：main 上既有缺陷，不是本批引入，也不是书签独有（页码输入、`goToPage` 同样中）。

### 根因

R6-B 的防回环（`PANE_ECHO_MS = 60`）只按时间窗判回声：并排同步的长平滑滚动里，引擎把随动侧
的滚动事件攒到下一帧甚至更晚才冒，隔开 60ms 以上很常见 → 迟到的回声被当成「读者滚了这一侧」
→ 反向 `syncPanes` 把正在平滑滚动的主侧拽回随动侧的滞后位置 → 主侧原生平滑滚动被打断。

### 修法

回声判定加第二条判据：该侧 `scrollTop` 仍等于上次程序赋给它的目标值（`paneEchoTarget`）；
时间窗保留（兜住目标被滚到头顶死的情况）。`PdfReader.vue` 同步段 +36/−10；
新增 jsdom 回归「迟到的回声不算读者滚动」。

### 验证

- jsdom：`PdfReader.test.ts` 117 条全绿（新回归 + 既有双向/按页对齐/收起态同步用例）。
- 真窗口（D 分支，页码输入 1→13）：修前 **3 / 21**；修后 **13 / 21**（原文滚动 5212、
  译文栏顶第 13 页，4 秒内稳定）。
- 真窗口（合并预演 + 修，浮层点第 13 页书签）：两栏到第 13 页（`p5b2d-bookmark-jump-long.png`）。
- 裁定：协调方 msg_96f694384742——方案 A，滚动修随 D 批提交；C 线已通知不做这条。
  注：滚动修的提交说明为中文、未按 conventional 格式（裁定保留原提交；rebase 后是 `830ed6b`）。

---

## 四、合并预演、rebase 与冲突

### 合并预演（2026-12-29，rebase 之前）

`git merge-tree --write-tree main feature/p5-b2-notes` 报两处内容冲突，其余自动合入
（做过两轮预演：第一轮 main = `0c09731` + D1/D2，用于真窗口取证；第二轮 main = `aeba471`
= v0.4.1 + 含 D2b 的分支，用于合并态 jsdom 验证。两轮冲突位置相同）：

1. `src/components/reader/PdfReader.vue`：同一个 `<OutlineNode>` 上 A3 把 `@navigate` 换成
   `onOutlineNavigate`、D2 加了 `:zh-of="outlineZhOf"`、D2b 加了 `:zh-first="translatePaneOpen"`
   → 三样都留（`:zh-of` + `:zh-first` + `@navigate="onOutlineNavigate"`）。`toggleOutline` 里
   D2 的 `ensureOutlineZh()` 自动合入、无冲突。
2. `src/components/reader/__tests__/PdfReader.test.ts`：T4.3 describe 里两边各加了用例
   （A3 两条浮层用例 + 改标题的「无书签：入口隐藏（并排译文开着时也一样）」；D2 九条 +
   D2b 一条常驻态回归）→ 两块都留（D 块在前、A3 块在后，标题用 A3 的）。

预演解完后：第一轮 `pnpm typecheck` 0 错、3 个测试文件 183 passed；第二轮 `pnpm typecheck`
0 错、4 个测试文件 190 passed（PdfReader 120、OutlineNode 5、outlineZh 45、NotesPanel 20）。
预演 worktree 都已删。写这一段时 PM 的指示是不自行 rebase；之后协调方通知（msg_02fd5462d25c）
收工时 rebase 到新 main，见下。

### rebase 到 main `05ac09e`（2026-12-30 00:20–00:24）

E 底座合进 main 之后，按协调方通知把分支 rebase 过去（`git rebase main`；先留本地分支
`backup/p5b2d-pre-rebase` = rebase 前的 `fda6905`）。新 main 比预演时多了 E1–E5，
`git merge-tree` 预查是三个文件冲突；实际 rebase 停了三步，其余三枚自动合入：

| 提交 | 冲突文件 | 解法 |
| --- | --- | --- |
| D1（`20c6819`） | `src-tauri/src/db/migrations.rs` | 两边都在注册表末尾和 tests 模块末尾追加：E 把 0020 / 0021 留给了 D 线、自己的是 0022。0020 插在 0022 前面，E 留的「reserved」注释改成只剩 0021；D1 的升级用例接在 E 的用例后面。 |
| D2（`e67b014`） | `migrations.rs`、`PdfReader.vue`、`PdfReader.test.ts` | 注册表并回一行注释（0020、0021、0022 依次），D2 的升级用例接在末尾；`<OutlineNode>` 留 `:zh-of` + `@navigate="onOutlineNavigate"`；T4.3 describe 里 D 块在前、A3 块在后（同预演）。 |
| D2b（`cc5a2d9`） | `PdfReader.vue` | `<OutlineNode>` 三样都留：`:zh-of` + `:zh-first` + `@navigate="onOutlineNavigate"`（同预演）。 |
| 滚动修（`830ed6b`）、两枚文档提交 | — | 自动合入。 |

rebase 时顺带改了 D1、D2 两条升级用例注释里的「升级到 0020 / 0021」——改成「升过 0020 / 0021」，
因为 rebase 之后升级的终点是最新一版（0022），不再是它们。逻辑没动。

没有遇到解不了的冲突；`onTranslatedDraftSave` 的 side 参数自动合入。每停一步解完就跑了对应检查，
rebase 后整树跑了全量门禁，读数见第五节。

---

## 五、门禁

rebase 之前的读数（哈希是 rebase 前的，对应关系见开头）：

- D1 提交（`914cd9a`）：`pnpm verify` exit 0——vitest 75 文件 1200 passed（8 skipped）、
  sidecar 42 passed、clippy 干净；`cargo test` 403 passed / 0 failed / 6 ignored。
- D2 提交（`f207f18`）：`pnpm verify` exit 0——vitest 76 文件 1254 passed（8 skipped）、
  sidecar 42 passed、clippy 干净；`cargo test` 415 passed / 0 failed / 6 ignored。
- `6bdece1`（滚动修）：提交前只改了 `PdfReader.vue` 与它的测试——全量 vitest 里除
  `version.test.ts` 1 条（当时工作区带着真窗口取证用的临时 identifier 改动，未提交）外全绿，
  `PdfReader.test.ts` 117 条绿；Rust 未改。含它的干净整树在文档提交 `3b04f36` 的门禁里全绿：
  `pnpm verify` exit 0（vitest 76 文件 1255 passed、sidecar 42、clippy 干净），
  `cargo test` 415 passed / 0 failed / 6 ignored。
- D2b 提交（`f1db842`）：`pnpm verify` exit 0——vitest 77 文件 1261 passed（8 skipped）、
  sidecar 42 passed、clippy 干净；`cargo test` 415 passed / 0 failed / 6 ignored。
- 追加的文档提交（rebase 前 `fda6905`）：同一命令串 `pnpm verify` + `cargo test`。第一遍**红灯**：
  `pnpm verify` 段 exit 0，`cargo test` 414 passed / 1 failed——
  `agent::pi::tests::process_death_ends_the_turn_right_away` 跑满 60 秒。按「偶发红灯先复现」处置
  （第六节）后判定为与本批改动无关的偶发；重跑全绿才提交，读数记在证据合订本第七节。

rebase 之后（2026-12-30）：

- rebase 停下的三步，每步解完就跑对应检查：D1 步（`migrations.rs` 冲突）
  `cargo test --lib db::migrations` 17 passed、vitest PdfReader + NotesPanel 138 passed；
  D2 步（三个文件冲突）`pnpm typecheck` 0 错、vitest PdfReader + outlineZh + NotesPanel 192 passed、
  `cargo test --lib db::migrations outline_zh` 29 passed；D2b 步（`PdfReader.vue` 冲突）
  `pnpm typecheck` 0 错、vitest PdfReader + OutlineNode 134 passed。滚动修与两枚文档提交自动合入、没有停。
- 补阅读器层用例的提交（`40852e6`，这棵树 = main `05ac09e` + 本批）：`pnpm verify` exit 0——
  vitest 82 文件 1396 passed（8 skipped）、sidecar 42 passed、clippy 干净；`cargo test`
  426 passed / 0 failed / 6 ignored（`gate-rebase-test.log`，带采样器，没抓到卡住的桩）。
- 本次文档提交（rebase 记录与哈希更新）：同一命令串再跑一遍，与提交 `&&` 串联；不过就没有这枚提交。

---

## 六、已知边界与遗留

- **【已知缺口】并排浮层「中文为主」的真窗口截图没有拍，待 owner 解锁后补拍。**
  取证时（2026-12-29 23:29 复测）owner 的屏幕处于锁定：`CGSSessionScreenIsLocked=1`、
  `screencapture` 对任意区域都报 `could not create image`，锁屏下 WebKit 页面也不渲染。
  协调方裁定（msg_cba391e04e45）方案 B：先交，这张图记在批次台账、随第 2 批发版前的
  真窗口补拍轮一起补（到时下发一条补拍指令，就一张图）。
  **补拍步骤**（工具都在 `/tmp/p5b2d`，见第七节记账）：
  1. 临时 worktree：`git worktree add --detach <目录> feature/p5-b2-notes`（分支已 rebase 到 main
     `05ac09e`，并排浮层在分支上可达；PM 合并后也可以直接用 main）；
     `python3 -I patch_preview.py <目录> 1427 <外接屏右缘−6> 19927`
     （先 `mkdir -p <目录>/public`）——隔离 identifier、端口、窗口摆位、页内代理。
  2. 隔离数据目录：`python3 -I prepare_isolated.py "<owner 数据目录>" "<隔离目录>" 24673`；
     起 `fake_upstream.py 24673` 与 `hub.mjs`（后台）。
  3. `pnpm tauri dev`（`CARGO_TARGET_DIR` 指向本工作区的 `src-tauri/target`）；窗口出来后把
     键盘焦点还给 owner 原来的前台应用。
  4. `run.mjs steps/01-open-paper9.js` → `steps/04-outline-floating-open.js`（开并排 + 浮层）
     → 等中文行到 34 条 → 读浮层里第一行是不是中文（按钮 `is-zh-first`、span 顺序）
     → `screencapture -x -o -l <winid>` → 裁浮层区域（上次的裁剪框 x=245 y=64 w=370 h=710，
     放大 1.25）→ 存 `docs/reports/assets/p5b2d-bookmarks-floating-zh-first.png`。
  5. 收尾：按 PID 停进程、删 worktree 与隔离目录、再跑一次 prune。
- **【顺带发现 · 不在本批】门禁偶发红灯：`agent::pi::tests::process_death_ends_the_turn_right_away`**
  （追加文档提交的第一遍门禁，2026-12-29 23:37，日志 `gate-docs-d2b-pass1.log`）。
  - **能确定的**：这条用例跑满 60 秒后 FAILED。
  - **按代码推的**（panic 文案被 `paper/metadata.rs` 里 `catch_panics` 临时装的空 hook 吞了，日志里读不到
    断言位置）：60 秒这个时长对应首事件看门狗到点——轮次循环整整 60 秒没处理到桩的半句输出、也没处理到
    进程退出通知（`Ending::Stalled(false)` → Timeout 类），接着第一条断言（应为 Sidecar 类）失败。
  - **做过的，都没复现**：该用例单跑 0.03 秒通过；同一棵树连跑 28 遍 `cargo test --lib`（4 遍单跑，负载
    10.3–13.9；12 轮两两并发 24 遍）全绿，连同红灯那遍和之后 2 遍全量门禁，rebase 前的树共 31 遍、红 1 遍；
    同场景进程内连跑 22000 遍（临时探针、未提交：看门狗缩到 2 秒、桩文件只写一次）0 失败、单遍最慢
    241ms；读 `run()` 的 select 循环与监督器的退出通知，没找到会丢事件 / 丢通知的路径。
  - **排除掉的**：统一日志里那一分钟 Gatekeeper 对 29 次新文件 exec 的扫描都在 17–500ms 内返回
    （近 3 小时 2527 次里最慢 1.28 秒），不是「扫描卡住 exec」。
  - **结论**：没复现、根因未定。`agent/`、`sidecar/` 本批一行没动，按与本批改动无关的偶发处理，
    留给 PM 派人查。
  - **再遇到时先别清现场**：重跑门禁前起采样器 `python3 -I /tmp/p5b2d/stall-sampler.py &`——Dying 桩活过
    8 秒就对它、它的子进程和测试进程抓 `ps` / `lsof` / `sample` 调用栈（脚本原文在证据合订本
    末尾，已用假桩自测过）。
  - **两点供查的人参考**：① 桩报 ready 之后还会跑一次 `$(printf … | sed …)` 取 id，Dying 桩取到的 id
    没用到就退出了——删掉能少一次 fork + exec，是不是病灶没有证据；② 这台 macOS（27.3）上新写 / 新编
    出来的可执行文件首次 exec 都要过一遍 Gatekeeper 扫描（近 3 小时 2527 次，14ms–1.28 秒一次，构建脚本、
    过程宏 dylib、测试二进制都算），会摊进每次构建和测试的耗时。
- **真实模型译名质量没验**：批量译名在真窗口里走的是本机假上游（零 token）；协议解析与缓存
  由 Rust 单测（MockServer）覆盖。真实模型对书签标题的译名质量留给真机试用。
- **书签中文名的兜底只到「整篇一次批量调用」**：模型回空串的标题不落库、本趟不重复问，
  下次打开书签栏会再试（每趟至多一次调用）。
- **译文侧备注的锚**：仍是原文口径（页码 + 文字偏移 + 引文），不改译文块位置。
- **并排态的真窗口证据来自合并预演**（当时的 main `0c09731` + D1/D2，不含 E 底座）：rebase 后的分支
  自带并排浮层，但只有 jsdom 验证（`40852e6` 那棵树的全量 vitest）；rebase 后的整树没有真窗口验证。
- **滚动修的提交说明格式**（rebase 后 `830ed6b`）：中文、无 conventional 前缀与尾注（裁定保留原提交）。
- 顺带发现（不在本批）：`/tmp/p5b2c` 与 `~/Library/Application Support/com.netboss.paper-reader.p5b2c`
  是 C 线的隔离目录，未碰。

---

## 七、收尾记账（资源复用规矩）

收工时（2026-12-30，D2b 与 rebase 之后）的状态：

- **进程与端口**：本工位没有起真窗口、假上游、hub（锁屏下拍不了，未启动）；`1427 / 19927 / 24673`
  无监听；没有本工位的 `paper_reader` 进程（2026-12-30 00:30 复核；机器上有 C 线工位的 `tauri dev`、
  vite、hub 与 `focus-guard`，不是本工位的，没动）。
- **分支**：`feature/p5-b2-notes` 是 rebase 后的；`backup/p5b2d-pre-rebase` 是 rebase 前的历史
  （本地、未推送，PM 合并后删）。没有留临时 worktree。
- **清掉的**：合并预演 worktree（`/tmp/p5b2d/preview`，含 `node_modules` 软链；不进任何分支）；
  隔离数据目录上一轮已删、本轮未建；`/tmp/p5b2d/shots/` 整窗原始截图（带 owner 的会话标题与
  目录名，入仓的是裁剪图）与几份用完的中间文件；构建快照 prune 一次（删 637 份旧快照，
  `src-tauri/target/debug/build` 只留各包最新一份）；查门禁偶发红灯时的过程产物——统一日志的原始导出
  （本机日志，摘完读数即删）、加压复现的 28 份全绿测试输出、采样器自测的现场文件。
- **留着的**（小脚本与读数，共约 1M，在 `/tmp/p5b2d`；`/tmp` 可能被系统清，读数已摘进
  `p5b2d-evidence.txt`）：补拍要用的 `hub.mjs` / `ev.mjs` / `run.mjs` / `steps/` /
  `fake_upstream.py` / `prepare_isolated.py` / `patch_preview.py` / `screens.swift` /
  `winlist.swift` / `imcrop.swift`（裁剪工具的源码，`/tmp/p3r7/imcrop` 可执行文件不在时用
  `swiftc` 重编）；门禁与检查用的 `gate.sh` / `timeout.py` / `mutate.py` / `prune-build-snaps.sh`；
  rebase 用的 `resolve-migrations.py` / `resolve-test-conflict.py` / `conflicts-report.py` /
  `floating-reader-test.ts` / `insert-merged-test.py`；
  读数 `step*.json` / `control*.json` / `trace-jump.json` / `coverage-owner-before.json` /
  `gate-*.log` / `mutations-*.log` / `fake-upstream.jsonl` / `pre-rebase-conflicts.txt` /
  `rebase-step-*.log` / `post-rebase-*.log`；
  查偶发红灯用的 `stall-sampler.py`（抓卡住现场，原文在证据合订本末尾）/ `gate-sampled.sh`
  （门禁带采样）/ `stall-stress.sh` / `repro-flaky.sh` / `ulog-scans.py`，读数 `repro-flaky.out` /
  `stall-stress.out` / `stall-sampler.log` / `flaky-pi-1.log` / `tmpprobe-soak.log` /
  `tmpprobe-soak-20k.log` / `ulog-scans.txt` / `gk-scans-3h-summary.txt`。
- **临时探针已还原**：查偶发红灯时在 `src-tauri/src/agent/pi.rs` 里临时加过一条连跑用例（没提交、没暂存），
  跑完 `git checkout` 还原；提交前 `git status` 里代码无改动。
- **Rust target**：`src-tauri/target` 是本工作区（flatback）的构建缓存，保留不删，只 prune 旧快照。
