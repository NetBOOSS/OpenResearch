/**
 * 五期 UX2 取证在页面里跑的那几段读数（给 p5ux2Evidence.test.ts 与真窗口的 p5ux2Window.test.ts 共用）。
 * 每个函数都会被整段送进页面执行（Playwright 的 evaluate，或真窗口里经 devDrive 的 eval）：不引用
 * 模块里的其他东西，只带一个参数。
 */
// ── 读数 ────────────────────────────────────────────────────────────────────

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

export interface LandingReading {
  count: number;
  shown: boolean;
  tier: string;
  pageNumber: string | null;
  frame: Rect | null;
  framePadding: string | null;
  frameBorder: string | null;
  frameBorderColor: string | null;
  tints: Rect[];
  tintBlend: string | null;
  tintBg: string | null;
  tag: string;
  notice: string;
}

export type Sample = {
  t: number;
  shown: boolean;
  count: number;
  frames: number;
  mis: number | null;
};

/** 去空白、连字符、大小写之后的骨架（与 knowledgeLanding 同一种比法）。 */
export function skeleton(text: string): string {
  return text.toLowerCase().replace(/[\s\p{Pd}\u00ad]/gu, "");
}

export function misalignment(a: Rect, b: Rect): number {
  return Math.max(
    Math.abs(a.left - b.left),
    Math.abs(a.top - b.top),
    Math.abs(a.right - b.right),
    Math.abs(a.bottom - b.bottom),
  );
}

export function union(rects: Rect[]): Rect | null {
  if (rects.length === 0) return null;
  const left = Math.min(...rects.map((r) => r.left));
  const top = Math.min(...rects.map((r) => r.top));
  const right = Math.max(...rects.map((r) => r.right));
  const bottom = Math.max(...rects.map((r) => r.bottom));
  return { left, top, width: right - left, height: bottom - top, right, bottom };
}

/** 框要把底色框住：四边至少留出这么多的内边距（2px 线 + 3px 内边距，减去 1px 的取整）。 */
export function frameSlack(
  frame: Rect,
  inner: Rect,
): { left: number; top: number; right: number; bottom: number } {
  return {
    left: inner.left - frame.left,
    top: inner.top - frame.top,
    right: frame.right - inner.right,
    bottom: frame.bottom - inner.bottom,
  };
}

export const excerpt = (text: string, max = 70) => {
  const flat = text.replace(/\s+/gu, " ").trim();
  return [...flat].length > max ? `${[...flat].slice(0, max).join("")}…` : flat;
};

/** 页面上此刻的落点（整段送进页面执行，不引用模块里的东西）。 */
export function readLanding(): LandingReading {
  const layers = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="kg-landing"]'));
  const rect = (el: Element): Rect => {
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      right: r.right,
      bottom: r.bottom,
    };
  };
  const notice = document.querySelector('[data-testid="landing-notice"]')?.textContent ?? "";
  const layer = layers[0];
  if (!layer) {
    return {
      count: 0,
      shown: false,
      tier: "",
      pageNumber: null,
      frame: null,
      framePadding: null,
      frameBorder: null,
      frameBorderColor: null,
      tints: [],
      tintBlend: null,
      tintBg: null,
      tag: "",
      notice,
    };
  }
  const host = layer.closest<HTMLElement>(".pdf-page");
  const frame = layer.querySelector<HTMLElement>('[data-testid="kg-frame"]');
  const tints = Array.from(layer.querySelectorAll<HTMLElement>('[data-testid="kg-tint"]'));
  const frameStyle = frame ? getComputedStyle(frame) : null;
  const tintStyle = tints[0] ? getComputedStyle(tints[0]) : null;
  return {
    count: layers.length,
    shown: layer.classList.contains("is-shown"),
    tier: layer.dataset.tier ?? "",
    pageNumber: host?.dataset.pageNumber ?? null,
    frame: frame ? rect(frame) : null,
    framePadding: frameStyle?.paddingTop ?? null,
    frameBorder: frameStyle?.borderTopWidth ?? null,
    frameBorderColor: frameStyle?.borderTopColor ?? null,
    tints: tints.map(rect),
    tintBlend: tintStyle?.mixBlendMode ?? null,
    tintBg: tintStyle?.backgroundColor ?? null,
    tag: layer.querySelector('[data-testid="kg-frame-tag"]')?.textContent ?? "",
    notice,
  };
}

