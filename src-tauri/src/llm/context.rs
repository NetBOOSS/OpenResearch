//! 对话上下文的组装（T6.3）：文献元数据 + 当前页文本 + 可选的全文节选。
//!
//! 「补充全文」不整篇塞进去：按与提问相关的段落节选，超长时截到字符预算
//!（[`FULL_TEXT_BUDGET_CHARS`]），并明确告诉模型这是节选。

use crate::llm::prompts;

/// 「补充全文」的字符预算（约 1.5k–4k token，视语言而定）。
pub const FULL_TEXT_BUDGET_CHARS: usize = 6000;

/// 组装 system prompt 所需的文献信息。
#[derive(Debug, Clone, Default)]
pub struct PaperContext {
    pub title: String,
    pub authors: String,
    pub year: Option<i64>,
    pub journal: String,
}

/// 组装对话的 system prompt。
///
/// `full_text` 为 `Some((query, text))` 时附上按相关性节选的全文。
pub fn build_system_prompt(
    paper: &PaperContext,
    page: i64,
    page_text: &str,
    full_text: Option<(&str, &str)>,
) -> String {
    let template = prompts::chat();
    let page_text = page_text.trim();
    let page_text = if page_text.is_empty() {
        "（本页没有可提取的文本）"
    } else {
        page_text
    };
    let full_text_section = match full_text {
        Some((query, text)) => {
            let excerpt = select_relevant_paragraphs(text, query, FULL_TEXT_BUDGET_CHARS);
            format!(
                "\n【全文节选（与问题按相关性挑选，约 {} 字，非完整全文）】\n{excerpt}\n",
                excerpt.chars().count()
            )
        }
        None => String::new(),
    };
    prompts::fill(
        template.user("chat").unwrap_or_default(),
        &[
            ("title", paper.title.as_str()),
            ("authors", paper.authors.as_str()),
            (
                "year",
                &paper
                    .year
                    .map(|y| y.to_string())
                    .unwrap_or_else(|| "未知".to_string()),
            ),
            ("journal", paper.journal.as_str()),
            ("page", &page.to_string()),
            ("page_text", page_text),
            ("full_text_section", full_text_section.as_str()),
        ],
    )
    .trim()
    .to_string()
}

/// 按与查询的相关性挑选段落，总量不超过 `budget` 字符。
///
/// 打分很朴素：查询词（英文词 + CJK 字）在段中出现的次数。命中的段按
/// 出现顺序优先入选；预算有剩余再补上下相邻的段；一个都不命中时取开头。
/// 这不是检索系统，只是给模型「大概率相关的材料」。
pub fn select_relevant_paragraphs(full_text: &str, query: &str, budget: usize) -> String {
    let paragraphs: Vec<&str> = full_text
        .split("\n\n")
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .collect();
    if paragraphs.is_empty() {
        return String::new();
    }

    let terms = query_terms(query);
    let mut scored: Vec<(usize, usize)> = paragraphs // (index, score)
        .iter()
        .enumerate()
        .map(|(index, paragraph)| (index, count_hits(paragraph, &terms)))
        .collect();
    scored.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));

    let mut chosen = vec![false; paragraphs.len()];
    let mut used = 0usize;
    let pick = |index: usize, used: &mut usize, chosen: &mut Vec<bool>| {
        if chosen[index] {
            return;
        }
        let cost = paragraphs[index].chars().count();
        if *used + cost > budget && *used > 0 {
            return; // 放不下就不放；至少保住开头一段（见下）。
        }
        chosen[index] = true;
        *used += cost;
    };

    // 只按命中排序入选，不自动补相邻段：补出来的段落常常与问题无关，
    // 宁可少给材料也不让模型被无关内容带偏（「按相关段截断」）。
    for (index, score) in scored {
        if score == 0 || used >= budget {
            break;
        }
        pick(index, &mut used, &mut chosen);
    }
    if used == 0 {
        // 一个都没选中：开头即摘要，先给摘要。
        pick(0, &mut used, &mut chosen);
    }

    let mut sections: Vec<String> = Vec::new();
    let mut skipped_any = false;
    for (index, paragraph) in paragraphs.iter().enumerate() {
        if chosen[index] {
            if skipped_any {
                sections.push("……（中略）".to_string());
                skipped_any = false;
            }
            sections.push((*paragraph).to_string());
        } else {
            skipped_any = true;
        }
    }
    sections.join("\n\n")
}

/// 查询词：英文按词、CJK 按单字，小写化；去掉太短的噪声。
fn query_terms(query: &str) -> Vec<String> {
    // 英文按词切；CJK 连续串整体作一个词（单字误命中太多）。
    let mut terms: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut has_cjk = false;
    for c in query.chars() {
        let cjk = ('\u{4e00}'..='\u{9fff}').contains(&c);
        if c.is_alphanumeric() || c == '-' || c == '_' {
            if has_cjk && !cjk {
                push_term(&mut terms, &std::mem::take(&mut current));
            }
            has_cjk = cjk;
            current.push(c);
        } else if !current.is_empty() {
            push_term(&mut terms, &std::mem::take(&mut current));
            has_cjk = false;
        }
    }
    if !current.is_empty() {
        push_term(&mut terms, &current);
    }
    terms
}

