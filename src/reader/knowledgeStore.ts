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

/**
 * 「在图谱中聚焦」的请求（五期 v0.4 R2/T2）：知识详情面板的按钮发它，知识 3D 全屏
 * watch 它——挂载时与开着时都接：定位该实体并点亮邻域。
 */
export interface KnowledgeFocus {
  /** 实体的视图键（论文级 = 实体 id 的字符串形式；全库级 = 归一名）。 */
  key: string;
  nonce: number;
}

export const knowledgeFocus = ref<KnowledgeFocus | null>(null);

export function requestKnowledgeFocus(key: string): void {
  const current = knowledgeFocus.value;
  knowledgeFocus.value = { key, nonce: (current?.nonce ?? 0) + 1 };
}
