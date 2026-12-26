import { afterEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, mount, type VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import AnnotationBox from "../AnnotationBox.vue";
import type { NoteRecord } from "../../../api/annotations";

enableAutoUnmount(afterEach);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

const note = (overrides: Partial<NoteRecord> = {}): NoteRecord => ({
  id: 5,
  paperId: 7,
  page: 1,
  anchorType: "position",
  posX: 0.25,
  posY: 0.1,
  color: "#ffd54a",
  content: "这一段的思路要记住",
  textStart: null,
  textEnd: null,
  textQuote: "",
  createdAt: "",
  ...overrides,
});

/** 假页面：1000×500。备注框靠父图层的尺寸把像素位移换算成比例。 */
function stubPageRect(width = 1000, height = 500) {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    left: 0,
    top: 0,
    width,
    height,
    right: width,
    bottom: height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect);
}

function mountBox(
  noteRecord: NoteRecord,
  props: {
    editing?: boolean;
    highlight?: boolean;
    escapeSaves?: boolean;
    placeholder?: string;
  } = {},
) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  return mount(AnnotationBox, {
    props: {
      note: noteRecord,
      editing: props.editing ?? false,
      highlight: props.highlight ?? false,
      escapeSaves: props.escapeSaves ?? false,
      ...(props.placeholder === undefined ? {} : { placeholder: props.placeholder }),
    },
    attachTo: host,
  });
}

/** 当前锚点（相对页面的比例坐标）。 */
function anchor(box: VueWrapper): [number, number] {
  const [x, y] = (box.attributes("data-anchor") ?? "").split(",").map(Number);
  return [x, y];
}

const pointer = (type: string, x: number, y: number) =>
  new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true });

/** 在头部按住、移动、松开。 */
async function drag(box: VueWrapper, from: [number, number], to: [number, number]) {
  box.find('[data-testid="note-head"]').element.dispatchEvent(pointer("pointerdown", ...from));
  window.dispatchEvent(pointer("pointermove", ...to));
  await nextTick();
  window.dispatchEvent(pointer("pointerup", ...to));
  await nextTick();
}

describe("AnnotationBox：按比例定位与显示", () => {
  it("锚点是相对页面的百分比；页面尺寸变了比例不动", () => {
    stubPageRect();
    const box = mountBox(note());
    expect(anchor(box)).toEqual([0.25, 0.1]);
    // 框是固定像素宽、不跟着缩放：用 CSS 钳住，贴边时也留在页面内。
    //（jsdom 的 CSSOM 会把 min() 里多余的 calc() 省掉，所以只比关键片段。）
    expect(box.attributes("style")).toContain("left: max(0px, min(25%");
    expect(box.attributes("style")).toContain("206px");
    expect(box.attributes("style")).toContain("top: min(10%");
    expect(box.attributes("style")).toContain("64px");
    // 备注颜色经 CSS 变量给边框和底色用。
    expect(box.attributes("style")).toContain("--note-color: #ffd54a");

    stubPageRect(612, 792);
    const zoomed = mountBox(note({ id: 6 }));
    expect(anchor(zoomed)).toEqual([0.25, 0.1]);
  });

  it("空备注显示占位文字，有内容显示内容；点击正文发出 edit", async () => {
    stubPageRect();
    const box = mountBox(note());
    expect(box.find('[data-testid="note-body"]').text()).toContain("这一段的思路要记住");
    await box.find('[data-testid="note-body"]').trigger("click");
    expect(box.emitted("edit")).toHaveLength(1);

    const empty = mountBox(note({ content: "", id: 6 }));
    expect(empty.find('[data-testid="note-body"]').text()).toContain("（空备注）");
  });

  it("头部按钮：编辑；点击不会穿透到页面", async () => {
    stubPageRect();
    const box = mountBox(note());
    const pageClicks: Event[] = [];
    document.addEventListener("click", (event) => pageClicks.push(event));

    await box.find('[data-testid="note-edit"]').trigger("click");
    expect(box.emitted("edit")).toHaveLength(1);
    // 备注框内外的两层都拦了 click（框身 @click.stop + 按钮 .stop），页面收不到。
    await box.find(".note-head").trigger("click");
    await box.find(".note-box").trigger("click");
    expect(pageClicks).toHaveLength(0);
  });

  it("删除要点两下：第一下只是提示，3 秒内再点一下才真删；超时后重新计数", async () => {
    stubPageRect();
    vi.useFakeTimers();
    const box = mountBox(note());
    const remove = box.find('[data-testid="note-delete"]');

    await remove.trigger("click");
    expect(box.emitted("remove")).toBeUndefined();
    expect(remove.text()).toBe("删除？");

    vi.advanceTimersByTime(3100);
    await nextTick();
    expect(remove.text()).toBe("×");

    await remove.trigger("click");
    await remove.trigger("click");
    expect(box.emitted("remove")).toHaveLength(1);
  });
});

