/**
 * AI 功能的跨组件状态（T6.1–T6.3，二期 B7）：右栏对话、划选翻译浮层，以及阅读器登记进来的
 * 「当前页 / 取文本」能力。
 *
 * PdfReader 和 AiPanel 是布局上的兄弟组件，互相拿不到引用，经由这里通信：
 * 阅读器挂载时登记取文本的能力；划选动作从这里预填输入框或打开翻译浮层。
 *
 * 对话从二期 B 起走 Agent 后端（`src/api/agent.ts`）：默认是内置的科研助手（pi），它没能回答的
 * 那一轮由后端自动改走直连模型；读者也可以直接选直连。两种的回答是同一种事件流。
 */
import { reactive, ref } from "vue";
import {
  type ChatMessageRecord,
  clearChat,
  listChatMessages,
  streamTranslation,
} from "../api/chat";
import {
  type AgentBackend,
  type AgentBackendState,
  type AgentEvent,
  type AgentStatusName,
  agentBackendStatus,
  agentCancel,
  agentSend,
  type AgentChoice,
  type TurnOutcome,
} from "../api/agent";
import { describeLlmError } from "../api/providers";
import { normalizeSelection } from "../reader/text";

/** 对话里的一条消息。 */
export interface ChatMessage {
  /** 入库后的 id；流式进行中（还没入库）为 null */
  id: number | null;
  role: "user" | "assistant";
  content: string;
  /** 思考过程。与正文分开存放、分开渲染，不进对话正文。 */
  reasoning: string;
  /** 正在生成 */
  streaming: boolean;
  /** 这一轮的回答用的是哪个后端。历史消息里没有记录，为 null。 */
  backend: AgentBackend | null;
  /** 科研助手没能回答、这一轮改走了直连。 */
  degraded: boolean;
  /** 模型名：从后端事件里读（不写死）。历史消息里没有记录，为空串。 */
  model: string;
  /**
   * 这一轮怎么收的尾。null = 正常结束（或还在生成）；stopped = 读者点了停止；
   * interrupted = 中途断流。后两种已输出的文本保留，但不入库（下回打开就不在了）。
   */
  cut: "stopped" | "interrupted" | null;
  /** 中途断流的原因（给界面标在回答上）。 */
  cutReason: string;
}

/** 阅读器提供给 AI 的上下文来源。 */
export interface ReaderSource {
  /** 当前页码 */
  currentPage(): number;
  /** 某一页的文本 */
  pageText(pageNumber: number): Promise<string>;
  /** 全文文本 */
  fullText(): Promise<string>;
}

export interface ChatState {
  /** 会话绑定的文献；null = 没有打开文献 */
  paperId: number | null;
  messages: ChatMessage[];
  loadingHistory: boolean;
  /** 正在等回答 */
  sending: boolean;
  /** 出错时给用户看的原因（空串 = 没有错误） */
  error: string;
  /** 输入框内容；划选「解释 / 提问」会预填进来 */
  draft: string;
  /** 下一条消息是否附带全文节选；只在紧接着的那一条上生效 */
  attachFullText: boolean;
  /** 「快速回答」（T7.3）：开着时对话请求让模型不先思考。默认关，保留思考。 */
  quickAnswer: boolean;
  /** 开着快速回答，但最近一条回答仍然带了思考过程：这家模型服务多半不支持关思考。 */
  quickAnswerIgnored: boolean;
  /** 每次预填加一：输入框据此把焦点和光标移过去 */
  focusRequest: number;
  /** 回答用哪个后端：auto = 科研助手（内置 pi，失败该轮降级直连）；direct = 直连模型。 */
  backend: AgentChoice;
  /** 进行中这一轮的阶段性状态（启动中 / 压缩中 / 正在停止）；等首字和出字时是 null。 */
  turnStatus: AgentStatusName | null;
  /** 这一轮为什么降级（界面提示，空串 = 没降级）。下一次发送时清掉。 */
  degradedNotice: string;
  /** 科研助手（sidecar）的状态；还没读到（或不在应用里跑）是 null。 */
  backendState: AgentBackendState | null;
  /** 科研助手日志文件的位置（排障入口）；没读到是空串。 */
  sidecarLogPath: string;
}

export type SelectionTranslationStatus = "streaming" | "done" | "error";

/** 划选翻译浮层的状态。同一时间只有一个翻译；开始新的会作废旧的。 */
export interface SelectionTranslation {
  open: boolean;
  source: string;
  /** 流式译文 */
  content: string;
  status: SelectionTranslationStatus;
  error: string;
  /** 锚点（视口坐标）：选区所在的位置，浮层贴着它出现 */
  left: number;
  top: number;
  bottom: number;
}

