# OpenResearch（文献阅读器）

> 构建产物为 `OpenResearch.app` / `OpenResearch_<版本>_aarch64.dmg`；应用内部数据目录沿用 `com.netboss.paper-reader`（历史原因，避免数据迁移）。

一款 macOS 桌面文献阅读与 AI 科研助手。支持 PDF 精读、划选翻译、全文排版保真翻译、笔记锚定、全文检索，以及内置的科研助手（联网学术检索、研究现状扫描、多级上下文作用域）。

> 桌面应用（Tauri 2 · Rust · Vue 3 / TypeScript），内置 pi（pi-agent-core）驱动的科研助手，支持接入 DeepSeek / 智谱 / Moonshot Kimi / 阿里通义 / SiliconFlow / OpenRouter 等任意 OpenAI 兼容供应商。

## 功能

- **PDF 阅读**：单页 / 双页 / 连续滚动，书签与进度记忆，文字层选中与右键菜单（翻译 / 解释 / 问 AI / 加备注 / 加底色），文档内关键词搜索。
- **划选翻译**：右键即译，浮卡显示原文对照，可固定成侧栏逐条堆叠；复用整篇翻译的段落缓存。
- **全文翻译（排版保真）**：左原文、右译文并排同步翻页；图表、公式、表格留在原位；译文按原版面覆盖，超长折叠展开；表格默认不译、可开关；公式隔断的句子自动拼接。
- **备注**：文字锚与位置图钉两种；与底色独立；备注列表一键跳页。
- **文献库**：目录（访达式分栏浏览）、拖放导入、SHA-256 查重、全文检索（FTS5 逐字 bigram，中英文皆可）、页级文本缓存（未读过的文献也能搜、能读）。
- **科研助手**：
  - 三级作用域——文档级 / 目录级 / 软件级，桥层强制越权拦截并审计；
  - 工具：检索文献库、读原文（带页码出处）、读笔记、写笔记（确认制）、学术检索（arXiv / Semantic Scholar / OpenAlex）、文献导入；
  - 研究现状扫描：五段式报告（背景 / 主流方法 / 最新进展 / 开放问题 / 建议阅读），建议文献一键入库；
  - 四级权限：请求批准 / 接受编辑 / 替我批准 / 完全访问；
  - 聊天视图：发送即进入全屏对话（科研对话会话从右侧 AI 助手打开），支持发送图片（vision 供应商）。
- **多供应商**：内置预设一键添加，只需填 APIKEY；测试连接；任意一家设为「当前使用」，科研助手与翻译共用。
- **双主题**：深色 / 浅色 / 跟随系统。
- **软件内更新**：签名更新包 + GitHub Releases，启动自动检查、手动安装。

## 技术栈与结构

| 层       | 技术                                                                            |
| -------- | ------------------------------------------------------------------------------- |
| 桌面壳   | Tauri 2（Rust）                                                                 |
| 数据     | SQLite（rusqlite，编号幂等迁移 0001–0013）                                      |
| 前端     | Vue 3 + TypeScript，pdf.js 渲染与文本层                                         |
| 科研助手 | pi-agent-core（Node sidecar，SEA 单文件打包）+ 本地工具桥（Unix socket + 审计） |
| 翻译     | 供应商 API 直连 + 按内容指纹的段落缓存                                          |
| 更新     | tauri-plugin-updater + minisign 签名                                            |

关键设计文档见 `docs/design/`（二期 Agent 架构等），各阶段验收报告与真机点检单见 `docs/reports/`。

## 构建与运行

```sh
pnpm install
pnpm tauri dev     # 开发
pnpm tauri build   # 出 .app / DMG（release）
```

前置：Node（nvm 建议）、Rust（cargo）、macOS。科研助手需要 Node sidecar，构建脚本会自动打包；无 sidecar 时助手自动降级为供应商 API 直连。

## 首次打开（macOS）

应用未做 Apple 公证（无开发者证书）。从浏览器下载 DMG 安装后，macOS 可能提示「已损坏，无法打开」——不是文件坏了，是下载隔离标记。在终端执行一条命令解锁即可：

```sh
xattr -cr /Applications/OpenResearch.app
```

从应用内「检查更新」升级不受此影响。

## 发版与更新

`scripts/release.sh <version>` 一条龙：升版本号 → 全量门禁 → 打包签名 → 生成 `latest.json` → 建 GitHub Release。签名私钥在本机 `~/.paper_reader/`（不入库）。更新端点指向本仓库 Releases。

## License

[MIT](LICENSE)
