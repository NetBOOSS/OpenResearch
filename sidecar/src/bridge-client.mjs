/**
 * 工具桥的客户端（二期 D3/D4）：sidecar 里的 AgentTool 经它调主应用（R2/T1 起桥只服务 pi）。
 *
 * 发现入口只有运行时文件（bridge.runtime，主应用启动时写、退出时删）：内容是
 * { socket, token }。每次调用单独起一条连接（本机 Unix socket 的连接开销很小，
 * 换来的是不用管断线重连的状态）；一行请求、一行应答，带调用上限，免得桥那头
 * 卡住把整轮对话拖死。只读工具 12 秒；要读者确认的工具（ask_user / append_note /
 * import_papers）和外部检索的闸按工具名单独放宽——它们在桥那头等读者点头、下载 PDF，
 * 本来就慢。
 */
import { createConnection } from "node:net";
import { readFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

/** 单次调用的默认上限；到点按失败交回（Agent 循环会把它变成错误的工具结果）。 */
export const CALL_TIMEOUT_MS = 12_000;

/** 要读者确认的工具的上限：与桥那头（170 秒）留出余量。 */
export const CONFIRMING_CALL_TIMEOUT_MS = 165_000;

/**
 * 外部检索的闸（三期 R5-A/A4）：主应用工具桥上的一个内部工具，不是给模型调的。
 * sidecar 执行 search_academic 之前先调它一次，桥按会话的权限档决定直接放行还是先问读者，
 * 应答里的 `granted` 明说放行与否。
 */
export const EXTERNAL_SEARCH_GATE = "external_search";

/** 桥那头可能要等读者点头的工具。 */
const CONFIRMING_TOOLS = ["ask_user", "append_note", "import_papers", EXTERNAL_SEARCH_GATE];

/** 按工具选调用上限：确认类工具放宽，其余 12 秒。 */
export function timeoutFor(tool) {
  return CONFIRMING_TOOLS.includes(tool) ? CONFIRMING_CALL_TIMEOUT_MS : CALL_TIMEOUT_MS;
}

/** 读运行时文件（每调用都重读：令牌随应用启动更新，缓存的会失效）。 */
export function readRuntime(path) {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  if (!raw || typeof raw.socket !== "string" || typeof raw.token !== "string") {
    throw new Error("运行时文件的内容不对（要 { socket, token }）");
  }
  return raw;
}

/** 调一个工具： resolves 应答对象（{ ok, text, … } 或 { ok: false, error }）。 */
export function callBridge(
  runtimePath,
  caller,
  tool,
  args,
  timeoutMs = timeoutFor(tool),
  sessionId = null,
) {
  return new Promise((resolve, reject) => {
    let runtime;
    try {
      runtime = readRuntime(runtimePath);
    } catch (error) {
      reject(new Error(`读不到工具桥的运行时文件（${error.message}）。请确认文献阅读器开着。`));
      return;
    }
    const socket = createConnection(runtime.socket);
    const request = JSON.stringify({
      id: `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      token: runtime.token,
      caller,
      tool,
      args: args ?? {},
      // 三期 R4/T4：桥按会话的作用域把关工具能读哪些文献；不带按软件级。
      session_id: sessionId,
    });
    // 应答会分成好几块到。不能一块一块各自解码：中文一个字占 3 个字节，正好跨在两块
    // 之间的话会被拆成替换字符，而 JSON 照样解析得出来，模型看到的正文就多了乱码
    // （20,000 个字符的中文结果按 4,096 字节分块时实测坏 12 处）。用流式解码器拼。
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`工具 ${tool} 超过 ${timeoutMs} 毫秒没有应答`));
    }, timeoutMs);
    socket.on("connect", () => {
      socket.write(`${request}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += decoder.write(chunk);
      const newline = buffer.indexOf("\n");
      if (newline === -1) {
        return;
      }
      const line = buffer.slice(0, newline).trim();
      clearTimeout(timer);
      socket.destroy();
      try {
        resolve(JSON.parse(line));
      } catch (error) {
        reject(new Error(`工具桥的应答解析不了：${error.message}`));
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`连不上工具桥（${error.message}）。请确认文献阅读器开着。`));
    });
  });
}
