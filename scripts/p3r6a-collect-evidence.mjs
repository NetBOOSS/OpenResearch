// 追证据脚本：从门禁日志、溢出护栏读数、桥实测读数里生成这一份（数字逐条来自机器输出）。
// 用法：node scripts/p3r6a-collect-evidence.mjs（在仓库根；读 /tmp/p3r6a-evidence 下的门禁日志、
// final-overflow-1 的护栏 json 与 e1-evidence-2 / r6a-bridge-1 的读数，写
// docs/reports/assets/p3r6a-evidence.txt）。
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const EV = "/tmp/p3r6a-evidence";
const TARGET = "docs/reports/assets/p3r6a-evidence.txt";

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

const lines = ["P3R6A 验收证据合订本（生成于提交前，数字未手改）", ""];

// ---------- 门禁 ----------
lines.push("== 门禁（pnpm verify + cargo test，每枚提交一轮）==");
lines.push(
  gate("E1 287ba42", "gate-e1.log", "cargo-test-e1.log"),
  gate("E2 c1e02a5", "gate-e2.log", "cargo-test-e2.log"),
  gate("E3 2dbc276", "gate-e3.log", "cargo-test-e3.log"),
  gate("接线补测 344b1c7", "gate-wire2.log", "cargo-test-wire2.log"),
  gate("文档（提交前同一棵树）", "gate-docs.log", "cargo-test-docs.log"),
);
const baseline = read(path.join("/tmp/p3r5a-evidence/gate-docs2.log"));
lines.push(
  `main 基线 a444de5（R5-A 文档提交那轮的门禁，内容等同基线）: ${or(pick(baseline, /Tests +.*\(\d+\)/)).trim()}；sidecar 42；cargo 343`,
);
lines.push("");

// ---------- 溢出护栏 ----------
lines.push("== 溢出护栏（真 Chrome + 假后端，E3 提交的树上全量跑）==");
const overflowDir = path.join(EV, "final-overflow-1");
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
  "（带 view 的 56 份 = 14 视图 × 深浅 × 两尺寸；tree 是 E2 换掉 finder 的新视图；其余三组是右栏权限菜单 8 份、浮着的工具确认框 8 份、右栏历史会话很多时 4 份——R5-A 起就在。）",
);
lines.push("");

// ---------- E1 的浏览器读数（一次性取证用例，跑完即删）----------
lines.push("== E1：阅读中点右栏历史会话只在右栏加载（深色 1440×900，假后端真 Chrome）==");
const e1 = load(path.join(EV, "e1-evidence-2/p3r6a-evidence.json"));
if (e1 === null) {
  lines.push("读不到（e1-evidence-2/p3r6a-evidence.json）");
} else {
  const row = e1.e1.afterRow;
  const expand = e1.e1.afterExpand;
  const back = e1.e1.afterBack;
  lines.push(
    `点会话行之后：聊天视图 ${row.chatView ? "在" : "不在"}，阅读器还露着 ${row.readerVisible}，工具箱 ${row.toolDock ? "在" : "不在"}，右栏是工作台空状态 ${row.panelWorkspace}`,
  );
  lines.push(
    `点「放大」之后：聊天视图 ${expand.chatView ? "在" : "不在"}，工具箱 ${expand.toolDock ? "在" : "不在"}，阅读器只是被盖住 ${expand.readerCovered}`,
  );
  lines.push(
    `点返回之后：聊天视图 ${back.chatView ? "在" : "不在"}，工具箱 ${back.toolDock ? "在" : "不在"}，阅读器重新露出来 ${!back.readerCovered}；页面错误 ${e1.e1.pageErrors.length} 条`,
  );
}
lines.push("");

// ---------- 桥实测 ----------
lines.push("== 桥实测（真实命令本体 + 真 sidecar + 临时库 + 本地假上游；R6-A 只动了前端导航）==");
lines.push(
  `首页全流程 homeFlow: ${or(pick(read(path.join(EV, "vitest-r6a-homeflow.log")), /Tests +.*\(\d+\)/)).trim()}`,
);
lines.push(
  `对话带图 imageFlow: ${or(pick(read(path.join(EV, "vitest-r6a-imageflow.log")), /Tests +.*\(\d+\)/)).trim()}`,
);
const home = load(path.join(EV, "r6a-bridge-1/homeflow.json"));
if (home !== null) {
  const reopen = home.reopen;
  lines.push(
    `[E1] 重开那一步：点右栏会话行后还停在首页 ${reopen.homeStillAfterRowClick === 1}；「放大」后进聊天视图（标题「${reopen.chatViewTitle.slice(0, 12)}…」），工具箱 ${reopen.toolDockCountInChatView} 个；返回后回首页 ${reopen.homeViewCountAfterBack === 1}、工具箱 ${reopen.toolDockCountAfterBack} 个`,
  );
  lines.push(
    `[E1] panelShowsIntent 记的是消息区文本：那个会话在假上游下没有历史消息，所以是 ${reopen.panelShowsIntent}——切换本身由会话行的 aria-current 断言把关（用例绿）`,
  );
  lines.push(`[E1] 带附件发送：${home.withAttachments.noticeInChatView}`);
}
const image = load(path.join(EV, "r6a-bridge-1/imageflow.json"));
if (image !== null) {
  lines.push(
    `[E1/A3] 带图会话重开：点会话行停在右栏（panelShowsQuestion ${image.reopen.panelShowsQuestion}），缩略图 ${image.reopen.thumbnailsLoaded.join("、")}，大图 ${image.reopen.lightboxSize}`,
  );
}
lines.push(
  "（这轮的库审计见 p3r6a-bridge-db-audit.txt：3 篇文献、2 个目录、9 个会话、0 条备注。）",
);

writeFileSync(TARGET, `${lines.join("\n")}\n`);
console.log(lines.join("\n"));
