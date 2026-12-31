import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  footnoteMarkerOf,
  isEquationLine,
  itemsToText,
  joinPages,
  looksLikeMathLine,
  normalizeSelection,
  type PageBounds,
  type PageTextSource,
  pageLines,
  pageParagraphs,
  pageTextIndex,
  pageTexts,
  pagesToText,
  type Line,
  type TextItem,
} from "../text";

/** 构造一个文字片段：未旋转，位于 (x, y)，行尾在 endX（默认按每字符 5pt 估）。 */
function item(
  x: number,
  y: number,
  text: string,
  options: { endX?: number; size?: number; eol?: boolean; font?: string } = {},
): TextItem {
  const size = options.size ?? 10;
  return {
    str: text,
    transform: [size, 0, 0, size, x, y],
    width: (options.endX ?? x + text.length * 5) - x,
    height: size,
    hasEOL: options.eol ?? true,
    // 没给字体就不带这个字段（pdf.js 之外的素材、别的测试手搭的片段都是这样）。
    ...(options.font === undefined ? {} : { fontName: options.font }),
  };
}

/** 栏宽 108–504 的正文行（字号 10）。 */
function bodyLine(y: number, text: string, endX = 504, x = 108): TextItem {
  return item(x, y, text, { endX });
}

/** 美国信纸页面（PDF 用户空间，原点在左下）。 */
const LETTER: PageBounds = { top: 792, bottom: 0 };

const paragraphsOf = (items: TextItem[], bounds?: PageBounds) =>
  itemsToText(items, bounds).split("\n\n");

