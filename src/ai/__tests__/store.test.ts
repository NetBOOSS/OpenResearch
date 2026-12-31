import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import type { AgentBackendStatus, AgentEvent, TurnOutcome } from "../../api/agent";
import type { ChatMessageRecord, ChatOutcome, ChatSession, StreamHandlers } from "../../api/chat";

const mocks = vi.hoisted(() => ({
  listChatSessions: vi.fn(),
  createChatSession: vi.fn(),
  renameChatSession: vi.fn(),
  deleteChatSession: vi.fn(),
  listChatMessages: vi.fn(),
  clearChat: vi.fn(),
  setChatSessionPermission: vi.fn(),
  streamTranslation: vi.fn(),
  agentSend: vi.fn(),
  agentCancel: vi.fn(),
  agentBackendStatus: vi.fn(),
  updateUiContext: vi.fn(),
  pendingPermissions: vi.fn(),
  answerPermission: vi.fn(),
}));

vi.mock("../../api/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/chat")>();
  return { ...actual, ...mocks };
});

vi.mock("../../api/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/agent")>();
  return { ...actual, ...mocks };
});

vi.mock("../../api/permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/permissions")>();
  return { ...actual, ...mocks };
});

/** store 是模块级单例：每个用例前取一份干净的实例。 */
async function freshStore() {
  vi.resetModules();
  return import("../store");
}

type Store = typeof import("../store");

/** 手动推进流：调用传给 agentSend 的事件回调。 */
type AgentCall = { input: Record<string, unknown>; onEvent: (event: AgentEvent) => void };

function agentCall(index: number): AgentCall {
  const call = mocks.agentSend.mock.calls[index];
  return {
    input: call?.[0] as Record<string, unknown>,
    onEvent: call?.[1] as (event: AgentEvent) => void,
  };
}

function lastAgentCall(): AgentCall {
  return agentCall(mocks.agentSend.mock.calls.length - 1);
}

const emit = (event: AgentEvent) => lastAgentCall().onEvent(event);

/** 一轮的权威结果（命令的返回值）。 */
const outcome = (overrides: Partial<TurnOutcome> = {}): TurnOutcome => ({
  stop: "stop",
  content: "答",
  reasoning: "",
  model: "test-model",
  backend: "pi",
  degraded: false,
  usage: null,
  error: null,
  ...overrides,
});

const sidecar = (state: AgentBackendStatus["state"]): AgentBackendStatus => ({
  state,
  failures: 0,
  pid: null,
  logPath: state === "missing" ? "" : "/tmp/logs/sidecar.log",
});

/** 文献 7 的一个文献会话（id 自定）。 */
const session = (id: number, overrides: Partial<ChatSession> = {}): ChatSession => ({
  id,
  paperId: 7,
  kind: "paper",
  title: `会话${id}`,
  backend: "auto",
  agentSessionId: "",
  scope: "document" as const,
  collectionId: null,
  createdAt: `2026-12-25 10:00:0${id}`,
  updatedAt: `2026-12-25 10:00:0${id}`,
  ...overrides,
});

const record = (
  id: number,
  role: "user" | "assistant",
  content: string,
  reasoning = "",
): ChatMessageRecord => ({
  id,
  sessionId: 1,
  paperId: 7,
  role,
  content,
  reasoning,
  toolCalls: "",
  createdAt: `2026-12-25 10:00:0${id}`,
});

function reader(page = 3) {
  return {
    currentPage: () => page,
    pageText: vi.fn(async (n: number) => `第 ${n} 页的文本`),
  };
}

let store: Store;
/** 新建会话时往后排的 id。 */
let nextSessionId: number;
/** 「后端」里已有的会话：没单独设定列表时，列表命令按上下文筛它，新建的会话进这里。 */
let backendSessions: ChatSession[];

beforeEach(async () => {
  vi.clearAllMocks();
  nextSessionId = 100;
  backendSessions = [];
  mocks.listChatSessions.mockImplementation(async (paperId: number | null) =>
    backendSessions.filter((item) =>
      paperId === null
        ? item.kind === "workspace"
        : item.paperId === paperId || item.kind === "workspace",
    ),
  );
  mocks.listChatMessages.mockResolvedValue([]);
  mocks.clearChat.mockResolvedValue(undefined);
  mocks.renameChatSession.mockResolvedValue(undefined);
  mocks.deleteChatSession.mockResolvedValue(undefined);
  // 新建出来的会话：按传进去的类型、文献建，名字是后端给的默认名。
  mocks.createChatSession.mockImplementation(async (input: Record<string, unknown>) => {
    const created = session(nextSessionId++, {
      kind: input.kind as ChatSession["kind"],
      paperId: (input.paperId ?? null) as number | null,
      title: "新会话",
      ...(input.scope !== undefined ? { scope: input.scope as ChatSession["scope"] } : {}),
      ...(input.collectionId !== undefined
        ? { collectionId: input.collectionId as number | null }
        : {}),
    });
    backendSessions = [created, ...backendSessions];
    return created;
  });
  mocks.agentCancel.mockResolvedValue(true);
  mocks.agentBackendStatus.mockResolvedValue(sidecar("ready"));
  mocks.updateUiContext.mockResolvedValue({
    paperId: null,
    page: 1,
    selection: "",
    updatedUnix: 0,
  });
  store = await freshStore();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("openConversation：上下文与会话列表", () => {
  it("列出这个上下文的会话，打开最近用过的那个；历史里正文与思考过程各归各位", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1), session(2)]);
    mocks.listChatMessages.mockResolvedValue([
      record(1, "user", "这段什么意思"),
      record(2, "assistant", "意思是……", "先想一想"),
    ]);
    await store.openConversation(7);
    await flushPromises();

    expect(mocks.listChatSessions).toHaveBeenCalledWith(7);
    expect(mocks.listChatMessages).toHaveBeenCalledWith(1);
    expect(store.chat.paperId).toBe(7);
    expect(store.chat.sessions.map((item) => item.id)).toEqual([1, 2]);
    expect(store.chat.session?.id).toBe(1);
    expect(store.chat.messages.map((m) => [m.role, m.content, m.reasoning])).toEqual([
      ["user", "这段什么意思", ""],
      ["assistant", "意思是……", "先想一想"],
    ]);
    expect(store.chat.loadingHistory).toBe(false);
    // 历史消息里没有记后端与模型名；读出来的回答不在「生成中」（B8 界面实测：曾在
    // 每条历史回答下面都挂着「正在生成…」）。
    expect(store.chat.messages[1]).toMatchObject({
      backend: null,
      model: "",
      cut: null,
      streaming: false,
    });
  });

  it("切到另一篇文献：换掉会话与历史；没有打开文献时是工作台会话（列表传 null）", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    mocks.listChatMessages.mockResolvedValue([record(1, "user", "第一篇的问题")]);
    await store.openConversation(7);
    store.chat.draft = "残留的草稿";
    mocks.listChatSessions.mockResolvedValue([session(3, { paperId: 8 })]);
    mocks.listChatMessages.mockResolvedValue([record(9, "user", "第二篇的问题")]);
    await store.openConversation(8);
    await flushPromises();

    expect(store.chat.paperId).toBe(8);
    expect(store.chat.session?.id).toBe(3);
    expect(store.chat.draft).toBe("");
    expect(store.chat.messages.map((m) => m.content)).toEqual(["第二篇的问题"]);

    mocks.listChatSessions.mockResolvedValue([
      session(4, { paperId: null, kind: "workspace", title: "跨文献的想法" }),
    ]);
    mocks.listChatMessages.mockResolvedValue([]);
    await store.openConversation(null);
    expect(store.chat.paperId).toBeNull();
    expect(mocks.listChatSessions).toHaveBeenLastCalledWith(null);
    // 工作台会话不绑定文献，照样能打开。
    expect(store.chat.session?.kind).toBe("workspace");
    expect(store.chat.messages).toEqual([]);
  });

  it("阅读态只打开这篇文献的文档级会话：没有就停在空态，不拿目录级 / 软件级历史顶上", async () => {
    const directory = session(61, {
      kind: "workspace",
      paperId: null,
      title: "目录级会话",
      scope: "directory",
      collectionId: 9,
    });
    const software = session(62, {
      kind: "workspace",
      paperId: null,
      title: "软件级会话",
    });
    mocks.listChatSessions.mockResolvedValue([directory, software]);
    mocks.listChatMessages.mockResolvedValue([]);
    await store.openConversation(7, 3);
    await flushPromises();

    // 目录级从阅读态的列表里整个去掉；软件级留着（保留软件级，v0.4.7 验收第 3 条）。
    expect(store.chat.sessions.map((item) => item.id)).toEqual([62]);
    expect(store.chat.session).toBeNull();
    expect(store.chat.messages).toEqual([]);
    expect(store.chat.loadingHistory).toBe(false);
    expect(store.chat.scopeChoice).toBe("document");
  });

  it("阅读态有文档级会话时打开它，不打开排在更前的目录级 / 软件级会话", async () => {
    const directory = session(61, {
      kind: "workspace",
      paperId: null,
      title: "目录级会话",
      scope: "directory",
      collectionId: 9,
    });
    const software = session(62, {
      kind: "workspace",
      paperId: null,
      title: "软件级会话",
    });
    const documentSession = session(63, { title: "这篇文献的会话" });
    mocks.listChatSessions.mockResolvedValue([directory, software, documentSession]);
    mocks.listChatMessages.mockResolvedValue([]);
    await store.openConversation(7, 3);
    await flushPromises();

    expect(store.chat.sessions.map((item) => item.id)).toEqual([62, 63]);
    expect(store.chat.session?.id).toBe(63);
    expect(store.chat.scopeChoice).toBe("document");
  });

  it("历史读不出来时给出原因，不抛错", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    mocks.listChatMessages.mockRejectedValue({ kind: "api", message: "数据库正忙。" });
    await store.openConversation(7);
    expect(store.chat.error).toBe("读取对话历史失败：接口错误：数据库正忙。");
    expect(store.chat.loadingHistory).toBe(false);
  });

  it("会话列表读不出来时给出原因", async () => {
    mocks.listChatSessions.mockRejectedValue({ kind: "api", message: "数据库正忙。" });
    await store.openConversation(7);
    expect(store.chat.error).toBe("读取会话列表失败：接口错误：数据库正忙。");
    expect(store.chat.sessions).toEqual([]);
    expect(store.chat.loadingHistory).toBe(false);
  });

  it("这个上下文还没有会话：不建空的，等第一条消息发出去再建", async () => {
    await store.openConversation(7);
    expect(mocks.createChatSession).not.toHaveBeenCalled();
    expect(store.chat.session).toBeNull();
    expect(store.chat.loadingHistory).toBe(false);
  });

  it("bindContext：上下文没变（面板收起再展开）不重新绑定，变了才绑", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    store.bindContext(7);
    await flushPromises();
    store.bindContext(7);
    await flushPromises();
    // 只数这次上下文的调用。（R4/T3～R5-A/A1 之间 openConversation 还会为左栏「科研对话」
    // 分组另读一次 null 列表；A2 删了那个分组，现在一次绑定只读这一个上下文的列表。）
    const callsFor = (id: number | null) =>
      mocks.listChatSessions.mock.calls.filter((args) => args[0] === id).length;
    expect(callsFor(7)).toBe(1);
    expect(callsFor(null)).toBe(0);

    store.bindContext(8);
    await flushPromises();
    expect(callsFor(8)).toBe(1);
    expect(callsFor(7)).toBe(1);
    expect(mocks.listChatSessions).toHaveBeenLastCalledWith(8);
  });
});

