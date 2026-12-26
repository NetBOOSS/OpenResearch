/**
 * 模型输出的渲染（T6.6）：Markdown → 消毒 →（放进 DOM 后）代码高亮 + KaTeX 公式。
 *
 * 模型输出会变成 HTML 插进页面，而它的素材有一部分来自文献本身（不可信），
 * 所以顺序是关键：
 * 1. Markdown 只负责结构。公式在这一步只是一个「带 TeX 源码的占位元素」，不展开；
 * 2. DOMPurify 按标签/属性白名单消毒——模型夹带的原始 HTML 里，白名单之外的一律进不来；
 * 3. 高亮和公式在消毒之后、由可信库直接生成到 DOM 上。它们需要的行内样式、MathML、SVG
 *    从不经过白名单，白名单也就不必为它们开口子。
 *
 * 公式记法：行内 `$...$`（或 `\(...\)`），独立 `$$...$$`（或 `\[...\]`；成对写在一行，
 * 或前后各占一行）。四种定界符都归一化到同一种公式占位元素（三期 R0/F2：模型不一定
 * 按提示词用美元符号，`\(...\)`、`\[...\]` 也要能渲染）。
 */

import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import katex from "katex";
import { Marked, type Tokens, type TokenizerAndRendererExtension } from "marked";

import { paperTitleOf } from "./refs";

/**
 * 允许进页面的标签：Markdown 自己会生成的结构，加上少量无害的行内排版标签
 * （模型爱用 `<sub>`/`<sup>` 写下标上标）。公式占位元素用的 span 也在其中。
 */
const ALLOWED_TAGS = [
  "a",
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "blockquote",
  "pre",
  "code",
  "em",
  "strong",
  "del",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "hr",
  "br",
  "span",
  "sub",
  "sup",
  "b",
  "i",
  "u",
  "kbd",
];

/** 属性同样走白名单：没有 style / id / class 之外的任意属性，也没有任意的 data-*。 */
const ALLOWED_ATTR = [
  "href",
  "title",
  "class",
  "start",
  "align",
  "data-tex",
  "data-display",
  // 引用芯片（二期 E1）：点击时由 MarkdownContent 读这两个属性做应用内跳转。
  "data-ref-paper",
  "data-ref-page",
];

// ---------- 公式记法（$...$ / $$...$$）----------
// 规则参考 marked-katex-extension（MIT）与 KaTeX auto-render，针对中文语境放宽了
// 「$ 前后必须是空格」的限制：「其中$\alpha$是学习率」是中文回答里最常见的写法。

/** 行内公式：`$` 或 `$$` 起头，内容不跨行、首尾不留空白，结尾的 `$` 后面不能是数字或 `$`。 */
const INLINE_MATH = /^(\${1,2})(?![\s$])((?:\\.|[^\\$\n])*?(?:\\.|[^\\$\n\s]))\1(?![\d$])/;

/**
 * 金额开头的判定：「$20」「$1,000」「$100元」「$5 or」不算公式起点。
 * 数字后面直接跟空白、中文/全角字符或收尾标点的是金额；
 * 空白后面紧跟运算符或反斜杠命令的仍是公式（如 `$1 \le n$`、`$2 + x$`）。
 */
