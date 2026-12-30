/**
 * 工具的定义（二期 D4 的只读 + E2/E3/E5 的联动与写 + 内置科研技能加载）：
 * 名字、参数 schema、中文描述。
 * 工具都经工具桥到主应用，只给面板里的科研助手（pi）用——联动 / 写工具另有读者确认
 * 把关；R2/T1 起 mcp-serve 外部入口退役，桥只服务 pi。
 *
 * 描述写给模型看：说清楚「什么时候调、返回什么」。参数名与主应用侧 `bridge/tools.rs`
 * 的读取保持一致（两边都同时认 snake_case 与 camelCase，模型写哪种都行）。
 */
import { formatAcademic, searchAcademic } from "./academic.mjs";
import { callBridge, EXTERNAL_SEARCH_GATE } from "./bridge-client.mjs";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

/** 「只读」口径认的 9 个（AGENT_TOOLS 再加联动 / 写与内置技能加载）。 */
export const READ_ONLY_TOOLS = [
  "search_library",
  "list_collections",
  "get_paper_meta",
  "read_paper_text",
  "read_notes",
  "read_translation",
  "get_reading_status",
  "get_session_context",
  "get_knowledge_graph",
];

/** 面板里的 Agent（pi）可用的全部工具：9 个只读 + 4 个联动 / 写 + 学术检索 + 技能加载。
 *  三期 R5-A/A4 起学术检索执行前先过桥的内部闸 `external_search`——闸不在这张表里：
 *  模型自己叫它会被白名单拦下，只有 sidecar 替 search_academic 去调。 */
export const AGENT_TOOLS = [
  ...READ_ONLY_TOOLS,
  "search_academic",
  "open_paper",
  "ask_user",
  "append_note",
  "import_papers",
  "load_research_skill",
];

