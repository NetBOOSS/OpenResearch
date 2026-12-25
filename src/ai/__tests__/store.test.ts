import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import type { AgentBackendStatus, AgentEvent, TurnOutcome } from "../../api/agent";
import type { ChatMessageRecord, ChatOutcome, StreamHandlers } from "../../api/chat";

const mocks = vi.hoisted(() => ({
  listChatMessages: vi.fn(),
  clearChat: vi.fn(),
  streamTranslation: vi.fn(),
  agentSend: vi.fn(),
  agentCancel: vi.fn(),
  agentBackendStatus: vi.fn(),
}));

vi.mock("../../api/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/chat")>();
  return { ...actual, ...mocks };
});

vi.mock("../../api/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/agent")>();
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

function lastAgentCall(): AgentCall {
  const call = mocks.agentSend.mock.calls[mocks.agentSend.mock.calls.length - 1];
  return {
    input: call[0] as Record<string, unknown>,
    onEvent: call[1] as (event: AgentEvent) => void,
  };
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

const record = (
  id: number,
  role: "user" | "assistant",
  content: string,
  reasoning = "",
): ChatMessageRecord => ({
  id,
  paperId: 7,
  sessionId: "default",
  role,
  content,
  reasoning,
  createdAt: `2026-12-25 10:00:0${id}`,
});

function reader(page = 3) {
  return {
    currentPage: () => page,
    pageText: vi.fn(async (n: number) => `第 ${n} 页的文本`),
    fullText: vi.fn(async () => "全文文本"),
  };
}

let store: Store;

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.listChatMessages.mockResolvedValue([]);
  mocks.clearChat.mockResolvedValue(undefined);
  mocks.agentCancel.mockResolvedValue(true);
  mocks.agentBackendStatus.mockResolvedValue(sidecar("ready"));
  store = await freshStore();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("openConversation：会话与文献绑定", () => {
  it("读出该文献的历史；正文与思考过程各归各位", async () => {
    mocks.listChatMessages.mockResolvedValue([
      record(1, "user", "这段什么意思"),
      record(2, "assistant", "意思是……", "先想一想"),
    ]);
    await store.openConversation(7);
    await flushPromises();

    expect(mocks.listChatMessages).toHaveBeenCalledWith(7);
    expect(store.chat.paperId).toBe(7);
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
      degraded: false,
    });
  });

  it("切到另一篇文献：换掉历史；没有打开文献时清空", async () => {
    mocks.listChatMessages.mockResolvedValue([record(1, "user", "第一篇的问题")]);
    await store.openConversation(7);
    store.chat.draft = "残留的草稿";
    mocks.listChatMessages.mockResolvedValue([record(9, "user", "第二篇的问题")]);
    await store.openConversation(8);

    expect(store.chat.paperId).toBe(8);
    expect(store.chat.draft).toBe("");
    expect(store.chat.messages.map((m) => m.content)).toEqual(["第二篇的问题"]);

    await store.openConversation(null);
    expect(store.chat.paperId).toBeNull();
    expect(store.chat.messages).toEqual([]);
  });

  it("历史读不出来时给出原因，不抛错", async () => {
    mocks.listChatMessages.mockRejectedValue({ kind: "api", message: "数据库正忙。" });
    await store.openConversation(7);
    expect(store.chat.error).toBe("读取对话历史失败：接口错误：数据库正忙。");
  });
});