describe("AnnotationBox：编辑", () => {
  it("进入编辑即聚焦到正文末尾；Enter 保存并结束", async () => {
    stubPageRect();
    const box = mountBox(note(), { editing: true });
    await nextTick();
    const text = box.find('[data-testid="note-text"]');
    const textarea = text.element as HTMLTextAreaElement;
    expect(document.activeElement).toBe(textarea);
    expect(textarea.value).toBe("这一段的思路要记住");
    expect(textarea.selectionStart).toBe(textarea.value.length);

    await text.setValue("改一下");
    await text.trigger("keydown", { key: "Enter" });
    expect(box.emitted("save")?.[0]).toEqual(["改一下"]);
    expect(box.emitted("done")).toHaveLength(1);
    // WebKit 卸载聚焦中的输入框时会补发一次 blur：收尾之后不能再保存一遍。
    await text.trigger("blur");
    expect(box.emitted("save")).toHaveLength(1);
    expect(box.emitted("done")).toHaveLength(1);
  });

  it("由显示态进入编辑时同样带着现有内容并聚焦", async () => {
    stubPageRect();
    const box = mountBox(note());
    expect(box.find('[data-testid="note-text"]').exists()).toBe(false);
    await box.setProps({ editing: true });
    await nextTick();
    const textarea = box.find('[data-testid="note-text"]').element as HTMLTextAreaElement;
    expect(document.activeElement).toBe(textarea);
    expect(textarea.value).toBe("这一段的思路要记住");
  });

  it("Shift+Enter 换行不保存", async () => {
    stubPageRect();
    const box = mountBox(note({ content: "第一行" }), { editing: true });
    await nextTick();
    const text = box.find('[data-testid="note-text"]');
    await text.trigger("keydown", { key: "Enter", shiftKey: true });
    expect(box.emitted("save")).toBeUndefined();
    expect(box.emitted("done")).toBeUndefined();
    expect(box.find('[data-testid="note-text"]').exists()).toBe(true);
  });

  it("Esc 取消不保存；失焦保存改过的内容，没改不发 save", async () => {
    stubPageRect();
    const box = mountBox(note({ content: "在" }), { editing: true });
    await nextTick();
    const text = box.find('[data-testid="note-text"]');
    await text.setValue("改成别的");
    await text.trigger("keydown", { key: "Escape" });
    expect(box.emitted("done")).toHaveLength(1);
    expect(box.emitted("save")).toBeUndefined();
    await text.trigger("blur");
    expect(box.emitted("save")).toBeUndefined();

    const second = mountBox(note({ content: "在", id: 6 }), { editing: true });
    await nextTick();
    await second.find('[data-testid="note-text"]').setValue("失焦保存");
    await second.find('[data-testid="note-text"]').trigger("blur");
    expect(second.emitted("save")?.[0]).toEqual(["失焦保存"]);
    expect(second.emitted("done")).toHaveLength(1);

    const untouched = mountBox(note({ content: "在", id: 7 }), { editing: true });
    await nextTick();
    await untouched.find('[data-testid="note-text"]').trigger("blur");
    expect(untouched.emitted("save")).toBeUndefined();
    expect(untouched.emitted("done")).toHaveLength(1);
  });

  it("编辑时上方一排色点，点一个发出 recolor", async () => {
    stubPageRect();
    const box = mountBox(note(), { editing: true });
    const swatches = box.findAll(".note-swatch");
    expect(swatches).toHaveLength(4);
    // 按下色点不抢焦点（否则输入框先失焦保存，编辑态就结束了）。
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    swatches[2].element.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    await swatches[2].trigger("click");
    expect(box.emitted("recolor")?.[0]).toEqual(["#90caf9"]);
    expect(box.emitted("done")).toBeUndefined();
  });

  it("编辑中点删除：发出 remove，之后补发的 blur 不会去保存一条已删除的备注", async () => {
    stubPageRect();
    const box = mountBox(note(), { editing: true });
    await nextTick();
    const text = box.find('[data-testid="note-text"]');
    await text.setValue("还没保存的改动");
    await box.find('[data-testid="note-delete"]').trigger("click");
    await box.find('[data-testid="note-delete"]').trigger("click");
    await text.trigger("blur");
    expect(box.emitted("remove")).toHaveLength(1);
    expect(box.emitted("save")).toBeUndefined();
  });

  it("编辑中不响应拖动", async () => {
    stubPageRect();
    const box = mountBox(note(), { editing: true });
    await nextTick();
    await drag(box, [100, 100], [200, 150]);
    expect(box.emitted("moved")).toBeUndefined();
    expect(anchor(box)).toEqual([0.25, 0.1]);
  });

  it("在头部的编辑/删除按钮上按下指针不起拖", async () => {
    stubPageRect();
    const box = mountBox(note());
    box.find('[data-testid="note-edit"]').element.dispatchEvent(pointer("pointerdown", 100, 100));
    window.dispatchEvent(pointer("pointermove", 300, 100));
    window.dispatchEvent(pointer("pointerup", 300, 100));
    await nextTick();
    expect(box.emitted("moved")).toBeUndefined();
    expect(box.classes()).not.toContain("dragging");
  });
});

