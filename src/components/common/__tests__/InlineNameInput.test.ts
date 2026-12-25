import { afterEach, describe, expect, it } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import InlineNameInput from "../InlineNameInput.vue";

enableAutoUnmount(afterEach);

function mountInput(props: Record<string, unknown> = {}) {
  return mount(InlineNameInput, {
    props: { modelValue: "", testId: "name-input", ...props },
    // 聚焦行为只有在真实文档里才看得出来。
    attachTo: document.body,
  });
}

describe("InlineNameInput（目录树的内联命名输入框）", () => {
  it("一出现就拿到焦点：不用先点进去就能打字，Esc 和点外面也才有着落", () => {
    const wrapper = mountInput({ modelValue: "旧名" });
    const input = wrapper.find('[data-testid="name-input"]');
    expect(document.activeElement).toBe(input.element);
  });

  it("重命名场景：全选已有名字，直接打字就替换", () => {
    const wrapper = mountInput({ modelValue: "旧名" });
    const el = wrapper.find('[data-testid="name-input"]').element as HTMLInputElement;
    expect([el.selectionStart, el.selectionEnd]).toEqual([0, 2]);
  });

  it("输入时向外同步内容", async () => {
    const wrapper = mountInput();
    await wrapper.find('[data-testid="name-input"]').setValue("新方向");
    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual(["新方向"]);
  });

  it("回车确认", async () => {
    const wrapper = mountInput();
    await wrapper.find('[data-testid="name-input"]').trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("commit")).toHaveLength(1);
    expect(wrapper.emitted("cancel")).toBeUndefined();
  });

  it("Esc 取消，不确认", async () => {
    const wrapper = mountInput();
    await wrapper.find('[data-testid="name-input"]').trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("cancel")).toHaveLength(1);
    expect(wrapper.emitted("commit")).toBeUndefined();
  });

  it("× 按钮取消，而且按下时先把焦点留在输入框里（否则失焦会先一步确认）", async () => {
    const wrapper = mountInput({ commitOnBlur: true });
    const cancel = wrapper.find('[data-testid="name-input-cancel"]');
    expect(cancel.attributes("title")).toBe("取消");

    const mousedown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    cancel.element.dispatchEvent(mousedown);
    expect(mousedown.defaultPrevented).toBe(true);

    await cancel.trigger("click");
    expect(wrapper.emitted("cancel")).toHaveLength(1);
    expect(wrapper.emitted("commit")).toBeUndefined();
  });

  it("新建（默认）：点外面失焦就是取消，敲了一半也不会建出来", async () => {
    const wrapper = mountInput();
    await wrapper.find('[data-testid="name-input"]').setValue("敲了一半");
    await wrapper.find('[data-testid="name-input"]').trigger("blur");
    expect(wrapper.emitted("cancel")).toHaveLength(1);
    expect(wrapper.emitted("commit")).toBeUndefined();
  });

  it("重命名（commitOnBlur）：点外面失焦点算确认", async () => {
    const wrapper = mountInput({ commitOnBlur: true });
    await wrapper.find('[data-testid="name-input"]').trigger("blur");
    expect(wrapper.emitted("commit")).toHaveLength(1);
    expect(wrapper.emitted("cancel")).toBeUndefined();
  });

  it("输入法组字时的回车 / Esc 是给输入法的（上屏 / 清拼音），不确认也不取消", async () => {
    const wrapper = mountInput();
    const input = wrapper.find('[data-testid="name-input"]');
    await input.trigger("keydown", { key: "Enter", isComposing: true });
    await input.trigger("keydown", { key: "Escape", isComposing: true });
    // WebKit 在组字结束的那一下回车上不带 isComposing，只留 keyCode 229。
    await input.trigger("keydown", { key: "Enter", keyCode: 229 });
    expect(wrapper.emitted("commit")).toBeUndefined();
    expect(wrapper.emitted("cancel")).toBeUndefined();
  });

  it("回车不把表单提交出去", async () => {
    const wrapper = mountInput();
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    wrapper.find('[data-testid="name-input"]').element.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });
});