describe("会话管理：切换、新建、重命名、删除", () => {
  it("切会话：历史换成那个会话的（旧会话记录里的 backend 不影响发送，R2/T1）", async () => {
    mocks.listChatSessions.mockResolvedValue([
      session(1, { backend: "direct" }),
      session(2, { title: "方法对比" }),
    ]);
    mocks.listChatMessages.mockImplementation(async (id: number) =>
      id === 1 ? [record(1, "user", "第一个会话的问题")] : [record(5, "user", "第二个会话的问题")],
    );
    await store.openConversation(7);
    expect(store.chat.session?.id).toBe(1);

    await store.selectSession(2);
    expect(store.chat.session?.title).toBe("方法对比");
    expect(mocks.listChatMessages).toHaveBeenLastCalledWith(2);
    expect(store.chat.messages.map((m) => m.content)).toEqual(["第二个会话的问题"]);

    // 列表里没有的 id：什么都不做。
    await store.selectSession(99);
    expect(store.chat.session?.id).toBe(2);
  });

  it("新建会话：开着文献建的是它的文献会话，没开文献建的是工作台会话；建好就切过去", async () => {
    await store.openConversation(7);
    await store.createSession();
    expect(mocks.createChatSession).toHaveBeenLastCalledWith({
      kind: "paper",
      paperId: 7,
    });
    expect(store.chat.session).toMatchObject({ id: 100, kind: "paper", title: "新会话" });
    expect(store.chat.sessions.map((item) => item.id)).toEqual([100]);
    expect(store.chat.messages).toEqual([]);

    await store.openConversation(null);
    await store.createSession();
    expect(mocks.createChatSession).toHaveBeenLastCalledWith({
      kind: "workspace",
      paperId: null,
    });
    expect(store.chat.session).toMatchObject({ id: 101, kind: "workspace", paperId: null });
  });

  it("新建失败时给出原因", async () => {
    await store.openConversation(7);
    mocks.createChatSession.mockRejectedValue("数据库正忙");
    await store.createSession();
    expect(store.chat.error).toBe("新建会话失败：数据库正忙");
    expect(store.chat.session).toBeNull();
  });

  it("重命名会话：列表和当前会话上的名字都改；空名字不发、给出原因", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);

    await store.renameSession(1, "  方法对比  ");
    expect(mocks.renameChatSession).toHaveBeenCalledWith(1, "方法对比");
    expect(store.chat.sessions[0]?.title).toBe("方法对比");
    expect(store.chat.session?.title).toBe("方法对比");

    await store.renameSession(1, "   ");
    expect(mocks.renameChatSession).toHaveBeenCalledTimes(1);
    expect(store.chat.error).toContain("重命名失败");
  });

  it("删除会话：删的是当前会话就换到剩下的第一个；删最后一个回到「还没有会话」", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1), session(2)]);
    await store.openConversation(7);
    store.chat.draft = "没发出去的草稿";

    await store.deleteSession(1);
    expect(mocks.deleteChatSession).toHaveBeenCalledWith(1);
    expect(store.chat.session?.id).toBe(2);
    expect(store.chat.sessions.map((item) => item.id)).toEqual([2]);
    expect(store.chat.draft).toBe("");

    await store.deleteSession(2);
    expect(store.chat.session).toBeNull();
    expect(store.chat.sessions).toEqual([]);
    expect(store.chat.messages).toEqual([]);
  });

  it("阅读态删掉这篇文献的最后一个会话：停在空态，不跳到软件级工作台会话", async () => {
    const software = session(62, {
      kind: "workspace",
      paperId: null,
      title: "软件级会话",
    });
    mocks.listChatSessions.mockResolvedValue([session(1), software]);
    await store.openConversation(7, 3);
    expect(store.chat.session?.id).toBe(1);

    await store.deleteSession(1);

    expect(store.chat.sessions.map((item) => item.id)).toEqual([62]);
    expect(store.chat.session).toBeNull();
    expect(store.chat.messages).toEqual([]);
  });

  it("删的不是当前会话：只从列表里拿掉；删除失败时给出原因", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1), session(2)]);
    await store.openConversation(7);
    await store.selectSession(2);

    await store.deleteSession(1);
    expect(store.chat.session?.id).toBe(2);
    expect(store.chat.sessions.map((item) => item.id)).toEqual([2]);

    mocks.deleteChatSession.mockRejectedValue("数据库正忙");
    await store.deleteSession(2);
    expect(store.chat.error).toBe("删除会话失败：数据库正忙");
    expect(store.chat.session?.id).toBe(2);
  });

  it("正在回答的会话删不掉", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>(() => undefined));
    store.chat.draft = "问";
    void store.send();
    await flushPromises();

    await store.deleteSession(1);
    expect(mocks.deleteChatSession).not.toHaveBeenCalled();
    expect(store.chat.error).toContain("还在回答");
    expect(store.chat.session?.id).toBe(1);
  });
});

