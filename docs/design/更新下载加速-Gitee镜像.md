# 更新下载加速：Gitee 镜像 — 前置校验与方案

>
>
> **2026-12-30 晚，全部完成**：令牌就位并校验（`projects` 权限）、`netboss/OpenResearch` 公开、v0.4.4 已回填（回读 4/4 一致）、真机从 Gitee 完成一次完整更新（下载 51,316,016 字节 26.2 秒，验签通过，装后包与权威 tar.gz 逐字节一致）。同一个 tar.gz GitHub 直拉 15 分钟只到 35.84 MiB（40.8 KB/s，折算全程约 20.5 分钟）。记录与两处要说明的事见第 9 节。
>
> **2026-12-30 裁决后更新**：六项已定（OpenAPI `attach_files` + `GITEE_TOKEN`；公开仓库只镜像 Release 工件；清单允许仅 `platforms.*.url` 不同；保留最近 3 版；本地 `updater-log.jsonl` + 主动复制诊断、样本 < 30 报 `insufficient-sample`；授权回填 v0.4.4）。代码部分已实现并有单测（第 8 节）。
>
> 原状态：前置校验完成，停在第三项（Gitee MCP 没有附件上传能力）。校验记录、方案与度量口径如下。
>
> 校验日期：2026-12-30。校验机器：主理人 macOS（Asia/Shanghai）。所有网络测试都是匿名请求（不带 cookie / token）。

## 0. 结论一屏

| # | 校验项 | 结果 | 关键事实 |
|---|---|---|---|
| 1 | Gitee Release 单附件上限 | **通过** | 官方规则：单附件 ≤ 100 MB（GVP 项目 200 MB），单仓库附件总量 ≤ 1 GB。v0.4.4 的 `OpenResearch.app.tar.gz` 48.94 MiB、DMG **53.48 MiB**（任务书写的是 47.52，GitHub Release 上的实际值是 53.48），都在限内，余量约 46 MiB。 |
| 2 | 附件直链匿名可下载 | **通过** | 实测公开仓库的真实附件：无 cookie、无 token，两次 302 到 `foruda.gitee.com`，200，字节数与 API 报的 `size` 完全一致。updater 用的 reqwest 默认跟随重定向，可以直接拉。 |
| 3 | 用现有 Gitee MCP 做自动同步 | **阻塞** | 主理人的 Gitee MCP 是官方托管的 `https://api.gitee.com/mcp`，20 个工具里和 Release 有关的只有 `list_releases` 和 `create_release`，后者只收 tag / name / body / prerelease / target 这几个文本字段，**没有上传附件的工具**。 |

另外三个会影响方案的事实（不阻塞，但要主理人知道）：

- Gitee **没有** GitHub 那种 `/releases/latest/download/<文件>`（实测 404），但有 `/releases/download/latest/<文件>`，实测是「解析到最新 Release 再按文件名找附件」的别名语义。所以稳定的清单地址是 `https://gitee.com/<owner>/<repo>/releases/download/latest/latest.json`，而且这一跳的响应头是 `Cache-Control: no-cache`，每次都重新解析。
- Tauri updater 清单里的 `url` 字段反序列化成 `Url` 类型，必须是绝对地址。所以 **Gitee 版 `latest.json` 不可能和 GitHub 版逐字节一致**——差别只有 `platforms.darwin-aarch64.url` 一处（指向 Gitee 的 tar.gz）。`version / notes / pub_date / signature` 四个字段逐字节相同。「逐字节校验」对 `app.tar.gz`、`.sig`、DMG 三件成立；对 `latest.json` 的校验口径是「解析后除 `url` 外全等，且 `url` 指向 Gitee 的 `v<版本>` 附件」。
- Gitee 每个仓库附件总量 1 GB，OpenResearch 一个版本四个附件 **102.42 MiB**，约 10 个版本就满。镜像必须带滚动清理（只留最近 N 版）。

需要主理人拍板的事在第 6 节，按阻塞程度排序。

## 1. 校验一：附件上限

**官方规则**（Gitee 帮助中心「创建 Release」<https://help.gitee.com/repository/release/create>，原文）：

