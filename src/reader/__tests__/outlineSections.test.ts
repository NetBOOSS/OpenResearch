import { describe, expect, it } from "vitest";
import {
  ancestorsOf,
  flattenOutline,
  groupBySection,
  headingLevel,
  isHeadingParagraph,
  recognizeHeadings,
  sectionAtPage,
  sectionTitleZh,
  type OutlineSection,
  type OutlineTreeItem,
  type PageText,
  type TitleSegment,
  type TitleZhContext,
} from "../outlineSections";

/** 第 9 篇（Evidential Graph Reasoning）的书签形状：五节一级、两节带子节。 */
const PAPER_9: OutlineTreeItem[] = [
  { title: "Introduction", pageNumber: 1, children: [] },
  { title: "Related Work", pageNumber: 2, children: [] },
  {
    title: "Evidential Graph Reasoning",
    pageNumber: 3,
    children: [
      { title: "Evidence Context Construction", pageNumber: 3, children: [] },
      { title: "Graph Belief Function", pageNumber: 3, children: [] },
    ],
  },
  {
    title: "Evaluation",
    pageNumber: 6,
    children: [
      { title: "Experimental Setup", pageNumber: 6, children: [] },
      { title: "Experiments", pageNumber: 7, children: [] },
      { title: "Analysis", pageNumber: 8, children: [] },
    ],
  },
  { title: "Conclusion", pageNumber: 9, children: [] },
];

const outlineOf = (items: OutlineTreeItem[], pages = 21) => flattenOutline(items, pages);

describe("flattenOutline：书签树 → 节目录（P5B3/E1）", () => {
  it("先序摊平、带层级与起始页；节目录本身不带中文名", () => {
    const sections = outlineOf(PAPER_9);
    expect(sections.map((s) => [s.title, s.page, s.level])).toEqual([
      ["Introduction", 1, 0],
      ["Related Work", 2, 0],
      ["Evidential Graph Reasoning", 3, 0],
      ["Evidence Context Construction", 3, 1],
      ["Graph Belief Function", 3, 1],
      ["Evaluation", 6, 0],
      ["Experimental Setup", 6, 1],
      ["Experiments", 7, 1],
      ["Analysis", 8, 1],
      ["Conclusion", 9, 0],
    ]);
    expect(sections.every((section) => section.source === "bookmark")).toBe(true);
    // 节目录建出来时不带中文名（恒 null）：中文名在显示时由 sectionTitleZh 现配
    // （译文一段一段到达，配到的名字会陆续出现）。
    expect(sections.every((section) => section.titleZh === null)).toBe(true);
    expect(new Set(sections.map((section) => section.key)).size).toBe(sections.length);
  });

  it("页码范围：子节管到下一节为止，父节盖住自己的子节，最后一节到末页之后", () => {
    const ranges = outlineOf(PAPER_9).map((s) => [s.title, s.page, s.endPage]);
    expect(ranges).toEqual([
      ["Introduction", 1, 2],
      ["Related Work", 2, 3],
      // 父节：一直管到下一个同级节（Evaluation）。
      ["Evidential Graph Reasoning", 3, 6],
      // 同页起头的两个子节：第一个的范围被「至少含自己这一页」托成 [3, 4)，与第二个重叠；
      // 当前节取列表里最后一个命中的（第二个）。
      ["Evidence Context Construction", 3, 4],
      ["Graph Belief Function", 3, 6],
      ["Evaluation", 6, 9],
      ["Experimental Setup", 6, 7],
      ["Experiments", 7, 8],
      ["Analysis", 8, 9],
      ["Conclusion", 9, 22],
    ]);
  });

  it("父节点没有页码：顶上第一个解析得出页码的后代；有名字没页码的照列（不可点）", () => {
    const sections = outlineOf([
      {
        title: "Front Matter",
        pageNumber: null,
        children: [
          { title: "Cover", pageNumber: null, children: [] },
          { title: "Preface", pageNumber: 3, children: [] },
        ],
      },
      { title: "Unresolved Dest", pageNumber: null, children: [] },
      { title: "", pageNumber: null, children: [] },
      { title: "Main Part", pageNumber: 5, children: [] },
    ]);
    expect(sections.map((s) => [s.title, s.page, s.level, s.endPage])).toEqual([
      // 父节点自己没有页码：顶上第一个解析得出页码的后代（Preface 在第 3 页）。
      ["Front Matter", 3, 0, 5],
      // 有名字但目标页解析不出：照列，page 与 endPage 都是 null（界面上不可点）。
      ["Cover", null, 1, null],
      ["Preface", 3, 1, 5],
      ["Unresolved Dest", null, 0, null],
      // 既没页码又没名字的空壳不列；后面的节层级不变。
      ["Main Part", 5, 0, 22],
    ]);
  });

  it("书签目标不按页序排：范围至少含自己这一页", () => {
    const sections = outlineOf([
      { title: "A", pageNumber: 4, children: [] },
      { title: "B", pageNumber: 2, children: [] },
    ]);
    expect(sections.map((s) => [s.title, s.page, s.endPage])).toEqual([
      ["A", 4, 5],
      ["B", 2, 22],
    ]);
  });
});

