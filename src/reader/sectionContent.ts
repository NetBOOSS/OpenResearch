/**
 * 归节与节内内容（五期 E-2，P5E2/F1 的归节规则、F2 的骨架数据）。
 *
 * 节的范围来自 sectionMap（块级）。这里把别的东西按块归到节里：
 * - 关系：按来源段所在的块。一个抽取段盖住好几段正文、恰好跨了两节的边界时，拿这条关系的
 *   主语（再宾语）在段里的第一处出现落到块上；都没有就归段首那一块所在的节。
 * - 文字锚的底色和备注：按原文所在的块——用现成的 resolveMarkOffsets 把引文对到这一页的
 *   规整页文本上，取落点的块。
 * - 位置锚的备注：按所在页和纵坐标落到块上（点在哪个块里就是哪个块；点在空白处归它上面
 *   最近的那个块）。
 * 仍归不了的按页兜底（这一页落在哪一节的页码范围里）；再归不了的不在脉络栏显示——只是不进
 *   这份索引，备注标签里的列表不经过这里，不会丢。
 *
 * 全是纯函数。
 */
import type { NoteRecord } from "../api/annotations";
import type { HighlightRecord } from "../api/highlights";
import { resolveMarkOffsets } from "./textMarks";
import { needleOf, type DocBlock, type SectionSpan } from "./sectionMap";

/** 图谱里的一条关系（与 kg_paper_subgraph 的 edges 结构相容）。 */
export interface RelationEdge {
  id: number;
  subjectId: number;
  objectId: number;
  predicate: string;
  predicateNorm: string;
  confidence: number;
  sourceSegment: number;
  sourcePage: number;
  edited: boolean;
}

/** 图谱里的一个实体（与 kg_paper_subgraph 的 nodes 结构相容）。 */
export interface GraphEntity {
  id: number;
  name: string;
  nameZh: string;
  mentionCount: number;
}

/** 一个抽取段在页文本里的范围（后端 kg_segment_spans 给的；偏移是这一页规整页文本里的）。 */
export interface SegmentSpan {
  no: number;
  page: number;
  start: number;
  end: number;
}

/** 归到节里的关系：带上两端的名字（原文写法用来落出处）。 */
export interface SectionRelation extends RelationEdge {
  subject: string;
  object: string;
  subjectZh: string;
  objectZh: string;
}

/** 节里的一个术语：本节的关系里度数最高的实体。 */
export interface Term {
  id: number;
  name: string;
  nameZh: string;
  /** 本节里涉及它的关系条数。 */
  degree: number;
  /** 全篇的被提及数（度数并列时的次序）。 */
  mentionCount: number;
  /** 它在本节第一处出处的页码与原文写法：点了落过去。 */
  page: number;
  segment: number;
}

/** 节里的一条标记：底色或备注。 */
export interface SectionMark {
  kind: "highlight" | "note";
  id: number;
  page: number;
  /** 摘录前 20 个字左右（底色是选中的原文；备注是它锚着的原文，没有就取正文）。 */
  excerpt: string;
  highlight: HighlightRecord | null;
  note: NoteRecord | null;
}

export interface SectionContent {
  relations: SectionRelation[];
  terms: Term[];
  marks: SectionMark[];
}

export interface ContentIndex {
  bySection: Map<string, SectionContent>;
  /** 归不到任何一节里的条数（都不在脉络栏显示；备注标签里照旧有）。 */
  unassigned: { relations: number; highlights: number; notes: number };
  /** 归节时走了页级兜底的条数（读数用）。 */
  byPageFallback: { relations: number; highlights: number; notes: number };
}

/** 关系按谓词分组时的次序：这四个在前，其余按条数多在前。 */
export const PREDICATE_ORDER = ["提出", "使用", "评估于", "优于"];

type PageTextOf = (page: number) => string | null | undefined;

function groupByPage(blocks: DocBlock[]): Map<number, DocBlock[]> {
  const byPage = new Map<number, DocBlock[]>();
  for (const block of blocks) {
    const list = byPage.get(block.page);
    if (list) {
      list.push(block);
    } else {
      byPage.set(block.page, [block]);
    }
  }
  return byPage;
}