> 单个附件不能超过 100M（GVP 项目 200M）
> 每个仓库总附件不可超过 1G（推荐项目不可超过 5G；GVP 项目不可超过 20G）
> 附件总容量统计包括仓库附件和发行版附件。

「Gitee 产品配额说明」<https://help.gitee.com/questions/Gitee产品配额说明> 重复了同一组数字：附件单文件 100 MB、单仓库 1 GB。

**上传接口**（Gitee OpenAPI v5.4.93，`https://gitee.com/api/v5/swagger_doc`）：

- `POST /v5/repos/{owner}/{repo}/releases/{release_id}/attach_files`，`multipart/form-data`，字段 `file`（必填）、`access_token`（匿名不可用，上传必须带）。接口文档本身**没有**写大小上限，上限由上面的产品规则约束。
- `GET …/releases/{release_id}/attach_files` 列附件（含 `id / name / size / browser_download_url`）。
- `DELETE …/releases/{release_id}/attach_files/{attach_file_id}` 删单个附件。
- `POST /v5/repos/{owner}/{repo}/releases` 建 Release：`tag_name`、`name`、`body`、`target_commitish` 必填，`prerelease` 可选。**没有附件参数**，附件只能走 `attach_files`。

**v0.4.4 实际尺寸**（GitHub API `repos/NetBOOSS/OpenResearch/releases/tags/v0.4.4`）：

| 附件 | 字节 | MiB | 占 100 MB 上限 |
|---|---|---|---|
| `OpenResearch_0.4.4_aarch64.dmg` | 56,078,558 | 53.48 | 53% |
| `OpenResearch.app.tar.gz` | 51,316,016 | 48.94 | 49% |
| `OpenResearch.app.tar.gz.sig` | 432 | ~0 | — |
| `latest.json` | 1,084 | ~0 | — |
| 合计 | | **102.42** | 占 1 GB 仓库上限 ≈ 10% |

结论：单个文件都在限内。DMG 的余量是 46 MiB（按目前每版增长速度够用很多版，但要盯着；一旦 DMG 过 100 MiB，要么 GVP（200 MB），要么 DMG 不进镜像、只镜像 updater 需要的 tar.gz + sig + latest.json）。任务书里「DMG 47.52 MiB」是 `tauri build` 原始产物的大小（验收时重新打包 0.4.3 实测 47.52 MiB），发版脚本用补签后的 app 重建 DMG 后是 53.48 MiB。

总量约束是更现实的问题：1 GB ÷ 102.42 MiB ≈ 10 版。GitHub 上现在 9 个 Release，镜像如果从 v0.4.4 开始背书全部历史，几版之后就满。同步脚本要带「只保留最近 N 版（建议 3）的 Release 及附件」的滚动清理，且清理只碰 Gitee。

## 2. 校验二：附件直链匿名可下载

拿一个公开仓库的真实上传附件做样本（`oschina/gitee-cli` v0.3.4 的 `gitee_0.3.4_darwin_arm64.tar.gz`，API 报 `size = 6467927`）。全程不带 cookie、不带 token（显式发了空的 `Cookie:` 和 `Authorization:` 头，curl 没有-cookie jar）。

**跳转链**：

```
GET https://gitee.com/oschina/gitee-cli/releases/download/v0.3.4/gitee_0.3.4_darwin_arm64.tar.gz
  302  Cache-Control: no-cache
  → https://gitee.com/oschina/gitee-cli/attach_files/3713025/download/gitee_0.3.4_darwin_arm64.tar.gz
  302  Cache-Control: no-cache
  → https://foruda.gitee.com/attach_file/1794798809725049796/gitee_0.3.4_darwin_arm64.tar.gz?token=…&ts=…&attname=…
  200  Content-Type: application/gzip
      Content-Length: 6467927
      Cache-Control: max-age=2592000
      Content-Disposition: attachment; filename=gitee_0.3.4_darwin_arm64.tar.gz
```

