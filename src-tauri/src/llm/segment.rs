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
    for paragraph in stitch_paragraphs(paragraphs(text)) {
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

/// 把断成两截的句子接回一段（P5B2/C1）。
///
/// 页界、栏界、独立公式会把一句话切成两个段落：上一截不以句末标点收尾，下一截
/// 从小写起头（`…where h(l)i ∈ R` / `is the hidden state…`），或从小写半个词起头
/// （`…Several Graph-based ap-` / `proaches provide…`）。两截各成一段送译，得到的是
/// 两句半截话；续排的那截还会把上段结尾连着译一遍。这里按「上一截没收尾 + 下一截
/// 小写起头」把相邻两段接成一段，接完再走预算判断。
///
/// 不是句子的两行不接：小节标题（句末本来就没有标点）、参考文献条目、图表题、表格与符号表
/// 的行。接的时候只动分隔符：断词的连字符去掉，其余补一个空格（见 [`join_broken`]）。
fn stitch_paragraphs(paragraphs: Vec<String>) -> Vec<String> {
    let region = tabular_region(&paragraphs);
    let mut stitched: Vec<String> = Vec::with_capacity(paragraphs.len());
    for (position, paragraph) in paragraphs.into_iter().enumerate() {
        let beside_table =
            region[position].row || (position > 0 && region[position - 1].deep);
        match stitched.last_mut() {
            Some(previous) if !beside_table && continues_sentence(previous, &paragraph) => {
                *previous = join_broken(previous, &paragraph);
            }
            _ => stitched.push(paragraph),
        }
    }
    stitched
}

/// 表格区的标记（见 [`tabular_region`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct TableRegion {
    /// 这一段是表格的一行。
    row: bool,
    /// 这一段是表格里除首行以外的一行：它后面的正文多半是表格后面接着写的句子，接不上它。
    deep: bool,
}

/// 连续三个以上「不收尾的段落」里，像表格行的那些（见 [`looks_like_table_row`]）标成表格区。
/// 符号表、参数表、数据表都是这个样子：行与行之间小写起头很平常，但不是被切开的句子。
/// 被公式切碎的正文也是一串不收尾的段落，靠 [`looks_like_table_row`] 把半句话和公式碎片
/// 留在表外。
fn tabular_region(paragraphs: &[String]) -> Vec<TableRegion> {
    let mut region = vec![
        TableRegion {
            row: false,
            deep: false,
        };
        paragraphs.len()
    ];
    let mut start = 0;
    for end in 0..=paragraphs.len() {
        if end < paragraphs.len() && !ends_like_sentence(&paragraphs[end]) {
            continue;
        }
        if end - start >= 3 {
            let mut seen_row = false;
            for position in start..end {
                if !looks_like_table_row(&paragraphs[position]) {
                    continue;
                }
                region[position] = TableRegion {
                    row: true,
                    deep: seen_row,
                };
                seen_row = true;
            }
        }
        start = end + 1;
    }
    region
}

/// 这一段像不像表格的一行：句末不收尾、全段没有句读、没有数学关系符、有两个以上的普通词。
/// 小写起头、以断词连字符或虚词收尾的是接着写的半句；小节标题、公式碎片、单个散字也都不是。
fn looks_like_table_row(text: &str) -> bool {
    let text = text.trim();
    !looks_like_heading(text)
        && !text.starts_with(|c: char| c.is_ascii_lowercase())
        && !ends_with_letter_hyphen(text)
        && !text.split_whitespace().last().is_some_and(is_function_word)
        && !has_sentence_punctuation(text)
        && !text.contains(MATH_RELATIONS)
        && prose_words(text) >= 2
}

/// 公式里的关系符：带着它们的一行是公式（或被公式切碎的半句），不是表格的一格。
const MATH_RELATIONS: &[char] = &[
    '=', '<', '>', '→', '←', '↔', '≤', '≥', '≠', '≈', '≡', '∈', '∉', '⊂', '⊆', '⇐', '⇒', '⇔',
    '≪', '≫', '∝', '∼',
];

/// 段里有没有句读（句末标点、分号、冒号后面跟空白或段尾；小数点不算）。
fn has_sentence_punctuation(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    chars.iter().enumerate().any(|(position, c)| {
        matches!(c, '.' | '!' | '?' | ';' | ':')
            && chars
                .get(position + 1)
                .is_none_or(|next: &char| next.is_whitespace())
    })
}

/// 普通英文词的个数（三个字母以上，不算虚词）。
fn prose_words(text: &str) -> usize {
    text.split(|c: char| !c.is_ascii_alphabetic())
        .filter(|word| word.len() >= 3)
        .filter(|word| !FUNCTION_WORDS.contains(&word.to_lowercase().as_str()))
        .count()
}