describe("工具调用卡片与界面状态上报（二期 D5/D4）", () => {
  it("一轮里的事件配成卡片：进行中、没有 id 时按名字配上结果；发送前上报界面状态", async () => {
    vi.useFakeTimers();
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    store.registerReader(reader(3));
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "库里哪些文献提到注意力？";
    const sending = store.send();
    await vi.advanceTimersByTimeAsync(0);

    // 发送前上报界面状态（get_session_context 的数据源）。
    expect(mocks.updateUiContext).toHaveBeenCalledWith({ paperId: 7, page: 3, selection: "" });

    emit({ type: "toolCall", id: "", name: "search_library", summary: "query=注意力" });
    emit({
      type: "toolCall",
      id: "",
      name: "read_paper_text",
      summary: "paper_id=2 from_page=5",
    });
    const last = () => store.chat.messages[store.chat.messages.length - 1]!;
    let answer = last();
    expect(answer.toolCalls).toEqual([
      { name: "search_library", summary: "query=注意力", ok: null, brief: "", detail: "" },
      {
        name: "read_paper_text",
        summary: "paper_id=2 from_page=5",
        ok: null,
        brief: "",
        detail: "",
      },
    ]);

    // 结果按名字配对（不依赖顺序）：先回 read_paper_text 再回 search_library。
    emit({
      type: "toolResult",
      id: "",
      name: "read_paper_text",
      ok: true,
      brief: "《Deep Residual Learning》（id=2）第 5–14 页的原文：",
      detail: "《Deep Residual Learning》（id=2）第 5–14 页的原文：\n\n【第 5 页】\nThe dominant…",
    });
    emit({
      type: "toolResult",
      id: "",
      name: "search_library",
      ok: true,
      brief: "检索「注意力」命中 3 条：",
      detail:
        "检索「注意力」命中 3 条：\n1. 《Deep Residual Learning for Image Recognition》（id=2，第 5 页笔记）：残差连接和「注意力」的对比…",
    });
    answer = last();
    expect(answer.toolCalls.map((call) => [call.name, call.ok, call.brief])).toEqual([
      ["search_library", true, "检索「注意力」命中 3 条："],
      ["read_paper_text", true, "《Deep Residual Learning》（id=2）第 5–14 页的原文："],
    ]);
    // 结果摘要（卡片展开后看的）跟着各自的结果走。
    expect(answer.toolCalls.map((call) => call.detail)).toEqual([
      "检索「注意力」命中 3 条：\n1. 《Deep Residual Learning for Image Recognition》（id=2，第 5 页笔记）：残差连接和「注意力」的对比…",
      "《Deep Residual Learning》（id=2）第 5–14 页的原文：\n\n【第 5 页】\nThe dominant…",
    ]);

    emit({ type: "textDelta", content: "有 3 篇。" });
    await vi.advanceTimersByTimeAsync(0);
    resolve(outcome());
    await sending;
    await flushPromises();
  });

  it("同名工具的并行调用：结果按 id 配回各自的调用", async () => {
    vi.useFakeTimers();
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    store.registerReader(reader(3));
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "和注意力相关的都找出来";
    const sending = store.send();
    await vi.advanceTimersByTimeAsync(0);
    const last = () => store.chat.messages[store.chat.messages.length - 1]!;
    const cards = () =>
      last().toolCalls.map((call) => [call.summary, call.ok, call.brief, call.detail]);

    emit({ type: "toolCall", id: "a", name: "search_library", summary: "query=注意力" });
    emit({ type: "toolCall", id: "b", name: "search_library", summary: "query=attention" });
    // 结果倒着回来：按 id 各回各家（只按名字先来先配会串）。
    emit({
      type: "toolResult",
      id: "b",
      name: "search_library",
      ok: false,
      brief: "令牌不符，已拒绝。",
      detail: "令牌不符，已拒绝。bridge.runtime 随每次应用启动更新，请重新读取。",
    });
    emit({
      type: "toolResult",
      id: "a",
      name: "search_library",
      ok: true,
      brief: "检索「注意力」命中 1 篇：",
      detail:
        "检索「注意力」命中 1 篇：\n1. 《Deep Residual Learning for Image Recognition》（id=2，第 5 页笔记）…",
    });
    expect(cards()).toEqual([
      [
        "query=注意力",
        true,
        "检索「注意力」命中 1 篇：",
        "检索「注意力」命中 1 篇：\n1. 《Deep Residual Learning for Image Recognition》（id=2，第 5 页笔记）…",
      ],
      [
        "query=attention",
        false,
        "令牌不符，已拒绝。",
        "令牌不符，已拒绝。bridge.runtime 随每次应用启动更新，请重新读取。",
      ],
    ]);

    // 结果顺着回来也一样（只按名字倒着配会串）。
    emit({ type: "toolCall", id: "c", name: "search_library", summary: "query=自注意力" });
    emit({ type: "toolCall", id: "d", name: "search_library", summary: "query=self-attention" });
    emit({
      type: "toolResult",
      id: "c",
      name: "search_library",
      ok: true,
      brief: "检索「自注意力」命中 1 篇：",
      detail: "摘要 c",
    });
    emit({
      type: "toolResult",
      id: "d",
      name: "search_library",
      ok: true,
      brief: "检索「self-attention」命中 1 篇：",
      detail: "摘要 d",
    });
    expect(cards().slice(2)).toEqual([
      ["query=自注意力", true, "检索「自注意力」命中 1 篇：", "摘要 c"],
      ["query=self-attention", true, "检索「self-attention」命中 1 篇：", "摘要 d"],
    ]);

    resolve(outcome());
    await sending;
    await flushPromises();
  });

  it("历史里的 toolCalls JSON 还原成卡片；坏数据当没有", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    const withTools = record(2, "assistant", "有 3 篇。");
    withTools.toolCalls = JSON.stringify([
      {
        name: "search_library",
        summary: "query=注意力",
        ok: true,
        brief: "检索「注意力」命中 3 条：",
        detail: "检索「注意力」命中 3 条：\n1. 《甲》…",
      },
      // 阶段 D 早期落库的记录没有 detail：当空串，卡片照常显示。
      { name: "read_notes", summary: "paper_id=2", ok: false, brief: "还没有笔记。" },
    ]);
    const broken = record(4, "assistant", "旧回答");
    broken.toolCalls = "{not json";
    mocks.listChatMessages.mockResolvedValue([record(1, "user", "问"), withTools, broken]);
    await store.openConversation(7);
    await flushPromises();

    expect(store.chat.messages[1].toolCalls).toHaveLength(2);
    expect(store.chat.messages[1].toolCalls[0]).toMatchObject({
      name: "search_library",
      ok: true,
      brief: "检索「注意力」命中 3 条：",
      detail: "检索「注意力」命中 3 条：\n1. 《甲》…",
    });
    expect(store.chat.messages[1].toolCalls[1].detail).toBe("");
    expect(store.chat.messages[2].toolCalls).toEqual([]);
    expect(store.chat.messages[0].toolCalls).toEqual([]);
  });

  it("划选「提问」预填时把选区也上报", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    store.prefillFromSelection("ask", "注意力的实现细节", 5);
    expect(mocks.updateUiContext).toHaveBeenLastCalledWith({
      paperId: 7,
      page: 5,
      selection: "注意力的实现细节",
    });
  });
});