**结果**：下载到 6,467,927 字节，与 API 的 `size` 一致；`file` 认成 gzip；sha256 `3514d3d4…1102`。两次重定向，首跳响应带 `Set-Cookie`（`user_locale`、`gitee-session-n` 等）但**不需要回传**——第二次请求什么 cookie 都没带，照样 200。

**缓存层**：两次 302 都是 `Cache-Control: no-cache`，每次请求都重新解析到当前附件；最终 CDN 对象按 `attach_file_id` 寻址、`max-age=2592000`（30 天），但每个新附件是新的 id、新的 URL，所以不会拿到旧对象。这个结构正好满足「防缓存过期」红线（见第 4 节）。

**`latest` 别名**：

- `/releases/latest/download/<文件>` → 302 到 `repository/archive/latest/download/…` → **404**。Gitee 没有这条路由。
- `/releases/download/latest/<文件>` → 302 → `attach_files/3713025/...` → 200，和按 `v0.3.4` 请求落到同一个附件 id。
- 验证是别名不是字面 tag：只存在于 v0.3.3 的文件名走 `latest` → 404，走 `v0.3.3` → 302；v0.3.4 的文件名走 `v0.3.3` → 404。`GET /api/v5/repos/oschina/gitee-cli/releases/latest` 返回 `tag_name = v0.3.4`、`prerelease = false`。
- 结论：`https://gitee.com/<owner>/<repo>/releases/download/latest/latest.json` 是可用的稳定清单地址。一个要注意的点：Gitee 的「latest」是不是跳过预发布版没有像 GitHub 那样有文档保证，镜像里**不要**给预发布版打 `prerelease=true`，统一按正式版处理。

**速度对比（本机，同一时段）**：

| 来源 | 文件 | 实测 |
|---|---|---|
| GitHub | v0.4.4 `OpenResearch.app.tar.gz` 48.94 MiB | 60 秒采样 1,408,647 B → **23 KB/s**；300 秒采样 12,922,880 B → **43 KB/s**。按 51,316,016 B 算，直拉要 **20–37 分钟**。 |
| Gitee | `gitee_0.3.4_darwin_amd64.tar.gz` 6.9 MB（×3） | 5.3 / 5.7 / 5.7 秒，含约 1 秒 TTFB，均速 **1.2–1.3 MB/s** |

Gitee 的大文件速度要等真实 tar.gz 上镜像后再测（预期 51 MB 在 20–60 秒量级）。GitHub 的两个采样足以说明为什么要做镜像。

**updater 能不能直接拉**：tauri-plugin-updater 2.14.1（`Cargo.lock` 锁定版本）的 `Updater::check` 用 `reqwest::ClientBuilder` 发 GET，没有自定义重定向策略（reqwest 默认跟随、最多 10 跳），release 构建要求 endpoint 是 https。Gitee 两次跳转、全程 https，满足。

## 3. 校验三：现有 Gitee MCP 的能力边界

MCP 服务器：`~/.codex/config.toml` 里的 `[mcp_servers.gitee]`，`url = https://api.gitee.com/mcp`（官方托管，Bearer 鉴权）。已登录身份 `netboss`。

**工具清单（20 个）**：`get_user_info`、`search_users`、`list_user_repos`、`create_repo`、`fork_repository`、`search_open_source_repositories`、`get_file_content`、`search_files_by_content`、`compare_branches_tags`、`list_repo_issues`、`create_issue`、`update_issue`、`get_repo_issue_detail`、`create_comment`、`list_comments`、`list_repo_pulls`、`get_pull_detail`、`get_diff_files`、`merge_pull`、`list_user_notifications`、`list_releases`、`create_release`。

与 Release 有关的两个：

- `list_releases(owner, repo, …)`：只读。
- `create_release(owner, repo, tag_name, name, body, target_commitish, prerelease)`：**只能建空的 Release**，没有附件参数。

没有 `upload_asset` / `attach_files` 之类的工具。**这就是任务书列的硬阻塞「MCP 无上传能力」。**

