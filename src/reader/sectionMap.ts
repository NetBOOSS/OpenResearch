/**
 * 节边界做到版面块级（五期 E-2，P5E2/F1）。
 *
 * 底座（P5B3/E1）的节只有起始页。要点、术语、关系、标记都要按节归拢，页太粗：同一页里
 * 先后起头的两节按页分不开。这里把全文摊成一张「版面块表」，再把每个节标题落到某个块上：
 *
 * - 版面块（[`DocBlock`]）：页面上的一段（text.ts 的 pageParagraphs，阅读顺序），带它在
 *   用户空间里的矩形、在页文本里的起止偏移。全文统一编号。
 * - 节范围：从本节标题所在的块起，到下一个标题（不论层级）的前一块止；节只含自己的正文，
 *   不含子节。文首（第一个标题之前的内容）并入第一节。
 * - 书签项落到页内的块，依次试：标题文字所在的块（去编号、忽略大小写和空白后比对）→
 *   书签目标坐标下方的第一块 → 页级降级（从该页第一块算起）。降级的条目数单独报出来。
 *
 * 这里全是纯函数，不碰 DOM、不碰 pdf.js：版面块表由阅读器从全文素材里建一次，经 readerNav
 * 交给脉络面板。读到哪里算哪一节（当前节的判定）在 readingLine.ts。
 */
import type { Box } from "./layout";
import { lineBoxOf, unionBox } from "./layout";
import type { PageTextSource } from "./text";
import { joinLines, pageParagraphs } from "./text";
import { stripOutlineNumber } from "./outlineZh";
import type { OutlineSection } from "./outlineSections";

/** 全文里的一个版面块：页面上的一段，阅读顺序。 */
export interface DocBlock {
  /** 全文统一序号（阅读顺序）。 */
  index: number;
  /** 所在页（1 起）。 */
  page: number;
  /** 页内序号（与排版保真块的键 `${页}-${页内序号}-` 对得上）。 */
  position: number;
  /** 段落原文（行之间是换行）。 */
  text: string;
  /** 段落在这一页规整页文本里的起止偏移（end 不含）。 */
  offset: number;
  end: number;
  /** 段落在页面上的矩形（PDF 用户空间，y 向上）。 */
  box: Box;
  /** 首行字号（用户空间）。 */
  size: number;
  /** 行数。 */
  lineCount: number;
  /** 这一页的左缘与宽度（用户空间）：判左右栏用。素材没给范围时都是 0。 */
  pageLeft: number;
  pageWidth: number;
  /** 这一页的上沿与高度（用户空间，y 向上）：把相对纵坐标换算成页面上的位置用。 */
  pageTop: number;
  pageHeight: number;
}

/** 书签目标坐标（PDF 用户空间）：阅读器解析书签 dest 时顺手记下的；坐标解析不出来是 null。 */
export interface DestPoint {
  x: number | null;
  y: number | null;
}

/**
 * 从 pdf.js 解析好的目标数组里读出目标坐标：`[页引用, {name: "XYZ"}, 左, 上, 缩放…]`。
 * pdf.js 给的数组里参数名是一个只带 name 的对象，坐标是它后面顺排的数字（第 9 篇实测：
 * `[ref, {name:"XYZ"}, 306.14, 733.67, null]`——坐标不在那个对象里）。XYZ / FitR 给得出一个点，
 * FitH（含 FitBH）只有上沿、FitV（含 FitBV）只有左缘；整页适配的（Fit / FitB / FitBW）没有点。
 */
export function destPointOf(target: readonly unknown[]): DestPoint | null {
  const params = target
    .slice(1)
    .find(
      (item): item is { name?: unknown } =>
        typeof item === "object" && item !== null && "name" in item,
    );
  const numbers = target.slice(1).filter((item): item is number => typeof item === "number");
  switch (params?.name) {
    case "XYZ":
      return { x: numbers[0] ?? null, y: numbers[1] ?? null };
    case "FitR":
      return { x: numbers[0] ?? null, y: numbers[3] ?? null };
    case "FitH":
    case "FitBH":
      return { x: null, y: numbers[0] ?? null };
    case "FitV":
    case "FitBV":
      return { x: numbers[0] ?? null, y: null };
    default:
      return null;
  }
}

/** 标题是怎么落到块上的。 */
export type Located =
  /** 标题文字所在的块。 */
  | "title"
  /** 书签目标坐标下方的第一块。 */
  | "dest"
  /** 页级降级：从该页第一块算起。 */
  | "page"
  /** 落不到位（目标页解析不出来，或全文还没有块）。 */
  | "none";

