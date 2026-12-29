import { describe, expect, it } from "vitest";
import { mapRange, mapSelectionAcrossBlocks } from "../translationAlign";

/** 期望值都按规则手推：句数相同逐句对应；锚点（引用号、原样保留的词、公式）精确对上；其余按非空白字符比例。 */
describe("mapRange：把选区从一边映到另一边", () => {
  it("句数相等：整句一对一映射", () => {
    // 译文「第一句。」+「第二句。」；原文两句各在 [0,15) 与 [16,32)。
    const source = "First sentence. Second sentence.";
    const translated = "第一句。第二句。";
    expect(mapRange(translated, source, 0, 4)).toEqual({ start: 0, end: 15 });
    expect(source.slice(0, 15)).toBe("First sentence.");
  });

  it("句数相等：半句落在对应那一句里面（不跨到别的句子）", () => {
    const half = mapRange("第一句。第二句。", "First sentence. Second sentence.", 4, 7);
    expect(half.start).toBeGreaterThanOrEqual(16);
    expect(half.end).toBeLessThanOrEqual(32);
    expect(half.end).toBeGreaterThan(half.start);
  });

  it("句数不等：两边原样保留的引用号当锚点，选它精确对到原文的引用号", () => {
    const source = "We evaluate (Wu et al., 2024). The results are strong.";
    const translated = "我们评估了 (Wu et al., 2024)，结果很好。";
    const citation = translated.indexOf("(Wu et al., 2024)");
    const sourceCitation = source.indexOf("(Wu et al., 2024)");
    expect(citation).toBe(6);
    expect(sourceCitation).toBe(12);
    expect(mapRange(translated, source, citation, citation + 16)).toEqual({ start: 12, end: 28 });
  });

  it("句数不等：引用号前后的选区各自落在原文引用号的前后", () => {
    const source = "We evaluate (Wu et al., 2024). The results are strong.";
    const translated = "我们评估了 (Wu et al., 2024)，结果很好。";
    const before = mapRange(translated, source, 0, 6);
    expect(before).toEqual({ start: 0, end: 11 });
    const after = mapRange(translated, source, 22, translated.length);
    expect(after.start).toBe(28);
    expect(after.end).toBe(source.length);
  });

  it("句数不等：拉丁词与连字符标识符原样保留时精确对到那个词", () => {
    const source = "We apply R-GCNs to two tasks.";
    const translated = "我们将 R-GCNs 应用于两项任务。";
    expect(mapRange(translated, source, 4, 10)).toEqual({ start: 9, end: 15 });
    // 选词后的中文：落在原文这个词后面（按比例，误差在一个分句之内）。
    const after = mapRange(translated, source, 11, translated.length);
    expect(after.start).toBeGreaterThanOrEqual(15);
    expect(after.end).toBe(source.length);
  });

  it("句数不等：公式按 `$…$` 记号当锚（不数 KaTeX 渲染出来的字）", () => {
    const source = "We use $x_i$. It improves.";
    const translated = "采用 $x_i$，效果提升。";
    expect(mapRange(translated, source, 3, 8)).toEqual({ start: 7, end: 12 });
  });

  it("没有共同锚点：按非空白字符比例；落点不压在空白上", () => {
    // 10 个汉字对 30 个字母（3 倍）：选第 2–4 个字 → 第 6–14 个字母 = "ccc ddd eee"。
    const source = "aaa bbb ccc ddd eee fff ggg hhh iii jjj";
    const translated = "甲乙丙丁戊己庚辛壬癸";
    expect(mapRange(translated, source, 2, 5)).toEqual({ start: 8, end: 19 });
    expect(source.slice(8, 19)).toBe("ccc ddd eee");
  });

  it("比例正好落在整字边界上时不差一个字（浮点误差：3/11 × 55 算出来是 14.999999999999998）", () => {
    // 两边都没有句读、没有共同锚点：纯按非空白字符比例，11 个字对 55 个字，一个字对五个。
    const short = "甲乙丙丁戊己庚辛壬癸子";
    const long = `${"一二三四五六七八九十".repeat(5)}一二三四五`;
    expect(short.length).toBe(11);
    expect(long.length).toBe(55);
    expect(mapRange(short, long, 0, 3)).toEqual({ start: 0, end: 15 });
    // 反向取同一条映射的原像，也按那个整数算：到第 3 个字为止，不多带一个。
    expect(mapRange(long, short, 0, 15)).toEqual({ start: 0, end: 3 });
    for (let from = 0; from < short.length; from += 1) {
      for (let to = from + 1; to <= short.length; to += 1) {
        const mapped = mapRange(short, long, from, to);
        expect(mapRange(long, short, mapped.start, mapped.end), `[${from}, ${to})`).toEqual({
          start: from,
          end: to,
        });
      }
    }
  });

  it("引用号在译文里包在全角括号里（LLM 译文的常态）、年份带字母后缀：照样整条对上", () => {
    // owner 的 Evidential Graph Reasoning 第 1 页：译文里每条引用都是「（Lewis et al., 2020）」，
    // 原文是半角括号；2024a 这种带后缀的年份也是一条引用。
    const source =
      "RAG (Lewis et al., 2020) grounds predictions in documents, but retrieval is sensitive (Liu et al., 2024a). Alpha seven 99 eight.";
    const translated =
      "RAG（Lewis et al., 2020）将预测建立在文档之上，但检索对分段敏感（Liu et al., 2024a）。阿尔法 99 八。";
    const from = translated.indexOf("将预测建立在");
    const to = translated.indexOf("（Liu");
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    // 两条引用之间的那一截：原文上也正好是两条引用之间的那一截。
    expect(mapRange(translated, source, from, to)).toEqual({
      start: source.indexOf("grounds"),
      end: source.indexOf(" (Liu"),
    });
    // 反过来（原文上的底色 → 译文上的淡染）落回同一截。
    expect(
      mapRange(source, translated, source.indexOf("grounds"), source.indexOf(" (Liu")),
    ).toEqual({ start: from, end: to });
    // 括号收回去了，后面的句点照常是句末：下一句里锚点 99 之前的那一截从这一句的句首起。
    expect(
      mapRange(translated, source, translated.indexOf("阿尔法"), translated.indexOf("99")),
    ).toEqual({ start: source.indexOf("Alpha"), end: source.indexOf(" 99") });
  });

  it("反向使用同一映射：原文选区映回译文", () => {
    expect(mapRange("First sentence. Second sentence.", "第一句。第二句。", 16, 32)).toEqual({
      start: 4,
      end: 8,
    });
  });

  it("来回一趟：译文选区映到原文再映回来，落回原来的选区（比例映射，逐个枚举）", () => {
    const source = "aaa bbb ccc ddd eee fff ggg hhh iii jjj";
    const translated = "甲乙丙丁戊己庚辛壬癸";
    for (let from = 0; from < translated.length; from += 1) {
      for (let to = from + 1; to <= translated.length; to += 1) {
        const mapped = mapRange(translated, source, from, to);
        expect(mapRange(source, translated, mapped.start, mapped.end), `[${from}, ${to})`).toEqual({
          start: from,
          end: to,
        });
      }
    }
  });

  it("来回一趟：带锚点的句对也落回原处；选区首尾的空白不算", () => {
    const source = "We apply R-GCNs to two tasks.";
    const translated = "我们将 R-GCNs 应用于两项任务。";
    for (const [from, to] of [
      [0, 3],
      [4, 10],
      [11, 18],
      [0, 18],
    ]) {
      const mapped = mapRange(translated, source, from, to);
      expect(mapped.start, `[${from}, ${to})`).toBeGreaterThanOrEqual(0);
      expect(mapped.end, `[${from}, ${to})`).toBeLessThanOrEqual(source.length);
      expect(mapRange(source, translated, mapped.start, mapped.end)).toEqual({
        start: from,
        end: to,
      });
    }
    // 选区尾巴上的空格（「我们将 」）：原文子范围不带它，映回来也不带。
    expect(mapRange(translated, source, 0, 4)).toEqual({ start: 0, end: 8 });
    expect(mapRange(source, translated, 0, 8)).toEqual({ start: 0, end: 3 });
  });
});

describe("mapSelectionAcrossBlocks：跨译文块分别映到各自的原文段", () => {
  it("首尾块取选区、夹在中间的块取全文；三个范围顺序不乱", () => {
    const blocks = [
      { sourceText: "abcdefghij", translatedText: "0123456789" },
      { sourceText: "klmnopqrst", translatedText: "abcdefghij" },
      { sourceText: "uvwxyzABCD", translatedText: "klmnopqrst" },
    ];
    expect(mapSelectionAcrossBlocks(blocks, 0, 7, 2, 3)).toEqual([
      { blockIndex: 0, start: 7, end: 10 },
      { blockIndex: 1, start: 0, end: 10 },
      { blockIndex: 2, start: 0, end: 3 },
    ]);
  });

  it("同块只返回一个局部范围；空选区不产生标注", () => {
    const blocks = [{ sourceText: "abcdefghij", translatedText: "0123456789" }];
    expect(mapSelectionAcrossBlocks(blocks, 0, 2, 0, 5)).toEqual([
      { blockIndex: 0, start: 2, end: 5 },
    ]);
    expect(mapSelectionAcrossBlocks(blocks, 0, 4, 0, 4)).toEqual([]);
  });
});