describe("itemsToText：拼行", () => {
  it("同一行的片段按间隙拼接：词间补空格，字距之内直接相连", () => {
    const text = itemsToText([
      item(54, 600, "Atten", { endX: 84, eol: false }),
      item(84.2, 600, "tion", { endX: 104, eol: false }),
      item(107, 600, "is", { endX: 117, eol: false }),
      item(120, 600, "all you need", { endX: 190 }),
    ]);
    expect(text).toBe("Attention is all you need");
  });

  it("上下标并回它所在的行，不另成一行", () => {
    const text = itemsToText([
      item(54, 600, "x", { endX: 60, eol: false }),
      item(60.5, 603.6, "2", { size: 7, endX: 64.5, eol: false }),
      item(64.5, 600, " + y is the", { endX: 110, eol: false }),
      item(113, 600, "solution of the linear system.", { endX: 240 }),
    ]);
    expect(text).toBe("x2 + y is the solution of the linear system.");
  });

  // —— 叠排上下标切碎修复（R3 已知问题 1，R4C/C2）——
  // pdf.js 把 N_i^r 这类叠排记号拆成独立片段，还把行尾标记标在上标上：行在这里被误判
  // 收尾，下标和后面的正文另起一行，一句话被切成几段（R-GCN 修前 224 段里有 11 段这么碎的）。
  // 素材取自 R-GCN 论文真实导出的 pdf.js TextItems（R3 证据同源），坐标原样；空串片段
  // （buildLines 本来就跳过）已去掉，行尾标记就近记在相邻片段上。

  /** 真实样本的片段：pdf.js 的片段绝大多数不带行尾标记，hasEOL 默认 false。 */
  const real = (
    x: number,
    y: number,
    text: string,
    options: { endX?: number; size?: number; eol?: boolean } = {},
  ) => item(x, y, text, { eol: false, ...options });

  it("真实样本（R-GCN 第 2 页）：行尾标记落在上标上，where N ri 整句不被切碎", () => {
    // 修前这里断成两段："where N r" / "i denotes the set of neighbor indices of node i un-"。
    const paragraphs = paragraphsOf([
      real(319.5, 567.15, "where", { size: 9.96, endX: 343.8 }),
      real(343.84, 567.15, " ", { size: 9.96, endX: 346.6 }),
      real(346.58, 567.15, "N", { size: 9.96, endX: 354.8 }),
      real(354.75, 567.15, " ", { size: 9.96, endX: 356.2 }),
      real(356.22, 570.77, "r", { size: 6.97, endX: 359.9, eol: true }),
      real(354.75, 564.56, "i", { size: 6.97, endX: 357.6 }),
      real(357.57, 564.56, " ", { size: 6.97, endX: 363.4 }),
      real(363.37, 567.15, "denotes the set of neighbor indices of node", {
        size: 9.96,
        endX: 535.8,
      }),
      real(535.81, 567.15, " ", { size: 9.96, endX: 538.6 }),
      real(538.55, 567.15, "i", { size: 9.96, endX: 542 }),
      real(541.98, 567.15, " ", { size: 9.96, endX: 544.7 }),
      real(544.72, 567.15, "un-", { size: 9.96, endX: 558, eol: true }),
    ]);
    expect(paragraphs).toEqual(["where N ri denotes the set of neighbor indices of node i un-"]);
  });

  it("真实样本（R-GCN 第 3 页）：W (l)r 与 diag(Q(l)1r , . . . , Q(l)Br) 连环叠排整句并回", () => {
    // 修前这里断成四段："Thereby, W (l)" / "r  are block-diagonal matrices:" / "diag(Q(l)" / "Br) with"。
    const paragraphs = paragraphsOf([
      real(54, 322.7, "Thereby,", { size: 9.96, endX: 89 }),
      real(89, 322.7, " ", { size: 9.96, endX: 107.8 }),
      real(107.8, 322.7, "W", { size: 9.96, endX: 117.2 }),
      real(117.2, 322.7, " ", { size: 9.96, endX: 118.6 }),
      real(118.6, 327.9, "(", { size: 6.97, endX: 121.7 }),
      real(121.7, 327.9, "l", { size: 6.97, endX: 124.2 }),
      real(124.2, 327.9, ")", { size: 6.97, endX: 126.7 }),
      real(117.2, 321.6, "r", { size: 6.97, endX: 120.9 }),
      real(120.9, 321.6, " ", { size: 6.97, endX: 146.6 }),
      real(146.6, 322.7, "are", { size: 9.96, endX: 158.7 }),
      real(158.7, 322.7, " ", { size: 9.96, endX: 177.5 }),
      real(177.5, 322.7, "block-diagonal", { size: 9.96, endX: 237.2 }),
      real(237.2, 322.7, " ", { size: 9.96, endX: 256 }),
      real(256, 322.7, "matrices:", { size: 9.96, endX: 305.3 }),
      real(54, 309.2, "diag(", { size: 9.96, endX: 76.3 }),
      real(76.3, 309.2, "Q", { size: 9.96, endX: 84.2 }),
      real(84.2, 314.4, "(", { size: 6.97, endX: 87.3 }),
      real(87.3, 314.4, "l", { size: 6.97, endX: 89.8 }),
      real(89.8, 314.4, ")", { size: 6.97, endX: 92.3, eol: true }),
      real(84.2, 306.5, "1", { size: 6.97, endX: 88.1 }),
      real(88.1, 306.5, "r", { size: 6.97, endX: 91.8 }),
      real(91.8, 306.5, " ", { size: 6.97, endX: 93.4 }),
      real(93.4, 309.2, ", . . . , Q", { size: 9.96, endX: 123.5 }),
      real(123.5, 314.4, "(", { size: 6.97, endX: 126.6 }),
      real(126.6, 314.4, "l", { size: 6.97, endX: 129.1 }),
      real(129.1, 314.4, ")", { size: 6.97, endX: 131.6, eol: true }),
      real(123.5, 306.3, "Br", { size: 6.97, endX: 134.2 }),
      real(134.2, 309.2, ")", { size: 9.96, endX: 138.1 }),
      real(138.1, 309.2, " ", { size: 9.96, endX: 140.6 }),
      real(140.6, 309.2, "with", { size: 9.96, endX: 158.3 }),
    ]);
    expect(paragraphs).toEqual([
      "Thereby, W (l)r are block-diagonal matrices: diag(Q(l)1r , . . . , Q(l)Br) with",
    ]);
  });

  it("真实样本（R-GCN 第 9 页）：|N ri |（normalization constant）句与折行续文并成一段", () => {
    // 修前这里断成三段："…ci,r = |N r" / "i | (normalization constant)…" / "of 10 hidden units…"。
    const paragraphs = paragraphsOf([
      real(54, 461.04, "(number of hidden units), and", { size: 9.96, endX: 172.2 }),
      real(172.18, 461.04, " ", { size: 9.96, endX: 174.5 }),
      real(174.53, 461.04, "c", { size: 9.96, endX: 178.8 }),
      real(178.84, 459.54, "i,r", { size: 6.97, endX: 187.7 }),
      real(187.73, 459.54, " ", { size: 6.97, endX: 191.2 }),
      real(191.21, 461.04, "=", { size: 9.96, endX: 199 }),
      real(198.95, 461.04, " ", { size: 9.96, endX: 201.7 }),
      real(201.72, 461.04, "|N", { size: 9.96, endX: 212.7 }),
      real(212.66, 461.04, " ", { size: 9.96, endX: 214.1 }),
      real(214.13, 464.65, "r", { size: 6.97, endX: 217.8, eol: true }),
      real(212.66, 458.45, "i", { size: 6.97, endX: 215.5 }),
      real(215.48, 458.45, " ", { size: 6.97, endX: 218.5 }),
      real(218.54, 461.04, "|", { size: 9.96, endX: 221.3 }),
      real(221.31, 461.04, " ", { size: 9.96, endX: 223.7 }),
      real(
        223.67,
        461.04,
        "(normalization constant). We do not use dropout. For AM, we use a reduced number",
        {
          size: 9.96,
          endX: 558,
          eol: true,
        },
      ),
      real(54, 450.08, "of", { size: 9.96, endX: 62.3 }),
      real(62.3, 450.08, " ", { size: 9.96, endX: 64.8 }),
      real(64.79, 450.08, "10", { size: 9.96, endX: 74.8 }),
      real(74.75, 450.08, " ", { size: 9.96, endX: 77.2 }),
      real(77.24, 450.08, "hidden units for R-GCN to reduce the memory footprint.", {
        size: 9.96,
        endX: 303.3,
        eol: true,
      }),
    ]);
    expect(paragraphs).toEqual([
      "(number of hidden units), and ci,r = |N ri | (normalization constant). We do not use dropout. For AM, we use a reduced number of 10 hidden units for R-GCN to reduce the memory footprint.",
    ]);
  });

  it("真正的下一行不并：基线差到行距（1.1 倍）时，行尾上标之后的小字号另起一行", () => {
    const lines = pageLines([
      {
        items: [
          item(54, 600, "full body line that runs to the right edge of the column", {
            endX: 504,
            eol: false,
          }),
          item(504, 603.6, "r", { size: 7, endX: 507.6, eol: true }),
          // 基线差 11（1.1 倍字号）：这是下一行，不是叠排的另一半。
          item(54, 589, "i", { size: 7, endX: 56.8, eol: false }),
          item(56.8, 589, " is the next line of prose after the equation.", {
            endX: 300,
            eol: true,
          }),
        ],
        bounds: LETTER,
      },
    ])[0]!;
    expect(lines.map((line) => line.text)).toEqual([
      "full body line that runs to the right edge of the columnr",
      "i is the next line of prose after the equation.",
    ]);
  });

  it("横向不叠的小字号不并：起点差超过半个字符，不算叠排的另一半", () => {
    const paragraphs = paragraphsOf([
      item(54, 600, "a line ending with a marker", { endX: 300, eol: false }),
      item(300, 603.6, "r", { size: 7, endX: 303.6, eol: true }),
      // 基线只差 2.6（0.26 倍），但起点比上标右移了一个字符：叠排记号不会这么排。
      item(310, 602.6, "i", { size: 7, endX: 312.8 }),
      item(312.8, 602.6, " and the line continues here", { endX: 500, eol: true }),
    ]);
    expect(paragraphs).toHaveLength(2);
  });

  it("旋转过的文字（arXiv 侧边水印、竖排表头）不要", () => {
    const watermark: TextItem = {
      str: "arXiv:1706.03762v7 [cs.CL] 2 Aug 2023",
      transform: [0, 9, -9, 0, 20, 400],
      width: 250,
      height: 9,
      hasEOL: false,
    };
    const text = itemsToText([
      watermark,
      bodyLine(600, "We propose a new simple network architecture."),
    ]);
    expect(text).toBe("We propose a new simple network architecture.");
  });

  it("脚注编号并回它标注的那行脚注开头，写成脚注记号 [^1]（与句子分开，模型不会把编号并进句子里）", () => {
    const text = itemsToText([
      bodyLine(600, "The source code is released publicly for reproducibility."),
      item(120.7, 85.6, "1", { size: 6, endX: 123.6, eol: false }),
      item(124.1, 81.8, "The source code is available", { size: 9, endX: 234, eol: false }),
      item(236.3, 81.8, "https://github.com/THUDM/CogKR", { size: 9, endX: 377.5 }),
    ]);
    expect(text.split("\n\n")).toHaveLength(2);
    expect(text).toContain("[^1] The source code is available https://github.com/THUDM/CogKR");
  });
});

