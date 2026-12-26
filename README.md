# 文献阅读器（paper_reader）

本地优先的桌面文献阅读工具：PDF 阅读、划选翻译、AI 对话与整篇中英对照，数据全部存本地。当前处于 **M0 脚手架阶段**（三栏布局壳已就位，功能按里程碑推进）。

需求与任务清单见 [docs/需求确认与开发任务清单.md](docs/需求确认与开发任务清单.md)（单一事实源）。

## 技术栈

- **桌面壳**：Tauri 2（Rust 核心）
- **界面**：Vue 3 + TypeScript + Vite（WebView 渲染）
- **PDF**：pdf.js（M3 接入）
- **数据**：SQLite，全本地存储（M1 接入）

## 环境要求

- Node.js ≥ 20 与 [pnpm](https://pnpm.io/)
- Rust stable（推荐 [rustup](https://rustup.rs/) 安装，需含 clippy 组件）
- macOS（Windows 构建列入二期）

## 快速开始

```bash
# 安装前端依赖
pnpm install

# 开发模式（首次运行会编译 Rust 依赖，耗时数分钟）
pnpm tauri dev

# 构建发行版（前端构建 + Rust 编译 + 打包）
pnpm tauri build
```

构建产物位于 `src-tauri/target/release/bundle/`。

## 检查命令

| 命令                | 作用                                            |
| ------------------- | ----------------------------------------------- |
| `pnpm lint`         | ESLint 检查前端代码                             |
| `pnpm format:check` | Prettier 格式检查（`pnpm format` 自动修复）     |
| `pnpm test`         | vitest 单元测试 + sidecar 测试（`node --test`） |
| `pnpm typecheck`    | vue-tsc 类型检查                                |
| `pnpm check:rust`   | cargo clippy 严格检查（警告视为错误）           |
| `pnpm verify`       | 依次运行以上全部检查                            |
| `pnpm build`        | 类型检查 + 前端构建（`tauri build` 自动调用）   |

## 发版与更新通道

应用带应用内更新（`tauri-plugin-updater`）：启动后在后台静默问一次有没有新版本，有才在右下角提示；
读者点了「下载并安装」才会下载，装完重启应用生效。调试构建（`tauri dev`）不做启动检查，
设置页的「更新」分区里随时可以手动检查，那里也显示当前版本号。

**一次性准备：生成签名的密钥对。** 更新包用私钥签名，应用用配对的公钥验签（公钥在
`src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`）。

```bash
pnpm tauri signer generate -w ~/.paper_reader/updater.key   # 私钥写到仓库外，公钥贴进 tauri.conf.json
chmod 600 ~/.paper_reader/updater.key
```

私钥**不进仓库**（`.gitignore` 挡了 `*.key`）。它丢了，已经装出去的版本就再也收不到更新
（它们只认配对的公钥），务必备份。用上面的命令生成的是不带口令的私钥，方便脚本自动签名，
安全上只靠文件权限兜着；要口令就生成时加 `--password`，发版时设 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。

**发版。**

```bash
scripts/release.sh 0.1.1                    # 只能在 main 上跑，工作区要干净
RELEASE_DRY_RUN=1 scripts/release.sh 0.1.1  # 试跑：走到生成清单为止，版本号改回原样，不提交、不推送、不发版
```

需要 `gh` 已登录，并且能读到签名私钥（默认 `~/.paper_reader/updater.key`，也可以用
`TAURI_SIGNING_PRIVATE_KEY` 指定路径）。脚本按顺序做下面这些事，任何一步不过就停：

1. 核对前提：在 `main` 上、工作区干净且与 `origin/main` 一致、标签还不存在、新版本号比当前的大。
2. 过门禁：`pnpm verify` 加 `cargo test`（`RELEASE_SKIP_TESTS=1` 可以跳过，风险自负）。
3. 把三处版本号（`tauri.conf.json`、`package.json`、`Cargo.toml`）改成新版本，`pnpm tauri build` 打包并签名。
4. 验签：拿 `tauri.conf.json` 里的公钥验更新包，再核对签名里记的版本号和文件名。签包的私钥和编进
   应用的公钥不是一对、或者包是上一次构建留下的，都在这里拦下。
5. 生成更新清单 `latest.json`（`tauri build` 只出包和签名，不出清单）：版本号、更新说明（上个标签以来的
   feat / fix / perf 提交标题）、下载地址和签名。
6. 提交版本号、打标签、推送，然后建 GitHub Release，上传 `paper_reader.app.tar.gz`（更新器装的就是它）、
   它的签名 `.sig`、`.dmg` 和 `latest.json`。更新器读的是
   `https://github.com/NetBOOSS/paper_reader/releases/latest/download/latest.json`。

应用还开着 `requireSignedVersion`：签名里记的版本号必须和清单里的一致。清单本身没有签名，
不开这一项的话，谁能改清单，谁就能把旧包的签名配上一个虚高的版本号，逼用户「更新」回旧版本。

**已知限制**

- **发布仓库现在是私有的。** 匿名拿不到私有仓库的 Release 附件，所以应用里「检查更新」
  拿不到清单（404）。404 不算故障：设置页显示中性的一句「更新通道未启用（首次发布后自动开启）」，
  不报红；别的错误（断网、超时）照旧报红。要让它真正可用，三选一：把仓库设为公开；把 `latest.json`
  和更新包放到一个公开地址，再改 `tauri.conf.json` 里的 `endpoints`；或者给更新器配 GitHub 凭据
  （插件支持请求头，但现在没有做——凭据不能打进应用包）。**目前还没有发布过任何版本。**
- **应用没有用 Apple 开发者证书签名。** 打包配置里没有 `signingIdentity`，产物是 ad-hoc 签名，Gatekeeper
  不认。从网上下载后第一次打开，要到「系统设置 → 隐私与安全性」里手动放行。要让它直接放行，需要
  Developer ID 证书并做公证，然后在 `tauri.conf.json` 的 `bundle.macOS` 里配上。
- **只在 macOS（Apple 芯片）上打过包。** 清单里也只有 `darwin-aarch64` 这一个平台，发版脚本也只在
  macOS 上验证过。要支持别的平台或架构，脚本和清单都得跟着改。

## 目录结构

```
├── docs/                      # 需求确认与开发任务清单
├── scripts/                   # 发版脚本（release.sh、release-helpers.mjs）与阶段探针
├── src/                       # Vue 3 前端
│   ├── App.vue                # 三栏布局壳
│   ├── components/layout/     # 目录树 / 阅读区 / AI 栏
│   └── style.css              # 主题令牌与全局样式
├── src-tauri/                 # Rust 核心与 Tauri 配置
│   ├── src/                   # Rust 入口与命令
│   └── tauri.conf.json        # 窗口、打包与更新通道配置
└── vite.config.ts             # Vite 与 vitest 配置
```

## 开发约定

- 分支命名：`feature/<任务号>-<短名>`，提交信息使用英文 conventional commits（为将来开源做准备）。
- 代码按开源标准编写：清晰命名、必要注释、禁止硬编码密钥。
- 里程碑规划与验收标准以 `docs/需求确认与开发任务清单.md` 为准。

## 许可证

暂未定（开源工程化列入二期）。
