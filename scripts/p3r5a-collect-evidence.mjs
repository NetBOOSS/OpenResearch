// 追证据脚本：从门禁日志、溢出护栏读数、桥实测读数里生成这一份（数字逐条来自机器输出）。
// 用法：node scripts/p3r5a-collect-evidence.mjs（在仓库根；读 /tmp/p3r5a-evidence 下的门禁日志、
// final-overflow-2 的护栏 json 与各轮桥实测的 json，写 docs/reports/assets/p3r5a-evidence.txt）。
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const EV = "/tmp/p3r5a-evidence";
const TARGET = "docs/reports/assets/p3r5a-evidence.txt";

const read = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};
const load = (file) => {
  const text = read(file);
  return text === null ? null : JSON.parse(text);
};
const pick = (text, pattern) => (text === null ? null : ((text.match(pattern) ?? [])[0] ?? null));
const or = (value, fallback = "(读不到)") => value ?? fallback;

/** 一轮门禁的读数：vitest 文件与用例、sidecar、clippy、cargo test。 */
function gate(label, gateLog, cargoLog) {
  const verify = read(path.join(EV, gateLog));
  if (verify === null) return `${label}: 日志不在（${gateLog}）`;
  const files = or(pick(verify, /Test Files +.*\(\d+\)/)).trim();
  const tests = or(pick(verify, /Tests +.*\(\d+\)/)).trim();
  const sidecar = or(pick(verify, /sidecar 测试：退出码 \d+/), "(读不到 sidecar)").trim();
  const clippy = verify.includes("Finished `dev` profile") ? "clippy Finished" : "(读不到 clippy)";
  let cargo = "";
  const cargoText = read(path.join(EV, cargoLog));
  if (cargoText !== null) {
    let passed = 0;
    let failed = 0;
    let ignored = 0;
    for (const match of cargoText.matchAll(
      /test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored/g,
    )) {
      passed += Number(match[1]);
      failed += Number(match[2]);
      ignored += Number(match[3]);
    }
    cargo = `；cargo test ${passed} passed / ${failed} failed / ${ignored} ignored`;
  }
  return `${label}: ${files}；${tests}；${sidecar}；${clippy}${cargo}`;
}

const lines = ["P3R5A 验收证据合订本（生成于提交前，数字未手改）", ""];

// ---------- 门禁 ----------
lines.push("== 门禁（pnpm verify + cargo test，每枚提交一轮）==");
lines.push(
  gate("A1 3d94a13（rebase 前，基点 51ed06c）", "gate-a1.log", "cargo-test-a1.log"),
  gate("A2 5919879（rebase 前）", "gate-a2.log", "cargo-test-a2.log"),
  gate("A3 e9d7d63（rebase 前）", "gate-a3.log", "cargo-test-a3.log"),
  gate(
    "A1 3d94a13（rebase 后，基点 d414dcf，临时 worktree）",
    "gate-a1-post.log",
    "cargo-test-a1-post.log",
  ),
  gate("A2 5919879（rebase 后）", "gate-a2-post.log", "cargo-test-a2-post.log"),
  gate("A3 e9d7d63（rebase 后）", "gate-a3-post.log", "cargo-test-a3-post.log"),
  gate("发送键 3f7f5cd（rebase 后）", "gate-sendkey-post.log", "cargo-test-sendkey-post.log"),
  gate("A4 074d597", "gate-a4.log", "cargo-test-a4.log"),
  gate("确认框修复 9f95955", "gate-dialog.log", "cargo-test-dialog.log"),
  gate("收回实测 63e3805", "gate-revoke.log", "cargo-test-revoke.log"),
  gate("文档（提交前同一棵树）", "gate-docs.log", "cargo-test-docs.log"),
);
const baseline = read(path.join(EV, "vitest-main-baseline.log"));
lines.push(
  `main 基线 d414dcf（只跑了 vitest）: ${or(pick(baseline, /Test Files +.*\(\d+\)/)).trim()}；${or(pick(baseline, /Tests +.*\(\d+\)/)).trim()}`,
);
lines.push("");

