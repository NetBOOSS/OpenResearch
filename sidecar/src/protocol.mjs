/**
 * 行式 JSON 协议（主应用 ↔ sidecar）：stdin 每行一条请求，stdout 每行一条事件，stderr 是日志。
 *
 * 写 stdout 全部经过同一条 Promise 链串行化，事件之间不会交错；stdout 是管道、
 * 读端暂时跟不上时靠 write 回调排队（背压）。
 */
import process from "node:process";
import { createInterface } from "node:readline";

/** 日志走 stderr（主应用收进 sidecar.log，不出现在协议流里）。 */
export function log(text) {
  process.stderr.write(`${new Date().toISOString()} ${text}\n`);
}

let writeChain = Promise.resolve();

/** 把一条消息按行写到 stdout（串行；返回的 Promise 在本行写完时了结）。 */
export function send(message) {
  const line = `${JSON.stringify(message)}\n`;
  writeChain = writeChain.then(
    () =>
      new Promise((resolve) => {
        process.stdout.write(line, () => resolve());
      }),
  );
  return writeChain;
}

/** 把 stdin 逐行读成 JSON 交给 handler；空行与解析失败的行记日志后跳过。 */
export function readLines(handler) {
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  reader.on("line", (line) => {
    const text = line.trim();
    if (!text) {
      return;
    }
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      log(`无法解析的输入行：${text.slice(0, 120)}`);
      return;
    }
    try {
      handler(message);
    } catch (error) {
      log(`处理消息出错：${String(error?.stack ?? error).slice(0, 400)}`);
    }
  });
}

/** 等 stdout 排空后退出（shutdown / 信号路径用）。 */
export async function flushAndExit(code) {
  try {
    await writeChain;
  } finally {
    process.exit(code);
  }
}
