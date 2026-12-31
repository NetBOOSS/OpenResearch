# OpenResearch Windows M3 收口报告

## 结论

- **状态**：v0.6.0 已完成 GitHub 与 Gitee 双平台发布。
- **Actions**：<https://github.com/NetBOOSS/OpenResearch/actions/runs/53023096465>
- **GitHub Release**：<https://github.com/NetBOOSS/OpenResearch/releases/tag/v0.6.0>
- **Gitee Release**：<https://gitee.com/netboss/OpenResearch/releases/tag/v0.6.0>
- **分支 / 标签**：`feature/windows-port-m3-preflight` / `v0.6.0`
- **验收清单**：见下方「主理人 Windows 真机验收 12 条」。

## 安装包与清单链接

| 平台 | GitHub | Gitee |
|---|---|---|
| Windows NSIS | <https://github.com/NetBOOSS/OpenResearch/releases/download/v0.6.0/OpenResearch_0.6.0_x64-setup.exe> | <https://gitee.com/netboss/OpenResearch/releases/download/v0.6.0/OpenResearch_0.6.0_x64-setup.exe> |
| Windows 签名 | <https://github.com/NetBOOSS/OpenResearch/releases/download/v0.6.0/OpenResearch_0.6.0_x64-setup.exe.sig> | <https://gitee.com/netboss/OpenResearch/releases/download/v0.6.0/OpenResearch_0.6.0_x64-setup.exe.sig> |
| macOS DMG | <https://github.com/NetBOOSS/OpenResearch/releases/download/v0.6.0/OpenResearch_0.6.0_aarch64.dmg> | <https://gitee.com/netboss/OpenResearch/releases/download/v0.6.0/OpenResearch_0.6.0_aarch64.dmg> |
| macOS 更新包 | <https://github.com/NetBOOSS/OpenResearch/releases/download/v0.6.0/OpenResearch.app.tar.gz> | <https://gitee.com/netboss/OpenResearch/releases/download/v0.6.0/OpenResearch.app.tar.gz> |
| macOS 签名 | <https://github.com/NetBOOSS/OpenResearch/releases/download/v0.6.0/OpenResearch.app.tar.gz.sig> | <https://gitee.com/netboss/OpenResearch/releases/download/v0.6.0/OpenResearch.app.tar.gz.sig> |
| 双平台清单 | <https://github.com/NetBOOSS/OpenResearch/releases/latest/download/latest.json> | <https://gitee.com/netboss/OpenResearch/releases/download/latest/latest.json> |

## 产物与 SHA-256

| 文件 | 字节 | SHA-256 |
|---|---:|---|
| `OpenResearch.app.tar.gz` | 51,498,297 | `9a90a050210290605d78af49433dffedfc623c1412f39d76357cc1edb077484e` |
| `OpenResearch.app.tar.gz.sig` | 432 | `bccf9e3157d824b8029a7faa471560dbe9c9a7d217d9ec165d6d2fab8a959b06` |
| `OpenResearch_0.6.0_aarch64.dmg` | 50,001,327 | `c02800241f89bf5f7bbccff5b545e72bee49fb0d5313a9efc2e947a880c81502` |
| `OpenResearch_0.6.0_x64-setup.exe` | 35,749,440 | `37bfd81fb950ecd41d05f2c7d15c1824edba4a2ab4f1d78ea669f070d7d95346` |
| `OpenResearch_0.6.0_x64-setup.exe.sig` | 444 | `cd031cf62658f0a09d0c87771136be68f0854f3b1351ab5449e59d09fc365261` |
| `latest.json` | 1,896 | `efc96daebad15b74b843e98d4d659b80077adcd5706c40918cbedcd440c49600` |

## 发布验证

| 项目 | 结果 |
|---|---|
| `build-macos` | 通过，11m51s |
| `build-windows` | 通过，11m38s |
| `publish` | 通过，8m51s |
| Gitee 同步 | 6 个用户附件全部上传，`latest` 别名指向 v0.6.0 |
| `latest.json` | 双平台键 `darwin-aarch64` / `windows-x86_64`，除 URL 外与 GitHub 深比较一致 |
| 本地 `actionlint` | 通过 |
| 本地 `pnpm test` | 1,733 通过、37 按设计跳过；sidecar 45 通过 |
| 本地 `cargo test` | 484 通过、8 按设计忽略 |
| 本地 `pnpm verify` | 通过 |

## 主理人 Windows 真机验收 12 条

1. 从 GitHub 或 Gitee 下载 `OpenResearch_0.6.0_x64-setup.exe`，双击安装到当前用户目录。
2. 首次启动应用，确认窗口标题、主界面、暗色主题和中文文案正常。
3. 导入一份本地 PDF，确认翻页、缩放、目录和高亮可用。
4. 打开 AI 面板，确认 sidecar 启动、模型选择和对话输入正常。
5. 拖拽一个 PDF 到窗口，确认导入流程和进度提示正常。
6. 打开设置页，确认仓库链接、更新检查和本地数据路径展示正常。
7. 点击“检查更新”，确认能拿到 `v0.6.0` 的 `latest.json` 和更新说明。
8. 从 `v0.5.0` 升级到 `v0.6.0`，确认本地库、笔记和配置不丢失。
9. 重新启动应用，确认版本号仍为 `0.6.0`，历史会话与文件保留。
10. 在 Windows SmartScreen 或 Defender 提示下首次运行，确认可信任并正常启动。
11. 卸载后重新安装，确认用户数据仍保留或按预期清理。
12. 记录启动时间、内存占用和任一崩溃或异常，反馈给主理人。

## 剩余风险

- Windows 真机验收仍未执行，需主理人按上面 12 条完成。
- GitHub Actions 对若干内置 Action 输出 Node.js 20 弃用警告；不影响 v0.6.0，但后续升级时应处理。
