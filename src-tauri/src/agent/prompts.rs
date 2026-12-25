//! Agent 后端的最小上下文注入（设计 7.3 / 决策 4）：文献元数据 + 当前页原文。
//!
//! 整篇注入停用；「补充全文」只对直连轮生效（直连轮走一期的 [`crate::llm::context`]，
//! 拼装按后端走）。用户划选的内容由前端以引用块写进消息本身，不在这里注入。

use crate::llm::context::PaperContext;

/// pi 轮次的角色提示。工作台会话（二期 C4）不带文献上下文，`paper` 为 None。
pub fn agent_system_prompt(paper: Option<&PaperContext>, page: i64, page_text: &str) -> String {
    let Some(paper) = paper else {
        return "你是文献阅读器里的科研助手，正在和一个不绑定具体文献的「工作台会话」对话，用中文回答。\n\
             \n\
             回答要求：依据对话历史回答；需要事实而对话里没有的就明说，不要臆造；\
             用户要做文献相关的综合时，提醒他具体结论以原文为准。用户消息里以「> 」开头的\
             引用块是他粘贴或划选的文字。"
            .to_string();
    };
    let page_text = page_text.trim();
    let page_text = if page_text.is_empty() {
        "（本页没有可提取的文本）"
    } else {
        page_text
    };
    format!(
        "你是文献阅读器里的科研助手，用中文回答。\n\
         \n\
         【当前文献】\n\
         标题：{title}\n\
         作者：{authors}\n\
         年份：{year}\n\
         期刊：{journal}\n\
         \n\
         【用户当前所在页】第 {page} 页，原文如下：\n\
         {page_text}\n\
         \n\
         回答要求：先依据上面的材料和对话历史回答；材料里没有的就明说，不要臆造文献内容；\
         需要引用原文时标出页码。用户消息里以「> 」开头的引用块是他在 PDF 里划选的文字。",
        title = paper.title,
        authors = paper.authors,
        year = paper
            .year
            .map(|y| y.to_string())
            .unwrap_or_else(|| "未知".to_string()),
        journal = paper.journal,
        page = page,
        page_text = page_text,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_contains_context_and_rules() {
        let paper = PaperContext {
            title: "Attention Is All You Need".into(),
            authors: "Vaswani 等".into(),
            year: Some(2017),
            journal: "NeurIPS".into(),
        };
        let prompt = agent_system_prompt(Some(&paper), 5, "Self-attention computes…");
        assert!(prompt.contains("Attention Is All You Need"));
        assert!(prompt.contains("第 5 页"));
        assert!(prompt.contains("Self-attention computes"));
        assert!(prompt.contains("不要臆造"));

        // 空页文本有明确占位。
        let empty = agent_system_prompt(Some(&paper), 1, "  ");
        assert!(empty.contains("本页没有可提取的文本"));

        // 工作台会话：不带文献与页面。
        let workspace = agent_system_prompt(None, 1, "");
        assert!(workspace.contains("工作台会话"));
        assert!(!workspace.contains("当前文献"));
    }
}
