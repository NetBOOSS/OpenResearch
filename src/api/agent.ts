/**
 * Agent 后端（二期 B7，C1 起按会话发送，C5 加可选外接的 Claude CLI）：对 `agent_send` /
 * `agent_cancel` / `agent_backend_status` / `claude_cli_redetect` 的薄封装。
 *
 * 界面只认这一种事件流（`AgentEvent`，与 Rust 端 `agent/backend.rs` 对应）：科研助手（内置 pi）、
 * Claude CLI 和直连模型都归一化到它。流式增量经 Tauri Channel（参数名 `onEvent`）推过来；
 * 命令的返回值是这一轮的权威结果，流结束后以它为准。会话与历史的管理见 `./chat.ts`。
 */

import { Channel, invoke } from "@tauri-apps/api/core";
import type { SessionBackend } from "./chat";

/** 回答用的是哪个后端。 */
export type AgentBackend = "pi" | "claude" | "direct";

/** 轮次状态：拉起进程 / 进程就绪 / 开始出正文 / 压缩中 / 已请求停止 / 这一轮降级直连。 */
export type AgentStatusName =
  "starting" | "ready" | "answering" | "compacting" | "stopping" | "degraded";

export type AgentEvent =
  | { type: "started"; backend: AgentBackend; sessionRef: string; model: string }
  | { type: "status"; status: AgentStatusName; reason?: string }
  | { type: "textDelta"; content: string }
  | { type: "reasoningDelta"; content: string }
  | {
      type: "toolCall";
      id: string;
      name: string;
      summary: string;
      /** 工具的参数（E1/E2：open_paper 的跳转由前端拿它执行）。 */
      args?: Record<string, unknown>;
    }
  | {
      type: "toolResult";
      id: string;
      name: string;
      ok: boolean;
      /** 结果的首行：卡片的标题 */
      brief: string;
      /** 结果开头的一段（最多 600 字）：卡片展开后看的摘要；没有是空串 */
      detail: string;
    }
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
  /** Agent（科研助手 / Claude）没能回答、这一轮改走了直连。 */
  degraded: boolean;
  usage: { input: number; output: number } | null;
  /** 中途断流时的原因。 */
  error: string | null;
  /** Claude 轮读到的会话号（下次续接用）；别的后端没有这个字段。 */
  agentSessionId?: string;
}

/** 发送时选的后端（与会话上保存的回答方式是同一组取值）。 */
export type AgentChoice = SessionBackend;

/** 可选外接的 Claude CLI 的状态（与 Rust 端 ClaudeStatus 对应，二期 C5）。 */
export interface ClaudeCliStatus {
  /** missing（没找到 CLI）| stopped（找到了，没有常驻进程）| starting（正在起）| ready（常驻进程就绪） */
  state: ClaudeCliState;
  /** 生效的路径；没找到是空串。 */
  path: string;
  /** setting（设置页手填）| fixed（固定目录）| nvm | shell（登录 shell 探测，已缓存）；没找到是空串 */
  source: ClaudeCliSource | "";
  /** 版本（`claude --version` 的输出）；还没读到是 null。 */
  version: string | null;
  /** 常驻进程号；没有常驻进程是 null。 */
  pid: number | null;
  /** 没找到时的原因 / 建议；手填路径不可用时的说明。 */
  detail: string | null;
}

export type ClaudeCliState = "missing" | "stopped" | "starting" | "ready";
export type ClaudeCliSource = "setting" | "fixed" | "nvm" | "shell";

/** 后端状态（与 Rust 端 AgentStatus 对应）：科研助手（sidecar）的，加上可选外接的 Claude CLI 的。 */
export interface AgentBackendStatus {
  /** ready | starting | restarting | degraded | missing | stopped */
  state: AgentBackendState;
  failures: number;
  pid: number | null;
  /** sidecar 日志文件（排障入口）。 */
  logPath: string;
  claude: ClaudeCliStatus;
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

/** 停止当前轮（不杀 pi 的常驻进程，已输出文本保留）。有轮在跑返回 true。 */
export function agentCancel(): Promise<boolean> {
  return invoke<boolean>("agent_cancel");
}

/** 后端状态：科研助手（sidecar）与可选外接的 Claude CLI。 */
export function agentBackendStatus(): Promise<AgentBackendStatus> {
  return invoke<AgentBackendStatus>("agent_backend_status");
}

/** 设置项：设置页手填的 Claude CLI 路径（发现顺序第 1 步；空串 = 不手填）。 */
const SETTING_CLI_PATH = "claude_cli_path";

/** 设置页手填的 Claude CLI 路径；没填过是空串。 */
export async function getClaudeCliPath(): Promise<string> {
  return (await invoke<string | null>("get_setting", { key: SETTING_CLI_PATH })) ?? "";
}

/** 保存手填的路径（空串 = 不手填，按发现顺序自动找）。 */
export function setClaudeCliPath(path: string): Promise<void> {
  return invoke("set_setting", { key: SETTING_CLI_PATH, value: path });
}

/** 重新探测 Claude CLI：按发现顺序从头找，固定目录都没有时用登录 shell 探测一次并缓存。 */
export function claudeCliRedetect(): Promise<ClaudeCliStatus> {
  return invoke<ClaudeCliStatus>("claude_cli_redetect");
}

/** 界面当前的状态快照（与 Rust 端 bridge::UiSnapshot 对应，二期 D4）。 */
export interface UiContextSnapshot {
  paperId: number | null;
  page: number;
  selection: string;
  updatedUnix: number;
}

/**
 * 上报界面当前状态（打开的文献 / 页码 / 划选）：`get_session_context` 工具的数据源。
 * 发送与划选预填时上报即可——工具只在对话进行中被问到，取最近一次上报就够新。
 */
export function updateUiContext(input: {
  paperId: number | null;
  page: number;
  selection?: string;
}): Promise<UiContextSnapshot> {
  return invoke<UiContextSnapshot>("update_ui_context", {
    paperId: input.paperId,
    page: input.page,
    selection: input.selection ?? "",
  });
}