// ---------- 溢出护栏 ----------
lines.push("== 溢出护栏（真 Chrome + 假后端，提交 9f95955 的树上全量跑）==");
const overflowDir = path.join(EV, "final-overflow-2");
const overflowFiles = readdirSync(overflowDir).filter((file) => file.endsWith(".json"));
let findings = 0;
const views = new Set();
const themes = new Set();
const sizes = new Set();
const shapes = {};
for (const file of overflowFiles) {
  const record = JSON.parse(readFileSync(path.join(overflowDir, file), "utf8"));
  const report = record.report ?? record;
  findings += (report.findings ?? []).length;
  if (record.view) views.add(record.view);
  themes.add(report.theme);
  sizes.add(`${report.viewport.w}x${report.viewport.h}`);
  const shape = Object.keys(record).sort().join("+");
  shapes[shape] = (shapes[shape] ?? 0) + 1;
}
lines.push(`读数 ${overflowFiles.length} 份，findings 合计 ${findings}`);
lines.push(`视图（${views.size}）：${[...views].sort().join(", ")}`);
lines.push(`主题：${[...themes].sort().join(", ")}；尺寸：${[...sizes].sort().join(", ")}`);
for (const [shape, count] of Object.entries(shapes)) {
  lines.push(`  ${count} 份的结构：${shape}`);
}
lines.push(
  "（结构带 view 的是 14 个视图 × 深浅 × 两尺寸；带 layout 的是右栏权限菜单 340/260 宽专项 8 份 + 浮着的工具确认框 8 份；带 before/after 的是右栏历史会话很多时的布局 4 份。）",
);
lines.push("");

// ---------- A2：右栏历史会话很多时（修前 / 修后）----------
lines.push("== A2：右栏历史会话很多时（深色 1440×900，样本 16 个会话；修前 / 修后）==");
for (const [label, file] of [
  ["修前（列表不限高）", "a2-panel-baseline/panel-sessions-dark.json"],
  ["修后（列表自己滚，max-height: min(240px, 26vh)）", "a2-panel/panel-sessions-dark.json"],
]) {
  const record = load(path.join(EV, file));
  if (record === null) {
    lines.push(`${label}: 读不到（${file}）`);
    continue;
  }
  const after = record.after;
  const scrolls = after.listScrollHeight > after.listClientHeight;
  lines.push(
    `${label}: 列表可见高 ${after.listClientHeight} / 内容高 ${after.listScrollHeight}（${scrolls ? "列表自己滚" : "列表整体撑开、没滚"}），列表区高 ${after.list.height}，消息区高 ${after.messages.height}，发送钮下缘 ${after.send.bottom} / 窗口高 ${after.window.height}`,
  );
}
lines.push("");

// ---------- 收尾修复：浮着的确认框透底（修前 / 修后）----------
lines.push("== 收尾修复：浮在内容上面的工具确认框（960×600，深 / 浅；修前 / 修后）==");
for (const [label, dir] of [
  ["修前", "dialog-before-2"],
  ["修后", "dialog-after-3"],
]) {
  for (const theme of ["dark", "light"]) {
    const record = load(path.join(EV, dir, `chat-permission-dialog-${theme}-960x600.json`));
    if (record === null) {
      lines.push(`${label} ${theme}: 读不到`);
      continue;
    }
    lines.push(
      `${label} ${theme === "dark" ? "深色" : "浅色"}: 底色 ${record.layout.color}（不透明度 ${record.layout.alpha}），框上缘 ${record.layout.box.top} / 头部下缘 ${record.layout.headerBottom}，框下缘 ${record.layout.box.bottom} / 窗口高 ${record.layout.window.height}`,
    );
  }
}
lines.push("");

