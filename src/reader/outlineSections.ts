/**
 * 脉络：节目录的纯函数（五期第 3 批 E 线，P5B3/E1）。
 *
 * 「一边读一边看」的底座：右栏「脉络」一侧列出这篇文献分几节、每节从第几页起。
 * 节从两个地方来——
 * - PDF 书签（阅读器用 pdf.js 解析好的树）：有就用它，是作者给的骨架；
 * - 没有书签的，从页文本缓存里认「像小节标题的短段落」（与 text.ts 拼句用的
 *   SECTION_HEADING 同一个式子，再加长度、无逗号邮箱网址、不像单位行等过滤）。
 *
 * 这里全是纯函数，不碰 DOM、不碰 pdf.js，可单测。书签树的解析在阅读器
 * （PdfReader 的 resolveOutline），页文本缓存的读取在脉络面板里。
 *
 * 本批只做底座：每节里放什么等产品经理的定稿说明。三元组归节（[`groupBySection`]）
 * 与节标题中文名的槽位先留好，不自己发挥。
 */

/** 书签树的一个节点（与阅读器的 OutlineNavItem 同构；纯函数模块不从组件里引类型）。 */
export interface OutlineTreeItem {
  title: string;
  pageNumber: number | null;
  children?: OutlineTreeItem[];
}

/** 页文本缓存里的一页（与 api/library 的 PageTextRecord 同构）。 */
export interface PageText {
  pageNo: number;
  text: string;
}

/** 节目录里的一节。 */
export interface OutlineSection {
  /** 列表里的稳定键（书签：树上的下标路径；认标题：页码加标题）。 */
  key: string;
  title: string;
  /**
   * 中文节名。第 2 批 D 线的匹配函数（src/reader/outlineZh.ts 的 matchTitleZh）合并前
   * 恒为 null——只显英文，不在这里另写一份匹配；D 合并后 PM 通知再接。
   */
  titleZh: string | null;
  /** 起始页；null = 目标页解析不出来（不可点，书签里偶尔有）。 */
  page: number | null;
  /** 页码范围的下界（不含）：下一节（层级不深于本节）的起始页，最后一节到总页数 + 1。 */
  endPage: number | null;
  /** 层级：0 = 一级。 */
  level: number;
  source: "bookmark" | "heading";
}

// ── 书签 → 节目录 ───────────────────────────────────────────────

/** 这棵子树里第一个解析得出页码的节点（父节点自己没有页码时顶上）。 */
function firstPageOf(nodes: OutlineTreeItem[]): number | null {
  for (const node of nodes) {
    if (node.pageNumber !== null) {
      return node.pageNumber;
    }
    const nested = firstPageOf(node.children ?? []);
    if (nested !== null) {
      return nested;
    }
  }
  return null;
}

/**
 * 给一串按文档顺序排好的节补上页码范围：每一节管到「下一节」为止——下一节是它后面
 * 第一节层级不深于它的节（子节归父节管）；同一级的下一节接手。最后一节管到末页之后。
 */
function withRanges(
  sections: Omit<OutlineSection, "endPage">[],
  pageCount: number,
): OutlineSection[] {
  return sections.map((section, index) => {
    let endPage = pageCount + 1;
    for (let next = index + 1; next < sections.length; next += 1) {
      const candidate = sections[next]!;
      if (candidate.page !== null && candidate.level <= section.level) {
        endPage = candidate.page;
        break;
      }
    }
    // 书签目标不按页序排（个别 PDF 会有）：范围至少含自己这一页。
    if (section.page !== null && endPage <= section.page) {
      endPage = section.page + 1;
    }
    return { ...section, endPage: section.page === null ? null : endPage };
  });
}

/**
 * PDF 书签树摊平成带层级与页码范围的节目录（先序：父节在前，子节紧随）。
 * 既没有页码、又没有名字的空壳节点不列（它的孩子照常列，层级不变）；有名字但目标页
 * 解析不出的节点照列（page 为 null，界面上不可点）。
 */
