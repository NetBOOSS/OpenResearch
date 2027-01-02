/**
 * 假后端（三期 R4 收尾轮 / 验收 3）：给溢出护栏用的假的 __TAURI_INTERNALS__。
 *
 * 整段送进页面（addInitScript），在应用代码之前装好；应用照常 import @tauri-apps/api，
 * invoke 落到这里。样本数据照着联调桥那一套铺（seed）：三篇真实论文、两个目录（其中一个名字
 * 很长）、几个会话、三条备注、两处底色、两份模型配置——哪里都塞了长标题、长网址、不换行的
 * 英文串，专门给排版施压。
 *
 * PDF 是仓库里的真实样本（src-tauri/tests/fixtures/1706.03762.pdf，由 Vite 开发服务器直接给），
 * 整篇翻译的分段是 Rust 分段器在这一篇上的真实产物（fixtures/translation-attention.json）。
 *
 * 页面上没实现的命令会被记到 window.__FAKE__.unknown 里——用例断言它是空的：应用新调了
 * 哪条命令，假后端必须跟上，不能悄悄吞掉。
 */

import type { ThemeName, ViewOptions } from "./views";
import segments from "./fixtures/translation-attention.json";

interface FakeSegment {
  segmentIndex: number;
  sourceText: string;
  status: string;
  translatedText: string;
}

const TRANSLATED =
  "演示译文：这一段讲的是自注意力机制把序列里的每个位置都映射到同一组键、值上，" +
  "长依赖不再受循环步数限制。参考 https://example.org/a/very/long/unbroken/url/" +
  "that/should/wrap/inside/the/card/0123456789/0123456789 以及超长英文串" +
  "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ 结束。";

const ANSWER =
  "核心贡献是把「算注意力」从循环里拿出来：每层每个位置都看全序列。\n\n" +
  "1. **缩放点积注意力**：q·k/√d，softmax 后加权 v。\n" +
  "2. **多头**：8 组各自的线性投影拼起来。\n\n" +
  "细读第 3.2 节，另见 https://example.org/arxiv/1706.03762/section/3-2/scaled-dot-product-attention " +
  "和 ATTENTIONISALLYOUNEEDTRANSFORMER 这种不换行的英文串。";

const AT = "2026-12-27 04:51:30";

/** 三张 64×40 的小样本图（三期 R5-A/A3）：左半一色、右半一色，缩略图里看得出是图不是空框。 */
const SAMPLE_IMAGES = [
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAoCAIAAADBrGu+AAAATUlEQVR42u3PMQ0AMAwDwWIpnKAruQ5F46LIEOmsny3d2s1L0vq/AAAAAAAARgNyq7ekzusLAAAAAAAAAAAAAAAAAAAAAAAAAABgIOADEX2QNNQOEFIAAAAASUVORK5CYII=",
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAoCAIAAADBrGu+AAAAT0lEQVR42u3PwQkAIAwEQWuxHh8BC7U0S4g2kUdgjn0fzJjFy8zS/wEAAAAAANAasE6U9gF3R10AAAAAAAAAAAAAAAAAAAAAAAAAAAANAQ9ybADlSSbkQgAAAABJRU5ErkJggg==",
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAoCAIAAADBrGu+AAAATUlEQVR42u3PsQ0AIAwDwcxCw8oUDMGGgSVcIJ31taWrEV53R/8LAAAAAADga8CeJ9oD9KpcAAAAAAAAAAAAAAAAAAAAAAAAAAAAHwIuU/upD2s1MloAAAAASUVORK5CYII=",
];

