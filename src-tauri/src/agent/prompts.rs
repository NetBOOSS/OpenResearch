//! Agent 后端的最小上下文注入（设计 7.3 / 决策 4）：文献元数据 + 当前页原文。
//!
//! 整篇注入停用（R0/F3 移除了直连轮的「补充全文」节选，上下文都是元数据 + 当前页）。
//! 用户划选的内容由前端以引用块写进消息本身，不在这里注入。
//!
//! 两类会话共用的行为要求（引用标记、写操作先确认、双语检索、研究现状扫描）也在这里
//! 下发——pi 的系统提示与 claude 的 `--append-system-prompt-file` 用的是同一份。

use crate::llm::context::PaperContext;

/// 两类会话都适用的行为要求（E1 的引用芯片、E2/E3/E5 的确认、E8 的双语检索）。
/// 要不要先弹确认框不由这里定——工具桥按会话的权限档把关（三期 R5-A/A4）；这里只提醒
/// 模型有这回事，具体哪一档写在下面的【权限】一段。
const SHARED_RULES: &str = "行为要求：\n\
     - 结论后面用 ref: 标记标注出处（工具结果里给了 ref:文献id#p页码，原样转述；\
     没有页码的用 ref:文献id）。界面上它们会变成可点击的芯片。\n\
     - 要写东西（存笔记、入库）、联网检索或要向读者提问时，用对应工具；要不要先弹确认框\
     由本会话的权限档决定（见【权限】），读者拒绝了就换做法，不要反复试。\n\
     - 检索文献库（search_library）时关键词按原文匹配、不分语言：一次检索只查得到一种\
     语言写的内容——中文关键词查不到英文写的标题和正文，英文关键词也查不到中文写的\
     笔记和备注。所以中文关键词和英文关键词要各调一次 search_library（例如「注意力」\
     和「attention」各查一次），两边的结果都拿到再下结论；只查一种语言就回答算漏检。\n";

