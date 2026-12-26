//! 对话上下文的组装（T6.3）：文献元数据 + 当前页文本 + 可选的全文节选。
//!
//! 「补充全文」不整篇塞进去：超过字符预算（[`FULL_TEXT_BUDGET_CHARS`]）时给节选——
//! 与问题相关的段落整段，加上全文各处的段落开头——并明确告诉模型这是节选。

use crate::llm::prompts;

/// 「补充全文」的字符预算（约 1.5k–4k token，视语言而定）。
pub const FULL_TEXT_BUDGET_CHARS: usize = 6000;

/// 节选里的「段落开头」截到这么长：看得出这一段讲什么就好，不占满预算。
const HEAD_CHARS: usize = 160;

/// 段与段之间的「……（中略）」连同空行的大致开销，算预算时预留。
const SEPARATOR_CHARS: usize = 10;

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
                "\n【全文节选（约 {} 字，非完整全文）】\n\
                 整段给出的是与问题相关的段落；以「…」结尾的是全文各处段落的开头，用来看论文结构。\n\
                 {excerpt}\n",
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

/// 挑出随「补充全文」附上的节选，总量不超过 `budget` 字符。
///
/// 按优先级分三步：
/// 1. 整篇放得下就整篇给——节选只是为了省上下文，不是目的。
/// 2. 与问题相关的段整段给。打分很朴素：查询词（英文词 + CJK 词）在段里出现的次数。
///    这不是检索系统，只是「大概率相关的材料」。
/// 3. 相关材料没占到预算的一半时，用**全文各处的段落开头**把预算补上。
///
/// 第 3 步是给跨语言提问兜底：中文问题问英文论文时，第 2 步常常一段都命不中
///（词面没有交集）。以前这时只给开头一段，模型等于没看到全文，会老实回答
///「方法部分不在所给材料里」——真实冒烟里就是这样。各处都给一点开头，
/// 模型至少知道每一段在讲什么，再结合当前页回答。
pub fn select_relevant_paragraphs(full_text: &str, query: &str, budget: usize) -> String {
    let paragraphs: Vec<&str> = full_text
        .split("\n\n")
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .collect();
    if paragraphs.is_empty() {
        return String::new();
    }
    let joined_len = paragraphs.iter().map(|p| p.chars().count()).sum::<usize>()
        + 2 * paragraphs.len().saturating_sub(1);
    if joined_len <= budget {
        return paragraphs.join("\n\n");
    }

    let terms = query_terms(query);
    let mut scored: Vec<(usize, usize)> = paragraphs // (index, score)
        .iter()
        .enumerate()
        .map(|(index, paragraph)| (index, count_hits(paragraph, &terms)))
        .collect();
    scored.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));

    // (段序, 这一段给出去的文字)；最后按原文顺序排。
    let mut pieces: Vec<(usize, String)> = Vec::new();
    let mut taken = vec![false; paragraphs.len()];
    let mut used = 0usize;
    for (index, score) in scored {
        if score == 0 || used >= budget {
            break;
        }
        let cost = paragraphs[index].chars().count();
        if used + cost > budget {
            continue; // 整段放不下就跳过：它的开头会在下一步补上。
        }
        taken[index] = true;
        used += cost;
        pieces.push((index, paragraphs[index].to_string()));
    }
    if used * 2 < budget {
        // spread 已经按「每段开头 HEAD_CHARS 字 + 分隔符」算过名额，这里不用再记账。
        for index in spread(&taken, budget - used) {
            taken[index] = true;
            pieces.push((index, head_of(paragraphs[index])));
        }
    }

    pieces.sort_by_key(|(index, _)| *index);
    let mut sections: Vec<String> = Vec::new();
    let mut previous: Option<usize> = None;
    for (index, text) in pieces {
        if previous.is_some_and(|last| last + 1 != index) {
            sections.push("……（中略）".to_string());
        }
        sections.push(text);
        previous = Some(index);
    }
    sections.join("\n\n")
}

/// 全文各处的段落开头：在还没入选的段里等间隔地取——从第一段起，铺到全文结尾为止，
/// 多出来的名额留给开头（摘要在那里）。`remaining` 是还剩多少字符预算。
fn spread(taken: &[bool], remaining: usize) -> Vec<usize> {
    let rest: Vec<usize> = (0..taken.len()).filter(|&index| !taken[index]).collect();
    let capacity = remaining / (HEAD_CHARS + 1 + SEPARATOR_CHARS);
    if capacity == 0 {
        return Vec::new();
    }
    let stride = rest.len().div_ceil(capacity).max(1);
    rest.iter().step_by(stride).copied().collect()
}

