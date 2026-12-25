import { describe, expect, it } from "vitest";
import { createLocator, type PagePosition } from "../locate";
import type { PageTextIndex } from "../text";

/**
 * 三页的信纸纸（高 792）：第 1 页两段，第 2 页一段，第 3 页整页是图（没有文字）。
 * top 是 PDF 用户空间的纵坐标：越靠上数值越大。
 */
const pages: PageTextIndex[] = [
  {
    text: "First paragraph.\n\nSecond paragraph.",
    anchors: [
      { offset: 0, top: 700 },
      { offset: 18, top: 500 },
    ],
  },
  { text: "Third paragraph.", anchors: [{ offset: 0, top: 720 }] },
  { text: "", anchors: [] },
];
const bounds = [
  { top: 792, bottom: 0 },
  { top: 792, bottom: 0 },
  { top: 792, bottom: 0 },
];
const segments = ["First paragraph.", "Second paragraph.", "Third paragraph."];

describe("createLocator：全文与页的范围", () => {
  it("全文与整篇翻译送出去的文本一致；一共几页", () => {
    const locator = createLocator(pages, bounds, segments);
    expect(locator.fullText).toBe("First paragraph.\n\nSecond paragraph.\n\nThird paragraph.");
    expect(locator.pageCount).toBe(3);
  });

  it("空页不占全文的位置", () => {
    const locator = createLocator(pages, bounds, segments);
    // 第 3 页（整页是图）落在第 3 段里，而不是凭空多出一段
    expect(locator.segmentAt({ page: 3, top: 400 })).toBe(2);
  });
});

describe("createLocator：第几段 → 页面位置", () => {
  it("按段落在全文里的偏移找到页和高度", () => {
    const locator = createLocator(pages, bounds, segments);
    expect(locator.segmentPosition(0)).toEqual({ page: 1, top: 700 });
    expect(locator.segmentPosition(1)).toEqual({ page: 1, top: 500 });
    expect(locator.segmentPosition(2)).toEqual({ page: 2, top: 720 });
    expect(locator.segmentPosition(3)).toBeNull();
  });

  it("后端把超长段落按句子重新打包过（空白和全文不同）：靠开头一截照样找得到", () => {
    const packed: PageTextIndex[] = [
      {
        text: "Sentence one.\nSentence two.\nSentence three.",
        anchors: [{ offset: 0, top: 600 }],
      },
    ];
    const locator = createLocator(
      packed,
      [bounds[0]],
      ["Sentence one. Sentence two.", "Sentence three."],
    );
    expect(locator.segmentPosition(0)).toEqual({ page: 1, top: 600 });
    // 第二段从这一段的中间开始：同一页、同一个段落开头
    expect(locator.segmentPosition(1)).toEqual({ page: 1, top: 600 });
  });

  it("全文里找不到的段（全文变了）：顺着上一段的位置往下估，只往后、不乱跳", () => {
    const locator = createLocator(pages, bounds, ["不存在的段落", "Third paragraph."]);
    expect(locator.segmentPosition(0)).toEqual({ page: 1, top: 700 });
    expect(locator.segmentPosition(1)).toEqual({ page: 2, top: 720 });
  });
});

describe("createLocator：页面位置 → 第几段", () => {
  const locator = createLocator(pages, bounds, segments);

  it.each([
    ["页首（第一段之前）算第一段", { page: 1, top: 780 }, 0],
    ["第一段中间", { page: 1, top: 650 }, 0],
    ["第二段开头", { page: 1, top: 500 }, 1],
    ["第二段下方空白", { page: 1, top: 200 }, 1],
    ["第 2 页", { page: 2, top: 720 }, 2],
    ["第 2 页下方", { page: 2, top: 100 }, 2],
    ["整页是图的第 3 页", { page: 3, top: 400 }, 2],
  ])("%s", (_name, position, expected) => {
    expect(locator.segmentAt(position as PagePosition)).toBe(expected);
  });

  it("不存在的页：null；还没有段落：null", () => {
    expect(locator.segmentAt({ page: 9, top: 0 })).toBeNull();
    expect(createLocator(pages, bounds, []).segmentAt({ page: 1, top: 700 })).toBeNull();
  });

  it("每一段的位置反过来都落回这一段", () => {
    for (let i = 0; i < segments.length; i += 1) {
      const position = locator.segmentPosition(i);
      expect(position).not.toBeNull();
      expect(locator.segmentAt(position as PagePosition)).toBe(i);
    }
  });
});

describe("createLocator：页面元素上的像素 → 页面位置", () => {
  const locator = createLocator(pages, bounds, segments);

  it("按缩放换算：离页面顶端越远，top 越小", () => {
    expect(locator.positionOf(1, 0, 1)).toEqual({ page: 1, top: 792 });
    expect(locator.positionOf(1, 396, 0.5)).toEqual({ page: 1, top: 0 });
    expect(locator.positionOf(2, 72, 1)).toEqual({ page: 2, top: 720 });
  });

  it("没有页面范围或缩放为 0 时算不了", () => {
    expect(createLocator(pages, [undefined], segments).positionOf(1, 10, 1)).toBeNull();
    expect(locator.positionOf(1, 10, 0)).toBeNull();
  });
});