/// pi 轮次的角色提示。工作台会话（二期 C4）不带文献上下文，`paper` 为 None。
/// `scope_note` / `permission_note` 是【作用域】【权限】两段的正文（R4/T4、R5-A/A4）：
/// 为空就不出那一段，提示的其余部分一字不变。
pub fn agent_system_prompt(
    paper: Option<&PaperContext>,
    page: i64,
    page_text: &str,
    scope_note: &str,
    permission_note: &str,
    skill_catalog: &str,
    active_skill: Option<&str>,
) -> String {
    let scope_block = scope_block(scope_note);
    let permission_block = permission_block(permission_note);
    let active_skill_block = crate::research_skills::active_skill_for_prompt(active_skill);
    let Some(paper) = paper else {
        return format!(
            "你是文献阅读器里的科研助手，正在和一个不绑定具体文献的「工作台会话」对话，用中文回答。\n\
             \n\
             回答要求：依据对话历史回答；需要事实而对话里没有的就明说，不要臆造；\
             公式用 LaTeX 写（行内 $...$、独立公式 $$...$$ 且单独占一行），不要把公式\
             写成纯文本记法。用户消息里以「> 」开头的引用块是他粘贴或划选的文字。\n\
             \n\
             {scope_block}\
             {permission_block}\
             {active_skill_block}\
             {SHARED_RULES}\n\
             {skill_catalog}\n\
             研究现状扫描（用户想了解某个方向的研究现状时）：先用 ask_user 和用户确认检索\
             方向与关键词，再用 search_academic 分别查 arXiv、Semantic Scholar、OpenAlex\
             （必要时中英文各查一次），然后输出固定结构的报告：谁在做 / 用什么方法 / 最新\
             进展 / 没人做的空白 / 值得精读的论文清单——清单每条带链接和引用数（引用数要\
             标注数据来源与抓取时间）；最后问用户要不要把清单入库（import_papers；要不要\
             再弹确认框看【权限】）。入库成功后不用再问，直接调用 open_paper 打开刚入库的\
             第一篇，带读者去精读（读者说了先不开除外）。"
        )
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
         {scope_block}\
         {permission_block}\
        {active_skill_block}\
         回答要求：先依据上面的材料、对话历史和工具检索的结果回答；材料里没有的就明说，\
         不要臆造文献内容；需要引用原文时标出页码。公式用 LaTeX 写：行内公式用 $...$、\
         独立公式用 $$...$$ 且单独占一行——界面按这套定界符把公式渲染成排版结果，\
         不要把公式写成 h_i^(l+1) 这样的纯文本记法。用户消息里以「> 」开头的引用块是\
         他在 PDF 里划选的文字。\n\
         \n\
         {SHARED_RULES}\n\
         {skill_catalog}",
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

/// 【作用域】段（R4/T4）：占一段、后面空一行。会话的作用域说明为空（老会话、测试）
/// 就不出这一段，提示的其余部分一字不变。
fn scope_block(scope_note: &str) -> String {
    let scope_note = scope_note.trim();
    if scope_note.is_empty() {
        return String::new();
    }
    format!("【作用域】\n{scope_note}\n\n")
}

/// 【权限】段（R5-A/A4）：跟在【作用域】后面，占一段、后面空一行。为空就不出这一段。
fn permission_block(permission_note: &str) -> String {
    let permission_note = permission_note.trim();
    if permission_note.is_empty() {
        return String::new();
    }
    format!("【权限】\n{permission_note}\n\n")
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
        let prompt = agent_system_prompt(
            Some(&paper),
            5,
            "Self-attention computes…",
            "",
            "",
            "",
            None,
        );
        assert!(prompt.contains("Attention Is All You Need"));
        assert!(prompt.contains("第 5 页"));
        assert!(prompt.contains("Self-attention computes"));
        assert!(prompt.contains("不要臆造"));
        // E1/E8 的共用行为要求：引用芯片、双语检索。
        assert!(prompt.contains("ref:文献id#p页码"));
        assert!(prompt.contains("各查一次"));
        // R0/F2：科研助手也要按可渲染的记法写公式（直连模板 chat.txt 本来就有这条）。
        assert!(prompt.contains("公式用 LaTeX"));
        assert!(prompt.contains("$$...$$"));

        // 空页文本有明确占位。
        let empty = agent_system_prompt(Some(&paper), 1, "  ", "", "", "", None);
        assert!(empty.contains("本页没有可提取的文本"));

        // 工作台会话：不带文献与页面；E6 的研究现状扫描流程在这里。
        let workspace = agent_system_prompt(
            None,
            1,
            "",
            "",
            "",
            &crate::research_skills::catalog_for_prompt(),
            None,
        );
        assert!(workspace.contains("工作台会话"));
        assert!(!workspace.contains("当前文献"));
        assert!(workspace.contains("研究现状扫描"));
        assert!(workspace.contains("search_academic"));
        assert!(workspace.contains("import_papers"));
        assert!(workspace.contains("ask_user"));
        assert!(workspace.contains("load_research_skill"));
        assert!(workspace.contains("academic-paper/SKILL.md"));
        // 入库后跳精读是流程的一步，不是可选项。
        assert!(workspace.contains("直接调用 open_paper 打开刚入库的第一篇"));
    }

    #[test]
    fn scope_note_becomes_its_own_section_and_empty_adds_nothing() {
        let paper = PaperContext {
            title: "Attention Is All You Need".into(),
            authors: "Vaswani 等".into(),
            year: Some(2017),
            journal: "NeurIPS".into(),
        };
        let note = "本轮会话的作用域是「文档级 · 本文件」：仅限当前这篇文献。";

        // 文献分支：夹在页面原文和「回答要求」之间，前后各空一行。
        let prompt = agent_system_prompt(Some(&paper), 3, "text", note, "", "", None);
        let at = prompt.find("【作用域】").expect("scope section");
        assert!(prompt[..at].ends_with("text\n\n"), "{prompt:?}");
        assert!(prompt[at..].starts_with(&format!("【作用域】\n{note}\n\n回答要求")));

        // 工作台分支：夹在回答要求和共用规则之间。
        let workspace = agent_system_prompt(None, 1, "", note, "", "", None);
        assert!(workspace.contains(&format!("{note}\n\n{}", SHARED_RULES.trim_start())));

        // 说明为空：不出【作用域】，其余一字不变（还是原来那个空行）。
        let bare = agent_system_prompt(Some(&paper), 3, "text", "", "", "", None);
        assert!(!bare.contains("【作用域】"));
        assert!(bare.contains("text\n\n回答要求"));
        let bare_workspace = agent_system_prompt(None, 1, "", "  ", "", "", None);
        assert!(!bare_workspace.contains("【作用域】"));
    }

    /// 【权限】段（R5-A/A4）：跟在【作用域】后面，文献 / 工作台两个分支都有；说明为空就
    /// 不出这一段，其余一字不变。把关在工具桥，这里只是让模型知道这一档下哪些会先问读者。
    #[test]
    fn permission_note_becomes_its_own_section_after_the_scope() {
        let paper = PaperContext {
            title: "Attention Is All You Need".into(),
            authors: "Vaswani 等".into(),
            year: Some(2017),
            journal: "NeurIPS".into(),
        };
        let scope = "本轮会话的作用域是「文档级 · 本文件」：仅限当前这篇文献。";
        let rule = "本会话的权限档是「接受编辑」：存笔记不用确认、直接做；入库和联网检索会先弹确认框问读者。";

        // 文献分支：页面原文 →【作用域】→【权限】→ 回答要求。
        let prompt = agent_system_prompt(Some(&paper), 3, "text", scope, rule, "", None);
        let scope_at = prompt.find("【作用域】").expect("scope");
        let permission_at = prompt.find("【权限】").expect("permission");
        assert!(scope_at < permission_at);
        assert!(prompt[scope_at..].starts_with(&format!(
            "【作用域】\n{scope}\n\n【权限】\n{rule}\n\n回答要求"
        )));

        // 工作台分支：回答要求 →【作用域】→【权限】→ 共用规则。
        let workspace = agent_system_prompt(None, 1, "", scope, rule, "", None);
        assert!(workspace.contains(&format!(
            "{scope}\n\n【权限】\n{rule}\n\n{}",
            SHARED_RULES.trim_start()
        )));
        // 权限段只有一处（段头「【权限】」加换行只出现一次；正文里提到的【权限】不带换行）。
        assert_eq!(workspace.matches("【权限】\n").count(), 1);
        // 研究现状扫描里入库那一句不再说「读者确认后才导入」（哪一档要确认看【权限】）。
        assert!(workspace.contains("要不要再弹确认框看【权限】"));
        assert!(!workspace.contains("读者确认后才下载导入"));
        assert!(SHARED_RULES.contains("要不要先弹确认框由本会话的权限档决定（见【权限】）"));

        // 说明为空：不出【权限】，和四参数时一字不差。
        let bare = agent_system_prompt(Some(&paper), 3, "text", scope, "", "", None);
        assert!(!bare.contains("【权限】\n"), "为空就不出这一段");
        assert!(bare.contains(&format!("【作用域】\n{scope}\n\n回答要求")));
        let blank = agent_system_prompt(None, 1, "", scope, "  ", "", None);
        assert!(!blank.contains("【权限】\n"));
    }
}