/** 节目录里的一节，连同它在版面块表上的范围。 */
export interface SectionSpan extends OutlineSection {
  /** 节标题所在的块（判当前节、画强调条用）；null = 落不到位。 */
  titleBlock: number | null;
  /** 节范围的起点（含）：标题所在的块；文首的内容并进了目录上第一个落到位的节，它的起点是 0。 */
  startBlock: number | null;
  /** 下一标题的前一块之后（不含）；最后一个节到全文末尾。null = 落不到位。 */
  endBlock: number | null;
  /** 节范围里最后一个块所在的页（页级兜底用）；没有范围时等于 page。 */
  endPage: number;
  located: Located;
  /** 落点用的原文：标题所在的那个块的第一行（页面上实际的写法）；跳转时拿它在文本层里找。 */
  anchorText: string;
}

/** 从全文素材建版面块表（阅读顺序 = 页序 × 页内序）。 */
export function buildDocBlocks(sources: PageTextSource[]): DocBlock[] {
  const blocks: DocBlock[] = [];
  pageParagraphs(sources).forEach((paragraphs, pageIndex) => {
    const bounds = sources[pageIndex]?.bounds;
    const pageLeft = bounds?.left ?? 0;
    const pageWidth = (bounds?.right ?? pageLeft) - pageLeft;
    const pageTop = bounds?.top ?? 0;
    const pageHeight = pageTop - (bounds?.bottom ?? pageTop);
    paragraphs.forEach((item, position) => {
      const box = unionBox(item.paragraph.lines.map((line) => lineBoxOf(line).box));
      if (!box) {
        return;
      }
      blocks.push({
        index: blocks.length,
        page: pageIndex + 1,
        position,
        text: item.paragraph.text,
        offset: item.offset,
        end: item.end,
        box,
        size: item.paragraph.lines[0]?.size ?? 0,
        lineCount: item.paragraph.lines.length,
        pageLeft,
        pageWidth,
        pageTop,
        pageHeight,
      });
    });
  });
  return blocks;
}

/**
 * 标题比对的键：去行首编号、空白压一、不分大小写。编号去两遍：书签写「5 A Survey」、页面写
 * 「A Survey」时，第二遍把两边冠词的 A 一并去掉，照样配得上（单字母的罗马编号也顺带认了）。
 */
const titleKey = (text: string): string =>
  stripOutlineNumber(stripOutlineNumber(text)).toLowerCase();

const firstLineOf = (text: string): string => text.split("\n", 1)[0] ?? text;

/** `text` 以 `want` 起头，而且 `want` 之后是词边界（空格、标点或结束）。 */
function startsWithTitle(text: string, want: string): boolean {
  if (!text.startsWith(want)) {
    return false;
  }
  const next = text.charAt(want.length);
  return next === "" || !/[0-9a-z\u00c0-\u024f\u4e00-\u9fff]/iu.test(next);
}

export interface TitleHit {
  index: number;
  /** 档位：1 整段就是标题，2 首行就是标题，3 标题和正文排在同一行，4 整段以多行标题起头（最宽）。 */
  tier: 1 | 2 | 3 | 4;
}

/**
 * 在这一页的块里找标题文字所在的块（每一档取阅读顺序里最靠前的一个）。分四档从严到宽：
 * 整段就是标题 → 首行就是标题 → 首行以标题起头（标题和正文排在同一行）→ 整段以多行标题起头。
 * 第三档认词边界也认大小写，免得把 "related work has shown…" 这种正文起头当成 "Related Work"；
 * 第四档最宽（正文起头恰好是这几个词也会中），所以书签先试目标坐标、最后才用它（见 [`resolveSections`]）。
 */
export function findTitleBlock(
  blocks: DocBlock[],
  title: string,
  options: { fuzzy?: boolean } = {},
): TitleHit | null {
  const want = titleKey(title);
  if (want === "") {
    return null;
  }
  const exactTitle = stripOutlineNumber(title);
  const tiers: Array<(block: DocBlock) => boolean> = [
    (block) => titleKey(block.text) === want,
    (block) => titleKey(firstLineOf(block.text)) === want,
    (block) => startsWithTitle(stripOutlineNumber(firstLineOf(block.text)), exactTitle),
  ];
  if (options.fuzzy) {
    tiers.push((block) => block.lineCount >= 2 && startsWithTitle(titleKey(block.text), want));
  }
  for (let tier = 0; tier < tiers.length; tier += 1) {
    const found = blocks.find(tiers[tier]!);
    if (found) {
      return { index: found.index, tier: (tier + 1) as 1 | 2 | 3 | 4 };
    }
  }
  return null;
}