describe("send：流式对话", () => {
  it("发出问题后回答逐字长出来；思考过程与正文分开；完成后以完整结果为准；请求带的是会话 id", async () => {
    vi.useFakeTimers();
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    store.registerReader(reader(3));
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "  这一节讲了什么？  ";

    const sending = store.send();
    await vi.advanceTimersByTimeAsync(0);

    // 上下文来自阅读器：当前页、当前页文本。默认走科研助手；发到正在看的会话里。
    // R2/T1 后请求里不再有 backend（也没有关思考与全文的字段，R0/F3）。
    expect(lastAgentCall().input).toEqual({
      sessionId: 1,
      userContent: "这一节讲了什么？",
      pageNumber: 3,
      pageText: "第 3 页的文本",
    });
    expect(store.chat.draft).toBe("");
    expect(store.chat.sending).toBe(true);
    expect(store.chat.turnSessionId).toBe(1);
    expect(store.chat.messages.map((m) => [m.role, m.streaming])).toEqual([
      ["user", false],
      ["assistant", true],
    ]);

    emit({ type: "reasoningDelta", content: "先想一下" });
    emit({ type: "textDelta", content: "讲了" });
    emit({ type: "textDelta", content: "自注意力" });
    // 攒着的增量隔一段时间才刷到界面上。
    expect(store.chat.messages[1]?.content).toBe("");
    await vi.advanceTimersByTimeAsync(100);
    expect(store.chat.messages[1]?.content).toBe("讲了自注意力");
    expect(store.chat.messages[1]?.reasoning).toBe("先想一下");

    resolve(outcome({ content: "讲了自注意力机制。", reasoning: "先想一下" }));
    await sending;

    const answer = store.chat.messages[1]!;
    expect(answer.content).toBe("讲了自注意力机制。");
    // 思考过程只在 reasoning 里，正文里一个字都没有。
    expect(answer.content).not.toContain("先想");
    expect(answer.reasoning).toBe("先想一下");
    expect(answer.streaming).toBe(false);
    expect(store.chat.sending).toBe(false);
    expect(store.chat.turnSessionId).toBeNull();
  });

  it("还没有会话时发第一条消息：先建会话再往里发，拿第一句话当标题", async () => {
    mocks.agentSend.mockResolvedValue(outcome());
    await store.openConversation(7);
    store.chat.draft = "这篇和上一篇的方法\n有什么区别？";

    await store.send();
    await flushPromises();

    expect(mocks.createChatSession).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "paper", paperId: 7 }),
    );
    expect(lastAgentCall().input.sessionId).toBe(100);
    expect(store.chat.session?.id).toBe(100);
    expect(store.chat.sessions.map((item) => [item.id, item.title])).toEqual([
      [100, "这篇和上一篇的方法"],
    ]);
    expect(mocks.renameChatSession).toHaveBeenCalledWith(100, "这篇和上一篇的方法");
  });

  it("自动标题：只取第一行；超过 24 个字截断并加省略号", async () => {
    mocks.agentSend.mockResolvedValue(outcome());
    await store.openConversation(7);
    store.chat.draft = "这篇文献的方法和之前读过的几篇相比，创新点分别在哪里？\n再补充一句";

    await store.send();

    const title = mocks.renameChatSession.mock.calls[0]?.[1] ?? "";
    expect(Array.from(title)).toHaveLength(25);
    expect(title).toBe("这篇文献的方法和之前读过的几篇相比，创新点分别在…");
  });

  it("工作台会话：没开文献时发第一条消息建的是工作台会话（不绑定文献）", async () => {
    mocks.agentSend.mockResolvedValue(outcome());
    await store.openConversation(null);
    store.chat.draft = "帮我梳理一下写作思路";

    await store.send();

    expect(mocks.createChatSession).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "workspace", paperId: null, scope: "software" }),
    );
    expect(lastAgentCall().input.sessionId).toBe(100);
    expect(store.chat.session).toMatchObject({ kind: "workspace", paperId: null });
    expect(store.chat.paperId).toBeNull();
  });

  it("点「新建」建的会话（还是默认名）：第一句话发出去时同样拿它当标题", async () => {
    mocks.agentSend.mockResolvedValue(outcome());
    await store.openConversation(7);
    await store.createSession();
    expect(store.chat.session?.title).toBe("新会话");

    store.chat.draft = "这篇文献的实验是怎么设计的";
    await store.send();

    expect(mocks.renameChatSession).toHaveBeenCalledWith(100, "这篇文献的实验是怎么设计的");
    expect(store.chat.session?.title).toBe("这篇文献的实验是怎么设计的");
    expect(store.chat.sessions[0]?.title).toBe("这篇文献的实验是怎么设计的");
  });

  it("自动标题：会话已经有自己的名字（「历史会话」、改过名的）就不动它", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1, { title: "历史会话" })]);
    mocks.agentSend.mockResolvedValue(outcome());
    await store.openConversation(7);
    store.chat.draft = "问一个问题";
    await store.send();
    expect(mocks.renameChatSession).not.toHaveBeenCalled();
    expect(store.chat.session?.title).toBe("历史会话");
  });

  it("模型名从事件里读；回答上记下是哪个后端答的", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "问";
    const sending = store.send();
    await flushPromises();

    emit({ type: "started", backend: "pi", sessionRef: "1", model: "configured-model" });
    expect(store.chat.messages[1]).toMatchObject({ backend: "pi", model: "configured-model" });
    // message.model 读到的真实模型名覆盖配置里的。
    emit({ type: "model", name: "real-model" });
    expect(store.chat.messages[1]?.model).toBe("real-model");

    resolve(outcome({ model: "real-model", backend: "pi" }));
    await sending;
    expect(store.chat.messages[1]).toMatchObject({
      backend: "pi",
      model: "real-model",
      cut: null,
    });
  });

  it("开关移除后问答默认带当前页上下文（R0/F3）：请求带页码页文本，不再有全文与关思考字段", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    store.registerReader(reader(1));
    mocks.agentSend.mockResolvedValue(outcome());
    store.chat.draft = "前文提出的方法有什么问题？";

    await store.send();

    const input = lastAgentCall().input as unknown as Record<string, unknown>;
    expect(input).toMatchObject({ pageNumber: 1, pageText: "第 1 页的文本" });
    expect(input).not.toHaveProperty("fullText");
    expect(input).not.toHaveProperty("quickAnswer");

    // 连着发几条，每一条都同样带当前页上下文：行为不随轮次变化。
    store.chat.draft = "再问一个";
    await store.send();
    expect(lastAgentCall().input).toMatchObject({ pageNumber: 1, pageText: "第 1 页的文本" });
  });

  it("阅读器还没登记时也能发送（按没有页文本处理）", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    mocks.agentSend.mockResolvedValue(outcome());
    store.chat.draft = "问题";
    await store.send();
    expect(lastAgentCall().input).toMatchObject({ pageNumber: 1, pageText: "" });
  });

  it("发送失败：这一轮撤出对话，问题放回输入框，显示原因", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    mocks.listChatMessages.mockResolvedValue([]);
    mocks.agentSend.mockRejectedValue({
      kind: "notConfigured",
      message: "尚未启用任何模型服务。",
    });
    store.chat.draft = "这段什么意思";

    await store.send();

    expect(store.chat.messages).toEqual([]);
    expect(store.chat.draft).toBe("这段什么意思");
    expect(store.chat.error).toBe("发送失败：未配置：尚未启用任何模型服务。");
    expect(store.chat.sending).toBe(false);
    expect(store.chat.turnSessionId).toBeNull();
  });

  it("空内容不发送；正在回答时再点发送不重复发；历史还在读的时候也不发", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    store.chat.draft = "   ";
    await store.send();
    expect(mocks.agentSend).not.toHaveBeenCalled();

    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "第一个问题";
    const sending = store.send();
    await flushPromises();
    store.chat.draft = "第二个问题";
    await store.send();
    expect(mocks.agentSend).toHaveBeenCalledTimes(1);
    expect(store.chat.draft).toBe("第二个问题");

    resolve(outcome());
    await sending;

    store.chat.loadingHistory = true;
    store.chat.draft = "   ";
    await store.send();
    expect(mocks.agentSend).toHaveBeenCalledTimes(1);
  });

  it("回答途中切到别的会话：那一轮在后台跑完，晚到的增量与完成不落进新会话；切回去看得到完整回答", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1), session(2)]);
    mocks.listChatMessages.mockResolvedValue([record(5, "user", "第二个会话的旧对话")]);
    await store.openConversation(7);
    const resolvers: Array<(value: TurnOutcome) => void> = [];
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => resolvers.push(r)));
    store.chat.draft = "第一个会话的问题";
    const first = store.send();
    await flushPromises();

    await store.selectSession(2);
    expect(store.chat.session?.id).toBe(2);
    // 新会话自己不在「发送中」，但那一轮还占着全应用的单轮名额。
    expect(store.chat.sending).toBe(false);
    expect(store.chat.turnSessionId).toBe(1);

    // 第一个会话的回答这时才到：降级提示、增量与完成都不该落到第二个会话里。
    agentCall(0).onEvent({
      type: "status",
      status: "degraded",
      reason: "科研助手没能回答，这一轮改走备用通道。",
    });
    agentCall(0).onEvent({ type: "textDelta", content: "晚到的增量" });
    resolvers[0]?.(outcome({ content: "晚到的完整回答", reasoning: "晚到的思考" }));
    await first;
    await flushPromises();

    expect(store.chat.session?.id).toBe(2);
    expect(store.chat.messages.map((m) => [m.content, m.streaming, m.id])).toEqual([
      ["第二个会话的旧对话", false, 5],
    ]);
    expect(store.chat.error).toBe("");
    expect(store.chat.degradedNotice).toBe("");
    expect(store.chat.sending).toBe(false);
    expect(store.chat.turnSessionId).toBeNull();

    // 切回第一个会话：那一轮已经入库，读出来就是完整的一问一答。
    mocks.listChatMessages.mockResolvedValue([
      record(7, "user", "第一个会话的问题"),
      record(8, "assistant", "晚到的完整回答"),
    ]);
    await store.selectSession(1);
    expect(store.chat.messages.map((m) => [m.content, m.streaming])).toEqual([
      ["第一个会话的问题", false],
      ["晚到的完整回答", false],
    ]);
    // 回答完之后会话列表重读过（刚用过的排到最前面）。
    expect(mocks.listChatSessions).toHaveBeenCalled();
  });

  it("别的会话在回答时这里发不出去；停止那一轮之后恢复", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1), session(2)]);
    await store.openConversation(7);
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "第一个会话的问题";
    const first = store.send();
    await flushPromises();
    await store.selectSession(2);

    store.chat.draft = "第二个会话的问题";
    await store.send();
    expect(mocks.agentSend).toHaveBeenCalledTimes(1);
    expect(store.chat.draft).toBe("第二个会话的问题");

    // 「停止」取消的是那一轮（不管这会儿在看哪个会话）。
    await store.stop();
    expect(mocks.agentCancel).toHaveBeenCalledTimes(1);
    // 第二个会话的界面上不显示「停止中」。
    expect(store.chat.turnStatus).toBeNull();
    resolve(outcome({ stop: "aborted", content: "讲到一半" }));
    await first;
    expect(store.chat.turnSessionId).toBeNull();

    mocks.agentSend.mockResolvedValue(outcome());
    await store.send();
    expect(mocks.agentSend).toHaveBeenCalledTimes(2);
    expect(lastAgentCall().input.sessionId).toBe(2);
  });

  it("回答途中切走再切回来：进行中的那两条接在历史后面，回答照常长出来", async () => {
    vi.useFakeTimers();
    mocks.listChatSessions.mockResolvedValue([session(1), session(2)]);
    mocks.listChatMessages.mockResolvedValue([record(5, "user", "更早的问题")]);
    await store.openConversation(7);
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "新的问题";
    const sending = store.send();
    await vi.advanceTimersByTimeAsync(0);
    await store.selectSession(2);
    await store.selectSession(1);
    await vi.advanceTimersByTimeAsync(0);

    expect(store.chat.sending).toBe(true);
    expect(store.chat.messages.map((m) => [m.content, m.streaming])).toEqual([
      ["更早的问题", false],
      ["新的问题", false],
      ["", true],
    ]);

    agentCall(0).onEvent({ type: "textDelta", content: "接着长" });
    await vi.advanceTimersByTimeAsync(100);
    expect(store.chat.messages[2]?.content).toBe("接着长");
    resolve(outcome({ content: "接着长出来的完整回答。" }));
    await sending;
    expect(store.chat.messages[2]).toMatchObject({
      content: "接着长出来的完整回答。",
      streaming: false,
    });
    expect(store.chat.sending).toBe(false);
  });

  it("切走之后才失败的那一轮：问题与原因留到切回那个会话时再还给他", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1), session(2)]);
    await store.openConversation(7);
    let reject!: (error: unknown) => void;
    mocks.agentSend.mockImplementation(
      () => new Promise<TurnOutcome>((_, fail) => (reject = fail)),
    );
    store.chat.draft = "会话一的问题";
    const sending = store.send();
    await flushPromises();
    await store.selectSession(2);

    reject({ kind: "network", message: "连接被拒绝。" });
    await sending;
    await flushPromises();

    // 第二个会话里什么都不显示。
    expect(store.chat.error).toBe("");
    expect(store.chat.draft).toBe("");
    expect(store.chat.messages).toEqual([]);
    expect(store.chat.turnSessionId).toBeNull();

    await store.selectSession(1);
    expect(store.chat.draft).toBe("会话一的问题");
    expect(store.chat.error).toBe("发送失败：网络错误：连接被拒绝。");
    expect(store.chat.messages).toEqual([]);
  });

  it("回答还在路上时切到别的文献：晚到的结果不改动新的上下文", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    const resolvers: Array<(value: TurnOutcome) => void> = [];
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => resolvers.push(r)));
    store.chat.draft = "第一篇的问题";
    const first = store.send();
    await flushPromises();

    mocks.listChatSessions.mockResolvedValue([session(3, { paperId: 8 })]);
    mocks.listChatMessages.mockResolvedValue([record(9, "user", "第二篇的旧对话")]);
    await store.openConversation(8);

    expect(store.chat.paperId).toBe(8);
    expect(store.chat.sending).toBe(false);
    expect(store.chat.turnSessionId).toBe(1);
    agentCall(0).onEvent({ type: "textDelta", content: "晚到的增量" });
    resolvers[0]?.(outcome({ content: "晚到的完整回答", reasoning: "晚到的思考" }));
    await first;
    await flushPromises();

    expect(store.chat.messages.map((m) => [m.content, m.reasoning, m.streaming, m.id])).toEqual([
      ["第二篇的旧对话", "", false, 9],
    ]);
    expect(store.chat.error).toBe("");
    expect(store.chat.turnSessionId).toBeNull();
    // 会话列表是第二篇的（只读过第二篇这一种取法）。
    expect(store.chat.sessions.map((item) => item.id)).toEqual([3]);
  });
});