describe("send：流式对话", () => {
  it("发出问题后回答逐字长出来；思考过程与正文分开；完成后以完整结果为准", async () => {
    vi.useFakeTimers();
    await store.openConversation(7);
    store.registerReader(reader(3));
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "  这一节讲了什么？  ";

    const sending = store.send();
    await vi.advanceTimersByTimeAsync(0);

    // 上下文来自阅读器：当前页、当前页文本、没点「补充全文」就是 null。默认保留思考。
    // 默认走科研助手（auto）。
    expect(lastAgentCall().input).toEqual({
      paperId: 7,
      userContent: "这一节讲了什么？",
      pageNumber: 3,
      pageText: "第 3 页的文本",
      fullText: null,
      quickAnswer: false,
      backend: "auto",
    });
    expect(store.chat.draft).toBe("");
    expect(store.chat.sending).toBe(true);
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
  });

  it("模型名从事件里读；回答上记下是哪个后端答的", async () => {
    await store.openConversation(7);
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "问";
    const sending = store.send();
    await flushPromises();

    emit({ type: "started", backend: "pi", sessionRef: "paper-7", model: "configured-model" });
    expect(store.chat.messages[1]).toMatchObject({ backend: "pi", model: "configured-model" });
    // message.model 读到的真实模型名覆盖配置里的。
    emit({ type: "model", name: "real-model" });
    expect(store.chat.messages[1]?.model).toBe("real-model");

    resolve(outcome({ model: "real-model", backend: "pi" }));
    await sending;
    expect(store.chat.messages[1]).toMatchObject({
      backend: "pi",
      degraded: false,
      model: "real-model",
      cut: null,
    });
  });

  it("点了「补充全文」的那一条带上全文，之后恢复为不带", async () => {
    await store.openConversation(7);
    store.registerReader(reader(1));
    mocks.agentSend.mockResolvedValue(outcome());
    store.chat.attachFullText = true;
    store.chat.draft = "前文提出的方法有什么问题？";

    await store.send();

    expect(lastAgentCall().input.fullText).toBe("全文文本");
    expect(store.chat.attachFullText).toBe(false);

    store.chat.draft = "再问一个";
    await store.send();
    expect(lastAgentCall().input.fullText).toBeNull();
  });

  it("阅读器还没登记时也能发送（按没有页文本处理）", async () => {
    await store.openConversation(7);
    mocks.agentSend.mockResolvedValue(outcome());
    store.chat.draft = "问题";
    await store.send();
    expect(lastAgentCall().input).toMatchObject({ pageNumber: 1, pageText: "", fullText: null });
  });

  it("发送失败：这一轮撤出对话，问题放回输入框，显示原因", async () => {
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
  });

  it("快速回答：默认关（保留思考）；开着时请求带上 quickAnswer，开关跨发送保留", async () => {
    await store.openConversation(7);
    mocks.agentSend.mockResolvedValue(outcome());

    expect(store.chat.quickAnswer).toBe(false);
    store.chat.draft = "第一问";
    await store.send();
    expect(lastAgentCall().input.quickAnswer).toBe(false);

    store.toggleQuickAnswer();
    expect(store.chat.quickAnswer).toBe(true);
    store.chat.draft = "第二问";
    await store.send();
    store.chat.draft = "第三问";
    await store.send();
    expect(
      mocks.agentSend.mock.calls.map((call) => (call[0] as Record<string, unknown>).quickAnswer),
    ).toEqual([false, true, true]);

    store.toggleQuickAnswer();
    expect(store.chat.quickAnswer).toBe(false);
  });

  it("开着快速回答、回答却仍然带了思考过程：记下来给界面提示；没带思考或开关关着时不提示", async () => {
    await store.openConversation(7);
    store.toggleQuickAnswer();

    // 这家服务没理会关思考的请求。
    mocks.agentSend.mockResolvedValue(outcome({ reasoning: "想了想" }));
    store.chat.draft = "问";
    await store.send();
    expect(store.chat.quickAnswerIgnored).toBe(true);

    // 下一问没有思考过程：提示撤掉。
    mocks.agentSend.mockResolvedValue(outcome({ reasoning: "  " }));
    store.chat.draft = "再问";
    await store.send();
    expect(store.chat.quickAnswerIgnored).toBe(false);

    // 开关关着时带回思考是正常的，不算「没理会」。
    store.toggleQuickAnswer();
    mocks.agentSend.mockResolvedValue(outcome({ reasoning: "想了想" }));
    store.chat.draft = "三问";
    await store.send();
    expect(store.chat.quickAnswerIgnored).toBe(false);
  });

  it("空内容不发送；正在回答时再点发送不重复发", async () => {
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
  });

  it("回答还在路上时切到别的文献：晚到的结果不改动新的会话", async () => {
    vi.useFakeTimers();
    await store.openConversation(7);
    const resolvers: Array<(value: TurnOutcome) => void> = [];
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => resolvers.push(r)));
    store.chat.draft = "第一篇的问题";
    const first = store.send();
    await vi.advanceTimersByTimeAsync(0);

    mocks.listChatMessages.mockResolvedValue([record(5, "user", "第二篇的旧对话")]);
    await store.openConversation(8);
    // 第二篇里已经在等一个新的回答。
    store.chat.draft = "第二篇的新问题";
    const second = store.send();
    await vi.advanceTimersByTimeAsync(0);

    // 第一篇的回答这时才到：增量与完成都不该落到第二篇的会话里。
    const firstCall = mocks.agentSend.mock.calls[0];
    (firstCall?.[1] as (event: AgentEvent) => void)({ type: "textDelta", content: "晚到的增量" });
    resolvers[0]?.(outcome({ content: "晚到的完整回答", reasoning: "晚到的思考" }));
    await first;
    await vi.advanceTimersByTimeAsync(200);

    expect(store.chat.paperId).toBe(8);
    expect(store.chat.sending).toBe(true);
    expect(store.chat.messages.map((m) => [m.content, m.reasoning, m.streaming, m.id])).toEqual([
      ["第二篇的旧对话", "", false, 5],
      ["第二篇的新问题", "", false, null],
      ["", "", true, null],
    ]);
    expect(store.chat.error).toBe("");

    // 第二篇自己的回答照常完成。
    const secondCall = mocks.agentSend.mock.calls[1];
    (secondCall?.[1] as (event: AgentEvent) => void)({
      type: "textDelta",
      content: "第二篇的回答",
    });
    resolvers[1]?.(outcome({ content: "第二篇的回答。" }));
    await second;
    expect(store.chat.messages[2]?.content).toBe("第二篇的回答。");
    expect(store.chat.sending).toBe(false);
  });
});

