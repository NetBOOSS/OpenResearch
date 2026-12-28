/**
 * 右侧工具箱的跨组件状态（三期 R1/T2；R5/C2 加宽度；四期 M2 加「知识」标签）：
 * 收起状态、当前标签与展开宽度。
 *
 * 收起是 T1 的骨架（App 也参与自动收起）；标签放在这里是因为「阅读器工具栏的备注按钮
 * 要能把工具箱切到备注标签」（T3），状态放组件 prop 里要穿过两层。宽度（260–560，默认
 * 340）由 ToolDock 左缘的拖把手改。三者都记在本地，重启后保持。
 */
import { reactive, watch } from "vue";

export type ToolboxTab = "ai" | "notes" | "knowledge";

/** 工具箱宽度（R5/C2，owner 意见 14）：拖左缘调节，下限 260 / 上限 560，默认 340。 */
export const TOOLBOX_MIN_WIDTH = 260;
export const TOOLBOX_MAX_WIDTH = 560;
export const TOOLBOX_DEFAULT_WIDTH = 340;

const COLLAPSED_KEY = "paper-reader.toolbox-collapsed";
const TAB_KEY = "paper-reader.toolbox-tab";
const WIDTH_KEY = "paper-reader.toolbox-width";

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

function readTab(): ToolboxTab {
  try {
    const raw = localStorage.getItem(TAB_KEY);
    // 「知识」标签只在开着文献时有意义；没开文献时读到它也回 AI（Dock 上另有置灰保护）。
    if (raw === "notes" || raw === "knowledge") {
      return raw;
    }
    return "ai";
  } catch {
    return "ai";
  }
}

/** 记在本地里的宽度：没记过、非法值（手改过）一律回默认。导出给用例直查。 */
export function readPersistedWidth(): number {
  try {
    const raw = localStorage.getItem(WIDTH_KEY);
    // 没记过（null）是默认宽，不是 0：Number(null) 是 0，不查 null 会夹到下限去。
    if (raw === null) {
      return TOOLBOX_DEFAULT_WIDTH;
    }
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      return TOOLBOX_DEFAULT_WIDTH;
    }
    return clampWidth(Math.round(value));
  } catch {
    return TOOLBOX_DEFAULT_WIDTH;
  }
}

/** 拖拽与启动读值都过这一道：夹在上下限里。 */
export function clampWidth(width: number): number {
  if (!Number.isFinite(width)) {
    return TOOLBOX_DEFAULT_WIDTH;
  }
  return Math.min(TOOLBOX_MAX_WIDTH, Math.max(TOOLBOX_MIN_WIDTH, Math.round(width)));
}

export const toolbox = reactive({
  /** 工具箱整体收起（36px 窄竖栏） */
  collapsed: readCollapsed(),
  /** 当前标签：ai = AI 助手（会话与对话），notes = 当前文献的备注 */
  tab: readTab(),
  /** 展开时的宽度（px，260–560；R5/C2 拖左缘调） */
  width: readPersistedWidth(),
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

watch(
  () => toolbox.width,
  (width) => persist(WIDTH_KEY, String(width)),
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
