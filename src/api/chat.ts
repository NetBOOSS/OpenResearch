/**
 * AI 对话与划选翻译（T6.1 / T6.3，二期 C1 起由会话表驱动）：对 Tauri 命令的薄封装（便于测试 mock）。
 *
 * 会话分两种：文献会话（绑定一篇文献）和工作台会话（不绑定文献）；消息挂在会话上。
 * 发送走 Agent 后端（`./agent.ts`），这里只有会话与历史的管理、划选翻译。
 *
 * 流式增量经 Tauri Channel（参数名 onEvent）从 Rust 端推过来；这里是把 Channel
 * 变成回调的地方。命令的返回值是完整结果，流结束后以它为准。
 */

import { Channel, invoke } from "@tauri-apps/api/core";
import type { AgentBackend } from "./agent";

/** 会话类型：paper = 文献会话（绑定一篇文献）；workspace = 工作台会话（不绑定文献）。 */
export type SessionKind = "paper" | "workspace";

/**
 * 会话用哪个后端回答：auto = 科研助手（内置 pi，失败该轮降级直连）；claude = 可选外接的
 * Claude CLI（同样失败降级直连）；direct = 直连模型。
 */
export type SessionBackend = "auto" | "pi" | "claude" | "direct";

/** 一个会话（与 Rust 端 ChatSessionRecord 对应）。 */
export interface ChatSession {
  id: number;
  /** 文献会话绑定的文献；工作台会话为 null */
  paperId: number | null;
  kind: SessionKind;
  title: string;
  /** 回答方式随会话保存：切回这个会话时恢复成上次选的 */
  backend: SessionBackend;
  /** 外接 agent 的会话号；没用过是空串 */
  agentSessionId: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * 流式事件（与 Rust 端 StreamEvent 对应）：
 * `{"type":"delta","content":"…"}`、`{"type":"reasoning","content":"…"}`、`{"type":"done",…}`。
 * 正文与思考过程是两种事件，从源头就分开。
 */
export type StreamEvent =
  | { type: "delta"; content: string }
  | { type: "reasoning"; content: string }
  | { type: "done"; finishReason: string | null };

/** 一次调用的完整结果（与 Rust 端 ChatOutcome 对应） */
export interface ChatOutcome {
  content: string;
  /** 思考过程；模型不输出时为空串。不进对话正文。 */
  reasoning: string;
  finishReason: string | null;
}

/** 历史消息（与 Rust 端 ChatMessageRecord 对应） */
export interface ChatMessageRecord {
  id: number;
  /** 所属会话 */
  sessionId: number;
  /** 冗余的展示字段（工作台会话为 null）；归属以 sessionId 为准 */
  paperId: number | null;
  role: "user" | "assistant";
  content: string;
  reasoning: string;
  /**
   * 工具调用记录（二期 D 起写入）：JSON 数组文本 {name, summary, ok, brief, detail}
   * （brief 是结果首行，detail 是结果开头的一段）；没有是空串
   */
  toolCalls: string;
  /** 这条回答用的后端（二期 E8 起写入）；提问与老消息是 null。 */
  backend?: AgentBackend | null;
  /** 这条回答用的模型名（二期 E8 起写入）；老消息是 null。 */
  model?: string | null;
  createdAt: string;
}

/** 流式过程中的回调 */
export interface StreamHandlers {
  /** 正文增量 */
  onDelta: (content: string) => void;
  /** 思考过程增量 */
  onReasoning: (content: string) => void;
}

/**
 * 会话列表（最近用过的排在前面）。给了文献：这篇文献的会话 + 工作台会话；
 * 没给（null）：只有工作台会话。
 */
export function listChatSessions(paperId: number | null): Promise<ChatSession[]> {
  return invoke<ChatSession[]>("list_chat_sessions", { paperId });
}

/** 新建会话。kind 是 "paper"（要给 paperId）或 "workspace"（paperId 为 null）。 */
export function createChatSession(input: {
  kind: SessionKind;
  paperId: number | null;
  title?: string;
  backend?: SessionBackend;
}): Promise<ChatSession> {
  return invoke<ChatSession>("create_chat_session", { ...input });
}

/** 重命名会话 */
export function renameChatSession(sessionId: number, title: string): Promise<void> {
  return invoke("rename_chat_session", { sessionId, title });
}

/** 删除会话（连同消息） */
export function deleteChatSession(sessionId: number): Promise<void> {
  return invoke("delete_chat_session", { sessionId });
}

/** 保存会话的回答方式 */
export function setChatSessionBackend(sessionId: number, backend: SessionBackend): Promise<void> {
  return invoke("set_chat_session_backend", { sessionId, backend });
}

/** 某个会话的历史消息（按时间升序；还没有对话时为空数组） */
export function listChatMessages(sessionId: number): Promise<ChatMessageRecord[]> {
  return invoke<ChatMessageRecord[]>("list_chat_messages", { sessionId });
}

/** 清空某个会话的消息 */
export function clearChat(sessionId: number): Promise<void> {
  return invoke("clear_chat", { sessionId });
}

/** 建一个把消息转给回调的 Channel */
function eventChannel(handlers: StreamHandlers): Channel<StreamEvent> {
  const onEvent = new Channel<StreamEvent>();
  onEvent.onmessage = (event) => {
    if (event.type === "delta") {
      handlers.onDelta(event.content);
    } else if (event.type === "reasoning") {
      handlers.onReasoning(event.content);
    }
  };
  return onEvent;
}

/** 划选翻译：流式返回译文，不写会话 */
export function streamTranslation(text: string, handlers: StreamHandlers): Promise<ChatOutcome> {
  return invoke<ChatOutcome>("translate_selection", { text, onEvent: eventChannel(handlers) });
}

/**
 * 预热本地模型服务（T6.1）：发一个只出 1 个 token 的请求，把闲置时被卸掉的模型唤醒。
 * 本地服务唤醒后零点几秒就出字，冷启动要多等 3 秒以上。只有 Splash 配置会发，云端配置什么都不发。
 */
export function warmModel(): Promise<void> {
  return invoke("warm_model");
}
