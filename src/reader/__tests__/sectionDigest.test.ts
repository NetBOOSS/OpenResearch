import { describe, expect, it } from "vitest";
import type { DocBlock, SectionSpan } from "../sectionMap";
import { digestPlanOf, fingerprintOf, isBackMatterTitle, MAX_INPUT_CHARS } from "../sectionDigest";
import type { LayoutBlock, PageLayout, SegmentState } from "../translateLayout";

/** 一个版面块：宽 246（54–300），从 top 往下排，每行高 12。 */
function blockOf(index: number, page: number, text: string, top: number): DocBlock {
  const lines = text.split("\n").length;
  return {
    index,
    page,
    position: index,
    text,
    offset: 0,
    end: text.length,
    box: { left: 54, right: 300, top, bottom: top - 12 * lines },
    size: 10,
    lineCount: lines,
    pageLeft: 0,
    pageWidth: 612,
    pageTop: 792,
    pageHeight: 792,
  };
}

/** 与某个版面块对得上的排版保真块（整段对一段译文）。 */
function partOf(block: DocBlock, share: Partial<LayoutBlock> = {}): LayoutBlock {
  return {
    key: `${block.page}-${block.index}`,
    rect: { ...block.box },
    masks: [],
    originalSize: 10,
    segmentIndex: 0,
    from: 0,
    to: 1,
    sourceText: block.text,
    lineCount: block.lineCount,
    ...share,
  };
}

const layoutOf = (pageNumber: number, parts: LayoutBlock[]): PageLayout => ({
  pageNumber,
  pageTop: 792,
  pageBottom: 0,
  pageLeft: 0,
  pageWidth: 612,
  blocks: parts,
});

const done = (translatedText: string): SegmentState => ({ status: "done", translatedText });
const pending = (): SegmentState => ({ status: "pending", translatedText: "" });

/** 手搭的一个节：标题在 titleBlock，范围 [startBlock, endBlock)。 */
function spanOf(
  key: string,
  title: string,
  titleBlock: number | null,
  startBlock: number | null,
  endBlock: number | null,
): SectionSpan {
  return {
    key,
    title,
    titleZh: null,
    page: 1,
    endPage: 1,
    level: 0,
    source: "bookmark",
    titleBlock,
    startBlock,
    endBlock,
    located: "title",
    anchorText: title,
  };
}

