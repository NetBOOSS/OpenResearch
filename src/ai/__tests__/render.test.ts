import { afterEach, describe, expect, it } from "vitest";
import { enhanceRendered, renderMarkdown } from "../render";

/** 把 HTML 挂到真实 DOM 里并展开（高亮/公式），返回容器（jsdom 环境）。 */
const mounted: HTMLElement[] = [];

function mount(html: string): HTMLElement {
  const container = document.createElement("div");
  container.innerHTML = html;
  document.body.appendChild(container);
  enhanceRendered(container);
  mounted.push(container);
  return container;
}

/** 渲染并展开，一步到位。 */
function render(text: string): HTMLElement {
  return mount(renderMarkdown(text));
}

afterEach(() => {
  for (const el of mounted.splice(0)) {
    el.remove();
  }
});

describe("renderMarkdown：Markdown 基础", () => {
  it("标题、列表、粗体、行内代码", () => {
    const html = renderMarkdown("# 标题\n\n- **重点** 与 `code`\n");
    expect(html).toContain("<h1>标题</h1>");
    expect(html).toContain("<strong>重点</strong>");
    expect(html).toContain("<li>");
    expect(html).toContain("<code>code</code>");
  });

  it("表格（GFM）", () => {
    const html = renderMarkdown("| a | b |\n| --- | --- |\n| 1 | 2 |\n");
    expect(html).toContain("<table>");
    expect(html).toContain("<td>1</td>");
  });

  it("单个换行按换行显示（模型常用单换行分行）", () => {
    expect(renderMarkdown("第一点\n第二点")).toBe("<p>第一点<br>第二点</p>\n");
  });

  it("未完结的 Markdown（流式中间态）不抛错", () => {
    expect(() => renderMarkdown("未闭合的 **粗体")).not.toThrow();
    expect(() => renderMarkdown("```python\nprint(")).not.toThrow();
    expect(() => render("$$\nE = mc^2")).not.toThrow();
    expect(renderMarkdown("$$\nE = mc^2")).not.toContain("undefined");
  });

  it("空字符串与纯文本原样通过", () => {
    expect(renderMarkdown("")).toBe("");
    expect(renderMarkdown("一句话")).toContain("一句话");
  });
});

describe("renderMarkdown：公式记法（$...$ / $$...$$）", () => {
  it("行内公式变成占位元素，TeX 源码放在属性里", () => {
    const html = renderMarkdown("注意力是 $QK^T/\\sqrt{d}$ 的缩放点积。");
    expect(html).toContain('class="math" data-tex="QK^T/\\sqrt{d}"');
    expect(html).not.toContain("$QK");
  });

  it("紧贴中文的行内公式也认（中文回答里最常见的写法）", () => {
    const html = renderMarkdown("其中$\\alpha$是学习率，$\\beta$ 是衰减系数。");
    expect(html.match(/class="math"/g)).toHaveLength(2);
    expect(html).toContain('data-tex="\\alpha"');
    expect(html).toContain('data-tex="\\beta"');
    expect(html).not.toContain("$");
  });

  it("独立公式：前后各占一行", () => {
    const container = render(
      "推导：\n\n$$\n\\mathrm{softmax}(x)_i = \\frac{e^{x_i}}{\\sum_j e^{x_j}}\n$$\n\n后文\n",
    );
    const placeholders = container.querySelectorAll<HTMLElement>(".math");
    expect(placeholders).toHaveLength(1);
    expect(placeholders[0]?.dataset.display).toBe("1");
    expect(placeholders[0]?.dataset.tex).toBe(
      "\\mathrm{softmax}(x)_i = \\frac{e^{x_i}}{\\sum_j e^{x_j}}",
    );
    expect(container.textContent).toContain("后文");
  });

  it("独立公式：同一行的 $$...$$", () => {
    const container = render("$$a^2 + b^2 = c^2$$\n\n后文\n");
    expect(container.querySelectorAll(".math[data-display]")).toHaveLength(1);
  });

  it("多行环境（aligned / 换行符 \\\\）整段进同一个公式", () => {
    const html = renderMarkdown("$$\n\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}\n$$\n");
    expect(html).toContain("\\\\");
    expect(html).toContain("\\end{aligned}");
    expect(html.match(/class="math"/g)).toHaveLength(1);
  });

  it("金额不当公式：$20、$1,000、$100元", () => {
    const html = renderMarkdown("价格是 $20，预算 $1,000 与 $1,500。");
    expect(html).not.toContain('class="math"');
    expect(html).toContain("$20");
    expect(html).toContain("$1,500");
    expect(renderMarkdown("花费 100 元与 $50 的对比")).not.toContain('class="math"');
  });

  it("同一句里既有金额又有公式时只认公式那一段", () => {
    const html = renderMarkdown("预算 $20 与 $x$ 两个量");
    expect(html.match(/class="math"/g)).toHaveLength(1);
    expect(html).toContain('data-tex="x"');
    expect(html).toContain("预算 $20 与");
  });

  it("金额紧跟在别的行内元素后面也不当公式", () => {
    // 「$100，而$x$」中间没有空格：金额的 $ 直接排在加粗后面，后面又真有一个公式。
    const html = renderMarkdown("**成本**$100，而$x$是变量");
    expect(html.match(/class="math"/g)).toHaveLength(1);
    expect(html).toContain('data-tex="x"');
    expect(html).toContain("<strong>成本</strong>$100，而");
  });

  it("以数字开头的公式仍然成立", () => {
    expect(renderMarkdown("当 $1 \\le n \\le N$ 时")).toContain('data-tex="1 \\le n \\le N"');
    expect(renderMarkdown("即 $2 \\times 3 = 6$")).toContain('data-tex="2 \\times 3 = 6"');
  });

  it("代码里的美元符号不当公式", () => {
    const html = renderMarkdown("`$HOME` 和 `$PATH`\n\n```\nexport A=$PATH\n$$\nx\n$$\n```\n");
    expect(html).not.toContain('class="math"');
    expect(html).toContain("export A=$PATH");
  });

  it("转义的 \\$ 就是普通美元符号", () => {
    const html = renderMarkdown("价格 \\$5 起");
    expect(html).not.toContain('class="math"');
    expect(html).toContain("$5");
  });

  it("TeX 源码里的引号、尖括号不破坏占位元素", () => {
    const container = render("$\\text{a<b}\\\"c'$");
    expect(container.querySelector<HTMLElement>(".math")?.dataset.tex).toBe("\\text{a<b}\\\"c'");
  });
});

