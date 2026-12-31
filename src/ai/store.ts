/**
 * AI 功能的跨组件状态（T6.1–T6.3，二期 B7、C1）：右栏对话、划选翻译浮层，以及阅读器登记进来的
 * 「当前页 / 取文本」能力。
 *
 * PdfReader 和 AiPanel 是布局上的兄弟组件，互相拿不到引用，经由这里通信：
 * 阅读器挂载时登记取文本的能力；划选动作从这里预填输入框或打开翻译浮层。
 *
 * 对话走 Agent 后端（`src/api/agent.ts`）。三期 R2 起只有科研助手（pi）一条路：它没能
 * 回答的那一轮由后端自动改走备用通道（界面上没有「直连」这个选项，落库后端为 direct
 * 的消息一律标「备用通道」）。旧会话记录里存过的 claude / direct 不影响发送（一律默认路线）。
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
  type PermissionLevel,
  type SessionKind,
  type SessionScope,
  clearChat,
  createChatSession,
  deleteChatSession,
  listChatMessages,
  listChatSessions,
  renameChatSession,
  setChatSessionPermission,
} from "../api/chat";
import {
  type AgentBackend,
  type AgentBackendState,
  type AgentEvent,
  type AgentStatusName,
  type ChatImage,
  agentBackendStatus,
  agentCancel,
  agentSend,
  listResearchSkills,
  type ResearchSkill,
  readImageFile,
  type TurnOutcome,
  updateUiContext,
} from "../api/agent";
import { describeLlmError } from "../api/providers";
import { answerPermission, pendingPermissions, type PermissionRequest } from "../api/permissions";
import { normalizeSelection } from "../reader/text";
import { blobOf, type ImageEnv, browserEnv, MAX_IMAGES, prepareImage } from "./imageInput";
import { permissionDefault } from "./permissionLevels";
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
 * 结果配回调用（和后端 ToolLedger 同一条规则）：两边都有 id 就按 id（并行的同名调用
 * 按名字配会串，旧 Claude 消息里出现过）；没有 id 配最早一个还没结果的同名调用。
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
  /** 这条提问附的图片（三期 R5-A/A3）；回答恒为空。 */
  images: ChatImage[];
  /**
   * 模型有没有看到这条提问里的图片。false = 当前模型或通道不支持图片，图片没有随请求发出
   * （界面照常显示图片，标「模型没有看到」）。
   */
  imagesSeen: boolean;
}

/** 阅读器提供给 AI 的上下文来源。 */
export interface ReaderSource {
  /** 当前页码 */
  currentPage(): number;
  /** 某一页的文本 */
  pageText(pageNumber: number): Promise<string>;
}

export interface ChatState {
  /** 面板绑定的上下文：打开的文献；null = 没有打开文献（工作台） */
  paperId: number | null;
  /** 上下文文献所在的目录（目录级会话要绑它）；没开文献或未分组为 null。 */
  collectionId: number | null;
  /** 芯片选中的作用域（R4/T4）：下一次新建会话用哪个。 */
  scopeChoice: SessionScope;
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
  /** 输入框里等着随下一条提问发出去的图片（三期 R5-A/A3）；发送或切会话时清掉。 */
  images: ChatImage[];
  /** 每次预填加一：输入框据此把焦点和光标移过去 */
  focusRequest: number;
  /** 进行中这一轮的阶段性状态（启动中 / 压缩中 / 正在停止）；等首字和出字时是 null。 */
  turnStatus: AgentStatusName | null;
  /** 这一轮为什么降级（界面提示，空串 = 没降级）。下一次发送时清掉。 */
  degradedNotice: string;
  /** 科研助手（sidecar）的状态；还没读到（或不在应用里跑）是 null。 */
  backendState: AgentBackendState | null;
  /** 科研助手日志文件的位置（排障入口）；没读到是空串。 */
  sidecarLogPath: string;
  /** 等读者确认的工具请求（二期 E2/E3/E5）；null = 没有要确认的。 */
  permission: PermissionRequest | null;
  /** 内置科研技能目录（应用启动面板时读一次）。 */
  researchSkills: ResearchSkill[];
  /** 面板选定的技能；只影响下一次发送，随会话切换清掉。 */
  activeSkillId: string | null;
}

