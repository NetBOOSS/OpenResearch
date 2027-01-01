# Windows v0.6.0 全文翻译中断但进度继续走的排查报告

## 结论

确认的问题是**全文翻译进度与实际成功译文不同步**：v0.6.0 的 Rust 命令在每段请求返回时都把 `done` 加一，成功和失败都算；前端又把 `done` 直接显示为「已翻译 X / Y 段」和进度条百分比。因此 Windows 真机上只要某段请求失败（例如网络、代理、限流或服务商 5xx），译文会在那一页中断，而进度条继续前进。若请求先挂起，进度会停到 300 秒请求超时；超时返回失败后，旧逻辑同样把它计成已完成并继续走。修复后 `done` 只统计成功译文，失败段不再推动进度条。

本次没有证据表明全文翻译走 sidecar、named pipe/IPC 或持久任务队列；这些链路与全文翻译无关。本机是 macOS，未做 Windows 真机交互复现，改用针对性 Rust 模拟和 Windows CI 验证修复逻辑。

## 排查范围

- 分支：`NetBOOSS/windows-v060-translation-stall`
- 基线：`origin/main` `1f72a04`
- 修复提交：`219a840`
- PR：<https://github.com/NetBOOSS/OpenResearch/pull/1>
- Windows CI：<https://github.com/NetBOOSS/OpenResearch/actions/runs/53115778762>

## 假设清单与验证

| 假设 | 代码与测试证据 | 结论 |
| --- | --- | --- |
| sidecar 进程挂起 | 全文翻译入口是 `translate_paper`，读当前模型配置后直接调用 `translate::translate_all_with_events_cancellable`；单段请求最终走 `llm::chat_once`（`src-tauri/src/commands.rs:754`、`src-tauri/src/translate/mod.rs:648`）。sidecar 只在应用启动时给科研助手创建（`src-tauri/src/lib.rs:103`）。 | 不成立：全文翻译不经过 sidecar。 |
| named pipe / IPC 超时 | Windows named pipe 属于科研助手工具桥，路径为 `\\.\pipe\openresearch-bridge-{token}`（`src-tauri/src/bridge/mod.rs:241`）。工具桥只挂在 Agent 服务上（`src-tauri/src/lib.rs:114`），翻译命令没有引用它。 | 不成立：全文翻译不经过 named pipe。 |
| 并发窗口导致卡死 | 并发循环把 `in_flight` 压在设置值内，每 100ms 检查取消，单段请求有 300 秒总超时（`src-tauri/src/translate/mod.rs:507`、`src-tauri/src/translate/mod.rs:522`、`src-tauri/src/translate/mod.rs:553`、`src-tauri/src/translate/mod.rs:583`）。已有测试覆盖并发上限和单段失败不中断后续段。 | 不是队列卡死；并发下的服务商失败会暴露为失败段。 |
| PDF 文本层取页失败被静默吞掉 | `pageItems` 等待 `getTextContent()`，`extractFullText` 逐页 `await`（`src/components/reader/PdfReader.vue:2821`、`src/components/reader/PdfReader.vue:2867`）；`startTranslation` 在 `catch` 中显示错误并结束本轮（`src/ai/translationStore.ts:252`）。测试「全文提取失败也算这一轮失败」断言不会调用 `translatePaper`（`src/ai/__tests__/translationStore.test.ts:495`）。 | 不成立：提取失败不会继续发翻译请求。 |
| 任务队列卡死 | 全文翻译不是数据库队列任务；前端同一篇用 `job.translating || job.loading` 防重入（`src/ai/translationStore.ts:238`），后端一条命令内完成本轮（`src-tauri/src/commands.rs:799`）。科研大脑队列是另一条链路。 | 不成立：全文翻译没有持久队列可卡死。 |
| UI 进度与实际任务不同步 | 原逻辑对每个 `SegmentEvent::Done` 都加 `done`，包括 `translated` 为 `Err` 的段；前端 `jobProgress` 把 `done` 显示为「已翻译」和百分比（`src/ai/translationStore.ts:96`），`onProgress` 直接信任后端计数（`src/ai/translationStore.ts:187`）。 | 成立，是本次确认的根因。 |