const definitions = [
  {
    name: "search_library",
    label: "检索文献库",
    description:
      "在文献库里检索：标题、作者、期刊、备注、笔记走全文索引，已缓存的正文页每次都扫。" +
      "结果按文献列，带出现的位置（标题 / 第几页笔记 / 正文第几页）。" +
      "回答「我库里有哪些文献提到 X」「找一下关于 Y 的论文」这类问题先用它。" +
      "关键词按原文匹配、不分语言：一次只查得到一种语言写的内容（中文词查不到英文文献里" +
      "对应的词，反过来也一样），回答前中英文关键词各查一次。",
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
  {
    name: "get_knowledge_graph",
    label: "查知识图谱",
    description:
      "查科研大脑抽取出的知识图谱（实体关系三元组，带出处文献与页码）。" +
      "空 query 给图谱摘要（实体数 / 关系数 / 高频实体）；给了 query 查命中的实体和它的相邻关系。" +
      "作用域默认跟会话走（文档级 = 当前这篇，目录级 = 目录内，软件级 = 全库）。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "实体名（子串匹配；空 = 摘要）" },
        limit: { type: "integer", description: "三元组条数上限（默认 30，最大 100）" },
        scope: {
          type: "string",
          enum: ["document", "directory", "software"],
          description: "图谱范围；缺省 = 会话作用域（桥会强制越权拒绝）",
        },
      },
      required: [],
    },
  },
  {
    name: "search_academic",
    label: "检索学术源",
    description:
      "在公开学术库里检索论文：arxiv（预印本，有 PDF）/ semanticscholar（带引用数）/" +
      "openalex（覆盖广，带引用数）。研究现状扫描用它，一次查一个源，三个源都查一遍再综合。" +
      "结果带标题、作者、年份、摘要、链接、引用数（标了数据来源与抓取时间）与开放获取的 " +
      "pdf_url（入库时原样带给 import_papers）。要入库的清单请从结果里挑，不要自己编条目。" +
      "关键词中英文可能命中的文献不同，必要时各查一次。",
    parameters: {
      type: "object",
      properties: {
        source: {
          type: "string",
          enum: ["arxiv", "semanticscholar", "openalex"],
          description: "查哪个源",
        },
        query: { type: "string", description: "关键词" },
        limit: { type: "integer", description: "最多取几条（默认 8，至多 10）" },
      },
      required: ["source", "query"],
    },
  },
  {
    name: "open_paper",
    label: "跳到文献",
    description:
      "让阅读器打开某篇文献并翻到某一页——「带我去看这个结论的出处」用它在读者眼前" +
      "定位；返回一句确认，跳转由界面执行。",
    parameters: {
      type: "object",
      properties: {
        paper_id: { type: "integer", description: "文献 id" },
        page: { type: "integer", description: "翻到第几页（默认 1）" },
      },
      required: ["paper_id"],
    },
  },
  {
    name: "ask_user",
    label: "问读者",
    description:
      "向读者提一个问题并等他回答（界面上会弹确认框，读者可以选备选、也可以输入" +
      "一句话）。研究现状扫描里确认检索方向、二选一的取舍、缺关键信息时用它；" +
      "读者没回答或取消也会如实告诉你，不要反复追问。",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "要问的问题（一句话说清楚）" },
        options: {
          type: "array",
          items: { type: "string" },
          description: "备选回答（按钮，可以不给）",
        },
      },
      required: ["question"],
    },
  },
  {
    name: "append_note",
    label: "存为笔记",
    description:
      "把对话里的结论写成某篇文献某一页的笔记（读者确认后写入，和他的手写笔记在" +
      "同一个列表里）。只追加不改；单条最多 2000 字，请只存要点。",
    parameters: {
      type: "object",
      properties: {
        paper_id: { type: "integer", description: "文献 id" },
        page: { type: "integer", description: "记在第几页（默认 1）" },
        content: { type: "string", description: "笔记内容（≤2000 字）" },
      },
      required: ["paper_id", "content"],
    },
  },
  {
    name: "import_papers",
    label: "论文入库",
    description:
      "把检索到的论文清单导入文献库（读者确认后逐篇下载开放获取的 PDF，走与手动导入" +
      "相同的查重；只新增不改既有记录）。一次最多 4 篇，多了分几次调。条目要带" +
      "search_academic 结果里的 pdf_url 与元数据；没有 pdf_url 的条目会如实跳过。" +
      "入库成功的，接着用 open_paper 打开入库的第一篇，带读者去精读。",
    parameters: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "要入库的论文清单",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              authors: { type: "string" },
              year: { type: "integer" },
              source: { type: "string", description: "arxiv / semanticscholar / openalex" },
              pdf_url: { type: "string", description: "开放获取的 PDF 链接" },
              link: { type: "string", description: "来源页链接（没有 PDF 时给读者看）" },
            },
            required: ["title"],
          },
        },
        collection_id: {
          type: "integer",
          description:
            "导入到哪个目录（不给或 0 = 未分组；别的 id 得是 list_collections 列出来的）",
        },
      },
      required: ["items"],
    },
  },
  {
    name: "load_research_skill",
    label: "读取技能指南",
    description:
      "读取随应用分发的 Academic Research Skills 技能文件。写论文 / 修改、评审、全流程管线、" +
      "深度研究、系统综述筛选等需求先读对应 SKILL.md；技能文件里提到的 references / templates / " +
      "agents 文件按需再读。不读用户本机的 ~/.claude。",
    parameters: {
      type: "object",
      properties: {
        skill_id: {
          type: "string",
          enum: [
            "academic-paper",
            "academic-paper-reviewer",
            "academic-pipeline",
            "deep-research",
            "sr-screener",
          ],
          description: "技能 id",
        },
        path: {
          type: "string",
          description:
            "技能包根目录下的相对路径；默认是该技能的 SKILL.md。技能正文里的相对引用也可以传",
        },
      },
      required: ["skill_id"],
    },
  },
];

