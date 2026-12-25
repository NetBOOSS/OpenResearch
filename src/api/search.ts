/**
 * 全文检索前端 API（二期前置改造 D2 的数据层封装）。
 *
 * 中英文关键词都能查（中文按逐字 bigram 预分词，见 Rust 端 search.rs）；
 * 命中覆盖标题 / 作者 / 期刊 / 备注 / 笔记文本。一期界面的筛选仍是前端过滤，
 * 不走这里——阶段 D 接线时才换成 FTS。
 */

import { invoke } from "@tauri-apps/api/core";

/** 一条命中（与 Rust 端 SearchHit 对应，字段 camelCase） */
export interface SearchHit {
  paperId: number;
  /** 命中文献当时的标题（出处的一部分；笔记命中时也带上） */
  title: string;
  /** 命中字段：title / authors / journal / remarks / note */
  field: "title" | "authors" | "journal" | "remarks" | "note";
  /** 命中片段，「」包着匹配词（高亮标记，阶段 D 直接用） */
  snippet: string;
  /** 笔记命中时的页码；元数据字段命中为 null */
  page: number | null;
}

/** 关键词 → 命中文献 + 片段 + 出处 */
export function ftsSearch(query: string, limit?: number): Promise<SearchHit[]> {
  return invoke<SearchHit[]>("fts_search", { query, limit: limit ?? null });
}