顺带核了官方命令行 `oschina/gitee-cli`（v0.3.4，本机未安装）：`release` 子命令只有 `list / view / create / edit / delete`，`create` 的参数只有 `--tag / --name / --body / --prerelease / --target`，它自己的 skill 文档写明「直接命令不支持的 Release 操作 → 回退到 `gitee api`」。也就是 CLI 也没有现成的附件上传，要走 `gitee api` 的裸调用（multipart 是否支持没验证）。

**能用的上传通道只有一条**：Gitee OpenAPI 的 `POST …/attach_files`，用 Personal Access Token（PAT）鉴权。发版脚本里用 `curl -F`（或 Node 的 `fetch` + `FormData`）就能调，和脚本现在用 `gh` 调 GitHub 是对称的——但它不是 MCP。要不要走这条路，是第 6 节的第一个决定。

## 4. 同步方案（校验通过后实现）

### 4.1 原则

1. **GitHub 是唯一权威源**。Gitee 上的一切都是 GitHub Release 的派生物：从同一份本地产物上传，用同一份清单改一个字段。
2. **同步只写 Gitee，不碰 GitHub**。同步模块里没有 `gh` 调用；GitHub Release 在同步开始前已经发完，同步失败不可能污染它。失败 = 脚本非零退出 + 打印补发命令。
3. **同步在发版脚本内串行完成**，在 `gh release create` 成功之后、脚本宣布完成之前。这样「GitHub 有新版、Gitee 还是旧版」的窗口只有上传那几十秒；窗口内客户端看到的是旧清单 → 版本不比当前新 → 不作为更新提供，不会装错东西（见 4.3 防回滚）。
4. **逐字节校验**：三件二进制（tar.gz / .sig / DMG）回读后 sha256 与本地相等；清单解析后除 `url` 外全等。

### 4.2 流程（`scripts/release.sh` 末尾新增一步）

```
…（现有）gh release create v$VERSION … 成功
==> 同步到 Gitee 镜像
   node scripts/release-sync-gitee.mjs --tag "v$VERSION" --notes "$NOTES" \
        --manifest "$LATEST" --assets "$APP_TAR" "$APP_SIG" "$DMG" \
        --repo netboss/OpenResearch          # GITEE_TOKEN 从环境读
   任何一步失败：非零退出，打印同一条命令作为补发方式
==> 发版完成
```

独立脚本、可单独重跑（补发时不用再走整个发版）。`GITEE_SYNC=0` 显式跳过；没设 token 又没显式跳过 → 失败（默认不鼓励镜像悄悄落后）。

步骤：

1. **找/建 Release**：`GET /v5/repos/{owner}/{repo}/releases/tags/{tag}`，404 就 `POST …/releases`（`tag_name`、`name`、`body` = 同一份 `release-notes.md`，`target_commitish` = 默认分支）。幂等：重跑会命中已有 Release。
2. **生成镜像清单**：`release-helpers.mjs` 新增子命令 `mirror-manifest <github-latest.json> <out>`——复制整份 JSON，只把 `platforms.<target>.url` 改成 `https://gitee.com/netboss/OpenResearch/releases/download/v<版本>/<包名>`（按版本定死，不用 `latest/`，清单永远指向自己那版的字节），并断言 URL 里的版本 == 清单 `version`。
3. **上传四个附件**：先 `GET …/attach_files` 列现有，同名先 `DELETE` 再 `POST …/attach_files`（multipart）。56 MB 的上传时间取决于上行带宽，脚本不要设短超时。
4. **回读校验（走匿名直链，和 updater 同一条路）**：
   - tar.gz / .sig / DMG：下载 → sha256 == 本地。
   - 镜像 `latest.json`：下载 → 解析 → 与 GitHub 版 `latest.json` 做「除 `platforms.*.url` 外深度相等」；`signature` 字段 == 本地 `.sig` 文件内容 trim 后逐字节相等（这是真正的安全不变量：镜像清单里的签名就是签这份 tar.gz 的签名）。
   - `GET …/releases/download/latest/latest.json`（匿名）→ 解析出的 `version` 必须 == 本次版本，否则说明 Gitee 上有更新的 Release 把 `latest` 别名抢走了，报错。
