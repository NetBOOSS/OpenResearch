import { describe, expect, it } from "vitest";
import {
  blockViewOf,
  buildPageLayouts,
  cleanTranslatedText,
  fitText,
  isFormulaOnly,
  layoutPerf,
  linearize,
  sliceByFraction,
  translationTextWithoutTables,
  type LayoutBlock,
  type SegmentState,
} from "../translateLayout";
import { pageTextIndex, type PageTextSource, type TextItem } from "../text";
import { locateSpans, pageStartOffsets } from "../locate";

/** 美国信纸（x 0–612、y 20–792）。 */
const LETTER = { top: 792, bottom: 20, left: 0, right: 612 };

/** 一个文字片段：自成一行（行尾有 EOL），字号默认 10，每个字符宽 5pt。 */
function item(
  text: string,
  x: number,
  y: number,
  options: { size?: number; width?: number; font?: string } = {},
) {
  const size = options.size ?? 10;
  const width = options.width ?? text.length * 5;
  return {
    str: text,
    transform: [size, 0, 0, size, x, y],
    width,
    height: size,
    hasEOL: true,
    // 没给字体就不带这个字段。
    ...(options.font === undefined ? {} : { fontName: options.font }),
  } satisfies TextItem;
}

/** 一页素材：直接给片段。 */
function srcItems(items: TextItem[], bounds = LETTER): PageTextSource {
  return { items, bounds };
}

/** 把文字补到 100 个字符：排满整栏（每字符 5pt，行尾到 554）。 */
const full = (text: string) => text.padEnd(100, "x");

/** 一行里的一个片段：字号默认 10，每个字符宽半个字号；`gap` 是这个片段后面留的空白。 */
type RunSpec = { text: string; size?: number; font?: string; gap?: number };

/** 一行由几个片段拼成（同一条基线，只有最后一个片段带行尾标记）。 */
function runsLine(runs: RunSpec[], y: number, x = 54): TextItem[] {
  let cursor = x;
  return runs.map((run, index) => {
    const size = run.size ?? 10;
    const width = run.text.length * size * 0.5;
    const made = item(run.text, cursor, y, { size, width, font: run.font });
    cursor += width + (run.gap ?? 0);
    return { ...made, hasEOL: index === runs.length - 1 };
  });
}

type LineSpec = { text: string; x?: number; y: number; size?: number; width?: number };

/** 一页：正文行自上而下排（y 递减）；页面范围是美国信纸（x 0–612、y 20–792）。 */
function srcPage(lines: LineSpec[], bounds = LETTER): PageTextSource {
  return { items: lines.map((line) => item(line.text, line.x ?? 54, line.y, line)), bounds };
}

/** 单栏整宽的一行（54–558）。 */
const wideLine = (text: string, y: number): LineSpec => ({ text, y, width: 504 });

const segment = (overrides: Partial<SegmentState>): SegmentState => ({
  status: "done",
  translatedText: "这是对应的译文。",
  ...overrides,
});

describe("段落 ↔ 翻译段的对位（buildPageLayouts）", () => {
  it("每段独占一个段落：块拿整段译文份额 [0,1]，遮白矩形逐行齐备", () => {
    const pages = [
      srcPage([wideLine("The first paragraph of the paper.", 700)]),
      srcPage([wideLine("The second paragraph goes here.", 700)]),
    ];
    const layouts = buildPageLayouts(pages, [
      "The first paragraph of the paper.",
      "The second paragraph goes here.",
    ]);
    expect(layouts).toHaveLength(2);
    expect(layouts[0]!.blocks).toHaveLength(1);
    expect(layouts[1]!.blocks).toHaveLength(1);
    expect(layouts[0]!.blocks[0]).toMatchObject({ segmentIndex: 0, from: 0, to: 1 });
    expect(layouts[1]!.blocks[0]).toMatchObject({ segmentIndex: 1, from: 0, to: 1 });
    // 遮白逐行给：单行段落一行一条遮白。
    expect(layouts[0]!.blocks[0]!.masks).toHaveLength(1);
    // 页面范围带出来了（屏幕坐标换算的基准）。
    expect(layouts[0]).toMatchObject({ pageNumber: 1, pageTop: 792, pageBottom: 20, pageLeft: 0 });
  });

  it("合并段（后端把相邻短段并成一段）：译文按原文长度比例切开，边界相接、最后一块到尾", () => {
    const first = "The first paragraph has a dozen words in it here.";
    const second = "Second one is short.";
    const merged = `${first} ${second}`;
    const layouts = buildPageLayouts(
      [srcPage([wideLine(first, 700), wideLine(second, 670)])],
      [merged],
    );
    const blocks = layouts[0]!.blocks;
    expect(blocks).toHaveLength(2);
    expect(blocks.every((block) => block.segmentIndex === 0)).toBe(true);
    const head = blocks[0]!;
    const tail = blocks[1]!;
    // 长段占的份额大；两块共享边界；末块到 1。
    expect(head.to).toBeCloseTo(tail.from, 10);
    expect(head.to).toBeGreaterThan(head.from);
    expect(head.to).toBeGreaterThan(0.6);
    expect(head.to).toBeLessThan(1);
    expect(tail.to).toBe(1);
    // 切片拼回来正好是整段译文。
    const translated = "这是合并段切出来的译文，长度无所谓，按比例切开。";
    expect(
      sliceByFraction(translated, head.from, head.to) +
        sliceByFraction(translated, tail.from, tail.to),
    ).toBe(translated);
    // 各块上屏的是自己那一截；「展开」浮层里给的是整段。
    const states = [segment({ translatedText: translated })];
    expect(blockViewOf(head, states).text).toBe(sliceByFraction(translated, head.from, head.to));
    expect(blockViewOf(head, states).fullText).toBe(translated);
    expect(blockViewOf(tail, states).text).not.toBe(blockViewOf(head, states).text);
  });

  it("标题折行被后端接成一段：版面也合并成一个多行块，不再拆成两个一行块", () => {
    const titleHead = "Evidential Graph Reasoning for LLM Factuality";
    const titleTail = "of Retrieved Triples";
    const body = "The body starts under the title. ".repeat(5).trim();
    const pages = [
      srcPage([
        { text: titleHead, y: 700, size: 14, width: 420 },
        { text: titleTail, x: 190, y: 684, size: 14, width: 180 },
        wideLine(body, 660),
      ]),
    ];
    const layouts = buildPageLayouts(pages, [`${titleHead} ${titleTail}`, body]);

    expect(layouts[0]!.blocks).toHaveLength(2);
    const title = layouts[0]!.blocks[0]!;
    const squeeze = (text: string) => text.split(/\s+/u).filter(Boolean).join(" ");
    expect(squeeze(title.sourceText)).toBe(squeeze(`${titleHead} ${titleTail}`));
    expect(title.lineCount).toBe(2);
    expect(title.segmentIndex).toBe(0);
    expect(title.from).toBe(0);
    expect(title.to).toBe(1);
    const states = [segment({ translatedText: "中文标题完整地放回标题区。" }), segment({})];
    expect(blockViewOf(title, states).oneLine).toBe(false);
    expect(translationTextWithoutTables(pages)).toContain(`${titleHead} ${titleTail}`);
  });

  it("段落里混进一条超出栏宽的行（栏内块 + 整宽块）：份额按面积分摊", () => {
    // 第二行一直排到 420（超出左栏的 296）：它不属于任何栏，自成整宽一块；
    // 一、三两行留在左栏，合成另一块——两块各拿按面积分摊的一截译文。
    const l1 = "left column line one with words";
    const wide = "an overrunning line that crosses the column edge";
    const l3 = "left column line three with words";
    const lines = [
      { text: l1, y: 700, width: 242 },
      { text: wide, y: 688, width: 366 },
      { text: l3, y: 676, width: 242 },
    ];
    const text = [l1, wide, l3].join(" ");
    const layouts = buildPageLayouts([srcPage(lines)], [text]);
    const blocks = layouts[0]!.blocks;
    expect(blocks).toHaveLength(2);
    const columnBlock = blocks[0]!;
    const wideBlock = blocks[1]!;
    expect(columnBlock.rect.left).toBe(54);
    expect(columnBlock.rect.right).toBeLessThan(300);
    expect(wideBlock.rect.right).toBeGreaterThan(400);
    expect(columnBlock.segmentIndex).toBe(0);
    expect(wideBlock.segmentIndex).toBe(0);
    expect(columnBlock.from).toBe(0);
    expect(columnBlock.to).toBeCloseTo(wideBlock.from, 10);
    expect(wideBlock.to).toBe(1);
    expect(columnBlock.to).toBeGreaterThan(0.5);
    const translated = "混进整宽行的段落切出来的译文按面积分摊，拼回来要一字不差。";
    expect(
      sliceByFraction(translated, columnBlock.from, columnBlock.to) +
        sliceByFraction(translated, wideBlock.from, wideBlock.to),
    ).toBe(translated);
  });

  it("对不上任何翻译段的段落：segmentIndex 为 null（首段之前这类），份额为 0", () => {
    const pages = [
      srcPage([wideLine("A lead-in line that was never sent for translation.", 700)]),
      srcPage([wideLine("The only translated paragraph of this paper.", 700)]),
    ];
    const layouts = buildPageLayouts(pages, ["The only translated paragraph of this paper."]);
    expect(layouts[0]!.blocks[0]).toMatchObject({ segmentIndex: null, from: 0, to: 0 });
    expect(layouts[1]!.blocks[0]).toMatchObject({ segmentIndex: 0, from: 0, to: 1 });
  });

  it("段落偏移与 pageTextIndex 的锚点同源：每段独占一段翻译时块数 = 锚点数", () => {
    const pages = [
      srcPage([
        wideLine("first paragraph on page one.", 700),
        wideLine("second paragraph on page one.", 660),
      ]),
    ];
    const anchors = pageTextIndex(pages)[0]!.anchors;
    const single = buildPageLayouts(pages, [
      "first paragraph on page one.",
      "second paragraph on page one.",
    ]);
    expect(single[0]!.blocks).toHaveLength(anchors.length);
    // 偏移累加也一致（每段 +2 的空行分隔，两边共用同一套函数）。
    expect(anchors[1]!.offset).toBe(anchors[0]!.offset + "first paragraph on page one.".length + 2);
  });

  it("对位用的是与页起点同一张全文地图（locateSpans 的段落页码一致）", () => {
    const pages = [
      srcPage([
        wideLine("page one first paragraph text.", 700),
        wideLine("page one second paragraph text.", 660),
      ]),
      srcPage([wideLine("page two only paragraph text.", 700)]),
    ];
    const texts = [
      "page one first paragraph text.",
      "page one second paragraph text.",
      "page two only paragraph text.",
    ];
    const layouts = buildPageLayouts(pages, texts);
    const indexes = pageTextIndex(pages);
    const starts = pageStartOffsets(indexes.map((page) => page.text));
    const spans = locateSpans(indexes.map((page) => page.text).join("\n\n"), texts);
    // 第 i 段的块落在第几页，按全文偏移算出来也是第几页（两边共用同一套偏移函数）。
    for (const layout of layouts) {
      for (const block of layout.blocks) {
        if (block.segmentIndex === null) {
          continue;
        }
        const start = spans[block.segmentIndex]!.start;
        let page = 0;
        for (let i = 0; i < starts.length; i += 1) {
          if ((starts[i] ?? 0) <= start) {
            page = i + 1;
          }
        }
        expect(page).toBe(layout.pageNumber);
      }
    }
  });

  it("性能读数：整篇的构建耗时记进 layoutPerf.buildMs", () => {
    buildPageLayouts([srcPage([wideLine("one line of text for timing.", 700)])], ["x"]);
    expect(layoutPerf.buildMs).toBeGreaterThan(0);
  });
});

