import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseCssFile, parseRules } from "../../testUtils/cssRules";

/**
 * pdf.js 的文本层靠官方样式算字号和横向缩放：片段里只写 left/top、--font-height（PDF 里的
 * 字高）和 --scale-x，font-size = 总缩放 × 字高、transform = scaleX(--scale-x) 都在官方
 * web/pdf_viewer.css 的 .textLayer 规则里。src/style.css 里是它的平铺抄本——抄漏了，文字层
 * 就不按纸面排版（三期 R4/T6 实验室实测：抄漏时 scale 1.5 的一行正文，文字层比纸面宽 7%）。
 * 这里对着官方文件核：官方基础块里的每条声明，抄本里都要有同名同值的。pdf.js 升级后官方
 * 改了规则，这里会红。
 */

const OFFICIAL = resolve(process.cwd(), "node_modules/pdfjs-dist/web/pdf_viewer.css");
const APP = resolve(process.cwd(), "src/style.css");

/** 官方文件里第一个顶层 .textLayer { … } 基础块（到配对的右花括号为止）。 */
function officialTextLayerBlock(): string {
  const css = readFileSync(OFFICIAL, "utf8");
  const start = css.indexOf("\n.textLayer {");
  if (start < 0) {
    throw new Error("官方 pdf_viewer.css 里找不到顶层 .textLayer {");
  }
  const body = css.indexOf("{", start);
  let depth = 0;
  for (let index = body; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1;
    if (css[index] === "}" && (depth -= 1) === 0) {
      return css.slice(start, index + 1);
    }
  }
  throw new Error("官方 .textLayer 基础块的右花括号找不到");
}

const app = parseCssFile(APP);
const officialRules = parseRules(officialTextLayerBlock()).rules;

/**
 * 官方规则 → 抄本里对应的规则，一对一（选择器列表里的每个选择器各算一条）。
 * 编辑层（.highlight、.highlighting、.endOfContent）本软件不用，不抄；选区色里只抄「换行符上不画
 * 底色」那一条（见下面的用例），其余（底色跟随系统强调色、文字保持透明）沿用浏览器默认的。
 */
const COPIED = [
  [".textLayer", ".textLayer"],
  [".textLayer :is(span, br)", ".textLayer :is(span, br)"],
  [".textLayer > :not(.markedContent)", ".textLayer > :not(.markedContent)"],
  [
    ".textLayer .markedContent span:not(.markedContent)",
    ".textLayer .markedContent span:not(.markedContent)",
  ],
  [".textLayer .markedContent", ".textLayer .markedContent"],
  ['.textLayer span[role="img"]', '.textLayer span[role="img"]'],
  [".textLayer br::selection", ".textLayer br::selection"],
  [".textLayer ::selection", ".textLayer ::selection"],
  [".textLayer.selectionRendering ::selection", ".textLayer.selectionRendering ::selection"],
  [".textLayer .endOfContent", ".textLayer .endOfContent"],
  [".textLayer.selecting .endOfContent", ".textLayer.selecting .endOfContent"],
] as const;

const SIZED = ".textLayer > :not(.markedContent)";