describe("AnnotationBox：拖动", () => {
  it("按住头部拖动：预览跟着走，松手发出一次 moved（比例坐标）", async () => {
    stubPageRect();
    // 父组件把落点存库后回写 note：框跟到新位置，下一次拖动从新位置起算。
    const record = note({ posX: 0.25, posY: 0.2 });
    const box = mountBox(record);
    const head = box.find('[data-testid="note-head"]');

    head.element.dispatchEvent(pointer("pointerdown", 100, 100));
    window.dispatchEvent(pointer("pointermove", 200, 150));
    await nextTick();
    // 拖动中只是本地预览，还没保存：右移 100px = 10% 页宽，下移 50px = 10% 页高。
    expect(box.emitted("moved")).toBeUndefined();
    expect(box.classes()).toContain("dragging");
    expect(anchor(box)).toEqual([0.35, 0.3]);

    window.dispatchEvent(pointer("pointerup", 200, 150));
    await nextTick();
    expect(box.emitted("moved")?.[0]).toEqual([0.35, 0.3]);
    expect(box.classes()).not.toContain("dragging");
    // 松手后回到库里记的位置，等父组件保存的结果，避免两次赋值之间跳动。
    expect(anchor(box)).toEqual([0.25, 0.2]);

    await box.setProps({ note: { ...record, posX: 0.35, posY: 0.3 } });
    expect(anchor(box)).toEqual([0.35, 0.3]);

    await drag(box, [100, 100], [50, 100]);
    expect(box.emitted("moved")?.[1]).toEqual([0.3, 0.3]);
  });

  it("拖出页面会被钳在边界内", async () => {
    stubPageRect();
    const box = mountBox(note({ posX: 0.9, posY: 0.1 }));
    box.find('[data-testid="note-head"]').element.dispatchEvent(pointer("pointerdown", 100, 100));
    window.dispatchEvent(pointer("pointermove", 900, -400));
    await nextTick();
    expect(anchor(box)).toEqual([1, 0]);
    window.dispatchEvent(pointer("pointerup", 900, -400));
    await nextTick();
    expect(box.emitted("moved")?.[0]).toEqual([1, 0]);
  });

  it("原地点一下（没有位移）不发 moved；松手后不再跟着指针走", async () => {
    stubPageRect();
    const box = mountBox(note());
    await drag(box, [100, 100], [100, 100]);
    expect(box.emitted("moved")).toBeUndefined();
    window.dispatchEvent(pointer("pointermove", 400, 100));
    await nextTick();
    expect(anchor(box)).toEqual([0.25, 0.1]);
  });

  it("备注框卸载时清掉拖动监听", async () => {
    stubPageRect();
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const box = mountBox(note());
    box.find('[data-testid="note-head"]').element.dispatchEvent(pointer("pointerdown", 100, 100));
    const added = addSpy.mock.calls.map((call) => call[0]);
    expect(added).toEqual(["pointermove", "pointerup"]);

    box.unmount();
    const removed = removeSpy.mock.calls.map((call) => call[0]);
    expect(removed).toEqual(["pointermove", "pointerup"]);
  });
});