describe("原样留着不覆盖的段落：公式行、表格、图表里的文字", () => {
  /** 各块的上沿（y + 字号），按版面自上而下的顺序。 */
  const topsOf = (page: PageTextSource, segmentTexts: string[] = []) =>
    buildPageLayouts([page], segmentTexts)[0]!.blocks.map((block) => block.rect.top);

  it("段落里的公式行不遮白不覆盖：它两侧的正文各成一块，各归各的翻译段（偏移按段文本的拼法累加，同样的行文字出现过几次都不认错）", () => {
    // R-GCN 第 2、3 页的形状：公式行从栏的左边起排、公式编号顶到右边，和前后的正文行距一样，
    // 分段时并进了同一段（公式 → 两条正文 → 又一条公式 → 正文）。
    const body = " = σ(∑ W (l) h(l)o )";
    const repeated = "where the activation function is applied after aggregation.";
    // 这一行以 `repeated` 收尾：段里的第二次出现落在这第二块正文里（离块尾不到一块远），
    // 末尾那一行是第三次出现——三块各归各的翻译段。
    const middle = `Indeed. The rest of this line keeps it full, so we restate it: ${repeated}`;
    const page = srcItems([
      item("The layer update is defined as", 54, 700, { width: 140 }),
      ...runsLine(
        [
          { text: "h" },
          { text: "i", size: 6 },
          { text: body, gap: 543 - (60 + 5 + 3 + body.length * 5) },
          { text: "(1)" },
        ],
        688,
        60,
      ),
      item(repeated, 54, 676, { width: 504 }),
      item(middle, 54, 664, { width: 504 }),
      ...runsLine(
        [{ text: "z" }, { text: " = σ(Wh)", gap: 543 - (60 + 5 + 8 * 5) }, { text: "(2)" }],
        652,
        60,
      ),
      // 末尾这行文字在段里已经是第三次出现（第二块正文的首行、末行里各有过一次）。
      item(repeated, 54, 640, { width: 504 }),
    ]);
    const blocks = buildPageLayouts(
      [page],
      ["The layer update is defined as", `${repeated} ${middle}`, repeated],
    )[0].blocks;
    expect(blocks.map((block) => block.segmentIndex)).toEqual([0, 1, 2]);
    // 两块正文各只有自己那几行的遮白；公式行（基线 688 与 652）不在任何块的矩形里。
    expect(blocks[1]!.masks).toHaveLength(2);
    expect(blocks[2]!.masks).toHaveLength(1);
    for (const block of blocks) {
      expect(block.rect.bottom > 688 || block.rect.top < 688).toBe(true);
      expect(block.rect.bottom > 652 || block.rect.top < 652).toBe(true);
    }
    // 公式行照常留在全文里：全文与翻译段都没变，缓存照常复用。
    expect(pageTextIndex([page])[0]!.text).toContain("hi = σ(∑ W (l) h(l)o ) (1) where");
  });

  it("块归哪一段看的是块的首字符：后一段的原文在这一块的首行里也出现过、被定位到那一行里时，这一块仍归自己那一段", () => {
    // 下一句在正文里出现过一次、后来又自成一段：按顺序定位，它被定位到正文里的那一次（落在
    // 公式下面那一块的首行里）。那一块归段看的是自己第一个字符的位置，不是首行的末尾。
    const again = "See Section 4 for details.";
    const page = srcItems([
      item("The update rule is given by", 54, 700, { width: 140 }),
      item("y = W x + b", 60, 688, { width: 50 }),
      item(`We use the same optimizer as before. ${again}`, 54, 676, { width: 280 }),
      item(again, 54, 640, { width: 110 }),
    ]);
    const blocks = buildPageLayouts(
      [page],
      ["The update rule is given by", `We use the same optimizer as before. ${again}`, again],
    )[0].blocks;
    expect(blocks.map((block) => block.segmentIndex)).toEqual([0, 1, 2]);
  });

  it("公式两侧的正文对到同一个翻译段（后端把隔着公式的两截并成了一段）：译文按两块原文的长度分摊", () => {
    const first = "The first piece of prose.";
    const second = "The second piece of prose is quite a bit longer than the first one.";
    const page = srcItems([
      item(first, 54, 700, { width: 120 }),
      item("y = W x + b", 60, 688, { width: 60 }),
      item(second, 54, 676, { width: 270 }),
    ]);
    const blocks = buildPageLayouts([page], [`${first} y = W x + b ${second}`])[0].blocks;
    expect(blocks.map((block) => block.segmentIndex)).toEqual([0, 0]);
    expect(blocks[0]!.from).toBe(0);
    expect(blocks[0]!.to).toBeCloseTo(first.length / (first.length + second.length), 10);
    expect(blocks[1]!.from).toBeCloseTo(blocks[0]!.to, 10);
    expect(blocks[1]!.to).toBeCloseTo(1, 10);
  });

  it("整段都是公式行：一块也不出", () => {
    const page = srcPage([
      { text: "1 + 2", y: 700, x: 60, width: 30 },
      { text: "3 + 4", y: 688, x: 60, width: 30 },
      { text: "5 + 6", y: 676, x: 60, width: 30 },
    ]);
    expect(buildPageLayouts([page], ["1 + 2 3 + 4 5 + 6"])[0]!.blocks).toEqual([]);
  });

  it("每行自成一段的表不覆盖：数据行是种子，上下相接、同一字号的表头与零碎行一层层并进来，与表格搭不上的同类行不并；表题、表格下面的小节标题照常译", () => {
    // R-GCN 第 6 页的形状：数字多的行各自成段；表头上方还有折成两行的一层（离数据行最近，
    // 先并进来），最上面那层「Model」离数据行隔着一层，第二轮才并进来。末行折下来的半行没有数字，
    // 靠「挨着上一行」并进来；「Mean of all tasks」带着小写词又没有数，靠上下被表格夹住并进来。
    // 小节标题取综述第 7 页的形状：12pt 紧贴在表格下面，字面上也像表格的一部分。
    const page = srcPage([
      wideLine("Table 1: Dataset Statistics", 740),
      { text: "Model", y: 728, x: 100, width: 30 },
      { text: "Benchmark Results", y: 716, x: 100, width: 150 },
      { text: "Reported In Prior Work", y: 704, x: 100, width: 150 },
      { text: "Train 38943 13951 14041 544303", y: 692, x: 100, width: 230 },
      // 长得像表格的一部分、就排在最宽那一行的右边，但横向与表格搭不上。
      { text: "Note A", y: 692, x: 330, width: 50 },
      { text: "Valid 1000 500 500 86835", y: 680, x: 100, width: 200 },
      { text: "Mean of all tasks", y: 668, x: 100, width: 85 },
      { text: "Test 1000 1000 59071", y: 646, x: 100, width: 170 },
      { text: "With Full Training Data", y: 634, x: 100, width: 110 },
      { text: "4 Experiments", y: 622, x: 54, width: 85, size: 12 },
      wideLine("We use the datasets listed above for all of the following experiments.", 604),
      wideLine("Each model is trained for at most 200 epochs on every dataset.", 592),
    ]);
    // 表题照常译；表格里的行不出块。
    expect(topsOf(page)).toEqual([750, 702, 634, 614]);
  });

  it("并排的两半是一张表：左半的格子没有数、与右半的数据行也不在同一条基线上（综述第 9 页的形状）", () => {
    // pdf.js 把同一行的几个格各拆成一段；左半的行距和右半不一样。种子只有右半带数的那一行，
    // 整行的线条、左右两半的格子都要靠「跟表格范围相接」一层层并进来。
    const cell = (text: string, y: number, x: number, width: number) => ({ text, y, x, width });
    const row = (left: string, y: number, right: string) => [
      cell(left, y, 100, left.length * 5),
      cell("√", y, 215, 8),
      cell(right, y, 250, 150),
    ];
    const page = srcPage([
      cell("Representative Model Technique Backbone Trg-I Trg-C", 740, 100, 300),
      cell("Code4Struct ZS Pr Code-davinci-002 - - 50.6 36.0", 728, 100, 300),
      ...row("Code4UIE ICL", 716, "GPT-3.5-turbo-16k - 37.4 - 21.3"),
      cell("Code4Struct ICL Code-davinci-002 - - 62.1 58.5", 704, 100, 300),
      ...row("TANL SFT", 692, "T5-base 72.9 68.4 50.1 47.6"),
      cell("Text2Event SFT T5-large - 71.9 - 53.8", 680, 100, 300),
      ...row("UIE SFT", 668, "T5-large - 73.36 - 54.79"),
      wideLine("As can be seen from these results, the models differ in every setting.", 640),
    ]);
    expect(topsOf(page)).toEqual([650]);
  });

  it("均值加减标准差的宽表不覆盖：每行自成一段、一行二三十个词（数和「±」各占一半），照样认成数据行；表头并进来，跨栏的表头行、表题、表下的正文照常译（EMQA 第 6 页的形状）", () => {
    // 真实版面里每行 19–20 个词：按「十个词上下」卡词数的话一行也认不出来，整张表的数据行都会被译文盖住。
    // 最上面那行跨栏表头带着小写词（"map output space"），字面上分不出和一句话的区别，不并进表格：
    // 它独占一行，照常译了位置也不变。
    const cell = (text: string, y: number, x: number, width: number, size = 9) => ({
      text,
      y,
      x,
      width,
      size,
    });
    const page = srcPage([
      cell("Top-down map output space Egocentric pixel output space", 709, 218, 259, 8),
      cell("Method IoU Recall Precision IoU Recall Precision", 693, 100, 392, 8),
      cell("LangOnly 4.75 ± 0.14 14.41 ± 0.62 6.98 ± 0.18 5.26 ± 0.18 14.57 ± 0.62", 677, 100, 394),
      cell(
        "EgoSemSeg 22.89 ± 0.69 35.85 ± 1.06 38.45 ± 1.07 23.42 ± 0.73 36.06 ± 1.06",
        666,
        100,
        397,
      ),
      cell(
        "EgoBuffer-Avg [13] 0.07 ± 0.01 0.37 ± 0.06 0.24 ± 0.03 0.11 ± 0.01 0.40 ± 0.06",
        655,
        100,
        400,
      ),
      cell("Ours 27.42 ± 0.64 60.81 ± 1.28 31.94 ± 0.60 28.04 ± 0.94 60.96 ± 1.41", 644, 100, 403),
      cell(
        "Table 1. EMQA results for our model and baselines in both output spaces.",
        578,
        79,
        437,
      ),
      wideLine(
        full("We compare against several competitive baselines on the public benchmark."),
        555,
      ),
      wideLine(
        full("Each model is trained with the same optimizer and schedule for fairness."),
        543,
      ),
    ]);
    // 表题（Table 1. …）照常译，出块。
    expect(topsOf(page)).toEqual([717, 587, 565]);
  });

  it("同一栏里一上一下两张表：各扩各的，夹在中间的正文和表下的正文照常译（R-GCN 第 4 页的形状）", () => {
    const page = srcPage([
      { text: "Dataset AIFB MUTAG BGS AM", y: 740, x: 100, width: 150 },
      { text: "Entities 8,285 52,269 45,055 12,905", y: 728, x: 100, width: 190 },
      { text: "Relations 45 23 103 133", y: 716, x: 100, width: 160 },
      wideLine("As a baseline for our experiments, we compare against recent methods.", 690),
      wideLine("Each model is trained with the same optimizer for all of the datasets.", 678),
      { text: "Model AIFB MUTAG BGS AM", y: 650, x: 100, width: 150 },
      { text: "Feat 55.55 77.94 72.41 66.66", y: 638, x: 100, width: 190 },
      { text: "RDF2Vec 88.88 67.20 87.24 88.33", y: 626, x: 100, width: 205 },
      wideLine("All results in Table 2 are reported on the train/test benchmark splits.", 600),
    ]);
    expect(topsOf(page)).toEqual([700, 610]);
  });

  it("只有一行的表不覆盖，紧挨着它的句子、表题照常译；带一行数字的句子、隔开一点的同类行不是表格", () => {
    const page = srcPage([
      wideLine("We compare against the numbers reported in 2019 and 2020.", 720),
      // 长得像表格的一部分，但离表 27pt：隔出一个字号就不算相接。
      { text: "WN18 Results", y: 700, x: 100, width: 100 },
      // 紧挨着表格的一行：带小写词，只有一个真正的数（2020 是年份，不算）。
      { text: "as reported in 2020 for 3 datasets", y: 680, x: 54, width: 175 },
      // R-GCN 第 4、6 页的形状：表里每一行都自成一段，只有一行时也得认出来。
      { text: "Precision 0.85 0.90", y: 660, x: 54, width: 100 },
      // 紧挨在表格下面的表题。
      { text: "Table 2: Accuracy scores.", y: 640, x: 54, width: 125 },
      wideLine("We trained every model with three different random seeds in total.", 620),
      // 数字占了一半，但带着小写的词：是一句话，不是表格。
      { text: "batch sizes 32 64 128", y: 600, x: 54, width: 100 },
    ]);
    // 表题（Table 2: …）照常译，出块。
    expect(topsOf(page)).toEqual([730, 710, 690, 650, 630, 610]);
  });

  it("正文里堆引用号的行不是表格：一行里全是「[43,」「91,」这样的引用号，没有一个真正的数（综述第 2、16 页的形状）", () => {
    // 两行都是引用号堆：按「数占一半」的轮廓看像两行数据行，其实一个真正的数都没有。
    const page = srcPage([
      wideLine("See [12, 14, 18] and [20] earlier.", 700),
      wideLine("Also [3, 5] and [7, 9] apply.", 688),
    ]);
    expect(topsOf(page)).toEqual([710]);
  });

  it("小字号的段落不覆盖（图例、框里的说明）；图表题、只比正文小一两号的正文（致谢这类）照常译", () => {
    const page = srcPage([
      wideLine("The encoder aggregates messages from all neighboring nodes of the graph.", 740),
      wideLine("Figure 1 gives an overview of the complete model architecture.", 728),
      { text: "Input layer", y: 700, x: 200, size: 7, width: 46 },
      { text: "Output", y: 690, x: 320, size: 7, width: 28 },
      {
        text: "Figure 1: The overall architecture of the proposed model.",
        y: 660,
        x: 54,
        size: 7.5,
        width: 200,
      },
      wideLine("Experiments show that the model outperforms all of the strong baselines.", 640),
      {
        text: "This work was supported by the national research foundation.",
        y: 620,
        x: 54,
        size: 8.25,
        width: 200,
      },
      // 一段里字号只差一点的两行：大的那行不到「明显小于正文」，整段照常译。
      {
        text: "A line set in a type only slightly smaller than the body runs all the way.",
        y: 600,
        x: 54,
        size: 9,
        width: 504,
      },
      { text: "and another one.", y: 590, x: 54, size: 7.75, width: 60 },
    ]);
    // 图表题（Figure 1: …）照常译，出块。
    expect(topsOf(page)).toEqual([750, 667.5, 650, 628.25, 609]);
  });

  it("用的不是论文自己的字体的段落（图里的栏头、类别名，只比正文小一号）不覆盖；与正文同一行出现过的字体、不小于正文字号的照常译", () => {
    const page = srcItems([
      ...runsLine(
        [
          {
            text: "The encoder aggregates messages from all neighboring nodes of the graph.",
            font: "body",
          },
        ],
        740,
      ),
      // 粗体、斜体各自只跟正文常规体排在同一行（不在同一行）：都是论文自己的字体。
      // 这两行都排满整栏（各 100 个字符），所以并成同一段。
      ...runsLine(
        [
          { text: "Experiments show that the ", font: "body" },
          { text: "model", font: "bold" },
          {
            text: full(" beats all the other models in this comparison").slice(0, 69),
            font: "body",
          },
        ],
        712,
      ),
      ...runsLine(
        [
          { text: "It also beats the ", font: "body" },
          { text: "baseline", font: "italic" },
          {
            text: full(" by a margin that holds across all of the datasets").slice(0, 74),
            font: "body",
          },
        ],
        700,
      ),
      // 图里的字比正文还多（两行 7pt 的图注，外加两行与正文同字号的标签）：算「正文是哪个字体」时
      // 只数正文字号的行，图字体才不会顶掉正文字体。正文字号不受影响（10pt 的字最多）。
      item(
        "Please list all entity words in the text and find the phrases in it as well.",
        200,
        680,
        { size: 7, width: 300, font: "fig" },
      ),
      item(
        "Then extract the event information from the text and compare the two options.",
        200,
        670,
        { size: 7, width: 300, font: "fig" },
      ),
      item("Structural Output", 200, 650, { size: 9, width: 85, font: "fig" }),
      item("Natural Language Prompts Given To The Model Before It Answers The Question", 100, 630, {
        width: 370,
        font: "fig",
      }),
      item("Structured Output Returned By The Model With Every Entity Span Listed", 100, 618, {
        width: 345,
        font: "fig",
      }),
      item("Emphasized note", 200, 598, { size: 9, width: 60, font: "italic" }),
      item("A bold note line", 54, 578, { size: 9, width: 60, font: "bold" }),
      item("Figure 2: Details.", 54, 558, { size: 9, width: 60, font: "fig" }),
    ]);
    // 图表题（Figure 2: …）照常译，出块。
    expect(topsOf(page)).toEqual([750, 722, 640, 628, 607, 587, 567]);
  });

  it("正文行末尾散落的上标（脚注记号、被拆成独立小行的指数）并回这一行、跟着一起遮白；离基线远的、横向上离得远的、字数多的不碰", () => {
    const page = srcItems([
      item("The first paragraph carries a footnote marker at its end.", 54, 700, { width: 480 }),
      // 紧贴上一行行尾（上浮 6.5pt）的上标记号：基线差不到四分之三字号、横向接着行尾——并回这一行。
      item("T", 536, 706.5, { size: 6, width: 3 }),
      // 同样是上浮的小字，但离基线 7.5pt，超出了带子。
      item("k", 300, 707.5, { size: 6, width: 3 }),
      // 横向离得太远：行的左边 20pt 之外、行尾 20pt 之外。
      item("j", 30, 706.5, { size: 6, width: 3 }),
      item("m", 560, 706.5, { size: 6, width: 3 }),
      // 字数太多，是自成一段的小字，不是上下标。
      item("abcd efgh", 100, 706.5, { size: 6, width: 30 }),
      item("The second paragraph starts below.", 54, 660, { width: 480 }),
      item("n", 300, 620, { size: 6, width: 3 }),
    ]);
    const [first, second, ...rest] = buildPageLayouts([page], [])[0]!.blocks;
    expect(rest).toEqual([]);
    // 并回行尾之后，行自己的遮白矩形一直盖到记号的右沿。
    expect(first!.masks).toHaveLength(1);
    expect(first!.masks[0]!.right).toBe(539 + 1.2);
    expect(first!.sourceText).toBe("The first paragraph carries a footnote marker at its end. T");
    expect(second!.masks).toHaveLength(1);
  });
});