describe("发送与降级（R2/T1：没有回答方式可选，一律默认路线）", () => {
  it("旧会话记录里存的 backend（claude / direct）不影响发送：请求不带 backend 字段", async () => {
    mocks.listChatSessions.mockResolvedValue([
      session(1, { backend: "claude", agentSessionId: "old-claude-session" }),
    ]);
    await store.openConversation(7);
    mocks.agentSend.mockResolvedValue(outcome({ backend: "pi" }));
    store.chat.draft = "问";
    await store.send();
    expect(lastAgentCall().input).not.toHaveProperty("backend");
    expect(mocks.createChatSession).not.toHaveBeenCalled();
    expect(store.chat.messages[1]).toMatchObject({ backend: "pi" });
  });

  it("降级轮：记下原因给界面提示，回答记为备用通道；下一次发送时提示清掉", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "问";
    const sending = store.send();
    await flushPromises();

    emit({ type: "started", backend: "pi", sessionRef: "1", model: "m" });
    emit({
      type: "status",
      status: "degraded",
      reason: "科研助手没能回答（网络错误：fetch failed），这一轮改走备用通道。",
    });
    expect(store.chat.degradedNotice).toBe(
      "科研助手没能回答（网络错误：fetch failed），这一轮改走备用通道。",
    );
    expect(store.chat.turnStatus).toBeNull();
    emit({ type: "started", backend: "direct", sessionRef: "1", model: "m" });
    emit({ type: "textDelta", content: "直连的回答" });
    resolve(outcome({ content: "直连的回答", backend: "direct", degraded: true }));
    await sending;

    expect(store.chat.messages[1]).toMatchObject({
      backend: "direct",
      content: "直连的回答",
    });
    // 没有报错：降级轮照常拿到了回答。
    expect(store.chat.error).toBe("");
    expect(store.chat.degradedNotice).toContain("fetch failed");

    mocks.agentSend.mockResolvedValue(outcome());
    store.chat.draft = "再问";
    await store.send();
    expect(store.chat.degradedNotice).toBe("");
  });

  it("降级提示没有原因时用一句通用的话", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "问";
    const sending = store.send();
    await flushPromises();
    emit({ type: "status", status: "degraded" });
    expect(store.chat.degradedNotice).toBe("科研助手没能回答，这一轮改走备用通道。");
    resolve(outcome({ backend: "direct", degraded: true }));
    await sending;
  });

  it("停止：发出取消请求、状态变成停止中；这一轮以已输出的文本收尾并标「已停止」", async () => {
    vi.useFakeTimers();
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "问";
    const sending = store.send();
    await vi.advanceTimersByTimeAsync(0);

    emit({ type: "textDelta", content: "讲到一半" });
    await vi.advanceTimersByTimeAsync(100);
    await store.stop();
    expect(mocks.agentCancel).toHaveBeenCalledTimes(1);
    expect(store.chat.turnStatus).toBe("stopping");
    expect(store.chat.sending).toBe(true);

    // 后端以「已停止」收口：结果里是已输出的部分。
    resolve(outcome({ stop: "aborted", content: "讲到一半" }));
    await sending;
    expect(store.chat.messages[1]).toMatchObject({
      content: "讲到一半",
      streaming: false,
      cut: "stopped",
    });
    expect(store.chat.sending).toBe(false);
    expect(store.chat.turnStatus).toBeNull();
    expect(store.chat.error).toBe("");

    // 没有轮在跑时停止什么都不做。
    await store.stop();
    expect(mocks.agentCancel).toHaveBeenCalledTimes(1);
  });

  it("取消请求送不出去也不影响：轮次自己结束时界面照样收口", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    mocks.agentCancel.mockRejectedValue(new Error("没有 IPC"));
    store.chat.draft = "问";
    const sending = store.send();
    await flushPromises();
    await store.stop();
    expect(store.chat.turnStatus).toBe("stopping");
    resolve(outcome({ stop: "aborted", content: "半" }));
    await sending;
    expect(store.chat.messages[1]?.cut).toBe("stopped");
  });

  it("中途断流：已输出的文本留在对话里、标「已中断」并带原因，不算发送失败", async () => {
    vi.useFakeTimers();
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "问";
    const sending = store.send();
    await vi.advanceTimersByTimeAsync(0);

    emit({ type: "textDelta", content: "前半句" });
    await vi.advanceTimersByTimeAsync(100);
    resolve(outcome({ stop: "interrupted", content: "前半句", error: "pi sidecar 进程已退出" }));
    await sending;

    expect(store.chat.messages).toHaveLength(2);
    expect(store.chat.messages[1]).toMatchObject({
      content: "前半句",
      streaming: false,
      cut: "interrupted",
      cutReason: "pi sidecar 进程已退出",
      backend: "pi",
    });
    expect(store.chat.error).toBe("");
    expect(store.chat.sending).toBe(false);
  });

  it("压缩中 / 启动中是阶段性状态；回到就绪、开始出字时清掉", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "问";
    const sending = store.send();
    await flushPromises();

    emit({ type: "status", status: "starting" });
    expect(store.chat.turnStatus).toBe("starting");
    emit({ type: "status", status: "ready" });
    expect(store.chat.turnStatus).toBeNull();
    emit({ type: "status", status: "compacting" });
    expect(store.chat.turnStatus).toBe("compacting");
    emit({ type: "status", status: "ready" });
    emit({ type: "status", status: "answering" });
    expect(store.chat.turnStatus).toBeNull();

    resolve(outcome());
    await sending;
  });
});