/** 命中范围此刻在文本层里的行矩形（与落点同一套找法）。整段送进页面执行，只带一个参数。 */
export function hitRectsInPage(args: { pageNumber: number; needle: string }): Rect[] | null {
  const { pageNumber, needle } = args;
  const mods = (
    window as unknown as {
      __mods: {
        landing: {
          findTextInLayer: (
            pageText: string,
            want: string,
          ) => { start: number; end: number } | null;
        };
        marks: {
          pageTextOf: (root: Node) => string;
          pointOfOffset: (root: Node, offset: number) => { node: Node; offset: number } | null;
        };
      };
    }
  ).__mods;
  const layer = document.querySelector<HTMLElement>(
    `.pdf-page[data-page-number="${pageNumber}"] .textLayer`,
  );
  if (!layer) return null;
  const hit = mods.landing.findTextInLayer(mods.marks.pageTextOf(layer), needle);
  if (!hit) return null;
  const start = mods.marks.pointOfOffset(layer, hit.start);
  const end = mods.marks.pointOfOffset(layer, hit.end);
  if (!start || !end) return null;
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return Array.from(range.getClientRects())
    .filter((r) => r.width > 0 && r.height > 0)
    .map((r) => ({
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      right: r.right,
      bottom: r.bottom,
    }));
}

/** 落在几个矩形里的文字（文本层里与矩形相交的文字节点拼起来）。 */
export function textUnderRects(args: { pageNumber: number; rects: Rect[] }): string {
  const { pageNumber, rects } = args;
  const layer = document.querySelector<HTMLElement>(
    `.pdf-page[data-page-number="${pageNumber}"] .textLayer`,
  );
  if (!layer) return "";
  const hits: string[] = [];
  const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const boxes = Array.from(range.getClientRects());
    if (
      boxes.some((box) =>
        rects.some(
          (r) =>
            box.left < r.right && box.right > r.left && box.top < r.bottom && box.bottom > r.top,
        ),
      )
    ) {
      hits.push(node.textContent);
    }
  }
  return hits.join("");
}

/**
 * 每一帧记一笔：落点亮没亮、整份文档有几层几个框、亮着的话底色与命中行矩形差多少。
 * 自包含（整段送进页面执行）：找命中行矩形的逻辑与 hitRectsInPage 一样，这里内联一份。
 */
export function installSampler(needle: string) {
  const mods = (
    window as unknown as {
      __mods: {
        landing: {
          findTextInLayer: (
            pageText: string,
            want: string,
          ) => { start: number; end: number } | null;
        };
        marks: {
          pageTextOf: (root: Node) => string;
          pointOfOffset: (root: Node, offset: number) => { node: Node; offset: number } | null;
        };
      };
    }
  ).__mods;
  const win = window as unknown as { __samples: Sample[]; __sampleOn: boolean };
  win.__samples = [];
  win.__sampleOn = true;
  const rectOf = (el: Element): Rect => {
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      right: r.right,
      bottom: r.bottom,
    };
  };
  const maxDiff = (a: Rect, b: Rect) =>
    Math.max(
      Math.abs(a.left - b.left),
      Math.abs(a.top - b.top),
      Math.abs(a.right - b.right),
      Math.abs(a.bottom - b.bottom),
    );
  const hitRectsNow = (pageNumber: number): Rect[] | null => {
    const layer = document.querySelector<HTMLElement>(
      `.pdf-page[data-page-number="${pageNumber}"] .textLayer`,
    );
    if (!layer) return null;
    const hit = mods.landing.findTextInLayer(mods.marks.pageTextOf(layer), needle);
    if (!hit) return null;
    const start = mods.marks.pointOfOffset(layer, hit.start);
    const end = mods.marks.pointOfOffset(layer, hit.end);
    if (!start || !end) return null;
    const range = document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    return Array.from(range.getClientRects())
      .filter((r) => r.width > 0 && r.height > 0)
      .map((r) => ({
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        right: r.right,
        bottom: r.bottom,
      }));
  };
  const tick = () => {
    if (!win.__sampleOn) return;
    const layers = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="kg-landing"]'));
    const layer = layers[0];
    const shown = layer?.classList.contains("is-shown") ?? false;
    let mis: number | null = null;
    if (shown && layer) {
      const pageNumber = Number(layer.closest<HTMLElement>(".pdf-page")?.dataset.pageNumber);
      const hit = hitRectsNow(pageNumber);
      const tints = Array.from(layer.querySelectorAll<HTMLElement>('[data-testid="kg-tint"]')).map(
        rectOf,
      );
      if (hit && hit.length > 0 && tints.length === hit.length) {
        mis = Math.max(...hit.map((h, at) => maxDiff(h, tints[at]!)));
      } else if (hit && hit.length > 0) {
        // 行数对不上：按外接框比（合并行的时候同行的几段并成了一个）。
        const a = hit.reduce<Rect | null>((acc, r) => (acc ? unionIn(acc, r) : r), null)!;
        const b = unionRectsIn(tints);
        mis = b ? maxDiff(a, b) : null;
      }
    }
    win.__samples.push({
      t: Math.round(performance.now()),
      shown,
      count: layers.length,
      frames: document.querySelectorAll('[data-testid="kg-frame"]').length,
      mis,
    });
    requestAnimationFrame(tick);
  };
  function unionIn(a: Rect, b: Rect): Rect {
    return {
      left: Math.min(a.left, b.left),
      top: Math.min(a.top, b.top),
      right: Math.max(a.right, b.right),
      bottom: Math.max(a.bottom, b.bottom),
      width: Math.max(a.right, b.right) - Math.min(a.left, b.left),
      height: Math.max(a.bottom, b.bottom) - Math.min(a.top, b.top),
    };
  }
  function unionRectsIn(rects: Rect[]): Rect | null {
    return rects.reduce<Rect | null>((acc, r) => (acc ? unionIn(acc, r) : r), null);
  }
  requestAnimationFrame(tick);
}