describe("译文清洗（cleanTranslatedText）", () => {
  it("去掉模型自己加的进度标记（【148 行 / 共 224 行】这类）", () => {
    expect(cleanTranslatedText("【148 行 / 共 224 行】正文开始。")).toBe("正文开始。");
    expect(cleanTranslatedText("正文。【第 3 段 / 共 12 段】")).toBe("正文。");
  });

  it("去掉 markdown 标题、粗体、斜体、行内代码与链接记号", () => {
    expect(cleanTranslatedText("### 小标题\n正文**加粗**与*斜体*。")).toBe(
      "小标题\n正文加粗与斜体。",
    );
    expect(cleanTranslatedText("见 `layout.ts` 里的[盒子模型](https://example.com/box)。")).toBe(
      "见 layout.ts 里的盒子模型。",
    );
  });

  it("公式记号原样保留：markdown 记号只洗公式外面的正文", () => {
    expect(cleanTranslatedText("其中 $h_i^{(l)} \\in \\mathbb{R}^d$ 是隐藏层。")).toBe(
      "其中 $h_i^{(l)} \\in \\mathbb{R}^d$ 是隐藏层。",
    );
    // 公式里紧挨着的方括号和圆括号（$\\mathbb{E}[x](y)$）不是 markdown 链接。
    expect(cleanTranslatedText("期望 $\\mathbb{E}[x](y)$ 等于 **均值**")).toBe(
      "期望 $\\mathbb{E}[x](y)$ 等于 均值",
    );
  });

  it("没收尾的半截公式补上收尾（清洗完的译文里记号是成对的）；独立公式前后的换行并进定界符", () => {
    expect(cleanTranslatedText("得到 $\\mathrm{diag}(Q^{(l)}")).toBe(
      "得到 $\\mathrm{diag}(Q^{(l)}$",
    );
    expect(cleanTranslatedText("### 结果\n$x_i 之后")).toBe("结果\n$x_i 之后$");
    // 独立公式前后的换行被吃进定界符里：清洗完公式紧包着内容。
    expect(cleanTranslatedText("前文\n$$\nE = mc^2\n$$\n后文")).toBe("前文\n$$E = mc^2$$后文");
  });

  it("压掉多余空行与行尾空白，首尾裁齐", () => {
    expect(cleanTranslatedText("第一段。  \n\n\n\n第二段。  \n")).toBe("第一段。\n\n第二段。");
  });
});

