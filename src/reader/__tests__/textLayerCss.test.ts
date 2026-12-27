import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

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

/** 一条规则：完整选择器 → 声明（属性 → 值）。选择器列表里的每个选择器各算一条。 */
type Rules = Map<string, Map<string, string>>;

/** 按括号外的逗号拆选择器列表。 */
function splitSelectors(selector: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of selector) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts.map((part) => part.replace(/\s+/g, " ").trim());
}

/** 嵌套选择器还原成完整的：带 & 的替换，不带的当作后代。 */
function nest(parents: string[], nested: string): string[] {
  const children = splitSelectors(nested);
  if (parents.length === 0) {
    return children;
  }
  const out: string[] = [];
  for (const parent of parents) {
    for (const child of children) {
      out.push(child.includes("&") ? child.replace(/&/g, parent) : `${parent} ${child}`);
    }
  }
  return out;
}

type Parsed = {
  rules: Rules;
  /** 同一个块里写了两次的属性。 */
  repeated: { selectors: string[]; property: string }[];
};

/**
 * 把一段 CSS 拆成规则（认单层与嵌套）。只够读 pdf.js 这一段基础块和 style.css：
 * 注释、字符串跳过；@ 规则当普通块处理（这里用不到它里面的规则）。
 */
function parseRules(css: string): Parsed {
  const rules: Rules = new Map();
  const repeated: Parsed["repeated"] = [];
  const stack: { selectors: string[]; declarations: Map<string, string> }[] = [];
  let text = "";

  const flushDeclaration = () => {
    const frame = stack[stack.length - 1];
    const colon = text.indexOf(":");
    if (frame && colon > 0) {
      const property = text.slice(0, colon).trim();
      const value = text
        .slice(colon + 1)
        .replace(/\s+/g, " ")
        .trim();
      if (property && value) {
        if (frame.declarations.has(property)) {
          repeated.push({ selectors: frame.selectors, property });
        }
        frame.declarations.set(property, value);
      }
    }
    text = "";
  };
  const flushBlock = () => {
    const selectors = nest(
      stack.length > 0 ? stack[stack.length - 1].selectors : [],
      text.replace(/\s+/g, " ").trim(),
    );
    stack.push({ selectors, declarations: new Map() });
    text = "";
  };
  const closeBlock = () => {
    flushDeclaration();
    const frame = stack.pop();
    if (!frame) {
      return;
    }
    for (const selector of frame.selectors) {
      const declarations = rules.get(selector) ?? new Map<string, string>();
      for (const [property, value] of frame.declarations) {
        declarations.set(property, value);
      }
      rules.set(selector, declarations);
    }
  };

  for (let index = 0; index < css.length; index += 1) {
    const char = css[index];
    const next = css[index + 1];
    if (char === "/" && next === "*") {
      const end = css.indexOf("*/", index + 2);
      if (end < 0) {
        break;
      }
      // 停在结束的 "/" 上，循环再加一正好越过它（停在 "*" 上会漏一个 "/" 进选择器）
      index = end + 1;
      continue;
    }
    if (char === '"' || char === "'") {
      const end = css.indexOf(char, index + 1);
      text += css.slice(index, end < 0 ? css.length : end + 1);
      if (end < 0) {
        break;
      }
      index = end;
      continue;
    }
    if (char === "{") {
      flushBlock();
    } else if (char === "}") {
      closeBlock();
    } else if (char === ";") {
      flushDeclaration();
    } else {
      text += char;
    }
  }
  return { rules, repeated };
}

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

const app = parseRules(readFileSync(APP, "utf8"));
const officialRules = parseRules(officialTextLayerBlock()).rules;

/**
 * 官方规则 → 抄本里对应的规则，一对一（选择器列表里的每个选择器各算一条）。
 * 编辑层（.highlight、.highlighting、.endOfContent、选区色）本软件不用，不抄。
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

  it("抄本里同一条规则不重复写同一个属性（后写的会盖住官方的值）", () => {
    const selectors = new Set<string>(COPIED.map(([, appSelector]) => appSelector));
    expect(
      app.repeated
        .filter((entry) => entry.selectors.some((selector) => selectors.has(selector)))
        .map((entry) => `${entry.selectors.join(", ")} → ${entry.property}`),
    ).toEqual([]);
  });
});