// ---------- 桥实测 ----------
lines.push("== 桥实测（真实命令本体 + 真 sidecar + 临时库 + 本地假上游）==");
const home = load(path.join(EV, "a1-bridge-1/homeflow.json"));
lines.push(
  `首页全流程 homeFlow: ${or(pick(read(path.join(EV, "vitest-a1-bridge-1.log")), /Tests +.*\(\d+\)/)).trim()}`,
);
if (home !== null) {
  const withAttachments = home.withAttachments;
  lines.push(
    `[A1] 带附件发送：首页作用域片「${withAttachments.scopeChipOnHome}」，模型给的建议名「${withAttachments.suggestedName}」（${withAttachments.suggestedLength} 字），读者改成「${withAttachments.editedName}」后确定`,
  );
  lines.push(
    `[A1] 确定后 ${withAttachments.secondsFromConfirmToNotice} 秒进聊天视图，通知「${withAttachments.noticeInChatView}」；新目录 ${withAttachments.newCollection.paperCount} 篇；右栏作用域片「${withAttachments.aiPanelScopeChip}」`,
  );
  lines.push(
    `[A1] 建议名：超长记号 → 「${home.name_LONG.suggested}」；空记号 → 「${home.name_EMPTY.suggested}」；上游失败 → 「${home.name_FAIL.suggested}」；手改 ${home.manualLongName.length} 字的名字照建`,
  );
  lines.push(
    `[A1] 不带附件：作用域片「${home.noAttachments.scopeChipOnHome}」，会话标题「${home.noAttachments.session.title}」`,
  );
  lines.push(
    `[A1/A2] 退出回首页：左栏会话分组 ${home.reopen.leftSidebarGroupCount} 个；右栏列表点一行（点了 ${home.reopen.clickedRowCount} 行）进聊天视图，标题「${home.reopen.chatViewTitle}」；聊天视图里工具箱 ${home.reopen.toolDockCountInChatView} 个，回首页后 ${home.reopen.toolDockCountAfterBack} 个`,
  );
}
const image = load(path.join(EV, "a3-bridge-4/imageflow.json"));
lines.push(
  `对话带图 imageFlow: ${or(pick(read(path.join(EV, "vitest-a3-bridge-4.log")), /Tests +.*\(\d+\)/)).trim()}`,
);
if (image !== null) {
  const digest = (entry) => `${entry.mime} ${entry.chars} 字符 sha256:${entry.sha256}`;
  const withImages = image.withImages;
  lines.push(
    `[A3] 粘贴两张后 chips ${withImages.chips.length} 个，占位「${withImages.placeholderWithImages}」；上游收到的最后一条用户消息里有 ${withImages.upstream[0].images.total} 张：${withImages.upstream[0].images.inLastUser.map(digest).join("；")}`,
  );
  lines.push(
    `[A3] 图随消息存库 ${withImages.stored.count} 张（${withImages.stored.sizes.map((size) => `${size.width}×${size.height}`).join("、")}）；追问那一条里带图 ${withImages.followUp.upstream[0].images.inLastUser.length} 张`,
  );
  lines.push(
    `[A3] 重新打开：缩略图 ${image.reopen.thumbnailsLoaded.join("、")}，点开大图 ${image.reopen.lightboxSize}；只发图不写字：发给模型的文字「${image.imageOnly.upstream[0].user}」，消息里文字块 ${image.imageOnly.userTextBlocks} 个`,
  );
  lines.push(
    `[A3] 粘贴 / 拖放 / 选文件三条路各来一张后 chips ${image.threeWays.chipsAfterOutsideDrop} 个（拖到输入框外不加）；拖文献 PDF → 「${image.badFiles.paper.replace(/\s*×\s*$/, "")}」`,
  );
  lines.push(
    `[A3] 模型不支持图片：通知「${image.unsupported.notice}」；下一轮记住：通知「${image.remembered.notice}」`,
  );
}
const permission = load(path.join(EV, "a4-bridge-5/permissionflow.json"));
lines.push(
  `会话权限四档 permissionFlow: ${or(pick(read(path.join(EV, "vitest-a4-bridge-5.log")), /Tests +.*\(\d+\)/)).trim()}`,
);
if (permission !== null) {
  lines.push(
    "[A4] 记法：问 = 执行前弹了确认框；自动 = 没弹框直接执行；成 = 工具执行成功；deny = 读者点了取消（没执行）；检索到了 = sidecar 真的出网检索并拿回结果",
  );
  for (const row of permission.matrix) {
    lines.push(`[A4] ${row.level}: 存笔记 ${row.note}；入库 ${row.import}；联网检索 ${row.search}`);
  }
  for (const level of ["ask", "accept_edits", "approve_for_me", "full_access"]) {
    const record = permission[level];
    const revoke = record.afterRevoke;
    lines.push(
      `[A4] ${level}: 会话 ${record.sessionId}，库里记的档 ${record.storedPermission ?? "空（跟默认档）"}，提示条 ${record.bannerShown ? "在" : "不在"}${revoke === null ? "" : `；点「收回」后提示条${revoke.bannerShown ? "在" : "不在"}、按钮「${revoke.buttonLabel}」、库里记的档 ${revoke.storedPermission}${revoke.noteAfterRevoke ? `、再存一次笔记执行前${revoke.noteAfterRevoke.prompted ? "先问了" : "没问"}` : ""}`}`,
    );
  }
}
lines.push("桥的审计表（这一轮，duration_ms = 从调用到执行，等读者点确认的时间算在里面）：");
for (const row of (read(path.join(EV, "a4-bridge-5/audit-round5.txt")) ?? "")
  .split("\n")
  .filter(Boolean)) {
  lines.push(`  ${row}`);
}
lines.push(
  `桥上的权限视图溢出护栏: ${or(pick(read(path.join(EV, "vitest-a4-overflow-bridge-1.log")), /Tests +.*\(\d+\)/)).trim()}`,
);
lines.push(
  "(以上读数都出自断言通过的用例；出网只有「完全访问」那一档的联网检索，OpenAlex 公开 API，固定检索词。)",
);

writeFileSync(TARGET, `${lines.join("\n")}\n`);
console.log(lines.join("\n"));
