/**
 * P3S spike 的译文来源：确定性模拟翻译（可调密度，用来压字号自适应）与
 * 真实缓存 JSON（get_paper_translation 导出）的段落匹配。
 *
 * 模拟译文不是给人读的：它只要「密度像中文译文」——长度按源文长度 × 密度生成，
 * 混入源文里的英文术语，视觉上和真译文一个密度，用来看版式。
 * 真实密度的实测（cached 译文的字数比 ≈ 0.55）见 spike 报告 S3。
 */

/** 一段译缓存（与 Rust 端 TranslationSegment 对应的字段子集）。 */
export interface TranslationRecord {
  sourceText: string;
  translatedText: string;
  status?: string;
}

/** 确定性伪随机（mulberry32）：同一段源文每次生成同样的模拟译文。 */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashOf(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** 科研论文语气的中文短语池（知识图谱 / 表示学习 / 检索增强一带的用词）。 */
const PHRASES = [
  "知识图谱",
  "实体对齐",
  "表示学习",
  "图神经网络",
  "关系抽取",
  "大语言模型",
  "检索增强生成",
  "多跳推理",
  "低资源场景",
  "预训练模型",
  "对比实验",
  "消融实验",
  "基准数据集",
  "评价指标",
  "显著优于基线方法",
  "参数量与计算开销",
  "训练目标",
  "损失函数",
  "梯度更新",
  "嵌入空间",
  "语义相似度",
  "上下文学习",
  "提示模板",
  "少样本设置",
  "零样本泛化",
  "数据增广",
  "噪声鲁棒性",
  "收敛速度",
  "推理时延",
  "可解释性分析",
  "误差分析",
  "未来工作",
  "本文进一步提出",
  "实验结果表明",
  "值得注意的是",
  "与既有工作相比",
  "在真实数据集上",
  "我们将该方法扩展到",
  "该模块由三部分组成",
  "为缓解这一问题",
];

/** 句读：按位置轮换着插，避免长串短语无标点连排。 */
const PUNCTUATION = ["，", "。", "；", "、"];

/** 源文里的英文术语（模型名、缩写、数据集名）：模拟译文里原样保留，更像真译文。 */
function latinTermsOf(source: string): string[] {
  const matches = source.match(/[A-Za-z][A-Za-z0-9+\-]{1,15}/g) ?? [];
  return matches.filter((token) => token.length >= 3).slice(0, 8);
}

/**
 * 模拟翻译：长度 ≈ 源文长度 × density（实测真实译文的字符密度中位数约 0.55），
 * 短语池拼接、穿插英文术语与句读。确定性：同一段源文 + 同一密度 → 同一段输出。
 */
export function mockTranslate(source: string, density: number): string {
  const sourceChars = [...source.trim()].length;
  if (sourceChars === 0) {
    return "";
  }
  const targetChars = Math.max(6, Math.round(sourceChars * density));
  const random = seededRandom(hashOf(source) ^ Math.round(density * 100));
  const terms = latinTermsOf(source);
  const parts: string[] = [];
  let written = 0;
  while (written < targetChars) {
    if (terms.length > 0 && random() < 0.18) {
      const term = terms[Math.floor(random() * terms.length)] ?? "";
      parts.push(term);
      written += term.length;
    } else {
      const phrase = PHRASES[Math.floor(random() * PHRASES.length)] ?? "";
      parts.push(phrase);
      written += phrase.length;
    }
    if (random() < 0.35) {
      const punctuation = PUNCTUATION[Math.floor(random() * PUNCTUATION.length)] ?? "，";
      parts.push(punctuation);
      written += 1;
    }
  }
  let text = parts.join("");
  // 超长的部分截到目标长度附近的一个句读上；句读离得太远就硬截，别一下丢掉一截。
  if ([...text].length > targetChars) {
    const chars = [...text].slice(0, targetChars + 1).join("");
    const cut = Math.max(chars.lastIndexOf("。"), chars.lastIndexOf("；"), chars.lastIndexOf("，"));
    text = cut >= targetChars * 0.85 ? chars.slice(0, cut) : chars.slice(0, targetChars);
  }
  return text;
}

/** 显式换行分段后拼接（段落原文交给折行估算用）。 */
function normalizeForMatch(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

const PREFIX_CHARS = 24;

/**
 * 段落 ↔ 译缓存段匹配（与 locate.ts locateSpans 同一套兜底：先整段找，再按前缀找）。
 * 后端会把超长段按句子重打包成多段，所以一段原文可能命中多段译文：按出现顺序拼接。
 * 返回每段原文的译文（没命中任何缓存段的为 undefined）。
 */
export function matchSegments(
  paragraphTexts: string[],
  segments: TranslationRecord[],
): Array<string | undefined> {
  const collected: Array<string[]> = paragraphTexts.map(() => []);
  const haystack = paragraphTexts.map(normalizeForMatch);
  /** 只往后找：两边都按阅读顺序来（重打包的连续段落到同一段原文上，游标停在原地）。 */
  let cursor = 0;
  for (const segment of segments) {
    if ((segment.status ?? "done") !== "done" || segment.translatedText.trim() === "") {
      continue;
    }
    const needle = normalizeForMatch(segment.sourceText);
    if (needle === "") {
      continue;
    }
    let found = -1;
    for (let i = cursor; i < haystack.length; i += 1) {
      const paragraph = haystack[i] ?? "";
      // 重打包的段是原文的片段（contains）；一整段对一段的也能对上。
      if (paragraph !== "" && paragraph.includes(needle)) {
        found = i;
        break;
      }
    }
    if (found < 0) {
      // 前缀兜底：空白规整后仍有出入的段，开头还认得出。
      const prefix = needle.slice(0, PREFIX_CHARS);
      for (let i = cursor; i < haystack.length; i += 1) {
        const paragraph = haystack[i] ?? "";
        if (prefix !== "" && paragraph.startsWith(prefix)) {
          found = i;
          break;
        }
      }
    }
    if (found >= 0) {
      collected[found]?.push(segment.translatedText.trim());
      cursor = found;
    }
  }
  return collected.map((parts) => (parts.length > 0 ? parts.join("") : undefined));
}
