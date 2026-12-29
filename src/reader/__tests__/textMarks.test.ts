import { describe, expect, it } from "vitest";
import {
  clearMarks,
  lineTextOf,
  offsetOfPoint,
  offsetsIntoQuote,
  pageTextOf,
  placeAnchor,
  pointOfOffset,
  quoteRangeIntoPage,
  rangeOffsets,
  resolveMarkOffsets,
  textNodesOf,
  wrapRange,
} from "../textMarks";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** 一个 pdf.js 风格的文本层：三个片段，中间一个换行。 */
const HTML = "<span>We apply </span><span>R-GCNs</span><br><span> to two tasks.</span>";
const PAGE_TEXT = "We apply R-GCNs to two tasks.";

function layer(html: string = HTML): HTMLElement {
  const root = document.createElement("div");
  root.className = "textLayer";
  root.innerHTML = html;
  return root;
}

/** 文本层里第 index 个片段里的文字节点。 */
function textNode(root: HTMLElement, index: number): Text {
  return root.querySelectorAll("span")[index].firstChild as Text;
}

function rangeBetween(rootA: Node, a: number, rootB: Node, b: number): Range {
  const range = document.createRange();
  range.setStart(rootA, a);
  range.setEnd(rootB, b);
  return range;
}

describe("textMarks：页文本层的偏移口径", () => {
  it("页文本 = 文本层里全部文字节点拼接（换行符不算）", () => {
    const root = layer();
    expect(textNodesOf(root).map((node) => node.data)).toEqual([
      "We apply ",
      "R-GCNs",
      " to two tasks.",
    ]);
    expect(pageTextOf(root)).toBe(PAGE_TEXT);
  });

  it("文字节点里的点 → 页内偏移；元素容器上的点也数得出来；文本层外面返回 null", () => {
    const root = layer();
    expect(offsetOfPoint(root, textNode(root, 0), 0)).toBe(0);
    expect(offsetOfPoint(root, textNode(root, 1), 3)).toBe(12);
    expect(offsetOfPoint(root, textNode(root, 2), 4)).toBe(19);
    // 点落在 <br> 之前（根的第 2 个子节点前）：前面是「We apply R-GCNs」。
    expect(offsetOfPoint(root, root, 2)).toBe(15);
    expect(offsetOfPoint(root, textNode(root, 1).parentNode!, 1)).toBe(15);
    expect(offsetOfPoint(root, document.body, 0)).toBeNull();
  });

  it("页内偏移 → 点：接缝上算前一个文字节点的末尾；超出末尾返回 null", () => {
    const root = layer();
    const point = pointOfOffset(root, 13);
    expect(point?.node).toBe(textNode(root, 1));
    expect(point?.offset).toBe(4);
    const seam = pointOfOffset(root, 9);
    expect(seam?.node).toBe(textNode(root, 0));
    expect(seam?.offset).toBe(9);
    expect(pointOfOffset(root, PAGE_TEXT.length)?.offset).toBe(14);
    expect(pointOfOffset(root, PAGE_TEXT.length + 1)).toBeNull();
  });

  it("选区 → 页内偏移：空的、伸到文本层外面的都不算", () => {
    const root = layer();
    const forward = rangeOffsets(root, rangeBetween(textNode(root, 0), 3, textNode(root, 2), 7));
    expect(forward).toEqual({ start: 3, end: 22, text: "apply R-GCNs to two" });
    const collapsed = rangeOffsets(root, rangeBetween(textNode(root, 0), 3, textNode(root, 0), 3));
    expect(collapsed).toBeNull();
    expect(rangeOffsets(root, rangeBetween(document.body, 0, textNode(root, 2), 7))).toBeNull();
  });

  it("存下来的偏移对不上时拿引文兜底（原样 → 索引 → 忽略空白差异）", () => {
    expect(resolveMarkOffsets(PAGE_TEXT, 9, 15, "R-GCNs")).toEqual({
      start: 9,
      end: 15,
      text: "R-GCNs",
    });
    // 偏移漂了 2：按引文重新定位。
    expect(resolveMarkOffsets(PAGE_TEXT, 12, 18, "R-GCNs")?.start).toBe(9);
    // 引文里的空白与文本层里的不一样。
    const loose = resolveMarkOffsets("We apply\n  R-GCNs to two tasks.", 0, 0, "apply R-GCNs");
    expect(loose).toEqual({ start: 3, end: 17, text: "apply\n  R-GCNs" });
    // 找不到就不画。
    expect(resolveMarkOffsets(PAGE_TEXT, 0, 0, "DistMult")).toBeNull();
    // 没有引文：偏移合法就用偏移，越界不画。
    expect(resolveMarkOffsets(PAGE_TEXT, 4, 8, "")).toEqual({ start: 4, end: 8, text: "pply" });
    expect(resolveMarkOffsets(PAGE_TEXT, 4, 4, "")).toBeNull();
    expect(resolveMarkOffsets(PAGE_TEXT, 30, 40, "")).toBeNull();
    // 引文里的正则特殊字符按字面找。
    expect(resolveMarkOffsets("score (s, r, o) = 0.5", 0, 0, "(s, r, o)")?.start).toBe(6);
    // 引文首尾的空白也是选区的一部分：按原样对，不 trim（trim 了范围会缩短）。
    expect(resolveMarkOffsets(PAGE_TEXT, 0, 9, "We apply ")).toEqual({
      start: 0,
      end: 9,
      text: "We apply ",
    });
    // 同一句话在页里出现好几次：取离存下来的偏移最近的那一处。
    expect(resolveMarkOffsets("the cat saw the hat", 8, 11, "the")).toEqual({
      start: 12,
      end: 15,
      text: "the",
    });
    expect(resolveMarkOffsets("the cat saw the hat", 2, 5, "the")).toEqual({
      start: 0,
      end: 3,
      text: "the",
    });
  });

  it("R7/F3：拼行后的段落原文对上 pdf.js 片段的原样拼接（行尾没空格、断词连字符还在）", () => {
    // 文本层（片段原样拼接）：行尾没有空格的行和下一行是粘在一起的（owner 的 Grounding 论文第 2 页）。
    const page =
      "relationalenergies that deform.the observed evidence must make the same decision in both worlds." +
      "It cannot simultaneously retainevery true-but-unobserved trajectory and reject every false unsupported trajectory." +
      "stronger search cannot recover a distin-ction erased by the observation process.";
    // 段落原文（拼行：行间补空格、行尾断词连字符去掉）。
    const paragraph =
      "the observed evidence must make the same decision in both worlds. " +
      "It cannot simultaneously retain every true-but-unobserved trajectory and reject every false unsupported trajectory.";
    const resolved = resolveMarkOffsets(page, 0, 0, paragraph);
    const from = page.indexOf("the observed evidence");
    const to = page.indexOf("stronger search");
    expect(resolved).toEqual({ start: from, end: to, text: page.slice(from, to) });
    // 两处行尾都没有空格：页文本比段落原文正好少拼行时补的那两个空格。
    expect(page.slice(from, to).length).toBe(paragraph.length - 2);
    expect(page.slice(from, to)).toBe(
      paragraph.replace("worlds. It", "worlds.It").replace("retain every", "retainevery"),
    );
    // 落点是页文本的原偏移：再按「原样」对一次，第一步就命中。
    expect(resolveMarkOffsets(page, resolved!.start, resolved!.end, resolved!.text)).toEqual(
      resolved,
    );
    // 块里的连字符（true-but-unobserved）两边都有，照常对得上；行尾的断词连字符只在页文本里。
    expect(resolved!.text).toContain("retainevery true-but-unobserved");
    const hyphenated = resolveMarkOffsets(
      page,
      0,
      0,
      "stronger search cannot recover a distinction erased",
    );
    expect(hyphenated).toEqual({
      start: to,
      end: page.indexOf("distin-ction erased") + "distin-ction erased".length,
      text: "stronger search cannot recover a distin-ction erased",
    });
    // 引文首尾多出的空白不算在落点里。
    const gluedText = "retainevery true-but";
    const glued = page.indexOf(gluedText);
    expect(glued).toBeGreaterThan(0);
    expect(resolveMarkOffsets(page, 0, 0, " retain every true-but ")).toEqual({
      start: glued,
      end: glued + gluedText.length,
      text: gluedText,
    });
    // 同一段在页里出现两次：取离存下来的偏移最近的那一处。
    const twice = "retainevery onetrain and retainevery twotrain";
    const second = twice.lastIndexOf("retainevery");
    expect(second).toBeGreaterThan(0);
    expect(resolveMarkOffsets(twice, second, second, "retain every")?.start).toBe(second);
    expect(resolveMarkOffsets(twice, 0, 0, "retain every")?.start).toBe(0);
    expect(resolveMarkOffsets(twice, 10, 10, "retain every")?.start).toBe(0);
    // 骨架不到 4 个字的引文到处都能对上（"a t" 的骨架 "at" 就在 "at the table" 开头）：认对不上，不乱画。
    expect(resolveMarkOffsets("at the table", 0, 0, "a t")).toBeNull();
    expect(resolveMarkOffsets("x-ray at bedrock", 0, 0, "a -")).toBeNull();
    // 真的对不上（少了字）还是不画。
    expect(
      resolveMarkOffsets(page, 0, 0, "It cannot simultaneously retain every imaginary trajectory"),
    ).toBeNull();
  });

  it("P5B2/C2：段落原文里的一截与它在页文本里的范围按骨架互折（行尾没空格、断词连字符还在）", () => {
    // 同一段的两种样子：`paragraph` 是拼行后的段落原文（块原文），`page` 是文本层的原样拼接。
    const tail = "stronger search cannot recover a distin-ction erased by the observation process.";
    const page =
      "relationalenergies that deform.the observed evidence must make the same decision in both worlds." +
      "It cannot simultaneously retainevery true-but-unobserved trajectory and reject every false unsupported trajectory." +
      tail;
    const paragraph =
      "the observed evidence must make the same decision in both worlds. " +
      "It cannot simultaneously retain every true-but-unobserved trajectory and reject every false unsupported trajectory.";
    const at = resolveMarkOffsets(page, 0, 0, paragraph)!;

    // 段落原文 → 页文本：跨过行界（worlds. It ↔ worlds.It）与粘在一起的断行处（retain every ↔ retainevery）。
    const from = paragraph.indexOf("in both worlds.");
    const to = paragraph.indexOf("trajectory and");
    const expected = "in both worlds.It cannot simultaneously retainevery true-but-unobserved";
    expect(paragraph.slice(from, to)).toBe(
      "in both worlds. It cannot simultaneously retain every true-but-unobserved ",
    );
    const intoPage = quoteRangeIntoPage(page, at, paragraph, from, to);
    expect(intoPage).toEqual({
      start: page.indexOf(expected),
      end: page.indexOf(expected) + expected.length,
      text: expected,
    });

    // 页文本 → 段落原文：同一截折回去，首尾落回原处（末尾那个拼行补的空格不算字）。
    const expectedInQuote = paragraph.slice(from, to).trimEnd();
    expect(offsetsIntoQuote(page, at, paragraph, intoPage!.start, intoPage!.end)).toEqual({
      start: from,
      end: from + expectedInQuote.length,
      text: expectedInQuote,
    });

    // 端点落在空白上：挪到里面第一个算字的字；整截都是空白、或一个字都没盖到 → null。
    const atSpace = paragraph.indexOf(" both worlds");
    expect(quoteRangeIntoPage(page, at, paragraph, atSpace, atSpace + 1)).toBeNull();
    const spaced = quoteRangeIntoPage(
      page,
      at,
      paragraph,
      paragraph.indexOf(" worlds. "),
      paragraph.indexOf(" worlds. ") + " worlds. ".length,
    );
    expect(spaced?.text).toBe("worlds.");
    expect(spaced?.start).toBe(page.indexOf("worlds."));
    expect(offsetsIntoQuote(page, at, paragraph, at.start + 3, at.start + 3)).toBeNull();
    const pageSpace = page.indexOf(" both worlds");
    expect(offsetsIntoQuote(page, at, paragraph, pageSpace, pageSpace + 1)).toBeNull();

    // 行尾的断词连字符只在页文本里：一截停在断词前，落点不带连字符；从断词后起，落点从后半截起。
    const brokenQuote = "stronger search cannot recover a distinction";
    const broken = resolveMarkOffsets(page, 0, 0, brokenQuote)!;
    const beforeBreak = quoteRangeIntoPage(
      page,
      broken,
      brokenQuote,
      0,
      "stronger search cannot recover a distin".length,
    );
    expect(beforeBreak?.text).toBe("stronger search cannot recover a distin");
    expect(page.charAt(beforeBreak!.end)).toBe("-");
    const afterBreak = quoteRangeIntoPage(
      page,
      broken,
      brokenQuote,
      "stronger search cannot recover a distin".length,
      brokenQuote.length,
    );
    expect(afterBreak?.text).toBe("ction");

    // 骨架对不上（页文本里这一段与段落原文不是同一段字）→ 两边都 null。
    expect(quoteRangeIntoPage(page, at, `${paragraph}x`, from, to)).toBeNull();
    expect(offsetsIntoQuote(page, at, `${paragraph}x`, at.start, at.end)).toBeNull();

    // 来回一趟：段落原文里的每一段 12 字窗口映到页文本再折回来，算字的字一个不多一个不少。
    const skeleton = (text: string) => text.replace(/[\s\p{Pd}]/gu, "");
    for (let start = 0; start + 12 <= paragraph.length; start += 1) {
      const there = quoteRangeIntoPage(page, at, paragraph, start, start + 12)!;
      const back = offsetsIntoQuote(page, at, paragraph, there.start, there.end)!;
      expect(skeleton(back.text)).toBe(skeleton(paragraph.slice(start, start + 12)));
    }
  });

  it("页文本里的一段按版面断行的样子（跨过 <br> 补换行）：划选翻译靠它把行尾接回去", () => {
    // 真 Chromium 里 Range.toString() 不给 <br> 补换行，直接拿去翻译会把两行行尾 / 行首的词粘成一个。
    const root = layer(
      "<span>We apply optimiza-</span><br><span>tion to</span><br><span>two tasks.</span>",
    );
    expect(lineTextOf(root, 9, 25)).toBe("optimiza-\ntion to");
    expect(lineTextOf(root, 9, 36)).toBe("optimiza-\ntion to\ntwo tasks.");
    // 只跨到一半：选区开头 / 结尾落在行中间时不带换行。
    expect(lineTextOf(root, 0, 9)).toBe("We apply ");
    expect(lineTextOf(root, 18, 25)).toBe("tion to");
    // 和去掉换行的页文本能对上。
    expect(lineTextOf(root, 0, 36).replace(/\n/g, "")).toBe(pageTextOf(root));
  });
});

