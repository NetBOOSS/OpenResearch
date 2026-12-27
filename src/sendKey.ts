/**
 * 发送键行为偏好（R5/C4，owner 意见 1a）：聊天输入框里哪个键发送、哪个键换行。
 *
 * 两档：
 * - enter（默认）：回车发送，Shift+回车换行；
 * - shift-enter：Shift+回车发送，回车换行。
 *
 * 权威值在设置表（settings 表 send_key 键）；读不到库（纯浏览器 / 测试）用默认档。
 * 聊天面板（Lane-A）读这里的 sendKey.mode；设置页三选一写它。key 名与取值就是给
 * Lane-A 的接口：get_setting("send_key") → "enter" | "shift-enter"。
 */

import { reactive } from "vue";
import { getSetting, setSetting } from "./api/settings";

export type SendKeyMode = "enter" | "shift-enter";

/** 设置表里的键名（Lane-A 接的就是它）。 */
export const SEND_KEY_SETTING = "send_key";

export const sendKey = reactive({
  mode: "enter" as SendKeyMode,
  /** 已经用设置表的权威值校正过。 */
  synced: false,
});

function normalize(raw: string | null): SendKeyMode {
  return raw === "shift-enter" ? "shift-enter" : "enter";
}

/** 启动时调用一次：读设置表校正；读不到（不在应用里跑）就保持默认档。 */
export async function initSendKey(): Promise<void> {
  let stored: string | null = null;
  try {
    stored = await getSetting(SEND_KEY_SETTING);
  } catch {
    sendKey.synced = true;
    return;
  }
  sendKey.mode = normalize(stored);
  sendKey.synced = true;
}

/** 设置页三选一写这里。 */
export async function setSendKeyMode(mode: SendKeyMode): Promise<void> {
  sendKey.mode = mode;
  try {
    await setSetting(SEND_KEY_SETTING, mode);
  } catch {
    // 不在应用里跑：只影响持久化，不影响本次会话。
  }
}

/** 两档的显示文案（设置页选项行用）。 */
export function sendKeyLabel(mode: SendKeyMode): string {
  return mode === "enter" ? "回车发送（Shift+回车换行）" : "Shift+回车发送（回车换行）";
}