/** 偏移落在哪个块里：起点不晚于它的最后一个块；比这一页所有块都靠前时取第一块。 */
export function blockOfOffset(pageBlocks: DocBlock[], offset: number): DocBlock | null {
  let low = 0;
  let high = pageBlocks.length - 1;
  let found: DocBlock | null = null;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const block = pageBlocks[middle]!;
    if (block.offset <= offset) {
      found = block;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found ?? pageBlocks[0] ?? null;
}

/**
 * 页面上某个高度（用户空间，y 向上）落在哪个块里：点在块里就是那个块（搭上几个取阅读顺序
 * 里最靠前的）；点在空白处归它上面最近的那个块；点比所有块都高时取第一块。
 */
export function blockAtY(pageBlocks: DocBlock[], y: number): DocBlock | null {
  const inside = pageBlocks.find((block) => block.box.top >= y && y >= block.box.bottom);
  if (inside) {
    return inside;
  }
  let above: DocBlock | null = null;
  for (const block of pageBlocks) {
    if (block.box.bottom > y && (above === null || block.box.bottom < above.box.bottom)) {
      above = block;
    }
  }
  return above ?? pageBlocks[0] ?? null;
}

function excerptOf(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 20 ? `${flat.slice(0, 20)}…` : flat;
}

/** 实体名在段文本里的第一处出现（不分大小写，按整词）；找不到返回 -1。 */
function entityAt(haystack: string, name: string): number {
  const needle = name.trim().toLowerCase();
  if (needle === "") {
    return -1;
  }
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(^|[^0-9a-z])${escaped}(?=$|[^0-9a-z])`, "i").exec(haystack);
  return match ? match.index + match[1]!.length : -1;
}

/**
 * 把关系、底色、备注归到节里。`pageTextOf` 给某一页的规整页文本（与后端分抽取段用的是同一份）；
 * 某一页的文本取不到时，那一页上的东西只能走页级兜底。
 */
export function buildContentIndex(
  spans: SectionSpan[],
  blocks: DocBlock[],
  pageTextOf: PageTextOf,
  input: {
    nodes: GraphEntity[];
    edges: RelationEdge[];
    segmentSpans: SegmentSpan[];
    highlights: HighlightRecord[];
    notes: NoteRecord[];
  },
): ContentIndex {
  const byPage = groupByPage(blocks);
  const sectionByBlock: Array<SectionSpan | null> = new Array(blocks.length).fill(null);
  spans.forEach((span) => {
    if (span.startBlock === null || span.endBlock === null) {
      return;
    }
    for (let index = span.startBlock; index < span.endBlock; index += 1) {
      sectionByBlock[index] = span;
    }
  });
  /** 页级兜底：这一页落在哪一节的页码范围里（最深的那一节）。 */
  const sectionOfPage = (page: number): SectionSpan | null => {
    let found: SectionSpan | null = null;
    for (const span of spans) {
      if (
        span.page !== null &&
        span.endPage >= span.page &&
        span.page <= page &&
        page <= span.endPage
      ) {
        found = span;
      }
    }
    return found;
  };
  const content = new Map<string, SectionContent>();
  const contentOf = (span: SectionSpan): SectionContent => {
    let item = content.get(span.key);
    if (!item) {
      item = { relations: [], terms: [], marks: [] };
      content.set(span.key, item);
    }
    return item;
  };
  const unassigned = { relations: 0, highlights: 0, notes: 0 };
  const byPageFallback = { relations: 0, highlights: 0, notes: 0 };
  type Kind = keyof typeof unassigned;
  /** 归到的节：先按块，归不到再按页兜底；再归不到返回 null（调用方计数）。 */
  const settle = (
    byBlock: SectionSpan | null | undefined,
    page: number,
    kind: Kind,
  ): SectionSpan | null => {
    if (byBlock) {
      return byBlock;
    }
    const fallback = sectionOfPage(page);
    if (fallback) {
      byPageFallback[kind] += 1;
    }
    return fallback;
  };

  // ── 关系 ──
  const segments = new Map<number, SegmentSpan>();
  for (const span of input.segmentSpans) {
    segments.set(span.no, span);
  }
  const entities = new Map(input.nodes.map((node) => [node.id, node]));
  for (const edge of input.edges) {
    const subject = entities.get(edge.subjectId);
    const object = entities.get(edge.objectId);
    const row: SectionRelation = {
      ...edge,
      subject: subject?.name ?? `#${edge.subjectId}`,
      object: object?.name ?? `#${edge.objectId}`,
      subjectZh: subject?.nameZh ?? "",
      objectZh: object?.nameZh ?? "",
    };
    let byBlock: SectionSpan | null | undefined;
    const pageText = pageTextOf(edge.sourcePage);
    const span = segments.get(edge.sourceSegment);
    const pageBlocks = byPage.get(edge.sourcePage) ?? [];
    if (span && pageText && span.end <= pageText.length && pageBlocks.length > 0) {
      const first = blockOfOffset(pageBlocks, span.start);
      const last = blockOfOffset(pageBlocks, Math.max(span.start, span.end - 1));
      const head = first ? sectionByBlock[first.index] : null;
      const tail = last ? sectionByBlock[last.index] : null;
      if (head === tail) {
        byBlock = head;
      } else {
        // 一个段跨了两节的边界：拿这条关系的主语（再宾语）在段里的第一处出现定。
        const slice = pageText.slice(span.start, span.end).toLowerCase();
        const subjectAt = entityAt(slice, row.subject);
        const at = subjectAt >= 0 ? subjectAt : entityAt(slice, row.object);
        const block = at >= 0 ? blockOfOffset(pageBlocks, span.start + at) : first;
        byBlock = (block ? sectionByBlock[block.index] : null) ?? head ?? tail;
      }
    }
    const section = settle(byBlock, edge.sourcePage, "relations");
    if (section) {
      contentOf(section).relations.push(row);
    } else {
      unassigned.relations += 1;
    }
  }

  // ── 底色 ──
  for (const highlight of input.highlights) {
    let byBlock: SectionSpan | null | undefined;
    const pageText = pageTextOf(highlight.page);
    const pageBlocks = byPage.get(highlight.page) ?? [];
    let excerpt = highlight.textQuote;
    if (pageText && pageBlocks.length > 0) {
      const range = resolveMarkOffsets(
        pageText,
        highlight.textStart,
        highlight.textEnd,
        highlight.textQuote,
      );
      if (range) {
        const block = blockOfOffset(pageBlocks, range.start);
        byBlock = block ? sectionByBlock[block.index] : null;
        excerpt = range.text;
      }
    }
    const section = settle(byBlock, highlight.page, "highlights");
    if (section) {
      contentOf(section).marks.push({
        kind: "highlight",
        id: highlight.id,
        page: highlight.page,
        excerpt: excerptOf(excerpt),
        highlight,
        note: null,
      });
    } else {
      unassigned.highlights += 1;
    }
  }

  // ── 备注 ──
  for (const note of input.notes) {
    let byBlock: SectionSpan | null | undefined;
    const pageText = pageTextOf(note.page);
    const pageBlocks = byPage.get(note.page) ?? [];
    let excerpt = note.textQuote;
    if (pageText && pageBlocks.length > 0) {
      if (note.anchorType === "text") {
        const range = resolveMarkOffsets(
          pageText,
          note.textStart ?? 0,
          note.textEnd ?? 0,
          note.textQuote,
        );
        if (range) {
          const block = blockOfOffset(pageBlocks, range.start);
          byBlock = block ? sectionByBlock[block.index] : null;
          excerpt = range.text;
        }
      } else {
        // 位置锚：相对页面高度的纵向位置（0 = 页顶）换算成用户空间的 y。
        const first = pageBlocks[0]!;
        const y = first.pageTop - note.posY * first.pageHeight;
        const block = blockAtY(pageBlocks, y);
        byBlock = block ? sectionByBlock[block.index] : null;
        if (excerpt.trim() === "") {
          excerpt = note.content;
        }
      }
    }
    const section = settle(byBlock, note.page, "notes");
    if (section) {
      contentOf(section).marks.push({
        kind: "note",
        id: note.id,
        page: note.page,
        excerpt: excerptOf(excerpt),
        highlight: null,
        note,
      });
    } else {
      unassigned.notes += 1;
    }
  }

  // ── 整理：关系按出处排，标记按页与位置排，术语取度数最高的 8 个 ──
  for (const item of content.values()) {
    item.relations.sort(
      (a, b) => a.sourcePage - b.sourcePage || a.sourceSegment - b.sourceSegment || a.id - b.id,
    );
    item.marks.sort((a, b) => a.page - b.page || a.id - b.id);
    const degree = new Map<number, number>();
    const firstSeen = new Map<number, { page: number; segment: number }>();
    for (const relation of item.relations) {
      for (const id of [relation.subjectId, relation.objectId]) {
        degree.set(id, (degree.get(id) ?? 0) + 1);
        if (!firstSeen.has(id)) {
          firstSeen.set(id, { page: relation.sourcePage, segment: relation.sourceSegment });
        }
      }
    }
    item.terms = [...degree.entries()]
      .map(([id, count]) => {
        const entity = entities.get(id);
        return {
          id,
          name: entity?.name ?? `#${id}`,
          nameZh: entity?.nameZh ?? "",
          degree: count,
          mentionCount: entity?.mentionCount ?? 0,
          page: firstSeen.get(id)!.page,
          segment: firstSeen.get(id)!.segment,
        };
      })
      .sort(
        (a, b) =>
          b.degree - a.degree || b.mentionCount - a.mentionCount || a.name.localeCompare(b.name),
      )
      .slice(0, 8);
  }
  return { bySection: content, unassigned, byPageFallback };
}