describe("textMarks：包裹与还原", () => {
  it("单节点里的一段：只包中间那段，包完偏移口径不变", () => {
    const root = layer();
    const wraps = wrapRange(root, 3, 8, "hl-yellow", { highlightId: "5" });
    expect(wraps).toHaveLength(1);
    expect(wraps[0].outerHTML).toBe(
      '<span class="hl-yellow" data-text-mark="wrap" data-highlight-id="5">apply</span>',
    );
    expect(root.querySelectorAll("span")[0].innerHTML).toBe(
      'We <span class="hl-yellow" data-text-mark="wrap" data-highlight-id="5">apply</span> ',
    );
    expect(pageTextOf(root)).toBe(PAGE_TEXT);
    // 包裹里的文字节点再取点：还是同一个偏移。
    expect(offsetOfPoint(root, wraps[0].firstChild as Text, 2)).toBe(5);
  });

  it("跨片段：每个文字节点里各包一段，按文档顺序返回；空范围什么都不包", () => {
    const root = layer();
    const wraps = wrapRange(root, 3, 19, "hl-green");
    expect(wraps.map((wrap) => wrap.textContent)).toEqual(["apply ", "R-GCNs", " to "]);
    expect(wraps.every((wrap) => wrap.getAttribute("data-text-mark") === "wrap")).toBe(true);
    expect(wrapRange(root, 5, 5, "hl-green")).toEqual([]);
    expect(wrapRange(root, 40, 60, "hl-green")).toEqual([]);
  });

  it("零宽锚点跟在选区末尾，不带文字", () => {
    const root = layer();
    const wraps = wrapRange(root, 3, 16, "note-hl", { noteId: "9" });
    const anchor = placeAnchor(wraps[wraps.length - 1], { noteId: "9" });
    expect(anchor.outerHTML).toBe(
      '<span class="note-flag-anchor" data-text-mark="anchor" data-note-id="9"></span>',
    );
    expect(anchor.previousSibling).toBe(wraps[wraps.length - 1]);
    expect(pageTextOf(root)).toBe(PAGE_TEXT);
  });

  it("clearMarks 还原成原来的文字节点（相邻的合并回去），重打多少次都不散", () => {
    const root = layer();
    const shape = () =>
      Array.from(root.querySelectorAll("span")).map(
        (span) => `${span.textContent}|${span.childNodes.length}`,
      );
    const before = shape();
    for (let round = 0; round < 5; round += 1) {
      const wraps = wrapRange(root, 3, 16, "note-hl", { noteId: "9" });
      placeAnchor(wraps[wraps.length - 1], { noteId: "9" });
      wrapRange(root, 0, 24, "hl-yellow");
      expect(pageTextOf(root)).toBe(PAGE_TEXT);
      clearMarks(root);
      expect(root.innerHTML).toBe(HTML);
      expect(shape()).toEqual(before);
    }
  });

  it("底色与备注叠在同一段文字上：两层包裹都能还原", () => {
    const root = layer();
    wrapRange(root, 0, 12, "hl-yellow", { highlightId: "1" });
    const noteWraps = wrapRange(root, 8, 19, "note-hl", { noteId: "2" });
    // 后打的标记包在先打的里面：两段备注都落在底色里。
    // 三个片段里各包一段（第二个片段里底色把它分成两段）。
    expect(noteWraps).toHaveLength(4);
    expect(
      Array.from(root.querySelectorAll(".hl-yellow .note-hl")).map((wrap) => wrap.textContent),
    ).toEqual([" ", "R-G"]);
    expect(root.querySelector(".note-hl .hl-yellow")).toBeNull();
    expect(pageTextOf(root)).toBe(PAGE_TEXT);
    clearMarks(root);
    expect(root.innerHTML).toBe(HTML);
  });
});

