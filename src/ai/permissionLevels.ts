/**
 * 会话权限档（三期 R5-A/A4，owner 验收意见 18）的前端一半：四档的名字、图标与说明，以及
 * 设置里的默认档。
 *
 * 真正把关的是工具桥（Rust，`bridge/tools.rs` 的 needs_confirmation：每次工具调用都按会话读档，
 * 不靠提示词）。这里只管给读者看、给读者换：
 * - 会话里换档：`src/ai/store.ts` 的 setSessionPermission / effectivePermission；
 * - 设置页的默认档：下面的 permissionDefault（新会话与没单独选过的会话跟它）。
 *
 * 存法与 Rust 端 `PermissionLevel::as_str` 一致；设置表的键与 Lane-C 的发送键同一风格（snake_case）。
 */

import { reactive } from "vue";
import type { PermissionLevel } from "../api/chat";
import { getSetting, setSetting } from "../api/settings";
import type { IconName } from "../components/common/icons";

/** 四档，按菜单里的次序（从严到宽）。 */
export const PERMISSION_LEVELS: PermissionLevel[] = [
  "ask",
  "accept_edits",
  "approve_for_me",
  "full_access",
];

/** 设置表里的键：新会话默认的权限档（没存 = ask）。与 Rust 端 PERMISSION_SETTING_KEY 一致。 */
export const PERMISSION_SETTING_KEY = "agent_permission";

/** 一档在界面上的样子。 */
export interface PermissionLevelInfo {
  label: string;
  icon: IconName;
  /** 这一档的规矩（菜单底部、确认框旁边的一句话）。 */
  detail: string;
  /** 常驻提示条上的那句（只有会自动通过的档才有）。 */
  banner: string;
}

export const PERMISSION_LEVEL_INFO: Record<PermissionLevel, PermissionLevelInfo> = {
  ask: {
    label: "请求批准",
    icon: "hand",
    detail: "存笔记、入库、联网检索，每一步都先问你。",
    banner: "",
  },
  accept_edits: {
    label: "接受编辑",
    icon: "pencil-square",
    detail: "存笔记不用确认；入库和联网检索仍先问你。",
    banner: "",
  },
  approve_for_me: {
    label: "替我批准",
    icon: "shield-check",
    detail: "存笔记、入库都不用确认；联网检索仍先问你。",
    banner: "存笔记、入库不再逐次确认；联网检索仍会问你。",
  },
  full_access: {
    label: "完全访问",
    icon: "shield-alert",
    detail: "存笔记、入库、联网检索都不用确认。",
    banner: "存笔记、入库、联网检索都不再逐次确认。",
  },
};

/** 存库 / 接口里的写法 → 档；认不出返回 null。 */
export function parsePermissionLevel(raw: string | null | undefined): PermissionLevel | null {
  return PERMISSION_LEVELS.find((level) => level === raw) ?? null;
}

/** 「请求批准」：设置没存、存了认不出的值、不在应用里跑，都是它。 */
export const DEFAULT_PERMISSION: PermissionLevel = "ask";

/**
 * 设置里的默认档（响应式的：设置页一改，菜单与提示条立刻跟着换）。启动时读一次
 * （App 挂载时 refreshPermissionDefault），之后设置页改了再读。
 */
export const permissionDefault = reactive({ level: DEFAULT_PERMISSION as PermissionLevel });

/** 从设置表读默认档；读不到（不在应用里跑）保持「请求批准」。 */
export async function refreshPermissionDefault(): Promise<void> {
  try {
    permissionDefault.level =
      parsePermissionLevel(await getSetting(PERMISSION_SETTING_KEY)) ?? DEFAULT_PERMISSION;
  } catch {
    permissionDefault.level = DEFAULT_PERMISSION;
  }
}

/** 设置页的「默认权限档」写这里：先改内存（界面立刻换），再写库。 */
export async function setPermissionDefault(level: PermissionLevel): Promise<void> {
  permissionDefault.level = level;
  try {
    await setSetting(PERMISSION_SETTING_KEY, level);
  } catch {
    // 不在应用里跑：只影响持久化，不影响这一次。
  }
}

/** 这一档会不会让写操作自动通过（替我批准 / 完全访问）：界面上为它常驻一条提示。 */
export function approvesAutomatically(level: PermissionLevel): boolean {
  return level === "approve_for_me" || level === "full_access";
}
