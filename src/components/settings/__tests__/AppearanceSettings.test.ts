import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import ThemeSettings from "../ThemeSettings.vue";
import SendKeySettings from "../SendKeySettings.vue";
import { setTheme, theme } from "../../../theme";
import { SEND_KEY_SETTING, sendKey } from "../../../sendKey";

enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
}));

vi.mock("../../../api/settings", () => ({
  getSetting: mocks.getSetting,
  setSetting: mocks.setSetting,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSetting.mockResolvedValue(null);
  mocks.setSetting.mockResolvedValue(undefined);
  theme.preference = "dark";
  theme.current = "dark";
  sendKey.mode = "enter";
  document.documentElement.removeAttribute("data-theme");
});

afterEach(() => {
  document.documentElement.removeAttribute("data-theme");
});

describe("ThemeSettings：设置页的主题三选（R5/C4）", () => {
  it("三枚选项，当前档亮着；点浅色：界面切浅色、库写 light", async () => {
    const wrapper = mount(ThemeSettings);
    expect(wrapper.find('[data-testid="theme-option-dark"]').classes()).toContain("is-active");

    await wrapper.find('[data-testid="theme-option-light"]').trigger("click");
    expect(theme.preference).toBe("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(mocks.setSetting).toHaveBeenCalledWith("theme", "light");
    expect(wrapper.find('[data-testid="theme-option-light"]').classes()).toContain("is-active");
  });

  it("点跟随系统：库写 system，当前一行写明跟随系统与系统此刻的档位", async () => {
    const wrapper = mount(ThemeSettings);
    await wrapper.find('[data-testid="theme-option-system"]').trigger("click");
    await flushPromises();
    expect(theme.preference).toBe("system");
    expect(mocks.setSetting).toHaveBeenCalledWith("theme", "system");
    expect(wrapper.find('[data-testid="theme-current"]').text()).toMatch(
      /^跟随系统 · 系统此刻是(深色|浅色)$/,
    );
  });

  it("左下角二态切（setTheme('light')）之后，三选一如实显示浅色档", async () => {
    await setTheme("light");
    const wrapper = mount(ThemeSettings);
    expect(wrapper.find('[data-testid="theme-option-light"]').classes()).toContain("is-active");
    expect(wrapper.find('[data-testid="theme-current"]').text()).toBe("浅色");
  });
});

describe("SendKeySettings：设置页的发送键两选（R5/C4，owner 意见 1a）", () => {
  it("默认是「回车发送（Shift+回车换行）」，回车那枚亮着", () => {
    const wrapper = mount(SendKeySettings);
    expect(wrapper.find('[data-testid="send-key-option-enter"]').classes()).toContain("is-active");
    expect(wrapper.find('[data-testid="send-key-current"]').text()).toBe(
      "回车发送（Shift+回车换行）",
    );
  });

  it("点 Shift+回车：偏好与库都换成 shift-enter，文案跟着换", async () => {
    const wrapper = mount(SendKeySettings);
    await wrapper.find('[data-testid="send-key-option-shift-enter"]').trigger("click");
    await flushPromises();
    expect(sendKey.mode).toBe("shift-enter");
    expect(mocks.setSetting).toHaveBeenCalledWith(SEND_KEY_SETTING, "shift-enter");
    expect(wrapper.find('[data-testid="send-key-option-shift-enter"]').classes()).toContain(
      "is-active",
    );
    expect(wrapper.find('[data-testid="send-key-current"]').text()).toBe(
      "Shift+回车发送（回车换行）",
    );
  });

  it("initSendKey：库里的权威值校正偏好；读不到库（不在应用里跑）保持默认", async () => {
    const { initSendKey } = await import("../../../sendKey");
    mocks.getSetting.mockResolvedValue("shift-enter");
    await initSendKey();
    expect(sendKey.mode).toBe("shift-enter");

    mocks.getSetting.mockRejectedValue(new Error("no ipc"));
    sendKey.mode = "enter";
    await initSendKey();
    expect(sendKey.mode).toBe("enter");
    expect(sendKey.synced).toBe(true);
  });

  it("库里记了认不出的值：回默认 enter", async () => {
    const { initSendKey } = await import("../../../sendKey");
    mocks.getSetting.mockResolvedValue("ctrl-enter");
    await initSendKey();
    expect(sendKey.mode).toBe("enter");
  });
});