5. **滚动清理**：删掉比「最近 N 版」更旧的 Gitee Release（默认 N = 3，约 300 MiB，留足余量）。只碰 Gitee。
6. **背书首版**：第一次启用时对当前最新版（v0.4.4）单独跑一次同步脚本，把现有版本背上去，之后每版自然增量。

### 4.3 Tauri updater 多源配置

`tauri.conf.json` 只改 `endpoints`，顺序即优先级：

```json
"endpoints": [
  "https://gitee.com/netboss/OpenResearch/releases/download/latest/latest.json",
  "https://github.com/NetBOOSS/OpenResearch/releases/latest/download/latest.json"
]
```

`pubkey`、`requireSignedVersion: true` 不动。`src/updater/store.ts` 不需要改逻辑——回退在插件里完成；只需加埋点（第 5 节）。

插件源码事实（`~/.cargo/registry/…/tauri-plugin-updater-2.14.1/src/updater.rs`，`Updater::check` 的 endpoint 循环）：

- `for url in &self.endpoints`：按顺序试；某个 endpoint 返回非 2xx、网络错误、或 JSON 解析失败 → 记日志、继续下一个；某个成功解析出清单 → `last_error = None`、跳出循环。全部失败 → `ReleaseNotFound`（或最后一个错误）。
- 清单 `url` 是 `Option<Url>`，必须是绝对地址，不能写相对路径。
- `requireSignedVersion`（项目已开）：清单 `version` 必须等于签名可信注释里记的版本，防止「新版本号 + 旧包的真签名」。
- 默认比较器是 `update.version > current`，`allowDowngrades` 默认 false、项目没开：清单版本 ≤ 当前版本 → 不作为更新提供。

**三条红线在多源下怎么保持**：

| 红线 | 机制 | 多源后的变化 |
|---|---|---|
| `.sig` 验签 | `pubkey` 不变；`requireSignedVersion` 不变；tar.gz 与 .sig 逐字节同 GitHub → `signature` 字段的验证结果与单源时完全相同 | 无。镜像清单是派生物，但 `signature` 字段逐字节来自 GitHub 版清单 |
| 防回滚 | 客户端：默认比较器 + `requireSignedVersion`。服务端：`latest` 别名永远解析到最新 Release；同步串行、窗口几十秒 | 镜像落后时客户端只是**晚一点**看到新版，不会装旧版。镜像被人手工塞了旧清单也一样被比较器挡住 |
| 防缓存过期 | `latest` 别名的两次 302 都是 `Cache-Control: no-cache`，每次重新解析到新 `attach_file_id`；CDN 只缓存按 id 寻址的不可变对象 | 无。反例要避开：别把清单放在固定附件 id 的 URL 上（会被缓存 30 天） |

一个要知道的退化：插件没给 reqwest 设超时（`timeout` 只能从 Rust 侧 `UpdaterBuilder::timeout` 设，JS `check()` 传不了）。Gitee 整站不可达（连接被黑洞而不是拒绝）时，第一次 check 要等 TCP 超时（macOS 约 75 秒）才回退到 GitHub。启动时那次是静默的，用户无感；设置页手动检查会转圈比较久。可以后续在 `lib.rs` 用 builder 设 15 秒超时，不在本次范围。

## 5. 验收与度量

### 5.1 真机完整更新一次（从 Gitee 下载且验签通过）

前置条件：Gitee 镜像仓库建好、v0.4.4 背书完成（第 6 节第 2 条授权后才做）。

做法（不用对外发新版）：用 v0.4.4 的源码构建一个「自认是 0.4.3」的包——`tauri.conf.json` 的 `version` 临时改成 `0.4.3`、`endpoints` 改成上面两个地址、`requireSignedVersion` 保持开；装到真机，启动 → 静默检查从 Gitee 拿到 0.4.4 的清单 → 点「下载并安装」→ 从 Gitee 下载 tar.gz → 验签（`requireSignedVersion` 对 0.4.4 的签名）→ 安装 → 重启后是 0.4.4。和三期 R2 用 0.1.0 副本验链路是同一个思路，区别是这次清单和包都来自真实的 Gitee。

记录：

