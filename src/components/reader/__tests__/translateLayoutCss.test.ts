import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseCssFile, parseRules } from "../../../testUtils/cssRules";

/**
 * 译文相关的几条防溢出规则（三期 R4 收尾轮 / 验收 3）。
 *
 * 这些问题都是真浏览器里的排版问题，平时由 src/__tests__/overflow/overflow.test.ts 盯着
 * （关键视图 × 两主题量溢出）。那组用例要本机有 Chrome 才跑，所以这里再用 jsdom 把规则本身
 * 钉一道：规则被改掉，哪怕没浏览器也会红。
 */

/** 单文件组件里全部 <style> 块的规则。 */
function stylesOf(file: string): Map<string, Map<string, string>> {
  const source = readFileSync(resolve(process.cwd(), file), "utf8");
  const blocks = [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((match) => match[1]);
  if (blocks.length === 0) throw new Error(`${file} 里没有 <style> 块`);
  return parseRules(blocks.join("\n")).rules;
}

const READER = "src/components/reader/PdfReader.vue";
const LAYER = "src/components/reader/TranslatedPageLayer.vue";

describe("译文进度条：轨道必须是定位盒子", () => {
  it("全局 .progress-fill 是绝对定位（下面两条的前提）", () => {
    const fill = parseCssFile(resolve(process.cwd(), "src/style.css")).rules.get(".progress-fill");
    expect(fill?.get("position")).toBe("absolute");
  });

  it("排版保真译文条里的进度条轨道 position: relative", () => {
    // 轨道不定位的话，填充条会相对整个阅读器铺开，把工具栏和译文条自己都盖住
    // （T1 随原型样式引入全局规则时带进来的回归，收尾轮的溢出护栏抓到）。
    const track = stylesOf(READER).get(".translate-inplace-bar .progress-bar");
    expect(track?.get("position")).toBe("relative");
  });
});

describe("译文排版的防溢出规则", () => {
  it("译文块在任意处断开长网址 / 长标识符", () => {
    expect(stylesOf(LAYER).get(".translate-block")?.get("overflow-wrap")).toBe("anywhere");
  });

  it("原文一行的块横排、右缘截断（R7/F8）：不折行，硬裁 + 省略号（不做渐隐）", () => {
    const styles = stylesOf(LAYER);
    // 一行的块译文也一行横排：宽度放不下时收到 0.5 倍下限后右缘截断（不折成高条）。
    expect(styles.get(".translate-block.single-line")?.get("white-space")).toBe("nowrap");
    expect(styles.get(".translate-block.single-line")?.get("text-overflow")).toBe("ellipsis");
    // 截断不做渐隐（v0.4.7 验收第 6 条）：译文块上没有渐变遮罩，文字全对比显示。
    const truncX = styles.get(".translate-block.truncated.truncated-x");
    expect(truncX?.get("mask-image")).toBeUndefined();
    expect(truncX?.get("-webkit-mask-image")).toBeUndefined();
    expect(truncX?.get("text-overflow")).toBe("ellipsis");
    // 截断的块「⋯」常驻（opacity 0.55），不靠渐隐暗示还有下文。
    expect(styles.get(".translate-block.truncated .translate-expand")?.get("opacity")).toBe("0.55");
  });

  it("译文文字可选可复制（R5-B/B3）：块自己接住指针事件、放开文本选择", () => {
    // 层根是 pointer-events: none（遮白、公式区不挡）；块不开 pointer-events 的话，
    // 指针穿到下面没有文本层的画布上，译文一个字都选不中。
    const block = stylesOf(LAYER).get(".translate-block");
    expect(block?.get("pointer-events")).toBe("auto");
    expect(block?.get("user-select")).toBe("text");
    expect(block?.get("-webkit-user-select")).toBe("text");
    expect(block?.get("cursor")).toBe("text");
  });

  it("文献列表里的目录标签自己截省略号（.cell-tags 是不换行的弹性容器）", () => {
    const tag = stylesOf("src/components/library/PaperLibrary.vue").get(".cell-tags .tag");
    expect(tag?.get("overflow")).toBe("hidden");
    expect(tag?.get("text-overflow")).toBe("ellipsis");
  });
});

describe("书签栏在并排译文时是浮层（P5B1/A3，owner 反馈 5）", () => {
  it(".outline-panel.is-floating 绝对定位、贴满阅读区左缘、不占两栏宽度、铺画布色", () => {
    const styles = stylesOf(READER);
    // 常驻的书签栏是 220px 的一栏：并排时留在文档流里会把译文栏挤没，以前干脆不渲染（按钮亮着、
    // 栏不出来）。浮层相对 .reader-body 定位。
    expect(styles.get(".reader-body")?.get("position")).toBe("relative");
    const floating = styles.get(".outline-panel.is-floating");
    expect(floating?.get("position")).toBe("absolute");
    expect(floating?.get("left")).toBe("0");
    expect(floating?.get("top")).toBe("0");
    expect(floating?.get("bottom")).toBe("0");
    expect(floating?.get("z-index")).toBe("5");
    expect(floating?.get("flex")).toBe("none");
    expect(floating?.get("background-color")).toBe("var(--bg)");
  });
});
