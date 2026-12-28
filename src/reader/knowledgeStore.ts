/**
 * 「知识」标签页的跳转总线（四期 M2）：三元组列表「跳到出处」时，
 * 1) 翻页走现成的 openRequest 总线（requestOpenPaper，芯片 / open_paper 工具同一条路）；
 * 2) 「高亮该段」在这里发请求：阅读器（PdfReader）watch 这个 ref，在当前页的
 *    文本层里找实体文本的落点，画一个短暂的高亮浮层（不碰 notes/highlights 的标记）。
 */
import { ref } from "vue";

export interface KnowledgeJump {
  paperId: number;
  page: number;
  /** 要在页面上闪一下的实体原文（主语优先，找不到再试宾语由调用方决定）。 */
  text: string;
  nonce: number;
}

/** 最近一次跳转请求；null = 没有待处理的。PdfReader watch 它。 */
export const knowledgeJump = ref<KnowledgeJump | null>(null);

export function requestKnowledgeJump(paperId: number, page: number, text: string): void {
  const current = knowledgeJump.value;
  knowledgeJump.value = {
    paperId,
    page: Math.max(1, Math.round(page)),
    text,
    nonce: (current?.nonce ?? 0) + 1,
  };
}