describe("itemsToText：断段", () => {
  it("上一行没排满（段落的最后一行）之后另起一段", () => {
    const paragraphs = paragraphsOf([
      bodyLine(600, "Inferring new facts with explainable reasoning has received much attention."),
      bodyLine(588, "However, few studies have focused on relation types unseen in the original"),
      bodyLine(576, "knowledge graph. We address this setting.", 300),
      bodyLine(560, "A typical knowledge graph is far from completion due to the arbitrary."),
    ]);
    expect(paragraphs).toEqual([
      "Inferring new facts with explainable reasoning has received much attention. However, few studies have focused on relation types unseen in the original knowledge graph. We address this setting.",
      "A typical knowledge graph is far from completion due to the arbitrary.",
    ]);
  });

  it("行距突然拉大（段间空行）也分段，哪怕上一行排满了", () => {
    const paragraphs = paragraphsOf([
      bodyLine(600, "first line of paragraph one is full"),
      bodyLine(588, "second line of paragraph one is full"),
      bodyLine(576, "third line of paragraph one happens to end exactly at the edge"),
      bodyLine(552, "first line of paragraph two is full"),
    ]);
    expect(paragraphs).toHaveLength(2);
  });

  it("标题与正文字号不同，分段（行距、行首都看不出分别时也靠字号认出来）", () => {
    const paragraphs = paragraphsOf([
      item(108, 679, "Attention Is All You Need", { endX: 500, size: 17 }),
      bodyLine(662, "The dominant sequence transduction models are based on recurrent."),
      bodyLine(650, "We propose a new simple network architecture, the Transformer.", 300),
    ]);
    expect(paragraphs).toEqual([
      "Attention Is All You Need",
      "The dominant sequence transduction models are based on recurrent. We propose a new simple network architecture, the Transformer.",
    ]);
  });

  it("下一行跑到了上一行上方（换了栏）：分段", () => {
    const paragraphs = paragraphsOf([
      bodyLine(600, "left column first line of a paragraph", 298),
      bodyLine(588, "left column second line of it.", 298),
      bodyLine(700, "right column starts a new paragraph here", 504, 316),
      bodyLine(688, "right column continues the same paragraph.", 504, 316),
    ]);
    expect(paragraphs).toEqual([
      "left column first line of a paragraph left column second line of it.",
      "right column starts a new paragraph here right column continues the same paragraph.",
    ]);
  });

  it("行尾的断词接回一个词", () => {
    const paragraphs = paragraphsOf([
      bodyLine(600, "Most methods model support triples as single determinis-"),
      bodyLine(588, "tic embeddings, limiting their ability to capture diversity.", 300),
    ]);
    expect(paragraphs).toEqual([
      "Most methods model support triples as single deterministic embeddings, limiting their ability to capture diversity.",
    ]);
  });

  it("居中的多行标题不被拆开", () => {
    const paragraphs = paragraphsOf([
      item(112, 679, "Cognitive Knowledge Graph Reasoning for One-shot", {
        endX: 499.9,
        size: 17.2,
      }),
      item(232, 659, "Relational Learning", { endX: 379.7, size: 17.2 }),
      item(157, 603.3, "Zhengxiao Du, Chang Zhou, Ming Ding", { endX: 450 }),
    ]);
    expect(paragraphs).toEqual([
      "Cognitive Knowledge Graph Reasoning for One-shot Relational Learning",
      "Zhengxiao Du, Chang Zhou, Ming Ding",
    ]);
  });

  it("段首缩进的段落：缩进的第一行与回到栏边的第二行是同一段", () => {
    const paragraphs = paragraphsOf([
      bodyLine(
        600,
        "Most methods model support triples as single embeddings, limiting",
        559,
        330.2,
      ),
      bodyLine(588, "their ability to capture the diversity of complex relations.", 559, 315.2),
      bodyLine(576, "To address this, some studies do other things.", 378.3, 315.2),
      bodyLine(561, "To address these challenges, we introduce a conjugate relation", 559, 330.2),
      bodyLine(549, "modeling framework for few-shot knowledge graph completion.", 559, 315.2),
    ]);
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]).toMatch(/^Most methods .* other things\.$/);
    expect(paragraphs[1]).toMatch(/^To address these challenges, .* completion\.$/);
  });

  it("居中的「Abstract」与后面的正文分开", () => {
    const paragraphs = paragraphsOf([
      item(275, 560, "Abstract", { endX: 337 }),
      bodyLine(545, "Inferring new facts with explainable reasoning has received much."),
      bodyLine(533, "However, few studies have focused on relation types unseen.", 300),
    ]);
    expect(paragraphs).toEqual([
      "Abstract",
      "Inferring new facts with explainable reasoning has received much. However, few studies have focused on relation types unseen.",
    ]);
  });

  it("标题块里作者、各单位各占一段（行距很紧、行首是上标编号）", () => {
    const paragraphs = paragraphsOf([
      item(157.2, 603.3, "Zhengxiao Du, Chang Zhou, Ming Ding, Hongxia Yang", { endX: 450 }),
      item(159.8, 599.1, "1", { size: 7, endX: 163.8, eol: false }),
      item(166, 595.5, "Department of Computer Science and Technology", { endX: 400, eol: false }),
      item(403, 595.5, "Tsinghua University", { endX: 480 }),
      item(159.8, 588.2, "2", { size: 7, endX: 163.8, eol: false }),
      item(166, 584.6, "DAMO Academy", { endX: 241 }),
    ]);
    expect(paragraphs).toEqual([
      "Zhengxiao Du, Chang Zhou, Ming Ding, Hongxia Yang",
      "[^1] Department of Computer Science and Technology Tsinghua University",
      "[^2] DAMO Academy",
    ]);
  });

  it("居中堆叠、行距比正文还紧的两行（单位、邮箱）各成一段", () => {
    const paragraphs = paragraphsOf([
      item(200, 603.3, "Massachusetts Institute of Technology", { endX: 412 }),
      item(245, 595.5, "Cambridge, MA 02139, USA", { endX: 367 }),
    ]);
    expect(paragraphs).toEqual([
      "Massachusetts Institute of Technology",
      "Cambridge, MA 02139, USA",
    ]);
  });

  it("表格的数据行逐行保留，不并成一段", () => {
    const paragraphs = paragraphsOf([
      item(315, 500, "Model", { endX: 350 }),
      item(315, 492, "NELL-One MRR Hit@10 Hit@5 Hit@1", { endX: 559 }),
      item(315, 480, "TransE(2013) 0.168 0.345 0.186 0.082", { endX: 559 }),
      item(315, 468, "DistMult(2015) 0.214 0.319 0.246 0.140", { endX: 559 }),
    ]);
    expect(paragraphs).toEqual([
      "Model",
      "NELL-One MRR Hit@10 Hit@5 Hit@1",
      "TransE(2013) 0.168 0.345 0.186 0.082",
      "DistMult(2015) 0.214 0.319 0.246 0.140",
    ]);
  });

  it("正文行里夹着几个引用号、年份，不算表格行", () => {
    const paragraphs = paragraphsOf([
      bodyLine(600, "while aligning training with the evaluation protocol. It also yields."),
      bodyLine(588, "gradient-based meta-learners [16, 23, 24]. As we show in Section 4, MOCHI"),
      bodyLine(576, "is both competitive and substantially more training-efficient.", 300),
    ]);
    expect(paragraphs).toHaveLength(1);
  });
});

