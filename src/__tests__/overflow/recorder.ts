// 联调桥那专用的记录器（取证用）：把页面上每一次 invoke（命令、参数、返回值）记下来，
// 量完写到 OVERFLOW_OUT_DIR/rec-<视图>-<主题>.json——报告里「各视图实际调了哪些命令」出自它，
// 假后端（fakeBackend.ts）的样本也是照着它铺的。只走 bridge、且设了 OVERFLOW_OUT_DIR 时才装。
import type { Page } from "playwright-core";
import { writeFile } from "node:fs/promises";

export const RECORDER_INIT = {
  content: `(() => {
  const log = [];
  window.__REC__ = log;
  const simplify = (value, depth) => {
    if (value === null || typeof value !== "object") {
      return typeof value === "string" && value.length > 240 ? value.slice(0, 240) + "…" : value;
    }
    if (typeof value.toJSON === "function") return "<channel>";
    if (depth > 3) return "…";
    if (Array.isArray(value)) return value.slice(0, 6).map((item) => simplify(item, depth + 1));
    const out = {};
    for (const key of Object.keys(value)) out[key] = simplify(value[key], depth + 1);
    return out;
  };
  const timer = setInterval(() => {
    const internals = window.__TAURI_INTERNALS__;
    if (!internals || internals.invoke.__wrapped) return;
    clearInterval(timer);
    const original = internals.invoke.bind(internals);
    const wrapped = async (cmd, args = {}, options) => {
      const started = Date.now();
      let result;
      let error;
      try {
        result = await original(cmd, args, options);
      } catch (e) {
        error = String(e);
      }
      log.push({ cmd, args: simplify(args, 0), ms: Date.now() - started, error, result: error ? undefined : simplify(result, 0) });
      if (error !== undefined) throw new Error(error);
      return result;
    };
    wrapped.__wrapped = true;
    internals.invoke = wrapped;
  }, 0);
})();`,
};

export async function dumpRecord(page: Page, file: string): Promise<void> {
  const log = await page.evaluate(() =>
    JSON.stringify((window as unknown as { __REC__?: unknown }).__REC__ ?? []),
  );
  await writeFile(file, log);
}