describe("digestPlanOf：每个目录节点一份要点输入（P5E2/F3）", () => {
  // 第 1 页：3 方法（块 1）下有 3.1 构造（块 3）；块 5 是表格、块 6 是图表题（版面里没有它们）。
  const text0 = "In claim verification, retrieved evidence is combined.";
  const text2 = "We present Evidential\nGraph Reasoning for LLMs.";
  const text4 = "The graph is built from retrieved triples and fused by belief propagation.";
  const blocks = [
    blockOf(0, 1, text0, 700),
    blockOf(1, 1, "3 Method", 660),
    blockOf(2, 1, text2, 620),
    blockOf(3, 1, "3.1 Construction", 560),
    blockOf(4, 1, text4, 520),
    blockOf(5, 1, "Method F1 64.46 62.9", 460),
    blockOf(6, 1, "Table 1: Results on AVeriTeC.", 420),
    blockOf(7, 1, "References", 380),
    blockOf(8, 1, "[1] Sadeghi et al. Evidential Graph Reasoning. 2024.", 340),
  ];
  const layout = layoutOf(1, [
    partOf(blocks[0]!, { segmentIndex: 0 }),
    partOf(blocks[2]!, { segmentIndex: 1 }),
    partOf(blocks[4]!, { segmentIndex: 2 }),
  ]);
  const zh0 = "在声明核验中，检索到的证据会被整合起来。";
  const zh2 = "我们提出了面向大语言模型的证据图推理方法。";
  const segments = [done(zh0), done(zh2), done(text4)];

  it("有译文的段用译文，没有的用英文原文；标题块不进正文；每段带锚", () => {
    const plan = digestPlanOf(
      [
        spanOf("0", "Method", 1, 0, 3),
        spanOf("1", "Construction", 3, 3, 9),
        spanOf("2", "References", 7, 7, 9),
      ],
      blocks,
      [layout],
      segments,
    );
    // 标题就是参考文献的节点不生成。
    expect(plan.skipped).toEqual([{ key: "2", reason: "back-matter" }]);
    expect(plan.items.map((item) => [item.key, item.title, item.level, item.position])).toEqual([
      ["0", "Method", 0, 0],
      ["1", "Construction", 0, 1],
    ]);
    // 「3 方法」：文首并入的那一段 + 标题后面、子节标题之前的一段；标题自己不算。
    expect(plan.inputs[0]!.paragraphs).toEqual([zh0, zh2]);
    // 「3.1 构造」：自己的正文；表格、图表题不在里头；正文写到参考文献就截住。这一段没有译文，用原文。
    expect(plan.inputs[1]!.paragraphs).toEqual([text4]);
    expect(plan.items[0]!.fingerprint).toBe(fingerprintOf([zh0, zh2]));
    expect(plan.inputs[1]!.fingerprint).toBe(plan.items[1]!.fingerprint);
    // 锚：每段在哪个块、哪一页、拿哪段原文去页面上找（换行接上，断词连字符去掉；太长截在词边）。
    expect(plan.inputs[0]!.anchors).toEqual([
      { block: 0, page: 1, needle: text0 },
      { block: 2, page: 1, needle: "We present Evidential Graph Reasoning for LLMs." },
    ]);
    expect(plan.inputs[1]!.anchors).toEqual([
      {
        block: 4,
        page: 1,
        needle: "The graph is built from retrieved triples and fused by belief",
      },
    ]);
  });

  it("一行太短时落点的原文接上第二行；最多 70 个字、不截半个词", () => {
    const long = blockOf(
      20,
      2,
      "Short line.\nA much longer second line that carries the needle text onward.",
      700,
    );
    const plan = digestPlanOf(
      [spanOf("x", "X", null, 0, 1)],
      [long],
      [layoutOf(2, [partOf(long)])],
      [],
    );
    expect(plan.inputs[0]!.anchors).toEqual([
      {
        block: 20,
        page: 2,
        needle: "Short line. A much longer second line that carries the needle text",
      },
    ]);
  });

  it("跨栏的两块译文接起来；其中一块还没有译文，整段用原文", () => {
    const wide = blockOf(0, 1, "Left half of the para-\ngraph.\nRight half continues here.", 700);
    wide.box = { left: 54, right: 560, top: 700, bottom: 664 };
    const left: LayoutBlock = {
      ...partOf(wide, { sourceText: "Left half of the para-\ngraph." }),
      rect: { left: 54, right: 300, top: 700, bottom: 676 },
    };
    const right: LayoutBlock = {
      ...partOf(wide, { segmentIndex: 1, sourceText: "Right half continues here." }),
      rect: { left: 320, right: 560, top: 700, bottom: 688 },
    };
    const layout2 = layoutOf(1, [left, right]);
    const spans = [spanOf("a", "Wide", null, 0, 1)];
    const both = digestPlanOf(
      spans,
      [wide],
      [layout2],
      [done("段落的前一半。"), done("后一半在这里继续。")],
    );
    expect(both.inputs[0]!.paragraphs).toEqual(["段落的前一半。后一半在这里继续。"]);
    const half = digestPlanOf(spans, [wide], [layout2], [done("段落的前一半。"), pending()]);
    expect(half.inputs[0]!.paragraphs).toEqual([
      "Left half of the paragraph. Right half continues here.",
    ]);
    // 字面相同、矩形不在这一段里的版面块不算它的。
    const elsewhere = layoutOf(1, [
      { ...left, rect: { left: 54, right: 300, top: 200, bottom: 176 } },
    ]);
    expect(digestPlanOf(spans, [wide], [elsewhere], []).items).toEqual([]);
  });

  it("译文里的公式记号去掉；只有公式的块（版面里没有它）不算正文", () => {
    const math = blockOf(0, 1, "Let $x = 1$ and $y = 2$ hold for all $z$.", 700);
    const formula = blockOf(1, 1, "x = 1; y = 2", 650);
    const plan = digestPlanOf(
      [spanOf("m", "Math", null, 0, 2)],
      [math, formula],
      [layoutOf(1, [partOf(math)])],
      [done("设 $x = 1$、$y = 2$ 对所有 $z$ 成立。")],
    );
    expect(plan.inputs[0]!.paragraphs).toEqual(["设 x = 1、y = 2 对所有 z 成立。"]);
  });

  it("没有自己正文的节点、落不到位的节点不生成", () => {
    const onlyTitle = spanOf("t", "Experiments", 1, 1, 2);
    const empty = spanOf("e", "Again", 3, 3, 3);
    const broken = spanOf("b", "Broken", null, null, null);
    const tablesOnly = spanOf("c", "Only Tables", null, 5, 7);
    const plan = digestPlanOf([onlyTitle, empty, broken, tablesOnly], blocks, [layout], segments);
    expect(plan.items).toEqual([]);
    expect(plan.skipped).toEqual([
      { key: "t", reason: "no-body" },
      { key: "e", reason: "no-body" },
      { key: "b", reason: "unplaced" },
      { key: "c", reason: "no-body" },
    ]);
  });

  it("指纹：同样的段落同一个值，换了译文就变", () => {
    const construction = spanOf("1", "Construction", 3, 3, 7);
    const english = digestPlanOf([construction], blocks, [layout], segments).items[0]!.fingerprint;
    expect(english).toBe(
      digestPlanOf([construction], blocks, [layout], segments).items[0]!.fingerprint,
    );
    const retranslated = digestPlanOf(
      [construction],
      blocks,
      [layout],
      [done(zh0), done(zh2), done("图由检索到的三元组构成，再经融合。")],
    ).items[0]!.fingerprint;
    expect(retranslated).not.toBe(english);
    expect(fingerprintOf(["甲", "乙"])).not.toBe(fingerprintOf(["甲乙"]));
    expect(fingerprintOf(["甲", "乙", "丙"])).not.toBe(fingerprintOf(["甲", "丙"]));
    expect(fingerprintOf([])).toMatch(/^[0-9a-f]+$/u);
  });

  it("太长的节只送前面的段落（整段截）", () => {
    const many = Array.from({ length: 40 }, (_, index) =>
      blockOf(index, 1, `Paragraph number ${index}. ${"word ".repeat(200)}`, 700 - index * 20),
    );
    const plan = digestPlanOf(
      [spanOf("0", "Long", null, 0, many.length)],
      many,
      [
        layoutOf(
          1,
          many.map((block) => partOf(block)),
        ),
      ],
      [],
    );
    const input = plan.inputs[0]!;
    const sent = input.paragraphs.reduce((sum, text) => sum + text.length, 0);
    expect(sent).toBeLessThanOrEqual(MAX_INPUT_CHARS);
    // 每段一千字上下：送了十几段就到上限。
    expect(input.paragraphs.length).toBeGreaterThan(10);
    expect(input.paragraphs.length).toBeLessThan(20);
    expect(input.anchors).toHaveLength(input.paragraphs.length);
  });

  it("参考文献 / 致谢的标题认得出（带编号、大小写、中文）", () => {
    for (const title of [
      "References",
      "7 References",
      "REFERENCES",
      "Bibliography",
      "Acknowledgements",
      "8 Acknowledgment",
      "参考文献",
      "致谢",
      "致謝",
    ]) {
      expect(isBackMatterTitle(title), title).toBe(true);
    }
    for (const title of [
      "Referential Transparency in Logic",
      "3 Related Work",
      "Acknowledging Prior Art in Systems",
      "Introduction",
    ]) {
      expect(isBackMatterTitle(title), title).toBe(false);
    }
  });

  it("标题块里并进来的正文算这一节的（用原文）；并进来的若是下一节的标题不要；按目标坐标落位的节不跳过起点那一块", () => {
    // 第 9 篇上的实情：A.1 的标题和第一段正文并成一块；G 的标题和 G.1 的标题并成一块；
    // 「The Confidence Parameter」是按书签目标坐标落到它下面第一块正文上的（那一块不是标题）。
    const merged = blockOf(
      0,
      1,
      "A.1 Evidence Context Construction Details Claims are often in raw text format.\nWe extract them first.",
      700,
    );
    const twoHeadings = blockOf(1, 1, "G Additional analyses\nG.1 The Confidence Parameter", 640);
    const body = blockOf(
      2,
      1,
      "The confidence is supplied by the identifier rather than computed.",
      560,
    );
    const layout2 = layoutOf(1, [partOf(merged), partOf(twoHeadings), partOf(body)]);
    const plan = digestPlanOf(
      [
        { ...spanOf("a", "Evidence Context Construction Details", 0, 0, 1), located: "title" },
        { ...spanOf("g", "Additional analyses", 1, 1, 2), located: "title" },
        { ...spanOf("c", "The Confidence Parameter", 2, 2, 3), located: "dest" },
      ],
      [merged, twoHeadings, body],
      [layout2],
      [],
    );
    // G 底下只有下一节的标题：没有自己的正文，不生成。
    expect(plan.skipped).toEqual([{ key: "g", reason: "no-body" }]);
    expect(plan.inputs.map((input) => input.key)).toEqual(["a", "c"]);
    expect(plan.inputs[0]!.paragraphs).toEqual([
      "Claims are often in raw text format. We extract them first.",
    ]);
    // 并进来的那一块落在它自己身上：落点的原文从这一块的开头取（≤ 70 字）。
    expect(plan.inputs[0]!.anchors[0]).toMatchObject({ block: 0, page: 1 });
    expect(
      plan.inputs[0]!.anchors[0]!.needle.startsWith(
        "A.1 Evidence Context Construction Details Claims",
      ),
    ).toBe(true);
    expect([...plan.inputs[0]!.anchors[0]!.needle].length).toBeLessThanOrEqual(70);
    expect(plan.inputs[1]!.paragraphs).toEqual([
      "The confidence is supplied by the identifier rather than computed.",
    ]);
  });
});
