// 依赖预检。
//
// 没装依赖的工作区里，别的测试文件会各自报一遍 ERR_MODULE_NOT_FOUND；以前 mcp-serve 的用例还会
// 无限等待（子进程一起动就死，回复永远不来），整个 node --test 跟着挂死。那批用例已经删掉，
// package.json 的测试脚本也加了默认超时；这一条负责把原因和办法放在输出最前面。
// 只用 Node 自带的模块，这样依赖缺失时它自己也能跑起来。
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("sidecar 的依赖已安装（没装的话：在仓库根目录执行 pnpm install --dir sidecar）", () => {
  const missing = Object.keys(pkg.dependencies).filter(
    (name) => !existsSync(new URL(`../node_modules/${name}/package.json`, import.meta.url)),
  );
  assert.deepEqual(
    missing,
    [],
    [
      "sidecar 的依赖还没装，其余测试文件报的 ERR_MODULE_NOT_FOUND 都是这个原因。",
      "在仓库根目录执行：pnpm install --dir sidecar",
      `缺的是：${missing.join("、")}`,
    ].join("\n"),
  );
});
