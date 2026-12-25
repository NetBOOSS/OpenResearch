import { afterEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import ActionMenu from "../ActionMenu.vue";

enableAutoUnmount(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

const items = [
  { key: "translate", label: "全文翻译", title: "在阅读器里打开，并直接开始整篇翻译" },
  { key: "open", label: "打开" },
];

function mountMenu() {
  // 菜单外面的一个东西：模拟「点外面」
  const outside = document.createElement("button");
  document.body.appendChild(outside);
  const wrapper = mount(ActionMenu, {
    props: { items, testId: "row-menu-7" },
    attachTo: document.body,
  });
  return { wrapper, outside };
}

describe("ActionMenu：行尾的「…」菜单", () => {
  it("点「…」展开：按给定顺序列出各项；再点一下收起", async () => {
    const { wrapper } = mountMenu();
    const trigger = wrapper.find('[data-testid="row-menu-7-trigger"]');
    expect(wrapper.find('[data-testid="row-menu-7-menu"]').exists()).toBe(false);
    expect(trigger.attributes("aria-expanded")).toBe("false");

    await trigger.trigger("click");
    const menu = wrapper.find('[data-testid="row-menu-7-menu"]');
    expect(menu.exists()).toBe(true);
    expect(trigger.attributes("aria-expanded")).toBe("true");
    expect(
      menu
        .findAll('[role="menuitem"]')
        .map((item) => [item.text(), item.attributes("data-testid")]),
    ).toEqual([
      ["全文翻译", "row-menu-7-translate"],
      ["打开", "row-menu-7-open"],
    ]);
    // 一展开，焦点就在第一项上：接着就能用键盘选。
    expect(document.activeElement).toBe(
      wrapper.find('[data-testid="row-menu-7-translate"]').element,
    );

    await trigger.trigger("click");
    expect(wrapper.find('[data-testid="row-menu-7-menu"]').exists()).toBe(false);
  });

  it("选一项：发出 select、收起，焦点回到「…」", async () => {
    const { wrapper } = mountMenu();
    await wrapper.find('[data-testid="row-menu-7-trigger"]').trigger("click");

    await wrapper.find('[data-testid="row-menu-7-open"]').trigger("click");
    expect(wrapper.emitted("select")).toEqual([["open"]]);
    expect(wrapper.find('[data-testid="row-menu-7-menu"]').exists()).toBe(false);
    expect(document.activeElement).toBe(wrapper.find('[data-testid="row-menu-7-trigger"]').element);

    await wrapper.find('[data-testid="row-menu-7-trigger"]').trigger("click");
    await wrapper.find('[data-testid="row-menu-7-translate"]').trigger("click");
    expect(wrapper.emitted("select")).toEqual([["open"], ["translate"]]);
  });

  it("点外面收起；Esc 收起", async () => {
    const { wrapper, outside } = mountMenu();
    await wrapper.find('[data-testid="row-menu-7-trigger"]').trigger("click");
    expect(wrapper.find('[data-testid="row-menu-7-menu"]').exists()).toBe(true);

    // 焦点跑到菜单外面去了（点了一下菜单的空白处）：Esc 照样收起。
    outside.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    await flushPromises();
    expect(wrapper.find('[data-testid="row-menu-7-menu"]').exists()).toBe(false);

    await wrapper.find('[data-testid="row-menu-7-trigger"]').trigger("click");
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushPromises();
    expect(wrapper.find('[data-testid="row-menu-7-menu"]').exists()).toBe(false);

    // 在菜单里面按住拖动选字不算「点外面」。
    await wrapper.find('[data-testid="row-menu-7-trigger"]').trigger("click");
    wrapper
      .find('[data-testid="row-menu-7-menu"]')
      .element.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    expect(wrapper.find('[data-testid="row-menu-7-menu"]').exists()).toBe(true);
  });

  it("在菜单上的点击不会传到外面的行上", async () => {
    const { wrapper } = mountMenu();
    const rowClicks: string[] = [];
    // 外面的行：监听冒泡上来的 click
    document.body.addEventListener("click", (event) => {
      rowClicks.push((event.target as HTMLElement).textContent ?? "");
    });

    await wrapper.find('[data-testid="row-menu-7-trigger"]').trigger("click");
    await wrapper.find('[data-testid="row-menu-7-open"]').trigger("click");
    expect(rowClicks).toEqual([]);
  });

  it("下面放不下时翻到按钮上方；两边都不出窗口", async () => {
    // 窗口 768 高：按钮在 700–722，菜单 120×80——下面放不下。
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.getAttribute("data-testid") === "row-menu-7-trigger"
        ? ({ top: 700, bottom: 722, left: 100, right: 140, width: 40, height: 22 } as DOMRect)
        : ({ top: 0, bottom: 80, left: 0, right: 120, width: 120, height: 80 } as DOMRect);
    });
    const { wrapper } = mountMenu();
    await wrapper.find('[data-testid="row-menu-7-trigger"]').trigger("click");
    await flushPromises();
    const style = wrapper.find('[data-testid="row-menu-7-menu"]').attributes("style");
    // 700 − 80 − 4 = 616；右边和按钮对齐是 140 − 120 = 20。
    expect(style).toContain("top: 616px");
    expect(style).toContain("left: 20px");
  });
});
