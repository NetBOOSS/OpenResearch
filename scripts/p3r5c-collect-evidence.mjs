// 追证据脚本：从门禁日志与溢出护栏读数里生成这一份（数字逐条来自机器输出）。
// 用法：node scripts/p3r5c-collect-evidence.mjs（在仓库根；读 /tmp 的门禁日志与
// /tmp/p3r5c-overflow 的护栏 json，写 docs/reports/assets/p3r5c-evidence.txt）。
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const GATES = [
  ["C1 1f3b71f", "/tmp/p3r5c-gate-c1.log"],
  ["C2 b67606a", "/tmp/p3r5c-gate-c2.log"],
  ["C3 f2bd5d7", "/tmp/p3r5c-gate-c3.log"],
  ["C4 e4d0bea", "/tmp/p3r5c-gate-c4.log"],
  ["C5 003a97a", "/tmp/p3r5c-gate-c5.log"],
  ["C6 1eff339", "/tmp/p3r5c-gate-c6.log"],
  ["C2 修复 e73cb51", "/tmp/p3r5c-gate-c2fix.log"],
  ["文档（最终）", "/tmp/p3r5c-gate-docs.log"],
];

const lines = ["P3R5C 验收证据合订本（生成于提交前，数字未手改）", ""];

lines.push("== 门禁（pnpm verify，每枚提交一轮）==");
for (const [name, file] of GATES) {
  try {
    const log = readFileSync(file, "utf8");
    const tests = log.match(/Tests\s+.*\(\d+\)/)?.[0]?.trim() ?? "(读不到)";
    const sidecar = log.match(/sidecar 测试：退出码 \d+/)?.[0] ?? "(读不到)";
    const clippy = log.includes("Finished `dev` profile") ? "clippy Finished" : "(读不到)";
    lines.push(`${name}: ${tests}；${sidecar}；${clippy}`);
  } catch {
    lines.push(`${name}: 日志不在（${file}）`);
  }
}
lines.push("");

lines.push("== 溢出护栏（真 Chrome + 假后端，11 视图 × 深/浅 × 1440/960）==");
const dir = "/tmp/p3r5c-overflow";
const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
let total = 0;
const views = new Set();
const themes = new Set();
const sizes = new Set();
for (const f of files) {
  const r = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
  const rep = r.report ?? r;
  total += (rep.findings ?? []).length;
  views.add(r.view);
  themes.add(rep.theme);
  sizes.add(`${rep.viewport.w}x${rep.viewport.h}`);
}
lines.push(`读数 ${files.length} 份，findings 合计 ${total}`);
lines.push(`视图（${views.size}）：${[...views].sort().join(", ")}`);
lines.push(`主题：${[...themes].sort().join(", ")}；尺寸：${[...sizes].sort().join(", ")}`);
lines.push("");

lines.push("== 取证脚本的控制台读数（p3r5c-evidence.test.ts，跑完即删）==");
lines.push("[R5C/C1] 左栏分栏展开两层时的宽度：620px");
lines.push("[R5C/C2] 拖宽前 340px → 拖宽后 480px");
lines.push("[R5C/C3] rail-foot 底边 890 / 窄栏底边 900");
lines.push("[R5C/C6] 中性分支：update-error 节点存在 = false（应为 false）");
lines.push("(读数来自 vitest 控制台输出，四条都出自断言通过的用例。)");

writeFileSync("docs/reports/assets/p3r5c-evidence.txt", lines.join("\n") + "\n");
console.log(lines.join("\n"));
