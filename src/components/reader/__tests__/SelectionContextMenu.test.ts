import { afterEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import SelectionContextMenu from "../SelectionContextMenu.vue";

// 三期 R4/T5：正文选区的右键菜单（原型 page-1 的 .ctx-menu + .hl-pop）。
enableAutoUnmount(afterEach);
afterEach(() => {
  document.body.innerHTML = "";
});

function openMenu(
  props: {
    x?: number;
    y?: number;
    overHighlight?: boolean;
    translated?: boolean;
    translatedMapped?: boolean;
  } = {},
) {
  return mount(SelectionContextMenu, {
    props: { x: 640, y: 410, overHighlight: false, ...props },
    attachTo: document.body,
  });
}

const items = (wrapper: ReturnType<typeof openMenu>) =>
  wrapper.findAll('[data-testid="selection-context-menu"] .ctx-item').map((item) => item.text());

describe("SelectionContextMenu：菜单与动作", () => {
  it("六项：翻译 / 解释 / 问 AI / 复制 / 添加备注 / 添加底色；点了发出动作并（由上层）关掉", async () => {
    const wrapper = openMenu();
    expect(items(wrapper)).toEqual(["翻译", "解释", "问 AI", "复制", "添加备注", "添加底色"]);
    await wrapper.find('[data-testid="ctx-translate"]').trigger("click");
    await wrapper.find('[data-testid="ctx-explain"]').trigger("click");
    await wrapper.find('[data-testid="ctx-ask"]').trigger("click");
    await wrapper.find('[data-testid="ctx-copy"]').trigger("click");
    await wrapper.find('[data-testid="ctx-note"]').trigger("click");
    expect(wrapper.emitted("translate")).toHaveLength(1);
    expect(wrapper.emitted("explain")).toHaveLength(1);
    expect(wrapper.emitted("ask")).toHaveLength(1);
    expect(wrapper.emitted("copy")).toHaveLength(1);
    expect(wrapper.emitted("note")).toHaveLength(1);
  });

  it("译文栏的选区（R5-B/B3，translated、没锚到原文）：只给「问 AI / 复制」", async () => {
    const wrapper = openMenu({ translated: true });
    expect(items(wrapper)).toEqual(["问 AI", "复制"]);
    await wrapper.find('[data-testid="ctx-ask"]').trigger("click");
    await wrapper.find('[data-testid="ctx-copy"]').trigger("click");
    expect(wrapper.emitted("ask")).toHaveLength(1);
    expect(wrapper.emitted("copy")).toHaveLength(1);
    // 色板不出现（没锚到原文，底色 / 备注都不给）。
    expect(wrapper.find('[data-testid="ctx-color"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="highlight-palette"]').exists()).toBe(false);
  });

  it("译文栏的选区锚到了原文（R6-B/D3）：问 AI / 复制 / 添加备注 / 添加底色，色板也能开", async () => {
    const wrapper = openMenu({ translated: true, translatedMapped: true, overHighlight: true });
    expect(items(wrapper)).toEqual(["问 AI", "复制", "添加备注", "添加底色", "清除底色"]);
    await wrapper.find('[data-testid="ctx-note"]').trigger("click");
    await wrapper.find('[data-testid="ctx-color"]').trigger("click");
    expect(wrapper.emitted("note")).toHaveLength(1);
    // 色板开得出（底色锚到对应原文）。
    expect(wrapper.find('[data-testid="highlight-palette"]').exists()).toBe(true);
    await wrapper.find('[data-testid="hl-pink"]').trigger("click");
    expect(wrapper.emitted("color")).toEqual([["pink"]]);
  });

  it("「添加底色」点开旁边的四色色板；选一色发出 color", async () => {
    const wrapper = openMenu();
    expect(wrapper.find('[data-testid="highlight-palette"]').exists()).toBe(false);
    await wrapper.find('[data-testid="ctx-color"]').trigger("click");
    expect(
      wrapper
        .findAll('[data-testid="highlight-palette"] .swatch')
        .map((swatch) => swatch.attributes("data-hl")),
    ).toEqual(["yellow", "green", "blue", "pink"]);
    expect(wrapper.find('[data-testid="ctx-color"]').classes()).toContain("is-open");
    // 再点一下收起。
    await wrapper.find('[data-testid="ctx-color"]').trigger("click");
    expect(wrapper.find('[data-testid="highlight-palette"]').exists()).toBe(false);
    await wrapper.find('[data-testid="ctx-color"]').trigger("click");
    await wrapper.find('[data-testid="hl-blue"]').trigger("click");
    expect(wrapper.emitted("color")).toEqual([["blue"]]);
  });

  it("选区压到了已有底色：多一项「清除底色」", async () => {
    const wrapper = openMenu({ overHighlight: true });
    expect(items(wrapper)).toEqual([
      "翻译",
      "解释",
      "问 AI",
      "复制",
      "添加备注",
      "添加底色",
      "清除底色",
    ]);
    await wrapper.find('[data-testid="ctx-clear-highlight"]').trigger("click");
    expect(wrapper.emitted("clearHighlight")).toHaveLength(1);
  });
});

describe("SelectionContextMenu：摆放与关闭", () => {
  it("摆在右键的位置；贴着视口右边 / 下边时往回收（内容不伸出显示范围）", async () => {
    vi.stubGlobal("innerWidth", 1280);
    vi.stubGlobal("innerHeight", 800);
    try {
      const middle = openMenu({ x: 300, y: 200 });
      await flushPromises();
      expect(middle.find('[data-testid="selection-context-menu"]').attributes("style")).toContain(
        "left: 300px",
      );
      expect(middle.find('[data-testid="selection-context-menu"]').attributes("style")).toContain(
        "top: 200px",
      );
      middle.unmount();

      // 菜单 200×170、色板 100×40：右键在右下角，菜单收进来；色板右边放不下，放到菜单左边。
      vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
        this: HTMLElement,
      ) {
        return this.classList.contains("hl-pop") ? 100 : 200;
      });
      vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
        this: HTMLElement,
      ) {
        return this.classList.contains("hl-pop") ? 40 : 170;
      });
      const corner = openMenu({ x: 1270, y: 790 });
      await flushPromises();
      const menu = corner.find('[data-testid="selection-context-menu"]');
      expect(menu.attributes("style")).toContain("left: 1072px"); // 1280 - 200 - 8
      expect(menu.attributes("style")).toContain("top: 622px"); // 800 - 170 - 8
      await corner.find('[data-testid="ctx-color"]').trigger("click");
      await flushPromises();
      expect(corner.find('[data-testid="highlight-palette"]').attributes("style")).toContain(
        "left: 960px",
      ); // 1072 - 12 - 100
      corner.unmount();

      // 右边放得下：色板贴在菜单右边、与菜单顶对齐（原型的摆法）。
      const roomy = openMenu({ x: 100, y: 100 });
      await flushPromises();
      await roomy.find('[data-testid="ctx-color"]').trigger("click");
      await flushPromises();
      const paletteStyle = roomy.find('[data-testid="highlight-palette"]').attributes("style");
      expect(paletteStyle).toContain("left: 312px"); // 100 + 200 + 12
      expect(paletteStyle).toContain("top: 100px");
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("点菜单外面 / Esc / 别处滚动：发 close；点菜单里面、菜单自己滚动不算", async () => {
    const wrapper = openMenu();
    wrapper
      .find('[data-testid="ctx-translate"]')
      .element.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await flushPromises();
    expect(wrapper.emitted("close")).toBeUndefined();

    wrapper
      .find('[data-testid="selection-context-menu"]')
      .element.dispatchEvent(new Event("scroll"));
    await flushPromises();
    expect(wrapper.emitted("close")).toBeUndefined();

    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await flushPromises();
    expect(wrapper.emitted("close")).toHaveLength(1);

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(wrapper.emitted("close")).toHaveLength(2);

    // 正文滚动（事件从滚动区冒到 document）：关掉。
    document.dispatchEvent(new Event("scroll"));
    await flushPromises();
    expect(wrapper.emitted("close")).toHaveLength(3);
  });
});
