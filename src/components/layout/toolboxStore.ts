/**
 * 右侧工具箱的跨组件状态（三期 R1/T2）：收起状态与当前标签。
 *
 * 收起是 T1 的骨架（App 也参与自动收起）；标签放在这里是因为「阅读器工具栏的备注按钮
 * 要能把工具箱切到备注标签」（T3），状态放组件 prop 里要穿过两层。两者都记在本地，
 * 重启后保持。
 */
import { reactive, watch } from "vue";

export type ToolboxTab = "ai" | "notes";

const COLLAPSED_KEY = "paper-reader.toolbox-collapsed";
const TAB_KEY = "paper-reader.toolbox-tab";

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

function readTab(): ToolboxTab {
  try {
    return localStorage.getItem(TAB_KEY) === "notes" ? "notes" : "ai";
  } catch {
    return "ai";
  }
}

export const toolbox = reactive({
  /** 工具箱整体收起（36px 窄竖栏） */
  collapsed: readCollapsed(),
  /** 当前标签：ai = AI 助手（会话与对话），notes = 当前文献的备注 */
  tab: readTab(),
});

function persist(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // 存不了只影响「下次打开还记得」，不影响这一次。
  }
}

watch(
  () => toolbox.collapsed,
  (collapsed) => persist(COLLAPSED_KEY, collapsed ? "1" : "0"),
);

watch(
  () => toolbox.tab,
  (tab) => persist(TAB_KEY, tab),
);

/** 切标签（别处也要能切：阅读器工具栏的备注按钮）。 */
export function switchToolboxTab(tab: ToolboxTab): void {
  toolbox.tab = tab;
}

/** 展开工具箱（收着时划选「解释 / 提问」、备注跳转等场景用）。 */
export function expandToolbox(tab?: ToolboxTab): void {
  toolbox.collapsed = false;
  if (tab !== undefined) {
    toolbox.tab = tab;
  }
}