describe("科研助手状态（二期 B7）", () => {
  it("读到状态与日志位置；启动中是过渡态，隔一会儿再读直到稳定", async () => {
    vi.useFakeTimers();
    mocks.agentBackendStatus.mockResolvedValueOnce(sidecar("starting"));
    await store.refreshBackendStatus();
    expect(store.chat.backendState).toBe("starting");
    expect(store.chat.sidecarLogPath).toBe("/tmp/logs/sidecar.log");

    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.agentBackendStatus).toHaveBeenCalledTimes(2);
    expect(store.chat.backendState).toBe("ready");
    // 稳定之后不再追。
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.agentBackendStatus).toHaveBeenCalledTimes(2);
  });

  it("读不到状态（不在应用里跑）就当没有：不显示、不留日志位置", async () => {
    store.chat.backendState = "ready";
    store.chat.sidecarLogPath = "/tmp/logs/sidecar.log";
    mocks.agentBackendStatus.mockRejectedValue(
      new Error("window.__TAURI_INTERNALS__ is undefined"),
    );
    await store.refreshBackendStatus();
    expect(store.chat.backendState).toBeNull();
    expect(store.chat.sidecarLogPath).toBe("");
  });
});

describe("clearConversation", () => {
  it("清空正在看的会话", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    mocks.listChatMessages.mockResolvedValue([record(1, "user", "旧消息")]);
    await store.openConversation(7);
    await store.clearConversation();

    expect(mocks.clearChat).toHaveBeenCalledWith(1);
    expect(store.chat.messages).toEqual([]);
  });

  it("还没有会话时什么都不做；清空失败时显示原因", async () => {
    await store.openConversation(7);
    await store.clearConversation();
    expect(mocks.clearChat).not.toHaveBeenCalled();

    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    mocks.clearChat.mockRejectedValue("数据库正忙");
    await store.clearConversation();
    expect(store.chat.error).toBe("清空失败：数据库正忙");
  });
});

describe("会话权限档（三期 R5-A/A4，owner 验收意见 18）", () => {
  /** permissionLevels 与 store 同一批模块：随 freshStore 一起取新的一份。 */
  async function levels() {
    return import("../permissionLevels");
  }

  it("实际生效的档：会话里单独选过用它，没选过跟设置里的默认档，没有会话也是默认档", async () => {
    const { permissionDefault } = await levels();
    await store.openConversation(7);
    expect(store.effectivePermission()).toBe("ask");

    mocks.listChatSessions.mockResolvedValue([
      session(1, { permission: null }),
      session(2, { permission: "full_access" }),
    ]);
    await store.openConversation(7);
    // 打开的是最近用过的那个（列表第一个：会话 1，没单独选过）。
    expect(store.chat.session?.id).toBe(1);
    expect(store.effectivePermission()).toBe("ask");

    permissionDefault.level = "accept_edits";
    expect(store.effectivePermission()).toBe("accept_edits");

    await store.selectSession(2);
    expect(store.effectivePermission()).toBe("full_access");

    permissionDefault.level = "ask";
    expect(store.effectivePermission()).toBe("full_access");
  });

  it("换档：接口收到会话 id 与档；当前会话与列表里那一份同步；不动 updated_at（不打乱列表次序）", async () => {
    const before = "2026-12-25 10:00:00";
    mocks.listChatSessions.mockResolvedValue([
      session(1, { permission: null, updatedAt: before }),
      session(2, { updatedAt: "2026-12-25 09:00:00" }),
    ]);
    await store.openConversation(7);
    mocks.setChatSessionPermission.mockResolvedValue(undefined);

    await store.setSessionPermission("approve_for_me");
    expect(mocks.setChatSessionPermission).toHaveBeenCalledTimes(1);
    expect(mocks.setChatSessionPermission).toHaveBeenCalledWith(1, "approve_for_me");
    expect(store.chat.session?.permission).toBe("approve_for_me");
    expect(store.chat.sessions[0]?.permission).toBe("approve_for_me");
    expect(store.chat.session?.updatedAt).toBe(before);
    expect(store.chat.sessions.map((item) => item.id)).toStrictEqual([1, 2]);
    expect(store.chat.error).toBe("");

    // 选回默认档：记成 null。
    await store.setSessionPermission(null);
    expect(mocks.setChatSessionPermission).toHaveBeenLastCalledWith(1, null);
    expect(store.chat.session?.permission).toBeNull();
    expect(store.chat.sessions[0]?.permission).toBeNull();
  });

  it("还没有会话时什么都不做；写库失败时给出原因、档不变", async () => {
    await store.openConversation(7);
    await store.setSessionPermission("full_access");
    expect(mocks.setChatSessionPermission).not.toHaveBeenCalled();

    mocks.listChatSessions.mockResolvedValue([session(1, { permission: "ask" })]);
    await store.openConversation(7);
    mocks.setChatSessionPermission.mockRejectedValue("数据库正忙");
    await store.setSessionPermission("full_access");
    expect(store.chat.error).toBe("修改权限档失败：数据库正忙");
    expect(store.chat.session?.permission).toBe("ask");
    expect(store.chat.sessions[0]?.permission).toBe("ask");
  });

  it("写库的这一会儿切走了会话：结果不落到新看的那个会话上", async () => {
    let release: (value: undefined) => void = () => undefined;
    mocks.setChatSessionPermission.mockImplementation(
      () =>
        new Promise<undefined>((resolve) => {
          release = resolve;
        }),
    );
    mocks.listChatSessions.mockResolvedValue([
      session(1, { permission: "ask" }),
      session(2, { permission: "ask" }),
    ]);
    await store.openConversation(7);

    const pending = store.setSessionPermission("full_access");
    await store.selectSession(2);
    release(undefined);
    await pending;

    expect(mocks.setChatSessionPermission).toHaveBeenCalledWith(1, "full_access");
    expect(store.chat.session?.id).toBe(2);
    expect(store.chat.session?.permission).toBe("ask");
    // 会话 1 那一份（列表里）如实记下已经写进库的档，列表次序不变。
    expect(store.chat.sessions.find((item) => item.id === 1)?.permission).toBe("full_access");
    expect(store.chat.error).toBe("");
  });
});

describe("划选后的预填（T6.2）", () => {
  it("「解释」：预填内容含选中文字与页码标记", async () => {
    store.chat.draft = "";
    store.prefillFromSelection("explain", "the attention\nmechanism", 3);
    await flushPromises();

    expect(store.chat.draft).toBe("请解释第 3 页的这段内容：\n\n> the attention mechanism");
    expect(store.chat.draft).toContain("第 3 页");
    expect(store.chat.focusRequest).toBe(1);
  });

  it("「提问」：选中文字作为上下文，问题留给出读者接着写", async () => {
    store.prefillFromSelection("ask", "multi-head attention", 12);
    expect(store.chat.draft).toBe(
      "请结合第 12 页的这段内容回答下面的问题：\n\n> multi-head attention\n\n",
    );
    expect(store.chat.focusRequest).toBeGreaterThan(0);
  });

  it("预填时把 AI 栏拉开；不知道页码时写「当前页」", async () => {
    store.panelOpen.value = false;
    store.prefillFromSelection("explain", "some text", null);
    expect(store.panelOpen.value).toBe(true);
    expect(store.chat.draft).toContain("当前页");
  });
});

