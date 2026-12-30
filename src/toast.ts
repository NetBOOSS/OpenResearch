/**
 * 轻量 toast（v0.4.6 #5）：原位重命名的校验失败、接口失败都用它——不新增错误行，
 * 一句话浮在窗口底部，几秒后自己走。同一时刻可以有多条，按先后排。
 */
import { reactive } from "vue";

export type ToastKind = "info" | "error";

export interface ToastItem {
  id: number;
  message: string;
  kind: ToastKind;
}

export const toasts = reactive<{ items: ToastItem[] }>({ items: [] });

let nextId = 1;

/** 弹一条；kind 默认 error（重命名失败都是错误）。 */
export function showToast(message: string, kind: ToastKind = "error"): number {
  const id = nextId++;
  toasts.items.push({ id, message, kind });
  // 自动消失：失败提示留着也没法点，几秒后自己走。
  window.setTimeout(() => dismissToast(id), 2800);
  return id;
}

export function dismissToast(id: number): void {
  const index = toasts.items.findIndex((item) => item.id === id);
  if (index >= 0) {
    toasts.items.splice(index, 1);
  }
}

/** 测试与重置用：清掉全部。 */
export function clearToasts(): void {
  toasts.items.splice(0, toasts.items.length);
}
