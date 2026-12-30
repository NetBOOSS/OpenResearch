//! 内置科研技能包（Academic Research Skills）：随应用资源分发的 Agent Skills。
//!
//! 只做两件事：给界面一份固定的技能目录；给 sidecar 一个只读、越界安全地读取技能
//! 文件的入口。sidecar 不是这里的消费者，真正的文件读取由 sidecar 在收到
//! `skillRoot` 后完成，这里的函数让测试和未来的命令能复用同一条安全规则。

use serde::Serialize;
use std::path::{Path, PathBuf};

/// 每个技能在界面与模型提示里的短摘要。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResearchSkill {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub entry: &'static str,
}

/// 技能目录。文案写给读者和模型：既能当面板的说明，也能当作模型选择技能的索引。
pub const SKILLS: [ResearchSkill; 5] = [
    ResearchSkill {
        id: "academic-paper",
        name: "学术论文写作",
        description: "论文规划、大纲、写作、修改、摘要、引用检查与格式转换。",
        entry: "academic-paper/SKILL.md",
    },
    ResearchSkill {
        id: "academic-paper-reviewer",
        name: "论文评审",
        description: "多视角同行评审、复审、方法学聚焦与修改意见路线图。",
        entry: "academic-paper-reviewer/SKILL.md",
    },
    ResearchSkill {
        id: "academic-pipeline",
        name: "全流程科研管线",
        description: "从研究到定稿的完整流程、诚信核查与阶段性收口。",
        entry: "academic-pipeline/SKILL.md",
    },
    ResearchSkill {
        id: "deep-research",
        name: "深度研究",
        description: "研究问题、文献扫描、证据综合与系统综述式深研。",
        entry: "deep-research/SKILL.md",
    },
    ResearchSkill {
        id: "sr-screener",
        name: "系统综述筛选",
        description: "按纳入 / 排除标准筛选题录或全文，并处理复核与报告计数。",
        entry: "sr-screener/SKILL.md",
    },
];

pub fn list() -> Vec<ResearchSkill> {
    SKILLS.to_vec()
}

/// 模型提示里的技能索引：只放选择规则和入口，不整包塞进系统提示。
pub fn catalog_for_prompt() -> String {
    let mut catalog = String::from(
        "【内置科研技能包】\n下面是随应用分发的 Academic Research Skills。读者提出论文写作、\
         修改、评审、研究扫描、系统综述、筛选题录、引用检查等需求时，先用 load_research_skill \
         读取对应技能的 SKILL.md，再按其流程执行；读者明确选了某个技能时，必须先读那个技能。\
         技能文件提到的 references / templates / agents 等相对文件，也用 load_research_skill \
         按需读取；找不到就明说，不要假设 ~/.claude 或本仓库存在。技能目录：\n",
    );
    for skill in SKILLS {
        catalog.push_str(&format!(
            "- id={}：{}——{}（入口 {}）\n",
            skill.id, skill.name, skill.description, skill.entry
        ));
    }
    catalog
}

/// 面板选定技能后放进系统提示的强制段；id 不在目录里就返回空串。
pub fn active_skill_for_prompt(skill_id: Option<&str>) -> String {
    let Some(skill_id) = skill_id.map(str::trim).filter(|value| !value.is_empty()) else {
        return String::new();
    };
    let skill = SKILLS.iter().find(|skill| skill.id == skill_id);
    let Some(skill) = skill else {
        return String::new();
    };
    format!(
        "【当前技能】\n本轮由读者选定的「{}」启动。回答前先调用 load_research_skill，\
         skill_id=\"{}\"，读取 {}；再按该技能的流程执行。下面的工作流程仍然遵守。\n\n",
        skill.name, skill.id, skill.entry
    )
}

fn allowed_extension(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|value| value.to_str()),
        Some("md" | "json" | "tex")
    )
}

fn safe_file_at(root: &Path, relative_path: &str) -> Result<PathBuf, String> {
    let relative = Path::new(relative_path.trim());
    if relative.is_absolute() || relative.as_os_str().is_empty() {
        return Err("技能文件路径必须是非空的相对路径。".into());
    }
    if !allowed_extension(relative) {
        return Err("只允许读取技能包里的 .md / .json / .tex 文件。".into());
    }
    let resolved = root.join(relative).components().collect::<PathBuf>();
    let canonical_root = root
        .canonicalize()
        .map_err(|error| format!("找不到技能包：{error}"))?;
    let canonical_file = resolved
        .canonicalize()
        .map_err(|error| format!("技能文件不存在或无法读取：{error}"))?;
    if !canonical_file.starts_with(&canonical_root) {
        return Err("技能路径越界，已拒绝读取。".into());
    }
    Ok(canonical_file)
}

/// 在技能包根目录内读取一个相对路径。symlink 也被 canonicalize 拦住。
pub fn read_file_at(root: &Path, relative_path: &str) -> Result<String, String> {
    let path = safe_file_at(root, relative_path)?;
    let content = std::fs::read_to_string(path).map_err(|error| format!("读取失败：{error}"))?;
    Ok(content.chars().take(160_000).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn root() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::create_dir_all(dir.path().join("deep-research")).expect("dir");
        fs::write(dir.path().join("deep-research/SKILL.md"), "# Deep Research").expect("write");
        dir
    }

    #[test]
    fn catalog_lists_five_entrypoints_and_prompt_mentions_loader() {
        let skills = list();
        assert_eq!(skills.len(), 5);
        assert!(skills.iter().all(|skill| skill.entry.ends_with("SKILL.md")));
        let prompt = catalog_for_prompt();
        for skill in &skills {
            assert!(prompt.contains(&format!("id={}", skill.id)));
            assert!(prompt.contains(skill.entry));
        }
        assert!(prompt.contains("load_research_skill"));
        assert!(prompt.contains("不要假设 ~/.claude"));
    }

    #[test]
    fn active_skill_section_forces_the_selected_entry() {
        let prompt = active_skill_for_prompt(Some(" deep-research "));
        assert!(prompt.contains("【当前技能】"));
        assert!(prompt.contains("skill_id=\"deep-research\""));
        assert!(prompt.contains("deep-research/SKILL.md"));
        assert!(active_skill_for_prompt(None).is_empty());
        assert!(active_skill_for_prompt(Some("not-a-skill")).is_empty());
    }

    #[test]
    fn read_file_at_keeps_files_inside_the_root() {
        let dir = root();
        let content = read_file_at(dir.path(), "deep-research/SKILL.md").expect("read");
        assert!(content.contains("# Deep Research"));

        assert!(read_file_at(dir.path(), "../outside.md").is_err());
        assert!(read_file_at(dir.path(), "/etc/passwd").is_err());
        assert!(read_file_at(dir.path(), "deep-research/SKILL.exe").is_err());
    }
}
