/**
 * 「知识」标签里停在脉络还是图谱一侧（五期第 3 批 E 线 P5B3/E4 建；P5E2/F0 按产品经理
 * 定稿说明改为「默认脉络，本次运行内记住选择」）。
 *
 * 模块级状态：切去别的标签再回来、换一篇文献，都还在刚才那一侧；不写本地存储，
 * 重启应用回脉络一侧。
 */
import { ref } from "vue";

export type OutlineSide = "outline" | "graph";

export const outlineSide = ref<OutlineSide>("outline");