describe("textMarks：文本层里包裹元素的样式护栏", () => {
  /** 选择器的分量：(类 / 属性 / 伪类的个数, 元素名的个数)。:not(...) 按它括号里的算。 */
  function weight(selector: string): [number, number] {
    const inner = selector.replace(/:not\(([^)]*)\)/g, "$1");
    const classes = (inner.match(/\.[\w-]+|\[[^\]]+\]|:[\w-]+/g) ?? []).length;
    const types = (inner.match(/(^|[\s>+~])([a-z][\w-]*)/gi) ?? []).length;
    return [classes, types];
  }

  it("包裹元素留在行内、不带内边距（pdf.js 的规则把文本层里的 span 全设成绝对定位）", () => {
    // 真 pdf.js（v6.5）文本层上实测过：绝对定位会让被包住的文字脱离行、后面的字左移；
    // 左右各 1px 内边距会让文字挪 2px，选择区和纸面对不准。
    // vitest 里 `?raw` 引 CSS 拿到的是空串、import.meta.url 也不是 file:（按仓库根目录读文件）。
    const annotationsCss = readFileSync(resolve(process.cwd(), "src/annotations.css"), "utf8");
    const rule = /\.textLayer\s+\[data-text-mark\][^{}]*\{([^}]*)\}/.exec(annotationsCss);
    expect(rule, "annotations.css 里要有 .textLayer [data-text-mark] 规则").not.toBeNull();
    const body = rule?.[1] ?? "";
    expect(body).toMatch(/position:\s*static;/);
    expect(body).toMatch(/padding:\s*0;/);
  });

  it("包裹元素的字号跟着片段走、自己不缩放；在标记内容块里也压得过 pdf.js 的规则", () => {
    // pdf.js 的官方规则会给「标记内容块里的 span」重设字号（--font-height 归 0）和变换；
    // 我们的包裹元素也是 span，落在这种块里时第二条选择器要盖过它，否则被包住的字会缩没。
    const annotationsCss = readFileSync(resolve(process.cwd(), "src/annotations.css"), "utf8");
    const styleCss = readFileSync(resolve(process.cwd(), "src/style.css"), "utf8");
    const ours =
      /\.textLayer\s+\[data-text-mark\],\s*(\.textLayer\s+\.markedContent\s+\[data-text-mark\]:not\(\.markedContent\))\s*\{([^}]*)\}/.exec(
        annotationsCss,
      );
    expect(
      ours,
      "annotations.css 里要有带标记内容块选择器的 .textLayer [data-text-mark] 规则",
    ).not.toBeNull();
    const body = ours?.[2] ?? "";
    expect(body).toMatch(/font-size:\s*inherit;/);
    expect(body).toMatch(/transform:\s*none;/);

    const official =
      /\.textLayer\s*>\s*:not\(\.markedContent\),\s*(\.textLayer\s+\.markedContent\s+span:not\(\.markedContent\))\s*\{/.exec(
        styleCss,
      );
    expect(official, "style.css 里要有 pdf.js 的片段规则").not.toBeNull();
    const [oursClasses, oursTypes] = weight(ours?.[1] ?? "");
    const [officialClasses, officialTypes] = weight(official?.[1] ?? "");
    const beats =
      oursClasses !== officialClasses ? oursClasses > officialClasses : oursTypes > officialTypes;
    expect(
      beats,
      `我们的 (${oursClasses},${oursTypes}) 要压过官方的 (${officialClasses},${officialTypes})`,
    ).toBe(true);
  });

  it("搜索命中画在白纸上：固定用浅色主题的那一对颜色，不跟深色主题走", () => {
    // 纸面（PDF 页）在两套主题里都是白的；深色主题的 mark-bg / accent 是白色系，在白纸上看不见
    // （真 pdf.js 文本层上实测过）。所以文本层里的命中固定用浅色主题的值，要和 style.css 保持一致。
    const annotationsCss = readFileSync(resolve(process.cwd(), "src/annotations.css"), "utf8");
    const styleCss = readFileSync(resolve(process.cwd(), "src/style.css"), "utf8");
    const tokenIn = (css: string, name: string) => {
      const match = new RegExp(`${name}\\s*:\\s*([^;]+);`).exec(css);
      return match?.[1]?.trim();
    };
    const lightBlock = /\[data-theme="light"\]\s*\{([^}]*)\}/.exec(styleCss)?.[1] ?? "";
    const paperBlock = /\.textLayer\s*\{([^}]*)\}/.exec(annotationsCss)?.[1] ?? "";
    expect(tokenIn(paperBlock, "--paper-mark")).toBe(tokenIn(lightBlock, "--mark-bg"));
    expect(tokenIn(paperBlock, "--paper-accent")).toBe(tokenIn(lightBlock, "--accent"));
    expect(tokenIn(paperBlock, "--paper-accent-on")).toBe(tokenIn(lightBlock, "--accent-on"));
    // 命中规则引用的是纸面变量，不是跟着主题走的 mark-bg / accent
    expect(annotationsCss).toMatch(
      /\.textLayer mark\.search-hit\s*\{[^}]*background:\s*var\(--paper-mark\);/,
    );
    expect(annotationsCss).toMatch(
      /\.textLayer mark\.search-hit\.is-current\s*\{[^}]*background:\s*var\(--paper-accent\);[^}]*color:\s*var\(--paper-accent-on\);/,
    );
  });
});