describe("renderMarkdown：\\( \\) 与 \\[ \\] 定界符归一化（三期 R0/F2）", () => {
  it("行内 \\(\\alpha\\) 与 $...$ 归一化到同一个占位元素", () => {
    const html = renderMarkdown("其中 \\(\\alpha\\) 是学习率。");
    expect(html).toContain('class="math" data-tex="\\alpha"');
    expect(html).not.toContain("data-display");
    expect(html).not.toContain("\\alpha\\)");
  });

  it("块级 \\[...\\]（前后各占一行）成独立公式占位", () => {
    const container = render("推导：\n\n\\[\nE = mc^2\n\\]\n\n后文\n");
    const placeholders = container.querySelectorAll<HTMLElement>(".math");
    expect(placeholders).toHaveLength(1);
    expect(placeholders[0]?.dataset.display).toBe("1");
    expect(placeholders[0]?.dataset.tex).toBe("E = mc^2");
    expect(container.textContent).toContain("后文");
  });

  it("混合消息：$...$、$$...$$、\\(...\\)、\\[...\\] 四种写法各归其位", () => {
    const container = render(
      [
        "质能关系是 $E = mc^2$，质量项写作 \\(m_0 c^2\\)。",
        "",
        "$$",
        "\\int_0^1 x^2\\,dx = \\frac{1}{3}",
        "$$",
        "",
        "矩阵形式：",
        "",
        "\\[",
        "\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}",
        "\\]",
        "",
        "完。",
      ].join("\n"),
    );
    const placeholders = [...container.querySelectorAll<HTMLElement>(".math")];
    expect(placeholders).toHaveLength(4);
    // 行内两种写法都不带 display；块级两种写法都带。
    const inline = placeholders.filter((el) => el.dataset.display !== "1");
    const display = placeholders.filter((el) => el.dataset.display === "1");
    expect(inline.map((el) => el.dataset.tex)).toEqual(["E = mc^2", "m_0 c^2"]);
    expect(display.map((el) => el.dataset.tex)).toEqual([
      "\\int_0^1 x^2\\,dx = \\frac{1}{3}",
      "\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}",
    ]);
    expect(container.textContent).toContain("质能关系是");
    expect(container.textContent).toContain("完。");
  });

  it("不成对的定界符不当公式：只有 \\( 留着字面括号", () => {
    const html = renderMarkdown("开括号 \\( 没有闭括号；\\[ 也是。");
    expect(html).not.toContain('class="math"');
    expect(html).toContain("开括号 ( 没有闭括号；[ 也是。");
  });

  it("行内代码与代码块里的 \\( 与 \\[ 不当公式", () => {
    const html = renderMarkdown(
      '写法 `\\(x\\)` 与 `\\[y\\]`，代码块：\n\n```\nfn f() { let s = "\\("; }\n\\[not math\\]\n```\n',
    );
    expect(html).not.toContain('class="math"');
    expect(html).toContain("<code>\\(x\\)</code>");
    expect(html).toContain("\\[not math\\]");
  });

  it("KaTeX 展开后 \\(...\\) 行内公式与 \\[...\\] 独立公式都排版出来", () => {
    const container = render("行内 \\(\\frac{a}{b}\\) 与独立：\n\n\\[\n\\sum_i x_i\n\\]\n");
    expect(container.querySelectorAll(".katex")).toHaveLength(2);
    expect(container.querySelector(".katex-display")).not.toBeNull();
    expect(container.querySelector<HTMLElement>(".math")?.dataset.rendered).toBe("1");
  });
});