/** 右侧 AI 栏是否展开。划选动作会把它拉开。 */
export const panelOpen = ref(true);

export const chat: ChatState = reactive({
  paperId: null,
  messages: [],
  loadingHistory: false,
  sending: false,
  error: "",
  draft: "",
  attachFullText: false,
  quickAnswer: false,
  quickAnswerIgnored: false,
  focusRequest: 0,
  backend: "auto",
  turnStatus: null,
  degradedNotice: "",
  backendState: null,
  sidecarLogPath: "",
});

export const selection: SelectionTranslation = reactive({
  open: false,
  source: "",
  content: "",
  status: "streaming",
  error: "",
  left: 0,
  top: 0,
  bottom: 0,
});

/** 流式增量先攒在这里，隔一段时间刷一次到界面上：不然每个增量都要整段重渲染。 */
const FLUSH_INTERVAL_MS = 80;

let reader: ReaderSource | null = null;
/** 每切换一次会话加一；晚到的结果据此判断自己是否已经过期。 */
let conversationToken = 0;
let selectionToken = 0;
let pending = { content: "", reasoning: "", translation: "" };
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function applyPending() {
  flushTimer = null;
  const assistant = streamingAssistant();
  if (assistant && pending.content !== "") {
    assistant.content += pending.content;
  }
  if (assistant && pending.reasoning !== "") {
    assistant.reasoning += pending.reasoning;
  }
  if (pending.translation !== "") {
    selection.content += pending.translation;
  }
  pending = { content: "", reasoning: "", translation: "" };
}

function scheduleFlush() {
  if (flushTimer === null) {
    flushTimer = setTimeout(applyPending, FLUSH_INTERVAL_MS);
  }
}

/** 正在流式生成的那条回答（没有则返回 null）。 */
function streamingAssistant(): ChatMessage | null {
  const last = chat.messages[chat.messages.length - 1];
  return last && last.role === "assistant" && last.streaming ? last : null;
}

/** 阅读器挂载时登记；卸载时传 null。 */
export function registerReader(source: ReaderSource | null): void {
  reader = source;
}

function toMessage(record: ChatMessageRecord): ChatMessage {
  return {
    ...freshMessage(record.role, record.content),
    // 历史里的回答都是入库的完整消息，不是正在生成的那一条。
    streaming: false,
    id: record.id,
    reasoning: record.reasoning,
  };
}

/** 对话里新出现的一条消息（还没入库）。 */
function freshMessage(role: "user" | "assistant", content = ""): ChatMessage {
  return {
    id: null,
    role,
    content,
    reasoning: "",
    streaming: role === "assistant",
    backend: null,
    degraded: false,
    model: "",
    cut: null,
    cutReason: "",
  };
}

/**
 * 把对话绑定到一篇文献并读出历史；null 表示没有打开文献。
 * 之前那篇文献还在路上的回答会被作废，不再改动界面。
 */
export async function openConversation(paperId: number | null): Promise<void> {
  const token = ++conversationToken;
  chat.paperId = paperId;
  chat.messages = [];
  chat.error = "";
  chat.sending = false;
  chat.draft = "";
  chat.attachFullText = false;
  chat.quickAnswerIgnored = false;
  chat.turnStatus = null;
  chat.degradedNotice = "";
  if (paperId === null) {
    chat.loadingHistory = false;
    return;
  }
  chat.loadingHistory = true;
  try {
    const records = await listChatMessages(paperId);
    if (token === conversationToken) {
      chat.messages = records.map(toMessage);
    }
  } catch (error) {
    if (token === conversationToken) {
      chat.error = `读取对话历史失败：${describeLlmError(error)}`;
    }
  } finally {
    if (token === conversationToken) {
      chat.loadingHistory = false;
    }
  }
}

/** 取这一条消息要带的上下文；取不到（阅读器还没就绪）就按「没有」处理。 */
async function contextFor(attachFullText: boolean): Promise<{
  pageNumber: number;
  pageText: string;
  fullText: string | null;
}> {
  const source = reader;
  if (!source) {
    return { pageNumber: 1, pageText: "", fullText: null };
  }
  const pageNumber = source.currentPage();
  const [pageText, fullText] = await Promise.all([
    source.pageText(pageNumber).catch(() => ""),
    attachFullText ? source.fullText().catch(() => null) : Promise.resolve(null),
  ]);
  return { pageNumber, pageText, fullText };
}

/**
 * 「快速回答」开关：开着时对话请求让模型不先思考、直接回答（更快，但可能更浅）。
 * 只对本次运行有效，重启后回到默认的关。开关本身跨文献保留。
 */