/// 上一段 `previous` 的句子是不是在 `next` 里接着写。
fn continues_sentence(previous: &str, next: &str) -> bool {
    if ends_like_sentence(previous) {
        return false;
    }
    let first = match next.trim_start().chars().next() {
        Some(first) => first,
        None => return false,
    };
    if !first.is_lowercase() {
        return false;
    }
    if looks_like_heading(previous)
        || looks_like_caption(previous)
        || looks_like_reference_entry(previous)
        || looks_like_reference_entry(next)
        || is_data_row(previous)
        || is_data_row(next)
    {
        return false;
    }
    if ends_with_letter_hyphen(previous) {
        return true;
    }
    // 尾巴得像半句话（见 [`looks_like_sentence_fragment`]），接续的那截也得是半句话：几个词
    // 连着写，或者自己就是个断词（`recov-`）、一串虚词（`and`、`and let`）、公式碎片
    // （`ρ∈supp P0`）。各有一两个词的相邻行多半是表格单元、图里的散字，不是被切开的句子。
    looks_like_sentence_fragment(previous) && looks_like_sentence_piece(next)
}

/// 接续的那一截像不像半句话（见 [`continues_sentence`]）。
fn looks_like_sentence_piece(next: &str) -> bool {
    let words: Vec<&str> = next.split_whitespace().collect();
    words.len() >= 3
        || ends_with_letter_hyphen(next)
        || words.iter().all(|word| is_function_word(word))
        || next.contains(MATH_RELATIONS)
}

/// 段尾是不是句子的收尾标点（句末 / 分号 / 冒号；引号、括号收口不算）。
fn ends_like_sentence(text: &str) -> bool {
    for c in text.trim_end().chars().rev() {
        if matches!(c, '"' | '”' | '’' | '」' | '』' | '）' | ')' | ']' | '\'') {
            continue;
        }
        return matches!(
            c,
            '.' | '。' | '!' | '！' | '?' | '？' | ';' | '；' | ':' | '：'
        );
    }
    false
}

/// 段尾是不是断词的连字符（`Graph-based ap-`）。
fn ends_with_letter_hyphen(text: &str) -> bool {
    let mut chars = text.trim_end().chars().rev();
    matches!((chars.next(), chars.next()), (Some('-'), Some(c)) if c.is_ascii_alphabetic())
}

/// 小节标题的起头（`5.3 Entropic …`、`B.2 Details`、`A Proofs`）：标题句末没有标点，
/// 但它后面的句子是新的，不是接着它写。
fn looks_like_heading(text: &str) -> bool {
    let text = text.trim();
    if text.contains('\n') || text.chars().count() > 100 {
        return false;
    }
    let chars: Vec<char> = text.chars().collect();
    let Some(&first) = chars.first() else {
        return false;
    };
    if !(first.is_ascii_digit() || first.is_ascii_uppercase()) {
        return false;
    }
    let mut i = 1;
    while i + 1 < chars.len() && chars[i] == '.' && chars[i + 1].is_ascii_digit() {
        i += 2;
    }
    if chars.get(i) == Some(&'.') {
        i += 1;
    }
    if !chars.get(i).is_some_and(|c| c.is_whitespace()) {
        return false;
    }
    chars.get(i + 1).is_some_and(|c| c.is_uppercase())
}

/// 图表题的起头（`Figure 2:`、`Fig. 3.`、`Table 1 …`、`图 1`、`表 2`），只认短的：图表题
/// 句末常没有标点（公式被截在半截），表格后面接着写的正文小写起头，两者不是一句话。
/// 编号后面得紧跟冒号或句点才算图表题——`Table 3 compares …` 是正文里提到表格，不在此列。
fn looks_like_caption(text: &str) -> bool {
    let text = text.trim();
    if text.chars().count() > 200 {
        return false;
    }
    /// (起头的词, 编号后面要不要标点)。中文的「图 1」「表 2」编号后面常直接接文字。
    const MARKERS: [(&str, bool); 8] = [
        ("figure", true),
        ("fig.", true),
        ("fig", true),
        ("table", true),
        ("tab.", true),
        ("tbl.", true),
        ("图", false),
        ("表", false),
    ];
    let lower = text.to_lowercase();
    MARKERS
        .iter()
        .find_map(|(marker, needs_punctuation)| {
            let numbered = lower.strip_prefix(marker)?.trim_start();
            let after = numbered.trim_start_matches(|c: char| c.is_ascii_digit());
            (after.len() < numbered.len()).then_some((after, *needs_punctuation))
        })
        .is_some_and(|(after, needs_punctuation)| {
            !needs_punctuation || after.starts_with([':', '.'])
        })
}

