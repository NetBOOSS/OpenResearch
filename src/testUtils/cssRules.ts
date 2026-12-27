/**
 * 测试用的小 CSS 解析器（三期 R4/T6 起用，T8 抽成共用）：把一段 CSS 拆成「选择器 → 声明」，
 * 给「对着合同文件逐条核」的护栏用例读样式表。只在测试里用，不进应用包。
 */
import { readFileSync } from "node:fs";

/** 一条规则：完整选择器 → 声明（属性 → 值）。选择器列表里的每个选择器各算一条。 */
export type Rules = Map<string, Map<string, string>>;

/** 按括号外的逗号拆选择器列表。 */
export function splitSelectors(selector: string): string[] {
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
export function nest(parents: string[], nested: string): string[] {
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

export type Parsed = {
  rules: Rules;
  /** 同一个块里写了两次的属性。 */
  repeated: { selectors: string[]; property: string }[];
};

/**
 * 把一段 CSS 拆成规则（认单层与嵌套）。只够读 pdf.js 这一段基础块和 style.css：
 * 注释、字符串跳过；@ 规则当普通块处理（这里用不到它里面的规则）。
 */
export function parseRules(css: string): Parsed {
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
/** 读一个样式文件并解析成规则。 */
export function parseCssFile(path: string): Parsed {
  return parseRules(readFileSync(path, "utf8"));
}