/**
 * 造面板 Agent（pi）用的 AgentTool（pi-agent-core 的形态：
 * name/label/description/parameters/execute）。执行经工具桥到主应用；桥的应答
 * ok=false 时抛错（Agent 循环把它变成错误的工具结果）。
 *
 * @param runtimePath 工具桥运行时文件的路径
 * @param caller 审计里的调用方（如 `pi:<会话>`）
 * @param sessionId 这一轮的会话 id（R4/T4：桥按会话的作用域与权限档把关）
 * @param options `fetchImpl` 只给单测换假的 fetch（学术检索那一步），应用里不传
 */
export function bridgeTools(runtimePath, caller, sessionId = null, options = {}) {
  const skillRoot = options.skillRoot;
  const make = (definition) => ({
    ...definition,
    async execute(_toolCallId, params) {
      // 学术检索（E4）的 HTTP 在 sidecar 里（本地直连公开 API），不走工具桥取结果；但三期
      // R5-A/A4 起要先过桥的闸：桥按会话的权限档决定「直接放行」还是「先问读者」。
      // 没放行就把桥给的那句话当结果交回模型，不去检索（不出网）。
      if (definition.name === "load_research_skill") {
        if (!skillRoot) {
          throw new Error("技能包资源没有随应用加载");
        }
        const text = await readResearchSkill(skillRoot, params ?? {});
        return {
          content: [{ type: "text", text }],
          details: { chars: text.length, truncated: text.length >= 160_000 },
        };
      }
      if (definition.name === "search_academic") {
        const { source, query } = params ?? {};
        const gate = await callBridge(
          runtimePath,
          caller,
          EXTERNAL_SEARCH_GATE,
          { source, query },
          undefined,
          sessionId,
        );
        if (!gate || gate.ok !== true) {
          throw new Error(gate?.error ?? "联网检索的确认没有通过");
        }
        if (gate.granted !== true) {
          return {
            content: [{ type: "text", text: gate.text }],
            details: { source, count: 0, granted: false },
          };
        }
        const result = await searchAcademic(source, query, params?.limit ?? 8, options.fetchImpl);
        return {
          content: [{ type: "text", text: formatAcademic(result) }],
          details: { source: result.source, count: result.items.length },
        };
      }
      const response = await callBridge(
        runtimePath,
        caller,
        definition.name,
        params ?? {},
        undefined,
        sessionId,
      );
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

/** 技能包内的只读规则与 `research_skills.rs` 保持一致：限后缀、限根目录、限单文件大小。 */
async function readResearchSkill(skillRoot, { skill_id, path: relativePath }) {
  const relative =
    typeof relativePath === "string" && relativePath.trim() !== ""
      ? relativePath.trim()
      : `${skill_id}/SKILL.md`;
  const root = path.resolve(skillRoot);
  const resolved = path.resolve(root, relative);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error("技能路径越界，已拒绝读取");
  }
  if (!/\.(md|json|tex)$/i.test(resolved)) {
    throw new Error("只允许读取技能包里的 .md / .json / .tex 文件");
  }
  const [realRoot, realFile] = await Promise.all([realpath(root), realpath(resolved)]);
  if (realFile !== realRoot && !realFile.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error("技能路径越界，已拒绝读取");
  }
  const content = await readFile(realFile, "utf8");
  return content.slice(0, 160_000);
}

/**
 * beforeToolCall 白名单（pi 侧的兜底，设计 5.1）：面板 Agent 的 12 个工具之外的名字
 * 一律拦。给 [`pi-agent.mjs`] 的 Agent 用；写与交互工具另有读者确认把关（E2/E3/E5）。
 *（二期 D4 曾有 `mcpToolList` 给 `--mcp-serve` 只列 8 个只读工具；三期 R2/T1 随外部
 *  Agent 退役，「只读」的口径仍由 READ_ONLY_TOOLS 这张表保留。）
 */
export async function blockUnknownTool({ toolCall }) {
  if (AGENT_TOOLS.includes(toolCall.name)) {
    return undefined;
  }
  return {
    block: true,
    reason: `工具 ${toolCall.name} 不在白名单里（这个会话提供只读、联动和内置技能加载工具）`,
    terminate: true,
  };
}