/// 段落开头：超过 [`HEAD_CHARS`] 就截断，并带上省略号。
fn head_of(paragraph: &str) -> String {
    let mut head: String = paragraph.chars().take(HEAD_CHARS).collect();
    if head.chars().count() < paragraph.chars().count() {
        head.push('…');
    }
    head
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

/// 工作台会话（不绑定文献，二期 C4）的直连 system prompt：没有文献与页面可注入。
pub fn build_workspace_system_prompt() -> String {
    "你是文献阅读器里的 AI 助手，正在和一个不绑定具体文献的「工作台会话」对话，用中文回答。\n\
     \n\
     回答要求：依据对话历史回答；需要事实而对话里没有的就明说，不要臆造；\
     公式用 LaTeX 写（行内 $...$、独立公式 $$...$$ 且单独占一行），不要把公式\
     写成纯文本记法；用户要做文献相关的综合时，提醒他具体结论以原文为准。"
        .to_string()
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
    fn full_text_that_fits_is_given_whole() {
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
        // 放得下就不挑：节选只是为了省上下文，相关段落、无关段落都整段给。
        for fragment in [
            "apples and history",
            "attention mechanism",
            "softmax",
            "References list many",
        ] {
            assert!(prompt.contains(fragment), "{prompt}");
        }
        assert!(
            select_relevant_paragraphs(full, "完全无关的查询", 6000)
                == full
                    .split("\n\n")
                    .map(str::trim)
                    .collect::<Vec<_>>()
                    .join("\n\n")
        );
    }

    /// 60 段、每段近 300 字的「论文」：段首与段尾各带段号，方便看节选取到了哪些段、取全了没有。
    fn long_paper() -> Vec<String> {
        (0..60)
            .map(|i| format!("START {i:02} x{} END {i:02}", "x".repeat(280)))
            .collect()
    }

    /// 节选里出现的段号（按 START 标记数）。
    fn starts_in(excerpt: &str) -> Vec<usize> {
        let mut found = Vec::new();
        let mut rest = excerpt;
        while let Some(at) = rest.find("START ") {
            let digits: String = rest[at + 6..].chars().take(2).collect();
            found.push(digits.parse().expect("段号"));
            rest = &rest[at + 6..];
        }
        found
    }

    #[test]
    fn question_in_another_language_still_gets_a_spread_of_the_paper() {
        let full = long_paper().join("\n\n");
        // 中文问题在英文论文里一个词都命不中——这是读者最常见的问法。
        let excerpt = select_relevant_paragraphs(&full, "这篇论文的方法和实验是什么？", 6000);

        let starts = starts_in(&excerpt);
        assert!(
            excerpt.chars().count() <= 6000,
            "{}",
            excerpt.chars().count()
        );
        assert!(!starts.is_empty(), "至少要有段落开头");
        assert!(starts[0] <= 2, "要从论文开头（摘要）起：{starts:?}");
        assert!(
            starts.iter().any(|n| (25..=35).contains(n)),
            "中段也要有：{starts:?}"
        );
        assert!(
            *starts.last().expect("non-empty") >= 55,
            "结尾也要有：{starts:?}"
        );
        // 给的是段落开头：截断处带省略号，段尾不会出现。
        assert!(excerpt.contains("START 00 xxx"), "{excerpt}");
        assert!(!excerpt.contains("END 00"), "{excerpt}");
    }

    #[test]
    fn a_small_relevant_hit_sits_whole_among_the_heads() {
        let mut paragraphs = long_paper();
        paragraphs[20] = "NEEDLE paragraph about datasets, short.".to_string();
        let full = paragraphs.join("\n\n");
        let excerpt = select_relevant_paragraphs(&full, "NEEDLE datasets", 6000);

        // 命中的段整段给（后面不是省略号），其余是各处段落开头。
        assert!(
            excerpt.contains("NEEDLE paragraph about datasets, short.\n\n"),
            "{excerpt}"
        );
        assert!(starts_in(&excerpt).len() >= 20, "{excerpt}");
    }

    #[test]
    fn relevant_paragraphs_keep_their_budget_and_come_whole() {
        let mut paragraphs: Vec<String> = (0..20)
            .map(|i| format!("FILLER {i:02} {}", "y".repeat(280)))
            .collect();
        paragraphs[7] = format!("TARGET {}", "z".repeat(2400));
        paragraphs[13] = format!("TARGET {}", "w".repeat(2400));
        let full = paragraphs.join("\n\n");
        let excerpt = select_relevant_paragraphs(&full, "TARGET", 6000);

        assert!(excerpt.contains(&paragraphs[7]));
        assert!(excerpt.contains(&paragraphs[13]));
        assert!(
            !excerpt.contains("FILLER"),
            "相关材料已占大半预算，不再补段落开头：{excerpt}"
        );
        assert!(
            excerpt.chars().count() <= 6000,
            "{}",
            excerpt.chars().count()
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
        // 预算只够放命中的两段：中间那段只能跳过，要标出来。
        let excerpt = select_relevant_paragraphs(full, "alpha gamma", 45);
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
