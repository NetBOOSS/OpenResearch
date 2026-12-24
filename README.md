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

| 命令                | 作用                                          |
| ------------------- | --------------------------------------------- |
| `pnpm lint`         | ESLint 检查前端代码                           |
| `pnpm format:check` | Prettier 格式检查（`pnpm format` 自动修复）   |
| `pnpm test`         | vitest 单元测试                               |
| `pnpm typecheck`    | vue-tsc 类型检查                              |
| `pnpm check:rust`   | cargo clippy 严格检查（警告视为错误）         |
| `pnpm verify`       | 依次运行以上全部检查                          |
| `pnpm build`        | 类型检查 + 前端构建（`tauri build` 自动调用） |

## 目录结构

```
├── docs/                      # 需求确认与开发任务清单
├── src/                       # Vue 3 前端
│   ├── App.vue                # 三栏布局壳
│   ├── components/layout/     # 目录树 / 阅读区 / AI 栏
│   └── style.css              # 主题令牌与全局样式
├── src-tauri/                 # Rust 核心与 Tauri 配置
│   ├── src/                   # Rust 入口与命令
│   └── tauri.conf.json        # 窗口与打包配置
└── vite.config.ts             # Vite 与 vitest 配置
```

## 开发约定

- 分支命名：`feature/<任务号>-<短名>`，提交信息使用英文 conventional commits（为将来开源做准备）。
- 代码按开源标准编写：清晰命名、必要注释、禁止硬编码密钥。
- 里程碑规划与验收标准以 `docs/需求确认与开发任务清单.md` 为准。

## 许可证

暂未定（开源工程化列入二期）。