/** 样本数据（结构与 Rust 端各 Record 对应，字段 camelCase）。 */
const DATA = {
  papers: [
    {
      id: 4,
      collectionId: 3,
      title:
        "FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness——一个特别长的标题，用来看分栏列里截断和悬停提示",
      authors: "Tri Dao, Daniel Y. Fu, Stefano Ermon, Atri Rudra, Christopher Ré",
      year: 2022,
      journal: "",
      remarks: "",
      filePath: "papers/2205.14135.pdf",
      currentPage: 1,
      totalPages: 10,
      progressPercent: 10,
      createdAt: AT,
    },
    {
      id: 3,
      collectionId: null,
      title: "Generative Adversarial Nets",
      authors: "Ian J. Goodfellow, Jean Pouget-Abadie, Mehdi Mirza, Bing Xu, David Warde-Farley",
      year: 2014,
      journal: "",
      remarks: "",
      filePath: "papers/1406.2661.pdf",
      currentPage: 1,
      totalPages: 9,
      progressPercent: 12,
      createdAt: AT,
    },
    {
      id: 2,
      collectionId: 2,
      title: "BERT: Pre-training of Deep Bidirectional Transformers for Language Understanding",
      authors: "Jacob Devlin Ming-Wei Chang Kenton Lee Kristina Toutanova",
      year: 2018,
      journal: "",
      remarks: "",
      filePath: "papers/1810.04805.pdf",
      currentPage: 1,
      totalPages: 16,
      progressPercent: 7,
      createdAt: AT,
    },
    {
      id: 1,
      collectionId: 1,
      title: "Attention Is All You Need",
      authors: "Ashish Vaswani∗",
      year: 2017,
      journal: "",
      remarks: "",
      filePath: "papers/1706.03762.pdf",
      currentPage: 1,
      totalPages: 15,
      progressPercent: 7,
      createdAt: AT,
    },
    {
      // R5-B 取证用：RotatE（arXiv 1902.10197，双栏、公式多、第 4 页有两张数据表）。
      id: 4,
      collectionId: null,
      title: "RotatE: Knowledge Graph Embedding by Relational Rotation in Complex Space",
      authors: "Zhiqing Sun, Zhi-Hong Deng, Yun-Tao Liu et al.",
      year: 2019,
      journal: "ICLR 2019",
      remarks: "",
      filePath: "papers/1902.10197.pdf",
      currentPage: 1,
      totalPages: 18,
      progressPercent: 0,
      createdAt: AT,
    },
    {
      // 五期 UX2/A 取证用：两页的手写样本，第 2 页整页空白——知识跳转落到那一页时没有版面块，
      // 走「未找到出处」那一档（什么都不画、提示）。
      id: 6,
      collectionId: null,
      title: "Blank Page Sample",
      authors: "",
      year: 2026,
      journal: "",
      remarks: "",
      filePath: "papers/blank-page.pdf",
      currentPage: 1,
      totalPages: 2,
      progressPercent: 0,
      createdAt: AT,
    },
  ],
  collections: [
    {
      id: 2,
      name: "图神经网络与 Transformer 在长序列建模中的效率对比研究",
      paperCount: 1,
      parentId: null,
    },
    { id: 1, name: "注意力机制", paperCount: 1, parentId: null },
    // 注意力机制的子目录（R5/C1 分栏要多层展开的样本）。
    { id: 3, name: "注意力变体与效率优化", paperCount: 1, parentId: 1 },
  ],
  sessions: [
    {
      id: 3,
      paperId: null,
      kind: "workspace",
      title: "目录级会话：图神经网络",
      backend: "auto",
      agentSessionId: "",
      scope: "directory",
      collectionId: 2,
      permission: null,
      createdAt: AT,
      updatedAt: AT,
    },
    {
      id: 1,
      paperId: 1,
      kind: "paper",
      title:
        "这篇论文的核心贡献是什么——以及一个特别长的会话标题，用来看会话列表里截断和悬停提示是不是都在",
      backend: "auto",
      agentSessionId: "",
      scope: "document",
      collectionId: null,
      permission: null,
      createdAt: AT,
      updatedAt: AT,
    },
    {
      id: 2,
      paperId: null,
      kind: "workspace",
      title: "头脑风暴：长序列建模怎么往下做",
      backend: "auto",
      agentSessionId: "",
      scope: "software",
      collectionId: null,
      permission: null,
      createdAt: AT,
      updatedAt: AT,
    },
  ],
  messages: {
    "1": [
      {
        id: 1,
        sessionId: 1,
        paperId: 1,
        role: "user",
        content: "这篇论文的核心贡献是什么？",
        reasoning: "",
        toolCalls: "",
        createdAt: AT,
      },
      {
        id: 2,
        sessionId: 1,
        paperId: 1,
        role: "assistant",
        content: ANSWER,
        reasoning: "",
        toolCalls: JSON.stringify([
          {
            name: "read_paper",
            summary: "读了第 3 页",
            ok: true,
            brief: "3.2 Attention",
            detail: "3.2 Attention …",
          },
        ]),
        backend: "pi",
        model: "fake-model",
        createdAt: AT,
      },
      // 带图的提问（三期 R5-A/A3）：三张图，模型没看到（imagesSeen=false，缩略图压暗 + 一行说明）。
      {
        id: 3,
        sessionId: 1,
        paperId: 1,
        role: "user",
        content:
          "这三张图是同一个实验的三次重复，帮我看看哪一次的曲线是对齐的——顺带一提这是一条很长很长的提问，用来看缩略图上面的文字怎么折行 https://example.org/a/very/long/unbroken/url/inside/a/question/0123456789",
        reasoning: "",
        toolCalls: "",
        images: JSON.stringify(SAMPLE_IMAGES.map((data) => ({ mimeType: "image/png", data }))),
        imagesSeen: false,
        createdAt: AT,
      },
      {
        id: 4,
        sessionId: 1,
        paperId: 1,
        role: "assistant",
        content: "这三张图我这边没有收到（当前模型不支持图片）。把曲线的数值贴成文字，我再帮你对。",
        reasoning: "",
        toolCalls: "",
        backend: "pi",
        model: "fake-model",
        createdAt: AT,
      },
    ],
  },
  notes: [
    {
      id: 1,
      paperId: 1,
      page: 1,
      anchorType: "position",
      posX: 0.62,
      posY: 0.3,
      color: "#ffd54a",
      content: "摘要在这一页，先看最后一句。",
      textStart: null,
      textEnd: null,
      textQuote: "",
      side: "original",
      createdAt: AT,
    },
    {
      id: 2,
      paperId: 1,
      page: 3,
      anchorType: "position",
      posX: 0.18,
      posY: 0.52,
      color: "",
      content:
        "缩放点积的 1/√d 是为了防止点积变大把 softmax 推到梯度很小的区域，参考 https://example.org/a/very/long/unbroken/url/in/a/note/0123456789",
      textStart: null,
      textEnd: null,
      textQuote: "",
      side: "original",
      createdAt: AT,
    },
    {
      id: 3,
      paperId: 1,
      page: 2,
      anchorType: "text",
      posX: 0,
      posY: 0,
      color: "",
      content: "这一段讲编码器解码器各 N=6 层。",
      textStart: 0,
      textEnd: 12,
      textQuote: "3 Model Architecture",
      // 五期 P5B2/D1：一条译文侧加的备注，给来源标签（实底那种）也排一次版。
      side: "translated",
      createdAt: AT,
    },
  ],
  highlights: [
    {
      id: 1,
      paperId: 1,
      page: 1,
      color: "yellow",
      textStart: 0,
      textEnd: 40,
      textQuote: "Attention Is All You Need",
      createdAt: AT,
      updatedAt: AT,
    },
    {
      id: 2,
      paperId: 1,
      page: 2,
      color: "green",
      textStart: 0,
      textEnd: 40,
      textQuote: "2 Background",
      createdAt: AT,
      updatedAt: AT,
    },
  ],
  providers: [
    {
      id: 1,
      name: "bridge",
      providerType: "splash",
      baseUrl: "http://127.0.0.1:24621/v1",
      apiKeyMasked: "",
      model: "fake-model",
      contextWindow: null,
      maxOutputTokens: null,
      isActive: true,
    },
    {
      id: 2,
      name: "Moonshot / Kimi（一个很长的配置名，用来看行里怎么截）",
      providerType: "moonshot",
      baseUrl: "http://127.0.0.1:24621/v1",
      apiKeyMasked: "sk-f****fake",
      model: "fake-model-long-name-v3",
      contextWindow: null,
      maxOutputTokens: null,
      isActive: false,
    },
  ],
  backendStatus: {
    backend: "pi",
    failures: 0,
    logPath: "/tmp/fake-sidecar.log",
    pid: 4242,
    state: "ready",
  },
  /** 各预设类型的默认地址（设置页「添加供应商」用）。 */
  baseUrls: {
    deepseek: "https://api.deepseek.com",
    zhipu: "https://open.bigmodel.cn/api/paas/v4",
    moonshot: "https://api.moonshot.cn/v1",
  } as Record<string, string>,
  pdfUrl: "/src-tauri/tests/fixtures/1706.03762.pdf",
  // 页级文本：reader open 时由真实 pdf.js 抽取，fake Tauri 命令原样存/读。
  pageTexts: {} as Record<string, Array<{ pageNo: number; text: string }>>,
  translated: TRANSLATED,
  segments: segments as FakeSegment[],
  digestModelConfigured: true,
  /** 「自动生成要点」开关（五期 E-2/F6）：关掉时脉络状态行露出「自动生成要点已关 · 去设置」。 */
  digestAutoDigest: true,
  /** 「自动抽取新文献」开关（四期 M1；v0.4.7 起缺省关）：样本按缺省给，设置页勾选框读它。 */
  brainAutoExtract: false,
};

