/**
 * 文档内搜索的文本口径（三期 R4/T6）：把每页 pdf.js 的文字片段拼成可检索的一串字符，
 * 并记住每个字符在「页文本层」里的落点——与 reader/textMarks.ts 是同一个偏移口径
 * （文本层里全部文字节点按文档顺序拼接），命中才能画回文本层。
 *
 * 纯函数，不碰 DOM。有状态的那部分见 reader/useTextSearch.ts。
 */

/** pdf.js getTextContent() 里的一条文字片段（只用到这两个字段）。 */
export interface SearchItem {
  str?: string;
  hasEOL?: boolean;
}

/** 一页的可检索文本 + 落点表。 */
export interface SearchPage {
  /** 可检索的文本 */
  text: string;
  /** text 的第 i 个码元在页文本里的起、止偏移；行尾换行是零宽（起 = 止） */
  starts: number[];
  ends: number[];
}

/** 一处命中在页文本层里的范围。 */
export interface SearchHit {
  start: number;
  end: number;
}

/** pdf.js 常见的连字：检索文本里拆成普通字母（落点仍是原来那一个字符）。 */
const LIGATURES: Record<string, string> = {
  "\ufb00": "ff",
  "\ufb01": "fi",
  "\ufb02": "fl",
  "\ufb03": "ffi",
  "\ufb04": "ffl",
  "\ufb05": "st",
  "\ufb06": "st",
};

/**
 * 把一页的文字片段拼成可检索的文本。片段之间直接相接（pdf.js 已经按版面把该有的空格
 * 放进片段里了）；行尾的片段后面补一个换行——pdf.js 在那里放的是 <br>、不占文字，
 * 换行只是让「带空格的查询」能跨行命中。
 */
export function buildSearchPage(items: SearchItem[]): SearchPage {
  let text = "";
  let dom = 0;
  const starts: number[] = [];
  const ends: number[] = [];
  const push = (piece: string, from: number, to: number) => {
    for (let i = 0; i < piece.length; i += 1) {
      starts.push(from);
      ends.push(to);
    }
    text += piece;
  };
  for (const item of items) {
    for (const char of item.str ?? "") {
      const domEnd = dom + char.length;
      push(LIGATURES[char] ?? char, dom, domEnd);
      dom = domEnd;
    }
    if (item.hasEOL) {
      push("\n", dom, dom);
    }
  }
  return { text, starts, ends };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 查询 → 正则：大小写不敏感；查询里的一段空白对应文本里的一段空白
 * （一个空格能匹配多个空格、跨行的换行）。查询是空的（或只有空白）返回 null。
 */
export function queryPattern(query: string): RegExp | null {
  const words = query.trim().split(/\s+/);
  if (words.length === 0 || words[0] === "") {
    return null;
  }
  return new RegExp(words.map(escapeRegExp).join("\\s+"), "gi");
}

/** 在一页里找出全部命中（页文本层里的偏移）。 */
export function findInPage(page: SearchPage, pattern: RegExp): SearchHit[] {
  const hits: SearchHit[] = [];
  const matcher = new RegExp(pattern.source, pattern.flags);
  for (let match = matcher.exec(page.text); match; match = matcher.exec(page.text)) {
    const from = match.index;
    const to = match.index + match[0].length;
    hits.push({ start: page.starts[from] ?? from, end: page.ends[to - 1] ?? to });
    if (match[0].length === 0) {
      // 保险：空匹配会把 lastIndex 钉在原地。
      matcher.lastIndex += 1;
    }
  }
  return hits;
}