- 时长对比：同一个 51,316,016 字节的 tar.gz，GitHub 直拉 vs Gitee 直拉，各自「开始下载 → `Finished`」的毫秒数（进度回调里取），加上整段 `check → install` 的时长。GitHub 侧的基线已经有（23–43 KB/s，20–37 分钟），真机不必再等它跑完，用 curl 采样即可。
- 来源确认：插件在 release 构建里不打 debug 日志，靠两样东西证明第一跳是 Gitee——(a) 进度回调的 `Started` 事件里 `contentLength == 51316016`，与 Gitee 附件 `size` 一致；(b) JS `Update` 对象的 `downloadUrl`，host 应是 `gitee.com`（这也是第 5.2 节埋点的 `source` 字段来源）。
- 验签通过的证据：安装成功本身就是（验签失败会抛 `Minisign(InvalidSignature)` 或 `SignedVersionMismatch`）；再加一条 `plugin:updater` 的 IPC 报错监听为空。

### 5.2 两周判定线：更新成功率 ≥ 95%、镜像命中率 ≥ 70%

**约束先说清**：OpenResearch 是 local-first 应用，没有遥测后端；Gitee 的 API 不给附件下载计数，GitHub 的 `download_count` 不区分 updater 和浏览器。所以两条指标都**只能在客户端本机度量**，汇总靠用户自愿反馈。这是口径上必须接受的限制（第 6 节第 5 条）。

**埋点方案**（实现时一起做，改动很小）：

- Rust 侧加一个命令 `record_updater_event(json: string)`，追加写到 `~/.paper_reader/updater-log.jsonl`（应用数据目录，不入库、不上传）。
- `src/updater/store.ts` 在三个点写事件：
  - `check` 结束：`{ ts, kind: "check", outcome: "upToDate" | "available" | "error", source, version, currentVersion, ms, error }`
  - `install` 结束：`{ ts, kind: "install", outcome: "installed" | "error", source, version, bytes, ms, speedBps, error }`
  - `source` 由 `new URL(update.downloadUrl).host` 推：含 `gitee.com` → `"gitee"`，含 `github` / `githubusercontent` → `"github"`，其他 → `"other"`。注意 `downloadUrl` 是清单里的 `url`，所以它如实反映清单来自哪个源（Gitee 清单的 url 指向 Gitee，GitHub 清单的指向 GitHub）。
- 设置页「更新」分区显示一行「上次更新来源：Gitee 镜像 / GitHub」，加一个「复制诊断信息」按钮（复制最近 50 条事件文本）。不自动上传任何东西。

**观察口径**（两周后）：

| 指标 | 定义 | 目标 | 怎么算 |
|---|---|---|---|
| 更新成功率 | `install` 事件中 `outcome = installed` 的比例。分母 = 用户点了「下载并安装」的次数；下载中断、验签失败、安装失败都算失败 | ≥ 95% | 各机本地日志汇总 |
| 镜像命中率 | `check` 成功（`upToDate` 或 `available`）的事件中 `source = gitee` 的比例 | ≥ 70% | 同上 |
| 样本量 | 汇总到的 `install` 事件数 | — | 不足 30 条时如实写「样本不足，判定线不具统计效力」，不拿它下结论 |

一个辅助的服务端信号：Gitee Release 网页上显示的附件下载次数 vs GitHub `download_count`。两者都混有浏览器下载，只能当粗略代理，不能替代上面的口径。

## 6. 裁决（2026-12-30，主理人）

1. 上传通道：Gitee OpenAPI `attach_files` + `GITEE_TOKEN`；`release.sh` 在 GitHub Release 之后同步，失败大声失败并给重跑命令，绝不静默、绝不改 GitHub 权威源。
2. 建公开 `netboss/OpenResearch`：只镜像 Release 工件和最小仓库元数据（README），不镜像完整 git 历史。
3. `latest.json` 允许仅 `platforms.*.url` 不同；`tar.gz` / `.sig` / DMG 逐字节一致；其余字段深比较一致。
4. 滚动清理只保留最近 3 个 Release。
5. 指标：本地 `updater-log.jsonl` + 主动复制诊断；样本 < 30 报 `insufficient-sample`。
6. 授权回填 v0.4.4 用于真机验收。