describe("isHeadingParagraph：没书签时从页文本里认小节标题", () => {
  it.each([
    ["1 Introduction", true],
    ["2.1 Relational graph convolutional networks", true],
    ["3.2.1 Scaled Dot-Product Attention", true],
    ["5. Conclusions", true],
    ["4.2 Experiments (RQ2)", true],
    ["7 Conclusions", true],
    // 没编号、或编号后面不是大写起头。
    ["Abstract", false],
    ["Introduction", false],
    ["1 the source code is available", false],
    ["Figure 1 Overview of the proposed method", false],
    ["Table 3 Results on three datasets", false],
    // 逗号 / 分号 / 邮箱 / 网址 / 目录引导点：作者单位行、脚注、目录条目。
    ["1 College of Computer Science and Technology, Zhejiang University", false],
    ["2. Harbin Institute of Technology, School of Mathematics, Harbin, China", false],
    ["2 University of Bonn, Germany {firstname.lastname}@iais.fraunhofer.de", false],
    ["1 The source code of experiments is available at https://github.com/AnselCmy/MetaR", false],
    ["1 Introduction . . . . . . . . . . . . . 1", false],
    ["1 Introduction ................. 1", false],
    // 单位行里常见的词（作者脚注）。
    ["2 Alibaba Group", false],
    ["3 Department of Computer Science", false],
    // 以句末标点收尾的是一句话：带数字脚注标记的脚注（owner 库第 9 篇第 6 页，真实误判）。
    ["2 We release the knowledge graphs generated in our experiments.", false],
    ["6 Is This Really Necessary?", false],
    // 括号不配对是公式碎片（owner 库第 9 篇第 21 页，真实误判）；成对的括号照认。
    ["2 Wi (and symmetrically for", false],
    ["3 Results [Table 2]", true],
    ["3 Results [Table 2", false],
    // 已知取舍：带逗号的真标题按任务书的「无逗号」规则剔掉（owner 库第 8 篇的第 8 节）。
    ["8 Stability, Coverage, and Abstention", false],
    // 太长（一句话的正文）或词太多。
    ["2 " + "word ".repeat(30).trim(), false],
    ["3 A b c d e f g h i j k l m n o p", false],
    ["", false],
    ["   ", false],
  ] as const)("「%s」→ %s", (text, expected) => {
    expect(isHeadingParagraph(text)).toBe(expected);
  });

  it.each([
    ["3 Model Architecture", 0],
    ["3.2 Attention", 1],
    ["3.2.1 Scaled Dot-Product Attention", 2],
    ["3. Method", 0],
    ["5 Empirical evaluation", 0],
  ] as const)("层级跟着编号里的点数：「%s」→ %i", (title, level) => {
    expect(headingLevel(title)).toBe(level);
  });
});

