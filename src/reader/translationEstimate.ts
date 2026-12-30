/**
 * 整篇翻译确认浮层里的「页数 / 词数 / 预计耗时」（v0.4.6/#8）。
 *
 * 估算是量级，不是承诺：后端按 1500 字符切一段（英文一段约 220 词），一段请求连网络往返
 * 大约 8 秒；并发 N 段时总时长除以 N。本地模型慢、云端快，都只看这个数量级。
 */

/** 一段的英文词数上限（后端 `SEGMENT_BUDGET_CHARS` 是 1500 字符）。 */
const WORDS_PER_SEGMENT = 220;

/** 一段请求（含网络往返）大约多少秒。 */
const SECONDS_PER_SEGMENT = 8;

/** 词数：英文按词、中日韩按字（汉字一个算一个），公式与标点不计。 */
export function countWords(text: string): number {
  const cjk = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0;
  const latin = text
    .replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu, " ")
    .match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g)?.length;
  return cjk + (latin ?? 0);
}

/** 这一篇大概要译多少秒（向上取整）。 */
export function estimateTranslationSeconds(words: number, concurrency: number): number {
  const segments = Math.max(1, Math.ceil(words / WORDS_PER_SEGMENT));
  return Math.ceil((segments * SECONDS_PER_SEGMENT) / Math.max(1, concurrency));
}

/** 「预计约 N 分钟」那一句话；还没抽完全文时给个占位。 */
export function estimateTranslationText(words: number, concurrency: number): string {
  if (words <= 0) {
    return "预计耗时待全文加载后估算";
  }
  const seconds = estimateTranslationSeconds(words, concurrency);
  if (seconds < 60) {
    return "预计不到 1 分钟";
  }
  return `预计约 ${Math.max(1, Math.round(seconds / 60))} 分钟`;
}
