//! 整篇翻译的段落切分（T6.4）：按「段落 + 字符预算」切块。
//!
//! PDF 提取出的全文只有段落与换行信息：先按空行分段；超预算的段再按句子
//! 打包；单句仍超预算时才按字符硬切。切分必须不丢内容——这是对照视图
//! 左右对齐的基础。纯函数，脱离网络可单测。

/// 一段的默认字符预算（约 400–800 token，视语言而定）。
pub const SEGMENT_BUDGET_CHARS: usize = 1500;

/// 切分出的一段（index 从 0 开始，与对照视图的行号一致）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Segment {
    pub index: usize,
    pub text: String,
}

/// 把全文切成若干段：不改变文字内容，只去掉段落间的空白分隔。
pub fn split_into_segments(text: &str) -> Vec<Segment> {
    split_with_budget(text, SEGMENT_BUDGET_CHARS)
}

/// 同 [`split_into_segments`]，预算可调（测试用）。
pub fn split_with_budget(text: &str, budget: usize) -> Vec<Segment> {
    let budget = budget.max(1);
    let mut segments = Vec::new();
    for paragraph in paragraphs(text) {
        if paragraph.chars().count() <= budget {
            push(&mut segments, paragraph);
            continue;
        }
        for chunk in pack_sentences(&paragraph, budget) {
            push(&mut segments, chunk);
        }
    }
    segments
}

/// 段落文本（已去掉首尾空白，空段落丢弃）。
fn paragraphs(text: &str) -> Vec<String> {
    // 空行分段；单个换行视为段内换行（PDF 提取常见）。
    text.split("\n\n")
        .map(|p| p.trim())
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .collect()
}

/// 按句子边界把超长段切成不超过预算的块；单句超预算时按字符硬切。
fn pack_sentences(paragraph: &str, budget: usize) -> Vec<String> {
    let mut chunks: Vec<String> = Vec::new();
    let mut current = String::new();
    for sentence in sentences(paragraph) {
        let sentence_len = sentence.chars().count();
        if sentence_len > budget {
            if !current.is_empty() {
                chunks.push(std::mem::take(&mut current));
            }
            chunks.extend(hard_split(&sentence, budget));
            continue;
        }
        let separator = if current.is_empty() { "" } else { " " };
        let extra = separator.chars().count() + sentence_len;
        if !current.is_empty() && current.chars().count() + extra > budget {
            chunks.push(std::mem::take(&mut current));
        }
        if !current.is_empty() {
            current.push(' ');
        }
        current.push_str(&sentence);
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

/// 按句末标点切句，保留标点。
fn sentences(paragraph: &str) -> Vec<String> {
    let chars: Vec<char> = paragraph.chars().collect();
    let mut out = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let is_terminal = matches!(c, '.' | '!' | '?' | '。' | '！' | '？');
        // 句点后跟空白/结尾才算句界：避免切在 "et al."、"e.g." 这类缩写中间太碎，
        // 也不用白名单穷举——多切少切只影响块边界，不影响内容。
        if is_terminal && (i + 1 >= chars.len() || chars[i + 1].is_whitespace()) {
            let sentence: String = chars[start..=i].iter().collect();
            let trimmed = sentence.trim();
            if !trimmed.is_empty() {
                out.push(trimmed.to_string());
            }
            start = i + 1;
        }
        i += 1;
    }
    let tail: String = chars[start..].iter().collect();
    let trimmed = tail.trim();
    if !trimmed.is_empty() {
        out.push(trimmed.to_string());
    }
    out
}

/// 单句超预算：按字符硬切（保内容优先于保边界）。
fn hard_split(sentence: &str, budget: usize) -> Vec<String> {
    let mut chunks = Vec::new();
    let mut current = String::new();
    for c in sentence.chars() {
        current.push(c);
        if current.chars().count() >= budget {
            chunks.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

fn push(segments: &mut Vec<Segment>, text: String) {
    let index = segments.len();
    segments.push(Segment { index, text });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 全文的非空白字符（按顺序）必须与切分结果完全一致：内容一个都不能丢。
    fn non_whitespace(text: &str) -> Vec<char> {
        text.chars().filter(|c| !c.is_whitespace()).collect()
    }

    #[test]
    fn splits_on_blank_lines_and_numbers_segments() {
        let segments = split_into_segments("第一段。\n\n第二段，两行\n第二行。");
        assert_eq!(segments.len(), 2);
        assert_eq!(segments[0].text, "第一段。");
        assert_eq!(segments[1].text, "第二段，两行\n第二行。");
        assert_eq!(segments[0].index, 0);
        assert_eq!(segments[1].index, 1);
    }

    #[test]
    fn empty_and_whitespace_only_text_yields_nothing() {
        assert!(split_into_segments("").is_empty());
        assert!(split_into_segments(" \n\n \n  ").is_empty());
    }

    #[test]
    fn every_segment_respects_the_budget() {
        // 一段 500 个字符的句子流，预算 80。
        let long = (0..100)
            .map(|i| format!("Sentence number {i} with some words."))
            .collect::<Vec<_>>()
            .join(" ");
        for budget in [1usize, 2, 17, 80, 10_000] {
            let segments = split_with_budget(&long, budget);
            assert!(!segments.is_empty());
            for segment in &segments {
                assert!(
                    segment.text.chars().count() <= budget,
                    "budget {budget} 超出：{}",
                    segment.text.chars().count()
                );
            }
            // 内容不丢。
            assert_eq!(
                non_whitespace(&long),
                non_whitespace(&segments.iter().map(|s| s.text.as_str()).collect::<String>())
            );
        }
    }

    #[test]
    fn single_sentence_longer_than_budget_is_hard_split_without_loss() {
        let long = "很".repeat(300);
        let segments = split_with_budget(&long, 100);
        assert_eq!(segments.len(), 3);
        assert!(segments.iter().all(|s| s.text.chars().count() <= 100));
        let joined: String = segments.iter().map(|s| s.text.as_str()).collect();
        assert_eq!(joined.chars().count(), 300);
    }

    #[test]
    fn real_shaped_paper_text_keeps_everything() {
        let paper = "Abstract\nWe study attention. It works well!\n\n1 Introduction\nAttention is all you need (Vaswani et al., 2017). See Fig. 3 and Eq. (2): $QK^T/\\sqrt{d}$.\n\nReferences\n[1] A. Author. A paper title. Journal, 2020.";
        let segments = split_with_budget(paper, 40);
        assert!(segments.len() >= 3);
        let joined: String = segments.iter().map(|s| s.text.as_str()).collect::<String>();
        assert_eq!(non_whitespace(paper), non_whitespace(&joined));
        // 编号连续。
        for (position, segment) in segments.iter().enumerate() {
            assert_eq!(segment.index, position);
        }
    }
}