describe("AnnotationBox：新备注的草稿（M7 F4）", () => {
  const mountDraft = (placeholder?: string) =>
    mountBox(note({ id: -1, content: "" }), {
      editing: true,
      escapeSaves: true,
      ...(placeholder === undefined ? {} : { placeholder }),
    });
  const textOf = (box: VueWrapper) => box.find('[data-testid="note-text"]');

  it("Esc 也保存；没写内容时只结束，不发 save", async () => {
    const box = mountDraft();
    const text = textOf(box);
    await text.setValue("随手记一句");
    await text.trigger("keydown", { key: "Escape" });
    expect(box.emitted("save")?.[0]).toEqual(["随手记一句"]);
    expect(box.emitted("done")).toHaveLength(1);

    const empty = mountDraft();
    await textOf(empty).trigger("keydown", { key: "Escape" });
    expect(empty.emitted("save")).toBeUndefined();
    expect(empty.emitted("done")).toHaveLength(1);
  });

  it("占位文字可以换成草稿用的说法", () => {
    const box = mountDraft("写点备注…（Enter 或点别处保存）");
    expect(textOf(box).attributes("placeholder")).toBe("写点备注…（Enter 或点别处保存）");
  });

  it("输入法组字时的回车 / Esc 是给输入法的：不保存也不结束", async () => {
    const box = mountDraft();
    const text = textOf(box);
    await text.setValue("zhong wen");
    await text.trigger("keydown", { key: "Enter", isComposing: true });
    await text.trigger("keydown", { key: "Escape", isComposing: true });
    // WebKit 在组字结束的那一下回车上不带 isComposing，只留 keyCode 229。
    await text.trigger("keydown", { key: "Enter", keyCode: 229 });
    expect(box.emitted("save")).toBeUndefined();
    expect(box.emitted("done")).toBeUndefined();
  });

  it("收尾过一次之后按键不再算数；保存失败时父组件调 rearm()，可以接着再存", async () => {
    const box = mountDraft();
    const text = textOf(box);
    await text.setValue("第一次");
    await text.trigger("keydown", { key: "Enter" });
    expect(box.emitted("save")).toHaveLength(1);

    // 已经收尾：之后的 Enter / 失焦不会重复保存。
    await text.setValue("第二次");
    await text.trigger("keydown", { key: "Enter" });
    await text.trigger("blur");
    expect(box.emitted("save")).toHaveLength(1);

    (box.vm as unknown as { rearm: () => void }).rearm();
    await text.trigger("keydown", { key: "Enter" });
    expect(box.emitted("save")?.[1]).toEqual(["第二次"]);
  });
});