export function readSamples(): Sample[] {
  const win = window as unknown as { __samples: Sample[]; __sampleOn: boolean };
  win.__sampleOn = false;
  return win.__samples;
}

/** 从脉络页外直接发一次知识跳转（页锚点 / 未找到出处那两档要给页面上没有的字）。 */
export function jumpFromPage(args: { paperId: number; page: number; text: string }) {
  const store = (
    window as unknown as {
      __mods: { store: { requestKnowledgeJump: (p: number, n: number, t: string) => void } };
    }
  ).__mods.store;
  store.requestKnowledgeJump(args.paperId, args.page, args.text);
}

/** 把某一页的文本层从文档里摘掉（模拟这一页没画出文本层：段落兜底那一条路）。 */
export function removeTextLayer(pageNumber: number): boolean {
  const layer = document.querySelector<HTMLElement>(
    `.pdf-page[data-page-number="${pageNumber}"] .textLayer`,
  );
  if (!layer) return false;
  layer.remove();
  return true;
}

/** 灰度眯眼：整个页面去色。 */
export function setGrayscale(on: boolean) {
  document.documentElement.style.filter = on ? "grayscale(1)" : "";
}

// ── B 组的读数：字号 / 字重 / 行高 / 卡面 / 对比度 ────────────────────────────

export interface ContrastRow {
  what: string;
  selector: string;
  text: string;
  fontSize: string;
  fontWeight: string;
  lineHeight: string;
  fg: string;
  bg: string;
  ratio: number;
}

/**
 * 脉络栏里每一段有字的元素：字色、实际底色（一路把半透明的底叠起来）、对比度。装饰性的
 * 字符（项目符号「·」、箭头、折角）不算——它们没有信息。
 */