## 修复

- `src-tauri/src/commands.rs:874`：只有 `outcome.translated.is_ok()` 时才增加 `done`；失败段仍写入 `failed` 状态并携带错误事件。
- `src-tauri/src/commands.rs:2003`：新增回归测试 `failed_paper_translation_does_not_advance_the_done_progress`，模拟 3 段中第 2 段服务商返回 500，断言最终状态为 `done / failed / done`，进度终值是 `2 / 3` 且任何事件都不会到 `3 / 3`。
- `src/ai/__tests__/translationStore.test.ts:159`：更新前端状态测试，断言一段成功、一段失败时任务进度保持 `1 / 3`。

修复不改变请求并发、失败段继续处理后续段的策略，也不自动重试失败请求；读者仍可用现有的「翻译剩余 X 段」把失败段重新送译。这样避免为瞬态错误引入重复计费，同时保证进度条不再把失败伪装成已翻译。

## 验证

### 本地定向验证

- `cargo test --manifest-path src-tauri/Cargo.toml failed_paper_translation_does_not_advance_the_done_progress`：1 个测试通过。
- `pnpm vitest run src/ai/__tests__/translationStore.test.ts`：16 个测试通过。

### 本地完整验证

- `pnpm format:check`：通过。
- `pnpm lint`：通过。
- `pnpm typecheck`：通过。
- `pnpm test`：Vitest 1,733 通过、37 按设计跳过；sidecar 45 通过。
- `pnpm check:rust`：Clippy `-D warnings` 通过。

第一次 `pnpm verify` 停在 sidecar 依赖未安装；按测试提示执行 `pnpm --dir sidecar install --frozen-lockfile --allow-build esbuild --allow-build protobufjs` 后，`pnpm test` 与 `pnpm check:rust` 均通过。

### Windows CI

PR #1 触发的 CI run `53115778762` 全部通过，其中 Windows 侧结果为：

| Job | 结果 |
| --- | --- |
| `Rust check (windows-latest)` | 通过 |
| `Rust tests (Windows)` | 通过 |

同轮 macOS 前端、macOS Rust check 和 macOS Rust tests 也通过。运行记录：<https://github.com/NetBOOSS/OpenResearch/actions/runs/53115778762>。

## Windows 端取证路径

应用数据目录来自 Tauri identifier `com.netboss.paper-reader`（`src-tauri/tauri.conf.json:5`），Windows 位置为：

```text
C:\Users\<用户名>\AppData\Roaming\com.netboss.paper-reader
```

如需主理人提供现场证据，请提供：

1. `C:\Users\<用户名>\AppData\Roaming\com.netboss.paper-reader\library.db`
2. `C:\Users\<用户名>\AppData\Roaming\com.netboss.paper-reader\logs\sidecar.log`（仅科研助手链路；本次全文翻译问题不需要它）
3. `C:\Users\<用户名>\AppData\Roaming\com.netboss.paper-reader\updater-log.jsonl`（仅更新链路；一般不需要）

需要说明的是，v0.6.0 没有专门的全文翻译请求日志，失败原因只随进度事件进入前端内存，数据库 `translations` 表只保留 `status` 和 `model`。因此若真机复现，最有价值的是 `library.db` 中的段落状态分布；`sidecar.log` 不能证明或排除全文翻译请求失败。

## 遗留事项

- Windows 真机交互复现仍依赖主理人；本修复已用模拟失败段的 Rust 回归测试和 Windows CI 验证。
- 如果后续需要持久化每个失败请求的完整原因，应单独设计翻译日志，避免记录原文、译文或 API Key。
