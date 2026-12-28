/**
 * 页面里的量尺（三期 R4 收尾轮 / 验收 3；由 T8 设置页实验室那套逻辑固化而来）。
 *
 * 在真浏览器里对整个应用量三类问题，合计必须是 0：
 *
 * 1. 横向溢出：页面本身出现了横向滚动；有字的盒子内容比盒子宽、又没有省略号（字被硬切，
 *    或者盖到旁边）；本来只该竖着滚的容器被内容撑出了横向滚动（聊天栏里的长网址之类）。
 * 2. 截断且无悬停提示：字被省略号截了，悬停却看不到全文（自己和往上的盒子都没挂包含
 *    这段字的 title）。
 * 3. 越界元素：盒子或字的一部分伸出了它的裁剪容器（overflow: hidden / clip）或窗口，
 *    被切掉了。整个儿在容器外面的不算（那是故意挪出去藏起来的）。
 *
 * 不量的：pdf.js 的文本选择层（位置由 PDF 字形框决定，不是界面排版）、canvas、
 * position: fixed 的盒子本身（以窗口为基准）、天生横向滚动的容器（代码块、表格、独立公式
 * ——能滚就是设计）。
 *
 * 这个函数会被整段送进页面执行，不要引用模块里的其他东西。
 */
export function measureOverflow(): OverflowReport {
  const TOL = 0.5;
  /** 天生就是横向滚动的容器。 */
  const LEGIT_SCROLL = "pre, table, [data-overflow-x]";
  const describe = (el: Element): string => {
    const id = el.getAttribute("data-testid");
    const cls =
      typeof el.className === "string"
        ? el.className.trim().split(/\s+/).filter(Boolean).join(".")
        : "";
    return `${el.tagName.toLowerCase()}${cls ? "." + cls : ""}${id ? `[${id}]` : ""}`;
  };
  const visible = (el: Element): boolean => {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    for (let node: Element | null = el; node instanceof Element; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden") return false;
    }
    return true;
  };
  const ownText = (el: Element): string =>
    [...el.childNodes]
      .filter((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim() !== "")
      .map((node) => node.textContent)
      .join("")
      .trim();

  const findings: Finding[] = [];
  const doc = document.documentElement;
  const clientWidth = doc.clientWidth;
  if (doc.scrollWidth > clientWidth + TOL) {
    findings.push({
      kind: "横向溢出",
      el: "html",
      detail: `页面横向可滚动：scrollWidth ${doc.scrollWidth} > clientWidth ${clientWidth}`,
    });
  }

  // 祖先的 overflow-x 只算一次。
  const overflowCache = new Map<Element, string>();
  const overflowX = (el: Element): string => {
    let value = overflowCache.get(el);
    if (value === undefined) {
      value = getComputedStyle(el).overflowX;
      overflowCache.set(el, value);
    }
    return value;
  };
  /**
   * 最近的裁剪容器：{ box, scroll }。scroll = 它是可滚动容器（内容伸出去算「能滚」）。
   * 一路到 body 都是可见的 → box 为 null（以窗口为界）。
   */
  const clipOf = (el: Element): { box: DOMRect | null; scroll: boolean; node: Element | null } => {
    for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
      const value = overflowX(node);
      if (value === "auto" || value === "scroll") {
        return { box: node.getBoundingClientRect(), scroll: true, node };
      }
      if (value === "hidden" || value === "clip") {
        return { box: node.getBoundingClientRect(), scroll: false, node };
      }
    }
    return { box: null, scroll: false, node: null };
  };
  /** 盒子有没有一部分伸到界外（整个儿在外面的不算）。 */
  const pokesOut = (rect: DOMRect, limit: DOMRect | null): boolean => {
    const left = Math.max(limit?.left ?? 0, 0);
    const right = Math.min(limit?.right ?? clientWidth, clientWidth);
    if (rect.right <= left || rect.left >= right) return false;
    return rect.right > right + TOL || rect.left < left - TOL;
  };
  const describeLimit = (limit: DOMRect | null): string =>
    limit
      ? `[${Math.round(Math.max(limit.left, 0))}, ${Math.round(Math.min(limit.right, clientWidth))}]`
      : `[0, ${clientWidth}]（窗口）`;
  /**
   * 悬停能不能看到全文：自己带 title，或者往上是带 title 的盒子（行、按钮上挂了全文）。
   * title 里得包含这段被截的字——挂的是别的提示不算。
   */
  const hoverShowsFullText = (el: Element, text: string): boolean => {
    for (let node: Element | null = el; node && node !== document.body; node = node.parentElement) {
      const title = node.getAttribute("title");
      if (title !== null) return title.includes(text);
    }
    return false;
  };
  /** 竖着滚的容器里最靠右的那个后代（诊断用）。 */
  const widestDescendant = (root: Element): string => {
    let best = "";
    let bestRight = -Infinity;
    for (const el of root.querySelectorAll("*")) {
      if (el.closest(".textLayer") || el.tagName === "CANVAS") continue;
      const right = el.getBoundingClientRect().right;
      if (right > bestRight) {
        bestRight = right;
        best = describe(el);
      }
    }
    return best;
  };

  for (const el of document.querySelectorAll<Element>("#app *")) {
    if (!visible(el)) continue;
    if (el.tagName === "CANVAS" || el.closest(".textLayer")) continue;
    const style = getComputedStyle(el);

    // 只该竖着滚的容器被撑出了横向滚动。
    if (
      (overflowX(el) === "auto" || overflowX(el) === "scroll") &&
      !el.matches(LEGIT_SCROLL) &&
      el.scrollWidth > el.clientWidth + TOL
    ) {
      findings.push({
        kind: "横向溢出",
        el: describe(el),
        detail: `容器被撑出横向滚动：scrollWidth ${el.scrollWidth} > clientWidth ${el.clientWidth}；最靠右的是 ${widestDescendant(el)}`,
      });
    }

    const text = ownText(el);
    // 排版保真译文里「原文一行」的块（R7/F8）：宽度放不下时按拍板走右缘截断（淡化 + ⋯
    // 「展开」角标），和省略号同一性质的「设计内截断」，不按硬切报。
    const designedTruncX = el.closest(".translate-block.truncated-x") !== null;
    if (text !== "" && !designedTruncX && el.scrollWidth > el.clientWidth + TOL) {
      const detail = `scrollWidth ${el.scrollWidth} > clientWidth ${el.clientWidth}：「${text.slice(0, 40)}」`;
      if (style.textOverflow !== "ellipsis") {
        findings.push({ kind: "横向溢出", el: describe(el), text, detail });
      } else if (!hoverShowsFullText(el, text)) {
        findings.push({ kind: "截断且无悬停提示", el: describe(el), text, detail });
      }
    }

    if (style.position === "fixed") continue;
    const clip = clipOf(el);
    // 碰上可滚动容器：内容伸出去这件事已经记在容器头上了，不逐个后代再报。
    if (clip.scroll) continue;
    const rect = el.getBoundingClientRect();
    if (pokesOut(rect, clip.box)) {
      findings.push({
        kind: "越界元素",
        el: describe(el),
        detail: `盒子 [${Math.round(rect.left)}, ${Math.round(rect.right)}] 伸出 ${describeLimit(clip.box)}`,
      });
    }
  }

  // 行内元素（链接之类）自己的 clientWidth 是 0，上面的量法看不到它们；字要按行框量。
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent?.trim() === "") continue;
    const parent = node.parentElement;
    if (!parent || !parent.closest("#app")) continue;
    if (parent.closest(".textLayer") || parent.closest(LEGIT_SCROLL)) continue;
    if (!visible(parent)) continue;
    const style = getComputedStyle(parent);
    if (style.position === "fixed") continue;
    // 字被自己所在的盒子截着（省略号那一套）：归上面「有字的盒子」那一条管，这里不重复报。
    if (style.overflowX === "hidden" || style.overflowX === "clip") continue;
    const clip = clipOf(parent);
    if (clip.scroll) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      if (rect.width > 0 && pokesOut(rect, clip.box)) {
        findings.push({
          kind: "越界元素",
          el: describe(parent),
          text: (node.textContent ?? "").trim().slice(0, 40),
          detail: `字 [${Math.round(rect.left)}, ${Math.round(rect.right)}] 伸出 ${describeLimit(clip.box)}`,
        });
        break;
      }
    }
  }

  const theme = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
  const counts: Record<FindingKind, number> = { 横向溢出: 0, 截断且无悬停提示: 0, 越界元素: 0 };
  for (const finding of findings) counts[finding.kind] += 1;
  return {
    viewport: { w: window.innerWidth, h: window.innerHeight },
    theme,
    pageScrollWidth: doc.scrollWidth,
    clientWidth,
    counts,
    findings,
  };
}

export type FindingKind = "横向溢出" | "截断且无悬停提示" | "越界元素";

export interface Finding {
  kind: FindingKind;
  /** 盒子的描述：标签.类名[data-testid] */
  el: string;
  /** 被截的字（前 40 个字符） */
  text?: string;
  detail: string;
}

export interface OverflowReport {
  viewport: { w: number; h: number };
  theme: "dark" | "light";
  pageScrollWidth: number;
  clientWidth: number;
  counts: Record<FindingKind, number>;
  findings: Finding[];
}

/** 把读数写成一行行可读的文字（断言失败时打印）。 */
export function formatFindings(report: OverflowReport): string {
  if (report.findings.length === 0) return "（无）";
  return report.findings.map((f) => `- [${f.kind}] ${f.el}：${f.detail}`).join("\n");
}
