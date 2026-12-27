/**
 * 工具的用户确认通道（二期 E2/E3/E5，与 Rust 端 bridge/permissions.rs 对应）：
 * 面板里轮询 `pending_permissions`，弹确认框，用 `answer_permission` 把读者的选择送回去。三期 R5-A/A4 起要不要弹由会话的权限档决定（桥那头判），这里只是通道。
 */

import { invoke } from "@tauri-apps/api/core";

/** 一条等确认的请求（确认框的素材）。 */
export interface PermissionRequest {
  id: number;
  /** ask_user | append_note | import_papers | external_search（三期 R5-A/A4：联网检索的闸） */
  kind: "ask_user" | "append_note" | "import_papers" | "external_search" | string;
  /** 框的标题。 */
  title: string;
  /** 正文（问题 / 内容预览 / 清单）。 */
  body: string;
  /** ask_user 的备选回答；别的 kind 是空表。 */
  options: string[];
  /** 工具的原样参数（排障用）。 */
  args: unknown;
}

/** 还在等确认的请求（新的在前）。不在应用里跑（invoke 不可用）时回空表。 */
export async function pendingPermissions(): Promise<PermissionRequest[]> {
  return invoke<PermissionRequest[]>("pending_permissions");
}

/**
 * 回答一条确认请求。`granted=false` 时 `text` 作为拒绝原因（不给就用默认文案）。
 * 返回 false = 这条已经不在了（回答过 / 超时），调用方把框收掉即可。
 */
export function answerPermission(
  requestId: number,
  granted: boolean,
  text?: string,
): Promise<boolean> {
  return invoke<boolean>("answer_permission", {
    requestId,
    granted,
    text: text ?? null,
  });
}