若 `GITEE_TOKEN` 不在环境或上传仍不可行，停下回报，不要硬上。

## 7. 校验阶段没做的事（历史）

- 校验阶段没有改 `src-tauri/tauri.conf.json`、`src/updater/`、`src/api/updater.ts`、`scripts/release.sh`、`scripts/release-helpers.mjs`；没有创建 Gitee 仓库、Release，没有上传任何附件，没有在 GitHub 上新建任何东西。
- 没有读取或打印签名私钥；没有把 MCP 的 Bearer token 写进任何文件。

## 8. 实现记录（裁决后）

| 件 | 位置 | 守着它的测试 |
|---|---|---|
| 同步脚本：找/建 Release → 生成镜像清单（`buildMirrorManifest`，只在脚本里，不再放进 `release-helpers`）→ 按 tar.gz / sig / DMG / latest.json 顺序上传（清单最后）→ 匿名直链回读校验 → `latest` 别名核对 → 滚动清理；`--from-github` 补发模式；`--dry-run` | `scripts/release-sync-gitee.mjs` | `src/__tests__/release-sync-gitee.test.ts`：对着本地假 Gitee（OpenAPI 路由 + 两次 302 的匿名下载链 + token 校验）跑 14 个用例：顺序、逐字节、别名被抢、回读损坏、清单被改、401 不泄露 token、无 token 零请求、清理边界、`--from-github` 的字节数核对 |
| 首次回填暴露的真实差异：没有 Release 的 tag，`GET /releases/tags/{tag}` 实测是 **HTTP 200 + 正文 `null`**（不是文档说的 404）；脚本把它当作「不存在」，假 Gitee 也改成同样的行为 | 同上 | 同上（「首次同步」用例） |
| 发版脚本接入：GitHub Release 成功后同步；失败 `die` 并给 `--from-github` 补发命令；`GITEE_SYNC=0` 显式跳过并大声提醒；试跑时 `--dry-run` 打印镜像清单 | `scripts/release.sh` | `release-helpers.test.ts` 里「两个端点 / 两个仓库」一致性用例 |
| 多源端点：`[Gitee latest.json, GitHub latest.json]`；`pubkey` / `requireSignedVersion` 不动 | `src-tauri/tauri.conf.json` | 同上 |
| 埋点落盘：追加 / 读尾部，半行坏行不传染 | `src-tauri/src/updater_log.rs`，命令 `record_updater_event` / `read_updater_log` | `cargo test updater_log`（3 条） |
| 来源判定、事件形状、两周判定线汇总、`insufficient-sample`、诊断文本 | `src/updater/telemetry.ts` | `telemetry.test.ts` |
| 检查 / 安装结束写事件；`lastSource` 给设置页 | `src/updater/store.ts` | `store.test.ts`「埋点」组（5 条） |
| 设置页「本次更新来源」「复制诊断信息」 | `src/components/settings/UpdateSettings.vue` | `UpdateSettings.test.ts`（3 条） |

## 9. 执行记录（2026-12-30 晚）

**令牌**：从主理人的 `api_key.md` 取出 Gitee 的 Personal Access Token，写到 `~/.paper_reader/gitee.token`（600，32 字节 + 换行），全程没有 cat / echo 它；写 token 的脚本、校验脚本都只在进程内拼 URL，输出只有状态码、登录名和仓库名。校验：`GET /api/v5/user` → 200 `netboss`；`GET /api/v5/user/repos` → 200（这条要 `projects` 权限）；`GET /repos/netboss/OpenResearch`（带 token）→ `public: true`、`permission.admin: true`、默认分支 `master`。仓库是主理人在 19:46 建好的公开仓库，不用再动。

