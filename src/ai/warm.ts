/**
 * 本地模型的预热与保温（T6.1 的出字延迟）。
 *
 * 本地推理服务闲置一段时间（默认 10 分钟）会把模型从显存里卸掉，下一个请求得先把它唤醒，
 * 实测要多等 3 s 以上；模型在的时候零点几秒就出字。所以：
 * - 应用一启动就发一个只出 1 个 token 的请求，把模型焐热——赶在人打开文献、划选文字之前；
 * - 之后只要窗口在前台，每隔几分钟再发一个，模型就一直留着；
 * - 窗口切到后台就停，显存交给服务按它自己的闲置策略回收；切回来时立刻再热一次。
 *
 * 后端只对本地服务发请求，云端配置下这是空操作（不花钱）。
 * 预热失败（服务没开、网络断了）一律忽略：它只是锦上添花，不该影响任何功能。
 */

import { getCurrentWindow } from "@tauri-apps/api/window";
import { warmModel } from "../api/chat";

/** 保温间隔：必须短于本地服务的闲置回收时间（默认 10 分钟）。 */
export const KEEP_WARM_INTERVAL_MS = 5 * 60 * 1000;

/** 两次预热至少隔这么久：焦点来回切，不至于连发。 */
export const MIN_PING_GAP_MS = 60 * 1000;

/** 开始预热与保温；返回停止函数（应用卸载时调用）。 */
export function startModelWarmUp(): () => void {
  let timer: number | undefined;
  let unlisten: (() => void) | undefined;
  let stopped = false;
  let lastPing = Number.NEGATIVE_INFINITY;

  /** 发一次预热请求；刚发过就跳过。结果不等、失败不管。 */
  const ping = () => {
    const now = Date.now();
    if (now - lastPing < MIN_PING_GAP_MS) {
      return;
    }
    lastPing = now;
    void warmModel().catch(() => undefined);
  };
  const pause = () => {
    if (timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
  };
  const resume = () => {
    if (timer === undefined) {
      timer = window.setInterval(ping, KEEP_WARM_INTERVAL_MS);
    }
  };

  ping();
  resume();
  try {
    void getCurrentWindow()
      .onFocusChanged(({ payload: focused }) => {
        if (stopped) {
          return;
        }
        if (focused) {
          // 回到前台：离开久了模型可能已被回收，立刻热一次，再续上保温。
          ping();
          resume();
        } else {
          // 切到后台就停：读者没在看，不替他占着显存。
          pause();
        }
      })
      .then((stopListening) => {
        // 订阅是异步的：停止可能先到，那就等订阅到手立刻退订。
        if (stopped) {
          stopListening();
        } else {
          unlisten = stopListening;
        }
      })
      .catch(() => undefined);
  } catch {
    // 没有 Tauri 环境（浏览器里开发、跑测试）：拿不到焦点事件，只按固定间隔保温。
  }

  return () => {
    stopped = true;
    pause();
    unlisten?.();
  };
}