// 划选翻译（翻译卡 + 对照栏）的状态与动作在 ./selectionTranslation.ts（三期 R4/T7 搬过去的）；这里原样转出。
export {
  closeSelectionTranslation,
  openPinnedTranslation,
  pinSelectionTranslation,
  selection,
  selectionPins,
  translateSelection,
  unpinTranslation,
  useSelectionTranslations,
} from "./selectionTranslation";
export type {
  PinnedTranslation,
  SelectionTranslation,
  SelectionTranslationAnchor,
  SelectionTranslationStatus,
  SelectionWhere,
} from "./selectionTranslation";

/** 右侧 AI 栏是否展开。划选动作会把它拉开。 */
export const panelOpen = ref(true);

export const chat: ChatState = reactive({
  paperId: null,
  collectionId: null,
  scopeChoice: "document",
  sessions: [],
  session: null,
  messages: [],
  loadingHistory: false,
  sending: false,
  turnSessionId: null,
  error: "",
  draft: "",
  images: [],
  focusRequest: 0,
  turnStatus: null,
  degradedNotice: "",
  backendState: null,
  sidecarLogPath: "",
  permission: null,
  researchSkills: [],
  activeSkillId: null,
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
let pending = { content: "", reasoning: "" };
let flushTimer: ReturnType<typeof setTimeout> | null = null;

/** 进行中的那一轮：属于哪个会话、界面上那两条消息、这一轮的阶段性状态。 */
interface ActiveTurn {
  sessionId: number;
  user: ChatMessage;
  assistant: ChatMessage;
  status: AgentStatusName | null;
  notice: string;
}
let activeTurn: ActiveTurn | null = null;

/** 读者切走之后才失败的那一轮：问题（文字与图片）和原因留在这里，切回那个会话时还给他。 */
const undelivered = new Map<number, { draft: string; images: ChatImage[]; error: string }>();

function applyPending() {
  flushTimer = null;
  const assistant = activeTurn?.assistant ?? null;
  if (assistant && assistant.streaming) {
    assistant.content += pending.content;
    assistant.reasoning += pending.reasoning;
  }
  pending = { content: "", reasoning: "" };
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
    // 这条提问附的图片（三期 R5-A/A3 起落库；老消息、回答是空）。
    images: record.role === "user" ? parseImages(record.images) : [],
    // 模型没看到的图片（当前模型或通道不支持）：只有存库时明确记了 false 才算。
    imagesSeen: record.imagesSeen !== false,
  };
}

/** 落库的 images JSON → 图片；解析不了、形状不对就当没有（老数据 / 空串 / 坏记录）。 */
export function parseImages(raw: string | undefined): ChatImage[] {
  if (raw === undefined || raw.trim() === "") {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter(
        (item): item is ChatImage =>
          typeof (item as ChatImage | null)?.mimeType === "string" &&
          typeof (item as ChatImage).data === "string" &&
          (item as ChatImage).data !== "",
      )
      .map((item) => ({ mimeType: item.mimeType, data: item.data }));
  } catch {
    return [];
  }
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
    model: "",
    cut: null,
    cutReason: "",
    toolCalls: [],
    images: [],
    imagesSeen: true,
  };
}

/** 要加进输入框的一张图（三期 R5-A/A3）：`load` 拿到文件内容——粘贴 / 选择是现成的 File，
 *  拖进来的是本地路径（经后端读成 base64）。 */
export interface ImageSource {
  /** 显示在报错里的名字。 */
  name: string;
  load: () => Promise<Blob>;
}

/** 粘贴、拖进来或选中的图变成 `ImageSource`。 */
export function fileSources(files: File[]): ImageSource[] {
  return files.map((file) => ({ name: file.name || "剪贴板里的图片", load: async () => file }));
}

function pathDisplayName(path: string): string {
  const name = path.split(/[\\/]/).filter(Boolean).pop();
  return name ?? path;
}

/** 拖进来的本地路径（Tauri 的拖放只给路径）变成 `ImageSource`。 */
export function pathSources(paths: string[]): ImageSource[] {
  return paths.map((path) => ({
    name: pathDisplayName(path),
    load: async () => blobOf(await readImageFile(path)),
  }));
}

