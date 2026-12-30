import { afterEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { nextTick } from "vue";
import type { NoteRecord } from "../../../api/annotations";
import NoteEditor from "../NoteEditor.vue";
import NoteFlag from "../NoteFlag.vue";
import NoteHoverCard from "../NoteHoverCard.vue";
import NotePin from "../NotePin.vue";

// 三期 R4/T5：图钉、行尾角标、悬停预览卡、输入浮层（原型 page-7 的备注件）。
enableAutoUnmount(afterEach);
afterEach(() => {
  document.body.innerHTML = "";
});

function note(overrides: Partial<NoteRecord> = {}): NoteRecord {
  return {
    id: 5,
    paperId: 7,
    page: 4,
    anchorType: "position",
    posX: 0.25,
    posY: 0.2,
    color: "",
    content: "这个图的实验设置回头和 5.2 节对照。",
    textStart: null,
    textEnd: null,
    textQuote: "",
    side: "original",
    createdAt: "2025-12-24 07:02:00",
    ...overrides,
  };
}

/** 图钉 / 角标的父元素：页面上的备注图层（图钉按它的尺寸换算拖动位移）。 */
interface PinProps {
  note: NoteRecord;
  highlight: boolean;
  editing?: boolean;
}

function mountInLayer(props: PinProps) {
  const layer = document.createElement("div");
  layer.setAttribute("data-testid", "annotation-layer-4");
  document.body.appendChild(layer);
  const wrapper = mount(NotePin, { props, attachTo: layer });
  // @vue/test-utils 会在 layer 里再套一个 div 才挂组件：尺寸给组件真正的父元素。
  (wrapper.element.parentElement as HTMLElement).getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 1000, height: 500 }) as DOMRect;
  return wrapper;
}

const pointer = (type: string, x: number, y: number) =>
  new MouseEvent(type, { clientX: x, clientY: y, bubbles: true });

