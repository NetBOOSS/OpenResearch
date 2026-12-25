/**
 * AI 功能的跨组件状态（T6.1–T6.3）：右栏对话、划选翻译浮层，以及阅读器登记进来的
 * 「当前页 / 取文本」能力。
 *
 * PdfReader 和 AiPanel 是布局上的兄弟组件，互相拿不到引用，经由这里通信：
 * 阅读器挂载时登记取文本的能力；划选动作从这里预填输入框或打开翻译浮层。
 */
import { reactive, ref } from "vue";
import {
  type ChatMessageRecord,
  clearChat,
  listChatMessages,
  streamChat,
  streamTranslation,
} from "../api/chat";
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
    id: record.id,
    role: record.role,
    content: record.content,
    reasoning: record.reasoning,
    streaming: false,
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

/**
 * 发送输入框里的内容并流式接收回答。
 * 失败时这一轮不留在对话里（后端也是回答完成才写库），输入内容放回输入框。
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
  chat.sending = true;
  chat.error = "";
  chat.draft = "";
  chat.attachFullText = false;
  chat.quickAnswerIgnored = false;
  const assistant = reactive<ChatMessage>({
    id: null,
    role: "assistant",
    content: "",
    reasoning: "",
    streaming: true,
  });
  chat.messages.push(
    { id: null, role: "user", content: text, reasoning: "", streaming: false },
    assistant,
  );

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
  };

  try {
    const context = await contextFor(attachFullText);
    const outcome = await streamChat(
      { paperId, userContent: text, quickAnswer, ...context },
      {
        onDelta: (delta) => {
          if (token === conversationToken) {
            pending.content += delta;
            scheduleFlush();
          }
        },
        onReasoning: (delta) => {
          if (token === conversationToken) {
            pending.reasoning += delta;
            scheduleFlush();
          }
        },
      },
    );
    if (token !== conversationToken) {
      return;
    }
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
    }
    applyPending();
    assistant.content = outcome.content;
    assistant.reasoning = outcome.reasoning;
    assistant.streaming = false;
    chat.sending = false;
    // 开着快速回答却还是等到了思考过程：这家模型服务没理会关思考的请求。
    chat.quickAnswerIgnored = quickAnswer && outcome.reasoning.trim() !== "";
  } catch (error) {
    fail(error);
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
