import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initTheme, setTheme, theme } from "../theme";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  store: new Map<string, string>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}));

function mockStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k: string) => data.get(k) ?? null,
    key: (i: number) => Array.from(data.keys())[i] ?? null,
    removeItem: (k: string) => void data.delete(k),
    setItem: (k: string, v: string) => void data.set(k, v),
  };
}

/** initTheme 读的设置值（get_setting）。 */
function settingsValue(value: string | null) {
  mocks.invoke.mockImplementation((cmd: string, args: { key: string }) => {
    if (cmd === "get_setting") {
      return Promise.resolve(args.key === "theme" ? value : null);
    }
    if (cmd === "set_setting") {
      const setting = args as { key: string; value: string };
      mocks.store.set(setting.key, setting.value);
      return Promise.resolve(undefined);
    }
    return Promise.reject(new Error(`unexpected command: ${cmd}`));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.store.clear();
  vi.stubGlobal("localStorage", mockStorage());
  document.documentElement.removeAttribute("data-theme");
  theme.current = "dark";
  theme.synced = false;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("主题（三期 R4/T1）", () => {
  it("库里的权威值是浅色时，启动把界面切到浅色并回写缓存", async () => {
    localStorage.setItem("paper-reader.theme", "dark");
    settingsValue("light");
    await initTheme();
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(localStorage.getItem("paper-reader.theme")).toBe("light");
    expect(theme.current).toBe("light");
    expect(theme.synced).toBe(true);
  });

  it("缓存与库里一致时不再动界面；库里没记过主题时把默认（深色）写回库里", async () => {
    settingsValue(null);
    await initTheme();
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    const setCall = mocks.invoke.mock.calls.find((c) => c[0] === "set_setting");
    expect(setCall?.[1]).toEqual({ key: "theme", value: "dark" });
  });

  it("读不到库（纯浏览器 / 测试外）时只用缓存，不报错", async () => {
    mocks.invoke.mockRejectedValue(new Error("no ipc"));
    localStorage.setItem("paper-reader.theme", "light");
    await initTheme();
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(theme.synced).toBe(true);
  });

  it("切换主题：改界面属性、写缓存、入库", async () => {
    settingsValue("dark");
    await setTheme("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(localStorage.getItem("paper-reader.theme")).toBe("light");
    expect(mocks.store.get("theme")).toBe("light");
    await setTheme("dark");
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(mocks.store.get("theme")).toBe("dark");
  });

  it("切换时入库失败（不在应用里跑）不影响界面与缓存", async () => {
    mocks.invoke.mockRejectedValue(new Error("no ipc"));
    await setTheme("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(localStorage.getItem("paper-reader.theme")).toBe("light");
  });
});

describe("主题三选（R5/C4，owner 意见 12/13：深色 / 浅色 / 跟随系统）", () => {
  /** 可控的 matchMedia 替身：matches 可改，change 监听器收进来手动触发。 */
  function stubMatchMedia() {
    const listeners: Array<() => void> = [];
    const media = {
      matches: false,
      addEventListener: (_type: string, listener: () => void) => {
        listeners.push(listener);
      },
    };
    vi.stubGlobal("matchMedia", () => media);
    return {
      setPreference(light: boolean) {
        media.matches = light;
      },
      fireChange() {
        for (const listener of listeners) {
          listener();
        }
      },
    };
  }

  beforeEach(() => {
    theme.preference = "dark";
  });

  it("库里的权威值是 system：按系统的 prefers-color-scheme 解析（默认深色），偏好记成 system", async () => {
    const media = stubMatchMedia();
    settingsValue("system");
    await initTheme();
    expect(theme.preference).toBe("system");
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(theme.current).toBe("dark");

    // 系统切成浅色：应用实时跟上（改界面 + 刷缓存）。
    media.setPreference(true);
    media.fireChange();
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(theme.current).toBe("light");
    expect(localStorage.getItem("paper-reader.theme")).toBe("light");

    // 系统又切回深色：同样跟上。
    media.setPreference(false);
    media.fireChange();
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  });

  it("setTheme('system') 写库 system；系统此刻是浅色就落浅色", async () => {
    const media = stubMatchMedia();
    media.setPreference(true);
    settingsValue("dark");
    await setTheme("system");
    expect(mocks.store.get("theme")).toBe("system");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(localStorage.getItem("paper-reader.theme")).toBe("light");
  });

  it("从跟随系统切回深浅某一档后，系统的切换不再影响界面", async () => {
    const media = stubMatchMedia();
    settingsValue("system");
    await setTheme("dark");
    media.setPreference(true);
    media.fireChange();
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(theme.current).toBe("dark");
  });

  it("库里记了认不出的值（手改过）：回深色默认", async () => {
    settingsValue("black");
    await initTheme();
    expect(theme.preference).toBe("dark");
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  });
});