describe("pdf.js 文本层的官方样式：style.css 里的平铺抄本", () => {
  it.each(COPIED)("官方 %s 的每条声明抄本里都有、值一样", (officialSelector, appSelector) => {
    const official = officialRules.get(officialSelector);
    expect(official, `官方规则里找不到 ${officialSelector}`).toBeDefined();
    const copied = app.rules.get(appSelector);
    expect(copied, `style.css 里找不到 ${appSelector}`).toBeDefined();
    const missing = [...official!]
      // 本软件只跑 WebKit / Chromium，-moz- 的那条不抄
      .filter(([property]) => !property.startsWith("-moz-"))
      .filter(([property, value]) => copied!.get(property) !== value)
      .map(
        ([property, value]) =>
          `${property}: ${value}（抄本里是 ${copied!.get(property) ?? "没有"}）`,
      );
    expect(missing).toEqual([]);
  });

  it("字号和横向缩放的两条公式在抄本里（漏了文字层就不按纸面排版）", () => {
    const sized = app.rules.get(SIZED);
    expect(sized?.get("font-size")).toBe("calc(var(--text-scale-factor) * var(--font-height))");
    expect(sized?.get("transform")).toBe(
      "rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv))",
    );
    const root = app.rules.get(".textLayer");
    expect(root?.get("--text-scale-factor")).toBe(
      "calc(var(--total-scale-factor) * var(--min-font-size))",
    );
    expect(root?.get("--min-font-size-inv")).toBe("calc(1 / var(--min-font-size))");
  });

  it("换行符上的选区底色是透明的（漏了它，多行选区会在页面左缘多出几个小蓝块）", () => {
    // 文本层里的 <br> 和片段一样是绝对定位的，各自停在页面左上角起的一行行位置上；选区跨几行就
    // 会圈进几个 <br>。不压掉它们的选区底色，每圈进一个，页面左缘就多一个小蓝块——真鼠标拖选
    // 也会（三期 R4 收尾轮看并排截图时发现，官方 pdf.js 组件上有这一条、没有这个现象）。
    const copied = app.rules.get(".textLayer br::selection");
    expect(copied?.get("background")).toBe("transparent");
    expect(officialRules.get(".textLayer br::selection")?.get("background")).toBe("transparent");
  });

  it("抄本里同一条规则不重复写同一个属性（后写的会盖住官方的值）", () => {
    const selectors = new Set<string>(COPIED.map(([, appSelector]) => appSelector));
    expect(
      app.repeated
        .filter((entry) => entry.selectors.some((selector) => selectors.has(selector)))
        .map((entry) => `${entry.selectors.join(", ")} → ${entry.property}`),
    ).toEqual([]);
  });
});

// ---------- R5-B/B5：正文标记（底色 / 备注高亮 / 搜索命中）的盒子 ----------

describe("文本层里的标记盒子：行内块、不带内边距（R5-B/B5）", () => {
  const marks = parseCssFile(resolve(process.cwd(), "src/annotations.css")).rules;

  it("标记是行内块：底色按行盒画，不按字体的上下伸部（那会盖到邻行）", () => {
    const wrap = marks.get(".textLayer [data-text-mark]");
    expect(wrap?.get("display")).toBe("inline-block");
    expect(wrap?.get("padding")).toBe("0");
    expect(wrap?.get("position")).toBe("static");
  });
});

// ---------- R6-B/D2：选区右键菜单的层级 ----------

describe("选区右键菜单盖在所有阅读器浮层上面（R6-B/D2）", () => {
  const css = parseCssFile(resolve(process.cwd(), "src/annotations.css")).rules;
  /** 单文件组件 <style> 块里的规则（译文层与展开浮层的 z 在那里）。 */
  const stylesOf = (file: string) => {
    const source = readFileSync(resolve(process.cwd(), file), "utf8");
    const blocks = [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
    return parseRules(blocks.join("\n")).rules;
  };
  const layer = stylesOf("src/components/reader/TranslatedPageLayer.vue");

  it("菜单比译文层 / 展开浮层 / 划线翻译卡都高，色板又比菜单高一层", () => {
    const z = (rules: Map<string, Map<string, string>>, selector: string) =>
      Number(rules.get(selector)?.get("z-index"));
    const menu = z(css, ".ctx-menu");
    const palette = z(css, ".hl-pop");
    expect(menu).toBeGreaterThan(z(css, ".trans-card")); // 110：开着翻译卡时菜单曾被盖
    expect(menu).toBeGreaterThan(z(layer, ".translate-page-layer")); // 译文块 / 遮白层
    expect(menu).toBeGreaterThan(z(layer, ".translate-popover")); // 截断「展开」浮层
    expect(palette).toBeGreaterThan(menu); // 色板贴着菜单旁边弹，别被菜单盖住
  });

  it("菜单的 fixed 根自己带高 z-index（R6-B/D2 真因）", () => {
    // Chromium / WebKit 里 position: fixed 即使 z-index: auto 也自成一个层叠上下文：
    // 根不设 z 的话整个菜单跟着阅读器的 DOM 顺序走，会被排在后面的 AI 栏盖住
    // （真浏览器里实测过：菜单 z 900 全压在会话列表下面）。
    const source = readFileSync(
      resolve(process.cwd(), "src/components/reader/SelectionContextMenu.vue"),
      "utf8",
    );
    const root = parseRules(
      [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n"),
    ).rules.get(".ctx-root");
    expect(Number(root?.get("z-index"))).toBeGreaterThanOrEqual(800);
  });
});