describe("划选翻译浮层（T6.1）", () => {
  it("流式译文进浮层；思考过程不进译文；完成后以完整结果为准", async () => {
    vi.useFakeTimers();
    let resolve!: (outcome: ChatOutcome) => void;
    mocks.streamTranslation.mockImplementation(
      () => new Promise<ChatOutcome>((r) => (resolve = r)),
    );

    const translating = store.translateSelection("attention is\nall you need", {
      left: 300,
      top: 100,
      bottom: 120,
    });
    await vi.advanceTimersByTimeAsync(0);

    // 选区里按版面断开的行已接回。
    expect(mocks.streamTranslation.mock.calls[0]?.[0]).toBe("attention is all you need");
    expect(store.selection).toMatchObject({
      open: true,
      status: "streaming",
      source: "attention is all you need",
      left: 300,
      top: 100,
    });

    const handlers = mocks.streamTranslation.mock.calls[0]?.[1] as StreamHandlers;
    handlers.onReasoning("想一想");
    handlers.onDelta("注意力就是");
    handlers.onDelta("你所需要的一切");
    await vi.advanceTimersByTimeAsync(100);
    expect(store.selection.content).toBe("注意力就是你所需要的一切");

    resolve({ content: "注意力就是你所需要的一切。", reasoning: "想一想", finishReason: "stop" });
    await translating;
    expect(store.selection.content).toBe("注意力就是你所需要的一切。");
    expect(store.selection.status).toBe("done");
  });

  it("翻译失败：浮层显示原因", async () => {
    mocks.streamTranslation.mockRejectedValue({ kind: "network", message: "连接被拒绝。" });
    await store.translateSelection("some text", { left: 0, top: 0, bottom: 0 });
    expect(store.selection.status).toBe("error");
    expect(store.selection.error).toBe("网络错误：连接被拒绝。");
  });

  it("关闭后晚到的译文不再显示；开始新的翻译会作废上一个", async () => {
    const resolvers: Array<(outcome: ChatOutcome) => void> = [];
    mocks.streamTranslation.mockImplementation(
      () => new Promise<ChatOutcome>((r) => resolvers.push(r)),
    );

    const first = store.translateSelection("first", { left: 0, top: 0, bottom: 0 });
    store.closeSelectionTranslation();
    expect(store.selection.open).toBe(false);
    resolvers[0]?.({ content: "第一个译文", reasoning: "", finishReason: "stop" });
    await first;
    expect(store.selection.open).toBe(false);
    expect(store.selection.content).toBe("");

    void store.translateSelection("second", { left: 10, top: 10, bottom: 12 });
    const second = store.translateSelection("third", { left: 10, top: 10, bottom: 12 });
    resolvers[1]?.({ content: "第二个译文", reasoning: "", finishReason: "stop" });
    await flushPromises();
    expect(store.selection.content).toBe("");
    resolvers[2]?.({ content: "第三个译文", reasoning: "", finishReason: "stop" });
    await second;
    expect(store.selection.content).toBe("第三个译文");
    expect(store.selection.status).toBe("done");
  });

  it("没有选中文字时不发起翻译", async () => {
    await store.translateSelection("   ", { left: 0, top: 0, bottom: 0 });
    expect(mocks.streamTranslation).not.toHaveBeenCalled();
    expect(store.selection.open).toBe(false);
  });
});
describe("历史消息的后端标注（二期 E8）", () => {
  it("落库记录里的 backend / model 显示到消息上；老消息没有就不显示", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    mocks.listChatMessages.mockResolvedValue([
      record(1, "user", "问"),
      { ...record(2, "assistant", "答"), backend: "claude", model: "claude-x" },
      { ...record(3, "assistant", "老回答") },
    ]);
    await store.openConversation(7);
    await flushPromises();

    const messages = store.chat.messages;
    expect(messages[0].backend).toBeNull();
    expect(messages[1].backend).toBe("claude");
    expect(messages[1].model).toBe("claude-x");
    expect(messages[2].backend).toBeNull();
    expect(messages[2].model).toBe("");
  });
});

describe("翻页即上报（二期 E8）", () => {
  it("reportReaderPage 把文献和页码报给界面状态（划选清空）；报不成也不抛", async () => {
    mocks.updateUiContext.mockClear();
    store.reportReaderPage(7, 5);
    expect(mocks.updateUiContext).toHaveBeenCalledTimes(1);
    expect(mocks.updateUiContext).toHaveBeenCalledWith({ paperId: 7, page: 5, selection: "" });

    mocks.updateUiContext.mockClear();
    mocks.updateUiContext.mockRejectedValueOnce(new Error("no invoke"));
    expect(() => store.reportReaderPage(7, 6)).not.toThrow();
    await Promise.resolve();
  });
});

describe("工具的跳转与确认（二期 E1/E2/E3/E5）", () => {
  it("open_paper 的工具调用一到，界面就发跳转请求", async () => {
    vi.useFakeTimers();
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    await store.openConversation(7);
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "带我去看结论出处";
    const sending = store.send();
    await vi.advanceTimersByTimeAsync(0);

    const refs = await import("../refs");
    expect(refs.openRequest.value).toBeNull();
    emit({
      type: "toolCall",
      id: "tu_1",
      name: "open_paper",
      summary: "paper_id=2 page=5",
      args: { paper_id: 2, page: 5 },
    });
    expect(refs.openRequest.value).toEqual({ paperId: 2, page: 5, nonce: 1 });

    // 参数用 camelCase 也认；页码缺省是 1。
    emit({
      type: "toolCall",
      id: "tu_2",
      name: "open_paper",
      summary: "paperId=3",
      args: { paperId: 3 },
    });
    expect(refs.openRequest.value).toEqual({ paperId: 3, page: 1, nonce: 2 });

    resolve(outcome());
    await sending;
    vi.useRealTimers();
  });

  it("要确认的工具挂起时，轮询把请求放到界面上；回答送回去", async () => {
    vi.useFakeTimers();
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    mocks.pendingPermissions.mockResolvedValue([
      {
        id: 9,
        kind: "ask_user",
        title: "科研助手想问你",
        body: "检索方向用哪个？",
        options: ["图神经网络", "Transformer"],
        args: {},
      },
    ]);
    mocks.answerPermission.mockResolvedValue(true);
    await store.openConversation(null);
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "帮我扫一下这个方向的研究现状";
    const sending = store.send();
    await vi.advanceTimersByTimeAsync(0);

    emit({ type: "toolCall", id: "tu_9", name: "ask_user", summary: "question=检索方向用哪个？" });
    // 轮询间隔 500ms。
    await vi.advanceTimersByTimeAsync(600);
    expect(store.chat.permission).not.toBeNull();
    expect(store.chat.permission?.kind).toBe("ask_user");
    expect(store.chat.permission?.options).toEqual(["图神经网络", "Transformer"]);

    await store.answerPermissionRequest(true, "Transformer");
    expect(mocks.answerPermission).toHaveBeenCalledWith(9, true, "Transformer");
    expect(store.chat.permission).toBeNull();

    resolve(outcome());
    await sending;
    vi.useRealTimers();
  });

  it("没有要确认的请求时不弹框；不在应用里跑也不报错", async () => {
    vi.useFakeTimers();
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    mocks.pendingPermissions.mockResolvedValue([]);
    await store.openConversation(null);
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "问一句";
    const sending = store.send();
    await vi.advanceTimersByTimeAsync(700);
    expect(store.chat.permission).toBeNull();

    resolve(outcome());
    await sending;
    vi.useRealTimers();
  });
});

describe("作用域选择（三期 R4/T4）：发送前把会话对齐到芯片选的作用域", () => {
  it("开着文献时目录级不可选：applyScopeChoice 不生效，发送仍按文档级", async () => {
    await store.openConversation(7, 3); // 文献 7 在目录 3
    store.applyScopeChoice("directory");
    expect(store.chat.scopeChoice).toBe("document");
    store.chat.draft = "这个目录里的方法对比";
    mocks.agentSend.mockResolvedValue(outcome());

    await store.send();

    expect(mocks.createChatSession).toHaveBeenLastCalledWith({
      kind: "paper",
      paperId: 7,
      scope: "document",
    });
    expect(store.chat.session).toMatchObject({ scope: "document", paperId: 7 });
    expect(store.chat.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    const call = mocks.agentSend.mock.calls[mocks.agentSend.mock.calls.length - 1];
    expect(call?.[0]?.sessionId).toBe(store.chat.session?.id);
  });

  it("作用域一致时不另建会话：document 会话在文献上下文里照旧发", async () => {
    const existing = session(5, { paperId: 7, updatedAt: "2026-12-27 09:00:00" });
    backendSessions = [existing];
    await store.openConversation(7, 3);
    const before = store.chat.session?.id;
    store.chat.draft = "继续问";
    mocks.agentSend.mockResolvedValue(outcome());

    await store.send();

    expect(mocks.createChatSession).not.toHaveBeenCalled();
    expect(store.chat.session?.id).toBe(before);
  });

  it("没开文献的上下文里选什么都落到软件级：不建目录级会话", async () => {
    await store.openConversation(null);
    store.applyScopeChoice("directory"); // 没有文献就没有「本目录」，芯片上也不给选
    store.chat.draft = "头脑风暴";
    mocks.agentSend.mockResolvedValue(outcome());

    await store.send();

    // 第一条消息建会话（R1 的约定），作用域是 software。
    expect(mocks.createChatSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "workspace", scope: "software" }),
    );
    expect(store.chat.session).toMatchObject({ scope: "software" });
  });

  it("阅读态残留的目录级选择不建目录会话：发送落回文档级", async () => {
    await store.openConversation(7, null); // 未分组
    store.chat.scopeChoice = "directory"; // 旧状态 / 误传，菜单里已没有这一项
    store.chat.draft = "还是问这篇";
    mocks.agentSend.mockResolvedValue(outcome());

    await store.send();

    expect(mocks.createChatSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ scope: "directory" }),
    );
    expect(store.chat.session).toMatchObject({ kind: "paper", paperId: 7, scope: "document" });
  });

  it("正在看目录级会话（首页建的那种）时发送：留在原会话，不新建", async () => {
    const directory = session(61, {
      kind: "workspace",
      paperId: null,
      scope: "directory",
      collectionId: 9,
      title: "知识图谱",
    });
    backendSessions = [directory];
    await store.openConversation(null);
    await store.selectSession(61);
    store.chat.draft = "目录里还有什么";
    mocks.agentSend.mockResolvedValue(outcome());

    await store.send();

    expect(mocks.createChatSession).not.toHaveBeenCalled();
    expect(store.chat.session?.id).toBe(61);
  });
});

