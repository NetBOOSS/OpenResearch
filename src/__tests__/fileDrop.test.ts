import { describe, expect, it } from "vitest";
import { hitTestFileDrop, toCssPoint } from "../fileDrop";

function elementWith(closest: Record<string, object | null>): Element {
  return {
    closest: (selector: string) => closest[selector] ?? null,
  } as unknown as Element;
}

describe("fileDrop：系统文件拖放的光标命中", () => {
  it("光标落在目录行上 → 命中该目录", () => {
    const target = hitTestFileDrop({ x: 10, y: 20 }, "library", () =>
      elementWith({ "[data-collection-id]": { dataset: { collectionId: "4" } } }),
    );
    expect(target).toEqual({ zone: "library", collectionId: 4 });
  });

  it("光标落在聊天输入框上 → 交给输入框，不导入", () => {
    const target = hitTestFileDrop({ x: 10, y: 20 }, "library", () =>
      elementWith({ ".chat-composer": {} }),
    );
    expect(target).toEqual({ zone: "chat", collectionId: null });
  });

  it("首页 → home；聊天视图 → ignore；文献库其余位置 → library", () => {
    expect(hitTestFileDrop({ x: 1, y: 1 }, "home", () => null)).toEqual({
      zone: "home",
      collectionId: null,
    });
    expect(hitTestFileDrop({ x: 1, y: 1 }, "chat", () => null)).toEqual({
      zone: "ignore",
      collectionId: null,
    });
    expect(hitTestFileDrop({ x: 1, y: 1 }, "library", () => null)).toEqual({
      zone: "library",
      collectionId: null,
    });
  });

  it("Tauri 给的是物理像素：按 devicePixelRatio 换算成 CSS 像素", () => {
    expect(toCssPoint({ x: 200, y: 100 }, 2)).toEqual({ x: 100, y: 50 });
    expect(toCssPoint({ x: 200, y: 100 }, 1)).toEqual({ x: 200, y: 100 });
  });
});