describe("译文切片与呈现（sliceByFraction / blockViewOf）", () => {
  it("切片：边界相接、中段取中间那截、末块到尾；份额为零或首尾颠倒给空串", () => {
    const text = "0123456789";
    expect(sliceByFraction(text, 0, 0.5) + sliceByFraction(text, 0.5, 1)).toBe(text);
    expect(sliceByFraction(text, 0.25, 0.75)).toBe("34567");
    expect(sliceByFraction("", 0, 1)).toBe("");
    // 有句末可取的文本也一样：份额是 0 就是 0，不会为了凑句末多切一句出来。
    const sentences = "第一句。第二句。第三句。";
    expect(sliceByFraction(sentences, 0, 0)).toBe("");
    expect(sliceByFraction(sentences, 1, 1)).toBe("");
    expect(sliceByFraction(sentences, 0.4, 0.4)).toBe("");
    expect(sliceByFraction(sentences, 0.8, 0.2)).toBe("");
  });

  it("切点落在句末：取离按比例算出的位置最近、代价最小的句末，不把一句话拦腰切开（其次分句）", () => {
    const text = "第一句。第二句。第三句。";
    // 目标位置（第 6 个字符）离前后两个句末一样远：取先出现的那个。
    expect(sliceByFraction(text, 0, 0.5)).toBe("第一句。");
    expect(sliceByFraction(text, 0.5, 1)).toBe("第二句。第三句。");
    expect(sliceByFraction(text, 0, 0.7)).toBe("第一句。第二句。");
    // 目标位置在第 6 个字符附近：没有句末可取，落到最近的分句末。
    expect(sliceByFraction("甲，乙，丙，丁，戊，己，庚，辛，壬，癸。", 0, 0.3)).toBe(
      "甲，乙，丙，",
    );
    // 目标位置正落在一个分句末上，但 4 个字符之外就是句末：句末优先。
    expect(sliceByFraction("甲乙，丙丁戊。己庚辛壬癸", 0, 0.25)).toBe("甲乙，丙丁戊。");
    // 英文句末：句点后面是空白或行尾。
    expect(sliceByFraction("First one here. Second one follows. Third.", 0, 0.5)).toBe(
      "First one here.",
    );
  });

  it("切点不落在公式里：目标位置在公式里时挪到离它近的那一头", () => {
    const formula = "$" + "a".repeat(70) + "$";
    const text = "甲乙" + formula + "丙丁";
    expect(sliceByFraction(text, 0, 0.1)).toBe("甲乙");
    // 长公式正中：两头都远，也只切在公式边上（先出现的那一头）。
    expect(sliceByFraction(text, 0, 0.5)).toBe("甲乙");
    expect(sliceByFraction(text, 0.5, 1)).toBe(formula + "丙丁");
    // 目标位置离公式末尾近：整条公式给前一块，后面的小尾巴归后一块。
    const tailed = "甲乙" + formula + "丙丁戊己庚辛壬癸";
    expect(sliceByFraction(tailed, 0, 0.9)).toBe("甲乙" + formula);
    expect(sliceByFraction(tailed, 0.9, 1)).toBe("丙丁戊己庚辛壬癸");
  });

  it("公式里面的分号、句点不算句末；句末比公式边优先", () => {
    // 目标位置（第 14 个字符）正对着公式里的分号：切到前面的句末，不切进公式。
    const text = "前文说明。设 $x = 1; y = 2$ 成立。";
    expect(sliceByFraction(text, 0, 0.54)).toBe("前文说明。");
    expect(sliceByFraction(text, 0.54, 1)).toBe("设 $x = 1; y = 2$ 成立。");
    // 目标位置落进公式、离前面的句末只差 1 个字符：宁可切在句末。
    expect(sliceByFraction("甲乙。丙$x$丁戊", 0, 0.39)).toBe("甲乙。");
  });

  it("按任意比例切成两块或三块，拼回去一字不差，哪一块里都不含半截公式", () => {
    const text =
      "第一句在这里。第二句带着公式 $x_1 + x_2 \\le n$ 和后续的文字。第三句，较短。最后一句结束。";
    const balanced = (piece: string) => piece.split("$").length % 2 === 1;
    for (let step = 1; step < 10; step += 1) {
      const head = sliceByFraction(text, 0, step / 10);
      const tail = sliceByFraction(text, step / 10, 1);
      expect(head + tail, `比例 ${step / 10}`).toBe(text);
      expect(balanced(head), `比例 ${step / 10}`).toBe(true);
      expect(balanced(tail), `比例 ${step / 10}`).toBe(true);
    }
    expect(
      sliceByFraction(text, 0, 0.3) +
        sliceByFraction(text, 0.3, 0.7) +
        sliceByFraction(text, 0.7, 1),
    ).toBe(text);
  });

  it("译文只是公式（图表里的记号、独立公式被送去翻译的产物）：不覆盖，也不给角标", () => {
    expect(isFormulaOnly("$\\mathrm{diag}(Q)$")).toBe(true);
    expect(isFormulaOnly("$$h_i^{(l+1)} = \\sigma(\\sum_r W_r h_i)$$")).toBe(true);
    // 标点、数字不算文字。
    expect(isFormulaOnly("$x$ , $y$ (1)")).toBe(true);
    expect(isFormulaOnly("其中 $x$ 是输入。")).toBe(false);
    expect(isFormulaOnly("这是一个普通段落。")).toBe(false);
    expect(isFormulaOnly("")).toBe(false);
    // 没有公式的短译文（只剩数字、标点的）不是「只有公式」。
    expect(isFormulaOnly("(1) 2")).toBe(false);

    const pages = [srcPage([wideLine("Only one paragraph in this paper.", 700)])];
    const [block] = buildPageLayouts(pages, ["Only one paragraph in this paper."])[0]!.blocks;
    expect(blockViewOf(block, [segment({ translatedText: "$a + b = c$" })])).toMatchObject({
      text: "",
      fullText: "",
      parts: [],
      fontSize: 0,
      badge: null,
    });
  });

  it("上屏的译文切成正文 / 公式片段交给渲染层；最小可读字号按原文字号折算", () => {
    const pages = [srcPage([wideLine("Only one paragraph in this paper.", 700)])];
    const [block] = buildPageLayouts(pages, ["Only one paragraph in this paper."])[0]!.blocks;
    const translated = "其中 $h_i^{(l)}$ 是第 $l$ 层的隐藏状态。";
    const view = blockViewOf(block, [segment({ translatedText: translated })]);
    expect(view.text).toBe(translated);
    expect(view.parts).toEqual([
      { type: "text", value: "其中 " },
      { type: "math", value: "h_i^{(l)}", display: false },
      { type: "text", value: " 是第 " },
      { type: "math", value: "l", display: false },
      { type: "text", value: " 层的隐藏状态。" },
    ]);
    // 最小可读字号按原文字号折算：R6-B/D5 放到 0.36，R7/F8 PM 拍板抬回 0.5（宽度放不下
    // 不再缩，一行的块走右缘截断 +「展开」）。
    expect(view.minFontSize).toBeCloseTo(5, 10);
    expect(view.fontSize).toBeGreaterThan(0);
    expect(view.fontSize).toBeLessThanOrEqual(block.originalSize);
    expect(view.truncated).toBe(false);
  });

  it("已译段：给出清洗后的切片与自适应字号（不超过原文字号）", () => {
    const pages = [srcPage([wideLine("Only one paragraph in this paper.", 700)])];
    const [block] = buildPageLayouts(pages, ["Only one paragraph in this paper."])[0]!.blocks;
    const view = blockViewOf(block, [
      segment({ translatedText: "【1 行 / 共 1 行】这一段的**译文**。" }),
    ]);
    expect(view.text).toBe("这一段的译文。");
    expect(view.fullText).toBe("这一段的译文。");
    expect(view.fontSize).toBeGreaterThan(0);
    expect(view.fontSize).toBeLessThanOrEqual(block.originalSize);
    expect(view.badge).toBeNull();
    expect(view.truncated).toBe(false);
  });

  it("译文短时不放大字号：顶多到原文字号，多出来的地方留白", () => {
    // 四行高的段落（40 多 pt 高），译文只有三个字：高度和宽度都放得下更大的字，也不放大。
    const lines = [
      wideLine("A paragraph long enough to occupy several lines of text on the page.", 700),
      wideLine("It keeps going on the second line with more words in it here.", 688),
      wideLine("And a third line of original text follows right here.", 676),
      wideLine("The fourth line closes the paragraph.", 664),
    ];
    const text = lines.map((line) => line.text).join(" ");
    const [block] = buildPageLayouts([srcPage(lines)], [text])[0]!.blocks;
    expect(block.rect.top - block.rect.bottom).toBeGreaterThan(30);
    expect(blockViewOf(block, [segment({ translatedText: "译文。" })]).fontSize).toBe(
      block.originalSize,
    );
  });

  it("待译与译中：给角标、没有文本；对不上段的块连角标都没有", () => {
    const pages = [srcPage([wideLine("Only one paragraph in this paper.", 700)])];
    const [block] = buildPageLayouts(pages, ["Only one paragraph in this paper."])[0]!.blocks;
    expect(blockViewOf(block, [segment({ status: "pending", translatedText: "" })])).toMatchObject({
      text: "",
      badge: "pending",
      truncated: false,
    });
    expect(blockViewOf(block, [segment({ status: "running", translatedText: "" })]).badge).toBe(
      "running",
    );
    expect(blockViewOf(block, [segment({ status: "failed", translatedText: "" })]).badge).toBe(
      "pending",
    );
    expect(blockViewOf(block, []).badge).toBeNull();
    // 没译完的段即使还带着上一版的译文（改了原文重译的那一轮），也不上屏。
    expect(
      blockViewOf(block, [segment({ status: "running", translatedText: "上一版的译文。" })]),
    ).toMatchObject({ text: "", fullText: "", badge: "running" });
    expect(
      blockViewOf(block, [segment({ status: "failed", translatedText: "上一版的译文。" })]).text,
    ).toBe("");
  });

  it("最小字号按原文字号折算：超长译文缩到下限并标记截断（spike 的量纲教训；R6-B/D5 预算加倍后要更长的译文才截断）", () => {
    const longTranslation = segment({ translatedText: "很长的译文。".repeat(40) });
    // 原文字号 10pt：下限是 10 × 0.5 = 5pt（R7/F8 PM 拍板：0.36 → 0.5），不是固定的 2.5。
    const small = buildPageLayouts(
      [srcPage([{ text: "A tiny paragraph.", y: 700, size: 10, width: 60 }])],
      ["A tiny paragraph."],
    )[0]!.blocks[0]!;
    expect(small.originalSize).toBe(10);
    expect(blockViewOf(small, [longTranslation])).toMatchObject({
      fontSize: expect.closeTo(5, 10),
      truncated: true,
    });
    // 原文字号 4pt：折算下来 2pt，但绝对下限 2.5pt 兜住。
    const tiny = buildPageLayouts(
      [srcPage([{ text: "A tiny paragraph.", y: 700, size: 4, width: 60 }])],
      ["A tiny paragraph."],
    )[0]!.blocks[0]!;
    expect(tiny.originalSize).toBe(4);
    expect(blockViewOf(tiny, [longTranslation])).toMatchObject({
      fontSize: 2.5,
      truncated: true,
    });
  });
});