export function toggleQuickAnswer(): void {
  chat.quickAnswer = !chat.quickAnswer;
  chat.quickAnswerIgnored = false;
}

/** 轮次状态里要给界面看的几种；等首字、出字都不算，降级另有提示。 */
function turnStatusOf(status: AgentStatusName): AgentStatusName | null {
  return status === "starting" || status === "compacting" || status === "stopping" ? status : null;
}

/**
 * 发送输入框里的内容并流式接收回答。
 * 失败时这一轮不留在对话里（后端也是回答完成才写库），输入内容放回输入框。
 * 读者停止、中途断流的轮次把已输出的文本留在对话里，但同样不入库。
 */
export async function send(): Promise<void> {
  const paperId = chat.paperId;
  const text = chat.draft.trim();
  if (paperId === null || text === "" || chat.sending) {
    return;
  }
  const token = conversationToken;
  const attachFullText = chat.attachFullText;
  const quickAnswer = chat.quickAnswer;
  const backend = chat.backend;
  chat.sending = true;
  chat.error = "";
  chat.draft = "";
  chat.attachFullText = false;
  chat.quickAnswerIgnored = false;
  chat.turnStatus = null;
  chat.degradedNotice = "";
  const assistant = reactive<ChatMessage>(freshMessage("assistant"));
  chat.messages.push(freshMessage("user", text), assistant);

  const fail = (error: unknown) => {
    if (token !== conversationToken) {
      return;
    }
    pending.content = "";
    pending.reasoning = "";
    // 这一轮的两条消息一起撤掉（它们紧挨着排在最后）。
    const index = chat.messages.indexOf(assistant);
    const user = index >= 1 ? chat.messages[index - 1] : undefined;
    if (index >= 0 && user && user.role === "user" && user.content === text) {
      chat.messages.splice(index - 1, 2);
    }
    if (chat.draft === "") {
      chat.draft = text;
    }
    chat.error = `发送失败：${describeLlmError(error)}`;
    chat.sending = false;
    chat.turnStatus = null;
    void refreshBackendStatus();
  };

  const onEvent = (event: AgentEvent) => {
    if (token !== conversationToken) {
      return;
    }
    switch (event.type) {
      case "textDelta":
        pending.content += event.content;
        scheduleFlush();
        break;
      case "reasoningDelta":
        pending.reasoning += event.content;
        scheduleFlush();
        break;
      case "started":
        // 降级轮会再发一次（后端换成了直连）：以最后出现的后端为准。
        assistant.backend = event.backend;
        assistant.model = event.model;
        break;
      case "model":
        assistant.model = event.name;
        break;
      case "status":
        if (event.status === "degraded") {
          assistant.degraded = true;
          chat.degradedNotice = event.reason ?? "科研助手没能回答，这一轮改用直连模型。";
          chat.turnStatus = null;
        } else {
          chat.turnStatus = turnStatusOf(event.status);
        }
        break;
      default:
        // 用量、结束、失败由命令的返回值交代，这里不用记。
        break;
    }
  };

  try {
    const context = await contextFor(attachFullText);
    const outcome = await agentSend(
      { paperId, userContent: text, quickAnswer, backend, ...context },
      onEvent,
    );
    if (token !== conversationToken) {
      return;
    }
    if (outcome.stop === "error") {
      throw { kind: "other", message: outcome.error ?? "回答失败。" };
    }
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
    }
    applyPending();
    finishTurn(assistant, outcome, quickAnswer);
  } catch (error) {
    fail(error);
  }
}

/** 轮次收尾：以命令返回的权威结果为准。 */
function finishTurn(assistant: ChatMessage, outcome: TurnOutcome, quickAnswer: boolean): void {
  // 停止 / 中途断流时结果里是已输出的部分；它为空就沿用界面上已经刷出来的。
  assistant.content = outcome.content || assistant.content;
  assistant.reasoning = outcome.reasoning || assistant.reasoning;
  assistant.model = outcome.model || assistant.model;
  assistant.backend = outcome.backend;
  assistant.degraded = outcome.degraded;
  assistant.streaming = false;
  chat.sending = false;
  chat.turnStatus = null;
  if (outcome.stop === "aborted") {
    assistant.cut = "stopped";
  } else if (outcome.stop === "interrupted") {
    assistant.cut = "interrupted";
    assistant.cutReason = outcome.error ?? "";
  }
  // 开着快速回答却还是等到了思考过程：这家模型服务没理会关思考的请求。
  chat.quickAnswerIgnored = quickAnswer && assistant.reasoning.trim() !== "";
  void refreshBackendStatus();
}

