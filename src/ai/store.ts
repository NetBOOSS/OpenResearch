/**
 * AI 功能的跨组件状态（T6.1–T6.3，二期 B7、C1）：右栏对话、划选翻译浮层，以及阅读器登记进来的
 * 「当前页 / 取文本」能力。
 *
 * PdfReader 和 AiPanel 是布局上的兄弟组件，互相拿不到引用，经由这里通信：
 * 阅读器挂载时登记取文本的能力；划选动作从这里预填输入框或打开翻译浮层。
 *
 * 对话从二期 B 起走 Agent 后端（`src/api/agent.ts`）：默认是内置的科研助手（pi），它没能回答的
 * 那一轮由后端自动改走直连模型；读者也可以直接选直连。两种的回答是同一种事件流。
 *
 * 会话（二期 C）：对话由会话表驱动。面板绑定一个上下文——打开的文献（null = 工作台）；
 * 会话列表随上下文筛过：开着文献时是「这篇文献的会话 + 工作台会话」，没开文献时只有工作台会话。
 * 会话到第一条消息发出去时才建（不为「打开过」留一串空会话）。
 * 全应用同一时刻只跑一轮（后端也是单轮）：回答途中可以切到别的会话，那一轮在后台跑完照常入库，
 * 切回去就看得到；别的会话要等它结束（或先停止）才能发送。
 */
import { reactive, ref, toRaw } from "vue";
import {
  type ChatMessageRecord,
  type ChatSession,
  type SessionKind,
  clearChat,
  createChatSession,
  deleteChatSession,
  listChatMessages,
  listChatSessions,
  renameChatSession,
  setChatSessionBackend,
  streamTranslation,
} from "../api/chat";
import {
  type AgentBackend,
  type AgentBackendState,
  type AgentEvent,
  type AgentStatusName,
  type ClaudeCliStatus,
  agentBackendStatus,
  agentCancel,
  agentSend,
  type AgentChoice,
  type TurnOutcome,
  updateUiContext,
} from "../api/agent";
import { describeLlmError } from "../api/providers";
import { answerPermission, pendingPermissions, type PermissionRequest } from "../api/permissions";
import { normalizeSelection } from "../reader/text";
import { requestOpenPaper } from "./refs";

/** 一条回答里的一次工具调用（卡片）：进行中 ok 还是 null。 */
export interface ToolCallRecord {
  /** 后端给的调用 id，结果靠它配回来；历史记录和老后端的事件里没有。 */
  id?: string;
  name: string;
  summary: string;
  ok: boolean | null;
  /** 结果的首行：卡片的标题。 */
  brief: string;
  /** 结果开头的一段（最多 600 字）：卡片展开后看的摘要。老记录里是空串。 */
  detail: string;
}

/**
 * 结果配回调用（和后端 ToolLedger 同一条规则）：两边都有 id 就按 id——claude 一条消息里
 * 可以并行调两次同名工具，按名字配会串；没有 id 配最早一个还没结果的同名调用。
 */