/**
 * 把图片加进输入框（逐张缩图）。一次加不下那么多：满了的不要再试，说明一声；哪一张出错了
 * 也说明一声（第一处错误为准），其余照加。正在读历史时不动。
 */
export async function addImages(sources: ImageSource[], env: ImageEnv = browserEnv): Promise<void> {
  if (sources.length === 0 || chat.loadingHistory) {
    return;
  }
  // 读图是异步的：加的过程中读者切了会话就停手，别把图塞到别的会话的输入框里。
  const token = conversationToken;
  const room = MAX_IMAGES - chat.images.length;
  const accepted = sources.slice(0, Math.max(0, room));
  for (const source of accepted) {
    try {
      const image = await prepareImage(await source.load(), env);
      if (token !== conversationToken) {
        return;
      }
      chat.images = [...chat.images, image];
    } catch (error) {
      if (token !== conversationToken) {
        return;
      }
      chat.error = `${source.name}：${describeLlmError(error)}`;
    }
  }
  if (sources.length > accepted.length) {
    chat.error = `一次最多发 ${MAX_IMAGES} 张图片，后面的 ${sources.length - accepted.length} 张没有加。`;
  }
}

/** 从输入框拿掉一张图（按下标）。 */
export function removeImage(index: number): void {
  chat.images = chat.images.filter((_, position) => position !== index);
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

/**
 * 当前上下文该列哪些会话：开着文献时去掉目录级（v0.4.7 验收第 3 条——阅读模式里目录级
 * 科研助手整个去掉，只留文档级与软件级）；没开文献时工作台会话（软件级 + 目录级）照旧。
 */
function sessionsForContext(paperId: number | null, sessions: ChatSession[]): ChatSession[] {
  return paperId === null
    ? sessions
    : sessions.filter((item) => scopeOfSession(item) !== "directory");
}

/**
 * 绑定上下文时自动打开哪一个：开着文献只认这篇文献的文档级会话；没有就停在空态，
 * 不拿目录级 / 软件级的历史顶上（v0.4.7 验收第 2 条）。没开文献时按最近用过的排头打开。
 */
function firstSessionForContext(
  paperId: number | null,
  sessions: ChatSession[],
): ChatSession | undefined {
  if (paperId === null) {
    return sessions[0];
  }
  return sessions.find((item) => item.kind === "paper" && item.paperId === paperId);
}

/** 读当前上下文的会话列表；`pick` 为真时接着打开这个上下文该打开的那个（最近用过的）。 */
async function showSessionList(token: number, pick: boolean): Promise<void> {
  try {
    const sessions = await listChatSessions(chat.paperId);
    if (token !== conversationToken) {
      return;
    }
    const visible = sessionsForContext(chat.paperId, sessions);
    chat.sessions = visible;
    if (!pick) {
      return;
    }
    const first = firstSessionForContext(chat.paperId, visible);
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
export async function openConversation(
  paperId: number | null,
  collectionId: number | null = null,
): Promise<void> {
  bound = true;
  const token = ++conversationToken;
  chat.paperId = paperId;
  chat.collectionId = collectionId;
  // 作用域的选择跟着上下文走：阅读态默认文档级（v0.4.7 验收第 2 条）；工作台是软件级。
  chat.scopeChoice = paperId === null ? "software" : "document";
  chat.session = null;
  chat.sessions = [];
  chat.messages = [];
  chat.error = "";
  chat.draft = "";
  chat.images = [];
  chat.degradedNotice = "";
  chat.activeSkillId = null;
  chat.loadingHistory = true;
  syncTurnState();
  await showSessionList(token, true);
}

/** 面板挂载时调用：上下文没变（收起再展开）就沿用现有的，变了才重新绑定。 */
export function bindContext(paperId: number | null, collectionId: number | null = null): void {
  if (!bound || paperId !== chat.paperId) {
    void openConversation(paperId, collectionId);
    return;
  }
  // 文献没换但目录变了（比如移动了文献）：目录级会话的绑定跟着更新。
  chat.collectionId = collectionId;
}

/** 打开某个会话：历史都换成它的（旧会话记录里存的 claude / direct 不影响发送，
 *  一律默认路线：pi，失败走备用通道）。 */
async function showSession(target: ChatSession): Promise<void> {
  const token = ++conversationToken;
  chat.session = target;
  chat.messages = [];
  // 切走之后才失败的那一轮：问题（文字与图片）、原因重新显示。
  const leftover = undelivered.get(target.id);
  undelivered.delete(target.id);
  chat.draft = leftover?.draft ?? "";
  chat.images = leftover?.images ?? [];
  chat.error = leftover?.error ?? "";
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

/**
 * 首页发送（三期 R4/T3）：建一个带作用域的工作台会话、切过去、把提示词发出去。
 * text 为空时只建会话不发送（「丢几篇文献进来」不带话的场景）。
 * 返回新建会话的 id；建不出来（还有一轮在回答 / 接口失败）返回 null 并把原因放进
 * chat.error。
 */
export async function sendFromHome(input: {
  text: string;
  scope: "software" | "directory";
  collectionId?: number;
}): Promise<number | null> {
  if (activeTurn !== null) {
    chat.error = "另一个会话还在回答，结束或停止之后才能发送。";
    return null;
  }
  // 首页会话一律是工作台上下文：阅读器开着的话把面板切回来（阅读器只是被盖住）。
  if (chat.paperId !== null) {
    await openConversation(null);
  }
  const token = conversationToken;
  try {
    const session = await createChatSession({
      kind: "workspace",
      paperId: null,
      scope: input.scope,
      collectionId: input.scope === "directory" ? (input.collectionId ?? null) : null,
    });
    if (token !== conversationToken) {
      return session.id;
    }
    chat.sessions = [session, ...chat.sessions];
    await showSession(session);
    if (input.text.trim() !== "") {
      chat.draft = input.text;
      await send();
    }
    return session.id;
  } catch (error) {
    if (token === conversationToken) {
      chat.error = `发送失败：${describeLlmError(error)}`;
    }
    return null;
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

/**
 * 正在看的这个会话实际生效的权限档（三期 R5-A/A4）：会话里单独选过就用它，没选过跟设置里的
 * 默认档。把关在工具桥（每次工具调用都按会话读档，不靠提示词），这里只是给界面显示与切换用。
 */
export function effectivePermission(): PermissionLevel {
  return chat.session?.permission ?? permissionDefault.level;
}

/**
 * 换正在看的这个会话的权限档（三期 R5-A/A4）。null = 回到跟设置里的默认档。只动这一个会话；
 * 工具桥下一次调用就按新档办。没有会话时什么都不做（发第一条消息或点「新会话」之后才有会话）。
 */
export async function setSessionPermission(level: PermissionLevel | null): Promise<void> {
  const session = chat.session;
  if (session === null) {
    return;
  }
  const token = conversationToken;
  try {
    await setChatSessionPermission(session.id, level);
    // 写库的这一会儿可能切走了会话：只认 id——正在看的还是它才换当前会话，列表里那一份
    // （还在的话）如实记下已经写进库的档。
    //
    // 换成新对象，不就地改一个字段：命令那头可能与这里共用同一个对象（浏览器里的假后端
    // 就是——真 IPC 回的是副本），库写完字段其实已经变了，再赋同一个值界面不会重画。
    const updated: ChatSession = { ...session, permission: level };
    if (chat.session?.id === session.id) {
      chat.session = updated;
    }
    const index = chat.sessions.findIndex((item) => item.id === session.id);
    if (index !== -1) {
      chat.sessions[index] = updated;
    }
  } catch (error) {
    if (token === conversationToken) {
      chat.error = `修改权限档失败：${describeLlmError(error)}`;
    }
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
  const next = firstSessionForContext(chat.paperId, rest);
  if (next === undefined) {
    // 这个上下文里没有该打开的会话了：回到「发第一条消息时再建」；阅读态删掉最后一篇
    // 文献会话后也停在空态，不跳到软件级工作台会话（v0.4.7 验收第 2 条）。
    ++conversationToken;
    chat.session = null;
    chat.messages = [];
    chat.draft = "";
    chat.images = [];
    chat.error = "";
    chat.loadingHistory = false;
    syncTurnState();
    return;
  }
  await showSession(next);
}

/** 只发图片没写字时，新会话的标题。 */
const IMAGE_ONLY_TITLE = "图片提问";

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
async function contextFor(): Promise<{
  pageNumber: number;
  pageText: string;
}> {
  const source = reader;
  if (!source) {
    return { pageNumber: 1, pageText: "" };
  }
  const pageNumber = source.currentPage();
  const pageText = await source.pageText(pageNumber).catch(() => "");
  return { pageNumber, pageText };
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

/** 芯片切换作用域（R4/T4）：影响「下一次新建的会话」；当前会话的作用域不变。 */
export function applyScopeChoice(scope: SessionScope): void {
  // 阅读态没有目录级科研助手（v0.4.7 验收第 3 条）：菜单里没有这一项，误传也不生效。
  if (chat.paperId !== null && scope === "directory") {
    return;
  }
  chat.scopeChoice = scope;
}

/** 面板展开时读内置技能目录；失败就保持空（界面上不显示技能区）。 */
export async function loadResearchSkills(): Promise<void> {
  if (chat.researchSkills.length > 0) {
    return;
  }
  try {
    const skills = await listResearchSkills();
    chat.researchSkills = Array.isArray(skills) ? skills : [];
  } catch {
    chat.researchSkills = [];
  }
}

/** 选定一个技能；再点同一个 = 取消。 */
export function setActiveSkill(skillId: string): void {
  chat.activeSkillId = chat.activeSkillId === skillId ? null : skillId;
}

/** 会话的作用域（老数据没有 scope 字样时按 kind 推）。 */
export function scopeOfSession(session: ChatSession): SessionScope {
  if (session.scope === "directory" || session.scope === "software") {
    return session.scope;
  }
  return session.kind === "paper" ? "document" : "software";
}

/**
 * 发送前把「当前会话的作用域」对齐「芯片选的作用域」：不一致就新建一个对应作用域
 * 的会话并切过去（旧会话原样留在历史里）。没开文献的上下文里一律软件级（目录级
 * 会话由首页流程建）；目录级要绑当前文献所在目录，没有目录可绑就不动。
 */
async function ensureSessionForChoice(): Promise<void> {
  const paperId = chat.paperId;
  const current = chat.session;
  // 没开文献的上下文：正在看目录级会话（首页建的那种）就留在它里面发；否则软件级。
  // 开着文献：只有文档级与软件级两档；目录级（旧选择 / 误传）一律落回文档级。
  const want: SessionScope =
    paperId === null
      ? current !== null && scopeOfSession(current) === "directory"
        ? "directory"
        : "software"
      : chat.scopeChoice === "directory"
        ? "document"
        : chat.scopeChoice;
  if (current !== null) {
    const sameContext = want === "document" ? current.paperId === paperId : true;
    if (scopeOfSession(current) === want && sameContext) {
      return;
    }
  } else if (want === "document" || (want === "software" && paperId === null)) {
    // 没有会话时维持 R1 的约定：第一条消息发出去时再建。
    return;
  }
  let collectionId: number | null = null;
  if (want === "directory") {
    collectionId = chat.collectionId;
    if (collectionId === null) {
      // 当前文献未分组：建不了目录级会话，就发进当前上下文（软件级 / 当前会话）。
      return;
    }
  }
  const kind: SessionKind = want === "document" ? "paper" : "workspace";
  try {
    const session = await createChatSession({
      kind,
      paperId: kind === "paper" ? paperId : null,
      scope: want,
      collectionId,
    });
    chat.sessions = [session, ...chat.sessions];
    await showSession(session);
  } catch (error) {
    chat.error = `新建会话失败：${describeLlmError(error)}`;
  }
}

/**
 * 发送输入框里的内容并流式接收回答。还没有会话时先建一个（开着文献是文献会话，
 * 没开文献是工作台会话）。
 * 失败时这一轮不留在对话里（后端也是回答完成才写库），输入内容放回输入框。
 * 读者停止、中途断流的轮次把已输出的文本留在对话里，但同样不入库。
 */
export async function send(): Promise<void> {
  const text = chat.draft.trim();
  // 输入框里的图片要在切会话之前取好（切会话会清输入框，见下面 ensureSessionForChoice）。
  const images = chat.images.slice();
  // 全应用同一时刻只跑一轮：别的会话在回答时这里发不出去。
  // 只发图片不写字也算一条消息（三期 R5-A/A3）。
  if ((text === "" && images.length === 0) || chat.loadingHistory || activeTurn !== null) {
    return;
  }
  // 芯片选的作用域与当前会话不一致：先切到（或新建）对应作用域的会话。
  await ensureSessionForChoice();
  if (chat.loadingHistory || activeTurn !== null) {
    if (chat.draft === "") {
      chat.draft = text;
    }
    if (chat.images.length === 0) {
      chat.images = images;
    }
    return;
  }
  const token = conversationToken;
  const paperId = chat.paperId;
  const current = chat.session;
  // 这是会话里的第一句话吗（还是默认名的新会话拿它当标题）。
  const firstMessage = chat.messages.length === 0;
  let sessionTitle = current?.title ?? DEFAULT_TITLE;
  chat.error = "";
  chat.draft = "";
  chat.images = [];
  chat.degradedNotice = "";
  // 两条都包成响应式：轮次进行中还要改它们（回答跟着增量长、提问里的图要标「模型没看到」）。
  // 直接改原对象的话界面不会重画——单测读的是对象本身，看不出来；真浏览器里才露馅。
  const user = reactive<ChatMessage>(freshMessage("user", text));
  user.images = images;
  const assistant = reactive<ChatMessage>(freshMessage("assistant"));
  chat.messages.push(user, assistant);
  const turn: ActiveTurn = {
    sessionId: current?.id ?? -1,
    user,
    assistant,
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
      // 读者已经切走：问题（文字与图片）和原因留到切回那个会话时再还给他。
      if (sessionId !== null) {
        undelivered.set(sessionId, {
          draft: text,
          images,
          error: `发送失败：${describeLlmError(error)}`,
        });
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
    if (chat.images.length === 0) {
      chat.images = images;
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
        // 备用通道那一轮会再发一次（后端换成了 direct）：以最后出现的后端为准。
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
          turn.notice = event.reason ?? "科研助手没能回答，这一轮改走备用通道。";
          turn.status = null;
          // 备用通道只发文字：这一条提问里的图片模型没看到。
          markImagesUnseen(turn);
        } else if (event.status === "imagesDropped") {
          // 三期 R5-A/A3：当前模型不支持图片，后端去掉图（只按文字）问的。
          turn.notice = event.reason ?? "当前模型不支持图片，已去掉图片、只按文字重新提问。";
          turn.status = null;
          markImagesUnseen(turn);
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
    const context = await contextFor();
    // 界面状态上报（二期 D4）：工具 get_session_context 读的就是它。失败不挡发送。
    reportUiContext({ paperId, page: context.pageNumber, selection: "" });
    // 这一轮里可能有工具要读者确认：开始留意（E2/E3/E5）。
    schedulePermissionPoll();
    if (sessionId === null) {
      // 还没有会话：第一条消息发出去时才建。
      const kind = sessionKind(paperId);
      const created = await createChatSession({
        kind,
        paperId,
        scope: kind === "paper" ? "document" : "software",
      });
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
    // 只发图片没写字：标题用「图片提问」。
    if (firstMessage && sessionTitle === DEFAULT_TITLE) {
      void tryRename(sessionId, text === "" ? IMAGE_ONLY_TITLE : titleFrom(text));
    }
    const outcome = await agentSend(
      {
        sessionId,
        userContent: text,
        ...context,
        ...(chat.activeSkillId ? { skillId: chat.activeSkillId } : {}),
        // 没有图片时不带这个字段（与三期 R5-A/A3 之前的请求一字不差）。
        ...(images.length > 0 ? { images } : {}),
      },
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
  assistant.streaming = false;
  if (outcome.stop === "aborted") {
    assistant.cut = "stopped";
  } else if (outcome.stop === "interrupted") {
    assistant.cut = "interrupted";
    assistant.cutReason = outcome.error ?? "";
  }
  // 降级到备用通道的那一轮：图片没有发出去（备用通道只发文字）。
  if (outcome.degraded) {
    markImagesUnseen(turn);
  }
  activeTurn = null;
  syncTurnState();
  void refreshBackendStatus();
  // 刚用过的会话排到最前面。
  void showSessionList(conversationToken, false);
}

/** 模型没有看到这一条提问里的图片：界面上照常显示图片，标出「模型没有看到」。 */
function markImagesUnseen(turn: ActiveTurn): void {
  if (turn.user.images.length > 0) {
    turn.user.imagesSeen = false;
  }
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