describe("recognizeHeadings：页文本缓存 → 节目录", () => {
  /** 往一篇的页文本里掺一些正文段落，标题只是其中一小部分。 */
  function page(pageNo: number, ...paragraphs: string[]): PageText {
    const noise = [
      "We empirically demonstrate the effectiveness of our approach on standard benchmarks.",
      "The proposed method achieves consistent improvements across a range of evaluation settings.",
    ];
    return { pageNo, text: [...paragraphs, ...noise].join("\n\n") };
  }

  it("R-GCN 那篇（owner 库第 6 篇）的页文本：认出的标题、页码、层级与顺序", () => {
    const pages: PageText[] = [
      page(1, "1 Introduction"),
      page(
        2,
        "2 Neural relational modeling",
        "2.1 Relational graph convolutional networks",
        "2.2 Regularization",
      ),
      page(3, "3 Entity classification", "4 Link prediction"),
      page(4, "5 Empirical evaluation", "5.1 Entity classification experiments"),
      page(5, "5.2 Link prediction experiments"),
      page(6),
      page(
        7,
        "6 Related Work",
        "6.1 Relational modeling",
        "6.2 Neural networks on graphs",
        "7 Conclusions",
      ),
    ];
    const sections = recognizeHeadings(pages);
    expect(sections.map((s) => [s.title, s.page, s.level])).toEqual([
      ["1 Introduction", 1, 0],
      ["2 Neural relational modeling", 2, 0],
      ["2.1 Relational graph convolutional networks", 2, 1],
      ["2.2 Regularization", 2, 1],
      ["3 Entity classification", 3, 0],
      ["4 Link prediction", 3, 0],
      ["5 Empirical evaluation", 4, 0],
      ["5.1 Entity classification experiments", 4, 1],
      ["5.2 Link prediction experiments", 5, 1],
      ["6 Related Work", 7, 0],
      ["6.1 Relational modeling", 7, 1],
      ["6.2 Neural networks on graphs", 7, 1],
      ["7 Conclusions", 7, 0],
    ]);
    // 页码范围与书签那一路同一个算法：5.2 管到 6 Related Work，7 Conclusions 到末页之后。
    expect(sections.find((s) => s.title.startsWith("5.2"))?.endPage).toBe(7);
    expect(sections[sections.length - 1]?.endPage).toBe(8);
    expect(sections.every((section) => section.source === "heading")).toBe(true);
  });

  it("MetaR 那篇（owner 库第 7 篇）：作者单位行与脚注网址被过滤，正文标题一条不少", () => {
    const pages: PageText[] = [
      page(
        1,
        "1 College of Computer Science and Technology, Zhejiang University",
        "2 Alibaba Group",
        "1 Introduction",
      ),
      page(2, "2 Related Work", "2.1 Knowledge Graph Embedding"),
      page(3, "2.2 Meta-Learning", "3 Task Formulation"),
      page(4, "4 Method", "4.1 Relation-Meta Learner"),
      page(5, "4.2 Embedding Learner"),
      page(
        6,
        "4.3 Training Objective",
        "5 Experiments",
        "5.1 Datasets and Evaluation Metrics",
        "1 The source code of experiments is available at https://github.com/AnselCmy/MetaR",
        "5.2 Implementation",
      ),
      page(7, "5.3 Results"),
      page(8, "5.4 Ablation Study", "5.5 Facts That Affect MetaR's Performance", "6 Conclusion"),
    ];
    const titles = recognizeHeadings(pages).map((section) => section.title);
    expect(titles).toEqual([
      "1 Introduction",
      "2 Related Work",
      "2.1 Knowledge Graph Embedding",
      "2.2 Meta-Learning",
      "3 Task Formulation",
      "4 Method",
      "4.1 Relation-Meta Learner",
      "4.2 Embedding Learner",
      "4.3 Training Objective",
      "5 Experiments",
      "5.1 Datasets and Evaluation Metrics",
      "5.2 Implementation",
      "5.3 Results",
      "5.4 Ablation Study",
      "5.5 Facts That Affect MetaR's Performance",
      "6 Conclusion",
    ]);
  });

  it("目录页（一页挤了一堆带页码的条目）整页不要；页眉里重复的标题只认第一次", () => {
    const toc = Array.from({ length: 12 }, (_, i) => `${i + 1} Section Number ${i + 1}`);
    const pages: PageText[] = [
      page(1, ...toc),
      page(2, "1 Introduction"),
      // 下一页页眉里又出现一次（pageTextIndex 没当成页眉页脚去掉的）。
      page(3, "1 Introduction", "2 Method"),
      page(4),
    ];
    const sections = recognizeHeadings(pages);
    expect(sections.map((s) => [s.title, s.page])).toEqual([
      ["1 Introduction", 2],
      ["2 Method", 3],
    ]);
    // 键是页码加下标：不同页的同名条目也不会撞键。
    expect(new Set(sections.map((section) => section.key)).size).toBe(sections.length);
  });

  it("没有页文本、或一条都认不出：空目录", () => {
    expect(recognizeHeadings([])).toEqual([]);
    expect(recognizeHeadings([page(1), page(2)])).toEqual([]);
  });
});

