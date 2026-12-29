# P5B1/B2 验收报告：科研大脑镜头、译名回填进度与陈述类引用噪声

基线 `c78ffb0`（v0.4.0），分支 `feature/p5-b1-brain`。本批按要求拆成三枚提交：B1 镜头、B2 译名回填、陈述类引用噪声白名单。白名单独立于 B2 提交，附抽取级与真实夹具逐条回归。

## 〇、交付摘要

| 项目 | 结果 | 提交 |
|---|---|---|
| B1 科研大脑球体 | 滚轮缩放 0.65–4 倍并以指针为锚；Shift+拖平移和夹取；聚焦转正面、移至画面中心并放大 1.8 倍；节点半径、辉光及命中范围随度数；缩放时自转按比例放慢；Esc 先退镜头 | `16a3114` |
| B2 补中文译名 | 进度条显示完成数和真实批次序号；同批连续两次零产出后将 `name_zh` 置为原名、继续完成队列；按数据库存储的 `name_norm` 写回 legacy 行 | `b2ff7b6` |
| 引用噪声白名单 | 新增编号的 Proposition / Theorem / Lemma / Definition 判定；抽取响应逐条回归、两份历史图谱夹具逐条差分；独立提交 | `73631a8` |

## 一、B1：镜头与节点大小

- 缩放边界从 `0.65–1.5` 扩为 `0.65–4`。指针锚定缩放、触控板小步 delta 按比例计算；横向滚动不被拦截。
- Shift+左拖平移，普通左拖仍转球；平移夹取保证球心最多越出画面边界 35%。重置恢复缩放 1、平移 0。手势提示为「拖动旋转 · 滚轮缩放 · Shift+拖动平移」。
- 聚焦目标角从 R2 的错误公式改为 `atan2(-x,z)`；聚焦过渡时同步旋转、平移、缩放到 1.8 倍。镜头不在原位时 Esc 先复位，再按一次关闭视图。
- 核心半径和辉光按 `1 + 0.3 × log2(1 + degree)` 放大，系数封顶 2.6；悬停 / 点亮再加 0.3。命中范围按节点半径变化，并取范围内最近节点，避免大节点吞掉邻近叶子。
- 自转每帧转角按 `AUTO_SPEED / zoom` 缩小，保证高倍镜头下的屏幕漂移速度不会随着倍率同比放大。
- `globe.test.ts` 走真实 DOM 监听路径，覆盖缩放边界与锚点、夹取、普通拖转球、重置、聚焦、涟漪、按度数的尺寸和命中、悬停停转、缩放后自转速度及宿主 Esc 分层。

### B1 WebKit 真窗口证据

隔离数据副本（抽取 5 篇、1531 条三元组，节点 1607、边 1446；自动抽取关闭、队列暂停）启动 Tauri dev。窗口 1280×800 停在主屏左缘，只露 6px、置顶且不抢焦点；页面保持可见，rAF 实测稳定约 60fps。窗口露出过少或整窗被挡时 WebKit 会节流，本轮每拍都留了帧率读数。

- 四倍局部可读：[`p5b1b-brain-07-zoom4.png`](assets/p5b1b-brain-07-zoom4.png)、[`p5b1b-brain-08-zoom4-local-2x.png`](assets/p5b1b-brain-08-zoom4-local-2x.png)。后一张是 2 倍原始帧局部裁片，不缩放；球体标签与节点细节可辨。
- 枢纽、叶子、平移前后：[`brain-02`](assets/p5b1b-brain-02-hub-hover.png)、[`brain-03`](assets/p5b1b-brain-03-zoom1.7-hub.png)、[`brain-04`](assets/p5b1b-brain-04-zoom1.7-leaf.png)、[`brain-05`](assets/p5b1b-brain-05-pan-before.png)、[`brain-06`](assets/p5b1b-brain-06-pan-after.png)。
- 聚焦居中及 Esc：[`brain-09`](assets/p5b1b-brain-09-detail-panel.png)、[`brain-10`](assets/p5b1b-brain-10-focused.png)、[`brain-11`](assets/p5b1b-brain-11-after-esc.png)。入库帧像素量测：球体区中心约 `(599.9,459.9)`，R-GCNs 核心盘质心 `(602.43,460.08)`，误差 `(2.56,0.21)` 像素。
- 4 倍下的卡片锚点前后不变：zoom `1.000→1.714`，卡片左上角同为 `(592,546)`；zoom `1.714→4.000`，同为 `(483,457)`。Shift 拖动 `(-110,-90)` 后，卡片锚点实测移动 `(-109,-89)`，与标题栏 pan 读数差 1px（舍入）。
- R-GCNs 度 77；运行时标题读数报告深度约 0.55、核心半径 7.2px（封顶系数 2.6）。4 倍 2 倍裁片的横向盘弦为 23px；上下方向受近处节点辉光遮挡，不能据此声称完整直径。公式对应的前景度 1 叶子半径为 4.65px、同深度叶子为 3.6px。帧与公式读数均列在 `p5b1b-brain-readings.txt`，量测限制如实记录。
- 聚焦后自转未停止：31 秒内 R-GCNs 屏幕横坐标从 340 到 378，漂移 38px（约 1.2px/s）；该点靠近球体旋转轴，摆幅较小。