function attachToolResult(
  calls: ToolCallRecord[],
  result: { id: string; name: string; ok: boolean; brief: string; detail: string },
): void {
  const pending = (call: ToolCallRecord) => call.ok === null;
  const call =
    (result.id === "" ? undefined : calls.find((item) => pending(item) && item.id === result.id)) ??
    calls.find((item) => pending(item) && item.name === result.name);
  if (call) {
    call.ok = result.ok;
    call.brief = result.brief;
    call.detail = result.detail;
  }
}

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
  /** 这一轮调过哪些工具（二期 D5 的卡片）；读者提问恒为空。 */
  toolCalls: ToolCallRecord[];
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
  /** 面板绑定的上下文：打开的文献；null = 没有打开文献（工作台） */
  paperId: number | null;
  /** 当前上下文的会话（最近用过的排在前面） */
  sessions: ChatSession[];
  /** 正在看的会话；null = 还没有会话（发第一条消息或点「新建」时才建） */
  session: ChatSession | null;
  messages: ChatMessage[];
  /** 正在读会话列表或历史 */
  loadingHistory: boolean;
  /** 正在看的这个会话有一轮在回答 */
  sending: boolean;
  /** 正在回答的那一轮属于哪个会话；没有轮在跑是 null。 */
  turnSessionId: number | null;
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
  /** 回答用哪个后端：auto = 科研助手（内置 pi，失败该轮降级直连）；direct = 直连模型。
   *  随会话保存：切到哪个会话就是那个会话上次选的。 */
  backend: AgentChoice;
  /** 进行中这一轮的阶段性状态（启动中 / 压缩中 / 正在停止）；等首字和出字时是 null。 */
  turnStatus: AgentStatusName | null;
  /** 这一轮为什么降级（界面提示，空串 = 没降级）。下一次发送时清掉。 */
  degradedNotice: string;
  /** 科研助手（sidecar）的状态；还没读到（或不在应用里跑）是 null。 */
  backendState: AgentBackendState | null;
  /** 科研助手日志文件的位置（排障入口）；没读到是空串。 */
  sidecarLogPath: string;
  /** 可选外接的 Claude CLI 的状态（二期 C5）；还没读到是 null。 */
  claude: ClaudeCliStatus | null;
  /** 等读者确认的工具请求（二期 E2/E3/E5）；null = 没有要确认的。 */
  permission: PermissionRequest | null;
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
  sessions: [],
  session: null,
  messages: [],
  loadingHistory: false,
  sending: false,
  turnSessionId: null,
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
  claude: null,
  permission: null,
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

/** 新会话的默认名（后端给的）；拿第一句话当标题时认它。 */
const DEFAULT_TITLE = "新会话";

let reader: ReaderSource | null = null;
/** 每切换一次会话加一；晚到的界面更新据此判断自己是否已经过期。 */
let conversationToken = 0;
/** 上下文绑定过没有：面板收起再展开不该重新读一遍。 */
let bound = false;
let selectionToken = 0;
let pending = { content: "", reasoning: "", translation: "" };
let flushTimer: ReturnType<typeof setTimeout> | null = null;

/** 进行中的那一轮：属于哪个会话、界面上那两条消息、这一轮的阶段性状态。 */
interface ActiveTurn {
  sessionId: number;
  user: ChatMessage;
  assistant: ChatMessage;
  quickAnswer: boolean;
  status: AgentStatusName | null;
  notice: string;
}
let activeTurn: ActiveTurn | null = null;

/** 读者切走之后才失败的那一轮：问题与原因留在这里，切回那个会话时还给他。 */
const undelivered = new Map<number, { draft: string; error: string }>();

