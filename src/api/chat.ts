/**
 * AI 对话与划选翻译（T6.1 / T6.3）：对 Tauri 命令的薄封装（便于测试 mock）。
 *
 * 流式增量经 Tauri Channel（参数名 onEvent）从 Rust 端推过来；这里是把 Channel
 * 变成回调的地方。命令的返回值是完整结果，流结束后以它为准。
 */

import { Channel, invoke } from "@tauri-apps/api/core";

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
  paperId: number;
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  reasoning: string;
  createdAt: string;
}

/** 流式过程中的回调 */
export interface StreamHandlers {
  /** 正文增量 */
  onDelta: (content: string) => void;
  /** 思考过程增量 */
  onReasoning: (content: string) => void;
}

/** 发送一条消息所需的输入 */
export interface ChatInput {
  paperId: number;
  userContent: string;
  /** 读者当前所在页 */
  pageNumber: number;
  /** 当前页的文本（上下文） */
  pageText: string;
  /** 点了「补充全文」时的全文文本；平时为 null */
  fullText: string | null;
  /** 开着「快速回答」时为 true：这次请求让模型不先思考、直接回答（T7.3） */
  quickAnswer: boolean;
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

/** 历史消息（按时间升序；还没有对话时为空数组） */
export function listChatMessages(paperId: number): Promise<ChatMessageRecord[]> {
  return invoke<ChatMessageRecord[]>("list_chat_messages", { paperId });
}

/** 清空某篇文献的会话 */
export function clearChat(paperId: number): Promise<void> {
  return invoke("clear_chat", { paperId });
}

/** 发送一条消息并流式接收回答；完成后 resolve 完整结果 */
export function streamChat(input: ChatInput, handlers: StreamHandlers): Promise<ChatOutcome> {
  return invoke<ChatOutcome>("send_chat_message", { ...input, onEvent: eventChannel(handlers) });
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
