import { describe, expect, it } from "vitest";
import { matchSegments, mockTranslate, type TranslationRecord } from "../mock";

describe("模拟译文（mockTranslate）", () => {
  it("长度按密度缩放：中位数密度 0.55 时大约是源文的一半多一点", () => {
    const source = "We propose a method for knowledge graph embedding ".repeat(4);
    const short = mockTranslate(source, 0.3);
    const mid = mockTranslate(source, 0.55);
    const long = mockTranslate(source, 0.8);
    expect([...short].length).toBeLessThan([...mid].length);
    expect([...mid].length).toBeLessThan([...long].length);
    expect([...mid].length).toBeGreaterThan(source.length * 0.4);
    expect([...mid].length).toBeLessThan(source.length * 0.7);
  });

  it("确定性：同一段源文 + 同一密度，两次生成逐字相同", () => {
    const source = "Experiments on FB15k-237 show consistent improvements.";
    expect(mockTranslate(source, 0.55)).toBe(mockTranslate(source, 0.55));
  });

  it("空段不生成", () => {
    expect(mockTranslate("   ", 0.55)).toBe("");
  });
});

describe("段落 ↔ 译缓存匹配（matchSegments）", () => {
  const segments: TranslationRecord[] = [
    { sourceText: "First paragraph.", translatedText: "第一段。", status: "done" },
    { sourceText: "Second paragraph with more words.", translatedText: "第二段。", status: "done" },
    { sourceText: "Failed one.", translatedText: "", status: "failed" },
  ];

  it("按原文整段匹配；没译完 / 失败的缓存段不算数", () => {
    const matched = matchSegments(
      ["First paragraph.", "Second paragraph with more words.", "Failed one."],
      segments,
    );
    expect(matched).toEqual(["第一段。", "第二段。", undefined]);
  });

  it("后端按句子重打包过的段：多个段落到同一段原文上，按顺序拼接", () => {
    const repacked: TranslationRecord[] = [
      { sourceText: "Long paragraph part one.", translatedText: "长段的前半，", status: "done" },
      { sourceText: "Long paragraph part two.", translatedText: "以及后半。" },
    ];
    const matched = matchSegments(["Long paragraph part one. Long paragraph part two."], repacked);
    expect(matched).toEqual(["长段的前半，以及后半。"]);
  });

  it("空白差异不影响匹配（换行 / 多空格）", () => {
    const matched = matchSegments(["First\n  paragraph."], segments);
    expect(matched[0]).toBe("第一段。");
  });
});
