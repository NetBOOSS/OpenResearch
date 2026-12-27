/**
 * 输入框的按键行为（三期 R5-A/A1）：读设置里的 `enterToSend`（Lane-C 的设置页提供 UI）。
 * true（缺省）= 回车发送、Shift+回车换行；false 反过来（回车换行、Shift+回车发送）。
 * 聊天视图与右栏 AI 面板的输入框都从这里读，同一个应用里只有一种行为。
 *
 * 不在应用里跑（vitest / 纯浏览器）时 invoke 会失败：保持缺省 true。
 */

import { ref } from "vue";
import { getSetting } from "../api/settings";

export const ENTER_TO_SEND_KEY = "enterToSend";

/** 回车是不是「发送」。设置页改了以后由 App 重新读一遍（settingsVersion）。 */
export const enterToSend = ref(true);

export async function refreshEnterToSend(): Promise<void> {
  try {
    enterToSend.value = (await getSetting(ENTER_TO_SEND_KEY)) !== "false";
  } catch {
    enterToSend.value = true;
  }
}

/** 按键提示文案（占位符用）：两档都说清楚，别让读者猜。 */
export function keyHint(): string {
  return enterToSend.value ? "Enter 发送，Shift+Enter 换行" : "Enter 换行，Shift+Enter 发送";
}

/** 这一下按键是不是「发送」。输入法组字中的回车是「上屏」，永远不算。 */
export function isSendKey(event: KeyboardEvent): boolean {
  if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) {
    return false;
  }
  return event.shiftKey !== enterToSend.value;
}
