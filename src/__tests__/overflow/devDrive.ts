// 临时：真窗口（Tauri / WebKit）取证的驱动。验收后删净，不入库（index.html 里的挂钩一并还原）。
// 轮询本机 18010 上的驱动服务取一步、执行、把结果送回去。步骤只有四种：eval（跑一段代码）、
// click（按 testid / 选择器点）、wait（轮询一段代码直到为真）、sleep。
const BASE = "http://127.0.0.1:18010";
let seq = 0;

interface Step {
  act: string;
  seq: number;
  testid?: string;
  selector?: string;
  text?: string;
  nth?: number;
  code?: string;
  ms?: number;
  timeoutMs?: number;
}

const runCode = (code: string) =>
  new Function(`return (async () => { ${code} })()`)() as Promise<unknown>;

async function run(step: Step): Promise<unknown> {
  switch (step.act) {
    case "eval":
      return runCode(step.code ?? "");
    case "click": {
      const selector = step.testid ? `[data-testid="${step.testid}"]` : (step.selector ?? "");
      const nodes = Array.from(document.querySelectorAll<HTMLElement>(selector));
      const text = step.text;
      const node = step.text
        ? nodes.find((item) => (item.textContent ?? "").includes(text!))
        : nodes[step.nth ?? 0];
      if (!node) {
        throw new Error(`点不到：${selector}`);
      }
      node.click();
      return true;
    }
    case "wait": {
      const deadline = Date.now() + (step.timeoutMs ?? 15_000);
      for (;;) {
        const ok = await runCode(step.code ?? "");
        if (ok) {
          return ok;
        }
        if (Date.now() > deadline) {
          throw new Error(`等超时：${(step.code ?? "").slice(0, 80)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    case "sleep":
      await new Promise((resolve) => setTimeout(resolve, step.ms ?? 300));
      return true;
    default:
      throw new Error(`不认识的步骤 ${step.act}`);
  }
}

async function loop() {
  for (;;) {
    try {
      const res = await fetch(`${BASE}/next?since=${seq}`);
      if (res.ok) {
        const step = (await res.json()) as Step | null;
        if (step && step.seq > seq) {
          seq = step.seq;
          let result: unknown = null;
          let error = "";
          try {
            result = await run(step);
          } catch (cause) {
            error = cause instanceof Error ? cause.message : String(cause);
          }
          await fetch(`${BASE}/result`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ seq, result, error }),
          });
        }
      }
    } catch {
      // 驱动服务还没起来：一会儿再问。
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

void loop();
