/**
 * 主题状态（三期 R4/T1；R5/C4 加「跟随系统」）。
 *
 * 偏好有三档：深色 / 浅色 / 跟随系统。跟随系统时监听 prefers-color-scheme，系统切了
 * 应用实时跟着切。theme.current 始终是解析后的结果（dark / light），界面上按它画；
 * theme.preference 是用户选的档位，设置页的三选一读它。
 *
 * 权威值在设置表（settings 表 theme 键，跟库走）；localStorage 存一份缓存（解析后的
 * 结果），仅用于 index.html 的首帧打底（应用启动是异步读库，等它再切主题会闪一下错
 * 主题）。切换 = 改 html 的 data-theme + 写库 + 刷新缓存，三处一起动。
 */

import { reactive } from "vue";
import { getSetting, setSetting } from "./api/settings";

/** 解析后的主题（界面上实际长什么样）。 */
export type ThemeName = "dark" | "light";
/** 用户选的档位（设置页三选一）。 */
export type ThemePreference = ThemeName | "system";

const STORAGE_KEY = "paper-reader.theme";
const SETTING_KEY = "theme";

export const theme = reactive({
  /** 解析后的当前主题（跟随系统时由系统偏好决定）。 */
  current: "dark" as ThemeName,
  /** 用户选的档位。 */
  preference: "dark" as ThemePreference,
  /** 已经用设置表的权威值校正过（在此之前界面可能还停在缓存值上）。 */
  synced: false,
});

/** 偏好的合法值之外（手改过库 / 旧值）一律回深色。 */
function normalizePreference(raw: string | null): ThemePreference {
  return raw === "light" || raw === "system" ? raw : "dark";
}

function readCache(): ThemeName {
  try {
    return localStorage.getItem(STORAGE_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

/** 系统此刻要深色还是浅色。读不到（老环境 / 测试）当深色。 */
function systemPreference(): ThemeName {
  try {
    return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
  } catch {
    return "dark";
  }
}

/** 偏好解析成当前主题：跟随系统时问一遍系统。 */
function resolvePreference(preference: ThemePreference): ThemeName {
  return preference === "system" ? systemPreference() : preference;
}

function applyTheme(name: ThemeName) {
  if (name === "light") {
    document.documentElement.setAttribute("data-theme", "light");
  } else {
    document.documentElement.removeAttribute("data-theme");
  }
}

function writeCache(name: ThemeName) {
  try {
    localStorage.setItem(STORAGE_KEY, name);
  } catch {
    // 存不了只影响「下次打开的首帧」，不影响这一次。
  }
}

/**
 * 跟随系统（R5/C4）：偏好是 system 时，系统切换的瞬间实时跟上。别的档位不受影响。
 * 每次「偏好落到 system」都重新问一遍 matchMedia 并挂监听（同一回调重复挂是幂等的），
 * 这样换过环境（测试里换了替身）也能挂到当前那份上。jsdom 这类没有真媒体查询的环境里
 * matches 恒 false，不影响别的档位。
 */
function onSystemThemeChange() {
  if (theme.preference !== "system") {
    return;
  }
  const resolved = systemPreference();
  if (resolved !== theme.current) {
    theme.current = resolved;
    applyTheme(resolved);
    writeCache(resolved);
  }
}

function ensureSystemWatcher() {
  if (typeof window === "undefined" || !window.matchMedia) {
    return;
  }
  try {
    window
      .matchMedia("(prefers-color-scheme: light)")
      .addEventListener("change", onSystemThemeChange);
  } catch {
    // 挂不上（老环境）：跟随系统退化为「启动那一刻的系统偏好」，不实时跟。
  }
}

/**
 * 启动时调用一次：先按缓存把界面摆对，再用设置表的值校正（库里没记过主题就保持深色
 * 默认，并把默认值写回去）。读不到库（纯浏览器 / 测试）就只用缓存。
 */
export async function initTheme(): Promise<void> {
  const cached = readCache();
  theme.current = cached;
  applyTheme(cached);
  let stored: string | null = null;
  let readFailed = false;
  try {
    stored = await getSetting(SETTING_KEY);
  } catch {
    readFailed = true;
  }
  if (readFailed) {
    // 读不到库（纯浏览器 / 测试）：不知道权威值，保持缓存值，也不把默认值写回去。
    theme.synced = true;
    ensureSystemWatcher();
    return;
  }
  const preference = normalizePreference(stored);
  theme.preference = preference;
  const authoritative = resolvePreference(preference);
  if (authoritative !== cached) {
    theme.current = authoritative;
    applyTheme(authoritative);
    writeCache(authoritative);
  }
  if (stored === null) {
    try {
      await setSetting(SETTING_KEY, preference);
    } catch {
      // 写不进库（不在应用里跑）：这次会话的主题照样能用。
    }
  }
  theme.synced = true;
  ensureSystemWatcher();
}

/** 切换主题（左下角太阳 / 月亮钮、设置页三选一）：改界面 + 写库 + 刷新缓存。 */
export async function setTheme(preference: ThemePreference): Promise<void> {
  theme.preference = preference;
  const resolved = resolvePreference(preference);
  theme.current = resolved;
  applyTheme(resolved);
  writeCache(resolved);
  if (preference === "system") {
    ensureSystemWatcher();
  }
  try {
    await setSetting(SETTING_KEY, preference);
  } catch {
    // 不在应用里跑：只影响持久化，不影响本次界面。
  }
}