describe("图片（三期 R5-A/A3）：随提问发出去、读回历史、模型没看到时标出来", () => {
  const image = (data: string) => ({ mimeType: "image/png", data });

  it("拖入路径的显示名同时认 / 和 Windows 的 \\", async () => {
    const { pathSources } = await freshStore();
    expect(
      pathSources(["C:/Users/reader/截图.png", "C:\\Users\\reader\\论文.jpeg"]).map(
        (source) => source.name,
      ),
    ).toEqual(["截图.png", "论文.jpeg"]);
  });

  async function sendWith(
    draft: string,
    images: ReturnType<typeof image>[],
    run: (onEvent: (event: AgentEvent) => void) => Promise<TurnOutcome>,
  ) {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    mocks.listChatMessages.mockResolvedValue([]);
    await store.openConversation(7);
    store.chat.draft = draft;
    store.chat.images = images;
    mocks.agentSend.mockImplementation(
      async (_input: Record<string, unknown>, onEvent: (event: AgentEvent) => void) => run(onEvent),
    );
    await store.send();
    await flushPromises();
  }

  it("带图发送：请求里带 images，输入框里的图清掉，提问消息上带着图；不带图的请求里没有 images 这个键", async () => {
    await sendWith("这张图说明了什么", [image("QUJD"), image("RA==")], async () => outcome());
    expect(agentCall(0).input).toMatchObject({
      sessionId: 1,
      userContent: "这张图说明了什么",
      images: [image("QUJD"), image("RA==")],
    });
    expect(store.chat.images).toEqual([]);
    expect(store.chat.messages[0]).toMatchObject({
      role: "user",
      content: "这张图说明了什么",
      images: [image("QUJD"), image("RA==")],
      imagesSeen: true,
    });
    // 回答消息上不带图。
    expect(store.chat.messages[1]?.images).toEqual([]);

    store.chat.draft = "再问";
    mocks.agentSend.mockResolvedValue(outcome());
    await store.send();
    await flushPromises();
    expect(agentCall(1).input).not.toHaveProperty("images");
  });

  it("只发图片不写字也算一条消息（请求的 userContent 是空的）；新会话的标题是「图片提问」", async () => {
    await store.openConversation(null);
    store.chat.images = [image("QUJD")];
    mocks.agentSend.mockResolvedValue(outcome());
    await store.send();
    await flushPromises();
    expect(mocks.agentSend).toHaveBeenCalledTimes(1);
    expect(agentCall(0).input).toMatchObject({ userContent: "", images: [image("QUJD")] });
    expect(mocks.renameChatSession).toHaveBeenCalledWith(expect.any(Number), "图片提问");
    // 既没有字也没有图：照旧不发。
    mocks.agentSend.mockClear();
    await store.send();
    expect(mocks.agentSend).not.toHaveBeenCalled();
  });

  it("当前模型不支持图片（imagesDropped）：提问里的图标成「模型没看到」，提示挂在这一轮的回答上", async () => {
    await sendWith("看图", [image("QUJD")], async (onEvent) => {
      onEvent({
        type: "status",
        status: "imagesDropped",
        reason: "当前模型不支持图片，已去掉图片、只按文字重新提问。（image not supported）",
      });
      onEvent({ type: "textDelta", content: "只按文字答" });
      return outcome({ content: "只按文字答" });
    });
    expect(store.chat.messages[0]?.imagesSeen).toBe(false);
    expect(store.chat.messages[0]?.images).toEqual([image("QUJD")]);
    expect(store.chat.degradedNotice).toBe(
      "当前模型不支持图片，已去掉图片、只按文字重新提问。（image not supported）",
    );
    // 这一轮不是降级：回答照常是科研助手答的。
    expect(store.chat.messages[1]).toMatchObject({ backend: "pi", content: "只按文字答" });
  });

  it("降级到备用通道的那一轮：带图的提问同样标成「模型没看到」", async () => {
    await sendWith("看图", [image("QUJD")], async (onEvent) => {
      onEvent({ type: "status", status: "degraded", reason: "科研助手没能回答，改走备用通道。" });
      return outcome({ backend: "direct", degraded: true });
    });
    expect(store.chat.messages[0]?.imagesSeen).toBe(false);
    // 不带图的提问：降级不碰它（没有图可标）。
    store.chat.draft = "只写字";
    mocks.agentSend.mockResolvedValue(outcome({ backend: "direct", degraded: true }));
    await store.send();
    await flushPromises();
    expect(store.chat.messages[2]?.imagesSeen).toBe(true);
  });

  it("历史里的 images JSON 还原成图片；imagesSeen=false 的照常显示并标出；坏数据、老消息当没有", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    mocks.listChatMessages.mockResolvedValue([
      { ...record(1, "user", "看图"), images: JSON.stringify([image("QUJD")]) },
      record(2, "assistant", "答"),
      {
        ...record(3, "user", "模型没看到的"),
        images: JSON.stringify([{ mimeType: "image/jpeg", data: "/9j/" }]),
        imagesSeen: false,
      },
      { ...record(4, "assistant", "答") },
      { ...record(5, "user", "坏数据"), images: "{not json" },
      { ...record(6, "assistant", "答") },
      { ...record(7, "user", "形状不对"), images: '[{"mimeType":"image/png"},{"x":1}]' },
      // 老消息：没有 images / imagesSeen 字段。
      { ...record(9, "user", "老消息"), images: undefined, imagesSeen: undefined },
    ]);
    await store.openConversation(7);
    await flushPromises();
    const users = store.chat.messages.filter((message) => message.role === "user");
    expect(
      users.map((message) => [message.content, message.images.length, message.imagesSeen]),
    ).toEqual([
      ["看图", 1, true],
      ["模型没看到的", 1, false],
      ["坏数据", 0, true],
      ["形状不对", 0, true],
      ["老消息", 0, true],
    ]);
    expect(users[1]?.images[0]?.mimeType).toBe("image/jpeg");
    // 回答消息上永远没有图（哪怕记录里带了）。
    expect(store.chat.messages.every((m) => m.role === "user" || m.images.length === 0)).toBe(true);
  });

  it("发送失败：图片连同文字一起放回输入框", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1)]);
    mocks.listChatMessages.mockResolvedValue([]);
    await store.openConversation(7);
    store.chat.draft = "看图";
    store.chat.images = [image("QUJD")];
    mocks.agentSend.mockRejectedValue({ kind: "api", message: "数据库正忙。" });
    await store.send();
    await flushPromises();
    expect(store.chat.draft).toBe("看图");
    expect(store.chat.images).toEqual([image("QUJD")]);
    expect(store.chat.error).toBe("发送失败：接口错误：数据库正忙。");
    expect(store.chat.messages).toEqual([]);
  });

  it("切走之后才失败的那一轮：图片和文字一起留到切回那个会话时再还给他", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1), session(2)]);
    await store.openConversation(7);
    let reject!: (error: unknown) => void;
    mocks.agentSend.mockImplementation(
      () => new Promise<TurnOutcome>((_, fail) => (reject = fail)),
    );
    store.chat.draft = "会话一的图";
    store.chat.images = [image("QUJD")];
    const sending = store.send();
    await flushPromises();
    await store.selectSession(2);

    reject({ kind: "network", message: "连接被拒绝。" });
    await sending;
    await flushPromises();
    // 第二个会话的输入框里什么都没有。
    expect(store.chat.images).toEqual([]);

    await store.selectSession(1);
    expect(store.chat.draft).toBe("会话一的图");
    expect(store.chat.images).toEqual([image("QUJD")]);
  });

  it("切会话、换上下文时，输入框里的图跟着草稿一起清掉", async () => {
    mocks.listChatSessions.mockResolvedValue([session(1), session(2)]);
    await store.openConversation(7);
    store.chat.images = [image("QUJD")];
    await store.selectSession(2);
    expect(store.chat.images).toEqual([]);
    store.chat.images = [image("RA==")];
    await store.openConversation(null);
    expect(store.chat.images).toEqual([]);
  });
});
