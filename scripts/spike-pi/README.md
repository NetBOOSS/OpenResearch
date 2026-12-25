# scripts/spike-pi：阶段 A 的 pi 技术验证脚本

只写验证脚本，不写产品代码（任务清单 A1–A9）。结论见 `docs/reports/P2A-pi技术验证报告.md`，
证据落在 `docs/reports/assets/p2a-*.json`。

## 环境

- Node 26.13.0（nvm）；依赖锁精确版本（见 `package.json`）：`@earendil-works/pi-agent-core` /
  `pi-ai` / `pi-mcp` / `pi-coding-agent` 1.11.0，esbuild 0.27.2（postject 试过之后弃用，已从依赖里移除）。
- 模型：owner 的本地 Splash（127.0.0.1:18000，只发请求、不起停）；DeepSeek 真实 Key 只由
  `c2-deepseek.mjs` 在运行时读 `../../api_key.md`，输出只有服务商名 + 成败 + 打码 Key + 延迟。
- claude 相关脚本（g / i）默认在「类 Dock 的干净环境」里起 claude（`lib/common.mjs` 的
  `dockLikeEnv`）：只有 HOME / USER / LOGNAME / SHELL / TMPDIR / PATH 六个变量，PATH 只有系统目录
  加上 claude 所在的目录。从终端 `open` 出来的 .app 会继承终端的全部环境，和用户从 Dock
  启动时不一样（报告「五」），所以验证一律用干净环境。
- 安装：`pnpm install`（esbuild 的 postinstall 被 pnpm 拦掉不影响使用，二进制走 optionalDependencies）。

## 逐条运行

在 `scripts/spike-pi/` 下执行：

| 验证项                                     | 命令                                                                                                                | 证据                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| a/A1+A2 最小 agent + 读库工具 + 白名单拦截 | `node a-agent-tool.mjs`（末尾同时打印 A3 时间线）                                                                   | `p2a-a.json`                                          |
| c/A4 前半：Splash 流式 ×3                  | `node c1-splash.mjs`                                                                                                | `p2a-c1.json`                                         |
| c/A4 后半：DeepSeek 真实 Key ×1            | `node c2-deepseek.mjs`                                                                                              | `p2a-c2.json`                                         |
| d/A5 上下文压缩                            | `node d-compaction.mjs`（自接部分在 `lib/compaction-glue.mjs`）                                                     | `p2a-d.json`                                          |
| e/A6 + h/A8-h 打包与 CLI 发现              | 见下面的「tauri-mini」                                                                                              | `p2a-e.json`、`p2a-h-open.json`、`p2a-h-minimal.json` |
| f/A7 无头模式探针                          | `node f-headless-probe.mjs`                                                                                         | `p2a-f.json`                                          |
| g/A8-g claude 受控参数                     | `node g-claude-params.mjs --compare`（默认只跑干净环境；`--compare` 加一组继承终端环境的对照）                      | `p2a-g.json`                                          |
| i/A8-i claude 时延                         | `node i-claude-latency.mjs`（冷启动 / 常驻 / `--resume` 各 10 次，另有继承终端环境的冷启动 10 次做对照，约 4 分钟） | `p2a-i.json`                                          |

模型连通的脚本都要求 Splash 在跑；claude 相关脚本要求 owner 的 claude / magpie 可用。

## sidecar 打包与探针 app（e / h）

```
zsh e-sidecar/build.sh              # esbuild → node --build-sea → 签名 → strip 对照 → 量冷启动 → 真模型轮
zsh tauri-mini/build.sh             # 把 SEA 产物打进最小 Tauri app（p2a-mini.app）
zsh tauri-mini/run-probe.sh         # 探针跑两次：open（继承终端环境）与最小环境（模拟 Dock）
zsh tauri-mini/build.sh stripped    # 换成 strip + 重签名后的 SEA 再打一次
zsh tauri-mini/run-probe.sh -stripped
node e-sidecar/summarize.mjs        # 从测量文件汇总出 p2a-e.json 与 p2a-h-*.json（数字不在脚本里写死）
```

- `e-sidecar/build.sh` 的产物与原始测量都在 `/tmp/pr_smoke/p2a/sidecar/`（`measurements.txt`）。
- `tauri-mini/build.sh` 把产品现成的图标和 sidecar 拷进 `src-tauri/`，所以 `src-tauri/icons/`、
  `src-tauri/binaries/` 与 `tauri build` 生成的 `src-tauri/gen/` 都不入库（见仓库 `.gitignore`）。
- `tauri-mini/run-probe.sh` 每启动一次探针就把输出拷成 `app-probe-open[-stripped].json` /
  `app-probe-minimal[-stripped].json`。探针只记 PATH 的条数与「和 CLI 发现有关的目录」，不抄整条 PATH。

## 临时文件

所有构建与测试产物在 `/tmp/pr_smoke/p2a/`（sidecar、SEA、Tauri target、探针输出、agent-workspace、临时文献库）。