describe("当前节、祖先与三元组归节", () => {
  const sections: OutlineSection[] = outlineOf(PAPER_9);

  it.each([
    [1, "Introduction"],
    [2, "Related Work"],
    [3, "Graph Belief Function"],
    [4, "Graph Belief Function"],
    [5, "Graph Belief Function"],
    [6, "Experimental Setup"],
    [7, "Experiments"],
    [8, "Analysis"],
    [9, "Conclusion"],
    [21, "Conclusion"],
  ] as const)("第 %i 页落在「%s」里", (page, title) => {
    expect(sectionAtPage(sections, page)?.title).toBe(title);
  });

  it("祖先：从一级到它的上一级", () => {
    const analysis = sections.find((section) => section.title === "Analysis")!;
    expect(ancestorsOf(sections, analysis).map((section) => section.title)).toEqual(["Evaluation"]);
    const intro = sections[0]!;
    expect(ancestorsOf(sections, intro)).toEqual([]);
  });

  it("三元组按出处页归到所在的节；第一节之前与没有页码的另归一堆", () => {
    const triples = [
      { id: 1, page: 1 },
      { id: 2, page: 3 },
      { id: 3, page: 7 },
      { id: 4, page: 9 },
      { id: 5, page: null },
    ];
    const grouped = groupBySection(sections, triples);
    expect(
      [...grouped.bySection.entries()].map(([key, items]) => [key, items.map((t) => t.id)]),
    ).toEqual([
      ["0", [1]],
      ["2.1", [2]],
      ["3.1", [3]],
      ["4", [4]],
    ]);
    expect(grouped.before.map((t) => t.id)).toEqual([5]);
    // 第一节从第 3 页才起：封面、摘要那一段的三元组归 before。
    const late = flattenOutline([{ title: "Method", pageNumber: 3, children: [] }], 9);
    expect(
      groupBySection(late, [
        { id: 9, page: 2 },
        { id: 8, page: 3 },
      ]),
    ).toEqual({
      bySection: new Map([["0", [{ id: 8, page: 3 }]]]),
      before: [{ id: 9, page: 2 }],
    });
  });

  it("节标题的中文名：接的是 D 线的 outlineTitleZh——同一页上去编号后逐字相等的那一段的译文（P5E2/F0）", () => {
    // 第 1 页的规整文本（段落之间空一行）与这一页上的翻译段。
    const pageOne = [
      "1 Introduction",
      "Large language models are ubiquitous.",
      "2 Related Work",
    ].join("\n\n");
    const segments = [
      { sourceText: "1 Introduction", translatedText: "## 1 引言", status: "done" },
      {
        sourceText: "Large language models are ubiquitous.",
        translatedText: "大语言模型无处不在。",
        status: "done",
      },
      { sourceText: "2 Related Work", translatedText: "## 2 相关工作", status: "done" },
      { sourceText: "5 Experiments", translatedText: "## 5 实验", status: "running" },
    ];
    const contextOf = (
      list: readonly TitleSegment[] = segments,
      pages: Record<number, string> = { 1: pageOne },
    ): TitleZhContext => ({ segments: list, pageTextOf: (page) => pages[page] });
    const sectionOf = (title: string, page: number | null) =>
      flattenOutline([{ title, pageNumber: page, children: [] }], 9)[0]!;

    const cases: Array<[string, OutlineSection, TitleZhContext, string | null]> = [
      [
        "书签不带编号，页上的段原文带编号：译文里的井号洗掉、编号照留",
        sectionOf("Introduction", 1),
        contextOf(),
        "1 引言",
      ],
      ["书签带编号", sectionOf("2 Related Work", 1), contextOf(), "2 相关工作"],
      ["书签的编号后多个点", sectionOf("2. Related Work", 1), contextOf(), "2 相关工作"],
      ["书签与段原文大小写不同", sectionOf("related work", 1), contextOf(), "2 相关工作"],
      ["这一页上没有这一段", sectionOf("Conclusion", 1), contextOf(), null],
      ["那一段还在译（status 不是 done）", sectionOf("5 Experiments", 1), contextOf(), null],
      ["页文本取不到（这一页没缓存）", sectionOf("Introduction", 2), contextOf(), null],
      ["目标页解析不出来", sectionOf("Introduction", null), contextOf(), null],
      ["没有翻译段", sectionOf("Introduction", 1), contextOf([]), null],
      ["页文本是 null", sectionOf("Introduction", 1), contextOf(segments, {}), null],
      [
        "status 不给视为已完成",
        sectionOf("Introduction", 1),
        contextOf([{ sourceText: "1 Introduction", translatedText: "## 1 引言" }]),
        "1 引言",
      ],
    ];
    for (const [name, section, context, expected] of cases) {
      expect(sectionTitleZh(section, context), name).toBe(expected);
    }

    // 认标题来的节同样配得上：页文本里那一行就是段原文。
    const [heading] = recognizeHeadings([{ pageNo: 1, text: pageOne }]);
    expect(heading?.title).toBe("1 Introduction");
    expect(sectionTitleZh(heading!, contextOf())).toBe("1 引言");
  });
});
