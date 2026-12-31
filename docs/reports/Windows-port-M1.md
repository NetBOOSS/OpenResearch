# OpenResearch Windows 移植 M1 验收报告

## 范围

- 基线：`origin/main @ 88eac55`
- 分支：`feature/windows-port-m1`
- 里程碑：M1 运行时移植
- 约束：不改业务语义、不发布、不改版本号

`docs/design/Windows版移植方案.md` 在当前 `main` 树中不存在；本阶段按
`docs/reports/Windows-port-M0.md` 的 M1 前置风险清单执行。

## 改动

### 工具桥

- `src-tauri/src/bridge/mod.rs`
  - Unix 继续使用 `bridge.sock` domain socket。
  - Windows 使用 `\\.\pipe\openresearch-bridge-<token>` named pipe；名字带一次性令牌，避免进程间冲突。
  - `serve_connection` 泛化为 `AsyncRead + AsyncWrite + Unpin`，Unix socket 与 named pipe 共用同一条逐行 JSON 处理路径。
  - `bridge.runtime` 仍写 `{ socket, token }`；`socket` 字段在 Windows 指向 named pipe。
  - 运行时文件在 Unix 保持创建即 0600；Windows 依赖用户目录 ACL。
  - 协议、令牌校验、审计和 16 个工具语义零改动。

### sidecar 与构建

- `src-tauri/src/sidecar/mod.rs`
  - Windows `spawn_child` 使用 `CREATE_NO_WINDOW`。
  - Windows 环境白名单：`SystemRoot`、`TEMP`、`TMP`、`APPDATA`、`LOCALAPPDATA`、`ProgramData`。
  - Unix 环境白名单保持原语义。
- `src-tauri/src/lib.rs`：Windows 查找 `pi-agent.exe`，其他平台查找 `pi-agent`。
- `sidecar/build.mjs`：跨平台 esbuild + Node SEA 构建；按平台推导 triple，Windows 产物为 `pi-agent-<triple>.exe`；macOS 保留签名、strip、重签名。
- `sidecar/package.json`：`build` / `ensure` 改走 `node build.mjs`。
- `sidecar/build.mjs` 的 `--ensure` 以 1 MiB 为下限，避免把 `build.rs` 的 101 字节占位文件当真产物。

### 测试与前端

- Unix-only Rust 测试门控全部改为 `cfg(test)`。
- Rust sidecar 桩改为 Node 行协议桩，Windows 外力杀进程用 `taskkill /T /F`。
- Node bridge 测试的假服务端在 Unix 用 domain socket，在 Windows 用 named pipe。
- 前端处理三处平台差异：Windows 路径显示名、日志入口文案、更新安装后的 relaunch 语义。
- CI 新增 Windows Rust 测试，并把 `feature/windows-port-m1` 加入触发分支。

## 测试改造清单

源码中实际被 `cfg(all(test, unix))` 门控的测试共 51 个（M0 报告估算为 37 个），现全部跨平台：

- `bridge::tests`：4 个。测试客户端按平台使用 `UnixStream` 或 named pipe `ClientOptions`；0600 权限断言仅 Unix。
- `sidecar::tests`：10 个。`/bin/sh` 桩与 `/bin/kill` 分别改为 Node 桩和平台杀进程命令。
- `agent::tests`：26 个。复用跨平台 Node 桩，业务断言不变。
- `agent::pi::tests`：11 个。复用跨平台 Node 桩，看门狗 / 取消 / 降级语义不变。
- `sidecar/test/bridge.test.mjs`：假 IPC 服务端按平台监听 Unix socket 或 Windows named pipe。
- `sidecar/test/build.test.mjs`：新增 triple / `.exe` / 占位产物识别测试。
- `src/__tests__/platform.test.ts`：新增文件管理器文案测试。
- `src/ai/__tests__/store.test.ts`：新增 `/` 与 `\` 路径显示名测试。
- `src/components/layout/__tests__/AiPanel.test.ts`：新增 Windows 文案测试。
- `src/updater/__tests__/store.test.ts`：新增 Windows 不额外 relaunch 的测试。

## 验证

| 命令 | 结果 |
|---|---|
| `cargo test --manifest-path src-tauri/Cargo.toml --all-targets` | 494 通过，7 按设计忽略 |
| `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` | 通过 |
| `PATH="/opt/homebrew/opt/llvm/bin:$PATH" cargo xwin check --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc --all-targets` | 通过，无警告 |
| `pnpm test` | Vitest 1724 通过、37 按设计跳过；sidecar Node 测试 45 通过 |
| `pnpm --dir sidecar run build` | macOS SEA 构建与 `--selftest` 通过 |
| `pnpm verify` | 通过 |

Named pipe 协议验证分两层：`serve_connection` 的逐行 JSON 请求 / 应答在 macOS Rust bridge 测试中完成真实往返；Windows named pipe 服务端、测试客户端和全部测试代码由 `xwin --all-targets` 编译验证，并新增 Windows CI 测试作业执行真平台运行时用例。

## 平台差异与剩余风险

- Windows 本地环境只有交叉编译检查，没有真机 GUI / 打包验收；named pipe 的完整运行时行为等待 Windows CI 或 M3 真机验收。
- Windows sidecar 产物尚未在本机真平台构建；`build.mjs` 的路径与 `.exe` 规则有单元测试，macOS SEA 管线已实测。
- Windows CI 新作业推送后才会首跑；若 `aws-lc-sys` 或 MSVC 链接出现 runner 差异，需要按 M2 依赖清单继续处理。
- Windows 运行时文件权限依赖 `%APPDATA%` 用户目录 ACL，没有 Unix 0600 的等价断言。
- `navigator.platform` 用于前端文案与更新分支；若 WebView 未来移除该 API，应改用 Tauri OS plugin。
- Tauri 打包目标、NSIS / WebView2、发布产物合并仍属 M2，本阶段未触碰版本号和发版配置。