/**
 * 书签目标坐标下方的第一块：优先与目标点同栏（横向搭得上）的，没有就取阅读顺序里
 * 第一个顶边不高于目标点的块；目标点比页面上所有块都高时取这一页的第一块。
 */
function firstBlockBelow(blocks: DocBlock[], dest: DestPoint): number {
  const below = (block: DocBlock) => block.box.top <= (dest.y ?? Infinity) + block.size * 0.6;
  if (dest.x !== null) {
    const sameColumn = blocks.find(
      (block) =>
        below(block) &&
        dest.x! >= block.box.left - block.size &&
        dest.x! <= block.box.right + block.size,
    );
    if (sameColumn) {
      return sameColumn.index;
    }
  }
  return (blocks.find(below) ?? blocks[0])?.index ?? -1;
}

export interface ResolveResult {
  spans: SectionSpan[];
  /** 各档落位的条数（验收证据用）。 */
  counts: Record<Located, number>;
}

/**
 * 把节目录落到版面块表上：每个节得到 [startBlock, endBlock)。
 * 各节的起点按目录顺序只升不降——落位排不到前一个节的后面（标题比对错位、或同页两个节都
 * 降级到页首）时，并到前一个节的起点上：这一节的范围是空的，内容归前一个节。
 */
export function resolveSections(
  sections: OutlineSection[],
  blocks: DocBlock[],
  dests: Readonly<Record<string, DestPoint>> = {},
): ResolveResult {
  const byPage = new Map<number, DocBlock[]>();
  for (const block of blocks) {
    const list = byPage.get(block.page);
    if (list) {
      list.push(block);
    } else {
      byPage.set(block.page, [block]);
    }
  }
  const counts: Record<Located, number> = { title: 0, dest: 0, page: 0, none: 0 };
  interface Placed {
    startBlock: number | null;
    /** 标题落在哪个块上（文首并入、错位钳位都不改它）。 */
    titleBlock: number | null;
    /** 落位排不到前一个节的后面（同页两个都降级到页首、标题比对错位）：并到它的起点上，范围是空的。 */
    clamped: boolean;
    located: Located;
    anchorText: string;
  }
  let previousStart: number | null = null;
  const starts: Placed[] = sections.map((section): Placed => {
    if (section.page === null || blocks.length === 0) {
      counts.none += 1;
      return {
        startBlock: null,
        titleBlock: null,
        clamped: false,
        located: "none",
        anchorText: section.title,
      };
    }
    const page = section.page;
    const pageBlocks = byPage.get(page) ?? [];
    const dest = dests[section.key];
    const hasDest = dest !== undefined && dest.y !== null && pageBlocks.length > 0;
    // 认标题来的节：标题本来就是文本块，直接找；找不到走页级降级。
    // 书签：标题文字（严）→ 目标坐标 → 标题文字（宽）→ 页级降级。
    const strict = findTitleBlock(pageBlocks, section.title);
    const fuzzy = strict ? null : findTitleBlock(pageBlocks, section.title, { fuzzy: true });
    let located: Located = "title";
    let start = strict?.index ?? -1;
    if (start < 0 && section.source !== "heading" && hasDest) {
      located = "dest";
      start = firstBlockBelow(pageBlocks, dest);
    }
    if (start < 0 && fuzzy) {
      start = fuzzy.index;
    }
    if (start < 0) {
      // 页级降级：从该页第一块算起；这一页一个块都没有（空白页、纯图页）就顺延到后面第一个有字的页。
      located = "page";
      start =
        pageBlocks[0]?.index ?? blocks.find((block) => block.page > page)?.index ?? blocks.length;
    }
    // 起点按目录顺序只升不降（标题自己落在哪个块不变）。
    const titleBlock = start;
    const clamped = previousStart !== null && start <= previousStart;
    if (clamped && previousStart !== null) {
      start = previousStart;
    }
    previousStart = start;
    counts[located] += 1;
    const anchor = blocks[titleBlock];
    return {
      startBlock: start,
      titleBlock,
      clamped,
      located,
      anchorText:
        anchor && located === "title" && strict
          ? firstLineOf(anchor.text).trim() || section.title
          : section.title,
    };
  });
  // 文首（第一个标题之前的内容）并入第一个落到位的节。
  const firstWithStart = starts.find((item) => item.startBlock !== null);
  if (firstWithStart && blocks.length > 0) {
    firstWithStart.startBlock = 0;
  }
  const spans: SectionSpan[] = sections.map((section, index): SectionSpan => {
    const placed = starts[index]!;
    const startBlock = placed.startBlock;
    // 终点 = 后面第一个排在它后面的节的起点；再没有就到全文末尾。并到别的节起点上的那些范围是空的。
    let endBlock: number | null = startBlock;
    if (startBlock !== null && !placed.clamped) {
      endBlock = blocks.length;
      for (let next = index + 1; next < starts.length; next += 1) {
        const candidate = starts[next]!.startBlock;
        if (candidate !== null && candidate > startBlock) {
          endBlock = candidate;
          break;
        }
      }
    }
    const lastBlock =
      endBlock !== null && endBlock > 0 ? blocks[Math.min(endBlock, blocks.length) - 1] : undefined;
    const endPage = Math.max(section.page ?? 0, lastBlock?.page ?? 0);
    return {
      ...section,
      titleBlock: placed.titleBlock,
      startBlock,
      endBlock,
      endPage,
      located: placed.located,
      anchorText: placed.anchorText,
    };
  });
  return { spans, counts };
}

