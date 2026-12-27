import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import PermissionDialog from "../PermissionDialog.vue";
import { chat } from "../../../ai/store";
import type { PermissionRequest } from "../../../api/permissions";

/** 直接操纵 store 里的 chat.permission（轮询逻辑在 store.test.ts 里测）。 */
function setPermission(request: PermissionRequest | null): void {
  chat.permission = request;
}

beforeEach(() => {
  setPermission(null);
});

describe("PermissionDialog（二期 E2/E3/E5 的确认框）", () => {
  it("没有请求时不渲染", () => {
    const wrapper = mount(PermissionDialog);
    expect(wrapper.find('[data-testid="permission-dialog"]').exists()).toBe(false);
  });

  it("ask_user：显示问题与备选按钮；点备选就把答案送回去", async () => {
    setPermission({
      id: 3,
      kind: "ask_user",
      title: "科研助手想问你",
      body: "检索方向用哪个？",
      options: ["图神经网络", "Transformer"],
      args: {},
    });
    const answer = vi.fn().mockResolvedValue(undefined);
    const store = await import("../../../ai/store");
    const spy = vi.spyOn(store, "answerPermissionRequest").mockImplementation(answer);

    const wrapper = mount(PermissionDialog);
    expect(wrapper.find('[data-testid="permission-body"]').text()).toContain("检索方向用哪个？");
    const options = wrapper.findAll('[data-testid="permission-option"]');
    expect(options.length).toBe(2);
    await options[1].trigger("click");
    expect(answer).toHaveBeenCalledWith(true, "Transformer");
    spy.mockRestore();
  });

  it("写工具：只有同意与取消；点取消按拒绝送回", async () => {
    setPermission({
      id: 4,
      kind: "append_note",
      title: "把结论存为笔记",
      body: "写进《某篇》第 2 页：\n\n结论要点……",
      options: [],
      args: {},
    });
    const answer = vi.fn().mockResolvedValue(undefined);
    const store = await import("../../../ai/store");
    const spy = vi.spyOn(store, "answerPermissionRequest").mockImplementation(answer);

    const wrapper = mount(PermissionDialog);
    expect(wrapper.find('[data-testid="permission-option"]').exists()).toBe(false);
    await wrapper.find('[data-testid="permission-deny"]').trigger("click");
    expect(answer).toHaveBeenCalledWith(false, "");
    spy.mockRestore();
  });

  it("ask_user 也能输入一句话回答", async () => {
    setPermission({
      id: 5,
      kind: "ask_user",
      title: "科研助手想问你",
      body: "要继续吗？",
      options: [],
      args: {},
    });
    const answer = vi.fn().mockResolvedValue(undefined);
    const store = await import("../../../ai/store");
    const spy = vi.spyOn(store, "answerPermissionRequest").mockImplementation(answer);

    const wrapper = mount(PermissionDialog);
    await wrapper.find('[data-testid="permission-input"]').setValue("继续，但只看 2024 之后的");
    await wrapper.find('[data-testid="permission-send"]').trigger("click");
    expect(answer).toHaveBeenCalledWith(true, "继续，但只看 2024 之后的");
    spy.mockRestore();
  });

  it("联网检索（三期 R5-A/A4）：写明检索源与关键词，同意才出网，取消按拒绝送回", async () => {
    setPermission({
      id: 6,
      kind: "external_search",
      title: "要联网检索学术源",
      body: "检索源：OpenAlex\n关键词：attention is all you need\n这一步会从本机出网。",
      options: [],
      args: {},
    });
    const answer = vi.fn().mockResolvedValue(undefined);
    const store = await import("../../../ai/store");
    const spy = vi.spyOn(store, "answerPermissionRequest").mockImplementation(answer);

    const wrapper = mount(PermissionDialog);
    expect(wrapper.find('[data-testid="permission-kind"]').text()).toBe("科研助手想联网检索");
    expect(wrapper.find('[data-testid="permission-body"]').text()).toContain("OpenAlex");
    expect(wrapper.find('[data-testid="permission-body"]').text()).toContain("本机出网");
    // 不是向读者提问：没有备选与输入框，只有同意与取消。
    expect(wrapper.find('[data-testid="permission-input"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="permission-allow"]').text()).toBe("同意");
    expect(wrapper.find('[data-testid="permission-deny"]').text()).toBe("取消");

    await wrapper.find('[data-testid="permission-allow"]').trigger("click");
    expect(answer).toHaveBeenCalledWith(true, "");
    spy.mockRestore();
  });
});