const AMOUNT = /^\$\d+(?:[.,]\d+)*(?:[^ -~]|[.,;:!?)\]]|\s(?![-+\\=<>([{\\]))/;

/** 独立公式：`$$` 与 `$$` 之间可以跨行；前后可以各占一行，也可以写在同一行。 */
const BLOCK_MATH = /^\$\$[ \t]*\n?((?:\\[\s\S]|[^\\])+?)[ \t]*\n?\$\$(?:[ \t]*\n+|[ \t]*$)/;

/** LaTeX 圆括号定界符的行内公式：`\( ... \)`，内容不跨行（与 `$...$` 同一规则）。 */
const PAREN_MATH = /^\\\((?![\s$])((?:\\.|[^\\$\n])*?(?:\\.|[^\\$\n\s]))\\\)/;

/**
 * LaTeX 方括号定界符的独立公式（`\[ ... \]`），只认两种「排版成立」的形状：
 * - 开头的 `\[` 单独占一行，内容可跨行，结尾 `\]` 在行尾或单独占一行；
 * - 整条公式（含首尾定界符）写在一行里，行尾到行末只有空白。
 * 中间的普通文字、行内代码里出现 `\[` 都不算——那里多半是转义的字面方括号。
 */
const BRACKET_MATH_BLOCK = /^\\\[[ \t]*\n((?:\\[\s\S]|[^\\])+?)\n?[ \t]*\\\][ \t]*(?:\n+|$)/;
const BRACKET_MATH_LINE = /^\\\[[ \t]*((?:\\.|[^\\\n])+?)[ \t]*\\\](?:$|(?:[ \t]*\n)+[ \t]*$)/;

interface MathToken extends Tokens.Generic {
  type: "inlineMath" | "blockMath";
  text: string;
  displayMode: boolean;
}

function escapeHtml(text: string): string {
  const entities: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };
  return text.replace(/[&<>"']/g, (ch) => entities[ch] ?? ch);
}

/** 公式占位元素：TeX 源码放在属性里，等消毒完成后再由 [enhanceRendered] 展开成公式。 */
function mathPlaceholder(tex: string, display: boolean): string {
  return `<span class="math" data-tex="${escapeHtml(tex)}"${
    display ? ' data-display="1"' : ""
  }></span>`;
}

/**
 * 从 `src` 里找下一个公式起点的下标；找不到返回 -1。
 * 只认「确实能匹配整条公式规则」的位置——成不了公式的 `$` 留给正文，不截断普通文本。
 */
function findInlineMath(src: string): number {
  for (let index = src.indexOf("$"); index !== -1; index = src.indexOf("$", index + 1)) {
    if (INLINE_MATH.test(src.slice(index))) {
      return index;
    }
  }
  return -1;
}

/** 从 `src` 里找下一个 `\( ` 起点且整条规则成立的位置；找不到返回 -1。 */
function findParenMath(src: string): number {
  for (let index = src.indexOf("\\("); index !== -1; index = src.indexOf("\\(", index + 1)) {
    if (PAREN_MATH.test(src.slice(index))) {
      return index;
    }
  }
  return -1;
}

/** 从 `src` 里找下一个 `\[` 起点且两种独立公式形状之一成立的位置；找不到返回 -1。 */
function findBracketMath(src: string): number {
  for (let index = src.indexOf("\\["); index !== -1; index = src.indexOf("\\[", index + 1)) {
    const rest = src.slice(index);
    if (BRACKET_MATH_BLOCK.test(rest) || BRACKET_MATH_LINE.test(rest)) {
      return index;
    }
  }
  return -1;
}

function mathExtension(): TokenizerAndRendererExtension[] {
  const render = (token: Tokens.Generic) => {
    const math = token as MathToken;
    return mathPlaceholder(math.text, math.displayMode);
  };
  const inline: TokenizerAndRendererExtension = {
    name: "inlineMath",
    level: "inline",
    start(src) {
      const index = findInlineMath(src);
      return index === -1 ? undefined : index;
    },
    tokenizer(src) {
      // 紧跟在加粗、行内代码这类元素后面的 `$` 会直接走到这里（不经过 start），
      // 所以金额判定要在入口处做：否则「**合计**$100，其中 $x$」会被并成一个公式。
      if (AMOUNT.test(src)) {
        return undefined;
      }
      const match = INLINE_MATH.exec(src);
      if (!match) {
        return undefined;
      }
      const token: MathToken = {
        type: "inlineMath",
        raw: match[0],
        text: match[2] ?? "",
        displayMode: match[1] === "$$",
      };
      return token;
    },
    renderer: render,
  };
  const block: TokenizerAndRendererExtension = {
    name: "blockMath",
    level: "block",
    start(src) {
      const index = src.indexOf("$$");
      return index === -1 ? undefined : index;
    },
    tokenizer(src) {
      const match = BLOCK_MATH.exec(src);
      if (!match) {
        return undefined;
      }
      const token: MathToken = {
        type: "blockMath",
        raw: match[0],
        text: (match[1] ?? "").trim(),
        displayMode: true,
      };
      return token;
    },
    renderer: render,
  };
  // \( ... \)（三期 R0/F2）：与 $...$ 同一条规则、同一个占位元素，只是定界符不同。
  const parenInline: TokenizerAndRendererExtension = {
    name: "parenMath",
    level: "inline",
    start(src) {
      const index = findParenMath(src);
      return index === -1 ? undefined : index;
    },
    tokenizer(src) {
      const match = PAREN_MATH.exec(src);
      if (!match) {
        return undefined;
      }
      const token: MathToken = {
        type: "inlineMath",
        raw: match[0],
        text: match[1] ?? "",
        displayMode: false,
      };
      return token;
    },
    renderer: render,
  };
  // \[ ... \]（三期 R0/F2）：与 $$...$$ 同一条规则，渲染成独立公式。
  // start 只在整条规则成立的位置报告下标：块级切分会把段落从这里断开，乱报会把
  // 行内代码、代码块一起卷进公式里（单测「行内代码与代码块里的 \( 与 \[ 不当公式」钉住）。
  const bracketBlock: TokenizerAndRendererExtension = {
    name: "bracketMath",
    level: "block",
    start(src) {
      const index = findBracketMath(src);
      return index === -1 ? undefined : index;
    },
    tokenizer(src) {
      const block = BRACKET_MATH_BLOCK.exec(src);
      const match = block ?? BRACKET_MATH_LINE.exec(src);
      if (!match) {
        return undefined;
      }
      const token: MathToken = {
        type: "blockMath",
        raw: match[0],
        text: (match[1] ?? "").trim(),
        displayMode: true,
      };
      return token;
    },
    renderer: render,
  };
  return [inline, parenInline, block, bracketBlock];
}

// ---------- 引用芯片（ref:12#p5，二期 E1）----------

/** 引用标记：`ref:12#p5`（页码）或 `ref:12`（标题命中，没有页）。 */
const REF_TOKEN = /^ref:(\d+)(#p(\d+))?/;

interface RefToken extends Tokens.Generic {
  type: "refChip";
  paperId: number;
  page: number | null;
}

function refExtension(): TokenizerAndRendererExtension {
  return {
    name: "refChip",
    level: "inline",
    start(src: string) {
      const index = src.search(/ref:\d/);
      return index === -1 ? undefined : index;
    },
    tokenizer(src: string) {
      const match = REF_TOKEN.exec(src);
      if (!match) {
        return undefined;
      }
      const token: RefToken = {
        type: "refChip",
        raw: match[0],
        paperId: Number(match[1]),
        page: match[3] ? Number(match[3]) : null,
      };
      return token;
    },
    renderer(token: Tokens.Generic) {
      const ref = token as RefToken;
      // 标题从引用缓存里来（refs.ts）：缓存更新会让依赖它的渲染重画。链接本身没有
      // 意义（点击由 MarkdownContent 拦下做应用内跳转），href 只给键盘焦点。
      const title = escapeHtml(paperTitleOf(ref.paperId));
      const label = ref.page === null ? title : `第 ${ref.page} 页 · ${title}`;
      return `<a href="#ref" class="ref-chip" data-ref-paper="${ref.paperId}"${
        ref.page === null ? "" : ` data-ref-page="${ref.page}"`
      } title="${label}（点击打开出处）">${label}</a>`;
    },
  };
}

// 独立实例：不改动全局 marked 配置。breaks：模型常用单个换行分行，按换行显示。
const markdown = new Marked({
  gfm: true,
  breaks: true,
  extensions: [...mathExtension(), refExtension()],
});

/**
 * 把模型输出的 Markdown 渲染成可安全插入的 HTML（已消毒；公式是占位元素，
 * 放进 DOM 后调用 [enhanceRendered] 展开）。流式期间反复调用也没问题：纯函数。
 */
export function renderMarkdown(text: string): string {
  const raw = markdown.parse(text, { async: false });
  return DOMPurify.sanitize(typeof raw === "string" ? raw : "", {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    // 任意 data-* / aria-* 属性都不要：只保留白名单里点名的那两个公式属性。
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
}

function highlightCode(root: HTMLElement) {
  for (const block of root.querySelectorAll("pre code")) {
    if (!(block instanceof HTMLElement) || block.classList.contains("hljs")) {
      continue;
    }
    // hljs 主题样式挂在 .hljs 上，highlight()/highlightAuto() 不会自己加这个类。
    block.classList.add("hljs");
    const source = block.textContent ?? "";
    const language = [...block.classList]
      .find((name) => name.startsWith("language-"))
      ?.slice("language-".length);
    try {
      if (language && hljs.getLanguage(language)) {
        block.innerHTML = hljs.highlight(source, { language, ignoreIllegals: true }).value;
      }
      // 没标语言、或不认识的语言：保持原文。不做自动识别——它很贵，还会把
      // 带数字的普通文字识别成 CSS 并给数字上色。
    } catch {
      // 高亮失败就保持原文。
    }
  }
}

function renderMath(root: HTMLElement) {
  for (const el of root.querySelectorAll<HTMLElement>(".math[data-tex]")) {
    if (el.dataset.rendered === "1") {
      continue;
    }
    const tex = el.dataset.tex ?? "";
    try {
      katex.render(tex, el, {
        displayMode: el.dataset.display === "1",
        throwOnError: false,
        // \href、\includegraphics、\htmlStyle 等会引入外部地址或原始样式，一律不放开。
        trust: false,
        strict: "ignore",
      });
    } catch {
      // KaTeX 自身出错（不是公式语法错）时退回显示源码。
      el.textContent = tex;
    }
    el.dataset.rendered = "1";
  }
}

/**
 * 把 [renderMarkdown] 的结果放进 DOM 之后调用：高亮代码块、展开公式。
 * 重复调用安全：已处理过的代码块与公式会跳过。
 */
export function enhanceRendered(root: HTMLElement) {
  highlightCode(root);
  renderMath(root);
}