/** 关系按谓词分组：固定次序的四个在前，其余按条数多在前、再按名称。 */
export function groupRelations<T extends RelationEdge>(
  relations: T[],
  order: readonly string[] = PREDICATE_ORDER,
): Array<{ predicate: string; rows: T[] }> {
  const groups = new Map<string, T[]>();
  for (const relation of relations) {
    const key = relation.predicate.trim() || relation.predicateNorm;
    const list = groups.get(key);
    if (list) {
      list.push(relation);
    } else {
      groups.set(key, [relation]);
    }
  }
  return [...groups.entries()]
    .map(([predicate, rows]) => ({ predicate, rows }))
    .sort((a, b) => {
      const rank = (predicate: string) => {
        const at = order.indexOf(predicate);
        return at === -1 ? order.length : at;
      };
      return (
        rank(a.predicate) - rank(b.predicate) ||
        b.rows.length - a.rows.length ||
        a.predicate.localeCompare(b.predicate)
      );
    });
}

/** 落到某一节的开头（节标题所在的块）：页码 + 在文本层里找的原文。 */
export function sectionJumpOf(span: SectionSpan): { page: number; text: string } | null {
  if (span.page === null) {
    return null;
  }
  return { page: span.page, text: span.anchorText || span.title };
}

/**
 * 术语在本节里的第一处出处：本节正文里头一个点到它的版面块（落点是这一块——页码 + 拿去
 * 页面上找的原文）。原文里按名字找不到（名字和页面上的写法对不上）就落到它第一条关系的
 * 出处页，拿名字去页面上闪。
 */
export function termJumpOf(
  term: Term,
  blocks: readonly DocBlock[],
  span: SectionSpan,
): { page: number; text: string } | null {
  const name = term.name.trim();
  if (span.startBlock !== null && span.endBlock !== null && name !== "") {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`(^|[^0-9a-z])${escaped}(?=$|[^0-9a-z])`, "i");
    for (let index = span.startBlock; index < span.endBlock; index += 1) {
      // 标题文字落上来的块是标题，不算出处；按目标坐标 / 页级落位的，那一块本来就是正文。
      if (index === span.titleBlock && span.located === "title") {
        continue;
      }
      const block = blocks[index]!;
      if (pattern.test(block.text)) {
        return { page: block.page, text: needleOf(block) };
      }
    }
  }
  return term.page > 0 && name !== "" ? { page: term.page, text: name } : null;
}
