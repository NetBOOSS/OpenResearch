/**
 * 公式记法的切分（三期 R3/T1）：把一段模型输出切成「正文」与「公式」交替的片段。
 *
 * 规则只有一份：这里放正则的源头，Markdown 渲染（src/ai/render.ts）拿去拼自己的分词器，
 * 排版保真视图（src/reader/translateLayout.ts）拿 [`scanMath`] 把缓存译文里的 `$…$` 切出来
 * 交给 KaTeX。两处对「什么算公式」的判断因此一致（成对了公式）；没收尾的半截公式只有
 * 这里认（见下）。规则参考 marked-katex-extension（MIT）与 KaTeX auto-render，针对中文语境
 * 放宽了「`$` 前后必须是空格」的限制：「其中$\alpha$是学习率」是中文回答里最常见的写法。
 */

/** 行内公式：`$` 或 `$$` 起头，内容不跨行、首尾不留空白，结尾的 `$` 后面不能是数字或 `$`。 */
export const INLINE_MATH_SOURCE = String.raw`(\${1,2})(?![\s$])((?:\\.|[^\\$\n])*?(?:\\.|[^\\$\n\s]))\1(?![\d$])`;

/**
 * 金额开头的判定：「$20」「$1,000」「$100元」「$5 or」不算公式起点。
 * 数字后面直接跟空白、中文/全角字符或收尾标点的是金额；
 * 空白后面紧跟运算符或反斜杠命令的仍是公式（如 `$1 \le n$`、`$2 + x$`）。
 */
export const AMOUNT_SOURCE = String.raw`\$\d+(?:[.,]\d+)*(?:[^ -~]|[.,;:!?)\]]|\s(?![-+\\=<>([{\\]))`;

/** 独立公式：`$$` 与 `$$` 之间可以跨行；前后可以各占一行，也可以写在同一行。 */
export const BLOCK_MATH_SOURCE = String.raw`\$\$[ \t]*\n?((?:\\[\s\S]|[^\\])+?)[ \t]*\n?\$\$(?:[ \t]*\n+|[ \t]*$)`;

/** LaTeX 圆括号定界符的行内公式：`\( ... \)`，内容不跨行（与 `$...$` 同一规则）。 */
export const PAREN_MATH_SOURCE = String.raw`\\\((?![\s$])((?:\\.|[^\\$\n])*?(?:\\.|[^\\$\n\s]))\\\)`;

/** LaTeX 方括号定界符的独立公式（`\[ ... \]`）：开头的 `\[` 单独占一行，内容可跨行，结尾 `\]` 在行尾或单独占一行。 */
export const BRACKET_MATH_BLOCK_SOURCE = String.raw`\\\[[ \t]*\n((?:\\[\s\S]|[^\\])+?)\n?[ \t]*\\\][ \t]*(?:\n+|$)`;

/** 同上，整条公式（含首尾定界符）写在一行里、行尾到行末只有空白的形状。 */
export const BRACKET_MATH_LINE_SOURCE = String.raw`\\\[[ \t]*((?:\\.|[^\\\n])+?)[ \t]*\\\](?:$|(?:[ \t]*\n)+[ \t]*$)`;

/**
 * 行尾没收尾的公式：`$\mathrm{diag}(Q^{(l)}`（模型漏了收尾的 `$`，或输出被截断在公式里）。
 * 看着像 LaTeX（有反斜杠命令或上下标）就按公式渲染到行尾，总比把源码摊在页面上强。
 * 只有排版保真视图这么处理（[`scanMath`]）；Markdown 渲染那边照旧把它当正文。
 */
const UNCLOSED_TAIL_SOURCE = String.raw`\$(?![\s$])((?:\\.|[^\\$\n])*)`;

/** 判断「像 LaTeX」：有反斜杠命令或上下标记号。 */
const LOOKS_LATEX = /[\\^_]/;

export type MathPart =
  | { type: "text"; value: string }
  | { type: "math"; value: string; display: boolean }
  /** 上标记号（脚注号、单位号）：排版保真视图按上标排，不并入正文（见 translateLayout.ts 的 blockViewOf）。 */
  | { type: "sup"; value: string };

/**
 * 把一段纯文本切成正文与公式交替的片段。拼回去与原文逐字相同。
 * 成不了公式的 `$` 留在正文里（金额、孤立的美元符号）。
 */
export function scanMath(text: string): MathPart[] {
  const parts: MathPart[] = [];
  let plain = "";
  let index = 0;
  const sticky = (source: string) => new RegExp(source, "y");
  const inline = sticky(INLINE_MATH_SOURCE);
  const amount = sticky(AMOUNT_SOURCE);
  const block = sticky(BLOCK_MATH_SOURCE);
  const paren = sticky(PAREN_MATH_SOURCE);
  const bracketBlock = sticky(BRACKET_MATH_BLOCK_SOURCE);
  const bracketLine = sticky(BRACKET_MATH_LINE_SOURCE);
  const tail = sticky(UNCLOSED_TAIL_SOURCE);
  const flush = () => {
    if (plain !== "") {
      parts.push({ type: "text", value: plain });
      plain = "";
    }
  };
  const pushMath = (value: string, display: boolean, length: number) => {
    flush();
    parts.push({ type: "math", value, display });
    index += length;
  };
  const execAt = (pattern: RegExp, at: number) => {
    pattern.lastIndex = at;
    return pattern.exec(text);
  };

  while (index < text.length) {
    const char = text[index] ?? "";
    if (char === "$") {
      if (text.startsWith("$$", index)) {
        const found = execAt(block, index);
        if (found) {
          pushMath((found[1] ?? "").trim(), true, found[0].length);
          continue;
        }
      }
      if (!execAt(amount, index)) {
        const found = execAt(inline, index);
        if (found) {
          pushMath(found[2] ?? "", found[1] === "$$", found[0].length);
          continue;
        }
        const lineEnd = text.indexOf("\n", index);
        const rest = text.slice(index, lineEnd === -1 ? undefined : lineEnd);
        tail.lastIndex = 0;
        const open = tail.exec(rest);
        if (open && LOOKS_LATEX.test(open[1] ?? "")) {
          pushMath(open[1] ?? "", false, rest.length);
          continue;
        }
      }
    } else if (char === "\\") {
      if (text.startsWith("\\(", index)) {
        const found = execAt(paren, index);
        if (found) {
          pushMath(found[1] ?? "", false, found[0].length);
          continue;
        }
      } else if (text.startsWith("\\[", index)) {
        const found = execAt(bracketBlock, index) ?? execAt(bracketLine, index);
        if (found) {
          pushMath((found[1] ?? "").trim(), true, found[0].length);
          continue;
        }
      }
    }
    plain += char;
    index += 1;
  }
  flush();
  return parts;
}