describe("itemsToText：页眉页脚与公式碎片", () => {
  it("页边带里的页眉、页码不要", () => {
    const text = itemsToText(
      [
        item(316, 750, "SMITH ET AL.: ATTENTION IS ALL YOU NEED", { endX: 559 }),
        bodyLine(600, "The dominant sequence transduction models are based on recurrent."),
        bodyLine(588, "We propose the Transformer, based solely on attention mechanisms.", 300),
        item(303.5, 42.1, "2", { endX: 308.5 }),
      ],
      LETTER,
    );
    expect(text.split("\n\n")).toEqual([
      "The dominant sequence transduction models are based on recurrent. We propose the Transformer, based solely on attention mechanisms.",
    ]);
  });

  it("正文靠页底（页边带之外）照常保留", () => {
    const text = itemsToText(
      [bodyLine(81.8, "The source code is available at the listed repository address.")],
      LETTER,
    );
    expect(text).toContain("The source code is available");
  });

  it("公式碎片不要；带词的公式说明保留", () => {
    expect(itemsToText([bodyLine(500, "∑")])).toBe("");
    expect(itemsToText([bodyLine(500, ")]")])).toBe("");
    expect(itemsToText([bodyLine(500, "max θ Er∈R [ pθ (ˆt|ˆh, (hr , tr )) ]")])).toBe("");
    expect(itemsToText([bodyLine(500, "GM")])).toBe("");
    expect(itemsToText([bodyLine(500, "1 8")])).toBe("");
    expect(itemsToText([bodyLine(500, "where Dr = {(h, t)|(h, r, t) ∈ G} is the set.")])).toContain(
      "where Dr = {(h, t)|(h, r, t) ∈ G} is the set.",
    );
    // 纯数字的表格行保留（至少三个数）。
    expect(itemsToText([bodyLine(500, "0.1 0.2 0.3 0.4")])).toBe("0.1 0.2 0.3 0.4");
    expect(itemsToText([bodyLine(500, "Abstract")])).toBe("Abstract");
  });

  it("中文正文保留，换行处不补空格", () => {
    const paragraphs = paragraphsOf([
      bodyLine(600, "知识图谱补全旨在从已有三元组中推断出缺失的实体或关系。现有方法"),
      bodyLine(588, "大多依赖嵌入，在少样本场景下表现有限。", 300),
    ]);
    expect(paragraphs).toEqual([
      "知识图谱补全旨在从已有三元组中推断出缺失的实体或关系。现有方法大多依赖嵌入，在少样本场景下表现有限。",
    ]);
  });
});

describe("pageTexts：整篇", () => {
  /** 一页：顶部一条期刊页眉 + 两行正文（每页相同），外加这一页自己的零碎。 */
  function page(extra: TextItem[] = []): PageTextSource {
    return {
      bounds: LETTER,
      items: [
        item(316, 735, "SMITH ET AL.: A JOURNAL ARTICLE TITLE", { endX: 559 }),
        bodyLine(600, "Knowledge graph completion aims to infer missing entities."),
        bodyLine(588, "Existing embedding methods map entities into a vector space.", 300),
        ...extra,
      ],
    };
  }

  it("每页同一位置都出现的页眉被去掉；只出现一次的页脚文字保留", () => {
    const pages = [
      page([item(108, 52.1, "Preprint. Under review.", { endX: 192 })]),
      page([item(303.5, 42.1, "2", { endX: 308.5 })]),
      page([item(303.5, 42.1, "3", { endX: 308.5 })]),
    ];
    const texts = pageTexts(pages);
    expect(texts).toHaveLength(3);
    for (const [index, text] of texts.entries()) {
      expect(text).not.toContain("SMITH ET AL.");
      expect(text).toContain("Knowledge graph completion");
      // 页码在页边带里，本来就不留；第一页的页脚只出现一次，不当作页眉页脚。
      const footer = "Preprint. Under review.";
      if (index === 0) {
        expect(text).toContain(footer);
      } else {
        expect(text).not.toContain(footer);
      }
    }
    expect(pagesToText(pages)).toBe(texts.join("\n\n"));
  });

  it("页眉只在一半不到的页面上出现时不当作页眉", () => {
    const texts = pageTexts([
      page(),
      page(),
      page([item(108, 52.1, "Received June 2026.", { endX: 220 })]),
    ]);
    expect(texts[2]).toContain("Received June 2026.");
  });

  it("各页之间空一行，空页跳过", () => {
    expect(joinPages(["第一页", "", "  ", "第三页"])).toBe("第一页\n\n第三页");
  });
});

