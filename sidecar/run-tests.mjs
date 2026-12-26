// sidecar 测试的入口：给整个运行加一道总时限。
//
// 为什么要它：Node 测试器的 --test-timeout 只能把超时的用例「记成失败」，用例里还在跑的等待循环
// 会让测试进程不退出，整个运行照样挂死。三期 R2 之前没装依赖的工作区就是这样：mcp-serve 的用例
// 起了子进程、等回复，子进程一起动就死，于是无限等待，pnpm test 永远不结束（那批用例已删）。
//
//   每个用例 60 秒超时（下面传给 Node 测试器）
//   整个运行默认 180 秒总时限，到点整组终止并以 1 退出；SIDECAR_TEST_LIMIT_MS 可以改（验证用）
import { spawn } from "node:child_process";

const LIMIT_MS = Number(process.env.SIDECAR_TEST_LIMIT_MS ?? 180_000);
const PER_TEST_MS = 60_000;

const started = Date.now();
// detached：让测试器自成进程组，到点时连同它起的每个测试文件子进程一起结束。
const runner = spawn(process.execPath, ["--test", `--test-timeout=${PER_TEST_MS}`, "test/"], {
  detached: true,
  stdio: "inherit",
});

const killGroup = () => {
  try {
    process.kill(-runner.pid, "SIGKILL");
  } catch {
    runner.kill("SIGKILL");
  }
};

const watchdog = setTimeout(() => {
  console.error(
    [
      "",
      `sidecar 的测试 ${Math.round(LIMIT_MS / 1000)} 秒还没有结束，已整组终止。`,
      "多半是有用例在等永远不会来的东西（例如它起的子进程没起来）。没装依赖的工作区会出现这种情况：",
      "先在仓库根目录执行 pnpm install --dir sidecar，再跑一次。",
    ].join("\n"),
  );
  killGroup();
  process.exitCode = 1;
}, LIMIT_MS);

runner.on("error", (error) => {
  clearTimeout(watchdog);
  console.error(`sidecar 的测试没能启动：${error.message}`);
  process.exitCode = 1;
});

runner.on("exit", (code, signal) => {
  clearTimeout(watchdog);
  const reason = signal ? `被信号 ${signal} 终止` : `退出码 ${code}`;
  console.log(`sidecar 测试：${reason}，用时 ${((Date.now() - started) / 1000).toFixed(1)} 秒`);
  process.exitCode = code === 0 ? 0 : 1;
});
