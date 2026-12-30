/**
 * Agent 后端（二期 B7/C1；三期 R2/T1 起只剩科研助手一条路）：对 `agent_send` /
 * `agent_cancel` / `agent_backend_status` 的薄封装。
 *
 * 界面只认这一种事件流（`AgentEvent`，与 Rust 端 `agent/backend.rs` 对应）：科研助手
 * （内置 pi）与它的备用通道（直连代码路径，界面上不出现「直连」概念）都归一化到它。
 * 流式增量经 Tauri Channel（参数名 `onEvent`）推过来；命令的返回值是这一轮的权威结果，
 * 流结束后以它为准。会话与历史的管理见 `./chat.ts`。
 */

import { Channel, invoke } from "@tauri-apps/api/core";

/** 回答用的是哪个后端。`claude` 只会出现在历史消息里（二期 C5 的外接后端，R2/T1 退役）。 */
export type AgentBackend = "pi" | "claude" | "direct";

/** 轮次状态：拉起进程 / 进程就绪 / 开始出正文 / 压缩中 / 已请求停止 / 这一轮降级直连 /
 *  这一轮的图片没发给模型（三期 R5-A/A3：当前模型不支持图片）。 */
export type AgentStatusName =
  "starting" | "ready" | "answering" | "compacting" | "stopping" | "degraded" | "imagesDropped";

/**
 * 一张随提问发的图片（三期 R5-A/A3，与 Rust 端 ChatImage 对应）：`data` 是不带前缀的 base64，
 * `mimeType` 是 PNG / JPEG / WebP / GIF 之一。前端已经缩好图（见 `../ai/imageInput.ts`）。
 */
export interface ChatImage {
  mimeType: string;
  data: string;
}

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
  /** 科研助手没能回答、这一轮改走了备用通道（界面上标「备用通道」）。 */
  degraded: boolean;
  usage: { input: number; output: number } | null;
  /** 中途断流时的原因。 */
  error: string | null;
}

/** 后端状态（与 Rust 端 AgentStatus 对应）：科研助手（pi sidecar）的。 */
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

/** 发一轮要给的输入（与 Rust 端 run_agent_send 的参数对应）。R2/T1 起没有后端可选，
 *  不再带 backend 字段（后端一律 pi，失败自动走备用通道）。 */
export interface AgentSendInput {
  /** 发到哪个会话；文献上下文（元数据、历史、压缩状态）后端按它自己取 */
  sessionId: number;
  userContent: string;
  /** 读者当前所在页 */
  pageNumber: number;
  /** 当前页的文本（上下文） */
  pageText: string;
  /** 面板选定并随这一轮发送的科研技能（None/undefined = 不强制启用）。 */
  skillId?: string;
  /** 这条提问附的图片（三期 R5-A/A3）；没有就不带。只发图片不写字也可以。 */
  images?: ChatImage[];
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

/**
 * 读一张拖进输入框的图片文件（三期 R5-A/A3）：Tauri 的拖放只给路径，文件内容由后端读成
 * base64（只认 PNG / JPEG / WebP / GIF），失败时错误文案直接给读者看。
 */
export function readImageFile(path: string): Promise<ChatImage> {
  return invoke<ChatImage>("read_image_file", { path });
}

/** 停止当前轮（不杀 pi 的常驻进程，已输出文本保留）。有轮在跑返回 true。 */
export function agentCancel(): Promise<boolean> {
  return invoke<boolean>("agent_cancel");
}

/** 后端状态：科研助手（pi sidecar）。 */
export function agentBackendStatus(): Promise<AgentBackendStatus> {
  return invoke<AgentBackendStatus>("agent_backend_status");
}

/** 内置科研技能（资源随应用分发）。 */
export interface ResearchSkill {
  id: string;
  name: string;
  description: string;
  entry: string;
}

export function listResearchSkills(): Promise<ResearchSkill[]> {
  return invoke<ResearchSkill[]>("list_research_skills");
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
