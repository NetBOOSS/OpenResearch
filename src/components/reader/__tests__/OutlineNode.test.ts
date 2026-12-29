import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import OutlineNode, { type OutlineNavItem } from "../OutlineNode.vue";

/** 一条书签；children 默认为空。 */
function item(title: string, pageNumber: number | null = 2): OutlineNavItem {
  return { title, pageNumber, children: [] };
}

/** 按钮里各行（从上到下）的类名与文字。 */
function rowsOf(button: Element) {
  return [...button.querySelectorAll("span")].map((span) => ({
    zh: span.classList.contains("outline-title-zh"),
    text: span.textContent?.trim() ?? "",
  }));
}

function mountNode(
  node: OutlineNavItem,
  props: { zhOf?: (item: OutlineNavItem) => string; zhFirst?: boolean } = {},
) {
  return mount(OutlineNode, { props: { item: node, depth: 0, ...props } });
}

const ZH: Record<string, string> = {
  Introduction: "1 引言",
  "1.1 Motivation": "1.1 动机",
};

describe("OutlineNode：双语行的主次（五期 P5B2/D2 + D2b）", () => {
  it("常驻书签栏：英文行在上、中文小字在下（现状不变），按钮不带主次互换的类", () => {
    const wrapper = mountNode(item("Introduction"), { zhOf: (entry) => ZH[entry.title] ?? "" });
    const button = wrapper.find("button").element;
    expect(rowsOf(button)).toEqual([
      { zh: false, text: "Introduction" },
      { zh: true, text: "1 引言" },
    ]);
    expect(button.classList.contains("is-zh-first")).toBe(false);
    expect(button.dataset.hasZh).toBe("true");
  });

  it("浮层（zhFirst）：中文行在上，英文小字在下，按钮带 is-zh-first（样式据此互换主次）", () => {
    const wrapper = mountNode(item("Introduction"), {
      zhOf: (entry) => ZH[entry.title] ?? "",
      zhFirst: true,
    });
    const button = wrapper.find("button").element;
    expect(rowsOf(button)).toEqual([
      { zh: true, text: "1 引言" },
      { zh: false, text: "Introduction" },
    ]);
    expect(button.classList.contains("is-zh-first")).toBe(true);
    // 中文行还是那一行（testid 不变）：读覆盖率的脚本与截图口径照旧。
    expect(wrapper.find('[data-testid="outline-title-zh"]').text()).toBe("1 引言");
  });

  it("没有中文名的行：zhFirst 也只有英文一行，不带主次互换的类", () => {
    const wrapper = mountNode(item("No Translation For This"), { zhFirst: true });
    const button = wrapper.find("button").element;
    expect(rowsOf(button)).toEqual([{ zh: false, text: "No Translation For This" }]);
    expect(button.classList.contains("is-zh-first")).toBe(false);
    expect(button.dataset.hasZh).toBe("false");
  });

  it("子书签跟着换：浮层里每一级都是中文在上；常驻时每一级都是英文在上", () => {
    const tree: OutlineNavItem = {
      title: "Introduction",
      pageNumber: 1,
      children: [item("1.1 Motivation")],
    };
    const zhOf = (entry: OutlineNavItem) => ZH[entry.title] ?? "";
    const floating = mountNode(tree, { zhOf, zhFirst: true });
    const docked = mountNode(tree, { zhOf });

    const orderOf = (wrapper: ReturnType<typeof mountNode>) =>
      wrapper.findAll("button").map((button) => rowsOf(button.element).map((row) => row.zh));
    expect(orderOf(floating)).toEqual([
      [true, false],
      [true, false],
    ]);
    expect(orderOf(docked)).toEqual([
      [false, true],
      [false, true],
    ]);
    expect(floating.findAll("button.is-zh-first")).toHaveLength(2);
  });

  it("点击照常派发 navigate（中文在上也一样）；悬停提示仍是英文 · 中文", async () => {
    const wrapper = mountNode(item("Introduction", 5), {
      zhOf: (entry) => ZH[entry.title] ?? "",
      zhFirst: true,
    });
    expect(wrapper.find("button").attributes("title")).toBe("Introduction · 1 引言（跳到第 5 页）");
    await wrapper.find("button").trigger("click");
    expect(wrapper.emitted("navigate")).toEqual([[5]]);
  });
});
