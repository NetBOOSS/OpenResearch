import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
}));

vi.mock("../../../api/settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/settings")>();
  return { ...actual, ...mocks };
});

enableAutoUnmount(afterEach);

/** store 是模块级单例：每个用例前取一份干净的实例（enterToSend 也在里面一起复位）。 */
async function fresh() {
  vi.resetModules();
  const store = await import("../../../ai/store");
  const settings = await import("../../../ai/composerSettings");
  const { default: ChatComposer } = await import("../ChatComposer.vue");
  return { store, settings, ChatComposer };
}

async function mounted(enterToSend: boolean) {
  const freshes = await fresh();
  freshes.settings.enterToSend.value = enterToSend;
  // 发送只验证「按键有没有把它叫起来」，真实轮次（建会话、发模型）不在这些用例里。
  const send = vi.spyOn(freshes.store, "send").mockResolvedValue();
  const wrapper = mount(freshes.ChatComposer, { attachTo: document.body });
  await flushPromises();
  return { ...freshes, send, wrapper };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("composerSettings：enterToSend（R5-A/A1，Lane-C 的设置项）", () => {
  it('设置里存 "false" 才是回车换行；没存 / 存别的都按缺省 true', async () => {
    const { refreshEnterToSend, enterToSend } = await (await fresh()).settings;
    mocks.getSetting.mockResolvedValue(null);
    await refreshEnterToSend();
    expect(mocks.getSetting).toHaveBeenCalledWith("enterToSend");
    expect(enterToSend.value).toBe(true);

    mocks.getSetting.mockResolvedValue("false");
    await refreshEnterToSend();
    expect(enterToSend.value).toBe(false);

    mocks.getSetting.mockResolvedValue("true");
    await refreshEnterToSend();
    expect(enterToSend.value).toBe(true);

    // 不在应用里跑（invoke 失败）：保持缺省，不炸。
    mocks.getSetting.mockRejectedValue(new Error("no ipc"));
    await refreshEnterToSend();
    expect(enterToSend.value).toBe(true);
  });

  it("isSendKey：true 档 Enter 发送、Shift+Enter 换行；false 档反过来；组字中的回车不算", async () => {
    const { enterToSend, isSendKey } = (await fresh()).settings;
    const key = (init: Record<string, unknown>) =>
      isSendKey({
        key: "Enter",
        shiftKey: false,
        isComposing: false,
        keyCode: 13,
        ...init,
      } as KeyboardEvent);

    enterToSend.value = true;
    expect(key({})).toBe(true);
    expect(key({ shiftKey: true })).toBe(false);
    enterToSend.value = false;
    expect(key({})).toBe(false);
    expect(key({ shiftKey: true })).toBe(true);

    // 输入法组字中的回车是「上屏」，两档都不当发送。
    enterToSend.value = true;
    expect(key({ isComposing: true })).toBe(false);
    enterToSend.value = false;
    expect(key({ isComposing: true, shiftKey: true })).toBe(false);
    // 别的键永远不算。
    expect(isSendKey({ key: "a" } as KeyboardEvent)).toBe(false);
  });
});

describe("ChatComposer：按键行为跟着设置走（两个输入框共用）", () => {
  it("缺省（true）：Enter 发送、Shift+Enter 留在输入框；占位提示写明按键", async () => {
    mocks.getSetting.mockResolvedValue(null);
    const { wrapper, store, send } = await mounted(true);
    const input = wrapper.find('[data-testid="chat-input"]');
    expect(input.attributes("placeholder")).toContain("Enter 发送，Shift+Enter 换行");

    store.chat.draft = "问题";
    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(send).toHaveBeenCalledTimes(1);
    expect(wrapper.emitted("submitted")).toHaveLength(1);

    store.chat.draft = "第二行";
    await input.trigger("keydown", { key: "Enter", shiftKey: true });
    await flushPromises();
    expect(store.chat.draft).toBe("第二行");
    expect(send).toHaveBeenCalledTimes(1);
    expect(wrapper.emitted("submitted")).toHaveLength(1);
  });

  it("设置成 false：回车换行、Shift+回车发送；提示跟着换", async () => {
    const { wrapper, store, send } = await mounted(false);
    const input = wrapper.find('[data-testid="chat-input"]');
    expect(input.attributes("placeholder")).toContain("Enter 换行，Shift+Enter 发送");

    store.chat.draft = "问题";
    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(store.chat.draft).toBe("问题");
    expect(send).not.toHaveBeenCalled();
    expect(wrapper.emitted("submitted")).toBeUndefined();

    await input.trigger("keydown", { key: "Enter", shiftKey: true });
    await flushPromises();
    expect(send).toHaveBeenCalledTimes(1);
    expect(wrapper.emitted("submitted")).toHaveLength(1);
  });

  it("空着的时候 Enter 不发（发送钮也是禁用的）；有字才亮", async () => {
    const { wrapper, store } = await mounted(true);
    const input = wrapper.find('[data-testid="chat-input"]');
    expect(wrapper.find('[data-testid="chat-send"]').attributes("disabled")).toBeDefined();

    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(wrapper.emitted("submitted")).toBeUndefined();

    store.chat.draft = "有字了";
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-send"]').attributes("disabled")).toBeUndefined();
  });

  it("variant=view 是宽版输入框（聊天视图的样子），variant=panel 保持紧凑", async () => {
    const { wrapper } = await mounted(true);
    expect(wrapper.find('[data-testid="chat-input"]').classes()).not.toContain("wide");
    const view = mount((await fresh()).ChatComposer, {
      props: { variant: "view" },
      attachTo: document.body,
    });
    await flushPromises();
    expect(view.find('[data-testid="chat-input"]').classes()).toContain("wide");
  });
});