describe("估字号用的文本（linearize / fitText）", () => {
  it("TeX 源码摊成差不多宽的普通字符（再补两成），只用来估行数", () => {
    // 分式取分子分母里较长的那个、求和号与属于号换成记号、花括号与上下标记号去掉。
    expect(linearize("\\frac{a+b}{c} \\sum_{i=1}^{n} x_i \\in \\mathbb{R}^d")).toBe(
      "a+b Σi=1n xi ∈ Rdxxxx",
    );
    expect(linearize("\\frac{a}{bbbb}")).toBe("bbbbx");
    // 根号、二项式系数只留第一项。
    expect(linearize("\\sqrt{x^2+1} \\binom{n}{k}")).toBe("x2+1 nxx");
    // 不占宽度的命令删掉，别的命令只留内容，不认识的命令也不留源码。
    expect(linearize("\\tag{5}\\quad \\mathrm{diag}(Q) \\textbf{W}")).toBe("diag(Q) Wxx");
    expect(linearize("\\tag{5}")).toBe("");
  });

  it("fitText：正文里的换行按空格算，公式按摊平后的长度算", () => {
    expect(fitText("第一行\n第二行 $\\frac{a}{b}$ 结束")).toBe("第一行 第二行 ax 结束");
  });

  it("估字号用的是摊平后的长度：公式里不占宽度的命令不会把字号压小", () => {
    const lines = [
      wideLine("A paragraph long enough to occupy several lines of text on the page.", 700),
      wideLine("It keeps going on the second line with more words in it here.", 688),
      wideLine("And a third line of original text follows right here.", 676),
      wideLine("The fourth line closes the paragraph.", 664),
    ];
    const [block] = buildPageLayouts(
      [srcPage(lines)],
      [lines.map((line) => line.text).join(" ")],
    )[0]!.blocks;
    // 源码 300 多个字符，摊平后只有两个。
    const texHeavy = "前$" + "\\quad ".repeat(60) + "x$后";
    expect(texHeavy.length).toBeGreaterThan(300);
    expect(blockViewOf(block, [segment({ translatedText: texHeavy })]).fontSize).toBe(
      blockViewOf(block, [segment({ translatedText: "前后" })]).fontSize,
    );
  });
});