function applyPending() {
  flushTimer = null;
  const assistant = activeTurn?.assistant ?? null;
  if (assistant && assistant.streaming) {
    assistant.content += pending.content;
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

/**
 * 进行中那一轮的界面状态（发送中、阶段性状态、降级提示）只挂在它所属的会话上：
 * 切到别的会话时这盏灯不跟过去。降级提示在回答结束后留着（标在这一轮的回答上），
 * 到下一次发送或切会话时才清。
 */
function syncTurnState(): void {
  const turn = activeTurn;
  const own = turn !== null && turn.sessionId === chat.session?.id;
  chat.turnSessionId = turn?.sessionId ?? null;
  chat.sending = own;
  chat.turnStatus = own ? turn.status : null;
  if (turn !== null) {
    chat.degradedNotice = own ? turn.notice : "";
  }
}

/** 阅读器挂载时登记；卸载时传 null。 */
export function registerReader(source: ReaderSource | null): void {
  reader = source;
}

// ---------- 工具的确认通道（二期 E2/E3/E5）----------
// 工具（ask_user / append_note / import_papers）在主应用那头等读者点头；这里轮询
// 待确认的请求、把它放到界面上，答案送回去。轮询只在「有轮在跑 / 还有请求挂着」时进行。

const PERMISSION_POLL_MS = 500;
let permissionTimer: ReturnType<typeof setTimeout> | null = null;

function schedulePermissionPoll(): void {
  if (permissionTimer !== null) {
    return;
  }
  permissionTimer = setTimeout(() => {
    permissionTimer = null;
    void pollPermissions();
  }, PERMISSION_POLL_MS);
}

async function pollPermissions(): Promise<void> {
  let requests: PermissionRequest[] = [];
  try {
    requests = await pendingPermissions();
  } catch {
    // 不在应用里跑（测试 / 浏览器调试）：当作没有。
  }
  chat.permission = requests[0] ?? null;
  if (requests.length > 0) {
    schedulePermissionPoll();
  }
}

/** 读者对确认框的回答（同意 / 拒绝 + 一句话）。 */
export async function answerPermissionRequest(granted: boolean, text: string): Promise<void> {
  const request = chat.permission;
  if (request === null) {
    return;
  }
  chat.permission = null;
  try {
    await answerPermission(request.id, granted, text);
  } catch {
    // 这条请求已经不在了（超时）：界面上就当答过了。
  }
}

function toMessage(record: ChatMessageRecord): ChatMessage {
  const knownBackends: AgentBackend[] = ["pi", "claude", "direct"];
  return {
    ...freshMessage(record.role, record.content),
    // 历史里的回答都是入库的完整消息，不是正在生成的那一条。
    streaming: false,
    id: record.id,
    reasoning: record.reasoning,
    // 二期 E8 起，回答带后端与模型名（界面据此标注历史消息）；老消息是 null。
    backend:
      knownBackends.includes(record.backend as AgentBackend) === true
        ? (record.backend as AgentBackend)
        : null,
    model: typeof record.model === "string" ? record.model : "",
    // 工具卡片记录（二期 D 起落库；老消息是空串）。
    toolCalls: parseToolCalls(record.toolCalls),
  };
}

/** 落库的 tool_calls JSON → 卡片记录；解析不了就当没有（老数据 / 空串）。 */
function parseToolCalls(raw: string): ToolCallRecord[] {
  if (raw.trim() === "") {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter((item): item is ToolCallRecord => {
        const record = item as Partial<ToolCallRecord>;
        return typeof record.name === "string";
      })
      .map((record) => ({
        name: record.name,
        summary: typeof record.summary === "string" ? record.summary : "",
        ok: typeof record.ok === "boolean" ? record.ok : null,
        brief: typeof record.brief === "string" ? record.brief : "",
        detail: typeof record.detail === "string" ? record.detail : "",
      }));
  } catch {
    return [];
  }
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
    toolCalls: [],
  };
}

/** 上报界面状态（get_session_context 的数据源）。失败不挡对话：吞掉一切错误。 */
function reportUiContext(input: {
  paperId: number | null;
  page: number;
  selection?: string;
}): void {
  try {
    void updateUiContext(input).catch(() => {});
  } catch {
    // 不在 Tauri 环境里（测试 / 桥缺命令）：忽略。
  }
}

/**
 * 翻页即上报（二期 E8 打磨项）：阅读器翻页时调，get_session_context 里「读者在第几页」
 * 一直是最新的。翻页会清掉划选（选区是页内锚定的）。
 */
export function reportReaderPage(paperId: number, page: number): void {
  reportUiContext({ paperId, page, selection: "" });
}

/** 当前上下文新建的会话是哪一种：开着文献是它的文献会话，没开文献是工作台会话。 */
function sessionKind(paperId: number | null): SessionKind {
  return paperId === null ? "workspace" : "paper";
}

/** 读当前上下文的会话列表；`pick` 为真时接着打开排在最前的那个（最近用过的）。 */
async function showSessionList(token: number, pick: boolean): Promise<void> {
  try {
    const sessions = await listChatSessions(chat.paperId);
    if (token !== conversationToken) {
      return;
    }
    chat.sessions = sessions;
    if (!pick) {
      return;
    }
    const first = sessions[0];
    if (first === undefined) {
      chat.loadingHistory = false;
    } else {
      await showSession(first);
    }
  } catch (error) {
    if (token !== conversationToken) {
      return;
    }
    chat.sessions = [];
    chat.error = `读取会话列表失败：${describeLlmError(error)}`;
    chat.loadingHistory = false;
  }
}

/**
 * 把面板绑定到一个上下文并打开它最近用过的会话；null 表示没有打开文献（工作台）。
 * 之前那个会话还在路上的回答不被打断（后台跑完照常入库），只是不再改动这里的界面。
 */
export async function openConversation(paperId: number | null): Promise<void> {
  bound = true;
  const token = ++conversationToken;
  chat.paperId = paperId;
  chat.session = null;
  chat.sessions = [];
  chat.messages = [];
  chat.error = "";
  chat.draft = "";
  chat.attachFullText = false;
  chat.quickAnswerIgnored = false;
  chat.backend = "auto";
  chat.degradedNotice = "";
  chat.loadingHistory = true;
  syncTurnState();
  await showSessionList(token, true);
}

/** 面板挂载时调用：上下文没变（收起再展开）就沿用现有的，变了才重新绑定。 */
export function bindContext(paperId: number | null): void {
  if (!bound || paperId !== chat.paperId) {
    void openConversation(paperId);
  }
}

/** 打开某个会话：回答方式、历史都换成它的。 */
async function showSession(target: ChatSession): Promise<void> {
  const token = ++conversationToken;
  chat.session = target;
  chat.backend = target.backend;
  chat.messages = [];
  // 切走之后才失败的那一轮：问题放回输入框、原因重新显示。
  const leftover = undelivered.get(target.id);
  undelivered.delete(target.id);
  chat.draft = leftover?.draft ?? "";
  chat.error = leftover?.error ?? "";
  chat.attachFullText = false;
  chat.quickAnswerIgnored = false;
  chat.degradedNotice = "";
  chat.loadingHistory = true;
  syncTurnState();
  try {
    const records = await listChatMessages(target.id);
    if (token !== conversationToken) {
      return;
    }
    chat.messages = records.map(toMessage);
    // 这个会话正有一轮在回答：进行中的那两条接在历史后面。
    if (activeTurn?.sessionId === target.id) {
      chat.messages.push(activeTurn.user, activeTurn.assistant);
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

/** 切到列表里的某个会话。 */
export async function selectSession(sessionId: number): Promise<void> {
  const target = chat.sessions.find((item) => item.id === sessionId);
  if (target === undefined) {
    return;
  }
  await showSession(target);
}

/** 新建一个会话并切过去（开着文献是文献会话，没开文献是工作台会话）。 */
export async function createSession(): Promise<void> {
  const token = conversationToken;
  try {
    const session = await createChatSession({
      kind: sessionKind(chat.paperId),
      paperId: chat.paperId,
      backend: chat.backend,
    });
    if (token !== conversationToken) {
      return;
    }
    chat.sessions = [session, ...chat.sessions.filter((item) => item.id !== session.id)];
    await showSession(session);
  } catch (error) {
    if (token === conversationToken) {
      chat.error = `新建会话失败：${describeLlmError(error)}`;
    }
  }
}

/** 改会话名。名字没变、或已经不在这个上下文里时什么都不做。 */
async function tryRename(sessionId: number, title: string): Promise<boolean> {
  const name = title.trim();
  if (name === "") {
    return false;
  }
  const patch = (item: ChatSession) => {
    if (item.id === sessionId) {
      item.title = name;
    }
  };
  try {
    await renameChatSession(sessionId, name);
  } catch {
    return false;
  }
  chat.sessions.forEach(patch);
  if (chat.session !== null) {
    patch(chat.session);
  }
  return true;
}

/** 重命名会话；失败时给出原因。 */
export async function renameSession(sessionId: number, title: string): Promise<void> {
  const token = conversationToken;
  if (await tryRename(sessionId, title)) {
    return;
  }
  if (token === conversationToken) {
    chat.error = "重命名失败：名称不能为空，或会话已经不在了。";
  }
}

/** 删除会话（连同消息，调用前自行二次确认）。删的是正在看的就换到剩下的第一个。 */
export async function deleteSession(sessionId: number): Promise<void> {
  if (activeTurn?.sessionId === sessionId) {
    chat.error = "这个会话还在回答，等它结束或先停止再删。";
    return;
  }
  const token = conversationToken;
  try {
    await deleteChatSession(sessionId);
  } catch (error) {
    if (token === conversationToken) {
      chat.error = `删除会话失败：${describeLlmError(error)}`;
    }
    return;
  }
  undelivered.delete(sessionId);
  if (chat.session?.id !== sessionId) {
    chat.sessions = chat.sessions.filter((item) => item.id !== sessionId);
    return;
  }
  const rest = chat.sessions.filter((item) => item.id !== sessionId);
  chat.sessions = rest;
  if (rest[0] === undefined) {
    // 这个上下文里没有会话了：回到「发第一条消息时再建」。
    ++conversationToken;
    chat.session = null;
    chat.messages = [];
    chat.draft = "";
    chat.error = "";
    chat.backend = "auto";
    chat.loadingHistory = false;
    syncTurnState();
    return;
  }
  await showSession(rest[0]);
}

/** 新会话的默认名是「新会话」：拿第一句话当标题（只取第一行，超长截断）。 */
const TITLE_MAX = 24;

function titleFrom(text: string): string {
  const line =
    text
      .split("\n")
      .find((piece) => piece.trim() !== "")
      ?.trim() ?? "";
  // 按字符切：别把一个字切成两半。
  const chars = Array.from(line);
  return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX).join("")}…` : chars.join("");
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
 * 只对本次运行有效，重启后回到默认的关。开关本身跨会话保留。
 */
export function toggleQuickAnswer(): void {
  chat.quickAnswer = !chat.quickAnswer;
  chat.quickAnswerIgnored = false;
}

/** 轮次状态里要给界面看的几种；等首字、出字都不算，降级另有提示。 */
function turnStatusOf(status: AgentStatusName): AgentStatusName | null {
  return status === "starting" || status === "compacting" || status === "stopping" ? status : null;
}

/** 从工具参数里读一个正整数（两种拼写都认）；没有或不是正数返回 null。 */
function numberArg(args: Record<string, unknown> | undefined, ...names: string[]): number | null {
  for (const name of names) {
    const value = args?.[name];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return Math.round(value);
    }
    const parsed = typeof value === "string" ? Number(value) : NaN;
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.round(parsed);
    }
  }
  return null;
}

/**
 * 发送输入框里的内容并流式接收回答。还没有会话时先建一个（开着文献是文献会话，
 * 没开文献是工作台会话）。
 * 失败时这一轮不留在对话里（后端也是回答完成才写库），输入内容放回输入框。
 * 读者停止、中途断流的轮次把已输出的文本留在对话里，但同样不入库。
 */
export async function send(): Promise<void> {
  const text = chat.draft.trim();
  // 全应用同一时刻只跑一轮：别的会话在回答时这里发不出去。
  if (text === "" || chat.loadingHistory || activeTurn !== null) {
    return;
  }
  const token = conversationToken;
  const paperId = chat.paperId;
  const current = chat.session;
  // 这是会话里的第一句话吗（还是默认名的新会话拿它当标题）。
  const firstMessage = chat.messages.length === 0;
  let sessionTitle = current?.title ?? DEFAULT_TITLE;
  const attachFullText = chat.attachFullText;
  const quickAnswer = chat.quickAnswer;
  const backend = chat.backend;
  chat.error = "";
  chat.draft = "";
  chat.degradedNotice = "";
  chat.attachFullText = false;
  chat.quickAnswerIgnored = false;
  const user = freshMessage("user", text);
  const assistant = reactive<ChatMessage>(freshMessage("assistant"));
  chat.messages.push(user, assistant);
  const turn: ActiveTurn = {
    sessionId: current?.id ?? -1,
    user,
    assistant,
    quickAnswer,
    status: null,
    notice: "",
  };
  activeTurn = turn;
  syncTurnState();
  let sessionId = current?.id ?? null;

  const fail = (error: unknown) => {
    pending.content = "";
    pending.reasoning = "";
    activeTurn = null;
    syncTurnState();
    void refreshBackendStatus();
    if (token !== conversationToken) {
      // 读者已经切走：问题与原因留到切回那个会话时再还给他。
      if (sessionId !== null) {
        undelivered.set(sessionId, { draft: text, error: `发送失败：${describeLlmError(error)}` });
      }
      return;
    }
    // 这一轮的两条消息一起撤掉（它们紧挨着排在最后）。列表里读出来的是响应式代理，
    // 比对要回到原对象。
    const index = chat.messages.findIndex((item) => toRaw(item) === toRaw(assistant));
    if (index >= 1 && toRaw(chat.messages[index - 1]) === toRaw(user)) {
      chat.messages.splice(index - 1, 2);
    }
    if (chat.draft === "") {
      chat.draft = text;
    }
    chat.error = `发送失败：${describeLlmError(error)}`;
  };

  const onEvent = (event: AgentEvent) => {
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
      case "toolCall":
        assistant.toolCalls.push({
          // 老后端不带 id：不留空字段，历史记录里读出来的也没有。
          ...(event.id === "" ? {} : { id: event.id }),
          name: event.name,
          summary: event.summary,
          ok: null,
          brief: "",
          detail: "",
        });
        // open_paper 的跳转由界面执行（E2）：桥那头只负责校验与回话。
        if (event.name === "open_paper") {
          const paperId = numberArg(event.args, "paper_id", "paperId");
          if (paperId !== null) {
            requestOpenPaper(paperId, numberArg(event.args, "page", "page") ?? 1);
          }
        }
        // 要读者确认的工具马上开始轮询（E2/E3/E5）。
        if (
          event.name === "ask_user" ||
          event.name === "append_note" ||
          event.name === "import_papers"
        ) {
          schedulePermissionPoll();
        }
        break;
      case "toolResult":
        attachToolResult(assistant.toolCalls, event);
        break;
      case "status":
        if (event.status === "degraded") {
          assistant.degraded = true;
          turn.notice = event.reason ?? "科研助手没能回答，这一轮改用直连模型。";
          turn.status = null;
        } else {
          turn.status = turnStatusOf(event.status);
        }
        syncTurnState();
        break;
      default:
        // 用量、结束、失败由命令的返回值交代，这里不用记。
        break;
    }
  };

  try {
    const context = await contextFor(attachFullText);
    // 界面状态上报（二期 D4）：工具 get_session_context 读的就是它。失败不挡发送。
    reportUiContext({ paperId, page: context.pageNumber, selection: "" });
    // 这一轮里可能有工具要读者确认：开始留意（E2/E3/E5）。
    schedulePermissionPoll();
    if (sessionId === null) {
      // 还没有会话：第一条消息发出去时才建。
      const created = await createChatSession({ kind: sessionKind(paperId), paperId, backend });
      sessionId = created.id;
      turn.sessionId = sessionId;
      sessionTitle = created.title;
      if (token === conversationToken) {
        chat.sessions = [created, ...chat.sessions];
        chat.session = created;
      }
      syncTurnState();
    }
    // 还是默认名的新会话（不管是点「新建」建的，还是这一条消息建出来的）：第一句话当标题。
    if (firstMessage && sessionTitle === DEFAULT_TITLE) {
      void tryRename(sessionId, titleFrom(text));
    }
    const outcome = await agentSend(
      { sessionId, userContent: text, quickAnswer, backend, ...context },
      onEvent,
    );
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
    }
    applyPending();
    if (outcome.stop === "error") {
      throw { kind: "other", message: outcome.error ?? "回答失败。" };
    }
    finishTurn(turn, outcome);
  } catch (error) {
    fail(error);
  }
}

/** 轮次收尾：以命令返回的权威结果为准（不管读者这会儿在看哪个会话）。 */
function finishTurn(turn: ActiveTurn, outcome: TurnOutcome): void {
  const { assistant } = turn;
  // 停止 / 中途断流时结果里是已输出的部分；它为空就沿用界面上已经刷出来的。
  assistant.content = outcome.content || assistant.content;
  assistant.reasoning = outcome.reasoning || assistant.reasoning;
  assistant.model = outcome.model || assistant.model;
  assistant.backend = outcome.backend;
  assistant.degraded = outcome.degraded;
  assistant.streaming = false;
  if (outcome.stop === "aborted") {
    assistant.cut = "stopped";
  } else if (outcome.stop === "interrupted") {
    assistant.cut = "interrupted";
    assistant.cutReason = outcome.error ?? "";
  }
  activeTurn = null;
  // 开着快速回答却还是等到了思考过程：这家模型服务没理会关思考的请求。
  const shown = turn.sessionId === chat.session?.id;
  chat.quickAnswerIgnored = shown && turn.quickAnswer && assistant.reasoning.trim() !== "";
  syncTurnState();
  void refreshBackendStatus();
  // 刚用过的会话排到最前面。
  void showSessionList(conversationToken, false);
}

/** 停止进行中的那一轮（不管读者这会儿在看哪个会话）；已输出的文本留在对话里（不入库）。 */
export async function stop(): Promise<void> {
  const turn = activeTurn;
  if (turn === null) {
    return;
  }
  turn.status = "stopping";
  syncTurnState();
  try {
    await agentCancel();
  } catch {
    // 取消的请求没送到（比如不在应用里跑）：轮次自己结束时界面照样收口。
  }
}

/**
 * 选回答用的后端，随会话保存（切回这个会话时恢复）；还没有会话时先记着，
 * 建会话的时候一并写进去。
 */
export async function setBackend(choice: AgentChoice): Promise<void> {
  const token = conversationToken;
  chat.backend = choice;
  const session = chat.session;
  if (session === null) {
    return;
  }
  session.backend = choice;
  const listed = chat.sessions.find((item) => item.id === session.id);
  if (listed !== undefined) {
    listed.backend = choice;
  }
  try {
    await setChatSessionBackend(session.id, choice);
  } catch (error) {
    if (token === conversationToken) {
      chat.error = `保存回答方式失败：${describeLlmError(error)}`;
    }
  }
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
    // 可选外接的 Claude CLI（二期 C5）：老的状态对象里没有就当没读到。
    chat.claude = status.claude ?? null;
  } catch {
    chat.sidecarLogPath = "";
    chat.claude = null;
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

/** 清空正在看的会话（历史不可恢复，调用前自行二次确认）。 */
export async function clearConversation(): Promise<void> {
  const session = chat.session;
  const token = conversationToken;
  if (session === null) {
    return;
  }
  try {
    await clearChat(session.id);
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
  const normalized = normalizeSelection(text);
  chat.draft = selectionPrompt(kind, normalized, pageNumber);
  chat.focusRequest += 1;
  panelOpen.value = true;
  // 划选进上下文（二期 D4）：get_session_context 里「用户划选的文字」来自这里。
  if (pageNumber !== null) {
    reportUiContext({ paperId: chat.paperId, page: pageNumber, selection: normalized });
  }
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
