/**
 * 主题状态（三期 R4/T1）：深色默认，浅色可切。
 *
 * 权威值在设置表（settings 表 theme 键，跟库走）；localStorage 存一份缓存，仅用于
 * index.html 的首帧打底（应用启动是异步读库，等它再切主题会闪一下错主题）。
 * 切换 = 改 html 的 data-theme + 写库 + 刷新缓存，三处一起动。
 */

import { reactive } from "vue";
import { getSetting, setSetting } from "./api/settings";

export type ThemeName = "dark" | "light";

const STORAGE_KEY = "paper-reader.theme";
const SETTING_KEY = "theme";

export const theme = reactive({
  current: "dark" as ThemeName,
  /** 已经用设置表的权威值校正过（在此之前界面可能还停在缓存值上）。 */
  synced: false,
});

function readCache(): ThemeName {
  try {
    return localStorage.getItem(STORAGE_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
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
    return;
  }
  const authoritative: ThemeName = stored === "light" ? "light" : "dark";
  if (authoritative !== cached) {
    theme.current = authoritative;
    applyTheme(authoritative);
    writeCache(authoritative);
  }
  if (stored === null) {
    try {
      await setSetting(SETTING_KEY, authoritative);
    } catch {
      // 写不进库（不在应用里跑）：这次会话的主题照样能用。
    }
  }
  theme.synced = true;
}

/** 切换主题（左下角太阳 / 月亮钮）：改界面 + 写库 + 刷新缓存。 */
export async function setTheme(name: ThemeName): Promise<void> {
  theme.current = name;
  applyTheme(name);
  writeCache(name);
  try {
    await setSetting(SETTING_KEY, name);
  } catch {
    // 不在应用里跑：只影响持久化，不影响本次界面。
  }
}