describe("NoteHoverCard：备注的悬停预览卡", () => {
  it("内容、到分钟的时间、编辑 / 删除；空备注给占位", async () => {
    const wrapper = mount(NoteHoverCard, { props: { note: note() } });
    expect(wrapper.find('[data-testid="note-pop-text"]').text()).toBe(
      "这个图的实验设置回头和 5.2 节对照。",
    );
    // 时间到分钟（"2025-12-24 15:02" 的样子）；库里是 UTC，显示成本地时间。
    expect(wrapper.find(".note-pop-time").text()).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(wrapper.find('[data-testid="note-pop-pin"]').exists()).toBe(false);

    await wrapper.find('[data-testid="note-pop-edit"]').trigger("click");
    expect(wrapper.emitted("edit")).toHaveLength(1);

    const empty = mount(NoteHoverCard, {
      props: { note: note({ content: "  \n " }), pinned: true },
    });
    expect(empty.find('[data-testid="note-pop-text"]').text()).toBe("（空备注）");
    expect(empty.find('[data-testid="note-pop-pin"]').exists()).toBe(true);
  });

  it("删除要点两下：第一下只是变成「确认删除」，3 秒后再点又回到「删除」", async () => {
    vi.useFakeTimers();
    try {
      const wrapper = mount(NoteHoverCard, { props: { note: note() } });
      const remove = wrapper.find('[data-testid="note-pop-delete"]');
      await remove.trigger("click");
      expect(wrapper.emitted("remove")).toBeUndefined();
      expect(remove.text()).toBe("确认删除");
      vi.advanceTimersByTime(3100);
      await flushPromises();
      expect(remove.text()).toBe("删除");

      await remove.trigger("click");
      await remove.trigger("click");
      expect(wrapper.emitted("remove")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("NotePin：位置备注的图钉", () => {
  const button = (wrapper: ReturnType<typeof mountInLayer>) =>
    wrapper.find('[data-testid="note-pin-button"]');

  it("钉在比例坐标上（中心对准锚点）；旧备注的颜色换成图钉底色，无色就是中性图钉", () => {
    const colored = mountInLayer({
      note: note({ posX: 0.6, posY: 0.8, color: "#90caf9" }),
      highlight: false,
    });
    expect(colored.attributes("data-testid")).toBe("note-pin-5");
    expect(colored.attributes("data-anchor")).toBe("0.6,0.8");
    expect(colored.attributes("style")).toContain("left: 60%");
    expect(colored.attributes("style")).toContain("top: 80%");
    expect(button(colored).classes()).toContain("hl-blue");
    // 靠右：预览卡右缘对齐图钉。
    expect(colored.classes()).not.toContain("at-left-edge");
    expect(colored.find('[data-testid="note-pop-text"]').text()).toContain("5.2 节");

    // 无色：中性的图钉（没有底色类）；靠左（x < 25%）：预览卡改成左缘对齐。
    const plain = mountInLayer({ note: note({ posX: 0.2 }), highlight: false });
    expect(button(plain).classes()).not.toContain("hl-yellow");
    expect(plain.classes()).toContain("at-left-edge");
    expect(plain.attributes("style")).toContain("left: 20%");
  });

  it("没写内容的位置备注：图钉用弱色并说明；跳转过来时闪一下", () => {
    const wrapper = mountInLayer({ note: note({ content: "" }), highlight: true });
    expect(button(wrapper).classes()).toContain("is-empty");
    expect(button(wrapper).attributes("title")).toContain("还没写内容");
    expect(wrapper.classes()).toContain("is-highlight");
  });

  it("点一下进入编辑；输入浮层开着时不再触发，也不叠预览卡", async () => {
    const wrapper = mountInLayer({ note: note(), highlight: false });
    await button(wrapper).trigger("click");
    expect(wrapper.emitted("edit")).toHaveLength(1);

    const editing = mountInLayer({
      note: note(),
      highlight: false,
      editing: true,
    });
    await button(editing).trigger("click");
    expect(editing.emitted("edit")).toBeUndefined();
    expect(editing.find('[data-testid="note-pop"]').exists()).toBe(false);
  });

  it("按住拖动：拖动中只是预览，松手才发新位置；拖完那一下 click 不算编辑", async () => {
    const wrapper = mountInLayer({
      note: note({ posX: 0.1, posY: 0.2 }),
      highlight: false,
    });
    // 图层 1000×500：从 (100,100) 拖到 (150,125)，位移换算成比例 = (+0.05, +0.05)。
    button(wrapper).element.dispatchEvent(pointer("pointerdown", 100, 100));
    window.dispatchEvent(pointer("pointermove", 150, 125));
    await flushPromises();
    expect(wrapper.attributes("data-anchor")).toBe("0.15,0.25");
    expect(wrapper.emitted("moved")).toBeUndefined();
    expect(wrapper.find('[data-testid="note-pop"]').exists()).toBe(false);

    window.dispatchEvent(pointer("pointerup", 150, 125));
    await flushPromises();
    expect(wrapper.emitted("moved")).toEqual([[0.15, 0.25]]);

    await button(wrapper).trigger("click");
    expect(wrapper.emitted("edit")).toBeUndefined();
    await button(wrapper).trigger("click");
    expect(wrapper.emitted("edit")).toHaveLength(1);
  });

  it("没挪出 3px 就松手是点击，不是拖动；拖出页面边缘会收在 0..1 里", async () => {
    const wrapper = mountInLayer({
      note: note({ posX: 0.5, posY: 0.5 }),
      highlight: false,
    });
    button(wrapper).element.dispatchEvent(pointer("pointerdown", 100, 100));
    window.dispatchEvent(pointer("pointermove", 101, 101));
    window.dispatchEvent(pointer("pointerup", 101, 101));
    await flushPromises();
    expect(wrapper.emitted("moved")).toBeUndefined();
    expect(wrapper.attributes("data-anchor")).toBe("0.5,0.5");

    button(wrapper).element.dispatchEvent(pointer("pointerdown", 100, 100));
    window.dispatchEvent(pointer("pointermove", -5000, 9000));
    await flushPromises();
    expect(wrapper.attributes("data-anchor")).toBe("0,1");
    window.dispatchEvent(pointer("pointerup", -5000, 9000));
    await flushPromises();
    expect(wrapper.emitted("moved")).toEqual([[0, 1]]);
  });

  it("预览卡上的编辑 / 删除往上发；点卡片不触发编辑", async () => {
    const wrapper = mountInLayer({ note: note({ posX: 0.6 }), highlight: false });
    await wrapper.find('[data-testid="note-pop-edit"]').trigger("click");
    expect(wrapper.emitted("edit")).toHaveLength(1);
    await wrapper.find('[data-testid="note-pop-delete"]').trigger("click");
    await wrapper.find('[data-testid="note-pop-delete"]').trigger("click");
    expect(wrapper.emitted("remove")).toHaveLength(1);
  });
});

describe("NoteFlag：文字备注的行尾角标", () => {
  const props = {
    note: note({ anchorType: "text" as const, textStart: 3, textEnd: 15 }),
    x: 212,
    y: 96,
    highlight: false,
  };

  it("按父组件量的位置摆在选区行尾；点一下发 locate", async () => {
    const wrapper = mount(NoteFlag, { props });
    expect(wrapper.attributes("data-testid")).toBe("note-flag-5");
    expect(wrapper.attributes("style")).toContain("left: 212px");
    expect(wrapper.attributes("style")).toContain("top: 96px");
    expect(wrapper.attributes("data-position")).toBe("212,96");
    expect(wrapper.classes()).not.toContain("align-right");
    expect(wrapper.classes()).not.toContain("at-bottom");

    // 靠页面右缘 / 贴着页顶：预览卡右缘对齐、放下面。
    const edge = mount(NoteFlag, {
      props: { ...props, below: true, align: "right" },
    });
    expect(edge.classes()).toContain("align-right");
    expect(edge.classes()).toContain("at-bottom");
    expect(wrapper.find('[data-testid="note-pop-pin"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="note-pop-text"]').text()).toContain("5.2 节");

    await wrapper.find('[data-testid="note-flag-button"]').trigger("click");
    expect(wrapper.emitted("locate")).toHaveLength(1);
    expect(wrapper.emitted("edit")).toBeUndefined();
  });

  it("预览卡上的编辑 / 删除；浮层开着时不叠预览卡；跳转过来时闪一下", async () => {
    const wrapper = mount(NoteFlag, { props: { ...props, highlight: true } });
    expect(wrapper.classes()).toContain("is-highlight");
    await wrapper.find('[data-testid="note-pop-edit"]').trigger("click");
    expect(wrapper.emitted("edit")).toHaveLength(1);
    await wrapper.find('[data-testid="note-pop-delete"]').trigger("click");
    await wrapper.find('[data-testid="note-pop-delete"]').trigger("click");
    expect(wrapper.emitted("remove")).toHaveLength(1);

    const editing = mount(NoteFlag, { props: { ...props, editing: true } });
    expect(editing.find('[data-testid="note-pop"]').exists()).toBe(false);
  });
});

describe("NoteEditor：备注输入浮层", () => {
  const text = (wrapper: ReturnType<typeof mount>) => wrapper.find('[data-testid="note-text"]');

  it("标题是「添加备注 · 第 N 页」（位置备注多「· 位置」）；一挂载焦点就在输入框里；色板在场", async () => {
    const wrapper = mount(NoteEditor, {
      props: { page: 4, initial: "旧内容" },
      attachTo: document.body,
    });
    await nextTick();
    expect(wrapper.find(".np-title").text()).toBe("添加备注 · 第 4 页");
    expect((text(wrapper).element as HTMLTextAreaElement).value).toBe("旧内容");
    expect(document.activeElement).toBe(text(wrapper).element);
    expect(wrapper.find(".np-textarea").exists()).toBe(true);
    // v0.4.3/B：默认带预设色板行（无色 + 六色）。
    expect(wrapper.find('[data-testid="note-colors"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-testid^="note-color-"]')).toHaveLength(7);
    expect(wrapper.find(".pop-arrow").classes()).toEqual(["pop-arrow", "at-bottom"]);

    const pin = mount(NoteEditor, {
      props: { page: 2, position: true, placement: "below", align: "left", anchorHalf: 13 },
    });
    expect(pin.find(".np-title").text()).toBe("添加备注 · 第 2 页 · 位置");
    expect(pin.find('[data-testid="note-input-pop"]').classes()).toEqual([
      "note-input-pop",
      "is-below",
      "is-left",
    ]);
    expect(pin.find(".pop-arrow").classes()).toEqual(["pop-arrow", "at-top", "arrow-pin"]);
    expect(pin.attributes("style")).toContain("--anchor-half: 13px");
    // 显式关掉 allowColor 时色板行不渲染（如不需要换色的场合）。
    const plain = mount(NoteEditor, { props: { page: 1, allowColor: false } });
    expect(plain.find('[data-testid="note-colors"]').exists()).toBe(false);
  });

  it("initialColor（B3）：编辑已有备注时带入现色——对应色块选中，不动就原色保存", async () => {
    const wrapper = mount(NoteEditor, {
      props: { page: 3, initial: "现成的内容", initialColor: "#6fd3c2" },
    });
    const teal = wrapper.find('[data-testid="note-color-nc-teal"]');
    expect(teal.classes()).toContain("is-on");
    expect(wrapper.find('[data-testid="note-color-none"]').classes()).not.toContain("is-on");
    await wrapper.find('[data-testid="note-save"]').trigger("click");
    expect(wrapper.emitted("save")).toEqual([["现成的内容", "#6fd3c2"]]);

    // 旧四色的备注不在预设行里：没有任何一块选中，不动原色就原样发回去。
    const legacy = mount(NoteEditor, { props: { page: 3, initialColor: "#ffd54a" } });
    expect(legacy.find('[data-testid="note-color-none"]').classes()).not.toContain("is-on");
    expect(legacy.findAll(".np-color.is-on")).toHaveLength(0);
    await legacy.find('[data-testid="note-save"]').trigger("click");
    expect(legacy.emitted("save")).toEqual([["", "#ffd54a"]]);
  });

  it("Enter 保存、Shift+Enter 换行、Esc 取消；输入法组字中的回车是上屏", async () => {
    const wrapper = mount(NoteEditor, { props: { page: 1 } });
    await text(wrapper).setValue("第一行");
    await text(wrapper).trigger("keydown", { key: "Enter", shiftKey: true });
    expect(wrapper.emitted("save")).toBeUndefined();

    await text(wrapper).trigger("keydown", { key: "Enter", isComposing: true });
    await text(wrapper).trigger("keydown", { key: "Enter", keyCode: 229 });
    expect(wrapper.emitted("save")).toBeUndefined();

    await text(wrapper).trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("save")).toEqual([["第一行", ""]]);

    await text(wrapper).trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("cancel")).toHaveLength(1);
  });

  it("取消 / 保存 两个按钮", async () => {
    const wrapper = mount(NoteEditor, { props: { page: 1 } });
    await text(wrapper).setValue("写好了");
    await wrapper.find('[data-testid="note-cancel"]').trigger("click");
    expect(wrapper.emitted("cancel")).toHaveLength(1);
    expect(wrapper.emitted("save")).toBeUndefined();

    await wrapper.find('[data-testid="note-save"]').trigger("click");
    expect(wrapper.emitted("save")).toEqual([["写好了", ""]]);
  });

  it("色板（v0.4.3/B）：默认选中「无色」；点色块换选中；保存把选的颜色一起发出来", async () => {
    const wrapper = mount(NoteEditor, { props: { page: 1 } });
    const none = wrapper.find('[data-testid="note-color-none"]');
    expect(none.classes()).toContain("is-on");

    // 点一个预设色：选中态换过去（互斥）。
    await wrapper.find('[data-testid="note-color-nc-teal"]').trigger("click");
    expect(none.classes()).not.toContain("is-on");
    const teal = wrapper.find('[data-testid="note-color-nc-teal"]');
    expect(teal.classes()).toContain("is-on");
    // jsdom 把色值序列化成 rgb()。
    expect(teal.attributes("style")).toContain("background: rgb(111, 211, 194)");

    await text(wrapper).setValue("带色的备注");
    await wrapper.find('[data-testid="note-save"]').trigger("click");
    expect(wrapper.emitted("save")).toEqual([["带色的备注", "#6fd3c2"]]);

    // 换回「无色」再存：颜色跟选择走。
    await wrapper.find('[data-testid="note-color-none"]').trigger("click");
    await wrapper.find('[data-testid="note-save"]').trigger("click");
    expect(wrapper.emitted("save")).toEqual([
      ["带色的备注", "#6fd3c2"],
      ["带色的备注", ""],
    ]);
  });

  it("点别处：写了东西就保存，没写就取消；点浮层里面不算", async () => {
    const wrapper = mount(NoteEditor, { props: { page: 1 }, attachTo: document.body });
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(wrapper.emitted("cancel")).toHaveLength(1);
    expect(wrapper.emitted("save")).toBeUndefined();

    await text(wrapper).setValue("点别处保存");
    // 点在浮层自己的输入框上。
    text(wrapper).element.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(wrapper.emitted("save")).toBeUndefined();
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(wrapper.emitted("save")).toEqual([["点别处保存", ""]]);
  });

  it("正在存库：按钮是「保存中」且点不动，Enter / Esc / 点别处都不再发", async () => {
    const wrapper = mount(NoteEditor, {
      props: { page: 1, initial: "存着的字", saving: true },
      attachTo: document.body,
    });
    expect(wrapper.find('[data-testid="note-save"]').text()).toBe("保存中…");
    expect(wrapper.find('[data-testid="note-save"]').attributes("disabled")).toBeDefined();
    await text(wrapper).trigger("keydown", { key: "Enter" });
    await text(wrapper).trigger("keydown", { key: "Escape" });
    await wrapper.find('[data-testid="note-save"]').trigger("click");
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(wrapper.emitted("save")).toBeUndefined();
    expect(wrapper.emitted("cancel")).toBeUndefined();
  });
});
