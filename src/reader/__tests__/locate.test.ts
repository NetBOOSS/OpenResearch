import { describe, expect, it } from "vitest";
import { createLocator, type PagePosition } from "../locate";
import type { PageTextIndex } from "../text";

/**
 * 一个段落：占 top 到 bottom 这么高。纵向是 PDF 用户空间：越靠上数值越大。
 * 一个段落「在线上面」指的是连它最后一行的下沿都比这条线高。
 */
const paragraph = (offset: number, top: number, bottom: number) => ({
  offset,
  top,
  bottom,
});

/**
 * 三页的信纸纸（高 792）：第 1 页两段，第 2 页一段，第 3 页整页是图（没有文字）。
 */
const pages: PageTextIndex[] = [
  {
    text: "First paragraph.\n\nSecond paragraph.",
    anchors: [paragraph(0, 700, 520), paragraph(18, 500, 480)],
  },
  { text: "Third paragraph.", anchors: [paragraph(0, 720, 700)] },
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
        anchors: [paragraph(0, 600, 580)],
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
    ["两段之间的空白：算前一段（读过的那一段）", { page: 1, top: 510 }, 0],
    ["线正好压在第二段第一行的上沿：第二段开始了", { page: 1, top: 500 }, 1],
    ["线正好压在第二段最后一行的下沿：还是第二段", { page: 1, top: 480 }, 1],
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

describe("createLocator：页面位置 → 第几段（版式不是自上而下的时候）", () => {
  /**
   * 一页双栏：左栏 L1–L3，右栏 R1–R3。阅读顺序先排完左栏才排右栏，
   * 所以右栏开头（650）比左栏结尾（520）还高。
   */
  const twoColumns: PageTextIndex = {
    text: "L1.\n\nL2.\n\nL3.\n\nR1.\n\nR2.\n\nR3.",
    anchors: [
      paragraph(0, 700, 640),
      paragraph(5, 620, 540),
      paragraph(10, 520, 300),
      paragraph(15, 650, 600),
      paragraph(20, 630, 400),
      paragraph(25, 380, 100),
    ],
  };
  const names = ["L1.", "L2.", "L3.", "R1.", "R2.", "R3."];
  const L1 = 0;
  const L2 = 1;
  const L3 = 2;
  const R1 = 3;
  const R2 = 4;
  const R3 = 5;
  const at = (top: number) => ({ page: 1, top }) as PagePosition;
  const columns = () => createLocator([twoColumns], [bounds[0]], names);

  it("双栏：每一段都定位在这一页上，右栏开头的位置比左栏结尾还高", () => {
    const locator = columns();
    expect(names.map((_name, index) => locator.segmentPosition(index)?.top)).toEqual([
      700, 620, 520, 650, 630, 380,
    ]);
  });

  it("不知道正读着哪一段：从这一页的第一段（左栏开头）顺着读，左栏读完了才接右栏", () => {
    const locator = columns();
    // 线穿过 L2。
    expect(locator.segmentAt(at(600))).toBe(L2);
    // 线穿过 L3：同一高度的右栏是 R2，不跳过去。
    expect(locator.segmentAt(at(450))).toBe(L3);
    // 线正好压在 L3 最后一行的下沿：L3 还没读完，更不跳过去。
    expect(locator.segmentAt(at(300))).toBe(L3);
    // 线落到了左栏最后一行的下面：接右栏里正被线穿过的那一段。
    expect(locator.segmentAt(at(250))).toBe(R3);
  });

  it("正读着右栏的一段：往上滚、往下滚都留在右栏，不窜回同一高度的左栏", () => {
    const locator = columns();
    // 620 穿过右栏的 R2，同一高度的左栏是 L2：不回去。
    expect(locator.segmentAt(at(620), R2)).toBe(R2);
    expect(locator.segmentAt(at(300), R2)).toBe(R3);
    expect(locator.segmentAt(at(640), R2)).toBe(R1);
    // 右栏读完了：停在右栏最后一段。
    expect(locator.segmentAt(at(80), R2)).toBe(R3);
  });

  it("线退到了右栏第一段的上面：往回走，回到前面正被线穿过（或刚好在线上面）的段落", () => {
    const locator = columns();
    // 670 在 L1（700–640）里面。
    expect(locator.segmentAt(at(670), R1)).toBe(L1);
    // 690 在 L1 和 R1 之间、L1 的第一行下面：还是 L1。
    expect(locator.segmentAt(at(690), R1)).toBe(L1);
  });

  it("正读着左栏的一段：左栏读完了接右栏；接上之后不会又翻回左栏", () => {
    const locator = columns();
    expect(locator.segmentAt(at(580), L2)).toBe(L2);
    expect(locator.segmentAt(at(650), L2)).toBe(L1);
    // 线比这一页第一个段落的起点还高：页首那一段。
    expect(locator.segmentAt(at(730), L2)).toBe(L1);
    // 左栏整个到了线上面：接右栏。
    expect(locator.segmentAt(at(250), L3)).toBe(R3);
    // 接到右栏之后，同样的位置不会又被拉回左栏。
    expect(locator.segmentAt(at(250), R3)).toBe(R3);
    expect(locator.segmentAt(at(620), R2)).toBe(R2);
  });

  it("正读的那一段在别的页上：按这一页的版面找", () => {
    const locator = createLocator(
      [twoColumns, pages[1]!],
      [bounds[0], bounds[1]],
      [...names, "Third paragraph."],
    );
    expect(locator.segmentAt({ page: 2, top: 710 }, R2)).toBe(6);
  });

  it("表格旁绕排正文：线穿过并排的正文时，不会数到表格行上", () => {
    /** 阅读顺序：正文第一段（很长，和表格并排）、表格的两行、正文第二段。 */
    const besideTable: PageTextIndex = {
      text: "Body one.\n\nRow A.\n\nRow B.\n\nBody two.",
      anchors: [
        paragraph(0, 720, 400),
        paragraph(11, 700, 690),
        paragraph(19, 680, 670),
        paragraph(27, 390, 300),
      ],
    };
    const tableNames = ["Body one.", "Row A.", "Row B.", "Body two."];
    const locator = createLocator([besideTable], [bounds[0]], tableNames);
    // 500 正穿过正文第一段（从 720 排到 400）。按阅读顺序数会数到表格行 Row B。
    expect(locator.segmentAt(at(500))).toBe(0);
    expect(locator.segmentAt(at(500), 0)).toBe(0);
    // 正文第一段、表格都整个到了线上面：接正文第二段。
    expect(locator.segmentAt(at(350), 0)).toBe(3);
  });

  it("单栏里正读着中间的一段：线往前走了几段、又退回去，都跟着线走", () => {
    const text = "Head.\n\nPlain.\n\nNext.\n\nLast.";
    const single: PageTextIndex = {
      text,
      anchors: [
        paragraph(text.indexOf("Head."), 700, 690),
        paragraph(text.indexOf("Plain."), 680, 670),
        paragraph(text.indexOf("Next."), 660, 650),
        paragraph(text.indexOf("Last."), 640, 630),
      ],
    };
    const singleNames = ["Head.", "Plain.", "Next.", "Last."];
    const locator = createLocator([single], [bounds[0]], singleNames);
    // 正读着 Plain，线已经走到了 Next（655）和 Last（635）里。
    expect(locator.segmentAt(at(655), 1)).toBe(2);
    expect(locator.segmentAt(at(635), 1)).toBe(3);
    // 线退到了 Plain 的上面（695、685）：回到前面正被线穿过（或刚好在线上面）的段落。
    expect(locator.segmentAt(at(695), 1)).toBe(0);
    expect(locator.segmentAt(at(685), 1)).toBe(0);
  });

  it("相邻两段的范围有一点点重叠（公式里的分式、脚注常这样）：线还穿过前一段时算前一段", () => {
    const text = "Before the fraction.\n\nThe denominator.";
    const overlapped: PageTextIndex = {
      text,
      anchors: [
        paragraph(text.indexOf("Before"), 500, 480),
        paragraph(text.indexOf("The denominator"), 483, 400),
      ],
    };
    const locator = createLocator(
      [overlapped],
      [bounds[0]],
      ["Before the fraction.", "The denominator."],
    );
    // 482 同时落在两段的范围里（前一段 500–480，后一段 483–400）：还是前一段。
    expect(locator.segmentAt(at(482))).toBe(0);
    // 线过了前一段的下沿：后一段。
    expect(locator.segmentAt(at(479))).toBe(1);
  });

  it("几列并排的短标注（图里的层标签）在阅读顺序里交错着排：停在线正穿过的那一条上", () => {
    const text = "Left one.\n\nRight one.\n\nRight two.\n\nLeft two.\n\nRight three.";
    const labels: PageTextIndex = {
      text,
      anchors: [
        paragraph(text.indexOf("Left one"), 600, 590),
        paragraph(text.indexOf("Right one"), 700, 690),
        paragraph(text.indexOf("Right two"), 680, 670),
        paragraph(text.indexOf("Left two"), 580, 570),
        paragraph(text.indexOf("Right three"), 660, 650),
      ],
    };
    const labelNames = ["Left one.", "Right one.", "Right two.", "Left two.", "Right three."];
    const locator = createLocator([labels], [bounds[0]], labelNames);
    // 575 穿过左列的 Left two。只数「开头还在线上面的最后一段」会数到右列的 Right three（离线 85 点）。
    expect(locator.segmentAt(at(575))).toBe(3);
    expect(locator.segmentAt(at(575), 0)).toBe(3);
    // 正读着右列的 Right two，675 穿过它：停在它上面，不接着往下走到别的列。
    expect(locator.segmentAt(at(675), 2)).toBe(2);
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
