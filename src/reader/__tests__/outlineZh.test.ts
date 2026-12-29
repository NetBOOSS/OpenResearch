import { describe, expect, it } from "vitest";
import {
  TITLE_SEGMENT_MAX_CHARS,
  matchTitleZh,
  normalizeOutlineTitle,
  outlineTitleZh,
  segmentsOnPage,
  squashWhitespace,
  stripOutlineNumber,
  type TitleSegment,
} from "../outlineZh";

/** 一段已译完的翻译段。 */
function done(sourceText: string, translatedText: string): TitleSegment {
  return { sourceText, translatedText, status: "done" };
}

describe("stripOutlineNumber：去行首章节编号（表驱动）", () => {
  const cases: Array<[string, string]> = [
    // 书签与正文标题里常见的几种编号形态。
    ["3.2 Textual and semantic trajectories", "Textual and semantic trajectories"],
    ["3 Introduction", "Introduction"],
    ["1.1.\tMotivation", "Motivation"],
    ["A.4.1 Indirect Entity Identification", "Indirect Entity Identification"],
    ["A Appendix", "Appendix"],
    ["IV. Related Work", "IV. Related Work"], // 罗马数字不认（调研口径同此，兜底去译）
    ["3 方法", "方法"],
    // 没有编号：只做空白规范化。
    ["Introduction", "Introduction"],
    ["  Evidence   Context\n Details ", "Evidence Context Details"],
    // 编号与标题之间必须有空白：这些不是编号，原样（只压空白）。
    ["5G Networks", "5G Networks"],
    ["L1 versus L2 BBA construction", "L1 versus L2 BBA construction"],
    ["R-GCNs and beyond", "R-GCNs and beyond"],
    ["a survey of graph neural networks", "a survey of graph neural networks"],
    ["3.", "3."],
    ["", ""],
  ];
  it.each(cases)("%j → %j", (input, expected) => {
    expect(stripOutlineNumber(input)).toBe(expected);
  });
});

describe("squashWhitespace / normalizeOutlineTitle", () => {
  it("空白串压成一空格、去首尾；全角空格、换行、制表都算空白", () => {
    expect(squashWhitespace("  3.1\u3000Textual\tand\nsemantic   ")).toBe(
      "3.1 Textual and semantic",
    );
    expect(normalizeOutlineTitle(" Related\n Work ")).toBe("Related Work");
    // 规范化不改大小写、不产生新内容：同一个标题规范化后是缓存键。
    expect(normalizeOutlineTitle("Evidence Context Construction Details")).toBe(
      "Evidence Context Construction Details",
    );
  });
});

describe("matchTitleZh：书签标题 ↔ 同页短段落的翻译段（表驱动，owner 反馈 5 后半）", () => {
  const cases: Array<{
    name: string;
    title: string;
    segments: TitleSegment[];
    expected: string | null;
  }> = [
    {
      name: "编号一致：拿那一段的译文名",
      title: "1 Introduction",
      segments: [done("1 Introduction", "## 1 引言")],
      expected: "1 引言",
    },
    {
      name: "书签带编号、正文标题不带：去编号后相等",
      title: "2 Related Work",
      segments: [done("Related Work", "2 相关工作")],
      expected: "2 相关工作",
    },
    {
      name: "书签不带编号、正文标题带（A Appendix）：去编号后相等",
      title: "Appendix",
      segments: [done("A Appendix", "A 附录")],
      expected: "A 附录",
    },
    {
      name: "多级编号 A.4.1",
      title: "A.4.1 Indirect Entity Identification",
      segments: [done("A.4.1 Indirect Entity Identification", "A.4.1 间接实体识别")],
      expected: "A.4.1 间接实体识别",
    },
    {
      name: "不分大小写",
      title: "Related WORK",
      segments: [done("Related work", "相关工作")],
      expected: "相关工作",
    },
    {
      name: "PDF 里标题折成两行：空白压一后相等",
      title: "3.1 Textual and semantic trajectories",
      segments: [done("3.1 Textual and semantic\ntrajectories", "3.1 文本轨迹与语义轨迹")],
      expected: "3.1 文本轨迹与语义轨迹",
    },
    {
      name: "书签里的全角空格",
      title: "1\u3000Introduction",
      segments: [done("1 Introduction", "1 引言")],
      expected: "1 引言",
    },
    {
      name: "译文带 markdown：井号、粗体都清洗掉，空白压一",
      title: "4 Evaluation",
      segments: [done("4 Evaluation", "### **4 评估**\n")],
      expected: "4 评估",
    },
    {
      name: "文字不同：配不上",
      title: "Evidence Context Construction Details",
      segments: [done("A.1 Experimental Setup", "A.1 实验设置")],
      expected: null,
    },
    {
      name: "只是前缀相近、不是逐字相等：配不上",
      title: "Evidence",
      segments: [done("Evidence Context Construction Details", "证据上下文构建细节")],
      expected: null,
    },
    // 90 字这条线：长度写死（90 / 91），不拿常量自己算——常量被改动时这里才会红。
    {
      name: "段原文 91 字（与标题逐字相等的长段落）：不是小节标题，不配",
      title: "x".repeat(91),
      segments: [done("x".repeat(91), "九十一字")],
      expected: null,
    },
    {
      name: "段原文恰好 90 字：还算短段落",
      title: "x".repeat(90),
      segments: [done("x".repeat(90), "九十字")],
      expected: "九十字",
    },
    {
      // 译文非空、状态却不是 done（重译途中的旧值）：只认状态，不拿旧译文充数。
      name: "还没译完（pending / running / failed）：哪怕段里留着译文也不配",
      title: "Introduction",
      segments: [
        { sourceText: "Introduction", translatedText: "重译前的旧译文", status: "pending" },
        { sourceText: "Introduction", translatedText: "重译前的旧译文", status: "running" },
        { sourceText: "Introduction", translatedText: "重译前的旧译文", status: "failed" },
      ],
      expected: null,
    },
    {
      name: "没给状态：视为已完成",
      title: "Introduction",
      segments: [{ sourceText: "Introduction", translatedText: "引言" }],
      expected: "引言",
    },
    {
      name: "同一段原文两条：跳过空译文的那条，取有字的",
      title: "Introduction",
      segments: [done("Introduction", ""), done("Introduction", "  引言  ")],
      expected: "引言",
    },
    {
      name: "同一段原文两条都是空译文：配不上",
      title: "Introduction",
      segments: [done("Introduction", ""), done("Introduction", "   ")],
      expected: null,
    },
    {
      name: "页上有多段：取第一条逐字相等的",
      title: "Experiments",
      segments: [done("4.1 Experimental Setup", "4.1 实验设置"), done("Experiments", "4.2 实验")],
      expected: "4.2 实验",
    },
    {
      name: "空标题、只有编号：配不上",
      title: "3.",
      segments: [done("3. Method", "3 方法")],
      expected: null,
    },
    {
      name: "没有可配的段：null",
      title: "Introduction",
      segments: [],
      expected: null,
    },
  ];

  it.each(cases)("$name", ({ title, segments, expected }) => {
    expect(matchTitleZh(title, segments)).toBe(expected);
  });

  it("标题本身是空串：null", () => {
    expect(matchTitleZh("", [done("Introduction", "引言")])).toBeNull();
    expect(matchTitleZh("   ", [done("Introduction", "引言")])).toBeNull();
  });

  it("纯函数：不改入参", () => {
    const segments = Object.freeze([Object.freeze(done("1 Introduction", "# 1 引言"))]);
    expect(matchTitleZh("Introduction", segments)).toBe("1 引言");
    expect(segments[0]).toEqual(done("1 Introduction", "# 1 引言"));
  });

  it("短段落上限是 90 字（调研口径：owner 库 92 条书签按它零成本配到 65 条）", () => {
    expect(TITLE_SEGMENT_MAX_CHARS).toBe(90);
  });
});

