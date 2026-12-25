/**
 * 八个只读工具的定义（二期 D4）：名字、参数 schema、中文描述，执行经工具桥到主应用。
 *
 * 描述写给模型看：说清楚「什么时候调、返回什么」。参数名与主应用侧 `bridge/tools.rs`
 * 的读取保持一致（两边都同时认 snake_case 与 camelCase，模型写哪种都行）。
 */
import { callBridge } from "./bridge-client.mjs";

/** 白名单：beforeToolCall 只放行这 8 个（写工具、别的名字一律拦）。 */
export const READ_ONLY_TOOLS = [
  "search_library",
  "list_collections",
  "get_paper_meta",
  "read_paper_text",
  "read_notes",
  "read_translation",
  "get_reading_status",
  "get_session_context",
];

const definitions = [
  {
    name: "search_library",
    label: "检索文献库",
    description:
      "在文献库里检索：标题、作者、期刊、备注、笔记走全文索引，已缓存的正文页每次都扫。" +
      "结果按文献列，带出现的位置（标题 / 第几页笔记 / 正文第几页）。" +
      "回答「我库里有哪些文献提到 X」「找一下关于 Y 的论文」这类问题先用它。" +
      "关键词按原文匹配、不分语言：中文词查不到英文文献里对应的词，必要时中英文各查一次。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "关键词；多个词按空格分开（都出现才算命中）" },
        limit: {
          type: "integer",
          description: "全文索引最多取几条命中（默认 8，至多 12）",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "list_collections",
    label: "看文献目录",
    description: "列出文献目录树、各目录的文献数和未分组的数量。",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "get_paper_meta",
    label: "查文献信息",
    description:
      "按文献 id 查元数据（标题、作者、年份、期刊、备注）和阅读进度（第几页 / 共几页）。" +
      "一次至多 20 篇；库里没有的 id 会明说。",
    parameters: {
      type: "object",
      properties: {
        paper_ids: { type: "array", items: { type: "integer" }, description: "文献 id 的数组" },
      },
      required: ["paper_ids"],
    },
  },
  {
    name: "read_paper_text",
    label: "读文献原文",
    description:
      "读一篇文献指定页码的原文（阅读器打开文献时缓存的页文本）。一次最多 10 页，" +
      "没缓存的页会说明；讨论具体内容、核对结论时先读原文，引用时标页码。",
    parameters: {
      type: "object",
      properties: {
        paper_id: { type: "integer", description: "文献 id" },
        from_page: { type: "integer", description: "起始页（默认 1）" },
        to_page: { type: "integer", description: "结束页（含；缺省从起始页读 10 页）" },
      },
      required: ["paper_id"],
    },
  },
  {
    name: "read_notes",
    label: "读笔记",
    description: "读一篇文献的全部笔记，或只读某一页的。",
    parameters: {
      type: "object",
      properties: {
        paper_id: { type: "integer", description: "文献 id" },
        page: { type: "integer", description: "只读这一页的笔记（不给 = 全部）" },
      },
      required: ["paper_id"],
    },
  },
  {
    name: "read_translation",
    label: "读译文",
    description:
      "读一篇文献已有的整篇译文，按段（段号从 0 开始；译文是按段缓存的，没有页码映射）。" +
      "还没翻译会明说。",
    parameters: {
      type: "object",
      properties: {
        paper_id: { type: "integer", description: "文献 id" },
        from_segment: { type: "integer", description: "起始段号（默认 0）" },
        to_segment: { type: "integer", description: "结束段号（含；不给 = 到最后）" },
      },
      required: ["paper_id"],
    },
  },
  {
    name: "get_reading_status",
    label: "看阅读状态",
    description: "列出文献库的阅读状态：最近变动的、在读的、未读的。",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "get_session_context",
    label: "看当前上下文",
    description:
      "看读者此刻的状态：打开的是哪篇文献、在第几页、划选了什么文字。" +
      "回答「当前这篇」「我选中的这段」相关的问题前先看它。",
    parameters: { type: "object", properties: {} },
  },
];

/**
 * 造 8 个 AgentTool（pi-agent-core 的形态：name/label/description/parameters/execute）。
 * 执行经工具桥到主应用；桥的应答 ok=false 时抛错（Agent 循环把它变成错误的工具结果）。
 *
 * @param runtimePath 工具桥运行时文件的路径
 * @param caller 审计里的调用方（如 `pi:<会话>` 或 `mcp`）
 */
export function bridgeTools(runtimePath, caller) {
  const make = (definition) => ({
    ...definition,
    async execute(_toolCallId, params) {
      const response = await callBridge(runtimePath, caller, definition.name, params ?? {});
      if (!response || response.ok !== true) {
        throw new Error(response?.error ?? `工具 ${definition.name} 调用失败`);
      }
      return {
        content: [{ type: "text", text: response.text }],
        details: { chars: response.chars, truncated: response.truncated === true },
      };
    },
  });
  return definitions.map(make);
}

/** MCP 形态（mcp-serve 用）：{ name, description, inputSchema }。 */
export function mcpToolList() {
  return definitions.map((definition) => ({
    name: definition.name,
    description: definition.description,
    inputSchema: definition.parameters,
  }));
}

/**
 * beforeToolCall 白名单（pi 侧的兜底，设计 5.1）：8 个只读工具之外的名字一律拦。
 * 给 [`pi-agent.mjs`] 的 Agent 用；将来加写工具时走 PermissionRequest，不从这里放行。
 */
export async function blockUnknownTool({ toolCall }) {
  if (READ_ONLY_TOOLS.includes(toolCall.name)) {
    return undefined;
  }
  return {
    block: true,
    reason: `工具 ${toolCall.name} 不在白名单里（这个会话只提供 8 个只读工具）`,
    terminate: true,
  };
}
