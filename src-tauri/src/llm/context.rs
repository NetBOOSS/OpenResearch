//! 对话上下文的组装（T6.3）：文献元数据 + 当前页文本。
//!
//! （三期 R0/F3 移除了「补充全文」的全文节选：整篇注入保持停用——决策 4——上下文
//! 是文献元数据 + 当前页，界面上翻页自动上报（E8）负责把状态同步给工具。）

use crate::llm::prompts;

/// 组装 system prompt 所需的文献信息。
#[derive(Debug, Clone, Default)]
pub struct PaperContext {
    pub title: String,
    pub authors: String,
    pub year: Option<i64>,
    pub journal: String,
}

/// 组装对话的 system prompt。
pub fn build_system_prompt(paper: &PaperContext, page: i64, page_text: &str) -> String {
    let template = prompts::chat();
    let page_text = page_text.trim();
    let page_text = if page_text.is_empty() {
        "（本页没有可提取的文本）"
    } else {
        page_text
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
        ],
    )
    .trim()
    .to_string()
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
        let prompt = build_system_prompt(&paper(), 3, "The Transformer architecture.");
        assert!(prompt.contains("Attention Is All You Need"), "{prompt}");
        assert!(prompt.contains("Vaswani"));
        assert!(prompt.contains("2017"));
        assert!(prompt.contains("NeurIPS"));
        assert!(prompt.contains("第 3 页"), "{prompt}");
        assert!(prompt.contains("The Transformer architecture."));
    }

    #[test]
    fn empty_page_text_says_so_instead_of_blank() {
        let prompt = build_system_prompt(&paper(), 1, "   \n ");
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
        );
        assert!(
            prompt.contains("年份：未知") || prompt.contains("未知"),
            "{prompt}"
        );
        assert!(!prompt.contains("None"));
    }

    /// 工作台提示也要按可渲染的记法写公式（R0/F2；与 chat.txt、科研助手提示同一条要求）。
    #[test]
    fn workspace_prompt_keeps_the_formula_rule() {
        let prompt = build_workspace_system_prompt();
        assert!(prompt.contains("公式用 LaTeX"), "{prompt}");
        assert!(prompt.contains("$$...$$"));
        assert!(prompt.contains("工作台会话"));
    }
}