describe("normalizeSelection", () => {
  it("去掉按版面的硬换行与行尾断词", () => {
    expect(normalizeSelection("the optimiza-\ntion of attention\nmechanisms")).toBe(
      "the optimization of attention mechanisms",
    );
  });

  it("汉字之间、全角标点旁边不补空格；汉字与英文相邻时补一个", () => {
    expect(normalizeSelection("机器学习\n是人工\n智能的核心")).toBe("机器学习是人工智能的核心");
    expect(normalizeSelection("基于\nTransformer 架构")).toBe("基于 Transformer 架构");
    expect(normalizeSelection("如图\n3 所示，结果\n（见表 1）稳")).toBe(
      "如图 3 所示，结果（见表 1）稳",
    );
  });

  it("多余空白折叠", () => {
    expect(normalizeSelection("  a   b \n\n c  ")).toBe("a b c");
  });
});

describe("pageTextIndex：段落锚点（译文 ↔ PDF 滚动联动用）", () => {
  it("每页的文字与 pageTexts 逐字相同；锚点记着每个段落开头在页文本里的偏移和它第一行的上沿", () => {
    const pages: PageTextSource[] = [
      {
        bounds: LETTER,
        items: [
          // 页边带里的页码：不进文字，也不该留下锚点
          item(108, 770, "1", { endX: 114 }),
          bodyLine(700, "First paragraph ends early here.", 260),
          bodyLine(688, "Second paragraph first line that is long enough"),
          bodyLine(676, "second line of the second paragraph goes right to the edge"),
          bodyLine(664, "and a short last line", 300),
          bodyLine(630, "Third paragraph.", 280),
        ],
      },
      { bounds: LETTER, items: [bodyLine(500, "Page two text.", 260)] },
      // 整页是图：没有文字
      { bounds: LETTER, items: [] },
    ];

    const index = pageTextIndex(pages);
    expect(index.map((page) => page.text)).toEqual([
      "First paragraph ends early here.\n\nSecond paragraph first line that is long enough second line of the second paragraph goes right to the edge and a short last line\n\nThird paragraph.",
      "Page two text.",
      "",
    ]);
    expect(index.map((page) => page.text)).toEqual(pageTexts(pages));
    expect(pagesToText(pages)).toBe(
      "First paragraph ends early here.\n\nSecond paragraph first line that is long enough second line of the second paragraph goes right to the edge and a short last line\n\nThird paragraph.\n\nPage two text.",
    );

    const first = index[0];
    expect(first?.text).toBeDefined();
    // 偏移落在各段开头；上沿 = 第一行的基线 + 字号，下沿 = 最后一行的基线往下 0.2 个字号。
    expect(first?.anchors).toEqual([
      { offset: first?.text.indexOf("First") ?? -1, top: 710, bottom: 698 },
      { offset: first?.text.indexOf("Second") ?? -1, top: 698, bottom: 662 },
      { offset: first?.text.indexOf("Third") ?? -1, top: 640, bottom: 628 },
    ]);
    expect(
      first?.anchors.map((anchor) => first?.text.slice(anchor.offset, anchor.offset + 6)),
    ).toEqual(["First ", "Second", "Third "]);
    expect(index[1]?.anchors).toEqual([{ offset: 0, top: 510, bottom: 498 }]);
    expect(index[2]?.anchors).toEqual([]);
  });
});

describe("pageLines / pageParagraphs：给排版保真视图的行与段落", () => {
  it("每页的正文行（去页边带与重复页眉），还没并成段落——成不了段落的公式碎片也留着", () => {
    const pages: PageTextSource[] = [
      {
        bounds: LETTER,
        items: [
          // 页边带里的页码不要。
          item(108, 770, "1", { endX: 114 }),
          bodyLine(600, "The loss is defined over all training triples."),
          // 公式碎片：没有词，成不了段落；排版保真要靠它找散落的上下标。
          item(300, 580, "∑", { endX: 310 }),
        ],
      },
    ];
    const lines = pageLines(pages)[0]!;
    expect(lines.map((line) => line.text)).toEqual([
      "The loss is defined over all training triples.",
      "∑",
    ]);
    // 段落只有不碎的那一段，带着成员行和它在页文本里的范围。
    const [paragraph] = pageParagraphs(pages)[0]!;
    expect(paragraph?.paragraph.lines).toHaveLength(1);
    expect(paragraph?.offset).toBe(0);
    expect(paragraph?.end).toBe("The loss is defined over all training triples.".length);
    // 与全文同一条管线：段落范围落进页文本，取出来就是这一段。
    const text = pageTextIndex(pages)[0]!.text;
    expect(text.slice(paragraph?.offset ?? -1, paragraph?.end ?? -1)).toBe(
      paragraph?.paragraph.text,
    );
  });

  it("行的真实横向范围（left / right）：片段乱序到达、按顺序记的 endX 变短时也不受影响", () => {
    // pdf.js 把上标（这里是小一号的 "2"）排在整行之后才给：并进来时 endX 被改成了上标的右沿 60。
    const [line] = pageLines([
      {
        bounds: LETTER,
        items: [
          item(54, 600, "x", { endX: 60, eol: false }),
          item(60, 600, " = f(a)", { endX: 100, eol: false }),
          item(56.5, 603.6, "2", { size: 6, endX: 60 }),
        ],
      },
    ])[0]!;
    expect(line.endX).toBe(60);
    expect(line.left).toBe(54);
    expect(line.right).toBe(100);
    // 素材没乱序时 left / right 就是 x / endX。
    const [plain] = pageLines([{ bounds: LETTER, items: [bodyLine(600, "plain line")] }])[0]!;
    expect([plain?.left, plain?.right]).toEqual([108, 504]);
  });

  it("上下标标记（scripted）：行里有明显小一号的片段时才有", () => {
    const lines = pageLines([
      {
        bounds: LETTER,
        items: [
          item(108, 600, "h", { endX: 114, eol: false }),
          item(114.5, 603.6, "i", { size: 6, endX: 118.5, eol: false }),
          item(118.5, 600, " is the hidden state", { endX: 200 }),
          bodyLine(580, "a plain line without any script"),
        ],
      },
    ])[0]!;
    expect(lines.map((line) => line.scripted)).toEqual([true, false]);
  });

  it("字体代号（fonts）：行里出现过的字体去重；并进来的脚注编号带上它的字体；没给字体时没有这个字段", () => {
    const [mixed, footnote, merged, plain] = pageLines([
      {
        bounds: LETTER,
        items: [
          item(108, 600, "The ", { endX: 130, eol: false, font: "f1" }),
          item(130, 600, "entity", { endX: 160, eol: false, font: "f2" }),
          item(160, 600, " names", { endX: 190, eol: false, font: "f1" }),
          item(190, 600, " are italic.", { endX: 240, font: "f1" }),
        ],
      },
      {
        bounds: LETTER,
        items: [
          // 编号自成一行（它的行尾标记已到），并回下一行开头。
          item(120.7, 305.6, "1", { size: 6, endX: 123.6, font: "sup" }),
          item(124.1, 301.8, "The source code is available", { size: 9, endX: 234, font: "f1" }),
        ],
      },
      {
        bounds: LETTER,
        items: [
          item(120.7, 305.6, "1", { size: 6, endX: 123.6 }),
          item(124.1, 301.8, "The source code is released", { size: 9, endX: 234 }),
        ],
      },
      { bounds: LETTER, items: [bodyLine(600, "plain")] },
    ]).map((lines) => lines[0]!);
    expect(mixed?.text).toBe("The entity names are italic.");
    expect(mixed?.fonts).toEqual(["f1", "f2"]);
    expect(footnote?.text.startsWith("1 The source code is available")).toBe(true);
    expect(footnote?.fonts).toEqual(["sup", "f1"]);
    expect("fonts" in (merged ?? {})).toBe(false);
    expect("fonts" in (plain ?? {})).toBe(false);
  });
});

