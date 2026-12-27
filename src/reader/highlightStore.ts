/**
 * 文字底色的跨组件状态（三期 R4/T5）：按文献缓存，增删改都先落到后端
 * （highlights 表），成功后才动本地缓存；失败的请求置 error，不动缓存。
 *
 * 底色与备注彻底解耦：同一段文字可以既有底色又有备注，删备注不动底色，反之亦然。
 * 选区偏移与文字锚备注同一口径（该页文本层的字符偏移），见 reader/textMarks.ts。
 */
import { reactive } from "vue";
import {
  type HighlightColor,
  type HighlightRecord,
  createHighlight,
  deleteHighlight,
  listHighlights,
  setHighlightColor,
} from "../api/highlights";

export const highlightStore = reactive({
  /** 按文献缓存的底色列表（后端已按页、选区顺序排好） */
  byPaper: {} as Record<number, HighlightRecord[]>,
  loading: {} as Record<number, boolean>,
  /** 最近一次操作的失败原因；空串 = 没有错误 */
  error: "",
});

/** 某篇文献的底色（没有加载过时是空数组）。 */
export function highlightsOf(paperId: number): HighlightRecord[] {
  return highlightStore.byPaper[paperId] ?? [];
}

/** 读取一篇文献的底色（覆盖本地缓存）。 */
export async function loadHighlights(paperId: number): Promise<void> {
  highlightStore.loading[paperId] = true;
  try {
    highlightStore.byPaper[paperId] = await listHighlights(paperId);
    highlightStore.error = "";
  } catch (error) {
    highlightStore.error = `读取底色失败：${error instanceof Error ? error.message : String(error)}`;
  } finally {
    highlightStore.loading[paperId] = false;
  }
}

/** 某一页上、与 [start, end) 有交集的底色。 */
export function highlightsOverlapping(
  paperId: number,
  page: number,
  start: number,
  end: number,
): HighlightRecord[] {
  return highlightsOf(paperId).filter(
    (mark) => mark.page === page && mark.textStart < end && start < mark.textEnd,
  );
}

/** 完全盖住 [start, end) 的那一条底色（没有返回 null）：给整段换色时改它，不重复建。 */
export function highlightCovering(
  paperId: number,
  page: number,
  start: number,
  end: number,
): HighlightRecord | null {
  return (
    highlightsOf(paperId).find(
      (mark) => mark.page === page && mark.textStart <= start && end <= mark.textEnd,
    ) ?? null
  );
}

function replaceHighlight(paperId: number, updated: HighlightRecord) {
  const marks = highlightStore.byPaper[paperId];
  const index = marks.findIndex((mark) => mark.id === updated.id);
  if (index >= 0) {
    marks.splice(index, 1, updated);
  }
}

/**
 * 给一段选区上底色。这段选区已经被一条底色完全盖住时只是给那条换色（不叠新的）。
 * 范围是空的返回 null。
 */
export async function addHighlight(
  paperId: number,
  page: number,
  start: number,
  end: number,
  color: HighlightColor,
  quote: string,
): Promise<HighlightRecord | null> {
  if (end <= start) {
    return null;
  }
  const covered = highlightCovering(paperId, page, start, end);
  try {
    let saved: HighlightRecord;
    if (covered) {
      saved = await setHighlightColor(covered.id, color);
      replaceHighlight(paperId, saved);
    } else {
      saved = await createHighlight(paperId, {
        page,
        color,
        textStart: start,
        textEnd: end,
        textQuote: quote,
      });
      const marks = highlightStore.byPaper[paperId] ?? [];
      // 后端按（页, 选区起点）排序：插到第一条更靠后的底色前面。
      const index = marks.findIndex(
        (mark) => mark.page > page || (mark.page === page && mark.textStart > start),
      );
      if (index < 0) {
        marks.push(saved);
      } else {
        marks.splice(index, 0, saved);
      }
      highlightStore.byPaper[paperId] = marks;
    }
    highlightStore.error = "";
    return saved;
  } catch (error) {
    highlightStore.error = `添加底色失败：${error instanceof Error ? error.message : String(error)}`;
    return null;
  }
}

/** 清掉一条底色；不存在的 id 静默忽略（后端也按删成处理）。 */
export async function removeHighlight(id: number): Promise<void> {
  const found = takeHighlight(id);
  if (!found) {
    return;
  }
  try {
    await deleteHighlight(id);
    highlightStore.byPaper[found.paperId].splice(found.index, 1);
    highlightStore.error = "";
  } catch (error) {
    highlightStore.error = `清除底色失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

function takeHighlight(id: number): { paperId: number; index: number } | null {
  for (const [paperId, marks] of Object.entries(highlightStore.byPaper)) {
    const index = marks.findIndex((mark) => mark.id === id);
    if (index >= 0) {
      return { paperId: Number(paperId), index };
    }
  }
  return null;
}
