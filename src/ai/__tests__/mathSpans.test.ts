import { describe, expect, it } from "vitest";
import { scanMath, type MathPart } from "../mathSpans";
import { renderMarkdown } from "../render";

/** 片段压成便于比对的形状：正文留原文，公式是 [定界符, TeX]。 */
const shape = (parts: MathPart[]) =>
  parts.map((part) =>
    part.type === "text"
      ? part.value
      : part.type === "sup"
        ? ["sup", part.value]
        : [part.display ? "$$" : "$", part.value],
  );

/** 把片段按记号拼回去（成对的公式还原成 `$…$` / `$$…$$`）。 */
const join = (parts: MathPart[]) =>
  parts
    .map((part) =>
      part.type === "text" || part.type === "sup"
        ? part.value
        : part.display
          ? `$$${part.value}$$`
          : `$${part.value}$`,
    )
    .join("");

describe("scanMath：正文与公式切分", () => {
  it("行内公式与正文交替切开，拼回去与原文逐字相同", () => {
    const text = "其中$\\alpha$是学习率，取 $x_i$。";
    const parts = scanMath(text);
    expect(shape(parts)).toEqual(["其中", ["$", "\\alpha"], "是学习率，取 ", ["$", "x_i"], "。"]);
    expect(join(parts)).toBe(text);
  });

  it("`$$…$$` 是独立公式：前后各占一行时连同后面的换行一起吃掉", () => {
    expect(shape(scanMath("$$\n\\frac{1}{2}\n$$\n后面"))).toEqual([["$$", "\\frac{1}{2}"], "后面"]);
  });

  it("金额与孤立的美元符号留在正文里；数字后面紧跟运算的仍是公式", () => {
    expect(shape(scanMath("花了 $20 和 $1,000，合计 $3.5元"))).toEqual([
      "花了 $20 和 $1,000，合计 $3.5元",
    ]);
    expect(shape(scanMath("$5 or more"))).toEqual(["$5 or more"]);
    expect(shape(scanMath("不等式 $2 + x$ 成立，$1 \\le n$ 也是"))).toEqual([
      "不等式 ",
      ["$", "2 + x"],
      " 成立，",
      ["$", "1 \\le n"],
      " 也是",
    ]);
    // `$` 后面是空白或又是一个 `$`：不是公式起点。
    expect(shape(scanMath("a $ b $$ c"))).toEqual(["a $ b $$ c"]);
    // 金额后面紧跟别的字、后面才有一个真正收尾的 `$`：不能拿它当收尾，把中间的字划进公式。
    expect(shape(scanMath("价格$20，$x$ 是单价"))).toEqual(["价格$20，", ["$", "x"], " 是单价"]);
  });

  it("写在同一行里的 `$$…$$` 也是独立公式（前后还跟着字）", () => {
    expect(shape(scanMath("公式：$$a + b$$ 完。"))).toEqual(["公式：", ["$$", "a + b"], " 完。"]);
  });

  it("`\\(…\\)` 是行内公式，`\\[…\\]` 是独立公式", () => {
    expect(shape(scanMath("设 \\(x^2\\) 成立。"))).toEqual(["设 ", ["$", "x^2"], " 成立。"]);
    expect(shape(scanMath("所以\n\\[ y = 1 \\]"))).toEqual(["所以\n", ["$$", "y = 1"]]);
  });

  it("没收尾的半截公式：看着像 LaTeX 就按公式渲染到行尾；不像的留在正文", () => {
    // 模型漏了收尾的 `$`：到行尾为止都按公式排。
    expect(shape(scanMath("得到 $\\mathrm{diag}(Q^{(l)}"))).toEqual([
      "得到 ",
      ["$", "\\mathrm{diag}(Q^{(l)}"],
    ]);
    expect(shape(scanMath("$n$ 与 $m_i 之后\n下一行"))).toEqual([
      ["$", "n"],
      " 与 ",
      ["$", "m_i 之后"],
      "\n下一行",
    ]);
    // 没有反斜杠命令、没有上下标的：只是个美元符号。
    expect(shape(scanMath("价格 $x 元"))).toEqual(["价格 $x 元"]);
  });
});

describe("scanMath 与 Markdown 渲染用的是同一套公式规则", () => {
  /** Markdown 渲染认出的公式，压成与 `shape` 相同的形状。 */
  function renderedMath(text: string) {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown(text);
    return [...container.querySelectorAll<HTMLElement>(".math[data-tex]")].map((el) => [
      el.dataset.display === "1" ? "$$" : "$",
      el.dataset.tex ?? "",
    ]);
  }

  it("成得了公式的位置，两边认出的公式（TeX 与独立 / 行内）一一对应", () => {
    const samples = [
      "其中$\\alpha$是学习率，取 $x_i$。",
      "$$\n\\frac{1}{2}\n$$\n后面",
      "不等式 $2 + x$ 成立",
      "设 \\(x^2\\) 成立。",
      "所以\n\\[ y = 1 \\]",
      "两种写法 $a<b$ 与 \\(c>d\\) 并列",
    ];
    for (const text of samples) {
      const scanned = shape(scanMath(text)).filter((part) => typeof part !== "string");
      expect(scanned, text).toEqual(renderedMath(text));
    }
    // 成不了公式的 `$` 两边都不当公式。
    for (const text of ["花了 $20 和 $1,000，合计 $3.5元", "$5 or more"]) {
      expect(scanMath(text), text).toEqual([{ type: "text", value: text }]);
      expect(renderedMath(text), text).toEqual([]);
    }
  });

  it("两处不一样的地方（有意为之）：半截公式、同一行后面还跟着字的 `$$…$$`，Markdown 渲染不当公式", () => {
    expect(renderedMath("得到 $\\mathrm{diag}(Q^{(l)}")).toEqual([]);
    expect(renderedMath("公式：$$a + b$$ 完。")).toEqual([]);
  });
});