describe("enhanceRendered：公式展开", () => {
  it("行内公式展开成 KaTeX，占位属性保留、源码不再以文本出现", () => {
    const container = render("其中$\\alpha$是学习率。");
    const math = container.querySelector<HTMLElement>(".math");
    expect(math?.querySelector(".katex")).not.toBeNull();
    expect(math?.dataset.tex).toBe("\\alpha");
    expect(math?.dataset.rendered).toBe("1");
    // 可见的 HTML 部分是排版后的公式；TeX 源码只留在 MathML 的 annotation 里（读屏/复制用）。
    expect(math?.querySelector(".katex-html")?.textContent).not.toContain("\\alpha");
    expect(container.textContent).toContain("是学习率");
  });

  it("独立公式带 katex-display", () => {
    const container = render("$$\nE = mc^2\n$$\n");
    expect(container.querySelector(".katex-display")).not.toBeNull();
  });

  it("公式排版靠的行内样式完整保留（消毒在展开之前，不碰公式）", () => {
    const container = render("$\\frac{a}{b}$ 与 $x^2_3$");
    const styled = container.querySelectorAll(".katex [style]");
    expect(styled.length).toBeGreaterThan(0);
  });

  it("KaTeX 的 MathML 结构完整（读屏用；矩阵的 mtable 不能被拆掉）", () => {
    const container = render("$$\n\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}\n$$\n");
    const markup = container.querySelector(".katex-mathml");
    expect(markup?.querySelector("math")).not.toBeNull();
    expect(markup?.querySelector("mtable")).not.toBeNull();
  });

  it("公式里能引入外部地址的命令不放开：\\href、\\includegraphics 不产生链接和图片", () => {
    const container = render(
      "$\\href{javascript:alert(1)}{x}$ 与 $\\includegraphics[height=1em]{https://evil.example/a.png}$",
    );
    // 不产生链接和图片元素（也就不会发起任何请求）；源码本身只留在占位元素的属性里。
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });

  it("重复调用不重复展开", () => {
    const container = render("公式 $x^2$ 与 $y_1$。");
    const before = container.querySelectorAll(".katex").length;
    enhanceRendered(container);
    expect(container.querySelectorAll(".katex").length).toBe(before);
    expect(container.querySelectorAll(".math")).toHaveLength(2);
  });

  it("公式语法错误不炸，显示成错误态", () => {
    const container = render("残缺 $\\frac{$ 之后");
    expect(container.querySelector(".katex-error")).not.toBeNull();
    expect(container.textContent).toContain("之后");
  });
});

describe("enhanceRendered：代码高亮", () => {
  it("代码块高亮、保留语言标注、文字不丢", () => {
    const container = mount(renderMarkdown('```rust\nfn main() { println!("hi"); }\n```\n'));
    const block = container.querySelector("pre code");
    expect(block?.classList.contains("language-rust")).toBe(true);
    // 主题样式挂在 .hljs 上（highlight() 不会自己加）。
    expect(block?.classList.contains("hljs")).toBe(true);
    expect(block?.querySelector(".hljs-keyword, .hljs-title")).not.toBeNull();
    expect(block?.textContent).toContain('fn main() { println!("hi"); }');
  });

  it("未标注语言的代码块不做自动识别：保持原文，只加 hljs 类", () => {
    const container = mount(renderMarkdown("```\n共进行了 100 次实验（约 3.5 小时）。\n```\n"));
    const block = container.querySelector("pre code");
    expect(block?.classList.contains("hljs")).toBe(true);
    expect(block?.children.length).toBe(0);
    expect(block?.textContent).toContain("共进行了 100 次实验（约 3.5 小时）。");
  });

  it("标注了不认识的语言也不出错", () => {
    const container = mount(renderMarkdown("```notalang\nx = 1\n```\n"));
    expect(container.querySelector("pre code")?.textContent).toContain("x = 1");
  });

  it("行内代码不高亮也不改动", () => {
    const html = renderMarkdown("用 `conda install` 安装");
    expect(html).toContain("<code>conda install</code>");
  });
});

