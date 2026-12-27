import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type VueWrapper, enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";

/** UTF-8 文本转 base64（btoa 只吃 Latin-1：文件名里有中文，先把字节摊开再编）。 */
const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  prepareImage: vi.fn(),
  readImageFile: vi.fn(),
  /** 组件挂载时向 Tauri 登记的拖放回调（下面 @tauri-apps/api/webview 的替身存它）。 */
  dropHandler: null as ((event: unknown) => void) | null,
}));

vi.mock("../../../api/settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/settings")>();
  return { ...actual, ...mocks };
});

// 缩图要用真的 canvas（jsdom 没有 2D 上下文）：这里换成「认格式、记下文件」的替身；
// 缩图本身的做法在 src/ai/__tests__/imageInput.test.ts 里用假的画布测。
vi.mock("../../../ai/imageInput", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../ai/imageInput")>();
  return { ...actual, prepareImage: mocks.prepareImage };
});

// 读拖进来的图片文件（Tauri 的拖放只给路径）走后端命令：这里给替身。
vi.mock("../../../api/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/agent")>();
  return { ...actual, readImageFile: mocks.readImageFile };
});

// 应用里的系统拖放事件：替身只把回调记下来，用例自己触发。
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: (handler: (event: unknown) => void) => {
      mocks.dropHandler = handler;
      return () => {
        mocks.dropHandler = null;
      };
    },
  }),
}));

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
  mocks.dropHandler = null;
  mocks.prepareImage.mockImplementation(async (blob: Blob) => ({
    mimeType: blob.type,
    data: b64(`${(blob as File).name ?? "blob"}:${blob.size}`),
  }));
  mocks.readImageFile.mockRejectedValue(new Error("读不到这个文件"));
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

/** 一张假图片文件（内容不重要：缩图是替身，只认格式和文件名）。 */
function imageFile(name: string, type = "image/png"): File {
  return new File(["abc"], name, { type });
}

/** 替身缩图给这张文件的 data（与上面 prepareImage 的实现同一算法）。 */
const dataOf = (name: string) => b64(`${name}:3`);

/** 剪贴板的替身：items 里有什么它就报什么。 */
function clipboard(items: Array<{ kind: "file" | "string"; type: string; file?: File }>) {
  return {
    items: items.map((item) => ({
      kind: item.kind,
      type: item.type,
      getAsFile: () => item.file ?? null,
    })),
  };
}

const chipsOf = (wrapper: VueWrapper) => wrapper.findAll('[data-testid="chat-image-chip"]');