// ---------- R5-B/B2：拼回的句子在译文页上怎么摆（公式行不遮白） + 表格开关 ----------

describe("跨公式拼句的排版保真（R5-B/B2）", () => {
  it("拼回的段落按公式行切开：公式行不遮白不覆盖（原页渲染），两侧正文各成一块、共享同一段译文", () => {
    // 《Grounding…》第 8 页的形状：正文句没收尾，中间是带词的显示公式（isEquationLine 认不出，
    // 靠 displayMath 标记），后面小写起头的正文接上——拼句（text.ts 的 bridgeFormulas）并成一段。
    const before =
      "Best-path selection is itself brittle when several explanations are plausible. Let";
    const formula = "Epath(Xρ, γ, a; R)";
    const after = "and let ω ∈ ∆(Pq (R)) be a path reliability or relevance prior.";
    const page = srcItems([
      item(before, 108, 679.4, { width: 313 }),
      item(formula, 307, 662, { width: 76 }),
      item(after, 108, 637.4, { width: 317 }),
    ]);
    const merged = `${before} ${formula} ${after}`;
    const blocks = buildPageLayouts([page], [merged])[0]!.blocks;
    // 两侧正文各一块，公式行不属于任何块（不遮白、不覆盖）。
    expect(blocks).toHaveLength(2);
    expect(blocks.map((block) => block.segmentIndex)).toEqual([0, 0]);
    for (const block of blocks) {
      expect(block.rect.bottom > 662 || block.rect.top < 662).toBe(true);
      expect(block.masks).toHaveLength(1);
    }
    // 份额按两侧正文各自的长度分摊（拼回的段落是一段，两块共享它的译文）。
    expect(blocks[0]!.from).toBe(0);
    expect(blocks[0]!.to).toBeCloseTo(before.length / (before.length + after.length), 10);
    expect(blocks[1]!.from).toBeCloseTo(blocks[0]!.to, 10);
    expect(blocks[1]!.to).toBe(1);
  });
});

describe("表格不译、题注翻译", () => {
  const tablePage = () =>
    srcPage([
      wideLine("Table 1: Dataset Statistics", 740),
      { text: "Model AIFB MUTAG BGS AM", y: 728, x: 100, width: 150 },
      { text: "Entities 8,285 52,269 45,055 12,905", y: 716, x: 100, width: 190 },
      { text: "Relations 45 23 103 133", y: 704, x: 100, width: 160 },
      wideLine("We use the datasets listed above for all of the following experiments.", 690),
    ]);

  it("表格区域不出块（原样保留原文）；表题照常译，表下的正文照常译", () => {
    const blocks = buildPageLayouts([tablePage()], [])[0]!.blocks;
    expect(blocks.map((block) => block.rect.top)).toEqual([750, 700]);
  });

  it("缓存里带着表格行的译文也不出块：表格永远不译，表题与正文按同样的规则对到翻译段", () => {
    const blocks = buildPageLayouts(
      [tablePage()],
      [
        "Table 1: Dataset Statistics",
        "Model AIFB MUTAG BGS AM",
        "Entities 8,285 52,269 45,055 12,905",
        "Relations 45 23 103 133",
        "We use the datasets listed above for all of the following experiments.",
      ],
    )[0]!.blocks;
    // 表题 + 正文出块；两行表格数据不出块。
    expect(blocks.map((block) => block.rect.top)).toEqual([750, 700]);
    expect(blocks.map((block) => block.segmentIndex)).toEqual([0, 4]);
  });

  it("送译的全文：表格段整段剔掉、不产生翻译请求；图表题照常送译", () => {
    // 全文里没有表格数据行——这些段不会送模型（省 token），译文页保持原文；表题照常送译。
    const filtered = translationTextWithoutTables([tablePage()]);
    expect(filtered).not.toContain("Entities 8,285 52,269 45,055 12,905");
    expect(filtered).not.toContain("Relations 45 23 103 133");
    expect(filtered.split("\n\n")).toEqual([
      "Table 1: Dataset Statistics",
      "We use the datasets listed above for all of the following experiments.",
    ]);
    // 表题在全文里，表格数据行不在。
    expect(pageTextIndex([tablePage()])[0]!.text).toContain("Table 1: Dataset Statistics");
    // 跨页：每页各剔各的，页间照旧空一行；没有表格的页原样。
    const secondPage = srcPage([wideLine("Second page prose paragraph about benchmarks.", 700)]);
    const across = translationTextWithoutTables([tablePage(), secondPage]);
    expect(across.split("\n\n")).toEqual([
      "Table 1: Dataset Statistics",
      "We use the datasets listed above for all of the following experiments.",
      "Second page prose paragraph about benchmarks.",
    ]);
  });

  it("没有数字的标签表也认得出（MetaR 表 1）：格子全是短标签，表格行不出块、不送译，表题照常译", () => {
    // v0.4.5 验收修正 9 的真机形状：表里一行数字都没有（Training / Support (China, …) /
    // Query …），数据行种子认不出来；格子比正文小、竖着摞了十一行、左右两栏搭得上。
    const label = (text: string, y: number, x = 200, width = 140): LineSpec => ({
      text,
      y,
      x,
      size: 7,
      width,
    });
    const caption = "Table 1: The training and testing examples of 1-shot link prediction in KGs.";
    const bodyAbove = "Several meta-learning models have been proposed recently.";
    const bodyBelow = "In this section, we present the formal definition of a knowledge graph.";
    const tail = [
      full("The tail paragraph carries enough body text to keep the body font size at ten."),
      full("Another tail line follows the first one with the same font size and column width."),
      full("A third tail line keeps the body weight above the table rows in the font size vote."),
      full("The fourth tail line is here for the same reason as the third one above it."),
      full("The fifth tail line finishes the body block and keeps the page looking like a paper."),
    ];
    const page = srcPage([
      wideLine(bodyAbove, 745),
      label("Training", 730, 240, 50),
      label("Task #1 (CountryCapital)", 714, 200, 120),
      label("Support (China, CountryCapital, Beijing)", 698, 200, 180),
      label("Query (France, CountryCapital, Paris)", 682, 200, 180),
      label("Task #2 (CEOof)", 666, 200, 100),
      label("Support (Satya Nadella, CEOof, Microsoft)", 650, 200, 190),
      label("Query (Jack Dorsey, CEOof, Twitter)", 634, 200, 180),
      label("Testing", 618, 240, 50),
      label("Task #1 (OfficialLanguage)", 602, 200, 130),
      label("Support (Japan, OfficialLanguage, Japanese)", 586, 200, 200),
      label("Query (Spain, OfficialLanguage, Spanish)", 570, 200, 190),
      { text: caption, y: 540, size: 10, width: 300 },
      wideLine(bodyBelow, 520),
      ...tail.map((text, index) => wideLine(text, 500 - index * 12)),
    ]);
    const tableRows = [
      "Training",
      "Task #1 (CountryCapital)",
      "Support (China, CountryCapital, Beijing)",
      "Query (France, CountryCapital, Paris)",
      "Task #2 (CEOof)",
      "Support (Satya Nadella, CEOof, Microsoft)",
      "Query (Jack Dorsey, CEOof, Twitter)",
      "Testing",
      "Task #1 (OfficialLanguage)",
      "Support (Japan, OfficialLanguage, Japanese)",
      "Query (Spain, OfficialLanguage, Spanish)",
    ];
    // 送译全文：表题与上下正文都在，表格行一条也不在。
    const filtered = translationTextWithoutTables([page]);
    expect(filtered).toContain(caption);
    expect(filtered).toContain(bodyAbove);
    expect(filtered).toContain(bodyBelow);
    for (const row of tableRows) {
      expect(filtered).not.toContain(row);
    }
    // 版面：缓存里即使带着表格行的译文，表格行也不出块；表题与正文照常出块。
    const blocks = buildPageLayouts(
      [page],
      [bodyAbove, ...tableRows, caption, bodyBelow],
    )[0]!.blocks.filter((block) => [bodyAbove, caption, bodyBelow].includes(block.sourceText));
    expect(blocks.map((block) => block.segmentIndex)).toEqual([0, 12, 13]);
    expect(blocks.map((block) => block.sourceText)).toEqual([bodyAbove, caption, bodyBelow]);
  });

  it("survey-style text tables stay untranslated while captions translate", async () => {
    const bodyAbove = "Many notable object detection surveys have been published recently.";
    const caption = "Table 1 Summary of related object detection surveys since 2000";
    const bodyBelow = "Any comprehensive recent survey is essential for further progress.";
    const tableRows = [
      "No. Survey title References Year Venue Content",
      "1 Monocular pedestrian detection:",
      "survey and experiments",
      "Enzweiler and Gavrila (2009) 2009 PAMI An evaluation of three pedestrian",
      "detectors",
      "2 Survey of pedestrian detection for advanced driver assistance systems",
      "Geronimo et al. (2010) 2010 PAMI A survey of pedestrian detection",
    ];
    const tail = [
      "The tail paragraph keeps the body font size at ten in this synthetic page.",
      "Another tail line follows the first one with the same font size.",
      "A third tail line keeps the body weight above the table rows.",
      "The fourth tail line keeps the body font size vote stable.",
      "The fifth tail line finishes the body block on this page.",
    ];
    const table = (text: string, y: number, x: number, width: number): LineSpec => ({
      text,
      y,
      x,
      size: 8,
      width,
    });
    const page = srcPage([
      wideLine(bodyAbove, 745),
      table(caption, 725, 54, 300),
      table(tableRows[0]!, 709, 51, 310),
      table(tableRows[1]!, 690, 51, 150),
      table(tableRows[2]!, 680, 78, 120),
      table(tableRows[3]!, 670, 213, 280),
      table(tableRows[4]!, 660, 425, 100),
      table(tableRows[5]!, 640, 51, 280),
      table(tableRows[6]!, 630, 213, 260),
      wideLine(bodyBelow, 500),
      ...tail.map((text, index) => wideLine(text, 480 - index * 14)),
    ]);
    const filtered = translationTextWithoutTables([page]);
    expect(filtered).toContain(bodyAbove);
    expect(filtered).toContain(caption);
    expect(filtered).toContain(bodyBelow);
    for (const row of tableRows) {
      expect(filtered).not.toContain(row);
    }

    const blocks = buildPageLayouts(
      [page],
      [bodyAbove, caption, ...tableRows, bodyBelow],
    )[0]!.blocks.filter((block) =>
      [bodyAbove, caption, bodyBelow, ...tableRows].includes(block.sourceText),
    );
    expect(blocks.map((block) => block.sourceText)).toEqual([bodyAbove, caption, bodyBelow]);
  });

  it("结果表里的短横占位也算数据格（MetaR 表 4）：.188 – .305 – … 的行不出块，表题与正文照常译", () => {
    const bodyAbove = "We compare against several competitive baselines on the benchmark.";
    const caption = "Table 4: Results of few-shot link prediction in NELL-One and Wiki-One.";
    const bodyBelow = "Thus for the first question we want to explore the results in detail.";
    const page = srcPage([
      wideLine(bodyAbove, 745),
      { text: "MRR Hits@10 Hits@5 Hits@1", y: 730, x: 100, width: 200 },
      { text: "NELL-One 1-shot 5-shot 1-shot 5-shot", y: 714, x: 100, width: 260 },
      { text: "GMatching RESCAL .188 – .305 – .243 – .133 –", y: 698, x: 100, width: 320 },
      { text: "GMatching ComplEx .185 .201 .313 .311 .260 .264", y: 682, x: 100, width: 340 },
      { text: "MetaR (BG:In-Train) .250 .261 .401 .437", y: 666, x: 100, width: 300 },
      { text: caption, y: 640, size: 10, width: 360 },
      wideLine(bodyBelow, 620),
    ]);
    const filtered = translationTextWithoutTables([page]);
    expect(filtered).toContain(caption);
    expect(filtered).toContain(bodyAbove);
    expect(filtered).toContain(bodyBelow);
    expect(filtered).not.toContain("GMatching RESCAL");
    expect(filtered).not.toContain("MetaR (BG:In-Train)");
    const blocks = buildPageLayouts(
      [page],
      [
        bodyAbove,
        "MRR Hits@10 Hits@5 Hits@1",
        "NELL-One 1-shot 5-shot 1-shot 5-shot",
        "GMatching RESCAL .188 – .305 – .243 – .133 –",
        "GMatching ComplEx .185 .201 .313 .311 .260 .264",
        "MetaR (BG:In-Train) .250 .261 .401 .437",
        caption,
        bodyBelow,
      ],
    )[0]!.blocks.filter((block) => [bodyAbove, caption, bodyBelow].includes(block.sourceText));
    expect(blocks.map((block) => block.segmentIndex)).toEqual([0, 6, 7]);
  });
});

