# 五期 UX2/B 溢出护栏：脉络栏三档宽度 × 三档窗口（九格）+ 并排视图 @1440

每格跑 `outline`（节目录）+ `outline-content`（展开态）× 深 / 浅两主题；并排视图 `outline-split` 只在 1440 量（两主题）。
读数取自各格落盘的 `*.json` 里脉络视图的 `report.findings`（全部 0）与 vitest 汇总行。

## Chrome（门禁引擎）

| 右栏宽度 | 窗口 | 结果 |
| --- | --- | --- |
| 260 | 1100x800 | 绿（Tests  4 passed | 10 skipped (14)）|
| 260 | 1280x800 | 绿（Tests  4 passed | 10 skipped (14)）|
| 260 | 1440x900 | 绿（Tests  4 passed | 10 skipped (14)）|
| 340 | 1100x800 | 绿（Tests  4 passed | 10 skipped (14)）|
| 340 | 1280x800 | 绿（Tests  4 passed | 10 skipped (14)）|
| 340 | 1440x900 | 绿（Tests  4 passed | 10 skipped (14)）|
| 560 | 1100x800 | 绿（Tests  4 passed | 10 skipped (14)）|
| 560 | 1280x800 | 绿（Tests  4 passed | 10 skipped (14)）|
| 560 | 1440x900 | 绿（Tests  4 passed | 10 skipped (14)）|

并排视图（只在 1440 量）：
- 右栏 260 × 1440x900：绿（Tests  2 passed | 10 skipped (12)）
- 右栏 340 × 1440x900：绿（Tests  2 passed | 10 skipped (12)）
- 右栏 560 × 1440x900：绿（Tests  2 passed | 10 skipped (12)）

## WebKit（Playwright，与 Tauri 窗口的 WKWebView 同一族）

| 右栏宽度 | 窗口 | 结果 |
| --- | --- | --- |
| 260 | 1100x800 | 绿（Tests  4 passed | 10 skipped (14)）|
| 260 | 1280x800 | 绿（Tests  4 passed | 10 skipped (14)）|
| 260 | 1440x900 | 绿（Tests  4 passed | 10 skipped (14)）|
| 340 | 1100x800 | 绿（Tests  4 passed | 10 skipped (14)）|
| 340 | 1280x800 | 绿（Tests  4 passed | 10 skipped (14)）|
| 340 | 1440x900 | 绿（Tests  4 passed | 10 skipped (14)）|
| 560 | 1100x800 | 绿（Tests  4 passed | 10 skipped (14)）|
| 560 | 1280x800 | 绿（Tests  4 passed | 10 skipped (14)）|
| 560 | 1440x900 | 绿（Tests  4 passed | 10 skipped (14)）|

并排视图（只在 1440 量）：
- 右栏 260 × 1440x900：绿（Tests  2 passed | 10 skipped (12)）
- 右栏 340 × 1440x900：绿（Tests  2 passed | 10 skipped (12)）
- 右栏 560 × 1440x900：绿（Tests  2 passed | 10 skipped (12)）