/** 某个块落在哪一节里（范围包含它的最后一节）；不在任何节里返回 null。 */
export function sectionOfBlock(spans: SectionSpan[], blockIndex: number): SectionSpan | null {
  let found: SectionSpan | null = null;
  for (const span of spans) {
    if (span.startBlock === null || span.endBlock === null) {
      continue;
    }
    if (span.startBlock <= blockIndex && blockIndex < span.endBlock) {
      found = span;
    }
  }
  return found;
}

/** 节范围里的块（按阅读顺序）。 */
export function blocksOfSpan(blocks: DocBlock[], span: SectionSpan): DocBlock[] {
  if (span.startBlock === null || span.endBlock === null) {
    return [];
  }
  return blocks.slice(span.startBlock, span.endBlock);
}

/** 跳转落点用的原文长度上限。 */
const NEEDLE_CHARS = 70;

/**
 * 拿去页面上找一个版面块的原文：头一两行拼起来（文本层的找法认得换行与断词的差异），
 * 最多 70 个字、不截半个词。点了节里的要点、术语，落到它所在的块就靠它。
 */
export function needleOf(block: DocBlock): string {
  const lines = block.text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  let needle = "";
  for (const line of lines) {
    if (needle !== "" && needle.length >= 30) {
      break;
    }
    needle = needle === "" ? line : joinLines(needle, line);
  }
  const chars = [...needle];
  if (chars.length <= NEEDLE_CHARS) {
    return needle;
  }
  const cut = chars.slice(0, NEEDLE_CHARS).join("");
  const lastSpace = cut.lastIndexOf(" ");
  return lastSpace > NEEDLE_CHARS / 2 ? cut.slice(0, lastSpace) : cut;
}

/**
 * 标题块里排在标题后面的正文。拼段的时候标题会和它下面的第一段正文并成一块（页面行距紧的
 * 地方会这样：第 9 篇的「A.1 Evidence Context Construction Details」和后面 14 行正文是一块），
 * 这一节的正文要从标题之后算起——不能把整块当标题丢掉。块就是标题本身、或标题在块里认不出
 * 在哪，返回 null。去编号、不分大小写、空白压一了找（书签不带编号、页面带）。
 */
export function bodyAfterTitle(block: DocBlock, title: string): string | null {
  // 标题只剩个编号（书签就叫「2」）：拿它去块里找只会找着页面的编号，不找。
  const key = titleKey(title).replace(/\s+/gu, " ").trim();
  if (!/[^\d\s.]/u.test(key)) {
    return null;
  }
  const lines = block.text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (key === "" || lines.length === 0) {
    return null;
  }
  // 标题可能折在头几行里：一行一行接上去找，接到比标题还长不少还没见到就不找了。
  let head = "";
  for (let at = 0; at < lines.length; at += 1) {
    head = head === "" ? lines[at]! : `${head} ${lines[at]!}`;
    const found = head.toLowerCase().indexOf(key);
    if (found >= 0) {
      const rest = [head.slice(found + key.length).trim(), ...lines.slice(at + 1)];
      return (
        rest.reduce(
          (text, line) => (line === "" || text === "" ? text || line : joinLines(text, line)),
          "",
        ) || null
      );
    }
    if (head.length > key.length + 24) {
      return null;
    }
  }
  return null;
}
