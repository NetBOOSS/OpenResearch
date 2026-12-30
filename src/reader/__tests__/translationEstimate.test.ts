import { describe, expect, it } from "vitest";
import {
  countWords,
  estimateTranslationSeconds,
  estimateTranslationText,
} from "../translationEstimate";

describe("countWords：确认浮层报的词数（v0.4.6/#8）", () => {
  it("英文按词数，标点与公式记号不计", () => {
    expect(countWords("Attention is all you need.")).toBe(5);
    expect(countWords("a-b don't state-of-the-art")).toBe(3);
    expect(countWords("— “quoted,” (parenthetical)…")).toBe(2);
  });

  it("中文按字数，中英混排各算各的", () => {
    expect(countWords("基于图的检索增强生成")).toBe(10);
    expect(countWords("RAG 检索 3 篇文献")).toBe(7);
  });

  it("空串与纯符号是 0", () => {
    expect(countWords("")).toBe(0);
    expect(countWords(" \n\t $...$ ")).toBe(0);
  });
});

describe("预计耗时（v0.4.6/#8）", () => {
  it("按 220 词一段、每段 8 秒、并发折算，向上取整", () => {
    // 440 词 = 2 段 × 8 秒 ÷ 并发 2 = 8 秒。
    expect(estimateTranslationSeconds(440, 2)).toBe(8);
    // 221 词已经跨到 2 段；并发 1 时 16 秒。
    expect(estimateTranslationSeconds(221, 1)).toBe(16);
  });

  it("不到一分钟、整分钟、还没抽完全文三种文案", () => {
    expect(estimateTranslationText(440, 2)).toBe("预计不到 1 分钟");
    // 2640 词 = 12 段 × 8 秒 ÷ 2 = 48 秒？不：12×8=96/2=48 秒，仍不到 1 分钟。
    expect(estimateTranslationText(2640, 2)).toBe("预计不到 1 分钟");
    // 6600 词 = 30 段 × 8 秒 ÷ 2 = 120 秒 = 2 分钟。
    expect(estimateTranslationText(6600, 2)).toBe("预计约 2 分钟");
    expect(estimateTranslationText(0, 2)).toBe("预计耗时待全文加载后估算");
  });

  it("并发度不合法时按 1 算，不除以零", () => {
    expect(estimateTranslationSeconds(440, 0)).toBe(16);
    expect(estimateTranslationSeconds(440, -3)).toBe(16);
  });
});
