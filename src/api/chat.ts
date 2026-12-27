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

/** 会话的作用域（三期 R4/T2 起）：老会话由迁移 0013 回填。 */
export type SessionScope = "document" | "directory" | "software";

/**
 * 会话的权限档（三期 R5-A/A4，owner 验收意见 18），从严到宽：请求批准 / 接受编辑 /
 * 替我批准 / 完全访问。写法与 Rust 端 `PermissionLevel::as_str` 一致；工具桥按它决定写工具与
 * 联网检索执行前要不要先问读者。名字、图标与说明见 `src/ai/permissionLevels.ts`。
 */
export type PermissionLevel = "ask" | "accept_edits" | "approve_for_me" | "full_access";

/**
 * 会话记录里存的历史「回答方式」。R2/T1 起界面上没有后端切换，新会话都是 auto
 *（pi，失败自动走备用通道）；`claude` / `direct` 只会出现在旧会话的记录里，
 * 打开旧会话照常显示、发送按默认路线走。
 */
export type SessionBackend = "auto" | "pi" | "claude" | "direct";

/** 一个会话（与 Rust 端 ChatSessionRecord 对应）。 */
export interface ChatSession {
  id: number;
  /** 文献会话绑定的文献；工作台会话为 null */
  paperId: number | null;
  kind: SessionKind;
  title: string;
  /** 历史记录（R2/T1 起不再随界面切换，只反映旧数据）。 */
  backend: SessionBackend;
  /** 外接 agent 时代的会话号（claude 的 --resume）；没有是空串，R2 起不再写入。 */
  agentSessionId: string;
  /** 作用域：document=本文件 / directory=本目录 / software=全部文献 */
  scope: SessionScope;
  /** 目录级会话绑定的目录；其余为 null */
  collectionId: number | null;
  /**
   * 这个会话单独选过的权限档（三期 R5-A/A4）；null 或没有这个字段 = 没选过，跟设置里的
   * 默认档（老数据与假后端的样本可以没有这个字段）。
   */
  permission?: PermissionLevel | null;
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
  /**
   * 这条提问附的图片（三期 R5-A/A3 起写入）：JSON 数组文本 {mimeType, data}
   * （data 是不带前缀的 base64）；没有图片、老消息与假后端的样本是空串或没有这个字段。
   */
  images?: string;
  /**
   * 模型有没有看到这条消息里的图片。false = 当前模型或通道不支持图片，图片没有随请求发出
   * （界面照常显示图片并标出来）。没有图片的消息与老数据按 true 处理。
   */
  imagesSeen?: boolean;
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

/** 新建会话。kind 是 "paper"（要给 paperId）或 "workspace"（paperId 为 null）。
 *  workspace 会话可带 scope（software 默认 / directory 要给 collectionId）。 */
export function createChatSession(input: {
  kind: SessionKind;
  paperId: number | null;
  title?: string;
  scope?: SessionScope;
  collectionId?: number | null;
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

/**
 * 改一个会话的权限档（三期 R5-A/A4）；null = 回到跟设置里的默认档。工具桥每次工具调用都按
 * 会话读这一栏，改完对下一次调用就生效。不动会话的 updated_at（不打乱会话列表的次序）。
 */
export function setChatSessionPermission(
  sessionId: number,
  permission: PermissionLevel | null,
): Promise<void> {
  return invoke("set_chat_session_permission", { sessionId, permission });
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