describe("isEquationLine：公式行（排版保真视图不遮白、不覆盖）", () => {
  const at = (text: string, options: Partial<Line> = {}): Line => ({
    text,
    x: 108,
    endX: 504,
    y: 600,
    size: 10,
    leadSize: 10,
    open: false,
    ...options,
  });

  it("带上下标或数学记号、又没有可译的文字的行是公式行（算子名、夹在公式里的连接词不算文字）", () => {
    expect(isEquationLine(at("hi(l+1) = σ(∑ 1/ci,r W (l) o h(l)o )"))).toBe(true);
    expect(isEquationLine(at("A = (W − λI)−1 X~"))).toBe(true);
    expect(isEquationLine(at("lim x → 0"))).toBe(true);
    expect(isEquationLine(at("softmax(x)i", { scripted: true }))).toBe(true);
    // 带注记的整条公式、pdf.js 把它拆成的一截（上下标是它自己的）：夹着 with / for 也还是公式。
    expect(isEquationLine(at("Br) with Q", { scripted: true }))).toBe(true);
    expect(isEquationLine(at("for all i in V", { scripted: true }))).toBe(true);
    expect(isEquationLine(at("diag(Q(l)) with Q(br)", { scripted: true }))).toBe(true);
  });

  it("英文正文、带汉字的行、算子名和连接词之外的词都不是公式行", () => {
    expect(isEquationLine(at("where x is the input vector of the layer"))).toBe(false);
    // 带着上下标的正文行也不是。
    expect(isEquationLine(at("where h(l+1) is the hidden state", { scripted: true }))).toBe(false);
    expect(isEquationLine(at("其中 softmax(x)_i 的值由下式给出"))).toBe(false);
    expect(isEquationLine(at("其中 x ≥ 0。"))).toBe(false);
    expect(isEquationLine(at("max pooling is applied after each layer"))).toBe(false);
    // 没有上下标也没有数学记号的短行（「图 1」「Table 1」、只剩连接词的）不算。
    expect(isEquationLine(at("图 1"))).toBe(false);
    expect(isEquationLine(at("Table 1"))).toBe(false);
    expect(isEquationLine(at("with and or for"))).toBe(false);
    expect(isEquationLine(at("   "))).toBe(false);
  });
});

// ---------- R5-B/B2：跨公式拼句（被独立公式隔开的句子拼回一段再送译） ----------