describe("segmentsOnPage：这一页上的翻译段", () => {
  // 页文本照 text.ts 的 pageTextIndex：段落之间空一行，段内换行保留。
  const pageText = "3 Model Architecture\n\nWe apply R-GCNs to two tasks.\n\n3.1 Encoder";

  it("段原文与本页的某个段落整段相等才算在这一页上（空白压一后比）", () => {
    const segments = [
      done("3 Model Architecture", "3 模型架构"),
      done("We apply R-GCNs to two tasks.", "我们把 R-GCN 用到两个任务上。"),
      done("3.1 Encoder", "3.1 编码器"),
      done("4 Experiments", "4 实验"), // 别的页的段
      done("R-GCNs", "R-GCN"), // 只是页里某段的子串、自己不成一段：不算
      done("We apply R-GCNs", "半句话"), // 半句：不算
    ];
    expect(segmentsOnPage(pageText, segments).map((segment) => segment.sourceText)).toEqual([
      "3 Model Architecture",
      "We apply R-GCNs to two tasks.",
      "3.1 Encoder",
    ]);
  });

  it("段原文在页里折了行 / 多了空白也算", () => {
    expect(
      segmentsOnPage("3.1  Textual and\nsemantic trajectories", [
        done("3.1 Textual and semantic trajectories", "x"),
      ]),
    ).toHaveLength(1);
  });

  it("页码解析不出来（null / undefined）或页文本为空：没有段", () => {
    const segments = [done("Introduction", "引言")];
    expect(segmentsOnPage(null, segments)).toEqual([]);
    expect(segmentsOnPage(undefined, segments)).toEqual([]);
    expect(segmentsOnPage("   ", segments)).toEqual([]);
  });

  it("空原文的段不算", () => {
    expect(segmentsOnPage(pageText, [done("   ", "x")])).toEqual([]);
  });
});

describe("outlineTitleZh：按页取段再匹配的便捷函数", () => {
  const segments = [done("1 Introduction", "1 引言"), done("2 Related Work", "2 相关工作")];
  const pages: Record<number, string> = {
    1: "1 Introduction\n\nWe study attention.",
    2: "2 Related Work\n\nPrior work …",
  };

  it("按书签所在的页取段、去编号匹配", () => {
    expect(outlineTitleZh("Introduction", 1, segments, (page) => pages[page])).toBe("1 引言");
    expect(outlineTitleZh("Related Work", 2, segments, (page) => pages[page])).toBe("2 相关工作");
  });

  it("同一页上没有那段就是配不上（不跨页乱配）", () => {
    expect(outlineTitleZh("Related Work", 1, segments, (page) => pages[page])).toBeNull();
  });

  it("页码是 null（目标页解析不出来）或页文本取不到：null", () => {
    expect(outlineTitleZh("Introduction", null, segments, () => pages[1])).toBeNull();
    expect(outlineTitleZh("Introduction", 9, segments, (page) => pages[page])).toBeNull();
  });
});