describe("renderMarkdown：消毒（模型夹带的原始 HTML 进不了页面）", () => {
  it("脚本整段移除，事件处理器属性移除", () => {
    const html = renderMarkdown(
      '<script>alert(1)</script>\n\n<p onclick="alert(1)">正文</p><img src=x onerror="alert(1)">',
    );
    expect(html.toLowerCase()).not.toContain("<script");
    expect(html.toLowerCase()).not.toContain("alert(1)");
    expect(html).toContain("正文");
  });

  it("链接保留 href，但 javascript: 协议被去掉", () => {
    const html = renderMarkdown("[正常](https://example.com) 与 [恶意](javascript:alert(1))");
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain(">恶意</a>");
    expect(html.toLowerCase()).not.toContain("javascript:");
  });

  it("样式注入被剥离：style 属性一律不保留", () => {
    const html = renderMarkdown(
      '<div style="background:url(javascript:alert(1))">x</div>\n\n<p style="position:fixed;inset:0">遮罩</p>',
    );
    expect(html.toLowerCase()).not.toContain("javascript:");
    expect(html.toLowerCase()).not.toContain("style=");
    expect(html).not.toContain("position:fixed");
  });

  it("白名单外的标签被拿掉，里面的文字保留", () => {
    const html = renderMarkdown("<div>块</div><section>节</section><video>视频</video>");
    expect(html).toContain("块");
    expect(html).toContain("节");
    expect(html).not.toContain("<div");
    expect(html).not.toContain("<section");
    expect(html).not.toContain("<video");
  });

  it("会向外发请求或抢输入的元素不进页面：图片、iframe、表单控件、SVG", () => {
    const html = renderMarkdown(
      '<img src="https://tracker.example/p.png">\n\n<iframe src="https://evil.example"></iframe>\n\n<form><input type="text"><button>登录</button></form>\n\n<svg onload="alert(1)"><circle r="1"></circle></svg>',
    );
    expect(html).not.toContain("tracker.example");
    expect(html).not.toContain("evil.example");
    for (const tag of ["<img", "<iframe", "<form", "<input", "<button", "<svg", "<circle"]) {
      expect(html.toLowerCase()).not.toContain(tag);
    }
    // 按钮上的文字没有交互意义，但也不该丢内容。
    expect(html).toContain("登录");
  });

  it("任意属性不进页面：id、aria-*、data-*（含 data-tauri-drag-region）", () => {
    const html = renderMarkdown(
      '<p id="app" data-tauri-drag-region="true" data-x="1" aria-label="x">文字</p>',
    );
    expect(html).toBe("<p>文字</p>");
  });

  it("无害的行内排版标签保留（下标/上标）", () => {
    const html = renderMarkdown("H<sub>2</sub>O 与 x<sup>2</sup>");
    expect(html).toContain("H<sub>2</sub>O 与 x<sup>2</sup>");
  });
});

describe("renderMarkdown：引用芯片（二期 E1）", () => {
  it("ref:12#p5 渲染成带数据属性的芯片；标题从缓存里来", async () => {
    const { paperTitles, titleVersion } = await import("../refs");
    paperTitles.value = new Map([[12, "Attention Is All You Need"]]);
    titleVersion.value += 1;

    const html = renderMarkdown("结论见 ref:12#p5。");
    expect(html).toContain('class="ref-chip"');
    expect(html).toContain('data-ref-paper="12"');
    expect(html).toContain('data-ref-page="5"');
    expect(html).toContain("第 5 页 · Attention Is All You Need");
  });

  it("没有页码的 ref:12 也成芯片；标题没缓存时显示「文献 N」", () => {
    const html = renderMarkdown("标题命中：ref:99。");
    expect(html).toContain('data-ref-paper="99"');
    expect(html).not.toContain("data-ref-page");
    expect(html).toContain("文献 99");
  });

  it("芯片要过消毒这一关：别的 data-* 属性仍然进不来", () => {
    const html = renderMarkdown('ref:1#p2 <a href="#" data-x="1" onclick="x()">坏</a>');
    expect(html).toContain('data-ref-paper="1"');
    expect(html).not.toContain("data-x");
    expect(html).not.toContain("onclick");
  });

  it("代码块里的 ref: 不是芯片", () => {
    const html = renderMarkdown("`ref:12#p5` 是标记的写法");
    expect(html).not.toContain("ref-chip");
    expect(html).toContain("ref:12#p5");
  });
});
