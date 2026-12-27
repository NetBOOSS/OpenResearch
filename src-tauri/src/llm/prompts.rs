//! Prompt 模板的加载与填充。
//!
//! 模板集中在 `src-tauri/prompts/` 下的文本文件里，方便单独调优而不用改代码。
//! 文件内用一行 `--- system ---`、`--- user: <name> ---` 分隔多个模板；
//! 占位符形如 `{{name}}`，由 [`fill`] 替换。

use std::sync::OnceLock;

/// 解析后的模板文件：system 提示 + 若干具名 user 模板。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PromptFile {
    /// `--- system ---` 之前的内容（去掉首尾空白）。没有则空串。
    pub system: String,
    /// `--- user: <name> ---` 各节，按出现顺序。
    pub users: Vec<(String, String)>,
}

impl PromptFile {
    pub fn user(&self, name: &str) -> Option<&str> {
        self.users
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, body)| body.as_str())
    }
}

/// 解析模板文件内容。
pub fn parse(content: &str) -> PromptFile {
    let mut file = PromptFile::default();
    let mut current: Option<(String, String)> = None; // (label, body)
    for line in content.split_inclusive('\n') {
        let trimmed = line.trim();
        if let Some(label) = trimmed
            .strip_prefix("--- ")
            .and_then(|rest| rest.strip_suffix(" ---"))
            .map(str::trim)
        {
            if let Some((label, body)) = current.take() {
                push_section(&mut file, &label, &body);
            }
            current = Some((label.to_string(), String::new()));
            continue;
        }
        if let Some((_, body)) = current.as_mut() {
            body.push_str(line);
        } else {
            file.system.push_str(line);
        }
    }
    if let Some((label, body)) = current.take() {
        push_section(&mut file, &label, &body);
    }
    file.system = file.system.trim().to_string();
    for (_, body) in &mut file.users {
        *body = body.trim().to_string();
    }
    file
}

fn push_section(file: &mut PromptFile, label: &str, body: &str) {
    if let Some(name) = label.strip_prefix("user:") {
        file.users
            .push((name.trim().to_string(), body.trim().to_string()));
    }
    // 其它标签（将来自定义）暂时忽略。
}

/// 填充 `{{name}}` 占位符。缺少的占位符保持原样，便于在输出里看出来漏填。
pub fn fill(template: &str, values: &[(&str, &str)]) -> String {
    let mut out = template.to_string();
    for (name, value) in values {
        out = out.replace(&format!("{{{{{name}}}}}"), value);
    }
    out
}

macro_rules! prompt_file {
    ($file: literal) => {{
        static PROMPTS: OnceLock<PromptFile> = OnceLock::new();
        PROMPTS.get_or_init(|| parse(include_str!($file)))
    }};
}

/// 翻译模板（`prompts/translation.txt`）。
pub fn translation() -> &'static PromptFile {
    prompt_file!("../../prompts/translation.txt")
}

/// 对话模板（`prompts/chat.txt`）。
pub fn chat() -> &'static PromptFile {
    prompt_file!("../../prompts/chat.txt")
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "你是系统。\n多行。\n\n--- user: first ---\n\n你好 {{name}}。\n\n--- user: second ---\n第二段 {{n}}\n";

    #[test]
    fn parses_system_and_named_users() {
        let file = parse(SAMPLE);
        assert_eq!(file.system, "你是系统。\n多行。");
        assert_eq!(file.user("first"), Some("你好 {{name}}。"));
        assert_eq!(file.user("second"), Some("第二段 {{n}}"));
        assert_eq!(file.user("missing"), None);
        // 原文与解析结果互不影响。
        let again = parse(SAMPLE);
        assert_eq!(again, file);
    }

    #[test]
    fn file_without_sections_is_all_system() {
        let file = parse("只有系统提示");
        assert_eq!(file.system, "只有系统提示");
        assert!(file.users.is_empty());
    }

    #[test]
    fn unknown_section_labels_are_ignored() {
        let file = parse("sys\n--- other ---\n被忽略\n--- user: kept ---\n保留\n");
        assert_eq!(file.system, "sys");
        assert_eq!(file.user("kept"), Some("保留"));
        assert_eq!(file.users.len(), 1);
    }

    #[test]
    fn fill_replaces_named_placeholders() {
        assert_eq!(
            fill("a {{x}} b {{y}} c {{x}}", &[("x", "1"), ("y", "2")]),
            "a 1 b 2 c 1"
        );
        // 多行值与特殊字符原样进模板。
        assert_eq!(
            fill("{{body}}", &[("body", "第一行\n第二行 $x^2$ {{nested}}")]),
            "第一行\n第二行 $x^2$ {{nested}}"
        );
        // 缺少的占位符保留，方便发现漏填。
        assert_eq!(fill("{{missing}}", &[("other", "v")]), "{{missing}}");
    }

    #[test]
    fn shipped_templates_parse_and_name_their_sections() {
        let translation = translation();
        assert!(!translation.system.is_empty());
        assert!(
            translation.user("selection").is_some(),
            "需要 selection 模板"
        );
        assert!(
            translation.user("paragraph").is_some(),
            "需要 paragraph 模板"
        );

        let chat = chat();
        assert!(!chat.system.is_empty());
        let user = chat.user("chat").expect("需要 chat 模板");
        for name in ["title", "authors", "year", "journal", "page", "page_text"] {
            assert!(
                user.contains(&format!("{{{{{name}}}}}")),
                "chat 模板缺 {name} 占位符"
            );
        }
        // R2/T1：`{{question}}` 从一期起就没人填充（fill 只替换传入键），system prompt 里
        // 一直留着一行字面占位符；读者的问题本来就走 user 消息（R0 报告「八.1」），这里把它
        // 从模板里删掉。防回归：把六个占位符全填掉之后，模板里不该再剩任何 {{ }}。
        assert!(
            !user.contains("{{question}}"),
            "chat 模板不该再有 question 占位符"
        );
        let filled = fill(
            user,
            &[
                ("title", "t"),
                ("authors", "a"),
                ("year", "2024"),
                ("journal", "j"),
                ("page", "1"),
                ("page_text", "p"),
            ],
        );
        assert!(!filled.contains("{{"), "填完还有残留占位符：{filled}");
    }
}
