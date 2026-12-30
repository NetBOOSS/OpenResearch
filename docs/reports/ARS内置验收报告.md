# ARS 内置验收报告：科研助手接入 Academic Research Skills

## 一、只读调研结论

- 上游仓库 `imbad0202/academic-research-skills` 是 Claude Code 的 Agent Skills 包，入口是五个 `skills/<name>/SKILL.md`：`academic-paper`、`academic-paper-reviewer`、`academic-pipeline`、`deep-research`、`sr-screener`。
- 五个技能覆盖论文写作 / 修改 / 摘要 / 引用检查、多视角评审与复审、科研到定稿全流程、深度研究与文献扫描、系统综述筛选。
- 本仓库打包了这五个技能目录和 `MODE_REGISTRY.md`，共 203 个文件、约 3.9 MB；未引入 Python 运行时依赖。

## 二、内置方式

- `src-tauri/resources/ars/` 随 Tauri bundle 分发（`tauri.conf.json` 的 `bundle.resources`），应用启动时把资源根传给 Agent，不读用户本机的 `~/.claude`。
- sidecar 新增只读工具 `load_research_skill`：只能读取 `src-tauri/resources/ars/` 内的 `.md` / `.json` / `.tex`，canonicalize 后检查路径不越界，单文件截到 160k 字符。
- 系统提示带上五技能的中文索引与调用规则；AI 面板新增「技能」横向滚动条，点选后下一次发送带 `skillId`，提示里的【当前技能】强制先读该技能入口。

## 三、真窗口验证

1. **技能可见**：右侧 AI 助手出现「学术论文写作 / 论文评审 / 全流程科研管线 / 深度研究 / 系统综述筛选」。选中「深度研究」后芯片高亮。
   证据：`docs/reports/assets/ars-launcher-selected.jpg`。
2. **深度研究实际走通**：发送「请使用深度研究技能，先读取技能指南……」后，工具卡片显示「读取技能指南」，回答识别出「Deep Research（深度研究）」及其流程。
   证据：`docs/reports/assets/ars-deep-research-loaded.jpg`。
3. **全流程科研管线实际走通**：切到「全流程科研管线」，回答按完整评审链说明 Editor/Domain/Methodology/Devil's Advocate/Critical Checks 等角色与输出物。
   证据：`docs/reports/assets/ars-pipeline-loaded.jpg`。

## 四、检查

- `pnpm verify`：格式 / ESLint / vue-tsc / Vitest / sidecar 测试通过；`cargo clippy` 在补齐联调桥参数后通过。
- 真窗口验证使用 `tauri dev` + 真实 Tauri 窗口和真实模型；首次轮曾命中旧的 sidecar 占位脚本，重建 sidecar 后用真 sidecar 复测成功。