/// 参考文献条目的起头（`[12] Author…`、`12. Author…`）：条目之间句末常没有标点，
/// 下一条也可能小写起头（`van Dijk, …`），它们不是被切开的句子。
fn looks_like_reference_entry(text: &str) -> bool {
    let text = text.trim_start();
    if let Some(after_bracket) = text.strip_prefix('[') {
        return after_bracket.starts_with(|c: char| c.is_ascii_digit());
    }
    let digits = text.chars().take_while(|c| c.is_ascii_digit()).count();
    digits > 0 && text[digits..].starts_with(". ")
}

/// 表格的数据行（一行里一半以上是自己成格的数）：与 `src/reader/text.ts` 的 `isDataRow`
/// 同一个意思，比例放宽到一半——`88.7 / 97.8` 这种成对报数的行，斜杠也占一个词。
fn is_data_row(text: &str) -> bool {
    let tokens: Vec<&str> = text.split_whitespace().collect();
    let numeric = tokens.iter().filter(|token| is_numeric_token(token)).count();
    numeric >= 4 && numeric * 2 >= tokens.len()
}

/// 独立成格的数（`0.168`、`0.345,`、`2013)`、`70%`、`12,620`）。
fn is_numeric_token(token: &str) -> bool {
    let inner = token
        .trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .replace(',', "");
    let (whole, fraction) = inner.split_once('.').unwrap_or((inner.as_str(), ""));
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    digits(whole) && (fraction.is_empty() || digits(fraction))
}

/// 半句话的尾巴：最后一句至少 4 个词（`…exploiting these representations`），或者整段带着
/// 虚词（`…and`、`where N r`、`based on`），或者前一句已经写完、只剩一两个词起头
/// （`Proof. Write`），或者以逗号收尾（`Therefore,`）。
fn looks_like_sentence_fragment(text: &str) -> bool {
    let parts = sentences(text);
    let last_words = parts
        .last()
        .map_or(0, |sentence| sentence.split_whitespace().count());
    (parts.len() >= 2 && last_words <= 3)
        || last_words >= 4
        || text.trim_end().ends_with(',')
        || text.split_whitespace().any(is_function_word)
}

/// 这个词去掉首尾的标点之后是不是虚词。
fn is_function_word(word: &str) -> bool {
    let bare = word.trim_matches(|c: char| !c.is_alphanumeric());
    FUNCTION_WORDS.contains(&bare.to_lowercase().as_str())
}

/// 接续半句话时常见的虚词。
const FUNCTION_WORDS: &[&str] = &[
    "a", "an", "the", "and", "or", "but", "nor", "of", "in", "on", "at", "to", "by", "for",
    "with", "from", "as", "into", "via", "per", "than", "then", "that", "which", "where", "when",
    "while", "if", "so", "such", "let", "is", "are", "was", "were", "be", "been", "has", "have",
    "had", "can", "may", "will", "would", "should", "could", "over", "under", "between",
    "within", "without", "upon", "about", "against", "among", "across", "after", "before",
    "until", "since", "through", "onto", "like", "using", "given", "based", "subject",
];

/// 把下一截接到上一截后面：断词的连字符去掉直接拼（`ap-` + `proaches`），其余补一个空格。
fn join_broken(previous: &str, next: &str) -> String {
    let (previous, next) = (previous.trim_end(), next.trim_start());
    match ends_with_letter_hyphen(previous)
        .then(|| previous.strip_suffix('-'))
        .flatten()
    {
        Some(head) if next.starts_with(|c: char| c.is_ascii_lowercase()) => {
            format!("{head}{next}")
        }
        _ => format!("{previous} {next}"),
    }
}