export function flattenOutline(items: OutlineTreeItem[], pageCount: number): OutlineSection[] {
  const flat: Omit<OutlineSection, "endPage">[] = [];
  const walk = (nodes: OutlineTreeItem[], level: number, path: string) => {
    nodes.forEach((node, index) => {
      const key = path === "" ? String(index) : `${path}.${index}`;
      const page = node.pageNumber ?? firstPageOf(node.children ?? []);
      const title = node.title.trim();
      // 既没有页码、又没有名字的空壳节点不列；它的孩子照常走下去（层级不变）。
      if (page !== null || title !== "") {
        flat.push({
          key,
          title: title === "" ? "（无标题）" : title,
          titleZh: null,
          page,
          level,
          source: "bookmark",
        });
      }
      walk(node.children ?? [], level + 1, key);
    });
  };
  walk(items, 0, "");
  return withRanges(flat, pageCount);
}

// ── 页文本 → 小节标题 ───────────────────────────────────────────

/**
 * 小节标题的起头（"5.3 Entropic …"、"2 Related Work"）：与 text.ts 里拼句用的
 * SECTION_HEADING 同一个式子。那边没有导出（导出要动 C 线也可能碰的文件），这里照抄；
 * 改规则时两处一起改。
 */
const SECTION_HEADING = /^\d+(?:\.\d+)*\.?\s+[A-Z]/;

/** 标题的上限：再长的短段落多半是正文的一句，不是标题。 */
const HEADING_MAX_CHARS = 80;
const HEADING_MAX_WORDS = 14;
/**
 * 一页里认出这么多「标题」，多半是目录页（每行一条带页码的条目）：整页不要。
 * 正文页一页不会冒出这么多小节。
 */
const TOC_LIKE_HITS = 8;
/** 单位行 / 资助行里常见的词：作者脚注（"2 Alibaba Group"）长得跟标题一样，按词剔掉。 */
const INSTITUTION_WORD =
  /\b(?:universit\w*|institut\w*|department|school|college|laboratory|academy|group|inc|ltd|gmbh|corporation|centre?|foundation)\b/iu;
/** 逗号、分号、邮箱、网址、目录的引导点：标题里不会有。 */
const NOT_HEADING = /[,@;]|\.{3}|(?: \. ){2,}|https?:|www\./iu;
/**
 * 以句末标点收尾的是一句话，不是标题——带数字脚注标记的脚注（"2 We release the …
 * experiments."）长得跟标题一模一样，靠这个剔掉。括号不配对的是公式碎片
 * （"2 Wi (and symmetrically for"）；标题里若有括号，一定成对（"4.2 Experiments (RQ2)"）。
 */
const SENTENCE_TAIL = /[.!?]$/u;

/** 括号（圆 / 方 / 花）配不配对。 */
function bracketsBalanced(text: string): boolean {
  const pairs = [
    ["(", ")"],
    ["[", "]"],
    ["{", "}"],
  ] as const;
  for (const [open, close] of pairs) {
    let depth = 0;
    for (const ch of text) {
      if (ch === open) depth += 1;
      if (ch === close) depth -= 1;
      if (depth < 0) return false;
    }
    if (depth !== 0) return false;
  }
  return true;
}

/**
 * 一个缓存段落像不像小节标题。真实页文本（owner 库 5 篇）上复核过：规则照任务书的
 * 「SECTION_HEADING + 长度、单行、无逗号邮箱等过滤」，另加两条标点规则。已知取舍：
 * 带逗号的真标题（"8 Stability, Coverage, and Abstention"）按「无逗号」规则会被剔掉。
 */
export function isHeadingParagraph(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "" || trimmed.length > HEADING_MAX_CHARS) {
    return false;
  }
  if (!SECTION_HEADING.test(trimmed) || NOT_HEADING.test(trimmed)) {
    return false;
  }
  if (SENTENCE_TAIL.test(trimmed) || !bracketsBalanced(trimmed)) {
    return false;
  }
  if (INSTITUTION_WORD.test(trimmed)) {
    return false;
  }
  return trimmed.split(/\s+/).length <= HEADING_MAX_WORDS;
}

/** 标题的层级：编号里有几个点（"3" 0 级、"3.2" 1 级、"3.2.1" 2 级）。 */
export function headingLevel(title: string): number {
  const number = /^\d+((?:\.\d+)*)/.exec(title.trim());
  return number?.[1] ? number[1].split(".").length - 1 : 0;
}

/**
 * 从页文本缓存里认小节标题，排成节目录。缓存里的段落以空行分隔（页级缓存写的就是
 * pageTextIndex 的文本）。同一句标题再出现（下一页页眉里重复的）只认第一次。
 */
