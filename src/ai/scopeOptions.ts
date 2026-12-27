/**
 * 作用域芯片的选项与当前值（三期 R5-A/A1 从 ChatPanel 抽出来共用）：右栏 AI 面板与
 * 聊天视图的头部各放一枚，选项完全一致——开着文献三选一，没开只有软件级；正在看首页
 * 建的目录级会话时如实显示「目录级 · 本目录」（R4 收尾轮的口径）。
 */
import { computed } from "vue";
import { chat, scopeOfSession } from "./store";
import type { SessionScope } from "../api/chat";
import type { ScopeOption } from "../components/ai/ScopeChip.vue";

export function useScopeOptions() {
  const options = computed<ScopeOption[]>(() => {
    if (chat.paperId === null) {
      if (chat.session !== null && scopeOfSession(chat.session) === "directory") {
        return [
          {
            scope: "directory",
            name: "目录级 · 本目录",
            desc: "只能检索 / 读取当前目录下的文档",
          },
        ];
      }
      return [
        {
          scope: "software",
          name: "软件级 · 全部文献",
          desc: "可检索整个文献库与全部笔记",
        },
      ];
    }
    return [
      {
        scope: "document",
        name: "文档级 · 本文件",
        desc: "上下文 = 当前文档 + 当前页，可引用全文与你的批注",
      },
      {
        scope: "directory",
        name: "目录级 · 本目录",
        desc: "只能检索 / 读取当前目录下的文档",
      },
      {
        scope: "software",
        name: "软件级 · 全部文献",
        desc: "可检索整个文献库与全部笔记",
      },
    ];
  });

  /** 芯片当前显示的作用域：正在看哪个会话就显示它的，没看按选择来；选项里没有的
   *  （比如没开文献却停在 document 的默认选择）就落到第一项。 */
  const current = computed<SessionScope>(() => {
    const wanted = chat.session !== null ? scopeOfSession(chat.session) : chat.scopeChoice;
    return options.value.some((option) => option.scope === wanted)
      ? wanted
      : (options.value[0]?.scope ?? "software");
  });

  return { options, current };
}