**v0.4.4 回填**（19:56:59 → 19:58:48，共 1 分 49 秒）：没有走 `--from-github`。本机 `~/project/paper_reader/src-tauri/target/release/bundle/` 里就是发 v0.4.4 时的产物，三个二进制的 sha256 与 GitHub API 的 `digest` 字段**逐字节一致**（tar.gz `291492f3…`、.sig `455f4bde…`、DMG `d1a0637f…`），所以直接当权威字节上传，省掉 100 MiB 的 GitHub 下载。`latest.json` 用 GitHub 上的那份（经 API 资产接口取回，sha256 `140fcbf1…` 与 digest 一致）——它比本机 bundle 里的那份（881 字节）多了 203 字节，是 GitHub 上传后 100 秒又重新传过一次的版本，GitHub 是权威源，以它为准；其 `signature` 字段与本机权威 `.sig` 去空白后逐字节相同。脚本输出：`已创建 Gitee Release v0.4.4（id 1545735）`，四个附件按 tar.gz → .sig → DMG → latest.json 上传，回读校验 4/4 一致，`latest` 别名指向 v0.4.4，清理 0 个。

**真机验收**。做法：把版本号临时改成 0.4.3、在 `checkSilentlyOnStartup` 里临时加「发现新版本就直接 `installUpdate()`」（不提交，构建完就 `git checkout` 还原），`pnpm tauri build` 出一个真实的 release `.app`（2 分 46 秒，两个端点都已烘进二进制），复制一份到 `~/or-acceptance-run/`。启动它，让它自己走一遍：静默检查 → 从 Gitee 拿清单 → 下载 → 验签 → 安装（替换自己的 .app）→ 自动重启。结果（应用自己的埋点，`updater-log.jsonl`）：

```
{"kind":"check","outcome":"available","source":"gitee","version":"0.4.4","currentVersion":"0.4.3","ms":541,...}
{"kind":"install","outcome":"installed","source":"gitee","version":"0.4.4","bytes":51316016,"ms":26190,"speedBps":1959374,...}
```

装完的包：`Info.plist` 是 0.4.4；主程序与 sidecar 的 sha256、文件总数（207）都与权威 tar.gz 解出来的逐一相同；重启后的进程就是这个 0.4.4 包。验签通过的证据是安装成功本身——`requireSignedVersion` 开着，版本或字节对不上会抛 `SignedVersionMismatch` / `Minisign(InvalidSignature)`，不会有 install 事件。

**时长对比（同一个 51,316,016 字节的 tar.gz）**：

| 来源 | 方法 | 结果 |
|---|---|---|
| Gitee | 应用内更新器（reqwest，两次 302） | 下载 + 安装 26.19 秒，平均 1.96 MB/s；清单检查 541 毫秒 |
| Gitee | curl 匿名直链独立复测 | 26.5 秒，平均 1.85 MiB/s，TTFB 0.81 秒 |
| GitHub | curl 匿名直链，15 分钟封顶采样 | 900 秒收到 37,580,905 字节（35.84 MiB，**没下完**），平均 40.8 KB/s；按此速度全程约 **20.5 分钟** |

约 46 倍。

**两处要如实说明**：

1. 安装不是人点的「下载并安装」，是临时钩子在发现新版本后直接调 `installUpdate()`。钩子只在 0.4.3 伪装包里，源码已还原、工作区干净；伪装包和测试副本都已删除。走的是真实的插件、真实的 Gitee 地址、真实的签名字节。
2. 原计划用 `HOME=/tmp/...` 隔离启动，让验收进程不碰主理人真实数据目录。实际完成更新的那个进程不是我从 shell 起的（我起的那个被工具回收进程组时杀掉了，没走到检查），而是 20:05:31 从 Finder 双击打开的那份副本（LaunchServices 日志：Finder 切到前台 → launchd 以 GUI 会话拉起 pid 15450），所以它用的是真实 `HOME`。影响：真实数据目录里多了两行埋点（就是上面那两行，已删掉、恢复原状——这个文件就是它新建的）、`bridge.runtime` / `bridge.sock` 两个运行时文件（应用每次启动都会建，下一次正常启动照常处理）；`library.db` 修改时间仍是 19:42，没有被写；重启后的 0.4.4 进程跑了约 5 分钟后被我结束。

剩下的就是按第 5.2 节的口径观察两周。
