/**
 * 引用芯片（二期 E1，设计 7.2）：工具结果里的 `ref:<paper_id>#p<页码>` 由模型在结论后
 * 转述，Markdown 渲染层（ai/render.ts）把它们变成可点击的芯片；点击经这里发一个
 * 「打开文献到某页」的请求，App.vue 监听并驱动阅读器。
 *
 * 芯片上要显示文献标题：这里维护一个 id → 标题的缓存（整个库读一次），标题到位后
 * `titleVersion` 变一次，渲染层据此重画（在那之前芯片先显示「文献 N」）。
 */
import { ref } from "vue";
import { listPapers, type PaperRecord } from "../api/library";

/** 「把某篇文献翻到某页」的请求；nonce 每次加一，同一目标连点两次也能各跳一次。 */
export interface OpenPaperRequest {
  paperId: number;
  page: number;
  nonce: number;
}

/** 最近一次跳转请求；null = 没有待处理的。App.vue watch 它。 */
export const openRequest = ref<OpenPaperRequest | null>(null);

/** 请阅读器打开某篇文献并翻到某页（芯片点击、open_paper 工具都走这里）。 */
export function requestOpenPaper(paperId: number, page: number): void {
  const current = openRequest.value;
  openRequest.value = {
    paperId,
    page: Math.max(1, Math.round(page)),
    nonce: (current?.nonce ?? 0) + 1,
  };
}

/** id → 标题（芯片上的字）。 */
export const paperTitles = ref<Map<number, string>>(new Map());

/** 标题缓存更新一次就加一：渲染层依赖它重画芯片。 */
export const titleVersion = ref(0);

let loading = false;

/** 把整个库的标题读进缓存（一次会话读一遍；导入新文献后可以再调）。 */
export async function ensurePaperTitles(): Promise<void> {
  if (loading) {
    return;
  }
  loading = true;
  try {
    const papers: PaperRecord[] = await listPapers({ kind: "all" });
    paperTitles.value = new Map(papers.map((paper) => [paper.id, paper.title]));
    titleVersion.value += 1;
  } catch {
    // 不在 Tauri 环境里（测试 / 浏览器调试）：芯片退回「文献 N」的显示。
  } finally {
    loading = false;
  }
}

/** 芯片上的标题（缓存没有就用「文献 N」占位）。 */
export function paperTitleOf(paperId: number): string {
  const title = paperTitles.value.get(paperId)?.trim();
  return title ? title : `文献 ${paperId}`;
}

/** 文本里的引用标记 → 芯片段落（Markdown 渲染层用）。 */
export interface RefToken {
  paperId: number;
  page: number | null;
}

/** 认 `ref:12#p5` 与 `ref:12`（标题命中没有页码）。 */
export const REF_PATTERN = /ref:(\d+)(?:#p(\d+))?/g;