/** 停止当前这一轮：已输出的文本留在对话里（不入库）。 */
export async function stop(): Promise<void> {
  if (!chat.sending) {
    return;
  }
  chat.turnStatus = "stopping";
  try {
    await agentCancel();
  } catch {
    // 取消的请求没送到（比如不在应用里跑）：轮次自己结束时界面照样收口。
  }
}

/**
 * 选回答用的后端。只对本次运行有效，重启后回到默认的科研助手
 * （阶段 C 的会话模型会把它随会话保存）。
 */
export function setBackend(choice: AgentChoice): void {
  chat.backend = choice;
}

const STATUS_POLL_MS = 500;
/** 启动 / 重启都是几秒内的事；读这么多次还没稳定就不再追，等下一轮再读。 */
const STATUS_POLL_LIMIT = 40;
let statusTimer: ReturnType<typeof setTimeout> | null = null;
let statusPolls = 0;

/**
 * 读科研助手（sidecar）的状态。启动中 / 重启中是过渡态：隔一会儿再读，直到稳定。
 * 读不到（不在应用里跑）就当没有状态可显示。
 */
export async function refreshBackendStatus(): Promise<void> {
  let state: AgentBackendState | null = null;
  try {
    const status = await agentBackendStatus();
    state = status.state;
    chat.sidecarLogPath = status.logPath;
  } catch {
    chat.sidecarLogPath = "";
  }
  chat.backendState = state;
  const transitional = state === "starting" || state === "restarting";
  statusPolls = transitional ? statusPolls + 1 : 0;
  if (transitional && statusPolls <= STATUS_POLL_LIMIT && statusTimer === null) {
    statusTimer = setTimeout(() => {
      statusTimer = null;
      void refreshBackendStatus();
    }, STATUS_POLL_MS);
  }
}

/** 清空当前文献的会话（历史不可恢复，调用前自行二次确认）。 */
export async function clearConversation(): Promise<void> {
  const paperId = chat.paperId;
  if (paperId === null) {
    return;
  }
  const token = conversationToken;
  try {
    await clearChat(paperId);
    if (token === conversationToken) {
      chat.messages = [];
    }
  } catch (error) {
    if (token === conversationToken) {
      chat.error = `清空失败：${describeLlmError(error)}`;
    }
  }
}

/**
 * 划选「解释 / 提问」时预填进输入框的提问：带上选中文字和页码标记。
 * 页文本本身作为上下文随消息传给后端，不占输入框。
 */
export function selectionPrompt(
  kind: "explain" | "ask",
  selectionText: string,
  pageNumber: number | null,
): string {
  const page = pageNumber === null ? "当前页" : `第 ${pageNumber} 页`;
  const quote = selectionText
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return kind === "explain"
    ? `请解释${page}的这段内容：\n\n${quote}`
    : `请结合${page}的这段内容回答下面的问题：\n\n${quote}\n\n`;
}

/** 划选后的「解释 / 提问」：预填输入框、拉起 AI 栏，等读者按发送。 */
export function prefillFromSelection(
  kind: "explain" | "ask",
  text: string,
  pageNumber: number | null,
): void {
  chat.draft = selectionPrompt(kind, normalizeSelection(text), pageNumber);
  chat.focusRequest += 1;
  panelOpen.value = true;
}

/** 划选后的「翻译」：流式译文显示在贴着选区的浮层里，不写会话。 */
export async function translateSelection(
  text: string,
  anchor: { left: number; top: number; bottom: number },
): Promise<void> {
  const source = normalizeSelection(text);
  if (source === "") {
    return;
  }
  const token = ++selectionToken;
  selection.open = true;
  selection.source = source;
  selection.content = "";
  selection.status = "streaming";
  selection.error = "";
  selection.left = anchor.left;
  selection.top = anchor.top;
  selection.bottom = anchor.bottom;
  try {
    const outcome = await streamTranslation(source, {
      onDelta: (delta) => {
        if (token === selectionToken) {
          pending.translation += delta;
          scheduleFlush();
        }
      },
      // 翻译只需要译文；思考过程不进浮层。
      onReasoning: () => undefined,
    });
    if (token !== selectionToken) {
      return;
    }
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
    }
    applyPending();
    selection.content = outcome.content;
    selection.status = "done";
  } catch (error) {
    if (token !== selectionToken) {
      return;
    }
    pending.translation = "";
    selection.status = "error";
    selection.error = describeLlmError(error);
  }
}

/** 关闭翻译浮层。还在路上的译文作废。 */
export function closeSelectionTranslation(): void {
  selectionToken += 1;
  pending.translation = "";
  selection.open = false;
}