完整逐拍标题读数和像素量测：[`p5b1b-brain-readings.txt`](assets/p5b1b-brain-readings.txt)。

### B1 回归点：涟漪、停转、恢复

真窗口搜索 `lstm` 点亮涟漪后，lit 数从 16 → 75 → 116 → 217，dim 为 1390；悬停后 theta 冻结于 1.1499，而 rAF 仍约 60fps。画布区 f10–f19 连续 9 对帧差均为 0 字节，f10–f19 逐帧 SHA-256 相同；移开卡片 f19→f20 差 292284 字节，f20→f21 为 0；随后旋转恢复，逐对差回到非零。入库保留 10 张关键帧：[`ripple-04`](assets/p5b1b-ripple-04.png)、[`ripple-05`](assets/p5b1b-ripple-05.png)、[`ripple-06`](assets/p5b1b-ripple-06.png)、[`ripple-07`](assets/p5b1b-ripple-07.png)、[`ripple-10`](assets/p5b1b-ripple-10.png)、[`ripple-19`](assets/p5b1b-ripple-19.png)、[`ripple-20`](assets/p5b1b-ripple-20.png)、[`ripple-21`](assets/p5b1b-ripple-21.png)、[`ripple-22`](assets/p5b1b-ripple-22.png)、[`ripple-24`](assets/p5b1b-ripple-24.png)。30 帧逐对差、全部画布区哈希、入库帧哈希与量法见 [`p5b1b-ripple-readings.txt`](assets/p5b1b-ripple-readings.txt)。

## 二、B2：译名进度及卡死名字

- 开始回填时将当时待译数保存为本轮 total，done 单独累计，暂停续跑及中途新增名字不会使比例倒退。
- `BackfillStatus` 返回 total、done、batch count 和已开始的批次序号。批次序号由后端每次开始翻一批时递增，不从 done / 40 推算：真窗口第一次取证暴露 38/94 时第二批已经在翻、旧 UI 却显示第 1 / 3 批；修正后重拍，38/94 显示第 2 / 3 批，75/94 显示第 3 / 3 批。
- 设置页新增第二条进度条、「译名 已完成 X / Y」与运行中批次读数；未开过一轮不显示，完成后保持 100%。
- 同一批连续两次零产出，第二次将这些实体的 `name_zh` 写为原名，清空卡死计数并继续队列；第一次零产出停下并告知读者再点一次重试。
- 真窗口首次取证发现 legacy 存量行的 `name_norm` 与当前 `normalize_entity` 结果不一致（如 `R-GCNs → rgcn`、`Meta-learning → metalearning方法`）。按重新计算的 norm 更新命中 0 行，即使模型返回译名也会被误判为无产出。回填名单现携带库中已存 norm，翻译写回和保留原名均按已存 norm 命中。

真窗口复测使用隔离库副本：80 个已有英文译名被清空，加上原有 14 个卡死名，共 94 个（3 批）。本地替身模拟前两批的部分空译名，并对最后 14 个卡死名连续两次回空串；**没有调用真实供应商，也没有产生供应商费用**。第二次取证的旧轮截图因批次序号错误作废，并按修正代码重拍。证据：[`zh-01-before`](assets/p5b1b-zh-01-before.png)、[`zh-02-start`](assets/p5b1b-zh-02-start.png)、[`zh-03-mid`](assets/p5b1b-zh-03-mid.png)、[`zh-04-mid-late`](assets/p5b1b-zh-04-mid-late.png)、[`zh-05-stuck`](assets/p5b1b-zh-05-stuck.png)、[`zh-06-done`](assets/p5b1b-zh-06-done.png)。截图裁在「科研大脑」设置区，不包含右侧供应商密钥区域。

界面序列：0/94 第 1 批 → 38/94 第 2 批 → 75/94 第 3 批 → 80/94 第 3 批 → 14 个卡死名零产出停下留话 → 再点一次 → 94/94，话为「译名已补齐；14 个名字没有通行译名，保留原文」。隔离副本直接查库：待译 0、14/14 `name_zh=name`、`done=total=94`、`kept=14`、停滞计数 0。每拍标题读数、替身批次清单及只读数据库读数见 [`p5b1b-zh-readings.txt`](assets/p5b1b-zh-readings.txt)。

## 三、独立提交：编号陈述类引用噪声

在原有 Table / Figure / Section / Equation 等编号引用噪声规则外，补入 Proposition、Theorem、Lemma、Definition 的单复数头词。编号尾巴可以带括号标题，例如 `Proposition 3 (Hard support collapse)`；无编号的 `Theorem proving`、`Propositional reasoning`、`Definition extraction` 和裸 `Lemma` 仍保留为实体。该功能单独提交 `73631a8`，不混入 B2 进度与写回逻辑。

