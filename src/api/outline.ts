/**
 * 书签（PDF 目录项）的中文译名兜底（五期 P5B2/D2）：对 Tauri 命令的薄封装（便于测试 mock）。
 *
 * 零成本的那一半在前端（reader/outlineZh.ts 的 matchTitleZh）；配不上的书签标题交给这里：
 * 后端先查 outline_zh 缓存，没有的整篇一次批量调用译出来再存。
 */

import { invoke } from "@tauri-apps/api/core";

/**
 * 一批书签标题的中文名。返回「标题 → 中文名」，键是传进去的标题原样（拿同一个字符串来查）；
 * 没有译名的标题不在表里。没有启用中的模型配置、或调用失败时 reject——调用方只显示英文。
 */
export function translateOutlineTitles(titles: string[]): Promise<Record<string, string>> {
  return invoke<Record<string, string>>("translate_outline_titles", { titles });
}