export function measureContrast(): {
  rows: ContrastRow[];
  palette: Record<string, string | number>;
} {
  const parse = (color: string): [number, number, number, number] | null => {
    const m = color.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const parts = m[1]!.split(",").map((p) => Number.parseFloat(p));
    return [parts[0]!, parts[1]!, parts[2]!, parts[3] ?? 1];
  };
  const over = (
    top: [number, number, number, number],
    bottom: [number, number, number],
  ): [number, number, number] => [
    top[0] * top[3] + bottom[0] * (1 - top[3]),
    top[1] * top[3] + bottom[1] * (1 - top[3]),
    top[2] * top[3] + bottom[2] * (1 - top[3]),
  ];
  const lum = (rgb: [number, number, number]) => {
    const lin = (c: number) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
  };
  const ratio = (a: [number, number, number], b: [number, number, number]) => {
    const la = lum(a);
    const lb = lum(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };
  const hex = (rgb: [number, number, number]) =>
    "#" + rgb.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("");
  const rootStyle = getComputedStyle(document.documentElement);
  const base = parse(rootStyle.getPropertyValue("--bg").trim()) ?? [255, 255, 255, 1];
  let baseRgb: [number, number, number] = [base[0], base[1], base[2]];
  const bgOf = (el: Element): [number, number, number] => {
    const chain: Element[] = [];
    for (let node: Element | null = el; node; node = node.parentElement) chain.unshift(node);
    let rgb = baseRgb;
    for (const node of chain) {
      const color = parse(getComputedStyle(node).backgroundColor);
      if (color && color[3] > 0) rgb = over(color, rgb);
    }
    return rgb;
  };
  const pane = document.querySelector<HTMLElement>('[data-testid="outline-pane"]');
  if (!pane) throw new Error("脉络栏不在");
  const paneBg = bgOf(pane);
  baseRgb = paneBg;
  const describe = (el: Element) => {
    const cls =
      typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean) : [];
    const id = el.getAttribute("data-testid");
    return `${el.tagName.toLowerCase()}${cls.length ? "." + cls.join(".") : ""}${id ? `[${id}]` : ""}`;
  };
  const rows: ContrastRow[] = [];
  const seen = new Set<Element>();
  for (const el of Array.from(pane.querySelectorAll<HTMLElement>("*"))) {
    const own = [...el.childNodes]
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent ?? "")
      .join("")
      .trim();
    if (own === "" || seen.has(el)) continue;
    // 只算元素自己直接写的字；装饰性的符号不算。
    if (/^[·›⌄→\s×…—-]+$/.test(own)) continue;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    const bg = bgOf(el);
    const fgRaw = parse(style.color) ?? [0, 0, 0, 1];
    const fg = over(fgRaw, bg);
    seen.add(el);
    rows.push({
      what: describe(el),
      selector: describe(el),
      text: own.slice(0, 40),
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      lineHeight: style.lineHeight,
      fg: hex(fg),
      bg: hex(bg),
      ratio: Math.round(ratio(fg, bg) * 100) / 100,
    });
  }
  const current = pane.querySelector<HTMLElement>(".op-item.is-current");
  const other = Array.from(pane.querySelectorAll<HTMLElement>(".op-item:not(.is-current)")).find(
    (el) => el.querySelector(".op-row") !== null,
  );
  const cardBg = current ? getComputedStyle(current).backgroundColor : null;
  const cardBorder = current ? getComputedStyle(current).borderTopColor : null;
  const cardLum = current ? lum(bgOf(current)) : null;
  const paneLum = lum(paneBg);
  return {
    rows,
    palette: {
      paneBg: hex(paneBg),
      cardBg: cardBg ?? "",
      cardBgResolved: current ? hex(bgOf(current)) : "",
      cardBorder: cardBorder ?? "",
      otherCardBg: other ? getComputedStyle(other).backgroundColor : "",
      otherCardBorder: other ? getComputedStyle(other).borderTopColor : "",
      cardVsPane:
        cardLum === null
          ? 0
          : Math.round(
              ((Math.max(cardLum, paneLum) + 0.05) / (Math.min(cardLum, paneLum) + 0.05)) * 100,
            ) / 100,
      theme: rootStyle.getPropertyValue("--bg").trim(),
    },
  };
}

/** B 组的排版读数：几处关键的字号 / 字重 / 行高 / 内边距 / 边框 / 强调条。 */
export function readTypography() {
  const pane = document.querySelector<HTMLElement>('[data-testid="outline-pane"]');
  if (!pane) throw new Error("脉络栏不在");
  const styleOf = (selector: string, pseudo?: string) => {
    const el = pane.querySelector<HTMLElement>(selector);
    if (!el) return null;
    const style = getComputedStyle(el, pseudo);
    return {
      selector,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      lineHeight: style.lineHeight,
      color: style.color,
      backgroundColor: style.backgroundColor,
      borderTop: `${style.borderTopWidth} ${style.borderTopStyle} ${style.borderTopColor}`,
      paddingTop: style.paddingTop,
      paddingLeft: style.paddingLeft,
      textAlign: style.textAlign,
      width: pseudo ? style.width : `${Math.round(el.getBoundingClientRect().width)}px`,
    };
  };
  const current = pane.querySelector<HTMLElement>(".op-item.is-current");
  const other = Array.from(pane.querySelectorAll<HTMLElement>(".op-item:not(.is-current)")).find(
    (el) => el.querySelector(".op-row") !== null,
  );
  return {
    currentCard: current
      ? {
          backgroundColor: getComputedStyle(current).backgroundColor,
          border: getComputedStyle(current).borderTop,
          radius: getComputedStyle(current).borderRadius,
          bar: (() => {
            const style = getComputedStyle(current, "::before");
            return { width: style.width, background: style.backgroundColor, left: style.left };
          })(),
        }
      : null,
    otherCard: other
      ? {
          backgroundColor: getComputedStyle(other).backgroundColor,
          border: getComputedStyle(other).borderTop,
        }
      : null,
    currentLabel: styleOf(".op-item.is-current .op-label"),
    otherLabel: styleOf(".op-item:not(.is-current) .op-label"),
    page: styleOf(".op-page"),
    groupTitle: styleOf(".op-block-title"),
    point: styleOf(".op-point"),
    pointPage: styleOf(".op-point-page"),
    term: styleOf(".op-term"),
    relationsToggle: styleOf(".op-relations-toggle"),
    relationRow: styleOf(".op-rel-row"),
    relationPredicate: styleOf(".op-rel-predicate"),
  };
}