回归分两层：

1. 抽取响应测试将真实三元组与新旧噪声混合，解析结果与五条真实三元组逐字段完全相等；被过滤的都是引用噪声。
2. 对历史真实图谱 `p4s-graph-both.json`、`p4m1-graph.json` 逐条比较新旧规则，而非只比较数量。前者 891 条：新旧都保留 826、都拦 50、新规则多拦 15，触及夹具中的全部 15 个陈述类实体；后者 888 条：858、18、12，触及全部 8 个陈述类实体。其余三元组及非陈述实体判定均逐条不变。测试命令 `cargo test --lib brain::extract -- --nocapture`：20 passed；上述差分读数由测试实际打印。

该规则影响下一次抽取；这枚提交本身不会自动回填或重抽已有知识图谱。

## 四、验证与门禁

每枚提交前都以该提交的工作树执行 `pnpm verify`（format check、lint、typecheck、Vitest/sidecar、Clippy）；脚本设置 `pipefail`，只在 `gate exit=0` 后提交。B2 补上存活变异所需用例并删掉空批检查的冗余条件后，以最终 B2 树再次跑门禁并 amend；白名单随后在独立树上再次过门禁。

| 工作树 / 提交 | pnpm verify | Rust 全量测试 |
|---|---|---|
| B1 `16a3114` | 75 files passed / 5 skipped；1211 passed / 8 skipped | 该提交门禁含 Clippy；全量 Rust 数以 B2 / 最终树的独立运行记录为准 |
| B2 最终 `b2ff7b6` | 75 / 5；1212 / 8 | 405 passed，6 ignored |
| 白名单 `73631a8` | 75 / 5；1212 / 8 | 407 passed，6 ignored |

另行运行 `OVERFLOW_VIEWS="settings,knowledge-fullscreen,brain,brain-detail,knowledge-detail" npx vitest run src/__tests__/overflow/overflow.test.ts`：40 passed。最终代码树 Rust `cargo test --lib`：407 passed、6 ignored。

变异检查：B1 引擎最终 15/15 被杀；最初「上限回到 1.5」变异曾存活，补上字面值断言后复跑被杀。B2 前端批次显示 2/2 被杀；后端批次序号相关变异 3/3 被杀。另对停滞计数真实判据（批次变化、同批累计、保存批次指纹）3/3 被杀；最初仅移除 `!batch.is_empty()` 存活，经调用路径核实该条件不可达为空后删掉冗余判断。白名单规则变异 4/4 被抽取 / fixture 回归杀掉。报告里的每个数字均来自门禁日志、Rust 测试输出或资产读数文件。

## 五、范围、说明与遗留

- 按任务红线，未改 `textMarks.ts`、`translateLayout.ts`、`TranslatedPageLayer.vue`、PDF 锚定 / 右键行为；未实现「出处跳到页/段」。
- 本批发现一个相邻遗留：`query.rs` 的 `entity_key` 及其他用当前 `normalize_entity` 对比存量键的路径，可能与 legacy `name_norm` 不匹配。本批仅修回填写入路径，不扩展到检索及其他路径，留待后续评估。
- 暗色主题未单独做真窗口截图；补译名用本地替身而非真实供应商。未把隔离数据库副本或含密钥区域的原图入库。
- 临时开发驱动、capability、一次性隔离数据目录均已移除；`src/main.ts` 已恢复到基线。本批曾有 1 次空 heredoc 占位违规（创建空临时文件后即删除），如实记录。
- 清理临时 Chrome / Playwright 和 Rust target 前核对了非本工位进程；其他 workspace 的 Tauri / Rust 进程未触碰。浏览器护栏留下的本次临时目录已清；旧有、无进程引用的临时目录按资源纪律清理。

## 六、提交清单

- `16a3114` — `feat(brain): zoom to 4x, shift-drag pan, focus zoom and center, node size by degree (P5B1/B1)`
- `b2ff7b6` — `feat(brain): backfill progress bar and unblocking names with no translation (P5B1/B2)`
- `73631a8` — `fix(brain): drop numbered Proposition/Theorem/Lemma/Definition mentions as reference noise (P5B1/B2)`

## 七、证据清单

- 球体镜头、节点尺寸、聚焦像素量测及逐拍读数：[`p5b1b-brain-readings.txt`](assets/p5b1b-brain-readings.txt) 与 `p5b1b-brain-01…11-*.png`。
- 涟漪逐波、悬停停转、移开恢复的逐帧差及哈希：[`p5b1b-ripple-readings.txt`](assets/p5b1b-ripple-readings.txt) 与 10 张 `p5b1b-ripple-NN.png` 关键帧。
- 补译名起始 / 中途 / 卡死 / 完成真窗口截图及副本数据库读数：[`p5b1b-zh-readings.txt`](assets/p5b1b-zh-readings.txt) 与 6 张 `p5b1b-zh-*.png`。