describe("回答方式与降级（二期 B7）", () => {
  it("选了直连模型：请求带 backend=direct；默认是科研助手（auto）", async () => {
    await store.openConversation(7);
    mocks.agentSend.mockResolvedValue(outcome({ backend: "direct" }));

    expect(store.chat.backend).toBe("auto");
    store.setBackend("direct");
    store.chat.draft = "问";
    await store.send();
    expect(lastAgentCall().input.backend).toBe("direct");
    // 直接选的直连不是降级。
    expect(store.chat.messages[1]).toMatchObject({ backend: "direct", degraded: false });
    expect(store.chat.degradedNotice).toBe("");
  });

  it("降级轮：记下原因给界面提示，回答记为「直连模型（降级）」；下一次发送时提示清掉", async () => {
    await store.openConversation(7);
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "问";
    const sending = store.send();
    await flushPromises();

    emit({ type: "started", backend: "pi", sessionRef: "paper-7", model: "m" });
    emit({
      type: "status",
      status: "degraded",
      reason: "科研助手没能回答（网络错误：fetch failed），这一轮改用直连模型。",
    });
    expect(store.chat.degradedNotice).toBe(
      "科研助手没能回答（网络错误：fetch failed），这一轮改用直连模型。",
    );
    expect(store.chat.turnStatus).toBeNull();
    emit({ type: "started", backend: "direct", sessionRef: "paper-7", model: "m" });
    emit({ type: "textDelta", content: "直连的回答" });
    resolve(outcome({ content: "直连的回答", backend: "direct", degraded: true }));
    await sending;

    expect(store.chat.messages[1]).toMatchObject({
      backend: "direct",
      degraded: true,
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
    await store.openConversation(7);
    let resolve!: (value: TurnOutcome) => void;
    mocks.agentSend.mockImplementation(() => new Promise<TurnOutcome>((r) => (resolve = r)));
    store.chat.draft = "问";
    const sending = store.send();
    await flushPromises();
    emit({ type: "status", status: "degraded" });
    expect(store.chat.degradedNotice).toBe("科研助手没能回答，这一轮改用直连模型。");
    resolve(outcome({ backend: "direct", degraded: true }));
    await sending;
  });

  it("停止：发出取消请求、状态变成停止中；这一轮以已输出的文本收尾并标「已停止」", async () => {
    vi.useFakeTimers();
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
      degraded: false,
    });
    expect(store.chat.error).toBe("");
    expect(store.chat.sending).toBe(false);
  });

  it("压缩中 / 启动中是阶段性状态；回到就绪、开始出字时清掉", async () => {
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
  it("清空当前文献的会话", async () => {
    mocks.listChatMessages.mockResolvedValue([record(1, "user", "旧消息")]);
    await store.openConversation(7);
    await store.clearConversation();

    expect(mocks.clearChat).toHaveBeenCalledWith(7);
    expect(store.chat.messages).toEqual([]);
  });

  it("没有打开文献时什么都不做；清空失败时显示原因", async () => {
    await store.openConversation(null);
    await store.clearConversation();
    expect(mocks.clearChat).not.toHaveBeenCalled();

    await store.openConversation(7);
    mocks.clearChat.mockRejectedValue("数据库正忙");
    await store.clearConversation();
    expect(store.chat.error).toBe("清空失败：数据库正忙");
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
