/**
 * 冷启动计时：把命令跑 N 次，每次量「进程创建到退出」的毫秒数，打印成空格分隔的一行。
 * 用法：node measure.mjs --runs 5 -- <命令> [参数…]
 */
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";

const args = process.argv.slice(2);
// --runs N 或 --runs=N；其余是要跑的命令（开头的 -- 可省）。
let runs = 5;
const command = [];
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--runs" && args[index + 1] !== undefined) {
    runs = Number(args[index + 1]);
    index += 1;
  } else if (args[index].startsWith("--runs=")) {
    runs = Number(args[index].slice("--runs=".length));
  } else {
    command.push(args[index]);
  }
}
if (command[0] === "--") command.shift();
if (!command.length || !Number.isInteger(runs) || runs < 1) {
  console.error("用法：node measure.mjs --runs N -- <命令> [参数…]");
  process.exit(2);
}

const times = [];
for (let index = 0; index < runs; index += 1) {
  const started = performance.now();
  const status = spawnSync(command[0], command.slice(1), { stdio: "ignore" });
  if (status.error || status.status !== 0) {
    console.error(
      `第 ${index + 1} 次运行失败：${status.error?.message ?? `exit ${status.status}`}`,
    );
    process.exit(1);
  }
  times.push(Math.round(performance.now() - started));
}
console.log(times.join(" "));