/// 这一段是不是从句子中间起头（小写字母起头）。接不上段的这种半句，提示词里不能再带
/// 上段结尾——模型会把它连着译一遍（见 `translate::build_job`）。
pub fn starts_mid_sentence(text: &str) -> bool {
    text.trim_start().chars().next().is_some_and(char::is_lowercase)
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
    use std::collections::HashSet;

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

    fn texts(text: &str) -> Vec<String> {
        split_into_segments(text)
            .into_iter()
            .map(|segment| segment.text)
            .collect()
    }

    /// 带断段的论文样子的一段全文：页界断词一处、公式断句两处，首尾都是收了尾的句子。
    const BROKEN_PAPER: &str = "1 Introduction\n\nWe fuse the decomposed evidence with an explicit belief function.\n\nGraph-based RAGs: Several Graph-based ap-\n\nproaches provide factual grounding to LLMs by retrieving a related subgraph.\n\n3.1 Message Passing\n\nWe define the message function where h(l)i ∈ Rd\n\nis the hidden state of node vi in the l-th layer. The encoder takes the tokens and\n\nproduces the hidden states, which\n\nare then fused with the retrieved triples.";

    #[test]
    fn broken_sentences_are_stitched_table() {
        let cases = [
            (
                "页界断词：去连字符接成一个词",
                "We fuse the decomposed evidence.\n\nGraph-based RAGs: Several Graph-based ap-\n\nproaches provide factual grounding to LLMs.",
                vec![
                    "We fuse the decomposed evidence.",
                    "Graph-based RAGs: Several Graph-based approaches provide factual grounding to LLMs.",
                ],
            ),
            (
                "公式断句：小写起头的下半句接回",
                "3.1 Message Passing\n\nWe define the message function where h(l)i ∈ Rd\n\nis the hidden state of node vi in the l-th layer.",
                vec![
                    "3.1 Message Passing",
                    "We define the message function where h(l)i ∈ Rd is the hidden state of node vi in the l-th layer.",
                ],
            ),
            (
                "三截连着接成一句",
                "The encoder takes the tokens and\n\nproduces the hidden states, which\n\nare then fused with the retrieved triples.",
                vec![
                    "The encoder takes the tokens and produces the hidden states, which are then fused with the retrieved triples.",
                ],
            ),
            (
                "短尾巴以虚词收尾也接",
                "We maximize the objective subject to\n\nx + y ≥ 0 for all pairs.",
                vec!["We maximize the objective subject to x + y ≥ 0 for all pairs."],
            ),
            (
                "标题后小写起头不并",
                "3.1 Notation\n\nwhere h denotes the hidden states of the nodes.",
                vec!["3.1 Notation", "where h denotes the hidden states of the nodes."],
            ),
            (
                "参考文献不并（下一条小写起头）",
                "References\n\n[1] A. Author. A paper title. Journal\n\nvan Dijk, B. 2020. Another title.",
                vec![
                    "References",
                    "[1] A. Author. A paper title. Journal",
                    "van Dijk, B. 2020. Another title.",
                ],
            ),
            (
                "表格数据行不并",
                "TransE (2015) 0.168 0.345 0.251 0.736\n\nand other baselines follow in the next rows.",
                vec![
                    "TransE (2015) 0.168 0.345 0.251 0.736",
                    "and other baselines follow in the next rows.",
                ],
            ),
            (
                "表头 + 成对报数的数据行不并",
                "(tri/src) (#preds) (GPT/Qwen) (GPT/Qwen)\n\ngold_evidence_kg 431 88.7 / 97.8 12,620 / 12,428 0.17 / 0.00",
                vec![
                    "(tri/src) (#preds) (GPT/Qwen) (GPT/Qwen)",
                    "gold_evidence_kg 431 88.7 / 97.8 12,620 / 12,428 0.17 / 0.00",
                ],
            ),
            (
                "符号表 / 参数表的行不并（连续的不收尾单行）",
                "Γ(q) finite candidate set of observable trajectories\n\nρ, Xρ textual trajectory and semantic realization\n\npθ (ρ | q) LLM trajectory prior on Γ(q)\n\nλ, σR, τ grounding strength, finite slack, path temperature\n\nκR unsupportedness slack cost of missing graph support\n\nin which each path is weighted by its own temperature. The next sentence follows here.",
                vec![
                    "Γ(q) finite candidate set of observable trajectories",
                    "ρ, Xρ textual trajectory and semantic realization",
                    "pθ (ρ | q) LLM trajectory prior on Γ(q)",
                    "λ, σR, τ grounding strength, finite slack, path temperature",
                    "κR unsupportedness slack cost of missing graph support",
                    "in which each path is weighted by its own temperature. The next sentence follows here.",
                ],
            ),
            (
                "图注散字前面的正文残句照常接",
                "With the basis decomposition, each W (l)r is defined as follows: W (l)r =\n\ni.e. as a linear combination of basis transformations V (l)b ∈ Rd\n\nwith coefficients a(l)rb such that only the coeffi-\n\ncients depend on r. In the block-diagonal decomposition, we\n\nrel_1 (in)\n\nrel_1 (out)\n\nrel_N (in)\n\nThen we stack L layers.",
                vec![
                    "With the basis decomposition, each W (l)r is defined as follows: W (l)r = i.e. as a linear combination of basis transformations V (l)b ∈ Rd with coefficients a(l)rb such that only the coefficients depend on r. In the block-diagonal decomposition, we",
                    "rel_1 (in)",
                    "rel_1 (out)",
                    "rel_N (in)",
                    "Then we stack L layers.",
                ],
            ),
            (
                "标题折成两行照常接",
                "Evidential Graph Reasoning for LLM Factuality: A Belief-Function Fusion\n\nof Retrieved Triples\n\nAfshin Sadeghi1* Sebastian Schmidt1\n\n1 AI Assurance and Assessments (AAA), Fraunhofer IAIS, Germany\n\nAbstract",
                vec![
                    "Evidential Graph Reasoning for LLM Factuality: A Belief-Function Fusion of Retrieved Triples",
                    "Afshin Sadeghi1* Sebastian Schmidt1",
                    "1 AI Assurance and Assessments (AAA), Fraunhofer IAIS, Germany",
                    "Abstract",
                ],
            ),
            (
                "图表题后面小写起头的正文不并",
                "Table 1: Compositional operators. Where μ = mini(mi({C}) + mi({R})), and a = σ(2(\n\nattentive to these patterns by extending it to a hierarchical valuation.",
                vec![
                    "Table 1: Compositional operators. Where μ = mini(mi({C}) + mi({R})), and a = σ(2(",
                    "attentive to these patterns by extending it to a hierarchical valuation.",
                ],
            ),
            (
                "正文里提到表格的段落照常接（不是图表题）",
                "Table 3 compares Evidential Graph Reasoning against three baselines that also resolve the final verdict, making the comparison more dire-\n\nctly controlled for the resolution mechanism.",
                vec![
                    "Table 3 compares Evidential Graph Reasoning against three baselines that also resolve the final verdict, making the comparison more directly controlled for the resolution mechanism.",
                ],
            ),
            (
                "断词单独成段：接得上",
                "the pairwisenormalised form cpair = n+n−/ n++n−\n\nrecov-\n\ners d=0.19. We therefore restrict the combination.",
                vec![
                    "the pairwisenormalised form cpair = n+n−/ n++n− recovers d=0.19. We therefore restrict the combination.",
                ],
            ),
            (
                "虚词单独成段：接得上",
                "T(W, ρ) = 1 and ρ is unobserved =⇒ h(q, Oq (W ), ρ) = 1,\n\nand\n\nρ is unsupported but not explicitly contradicted in the common evidence state R.",
                vec![
                    "T(W, ρ) = 1 and ρ is unobserved =⇒ h(q, Oq (W ), ρ) = 1, and ρ is unsupported but not explicitly contradicted in the common evidence state R.",
                ],
            ),
            (
                "公式碎片单独成段：接得上",
                "Suppose there exist two worlds W1, W2 such that, for every trajectory, and suppose\n\nρ∈supp P0\n\nwhere all indexed alternative costs are finite.",
                vec![
                    "Suppose there exist two worlds W1, W2 such that, for every trajectory, and suppose ρ∈supp P0 where all indexed alternative costs are finite.",
                ],
            ),
            (
                "逗号收尾的短段：接得上",
                "Therefore,\n\nwhich immediately yields Eq. (3) after substitution.",
                vec!["Therefore, which immediately yields Eq. (3) after substitution."],
            ),
            (
                "各有一两个词的相邻行不并",
                "Evidence-relative geometric grounding\n\nhard feasibility",
                vec!["Evidence-relative geometric grounding", "hard feasibility"],
            ),
            (
                "收了尾的不并",
                "The model works well.\n\nwe then evaluate it.",
                vec!["The model works well.", "we then evaluate it."],
            ),
            (
                "冒号收尾的不并",
                "The constraints are as follows:\n\nx + y ≥ 0 for all pairs of nodes.",
                vec!["The constraints are as follows:", "x + y ≥ 0 for all pairs of nodes."],
            ),
            (
                "大写起头的不并",
                "We define the encoder as\n\nThe decoder then",
                vec!["We define the encoder as", "The decoder then"],
            ),
        ];
        for (name, text, expected) in cases {
            assert_eq!(texts(text), expected, "{name}");
        }
    }

    #[test]
    fn oversized_stitch_falls_back_to_sentence_packing() {
        let first = "We start the proof by fixing an arbitrary node in the graph and then we show the claim holds for it.";
        let text = "We start the proof by fixing an arbitrary node in the graph and then\n\nwe show the claim holds for it. The second part follows. The third part is easy.";
        let budget = first.chars().count() + 4;
        let segments = split_with_budget(text, budget);
        let texts: Vec<&str> = segments.iter().map(|s| s.text.as_str()).collect();
        // 接成的一段超了预算：退回按句切，接好的那句整句落在同一块里。
        assert_eq!(
            texts,
            [first, "The second part follows. The third part is easy."]
        );
        for segment in &segments {
            assert!(segment.text.chars().count() <= budget, "{}", segment.text);
        }
        // 不超预算时就只有一段。
        assert_eq!(split_with_budget(text, 10_000).len(), 1);
    }

    #[test]
    fn stitching_loses_nothing_but_the_join_hyphen() {
        let kept = |text: &str| -> Vec<char> {
            text.chars()
                .filter(|c| !c.is_whitespace() && *c != '-')
                .collect()
        };
        for budget in [1usize, 2, 17, 40, 80, 10_000] {
            let joined: String = split_with_budget(BROKEN_PAPER, budget)
                .into_iter()
                .map(|segment| segment.text)
                .collect();
            assert_eq!(kept(BROKEN_PAPER), kept(&joined), "budget {budget}");
        }
        // 默认预算下：9 个原始段落接成 5 段，三处断句各自整句落在同一段里。
        let segments = split_into_segments(BROKEN_PAPER);
        assert_eq!(segments.len(), 5, "{segments:?}");
        assert_eq!(segments[0].text, "1 Introduction");
        assert_eq!(segments[1].text, "We fuse the decomposed evidence with an explicit belief function.");
        assert_eq!(
            segments[2].text,
            "Graph-based RAGs: Several Graph-based approaches provide factual grounding to LLMs by retrieving a related subgraph."
        );
        assert_eq!(segments[3].text, "3.1 Message Passing");
        assert_eq!(
            segments[4].text,
            "We define the message function where h(l)i ∈ Rd is the hidden state of node vi in the l-th layer. The encoder takes the tokens and produces the hidden states, which are then fused with the retrieved triples."
        );
    }

    #[test]
    fn guards_recognize_headings_entries_and_data_rows() {
        for heading in ["3.1 Notation", "B.2 Details", "A Proofs", "5 Related Work"] {
            assert!(looks_like_heading(heading), "{heading}");
        }
        for not_heading in [
            "We define the message where h(l)i ∈ Rd",
            "A large language model",
            "3 We consider the following objective function together with its gradient with respect to every single parameter of the whole model",
            "3.2\nMessage passing over the graph",
            "",
        ] {
            assert!(!looks_like_heading(not_heading), "{not_heading}");
        }
        for entry in ["[12] A. Author.", "12. A. Author."] {
            assert!(looks_like_reference_entry(entry), "{entry}");
        }
        for not_entry in ["van Dijk, B. 2020.", "12 cats", "[see Figure 2]"] {
            assert!(!looks_like_reference_entry(not_entry), "{not_entry}");
        }
        assert!(is_data_row("TransE (2015) 0.168 0.345 0.251 0.736"));
        assert!(is_data_row("0.251 0.651 0.541 0.736"));
        assert!(is_data_row(
            "gold_evidence_kg 431 88.7 / 97.8 12,620 / 12,428 0.17 / 0.00"
        ));
        assert!(!is_data_row("We achieve gains of 0.251 and 0.651 on the two benchmarks."));
        assert!(!is_data_row("h_q r t_c"));
        for caption in [
            "Table 1: Compositional operators. Where μ = mini(mi({C}))",
            "FIG. 2. Overview of the model.",
            "图 1 模型总览",
            "Table 8: Hybrid Acc / mF1 (%) with root filtering off vs the deployed k",
        ] {
            assert!(looks_like_caption(caption), "{caption}");
        }
        for not_caption in [
            "Table 3 compares Evidential Graph Reasoning against three baselines",
            "Table 3 shows the same gap on the other two benchmarks",
            "Figure 4 shows an overview of the framework, in which the encoder takes",
            "Tables 3 and 4 compare",
            "Tableau 4",
            "The table below lists the main notation used throughout the paper",
        ] {
            assert!(!looks_like_caption(not_caption), "{not_caption}");
        }
    }

    #[test]
    fn runs_of_unpunctuated_paragraphs_mark_table_rows() {
        let region = |text: &str| {
            tabular_region(&text.split("\n\n").map(str::to_string).collect::<Vec<_>>())
        };
        let rows = |text: &str| {
            region(text)
                .into_iter()
                .map(|item| item.row)
                .collect::<Vec<_>>()
        };
        let deep = |text: &str| {
            region(text)
                .into_iter()
                .map(|item| item.deep)
                .collect::<Vec<_>>()
        };

        // 符号表：三个以上不收尾的段落连着，像表格行的标出来；除首行外都算「表内」。
        // 小写起头的那一行（pθ (ρ | q) …）像接着写的半句，不算，但它两侧的行照样挡住相邻的对。
        let table = "Body text that goes on for a while and ends with a full stop.\n\nΓ(q) finite candidate set\n\npθ (ρ | q) LLM trajectory prior\n\nλ grounding strength\n\nMore body text follows here and also ends with a full stop.";
        assert_eq!(rows(table), [false, true, false, true, false]);
        assert_eq!(deep(table), [false, false, false, true, false]);

        // 参数表：一行很长也是一行；小写词起头的行（we edge …）不算，两侧的行挡住它。
        let parameters = "Parameter Mathematical role Practical interpretation\n\nλ grounding-strength parameter strength of evidence-induced reweighting relative to the LLM prior\n\nwe edge reliability provenance, extraction, or temporal confidence\n\nκR unsupportedness slack cost of missing graph support\n\nτ path-aggregation temperature uncertainty over alternative paths\n\nTable 3: Calibration parameters in the soft-grounding formulation.";
        assert_eq!(rows(parameters), [true, true, false, true, true, false]);
        assert_eq!(deep(parameters), [false, true, false, true, true, false]);

        // 被公式切碎的正文也是一串不收尾的段落：带句读的（Proposition 6 (…). Let）、
        // 小写起头的、公式碎片都不是表格行；只有 "For a typed directed snapshot, define"
        // 算得上，它是这一串里的第一行，不挡它后面的半句。
        let formulas = "Proposition 6 (Hard conditioning as an infinite-penalty limit). Let\n\nand define the truncated energy\n\nE = EM (ρ) 1{ρ ∈ SR}\n\nFor a typed directed snapshot, define\n\nwurv ∥hv − Tr (hu)∥2\n\nAuv ∥hv − hu∥2";
        assert_eq!(rows(formulas), [false, false, false, true, false, false]);
        assert_eq!(deep(formulas), [false, false, false, false, false, false]);

        // 小节标题不是表格行；只有一两个不收尾的段落、收了尾的段落都不算。带关系符的半句
        // （where h(l)i ∈ Rd）不是表格行；像表格行的那一截是这一串里的第一行，不挡它后面的半句。
        let after_heading = "3.1 Message Passing\n\nWe define the message passing scheme used in each\n\nis the hidden state of node vi in the\n\nl-th layer of the network.";
        assert_eq!(rows(after_heading), [false, true, false, false]);
        assert_eq!(deep(after_heading), [false, false, false, false]);
        assert_eq!(
            rows("3.1 Message Passing\n\nWe define the message function where h(l)i ∈ Rd\n\nis the hidden state of node vi in the\n\nl-th layer of the network."),
            [false, false, false, false]
        );
        // 公式后面的半句带关系符，不是表格行。
        assert_eq!(
            rows("Proposition 5 (Minimum-energy concentration). Let Γ(q) be finite and suppose\n\nthe posterior P R\n\nλ concentrates, as λ → ∞, on the set MR = arg min"),
            [false, false, false]
        );
        assert_eq!(
            rows("Graph-based RAGs: Several Graph-based ap-\n\nproaches provide factual grounding to LLMs."),
            [false, false]
        );
        assert_eq!(
            rows("It works.\n\nSo does this.\n\nAnd this one too."),
            [false, false, false]
        );
    }

    #[test]
    fn sentence_endings_and_mid_sentence_starts() {
        for closed in ["It works.", "它有效。", "Is it?", "as follows:", "he said.”"] {
            assert!(ends_like_sentence(closed), "{closed}");
        }
        for open in [
            "(see Fig. 3)",
            "the models’",
            "where h(l)i ∈ Rd",
            "Several Graph-based ap-",
            "",
        ] {
            assert!(!ends_like_sentence(open), "{open}");
        }
        assert!(ends_with_letter_hyphen("Several Graph-based ap-"));
        assert!(!ends_with_letter_hyphen("state-of-the-art models -"));
        assert!(starts_mid_sentence("proaches provide factual grounding."));
        assert!(starts_mid_sentence("ω ∈ Δ denotes the domain."));
        assert!(!starts_mid_sentence("The decoder then"));
        assert!(!starts_mid_sentence(""));
    }

    /// 真实数据的接段读数（P5B2/C1，`cargo test --lib -- --ignored --nocapture` 手动跑，CI 跳过）。
    ///
    /// `P5B2C_OLD_ROWS` 指向按段号导出的段落缓存 JSON（`[{paper_id, title, rows:[{segment_index,
    /// source_text, translated_text, status}]}]`）。把每篇的旧段原文按序用空行接回全文，用
    /// 现在的切分跑一遍，对照修前修后：相邻段对、断段对、要重译的段、被接上的对与还接着断的对。
    /// 断段对的判定照调研脚本的口径（上一段原文不以句末标点收尾，且以「字母-」收尾或下一段
    /// 小写起头），不复用接段逻辑本身——被查的规则不给自己判卷。数据只读，不碰应用库。
    #[test]
    #[ignore = "需要 P5B2C_OLD_ROWS 指向真实导出数据"]
    fn real_data_stitch_report() {
        let path = std::env::var("P5B2C_OLD_ROWS").expect("P5B2C_OLD_ROWS");
        let papers: Vec<serde_json::Value> =
            serde_json::from_str(&std::fs::read_to_string(&path).expect("read rows"))
                .expect("parse rows");

        /// 调研口径：这一对相邻段是不是断段。
        fn broken_pair(previous: &str, next: &str) -> bool {
            let tail = previous.trim_end();
            // 句末标点集照抄调研脚本（fragment_stats.py 的 TERMINAL：没有半角右括号）。
            let open = !tail.ends_with(|c: char| {
                matches!(
                    c,
                    '.' | '!' | '?' | '。' | '！' | '？' | ':' | '：' | ']' | '）' | '”' | '’'
                        | '」' | '』' | '"' | '\''
                )
            });
            let hyphen = matches!(
                tail.chars().rev().take(2).collect::<Vec<_>>().as_slice(),
                ['-', c] if c.is_ascii_alphabetic()
            );
            let lower = next
                .trim_start()
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_lowercase() || ('\u{3b0}'..='\u{3c9}').contains(&c));
            open && (hyphen || lower)
        }
        let kept = |text: &str| -> String {
            text.chars().filter(|c| c.is_alphanumeric()).collect()
        };
        let show = |text: &str| -> String {
            let chars: Vec<char> = text.trim().chars().collect();
            if chars.len() <= 120 {
                return chars.into_iter().collect();
            }
            let head: String = chars.iter().take(70).collect();
            let tail: String = chars[chars.len() - 50..].iter().collect();
            format!("{head} …… {tail}")
        };

        let mut totals = [0usize; 4];
        for paper in &papers {
            let paper_id = paper["paper_id"].as_i64().expect("paper_id");
            let rows = paper["rows"].as_array().expect("rows");
            let sources: Vec<&str> = rows
                .iter()
                .map(|row| row["source_text"].as_str().unwrap_or_default())
                .collect();
            let text = sources.join("\n\n");
            let fresh = split_into_segments(&text);

            // 每个旧段落在哪个新段里：顺序不变，顺着往后找第一段规范化后包含它的新段。
            let fresh_kept: Vec<String> = fresh.iter().map(|s| kept(&s.text)).collect();
            let mut homes: Vec<Option<usize>> = Vec::with_capacity(sources.len());
            let mut cursor = 0usize;
            for source in &sources {
                let needle = kept(source);
                if needle.is_empty() {
                    homes.push(None);
                    continue;
                }
                while cursor < fresh_kept.len() && !fresh_kept[cursor].contains(&needle) {
                    cursor += 1;
                }
                homes.push((cursor < fresh_kept.len()).then_some(cursor));
            }
            let old_broken: Vec<usize> = (0..sources.len().saturating_sub(1))
                .filter(|&i| broken_pair(sources[i], sources[i + 1]))
                .collect();
            let stitched: Vec<usize> = old_broken
                .iter()
                .copied()
                .filter(|&i| homes[i].is_some() && homes[i] == homes[i + 1])
                .collect();
            let remaining: Vec<usize> = old_broken
                .iter()
                .copied()
                .filter(|&i| !stitched.contains(&i))
                .collect();
            // 修后仍断的对（按新段列表数，口径相同）。
            let fresh_broken: Vec<usize> = (0..fresh.len().saturating_sub(1))
                .filter(|&i| broken_pair(&fresh[i].text, &fresh[i + 1].text))
                .collect();
            // 要重译的段：新段的文字在旧段里找不到一模一样的。
            let source_set: HashSet<&str> = sources.iter().copied().collect();
            let to_translate = fresh
                .iter()
                .filter(|segment| !source_set.contains(segment.text.as_str()))
                .count();

            println!(
                "\n== paper {paper_id}: {}（{} 段 → {} 段）==",
                paper["title"].as_str().unwrap_or_default(),
                sources.len(),
                fresh.len()
            );
            println!(
                "  相邻段对 {} → {}；断段对 {} → {}；接上 {} 对，仍断 {} 对；要重译 {} 段",
                sources.len().saturating_sub(1),
                fresh.len().saturating_sub(1),
                old_broken.len(),
                fresh_broken.len(),
                stitched.len(),
                remaining.len(),
                to_translate
            );
            println!("  -- 接上的对 --");
            for &i in &stitched {
                println!(
                    "   {}+{}\n      尾 …{}\n      首 {}",
                    i,
                    i + 1,
                    show(sources[i].rsplit('\n').next().unwrap_or_default()),
                    show(sources[i + 1].split('\n').next().unwrap_or_default())
                );
            }
            println!("  -- 仍断的对（修后相邻两段的首尾）--");
            for &i in &fresh_broken {
                println!(
                    "   {}+{}\n      尾 …{}\n      首 {}",
                    i,
                    i + 1,
                    show(fresh[i].text.rsplit('\n').next().unwrap_or_default()),
                    show(fresh[i + 1].text.split('\n').next().unwrap_or_default())
                );
            }
            totals[0] += sources.len().saturating_sub(1);
            totals[1] += fresh.len().saturating_sub(1);
            totals[2] += old_broken.len();
            totals[3] += fresh_broken.len();
        }
        println!(
            "\n合计：相邻段对 {} → {}；断段对 {} → {}",
            totals[0], totals[1], totals[2], totals[3]
        );
    }
}