describe("跨公式拼句（R5-B/B2）：bridgeFormulas", () => {
  /** 《Grounding LLM Reasoning under Incomplete Graph Evidence》第 8 页的真片段（坐标照抄）。 */
  const GROUNDING_PAGE8: PageTextSource = {
    bounds: { top: 792, bottom: 0, left: 0, right: 612 },
    items: [
      item(108, 700.2, "5.3 Entropic aggregation over alternative paths", { endX: 315.5 }),
      item(
        108,
        679.4,
        "Best-path selection is itself brittle when several explanations are plausible. Let",
        {
          endX: 421,
        },
      ),
      item(307, 662, "Epath(Xρ, γ, a; R)", { endX: 383.2 }),
      item(
        108,
        637.4,
        "and let ω ∈ ∆(Pq (R)) be a path reliability or relevance prior. For τ > 0, define",
        {
          endX: 425.6,
        },
      ),
    ],
  };

  it("句子被独立公式隔开：公式前后的正文接续并成一段，公式行打上 displayMath", () => {
    const [page] = pageTextIndex([GROUNDING_PAGE8]);
    expect(page.text.split("\n\n")).toEqual([
      "5.3 Entropic aggregation over alternative paths",
      "Best-path selection is itself brittle when several explanations are plausible. Let Epath(Xρ, γ, a; R) and let ω ∈ ∆(Pq (R)) be a path reliability or relevance prior. For τ > 0, define",
    ]);
    // 公式行标记了不遮白不覆盖；正文行没有。
    const merged = pageParagraphs([GROUNDING_PAGE8])[0]![1]!;
    expect(merged.paragraph.lines.map((line) => line.displayMath === true)).toEqual([
      false,
      true,
      false,
    ]);
  });

  it("小节标题后面直接跟公式不并（标题句末没有标点，但那是新句子）", () => {
    const source: PageTextSource = {
      ...GROUNDING_PAGE8,
      items: [
        item(108, 700.2, "3.2 The scoring function", { endX: 315.5 }),
        item(307, 662, "Epath(Xρ, γ, a; R)", { endX: 383.2 }),
      ],
    };
    const [page] = pageTextIndex([source]);
    // 标题自己一段；公式并不到它头上——后面没有接着的正文时整个不留在全文里。
    expect(page.text).toBe("3.2 The scoring function");
  });

  it("句子收尾了的正文后面的公式不并；后面小写起头的正文倒着把公式接上", () => {
    const source: PageTextSource = {
      bounds: { top: 792, bottom: 0, left: 0, right: 612 },
      items: [
        item(108, 679.4, "The aggregation is defined as follows.", { endX: 421 }),
        item(307, 662, "Epath(Xρ, γ, a; R)", { endX: 383.2 }),
        item(108, 637.4, "where ω is a path reliability prior over the candidate set.", {
          endX: 425.6,
        }),
      ],
    };
    const [page] = pageTextIndex([source]);
    expect(page.text.split("\n\n")).toEqual([
      "The aggregation is defined as follows.",
      "Epath(Xρ, γ, a; R) where ω is a path reliability prior over the candidate set.",
    ]);
  });

  it("表格数据行不是公式：句子没收尾也不把表格并进正文", () => {
    const source: PageTextSource = {
      bounds: { top: 792, bottom: 0, left: 0, right: 612 },
      items: [
        item(108, 679.4, "Table 1 shows the dataset statistics of", { endX: 421 }),
        item(108, 660, "40,943 14,951 14,541", { endX: 383.2 }),
      ],
    };
    const [page] = pageTextIndex([source]);
    expect(page.text.split("\n\n")).toEqual([
      "Table 1 shows the dataset statistics of",
      "40,943 14,951 14,541",
    ]);
  });

  it("拼不回任何正文的公式段不留在全文里（单独送译只会得到「这段不完整」的说明）", () => {
    const source: PageTextSource = {
      bounds: { top: 792, bottom: 0, left: 0, right: 612 },
      items: [
        item(108, 679.4, "The first paragraph ends here.", { endX: 421 }),
        item(307, 662, "Epath(Xρ, γ, a; R)", { endX: 383.2 }),
        item(108, 637.4, "The next paragraph starts a new sentence.", { endX: 425.6 }),
      ],
    };
    const [page] = pageTextIndex([source]);
    expect(page.text.split("\n\n")).toEqual([
      "The first paragraph ends here.",
      "The next paragraph starts a new sentence.",
    ]);
  });

  it("真实论文第 8 页（owner 意见 4 的实例）：被公式切开的整句拼回，式号与叠排碎片跟着段走", () => {
    const source = JSON.parse(
      readFileSync(resolve(__dirname, "fixtures/grounding-page8-items.json"), "utf8"),
    ) as PageTextSource;
    const [page] = pageTextIndex([source]);
    const paragraphs = page.text.split("\n\n");
    // 修前这三处是「…plausible. Let」/「Epath(Xρ, γ, a; R)」/「and let ω ∈ …」三段，
    // 模型对第一段回过「当前段内容不完整，仅包含一句未写完的英文…」。
    const merged = paragraphs.find((text) => text.includes("plausible. Let")) ?? "";
    expect(merged).toContain("plausible. Let");
    expect(merged).toContain("Epath(Xρ, γ, a; R)");
    expect(merged).toContain("and let ω ∈ ∆(Pq (R)) be a path reliability");
    expect(merged).toContain("For τ > 0, define");
    // 没有任何一段是孤零零的公式碎片。
    for (const text of paragraphs) {
      expect(
        text === "Epath(Xρ, γ, a; R)" || text === "EpathR (ρ) = −τ log",
        `孤立的公式段不该再出现：${text}`,
      ).toBe(false);
    }
    // Proposition 2 的话被公式接上的两处也在同一段里。
    const proposition = paragraphs.find((text) => text.startsWith("Proposition 2")) ?? "";
    expect(proposition).toContain("then EpathR (ρ) = min");
    // 小节标题还是自己一段。
    expect(paragraphs).toContain("5.3 Entropic aggregation over alternative paths");
    expect(paragraphs).toContain("5.4 Running example");
  });
});

describe("looksLikeMathLine：独立公式行（拼句用的宽认定）", () => {
  const at = (text: string, options: Partial<Line> = {}): Line => ({
    text,
    x: 108,
    endX: 504,
    y: 600,
    size: 10,
    leadSize: 10,
    open: false,
    ...options,
  });

  it("带词的公式行（Epath…）、全大写标签的图路径、叠排碎片都是公式行", () => {
    expect(looksLikeMathLine(at("Epath(Xρ, γ, a; R)"))).toBe(true);
    expect(looksLikeMathLine(at("EpathR (ρ) = −τ log"))).toBe(true);
    expect(looksLikeMathLine(at("X"))).toBe(true);
    expect(looksLikeMathLine(at("γ∈Pq (R)"))).toBe(true);
    expect(looksLikeMathLine(at("LOU SEAL MASCOTOF−−−−−−→ SAN FRANCISCO GIANTS"))).toBe(true);
    expect(looksLikeMathLine(at("a∈A(ρ,γ)"))).toBe(true);
  });

  it("正文行、表格数据行、图表题不是公式行", () => {
    expect(looksLikeMathLine(at("and let ω ∈ ∆(Pq (R)) be a path reliability prior"))).toBe(false);
    expect(looksLikeMathLine(at("where x is the input vector of the layer"))).toBe(false);
    expect(looksLikeMathLine(at("40,943 14,951 14,541"))).toBe(false);
    expect(looksLikeMathLine(at("Table 1: Dataset statistics"))).toBe(false);
    expect(looksLikeMathLine(at("其中 softmax(x)_i 的值由下式给出"))).toBe(false);
  });
});

// ---------- v0.4.6 验收第 2 / 4 条：标题块的作者名、嵌套上标、脚注编号（R-GCN 的形状） ----------

