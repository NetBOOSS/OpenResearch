/**
 * 键值设置的薄封装（三期 R4/T1 起主题入库用；此前只有翻译并发等 Rust 内部使用）。
 * 不在应用里跑（vitest / 纯浏览器）时 invoke 会失败，调用方自行兜底。
 */

import { invoke } from "@tauri-apps/api/core";

export function getSetting(key: string): Promise<string | null> {
  return invoke<string | null>("get_setting", { key });
}

export function setSetting(key: string, value: string): Promise<void> {
  return invoke("set_setting", { key, value });
}