// ---------- v0.4.6 验收第 4 条：脚注编号、页面上原样留着的公式 ----------

describe("v0.4.6 第 4 条：脚注编号排成上标、页面上原样留着的公式不在译文里再排一遍", () => {
  /** 这一页按空行切成的段，各自成一段翻译（不仿后端的接段）。 */
  const layoutsOf = (page: PageTextSource) => {
    const texts = pageTextIndex([page])[0]!.text.split("\n\n");
    return { texts, blocks: buildPageLayouts([page], texts)[0]!.blocks };
  };
  /** 这一块对到的那一段给这段译文，前面的段都还没译。 */
  const statesFor = (block: LayoutBlock, translated: string): SegmentState[] =>
    Array.from({ length: (block.segmentIndex ?? 0) + 1 }, (_, index) =>
      index === block.segmentIndex
        ? segment({ translatedText: translated })
        : segment({ status: "pending", translatedText: "" }),
    );

  it("脚注段：段首的上标编号按上标排，译文里照抄的编号（2 / [^2] / ² / 2.）不当正文", () => {
    // R-GCN 第 2 页左下角的脚注 2（坐标照抄）：编号是 6pt 的上标，正文 9pt。
    const page = srcItems([
      item("2", 66.7, 113.7, { size: 6, width: 3.6 }),
      item(
        "Note that this represents a simplification of the message passing neural network",
        72,
        113.7,
        {
          size: 9,
          width: 220,
        },
      ),
      item(
        "proposed in (Gilmer et al. 2017) that suffices to include the aforementioned models.",
        54,
        100,
        {
          size: 9,
          width: 238,
        },
      ),
    ]);
    const { texts, blocks } = layoutsOf(page);
    expect(texts).toEqual([
      "[^2] Note that this represents a simplification of the message passing neural network proposed in (Gilmer et al. 2017) that suffices to include the aforementioned models.",
    ]);
    const [block] = blocks;
    expect(block!.footnote).toBe("2");
    expect(block!.leadingMarker).toBe("2");
    for (const translated of [
      "2 注意，这是对消息传递神经网络的一种简化。",
      "[^2] 注意，这是对消息传递神经网络的一种简化。",
      "² 注意，这是对消息传递神经网络的一种简化。",
      "2. 注意，这是对消息传递神经网络的一种简化。",
    ]) {
      const view = blockViewOf(block!, [segment({ translatedText: translated })]);
      expect(view.parts).toEqual([
        { type: "sup", value: "2" },
        { type: "text", value: " " },
        { type: "text", value: "注意，这是对消息传递神经网络的一种简化。" },
      ]);
      expect(view.text).toBe("2 注意，这是对消息传递神经网络的一种简化。");
      expect(view.fullText).toBe(view.text);
      expect(view.fullParts).toEqual(view.parts);
      expect(view.footnote).toBe("2");
    }
  });

  it("正文里贴着句末的上标编号（relation type.1）：译文中跟着句末标点的同一个编号也排成上标；原文没有的不动", () => {
    const withMarker = srcItems([
      // 句末的上标编号 pdf.js 拆成了独立一行：拼行时并回句末（"relation type.1"）。
      item("We introduce the following notation: r ∈ R is a relation type.", 54, 700, {
        width: 400,
      }),
      item("1", 454, 703.6, { size: 6, width: 3 }),
    ]);
    const [block] = buildPageLayouts(
      [withMarker],
      ["We introduce the following notation: r ∈ R is a relation type.1"],
    )[0]!.blocks;
    expect(block!.footnote).toBeNull();
    const view = blockViewOf(block!, [
      segment({ translatedText: "我们引入以下记号：r ∈ R 表示一种关系类型。1 下一段接着写。" }),
    ]);
    expect(view.parts).toEqual([
      { type: "text", value: "我们引入以下记号：r ∈ R 表示一种关系类型。" },
      { type: "sup", value: "1" },
      { type: "text", value: " 下一段接着写。" },
    ]);
    // 模型把编号写成上标 ¹ 也认。
    expect(
      blockViewOf(block!, [segment({ translatedText: "表示一种关系类型。¹ 下一段。" })]).parts,
    ).toEqual([
      { type: "text", value: "表示一种关系类型。" },
      { type: "sup", value: "1" },
      { type: "text", value: " 下一段。" },
    ]);
    // 原文里没有贴着的编号：译文里句末后面的数字照旧是正文。
    const [plain] = buildPageLayouts(
      [srcPage([wideLine("We introduce the following notation for the graph.", 700)])],
      ["We introduce the following notation for the graph."],
    )[0]!.blocks;
    expect(
      blockViewOf(plain!, [segment({ translatedText: "我们引入以下记号。1 表示节点。" })]).parts,
    ).toEqual([{ type: "text", value: "我们引入以下记号。1 表示节点。" }]);
  });

  it("公式 (3) 的形状：段里的公式行原样留着，译文里的独立公式（$$…\\tag{3}$$）不再排一遍，行内公式照排", () => {
    // R-GCN 第 2 页右下角（坐标照抄）：公式行从 147 到 135 上上下下，"i.e." 小写起头接在公式后面。
    const page = srcItems([
      item("position, each W (l)r is defined as follows:", 54, 176.3, { width: 430 }),
      ...runsLine([{ text: "W" }, { text: "(l)", size: 7 }, { text: "r =" }], 147.3, 396.7),
      ...runsLine([{ text: "B", size: 7 }, { text: "∑" }, { text: "b=1", size: 7 }], 135.3, 430.5),
      ...runsLine(
        [
          { text: "a" },
          { text: "(l)", size: 7 },
          { text: "rb V" },
          { text: "(l)", size: 7 },
          { text: "b , (3)" },
        ],
        147.3,
        446.1,
      ),
      item("i.e. as a linear combination of basis transformations V (l)b ∈", 319.5, 115.4, {
        width: 238.5,
      }),
      // R 的 d 上又叠着 (l+1)×d(l)：pdf.js 拆成独立一行，拼行时并回 R 那一行。
      item("R", 319.5, 101, { width: 7.5 }),
      item("d", 327, 103.9, { size: 7, width: 3.8 }),
      item("(l+1)×d(l)", 330.8, 107.6, { size: 7, width: 35 }),
      item("with coefficients a(l)rb such that only the coeffi-", 369.9, 101, { width: 188 }),
    ]);
    const { texts, blocks } = layoutsOf(page);
    // 公式行、"i.e." 那行拼成一段（跨公式拼句），"with coefficients" 自成一段。
    expect(texts).toHaveLength(3);
    expect(texts[1]).toBe(
      "W(l)r = B∑b=1 a(l)rb V(l)b , (3) i.e. as a linear combination of basis transformations V (l)b ∈ Rd(l+1)×d(l)",
    );
    expect(texts[2]).toBe("with coefficients a(l)rb such that only the coeffi-");
    const ieBlock = blocks.find((block) => block.sourceText.startsWith("i.e."))!;
    const withBlock = blocks.find((block) => block.sourceText.startsWith("with coefficients"))!;
    // 只有含公式行的那一段要去掉译文里的公式；公式行的原文记着，给回显的译文对照。
    expect(ieBlock.dropDisplayMath).toBe(true);
    expect(ieBlock.formulaEchoes).toEqual(["W(l)r = B∑b=1 a(l)rb V(l)b , (3)", "Rd(l+1)×d(l)"]);
    expect(withBlock.dropDisplayMath).toBe(false);
    expect(withBlock.formulaEchoes).toEqual([]);
    // 模型按 prompt 把公式原样放回译文（独立公式）：块里不再排一遍。
    const latex =
      "$$W^{(l)}_r = \\sum_{b=1}^{B} a^{(l)}_{rb}\\, V^{(l)}_b, \\tag{3}$$\n\n即表示为基变换 $V^{(l)}_b$ 的线性组合。";
    const view = blockViewOf(ieBlock, statesFor(ieBlock, latex));
    expect(view.text).toBe("即表示为基变换 $V^{(l)}_b$ 的线性组合。");
    expect(view.parts).toEqual([
      { type: "text", value: "即表示为基变换 " },
      { type: "math", value: "V^{(l)}_b", display: false },
      { type: "text", value: " 的线性组合。" },
    ]);
    // 模型把公式行按版面文字原样回显在译文开头：去掉。
    const echo = ieBlock.formulaEchoes![0]!;
    const echoed = blockViewOf(ieBlock, statesFor(ieBlock, `${echo} 即表示为基变换的线性组合。`));
    expect(echoed.text).toBe("即表示为基变换的线性组合。");
    // 别的段（没有公式行）照旧：译文里的独立公式照排（清洗时 `$$…$$` 后的空行归进公式记号）。
    expect(blockViewOf(withBlock, statesFor(withBlock, "$$x$$\n\n其系数如上。")).text).toBe(
      "$$x$$其系数如上。",
    );
  });

  it("公式 (5) 的形状：公式行在段首、正文小写起头接在后面；回显的版面文字从译文开头去掉", () => {
    const page = srcItems([
      item(
        "We minimize the following cross-entropy loss on all labeled nodes (while ignoring unlabeled nodes):",
        54,
        409.4,
        {
          width: 504,
        },
      ),
      ...runsLine([{ text: "L = −" }], 380.8, 385.2),
      ...runsLine([{ text: "∑" }, { text: "i∈Y", size: 7 }], 380.8, 414.8),
      ...runsLine([{ text: "K∑" }, { text: "k=1", size: 7 }], 380.8, 440),
      ...runsLine(
        [{ text: "tik ln h" }, { text: "(L)", size: 7 }, { text: "ik" }, { text: ", (5)" }],
        380.8,
        470,
      ),
      item(
        "where Y is the set of node indices that have labels and h(L)ik is the k-th entry.",
        54,
        368.2,
        {
          width: 504,
        },
      ),
    ]);
    const { texts, blocks } = layoutsOf(page);
    expect(texts).toHaveLength(2);
    const where = blocks.find((block) => block.sourceText.startsWith("where Y"))!;
    expect(where.dropDisplayMath).toBe(true);
    expect(where.formulaEchoes).toEqual(["L = − ∑i∈Y K∑k=1 tik ln h(L)ik, (5)"]);
    const view = blockViewOf(
      where,
      statesFor(
        where,
        "L = − ∑ i∈Y K∑ k=1 tik ln h(L)ik , (5) 其中 $Y$ 是带标签的节点索引集合，$h(L)ik$ 是网络输出的第 $k$ 个分量。",
      ),
    );
    expect(view.text).toBe("其中 $Y$ 是带标签的节点索引集合，$h(L)ik$ 是网络输出的第 $k$ 个分量。");
    expect(view.parts.map((part) => part.type)).toEqual([
      "text",
      "math",
      "text",
      "math",
      "text",
      "math",
      "text",
    ]);
  });

  it("一行块：公式行在页面上原样留着，译文里的行内公式回显去掉，只留正文（v0.4.7 第 5 条）", () => {
    // R-GCN 第 3 页左栏（坐标照抄）：正文一行 "Thereby, … matrices:"，下一行是公式行
    // "diag(…) with Q ∈ R…"；公式行原样留着，译文只排正文那一行。
    const page = srcItems([
      item("Thereby, W (l)r are block-diagonal matrices:", 54, 323, { width: 200 }),
      item("diag(Q(l)1r , . . . , Q(l)Br) with Q(l)br ∈ R(d(l+1)/B)×(d(l)/B)", 54, 309, {
        width: 238,
      }),
    ]);
    const { blocks } = layoutsOf(page);
    const prose = blocks.find((block) => block.sourceText.startsWith("Thereby"))!;
    expect(prose.lineCount).toBe(1);
    expect(prose.formulaEchoes).toHaveLength(1);
    const view = blockViewOf(
      prose,
      statesFor(
        prose,
        "因此，$W^{(l)}_r$ 是块对角矩阵：$\\operatorname{diag}(Q^{(l)}_{1r}, \\ldots, Q^{(l)}_{Br})$，其中 $Q^{(l)}_{br} \\in \\mathbb{R}^{(d^{(l+1)}/B)\\times(d^{(l)}/B)}$",
      ),
    );
    // 公式回显（两条行内公式）都去掉，正文与它自己的 W 公式留着；不再剩「，其中」的尾巴。
    expect(view.text).toBe("因此，$W^{(l)}_r$ 是块对角矩阵：");
    expect(view.oneLine).toBe(true);
  });

  it("一行块：路径公式散在正文与行内公式里，整段回显一起去掉（v0.4.7 第 6 条）", () => {
    // Grounding 第 8 页 5.4 下：正文一行 "For the Lou Seal question, … written"，
    // 下一行是路径图（词 + 箭头）；译文把词留在正文、箭头写成 \xrightarrow。
    const page = srcItems([
      item("For the Lou Seal question, an observed path can be written", 108, 317, {
        width: 220,
      }),
      item(
        "LOU SEAL MASCOTOF−−−−−−→ SAN FRANCISCO GIANTS MOSTRECENTWORLDSERIESWIN−−−−−−→ 2014 WORLD SERIES.",
        108,
        298,
        { width: 320 },
      ),
    ]);
    const { blocks } = layoutsOf(page);
    const prose = blocks.find((block) => block.sourceText.startsWith("For the Lou Seal"))!;
    expect(prose.lineCount).toBe(1);
    expect(prose.formulaEchoes).toHaveLength(1);
    const view = blockViewOf(
      prose,
      statesFor(
        prose,
        "对于 Lou Seal 问题，一条观测路径可以写作 LOU SEAL $\\xrightarrow{\\text{MASCOT\\_OF}}$ SAN FRANCISCO GIANTS $\\xrightarrow{\\text{MOST\\_RECENT\\_WORLD\\_SERIES\\_WIN}}$ 2014 WORLD SERIES。",
      ),
    );
    expect(view.text).toBe("对于 Lou Seal 问题，一条观测路径可以写作。");
    expect(view.parts).toEqual([
      { type: "text", value: "对于 Lou Seal 问题，一条观测路径可以写作。" },
    ]);
  });

  it("多行块：公式行的行内公式回显照旧留着（定理 / 命题里的公式是句子的一部分）", () => {
    const page = srcItems([
      item("Theorem 1. Fix a query and a candidate trajectory. Then", 54, 323, { width: 220 }),
      item("the following holds:", 54, 309, { width: 120 }),
      item("Oq (W1) = Oq (W2) = R,", 54, 295, { width: 120 }),
    ]);
    const { blocks } = layoutsOf(page);
    const prose = blocks.find((block) => block.sourceText.startsWith("Theorem"))!;
    expect(prose.lineCount).toBe(2);
    expect(prose.formulaEchoes).toHaveLength(1);
    const view = blockViewOf(
      prose,
      statesFor(prose, "定理 1。固定一个查询与一条候选轨迹，则 $O_q(W_1) = O_q(W_2) = R$，"),
    );
    expect(view.text).toBe("定理 1。固定一个查询与一条候选轨迹，则 $O_q(W_1) = O_q(W_2) = R$，");
  });
});