export function recognizeHeadings(pages: PageText[]): OutlineSection[] {
  const candidates: Omit<OutlineSection, "endPage">[] = [];
  let pageCount = 0;
  for (const page of pages) {
    pageCount = Math.max(pageCount, page.pageNo);
    const hits = page.text
      .split("\n\n")
      .filter(isHeadingParagraph)
      .map((text) => text.trim());
    if (hits.length > TOC_LIKE_HITS) {
      continue;
    }
    hits.forEach((title, index) => {
      candidates.push({
        key: `h${page.pageNo}.${index}`,
        title,
        titleZh: null,
        page: page.pageNo,
        level: headingLevel(title),
        source: "heading",
      });
    });
  }
  const seen = new Set<string>();
  const first = candidates.filter((section) => {
    const identity = section.title.toLowerCase();
    if (seen.has(identity)) {
      return false;
    }
    seen.add(identity);
    return true;
  });
  return withRanges(first, pageCount);
}

// ── 节标题的中文名（D 线接口的接线点）──────────────────────────

/** D 线接口里的翻译段形状（与 api/translation 的 TranslationSegment 结构相容）。 */
export interface TitleSegment {
  sourceText: string;
  translatedText: string;
  status?: string;
}

/** 接中文名时要的两样东西：这篇的翻译段缓存，以及按页取缓存页文本。 */
export interface TitleZhContext {
  segments: readonly TitleSegment[];
  /** 某一页的缓存页文本（text.ts 的 pageTextIndex 的产出）；没有缓存时 undefined。 */
  pageTextOf: (page: number) => string | null | undefined;
}

/**
 * 节标题的中文名——D 线接口在这条线上的**唯一接线点**。D 合并 main 之前恒为 null
 * （只显英文）；不在这一线另写一份匹配。
 *
 * D 线（feature/p5-b2-notes 的 src/reader/outlineZh.ts，随 P5B2/D2 提交）给的签名：
 * `outlineTitleZh(title, page, segments, pageTextOf: (page) => string | null | undefined): string | null`
 * （title 可带编号；page 为 null 直接 null；内部先按页筛段 `segmentsOnPage`，再
 * `matchTitleZh(title, pageSegments)`）。D 合并后按 PM 通知把这里的函数体换成对它的调用。
 */
export function sectionTitleZh(section: OutlineSection, context: TitleZhContext): string | null {
  // 占位：故意不读 context——接上线之前不给中文名。
  void context;
  void section;
  return null;
}

// ── 节目录的用法 ─────────────────────────────────────────────────

/**
 * 第 page 页落在哪一节里：节目录里范围包含这一页的最后一节——子节在父节后面，
 * 取到的就是最深的那一节（当前节）。没有书签也没认出标题时返回 null。
 */
export function sectionAtPage(sections: OutlineSection[], page: number): OutlineSection | null {
  let found: OutlineSection | null = null;
  for (const section of sections) {
    if (section.page === null || section.endPage === null) {
      continue;
    }
    if (section.page <= page && page < section.endPage) {
      found = section;
    }
  }
  return found;
}

/** 这一节往上的各级祖先（一级在前）：列表里标「在读的这一路」。 */
export function ancestorsOf(sections: OutlineSection[], section: OutlineSection): OutlineSection[] {
  const index = sections.indexOf(section);
  const path: OutlineSection[] = [];
  for (let level = section.level - 1; level >= 0; level -= 1) {
    for (let at = index - 1; at >= 0; at -= 1) {
      const candidate = sections[at]!;
      if (candidate.level === level) {
        path.unshift(candidate);
        break;
      }
    }
  }
  return path;
}

/**
 * 带页码的东西（三元组、备注……）按页码归到各自所在的节。落在第一节之前的归
 * `before`（封面、摘要那一段没有节）。节里具体摆什么等定稿说明，这里只管分堆。
 */
export function groupBySection<T extends { page: number | null }>(
  sections: OutlineSection[],
  items: T[],
): { bySection: Map<string, T[]>; before: T[] } {
  const bySection = new Map<string, T[]>();
  const before: T[] = [];
  for (const item of items) {
    const section = item.page === null ? null : sectionAtPage(sections, item.page);
    if (section === null) {
      before.push(item);
      continue;
    }
    const list = bySection.get(section.key) ?? [];
    list.push(item);
    bySection.set(section.key, list);
  }
  return { bySection, before };
}