describe("ChatComposer：图片的进与出（三期 R5-A/A3）", () => {
  it("粘贴：剪贴板里有图就收成 chip（缩略图是 data URL）；纯文字的粘贴不拦，交给输入框", async () => {
    const { wrapper, store } = await mounted(true);
    const input = wrapper.find('[data-testid="chat-input"]');
    expect(wrapper.find('[data-testid="chat-images"]').exists()).toBe(false);

    const pasted = new Event("paste", { cancelable: true });
    Object.defineProperty(pasted, "clipboardData", {
      value: clipboard([{ kind: "file", type: "image/png", file: imageFile("截图.png") }]),
    });
    input.element.dispatchEvent(pasted);
    await flushPromises();
    expect(pasted.defaultPrevented).toBe(true);
    const chips = chipsOf(wrapper);
    expect(chips).toHaveLength(1);
    expect(chips[0]?.find("img").attributes("src")).toBe(
      `data:image/png;base64,${dataOf("截图.png")}`,
    );
    expect(mocks.prepareImage).toHaveBeenCalledTimes(1);
    expect(store.chat.images).toHaveLength(1);

    const text = new Event("paste", { cancelable: true });
    Object.defineProperty(text, "clipboardData", {
      value: clipboard([{ kind: "string", type: "text/plain" }]),
    });
    input.element.dispatchEvent(text);
    await flushPromises();
    expect(text.defaultPrevented).toBe(false);
    expect(store.chat.images).toHaveLength(1);
  });

  it("HTML5 拖放（不在应用里跑的时候）：图片收下，非图片说明一句；拖着经过时描边，松手收起", async () => {
    const { wrapper, store } = await mounted(true);
    const form = wrapper.find('[data-testid="chat-form"]');
    await form.trigger("dragover");
    expect(form.classes()).toContain("drag-over");
    await form.trigger("drop", {
      dataTransfer: {
        files: [imageFile("a.jpg", "image/jpeg"), imageFile("b.webp", "image/webp")],
      },
    });
    await flushPromises();
    expect(form.classes()).not.toContain("drag-over");
    expect(chipsOf(wrapper)).toHaveLength(2);
    expect(store.chat.images.map((image) => image.mimeType)).toEqual(["image/jpeg", "image/webp"]);

    await form.trigger("drop", {
      dataTransfer: { files: [imageFile("论文.pdf", "application/pdf")] },
    });
    await flushPromises();
    expect(store.chat.error).toContain("对话里只能加图片");
    expect(chipsOf(wrapper)).toHaveLength(2);
  });

  it("「+」选图：点按钮就是点文件框；认不出图片格式的说明一句；选完清空，同一张能连选", async () => {
    const { wrapper, store } = await mounted(true);
    const picker = wrapper.find('[data-testid="chat-image-input"]');
    expect(picker.attributes("accept")).toBe("image/png,image/jpeg,image/webp,image/gif");
    const click = vi
      .spyOn(picker.element as HTMLInputElement, "click")
      .mockImplementation(() => {});
    await wrapper.find('[data-testid="chat-attach"]').trigger("click");
    expect(click).toHaveBeenCalledTimes(1);

    const pick = async (file: File) => {
      Object.defineProperty(picker.element, "files", { value: [file], configurable: true });
      await picker.trigger("change");
      await flushPromises();
    };
    await pick(imageFile("one.png"));
    expect(chipsOf(wrapper)).toHaveLength(1);
    expect((picker.element as HTMLInputElement).value).toBe("");
    await pick(imageFile("one.png"));
    expect(chipsOf(wrapper)).toHaveLength(2);
    await pick(imageFile("x.tiff", "image/tiff"));
    expect(store.chat.error).toContain("对话里只能加图片");
    expect(chipsOf(wrapper)).toHaveLength(2);
  });

  it("chip 上的 × 移除那一张（按下标，不是每次都移第一张）", async () => {
    const { wrapper, store } = await mounted(true);
    await wrapper.find('[data-testid="chat-form"]').trigger("drop", {
      dataTransfer: {
        files: [imageFile("a.png"), imageFile("b.png"), imageFile("c.png")],
      },
    });
    await flushPromises();
    await wrapper.findAll('[data-testid="chat-image-remove"]')[1]?.trigger("click");
    expect(chipsOf(wrapper)).toHaveLength(2);
    expect(store.chat.images.map((image) => image.data)).toEqual([
      dataOf("a.png"),
      dataOf("c.png"),
    ]);
  });

  it("一次最多 4 张：满了再加不进去，说明一声；已有的不受影响", async () => {
    const { wrapper, store } = await mounted(true);
    const files = ["a", "b", "c", "d", "e"].map((name) => imageFile(`${name}.png`));
    await wrapper.find('[data-testid="chat-form"]').trigger("drop", { dataTransfer: { files } });
    await flushPromises();
    expect(chipsOf(wrapper)).toHaveLength(4);
    expect(store.chat.error).toBe("一次最多发 4 张图片，后面的 1 张没有加。");
  });

  it("只带图没写字也能发：占位提示换成「配一句话」，发送钮亮着，回车就叫发送", async () => {
    const { wrapper, store, send } = await mounted(true);
    expect(wrapper.find('[data-testid="chat-send"]').attributes("disabled")).toBeDefined();
    await wrapper.find('[data-testid="chat-form"]').trigger("drop", {
      dataTransfer: { files: [imageFile("a.png")] },
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-input"]').attributes("placeholder")).toBe(
      "配一句话，或直接发送",
    );
    // 确实是「只有图、没有字」。
    expect(store.chat.draft).toBe("");
    expect(store.chat.images).toHaveLength(1);
    expect(wrapper.find('[data-testid="chat-send"]').attributes("disabled")).toBeUndefined();
    await wrapper.find('[data-testid="chat-input"]').trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(send).toHaveBeenCalledTimes(1);
    expect(wrapper.emitted("submitted")).toHaveLength(1);
  });

  it("应用里的系统拖放（Tauri 事件）：落在输入框上的图片路径经后端读成图；落在别处、不是图片的都不收", async () => {
    mocks.readImageFile.mockImplementation(async (path: string) => ({
      mimeType: "image/png",
      data: b64(`read:${path}`),
    }));
    const { wrapper, store } = await mounted(true);
    const drop = mocks.dropHandler;
    expect(drop).not.toBeNull();
    // jsdom 没有排版：输入框的矩形是 (0,0)-(0,0)。(0,0) 算落在上面，(500,500) 不算。
    drop?.({ payload: { type: "enter", paths: ["/tmp/截图.png"], position: { x: 0, y: 0 } } });
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-form"]').classes()).toContain("drag-over");
    drop?.({ payload: { type: "over", position: { x: 500, y: 500 } } });
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-form"]').classes()).not.toContain("drag-over");
    drop?.({ payload: { type: "over", position: { x: 0, y: 0 } } });
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-form"]').classes()).toContain("drag-over");

    drop?.({ payload: { type: "drop", paths: ["/tmp/截图.png"], position: { x: 0, y: 0 } } });
    await flushPromises();
    expect(wrapper.find('[data-testid="chat-form"]').classes()).not.toContain("drag-over");
    expect(mocks.readImageFile).toHaveBeenCalledWith("/tmp/截图.png");
    const chips = chipsOf(wrapper);
    expect(chips).toHaveLength(1);
    // 后端读回来的 base64 换成了 Blob（没有文件名）交给缩图：read:/tmp/截图.png 是 20 个字节。
    const prepared = mocks.prepareImage.mock.calls[0]?.[0] as Blob;
    expect([prepared.type, prepared.size]).toEqual(["image/png", 20]);
    expect(chips[0]?.find("img").attributes("src")).toBe(`data:image/png;base64,${b64("blob:20")}`);

    // 落在输入框之外：不是给这里的，不收也不报错。
    drop?.({ payload: { type: "drop", paths: ["/tmp/别的.png"], position: { x: 500, y: 500 } } });
    await flushPromises();
    expect(chipsOf(wrapper)).toHaveLength(1);
    expect(store.chat.error).toBe("");
    // 落在上面但不是图片：说明一句。
    drop?.({ payload: { type: "drop", paths: ["/tmp/论文.pdf"], position: { x: 0, y: 0 } } });
    expect(store.chat.error).toContain("对话里只能加图片");
    expect(chipsOf(wrapper)).toHaveLength(1);
  });

  it("后端读不了那张图（文件已经不在了）：说明一声，别的照加", async () => {
    mocks.readImageFile.mockImplementation(async (path: string) => {
      if (path.includes("坏的")) {
        throw new Error("读不到这个文件（可能已经被移走或删除）。");
      }
      return { mimeType: "image/png", data: b64(`read:${path}`) };
    });
    const { wrapper, store } = await mounted(true);
    mocks.dropHandler?.({
      payload: {
        type: "drop",
        paths: ["/tmp/坏的.png", "/tmp/好的.png"],
        position: { x: 0, y: 0 },
      },
    });
    await flushPromises();
    expect(chipsOf(wrapper)).toHaveLength(1);
    expect(store.chat.error).toBe("坏的.png：读不到这个文件（可能已经被移走或删除）。");
  });
});
