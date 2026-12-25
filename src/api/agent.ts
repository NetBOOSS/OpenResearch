/**
 * Agent 后端（二期 B7，C1 起按会话发送）：对 `agent_send` / `agent_cancel` / `agent_backend_status` 的薄封装。
 *
 * 界面只认这一种事件流（`AgentEvent`，与 Rust 端 `agent/backend.rs` 对应）：科研助手（内置 pi）
 * 和直连模型都归一化到它。流式增量经 Tauri Channel（参数名 `onEvent`）推过来；命令的返回值是
 * 这一轮的权威结果，流结束后以它为准。会话与历史的管理见 `./chat.ts`。
 */

import { Channel, invoke } from "@tauri-apps/api/core";
import type { SessionBackend } from "./chat";

/** 回答用的是哪个后端。 */
export type AgentBackend = "pi" | "direct";

/** 轮次状态：拉起进程 / 进程就绪 / 开始出正文 / 压缩中 / 已请求停止 / 这一轮降级直连。 */
export type AgentStatusName =
  "starting" | "ready" | "answering" | "compacting" | "stopping" | "degraded";

export type AgentEvent =
  | { type: "started"; backend: AgentBackend; sessionRef: string; model: string }
  | { type: "status"; status: AgentStatusName; reason?: string }
  | { type: "textDelta"; content: string }
  | { type: "reasoningDelta"; content: string }
  | { type: "usage"; input: number; output: number }
  | { type: "model"; name: string }
  | { type: "done"; stop: "stop" | "aborted" }
  | { type: "failed"; kind: string; message: string };

/** 一轮怎么结束的：正常 / 用户停止 / 中途断流（已输出文本保留）。出错时命令直接 reject。 */
export type AgentStop = "stop" | "aborted" | "interrupted" | "error";

/** 一轮的权威结果（与 Rust 端 TurnOutcome 对应）。 */
export interface TurnOutcome {
  stop: AgentStop;
  content: string;
  reasoning: string;
  /** 从后端事件里读到的模型名。 */
  model: string;
  backend: AgentBackend;
  /** 科研助手没能回答、这一轮改走了直连。 */
  degraded: boolean;
  usage: { input: number; output: number } | null;
  /** 中途断流时的原因。 */
  error: string | null;
}

/** 发送时选的后端（与会话上保存的回答方式是同一组取值）。 */
export type AgentChoice = SessionBackend;

/** 科研助手（sidecar）的状态（与 Rust 端 AgentStatus 对应）。 */
export interface AgentBackendStatus {
  /** ready | starting | restarting | degraded | missing | stopped */
  state: AgentBackendState;
  failures: number;
  pid: number | null;
  /** sidecar 日志文件（排障入口）。 */
  logPath: string;
}

export type AgentBackendState =
  "ready" | "starting" | "restarting" | "degraded" | "missing" | "stopped";

/** 发一轮要给的输入（与 Rust 端 run_agent_send 的参数对应）。 */
export interface AgentSendInput {
  /** 发到哪个会话；文献上下文（元数据、历史、压缩状态）后端按它自己取 */
  sessionId: number;
  userContent: string;
  /** 读者当前所在页 */
  pageNumber: number;
  /** 当前页的文本（上下文） */
  pageText: string;
  /** 点了「补充全文」时的全文文本；平时为 null */
  fullText: string | null;
  /** 开着「快速回答」时为 true：这次请求让模型不先思考、直接回答（T7.3） */
  quickAnswer: boolean;
  backend: AgentChoice;
}

/** 发一轮并流式接收事件；完成后 resolve 这一轮的权威结果 */
export function agentSend(
  input: AgentSendInput,
  onEvent: (event: AgentEvent) => void,
): Promise<TurnOutcome> {
  const channel = new Channel<AgentEvent>();
  channel.onmessage = onEvent;
  return invoke<TurnOutcome>("agent_send", { ...input, onEvent: channel });
}

/** 停止当前轮（不杀常驻进程，已输出文本保留）。有轮在跑返回 true。 */
export function agentCancel(): Promise<boolean> {
  return invoke<boolean>("agent_cancel");
}

/** 科研助手的状态。 */
export function agentBackendStatus(): Promise<AgentBackendStatus> {
  return invoke<AgentBackendStatus>("agent_backend_status");
}