/** 首页要带的附件：只拿来显示文件名（芯片），不读盘。 */
export const FAKE_VIEW_OPTIONS: ViewOptions = {
  attachments: [
    "/Users/demo/Papers/知识图谱综述2025-final-revised-v3.pdf",
    "/Users/demo/Papers/R-GCN.pdf",
  ],
  sessionKeyword: "核心贡献",
  paperKeyword: "Attention Is All You Need",
};

/**
 * 页面里跑的那个函数（整段送进页面，不要引用模块里的其他东西）。
 * data 是上面样本数据的深拷贝——页面里改它（set_setting）不影响下一个用例。
 */
function installFakeBackend(data: {
  settings: Record<string, string>;
  papers: Array<Record<string, unknown>>;
  collections: unknown[];
  sessions: Array<Record<string, unknown>>;
  messages: Record<string, unknown[]>;
  notes: Array<Record<string, unknown>>;
  highlights: Array<Record<string, unknown>>;
  providers: unknown[];
  backendStatus: unknown;
  baseUrls: Record<string, string>;
  pdfUrl: string;
  /** 假后端缓存的页文本（本批脉络无书签样本用）：save_page_texts 写入，get_page_texts 原样读回。 */
  pageTexts: Record<string, Array<{ pageNo: number; text: string }>>;
  translated: string;
  segments: FakeSegment[];
  /** 要点生成有没有启用中的模型（五期 E-2）：关掉时脉络状态行露出「配置模型后生成要点」。 */
  digestModelConfigured: boolean;
  /** 「自动生成要点」的开关（五期 E-2/F6）：关掉时脉络状态行露出「自动生成要点已关 · 去设置」。 */
  digestAutoDigest: boolean;
  /** 「自动抽取新文献」开关（v0.4.7 起缺省关）。 */
  brainAutoExtract: boolean;
}): void {
  // 模块顶的常量进不了页面（函数体被 toString 后单独求值）：要用的字面量自己带。
  const NOW = "2026-12-27 04:51:30";
  const callbacks = new Map<number, (raw: unknown) => void>();
  let nextId = 1;
  const unknown: string[] = [];
  const translations = new Map<number, unknown[]>();
  /** 脉络页报上来的节目录（文献 → 节）：outline_digest_status 照它回一份「都生成好了」。 */
  const digests = new Map<number, Array<{ key: string; position: number; title?: string }>>();

  /** 照 Tauri Channel 的约定往回调里送一条：{index, message}。 */
  const send = (channel: { id: number }, index: number, message: unknown) => {
    const callback = callbacks.get(channel.id);
    callback?.({ index, message });
  };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /**
   * 按原文长度生成一段长度相称的中文假译文（R6-B/D5）：中译英通常约为原文字数的
   * 0.7 倍；内容用几句常见的学术中文，带一点公式记号，确定性（同一段永远同一段译文）。
   */
  const translateDemo = (source: string): string => {
    const pool = [
      "我们在真实数据集上对所提方法进行了系统评估，并与多个强基线进行了对比。",
      "实验结果表明，该模型在各项指标上均取得了一致的提升，且额外开销可以接受。",
      "值得指出的是，注意力权重的分布与任务难度之间存在显著的相关性，详见分析。",
      "消融研究进一步验证了各组件的贡献，其中表征层的改进最为显著，详见附录。",
      "我们把问题形式化为一个约束优化，并给出其最优解的封闭表达与收敛性证明。",
    ];
    const target = Math.max(4, Math.round([...source].length * 0.7));
    let out = "";
    for (let i = 0; [...out].length < target; i += 1) {
      out += pool[i % pool.length] ?? "";
    }
    return [...out].slice(0, target).join("");
  };

  /** 各篇的 PDF（Vite 直接给仓库里的真实样本；id 与 papers 表里列出的文件对应）。 */
  const pdfOf = (paperId: number): string =>
    paperId === 2
      ? "/src-tauri/tests/fixtures/1810.04805.pdf"
      : paperId === 4
        ? "/src-tauri/tests/fixtures/1902.10197.pdf"
        : paperId === 6
          ? "/src/__tests__/overflow/fixtures/blank-page.pdf"
          : data.pdfUrl;

  const handlers: Record<string, (args: Record<string, never>) => unknown> = {
    get_setting: (args) => data.settings[String(args.key)] ?? null,
    set_setting: (args) => {
      data.settings[String(args.key)] = String(args.value);
      return null;
    },
    list_papers: (args) => {
      const scope = args.scope as { kind: string; id?: number } | undefined;
      if (scope?.kind === "collection") {
        return data.papers.filter((paper) => paper.collectionId === scope.id);
      }
      if (scope?.kind === "unassigned") {
        return data.papers.filter((paper) => paper.collectionId === null);
      }
      return data.papers;
    },
    list_collections: () => data.collections,
    list_research_skills: () => [
      {
        id: "academic-paper",
        name: "学术论文写作",
        description: "论文规划、大纲、写作、修改、摘要、引用检查与格式转换。",
        entry: "academic-paper/SKILL.md",
      },
      {
        id: "academic-paper-reviewer",
        name: "论文评审",
        description: "多视角同行评审、复审、方法学聚焦与修改意见路线图。",
        entry: "academic-paper-reviewer/SKILL.md",
      },
      {
        id: "academic-pipeline",
        name: "全流程科研管线",
        description: "从研究到定稿的完整流程、诚信核查与阶段性收口。",
        entry: "academic-pipeline/SKILL.md",
      },
      {
        id: "deep-research",
        name: "深度研究",
        description: "研究问题、文献扫描、证据综合与系统综述式深研。",
        entry: "deep-research/SKILL.md",
      },
      {
        id: "sr-screener",
        name: "系统综述筛选",
        description: "按纳入 / 排除标准筛选题录或全文，并处理复核与报告计数。",
        entry: "sr-screener/SKILL.md",
      },
    ],
    list_chat_sessions: (args) => {
      const paperId = args.paperId as number | null;
      return paperId === null || paperId === undefined
        ? data.sessions.filter((session) => session.kind === "workspace")
        : data.sessions.filter(
            (session) => session.kind === "workspace" || session.paperId === paperId,
          );
    },
    list_chat_messages: (args) => data.messages[String(args.sessionId)] ?? [],
    // 会话的增删改 + 发送（R5-A/A1 起首页发送要真的建会话、出回答，聊天视图才进得去）。
    create_chat_session: (args) => {
      const id = data.sessions.reduce((max, item) => Math.max(max, Number(item.id)), 0) + 1;
      const record = {
        id,
        paperId: args.paperId ?? null,
        kind: args.kind ?? "workspace",
        title: args.title || "新会话",
        backend: "auto",
        agentSessionId: "",
        scope: args.scope ?? (args.kind === "paper" ? "document" : "software"),
        collectionId: args.collectionId ?? null,
        permission: null,
        createdAt: NOW,
        updatedAt: NOW,
      };
      data.sessions = [record, ...data.sessions];
      data.messages[String(id)] = [];
      return record;
    },
    rename_chat_session: (args) => {
      const target = data.sessions.find((item) => item.id === args.sessionId);
      if (target) target.title = args.title;
      return null;
    },
    delete_chat_session: (args) => {
      data.sessions = data.sessions.filter((item) => item.id !== args.sessionId);
      delete data.messages[String(args.sessionId)];
      return null;
    },
    // 清空当前会话的对话历史（R5-C 交接：入口挪回对话面板里面，R5-A/A4）：会话本身留着。
    clear_chat: (args) => {
      data.messages[String(args.sessionId)] = [];
      return null;
    },
    // 换这个会话的权限档（R5-A/A4）：null = 回到「跟设置里的默认档」。不动 updatedAt（不打乱
    // 列表次序），与 Rust 端 set_session_permission 一致。
    set_chat_session_permission: (args) => {
      const target = data.sessions.find((item) => item.id === args.sessionId);
      if (target) target.permission = args.permission ?? null;
      return null;
    },
    agent_send: async (args) => {
      const channel = args.onEvent as { id: number } | undefined;
      const reply =
        "这是一段演示回答：分三点说明这个方向的做法，每一点都有两三行，足够把气泡撑起来看排版。";
      // Tauri 的 Channel 按序号依次送（乱序的先攒着）：这里的序号必须一条接一条，不然后面
      // 的事件永远排在「待送」里（三期 R5-A/A3 加 imagesDropped 时踩到）。
      let index = 0;
      const emit = (message: unknown) => send(channel ?? { id: -1 }, index++, message);
      emit({
        type: "started",
        backend: "pi",
        sessionRef: `session-${args.sessionId}`,
        model: "fake-model",
      });
      for (let start = 0; start < reply.length; start += 8) {
        await sleep(8);
        emit({
          type: "textDelta",
          content: reply.slice(start, start + 8),
        });
      }
      // 带图的提问（三期 R5-A/A3）：用户文本里带 IMGFAIL 记号时假装当前模型不支持图片——
      // 发一条 imagesDropped（主应用那边去掉图重问），消息里的图记「模型没看到」。
      const images: Array<{ mimeType: string; data: string }> = Array.isArray(args.images)
        ? args.images
        : [];
      const dropped = images.length > 0 && String(args.userContent ?? "").includes("IMGFAIL");
      if (dropped) {
        emit({
          type: "status",
          status: "imagesDropped",
          reason:
            "当前模型不支持图片，已去掉图片、只按文字重新提问。（image content is not supported by this model）",
        });
      }
      emit({ type: "model", name: "fake-model" });
      const sessionId = Number(args.sessionId);
      const list = data.messages[String(sessionId)] ?? [];
      list.push(
        {
          id: list.length + 1,
          sessionId,
          paperId: args.paperId ?? null,
          role: "user",
          content: String(args.userContent ?? ""),
          reasoning: "",
          toolCalls: "",
          images: images.length > 0 ? JSON.stringify(images) : "",
          imagesSeen: !dropped,
          createdAt: NOW,
        },
        {
          id: list.length + 2,
          sessionId,
          paperId: args.paperId ?? null,
          role: "assistant",
          content: reply,
          reasoning: "",
          toolCalls: "",
          backend: "pi",
          model: "fake-model",
          createdAt: NOW,
        },
      );
      data.messages[String(sessionId)] = list;
      return {
        stop: "stop",
        content: reply,
        reasoning: "",
        model: "fake-model",
        backend: "pi",
        degraded: false,
        usage: null,
        error: null,
      };
    },
    list_model_providers: () => data.providers,
    update_ui_context: (args) => ({
      paperId: args.paperId ?? null,
      page: args.page ?? 1,
      selection: args.selection ?? "",
      updatedUnix: 0,
    }),
    pending_permissions: () => [],
    agent_backend_status: () => data.backendStatus,
    warm_model: () => null,
    is_debug_build: () => false,
    // 更新埋点（Gitee 镜像验收）：假后端收下不落盘；读日志给空列表。
    record_updater_event: () => null,
    read_updater_log: () => [],
    papers_missing_page_texts: () => [],
    // 科研大脑（四期 M1）：抽取队列总览 + 控制命令。假后端给一个「跑完了」的空库。
    kg_brain_status: () => ({
      pending: 1,
      running: 0,
      done: 3,
      failed: 0,
      notEnqueued: 0,
      current: null,
      failedPapers: [],
      totalTriples: 934,
      totalPromptTokens: 52919,
      totalCompletionTokens: 22189,
      // 译名回填（五期 UX1/G3）：给一点没译完的，设置页上「补中文译名」与进度才露出来；
      // 进度底数（五期 B1/B2）给一轮翻到一半的，第二根进度条才露出来。
      zhRunning: false,
      zhPending: 12,
      zhNote: "",
      zhTotal: 52,
      zhDone: 40,
      zhBatches: 2,
      zhBatch: 2,
      // 「自动生成要点」开关（五期 E-2/F6）：设置页那个勾选框读它。
      autoDigest: data.digestAutoDigest,
      // 「自动抽取新文献」开关（v0.4.7 起缺省关）：设置页那个勾选框读它。
      autoExtract: data.brainAutoExtract,
    }),
    kg_set_brain_auto: (args) => {
      data.brainAutoExtract = args.enabled !== false;
      return null;
    },
    // 拨了就记住：设置页的勾选框和脉络状态行读的是同一个值。
    kg_set_brain_auto_digest: (args) => {
      data.digestAutoDigest = args.on !== false;
      return null;
    },
    kg_set_brain_queue_paused: () => null,
    kg_set_brain_backfill_zh: () => null,
    kg_retry_failed_extractions: () => 0,
    kg_extract_paper_now: () => null,
    // 「知识」标签页（四期 M2）：一篇小而全的假子图（长实体名用来看列表截断）。
    kg_paper_subgraph: () => ({
      paperId: 4,
      nodes: [
        {
          id: 1,
          name: "FlashAttention",
          nameZh: "闪速注意力",
          entityType: "method",
          mentionCount: 9,
          firstSeenSegment: 1,
          firstSeenPage: 1,
        },
        {
          id: 2,
          name: "IO-Awareness——一个特别长的实体名，用来看三元组列表里的截断和悬停提示",
          nameZh: "",
          entityType: "concept",
          mentionCount: 5,
          firstSeenSegment: 2,
          firstSeenPage: 1,
        },
        {
          id: 3,
          name: "BERT",
          nameZh: "双向编码器",
          entityType: "",
          mentionCount: 3,
          firstSeenSegment: 3,
          firstSeenPage: 2,
        },
      ],
      edges: [
        {
          id: 11,
          subjectId: 1,
          objectId: 2,
          predicate: "基于",
          predicateNorm: "基于",
          confidence: 0.92,
          sourceSegment: 2,
          sourcePage: 1,
          edited: false,
        },
        {
          id: 12,
          subjectId: 1,
          objectId: 3,
          predicate: "优于",
          predicateNorm: "优于",
          confidence: 0.81,
          sourceSegment: 3,
          sourcePage: 2,
          edited: false,
        },
      ],
    }),
    kg_paper_extraction: () => ({
      paperId: 4,
      status: "done",
      segmentsDone: 3,
      segmentsTotal: 3,
      triples: 2,
      promptTokens: 1200,
      completionTokens: 300,
      model: "fake-model",
      providerName: "假供应商",
      finishedAt: "2026-12-27 04:51:30",
      lastError: "",
      manual: true,
      autoExtract: data.brainAutoExtract,
    }),
    kg_update_triple: () => null,
    kg_delete_triple: () => null,
    kg_reextract_paper: () => null,
    // 脉络页每一节的内容（五期 E-2）。分段范围给空：假子图的关系都走页级兜底归节。
    // 要点缓存不跑模型：报上来的节各回一条小结、两条要点（来源段 1、2）。
    kg_segment_spans: () => [],
    outline_digest_sync: (args) => {
      const items = Array.isArray(args.items as unknown)
        ? (args.items as Array<{ key: string; position: number; title?: string }>)
        : [];
      digests.set(Number(args.paperId), items);
      return {
        modelConfigured: data.digestModelConfigured,
        autoDigest: data.digestAutoDigest,
        total: items.length,
        todo: 0,
        queued: 0,
        running: 0,
        done: items.length,
        failed: 0,
        missingInput: [],
      };
    },
    outline_digest_put_inputs: (args) =>
      Array.isArray(args.inputs as unknown) ? (args.inputs as unknown[]).length : 0,
    outline_digest_status: (args) => {
      // 没配模型、或者「自动生成要点」关着时谁也生成不了：节都停在排队里（真后端一样）。
      const generated = data.digestModelConfigured && data.digestAutoDigest;
      const items = (digests.get(Number(args.paperId)) ?? []).map((item, index) => ({
        key: item.key,
        status: generated ? "done" : "queued",
        summary: generated
          ? `这一节讲了 ${item.title ?? "演示主题"} 的做法与结论，是一句演示用的小结。`
          : "",
        points: generated
          ? [
              { text: `演示要点：${item.title ?? "本节"} 的第一条结论出自第一段正文。`, source: 1 },
              { text: `演示要点：第二条结论出自第二段正文（第 ${index + 1} 节）。`, source: 2 },
            ]
          : [],
        // 数据与结果（v0.4.3 C 线第 5 条）：演示条目撑出「数据与结果」区块的排布。
        datasets: generated
          ? [
              { name: "AVeriTeC", source: 1 },
              { name: "PubHealth", source: 2 },
            ]
          : [],
        results: generated
          ? [
              { metric: "macro-F1", value: "64.46%", source: 1 },
              { metric: "accuracy", value: "67.75%", source: 2 },
            ]
          : [],
        attempts: 0,
        error: "",
      }));
      return {
        modelConfigured: data.digestModelConfigured,
        autoDigest: data.digestAutoDigest,
        manualPending: 0,
        items,
      };
    },
    outline_digest_retry: () => null,
    outline_digest_focus: () => null,
    // 全库合并图（四期 M3）：一篇小样本（含一个跨文献实体，用来看环纹球）。
    kg_library_graph: () => ({
      nodes: [
        {
          key: "attention",
          name: "Attention",
          nameZh: "注意力",
          entityType: "method",
          papers: [1],
          origins: [{ paperId: 1, page: 1, segment: 1, mentions: 9 }],
          mentionCount: 9,
          degree: 3,
        },
        {
          key: "bert",
          name: "BERT",
          nameZh: "双向编码器",
          entityType: "model",
          papers: [2],
          origins: [{ paperId: 2, page: 1, segment: 1, mentions: 6 }],
          mentionCount: 6,
          degree: 2,
        },
        {
          key: "transformer",
          name: "Transformer——一个特别长的实体名，用来看悬停卡片里的截断与全文",
          nameZh: "",
          entityType: "",
          papers: [1, 2],
          origins: [
            { paperId: 1, page: 1, segment: 2, mentions: 7 },
            { paperId: 2, page: 1, segment: 1, mentions: 5 },
          ],
          mentionCount: 12,
          degree: 4,
        },
        {
          key: "gan",
          name: "GAN",
          nameZh: "",
          entityType: "",
          papers: [3],
          origins: [{ paperId: 3, page: 1, segment: 1, mentions: 4 }],
          mentionCount: 4,
          degree: 1,
        },
      ],
      links: [
        {
          source: "attention",
          target: "transformer",
          predicate: "基于",
          predicateNorm: "基于",
          count: 3,
          papers: [1],
          origins: [{ paperId: 1, page: 1, segment: 1 }],
          confidence: 0.92,
        },
        {
          source: "bert",
          target: "transformer",
          predicate: "基于",
          predicateNorm: "基于",
          count: 2,
          papers: [2],
          origins: [{ paperId: 2, page: 1, segment: 1 }],
          confidence: 0.88,
        },
        {
          source: "transformer",
          target: "gan",
          predicate: "优于",
          predicateNorm: "优于",
          count: 1,
          papers: [3],
          origins: [{ paperId: 3, page: 2, segment: 5 }],
          confidence: 0.7,
        },
      ],
      totalNodes: 4,
      totalLinks: 3,
      omittedNodes: 0,
      omittedLinks: 0,
      nodeCap: 2000,
    }),
    read_paper: (args) =>
      fetch(pdfOf(Number(args.paperId))).then((response) => {
        if (!response.ok) throw new Error(`样本 PDF 取不到：HTTP ${response.status}`);
        return response.arrayBuffer();
      }),
    mineru_parse_paper: () => {
      throw new Error("fake backend: MinerU unavailable");
    },
    save_page_texts: (args) => {
      const paperId = String(args.paperId);
      const incoming = Array.isArray(args.pages as unknown)
        ? (args.pages as Array<{ pageNo: number; text: string }>)
        : [];
      const current = new Map((data.pageTexts[paperId] ?? []).map((page) => [page.pageNo, page]));
      for (const page of incoming) current.set(page.pageNo, page);
      data.pageTexts[paperId] = [...current.values()].sort((a, b) => a.pageNo - b.pageNo);
      // 只留命令名与「页文本已写过」给取证导航脚本探；不把页文本整份再复制到诊断对象。
      (window as unknown as { __FAKE__: { pageTextPapers?: number[] } }).__FAKE__.pageTextPapers ??=
        [];
      const seen = (window as unknown as { __FAKE__: { pageTextPapers: number[] } }).__FAKE__
        .pageTextPapers;
      const numericId = Number(args.paperId);
      if (!seen.includes(numericId)) seen.push(numericId);
      return { written: incoming.length, skipped: 0 };
    },
    get_page_texts: (args) =>
      (data.pageTexts[String(args.paperId)] ?? []).filter(
        (page) =>
          page.pageNo >= Number(args.fromPage ?? 1) &&
          page.pageNo <= Number(args.toPage ?? 999_999),
      ),
    update_reading_progress: () => null,
    list_notes: (args) => data.notes.filter((note) => note.paperId === args.paperId),
    list_highlights: (args) => data.highlights.filter((item) => item.paperId === args.paperId),
    // 加文字备注（R6-B/D3 起译文侧也能加，浏览器里的用例走这条路）：照前端送来的锚落库。
    create_note: (args) => {
      const input = args.input as Record<string, unknown>;
      const record = {
        id: Math.max(0, ...data.notes.map((item) => Number(item.id))) + 1,
        paperId: Number(args.paperId),
        page: Number(input.page ?? 1),
        anchorType: "text",
        posX: 0,
        posY: 0,
        color: "",
        textStart: input.textStart ?? null,
        textEnd: input.textEnd ?? null,
        textQuote: String(input.textQuote ?? ""),
        content: String(input.content ?? ""),
        // 照 Rust 端：不给来源 = 原文。
        side: input.side === "translated" ? "translated" : "original",
        createdAt: "2026-12-28 05:00:00",
      };
      data.notes.push(record);
      return record;
    },
    // 加底色（R5-B/B5 起浏览器里的交互用例也走这条路）：照前端送来的落点落库，回一条记录。
    create_highlight: (args) => {
      const input = args.input as Record<string, unknown>;
      const record = {
        id: Math.max(0, ...data.highlights.map((item) => Number(item.id))) + 1,
        paperId: Number(args.paperId),
        page: Number(input.page),
        color: String(input.color),
        textStart: Number(input.textStart),
        textEnd: Number(input.textEnd),
        textQuote: String(input.textQuote ?? ""),
        // 这段函数体会被送进页面执行，引用不了模块里的常量：时间戳现写。
        createdAt: "2026-12-27 05:00:00",
        updatedAt: "2026-12-27 05:00:00",
      };
      data.highlights.push(record);
      ((window as unknown as { __FAKE__: { created?: unknown[] } }).__FAKE__.created ??= []).push(
        record,
      );
      return record;
    },
    get_paper_translation: (args) => translations.get(Number(args.paperId)) ?? [],
    // 书签标题批量译名（五期 P5B2/D2）：给每个标题回一个演示译名（真后端是查缓存 / 调模型）。
    translate_outline_titles: (args) => {
      const titles = Array.isArray(args.titles as unknown) ? (args.titles as string[]) : [];
      return Object.fromEntries(titles.map((title, index) => [title, `演示译名${index + 1}`]));
    },
    // 打开译文时的对账（P5B2/C1）：假后端的缓存永远按现切法存，不用补译。
    translation_needs_resync: () => false,
    translate_paper: (args) => {
      const paperId = Number(args.paperId);
      // Attention 那篇用 Rust 分段器的真实产物；别的篇（R5-B 取证的 R-GCN）按全文空行现切，
      // 段落与版面真的对得上，译文页才画得出块。
      const source =
        paperId === 1
          ? data.segments
          : String(args.fullText ?? "")
              .split("\n\n")
              .filter((text) => text.trim() !== "")
              .map((text, index) => ({ segmentIndex: index, sourceText: text }));
      const done = source.map((segment) => ({
        paperId,
        segmentIndex: segment.segmentIndex,
        sourceText: segment.sourceText,
        // R6-B/D5 起：整篇翻译的假译文按原文长度等比例生成（真实中译英的长度比），
        // 译文页的字号 / 截断表现才接近真机；划线翻译那张卡仍用长的演示文。
        translatedText: translateDemo(segment.sourceText),
        status: "done",
        model: "fake-model",
        updatedAt: "2026-12-27 04:58:51",
      }));
      translations.set(paperId, done);
      const channel = args.onProgress as { id: number } | undefined;
      if (channel) {
        // 开场事件（segmentIndex = -1）+ 每段的完成事件，和 Rust 端推的一样。
        send(channel, 0, {
          done: 0,
          total: done.length,
          segmentIndex: -1,
          started: false,
          ok: true,
          error: null,
          translated: null,
        });
        done.forEach((segment, index) =>
          send(channel, index + 1, {
            done: index + 1,
            total: done.length,
            segmentIndex: segment.segmentIndex,
            started: false,
            ok: true,
            error: null,
            translated: segment.translatedText,
          }),
        );
      }
      return done;
    },
    translate_selection: async (args) => {
      // 和真的一样是流式：每 6 个字符推一条 delta，最后以返回值为准。
      const channel = args.onEvent as { id: number } | undefined;
      for (let start = 0; start < data.translated.length; start += 6) {
        await sleep(12);
        send(channel ?? { id: -1 }, start / 6, {
          type: "delta",
          content: data.translated.slice(start, start + 6),
        });
      }
      return { content: data.translated, reasoning: "", finishReason: "stop" };
    },
    default_provider_base_url: (args) =>
      data.baseUrls[String(args.providerType)] ?? "https://example.invalid/v1",
    // 「获取」拉模型名（设置页弹窗；R5/C5 内联列表的取证样本）。
    list_models: () => [
      "fake-model",
      "fake-model-long-name-v3",
      "qwen3:8b",
      "deepseek-reasoner-with-a-very-long-name-0001",
    ],
  };

  (
    window as unknown as { __TAURI_EVENT_PLUGIN_INTERNALS__: unknown }
  ).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  (window as unknown as { __FAKE__: unknown }).__FAKE__ = { unknown };
  (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { label: "main", windowLabel: "main" },
    },
    transformCallback(callback: (raw: unknown) => void, once = false) {
      const id = nextId++;
      callbacks.set(
        id,
        once
          ? (raw) => {
              callbacks.delete(id);
              callback(raw);
            }
          : callback,
      );
      return id;
    },
    unregisterCallback(id: number) {
      callbacks.delete(id);
    },
    convertFileSrc: (path: string) => "http://asset.localhost/" + encodeURIComponent(path),
    invoke: async (cmd: string, args: Record<string, never> = {}) => {
      // 插件调用在假后端里不存在：更新检查答「没有新版本」，其余装作成功（和垫片页一致）。
      if (cmd.startsWith("plugin:")) {
        return cmd === "plugin:updater|check" ? null : nextId++;
      }
      const handler = handlers[cmd];
      if (!handler) {
        unknown.push(cmd);
        return null;
      }
      return handler(args);
    },
  };
}

/** 生成装进页面的那段脚本。主题跟用例走（设置表的权威值）；overrides 改样本里的个别字段。 */
export function fakeInitScript(
  theme: ThemeName,
  overrides: Partial<{
    digestModelConfigured: boolean;
    digestAutoDigest: boolean;
    brainAutoExtract: boolean;
  }> = {},
): { content: string } {
  const data = { ...DATA, settings: { theme, translation_concurrency: "2" }, ...overrides };
  return { content: `(${installFakeBackend.toString()})(${JSON.stringify(data)});` };
}