fn push_term(terms: &mut Vec<String>, raw: &str) {
    // 单个 ASCII 字符（"a"、数字）噪声太大，丢弃；其余保留。
    if raw.chars().count() == 1 && !('\u{4e00}'..='\u{9fff}').contains(&raw.chars().next().unwrap())
    {
        return;
    }
    let lower = raw.to_lowercase();
    if !terms.contains(&lower) {
        terms.push(lower);
    }
}

fn count_hits(paragraph: &str, terms: &[String]) -> usize {
    if terms.is_empty() {
        return 0;
    }
    let lower = paragraph.to_lowercase();
    terms
        .iter()
        .filter(|term| lower.contains(term.as_str()))
        .count()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paper() -> PaperContext {
        PaperContext {
            title: "Attention Is All You Need".to_string(),
            authors: "Vaswani et al.".to_string(),
            year: Some(2017),
            journal: "NeurIPS".to_string(),
        }
    }

    #[test]
    fn system_prompt_contains_metadata_and_page_text() {
        let prompt = build_system_prompt(&paper(), 3, "The Transformer architecture.", None);
        assert!(prompt.contains("Attention Is All You Need"), "{prompt}");
        assert!(prompt.contains("Vaswani"));
        assert!(prompt.contains("2017"));
        assert!(prompt.contains("NeurIPS"));
        assert!(prompt.contains("第 3 页"), "{prompt}");
        assert!(prompt.contains("The Transformer architecture."));
        assert!(!prompt.contains("全文节选"));
    }

    #[test]
    fn empty_page_text_says_so_instead_of_blank() {
        let prompt = build_system_prompt(&paper(), 1, "   \n ", None);
        assert!(prompt.contains("本页没有可提取的文本"), "{prompt}");
    }

    #[test]
    fn missing_year_is_not_the_string_none() {
        let prompt = build_system_prompt(
            &PaperContext {
                title: "t".into(),
                authors: "a".into(),
                year: None,
                journal: "".into(),
            },
            1,
            "p",
            None,
        );
        assert!(
            prompt.contains("年份：未知") || prompt.contains("未知"),
            "{prompt}"
        );
        assert!(!prompt.contains("None"));
    }

    #[test]
    fn full_text_excerpt_prefers_relevant_paragraphs() {
        let full = "Introduction talks about apples and history.\n\n\
                    Methods describe the attention mechanism in detail, with softmax.\n\n\
                    Results show accuracy numbers for the attention model.\n\n\
                    References list many papers about other topics.";
        let prompt = build_system_prompt(
            &paper(),
            2,
            "page",
            Some(("attention mechanism 的 softmax 是怎么算的？", full)),
        );
        assert!(prompt.contains("全文节选"), "{prompt}");
        assert!(prompt.contains("attention mechanism"), "{prompt}");
        assert!(prompt.contains("softmax"));
        assert!(
            !prompt.contains("apples and history"),
            "未命中段不该入选：{prompt}"
        );
        assert!(
            !prompt.contains("References list many"),
            "未命中段不该入选：{prompt}"
        );
    }

    #[test]
    fn excerpt_respects_the_budget() {
        let full = (0..200)
            .map(|i| format!("Paragraph {i} about attention and quantum dots."))
            .collect::<Vec<_>>()
            .join("\n\n");
        let excerpt = select_relevant_paragraphs(&full, "attention", 300);
        assert!(
            excerpt.chars().count() < 300 + 200,
            "{}",
            excerpt.chars().count()
        );
        // 每个入选段都完整（预算按段计）。
        for paragraph in excerpt.split("\n\n") {
            if paragraph.starts_with("Paragraph") {
                assert!(
                    paragraph.contains("quantum dots"),
                    "段必须完整：{paragraph}"
                );
            }
        }
    }

    #[test]
    fn no_hits_falls_back_to_the_opening() {
        let full = "First paragraph is the abstract.\n\nSecond is methods.\n\nThird is results.";
        let excerpt = select_relevant_paragraphs(full, "完全不相关的查询词", 100);
        assert!(excerpt.contains("abstract"), "{excerpt}");
    }

    #[test]
    fn skipped_middle_is_marked() {
        let full = "alpha relevant intro.\n\nbeta filler one.\n\ngamma relevant end.";
        let excerpt = select_relevant_paragraphs(full, "alpha gamma", 500);
        assert!(
            excerpt.contains("alpha") && excerpt.contains("gamma"),
            "{excerpt}"
        );
        assert!(excerpt.contains("……（中略）"), "{excerpt}");
    }

    #[test]
    fn query_terms_split_words_and_keep_cjk() {
        let terms = query_terms("What is the Attention-softmax 注意力?");
        let lower: Vec<&str> = terms.iter().map(String::as_str).collect();
        assert!(lower.contains(&"attention-softmax"));
        assert!(lower.contains(&"what"));
        // CJK 单字保留。
        assert!(lower.contains(&"注意力"));
        // 短英文词不做停用词过滤：宁可多给参考，也不冒丢词的风险。
        assert!(lower.contains(&"is"));
    }
}
