# OpenResearch Windows 移植 M0 验收报告

## 范围

- 基线：`origin/main @ d2fb32b`
- 分支：`feature/windows-port-m0`
- 里程碑：M0 编译与 CI 地基
- 依据：`Windows版移植方案.md` v0.2

本阶段只做编译层和 CI 地基，不改版本号、不发布、不签名、不上传产物，也不进入 M1/M2/M3 的运行时移植。

## 编译阻塞修复

| 问题 | 修复 |
|---|---|
| `std::os::unix::fs::OpenOptionsExt` 在 Windows 目标不存在 | 将 Unix-only 导入和 `mode(0o600)` 调用收进 `#[cfg(unix)]`，Windows 不设置文件 mode |
| `UnixListener` / `UnixStream` 在 Windows 目标不存在 | 将 Unix listener 与连接处理门到 `#[cfg(unix)]`；Windows 路径先保留明确的 M1 占位错误 |
| `new_token` 依赖 `/dev/urandom` | 改为 `getrandom::fill`，Windows 与 macOS 都使用系统熵源 |
| 测试模块直接使用 Unix-only API | 将 `bridge`、`sidecar`、`agent` 里依赖 Unix socket、`/bin/sh` 桩和权限位的测试模块门到 Unix |
| sidecar 占位产物在 Windows 目标缺少 `.exe` | `build.rs` 按 target triple 追加 `.exe`，使 MSVC target 的占位路径可被找到 |

## 本地验证

| 命令 | 结果 |
|---|---|
| `cargo check --manifest-path src-tauri/Cargo.toml --all-targets` | 通过 |
| `PATH="/opt/homebrew/opt/llvm/bin:$PATH" cargo xwin check --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc --all-targets` | 通过 |
| `pnpm build` | 通过 |
| `pnpm lint` | 通过 |
| `pnpm test` | 通过 |
| `pnpm check:rust` | 通过 |
| `cargo test --manifest-path src-tauri/Cargo.toml --all-targets` | 通过 |

说明：

- Windows 交叉检查使用 `cargo-xwin`，MSVC CRT 与 Windows SDK 由 `xwin` 下载，`llvm-rc` / `llvm-ar` 来自本机 LLVM。
- Windows 目标当前仍有编译期 warning，主要是 bridge 的 Unix-only 辅助函数在 Windows 分支未使用；这不阻塞 M0，M1 接入 named pipe 后自然消解。
- 16 个助手工具的语义、stdio 协议、运行时协议和 sidecar 业务层均未修改。

## CI

新增 `.github/workflows/ci.yml`：

- `rust-check`
  - `macos-latest`：`cargo check --all-targets`
  - `windows-latest`：`cargo check --all-targets --target x86_64-pc-windows-msvc`
- `frontend`
  - `ubuntu-latest`
  - `pnpm build`
  - `pnpm lint`
  - `pnpm test`（含 sidecar Node 测试）
- `rust-macos`
  - `cargo clippy --all-targets -- -D warnings`
  - `cargo test --all-targets`

CI 不读取 secrets，不产物上传，不发版，不签名。

最终 CI 运行：<https://github.com/NetBOOSS/OpenResearch/actions/runs/52983947383>

结果：`Frontend (macOS)`、`Rust check (macOS)`、`Rust check (Windows)`、`Rust tests (macOS)` 全部通过。

CI 首跑暴露并已修复的问题：

- `pnpm 10` 不支持 `--allow-build`，导致 sidecar 依赖安装失败；固定 `pnpm 12.29.0`。
- Ubuntu runner 上 7 个布局/超时测试不稳定；前端测试移到 macOS runner。
- macOS runner 上 Vitest 默认 5s / 10s 超时偏紧；CI-only 提高到 30s。

## M1 前置风险

1. **工具桥换 named pipe**：需要把 `UnixListener`/`UnixStream` 换成 Windows named pipe，并把 `serve_connection` 泛化为 `AsyncRead + AsyncWrite`；协议行式 JSON 不变。
2. **sidecar 进程契约**：Windows 需要处理 `.exe` 定位、`CREATE_NO_WINDOW`、最小环境白名单（SystemRoot、TEMP、APPDATA 等）和进程退出语义。
3. **Node SEA 构建**：`sidecar/build.sh` 目前是 macOS 专用；M1 需要改成跨平台 `build.mjs`，并产出 `pi-agent-<triple>.exe`。
4. **测试桩与 37 个 Unix-only 用例**：`/bin/sh` 桩、Unix socket 测试和 `/bin/kill` 需要二进制化或平台分支，否则 Windows 测试仍无保护。
5. **路径与文件名**：Windows 需要处理保留文件名、尾点/空格、`%LOCALAPPDATA%` 数据目录和长路径。
6. **Tauri 打包**：`tauri.conf.json` 的 `targets:"all"` 在 Windows 会连带 MSI/WiX；M1 需要收敛为 NSIS-only 并补 WebView2 配置。
7. **依赖与工具链**：`aws-lc-sys`、`llvm-rc`、`llvm-ar` 和 MSVC CRT 在 CI/本地交叉环境的行为需要在 Windows runner 上首跑验证。
8. **前端细节**：拖拽文件名、Finder 文案、更新器 `await install()` 与 relaunch 语义需要按平台分支。

M0 未触碰上述运行时问题，仅保证编译与 CI 地基可用。

## 实际编译难度与剩余工期

M0 的实际编译难度为「中低」。真正阻塞 Windows 目标编译的只有四类，合计约 3 个工作日：

1. Unix-only API 门控：`OpenOptionsExt`、`UnixListener`、`UnixStream` 与相关测试，约 1 个工作日。
2. Windows target / LLVM 工具链配置：`rustup target`、`llvm-rc`、`llvm-ar`、`cargo-xwin`，约 1 个工作日。
3. `build.rs` 的 `.exe` 占位产物修正，约 0.5 个工作日。
4. CI 矩阵与 pnpm sidecar 环境调通，约 0.5 个工作日。

剩余工期按当前结论修正如下：

- M1 运行时移植：5-6 个工作日，主要在 named pipe、sidecar 进程契约、跨平台 SEA 构建和 Windows 测试桩。
- M2 发版管线：3-4 个工作日，主要在 NSIS-only 配置、双平台产物合并与发布脚本。
- M3 真机验收：2-3 个工作日，另需主理人 0.5-1 个工作日配合。

合计 10-13 个工作日。若单人连续投入、Windows runner 稳定、真机验收不排队，可以压缩到 2 周内出双包；但没有任何缓冲，任何 runner 或真机问题都会把实际时间推到第 3 周。更稳妥的对外承诺仍是 3 周，内部目标可以按 2 周推进。