describe("v0.4.6 第 2 条：标题块里带星号的作者名不是公式行", () => {
  const at = (text: string, options: Partial<Line> = {}): Line => ({
    text,
    x: 108,
    endX: 504,
    y: 600,
    size: 10,
    leadSize: 10,
    open: false,
    ...options,
  });
  /** 《Modeling Relational Data with Graph Convolutional Networks》第 1 页标题块（坐标照抄）。 */
  const TITLE_BLOCK: PageTextSource = {
    bounds: { top: 792, bottom: 0 },
    items: [
      item(113.5, 688.5, "Modeling Relational Data with Graph Convolutional Networks", {
        endX: 498.5,
        size: 14.3,
      }),
      // 同等贡献的 ∗（U+2217）是上标小字：按记号认成公式行的话，作者名会被拼到标题后面、原样留着不译。
      item(87.8, 666.3, "Michael Schlichtkrull", { endX: 199, size: 12, eol: false }),
      item(199, 666.3, "∗", { size: 8, endX: 202.7 }),
      item(93.3, 655.3, "University of Amsterdam", { endX: 194.7, size: 10 }),
      item(72.3, 644.4, "m.s.schlichtkrull@uva.nl", { endX: 215.7, size: 10 }),
      item(262.6, 666.3, "Thomas N. Kipf", { endX: 345, size: 12, eol: false }),
      item(345, 666.3, "∗", { size: 8, endX: 348.9 }),
      item(255.3, 655.3, "University of Amsterdam", { endX: 356.7, size: 10 }),
      item(261.2, 644.4, "t.n.kipf@uva.nl", { endX: 350.8, size: 10 }),
      item(65.8, 104.8, "∗", { size: 6, endX: 69, eol: false }),
      item(69, 104.8, "Equal contribution.", { size: 9, endX: 139.2 }),
    ],
  };

  it("标题、每位作者、每个单位各成一段：作者名不拼到标题后面，也不当公式段丢掉", () => {
    expect(pageParagraphs([TITLE_BLOCK])[0]!.map((box) => box.paragraph.text)).toEqual([
      "Modeling Relational Data with Graph Convolutional Networks",
      "Michael Schlichtkrull∗",
      "University of Amsterdam m.s.schlichtkrull@uva.nl",
      "Thomas N. Kipf∗",
      "University of Amsterdam t.n.kipf@uva.nl",
      "∗Equal contribution.",
    ]);
    const lines = pageLines([TITLE_BLOCK])[0]!;
    // 作者名行不是公式行：排版保真里它照常遮白、覆盖译文。
    expect(isEquationLine(lines[1]!)).toBe(false);
    expect(isEquationLine(lines[3]!)).toBe(false);
  });

  it("两侧留空的 ∗ 还是运算符：卷积、星号算子的公式行照旧", () => {
    expect(isEquationLine(at("f ∗ g"))).toBe(false);
    expect(looksLikeMathLine(at("f ∗ g"))).toBe(true);
    expect(looksLikeMathLine(at("x ∗ y + z"))).toBe(true);
    expect(looksLikeMathLine(at("a∗b"))).toBe(true);
  });
});

describe("v0.4.6 第 4 条：嵌套上标并回上一行、脚注编号写成记号", () => {
  /** R-GCN 第 2 页右下角：R 的 d 上又叠着 (l+1)×d(l)，pdf.js 把高出一层的那截拆成了独立一行。 */
  const NESTED_SCRIPT: PageTextSource = {
    bounds: { top: 792, bottom: 0 },
    items: [
      item(319.5, 115.4, "i.e. as a linear combination of basis transformations V (l)b ∈", {
        endX: 558,
      }),
      item(319.5, 101, "R", { endX: 327, eol: false }),
      item(327, 103.9, "d", { size: 7, endX: 330.8, eol: false }),
      item(330.8, 107.6, "(l+1)×d(l)", { size: 7, endX: 365.8, eol: false }),
      item(369.9, 101, "with coefficients a(l)rb such that only the coeffi-", { endX: 558 }),
      item(319.5, 90, "cients depend on r. In the block-diagonal decomposition, we", {
        endX: 558,
      }),
    ],
  };

  it("高出一截的上标并回它所在的行（Rd(l+1)×d(l)），下一行小写起头的正文不再被接到它后面", () => {
    expect(pageLines([NESTED_SCRIPT])[0]!.map((line) => line.text)).toEqual([
      "i.e. as a linear combination of basis transformations V (l)b ∈",
      "Rd(l+1)×d(l)",
      "with coefficients a(l)rb such that only the coeffi-",
      "cients depend on r. In the block-diagonal decomposition, we",
    ]);
    expect(pageParagraphs([NESTED_SCRIPT])[0]!.map((box) => box.paragraph.text)).toEqual([
      "i.e. as a linear combination of basis transformations V (l)b ∈ Rd(l+1)×d(l)",
      "with coefficients a(l)rb such that only the coeffi-",
      "cients depend on r. In the block-diagonal decomposition, we",
    ]);
    // 并回去的那一行是公式行：排版保真里原样留着，不遮白不覆盖。
    expect(isEquationLine(pageLines([NESTED_SCRIPT])[0]![1]!)).toBe(true);
  });

  it("行首的上标编号（脚注号）在段文本里写成 [^1]，行本身的文字不变；小节编号不算", () => {
    const page: PageTextSource = {
      bounds: { top: 792, bottom: 0 },
      items: [
        item(66.7, 134.6, "1", { size: 6, endX: 69, eol: false }),
        item(72, 134.6, "R contains relations both in canonical direction (e.g. born in)", {
          size: 9,
          endX: 292.5,
        }),
        item(54, 120.8, "and in inverse direction (e.g. born in inv).", { size: 9, endX: 204.5 }),
        item(95.7, 464.3, "2.1 Relational graph convolutional networks", {
          size: 10.9,
          endX: 250.9,
        }),
      ],
    };
    expect(itemsToText(page.items, page.bounds).split("\n\n")).toEqual([
      "[^1] R contains relations both in canonical direction (e.g. born in) and in inverse direction (e.g. born in inv).",
      "2.1 Relational graph convolutional networks",
    ]);
    const lines = pageLines([page])[0]!;
    expect(lines[0]!.text).toBe(
      "1 R contains relations both in canonical direction (e.g. born in)",
    );
    expect(footnoteMarkerOf(lines[0]!)).toBe("1");
    expect(footnoteMarkerOf(lines[2]!)).toBeNull();
  });
});
