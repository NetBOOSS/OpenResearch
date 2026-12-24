//! PDF 元数据识别（标题/作者/年份/页数）。
//!
//! 识别链路（每一步失败都静默降级，导入绝不因识别失败而中断）：
//! 1. PDF Info 字典（lopdf）：标题、作者、页数、创建年份；
//! 2. 首页文本规则（pdf-extract）：跳过 arXiv 戳/页码/URL 等噪声行后，
//!    取 Abstract 之前的首个"像标题"的行（多行标题自动合并）；
//! 3. 年份：arXiv 编号 → Info 创建日期 → 首页正则扫描（19xx/20xx）。
//!
//! 固化样例见 tests（tests/fixtures/ 下 5 篇真实英文论文）。

use std::path::Path;

/// 从 PDF 识别出的元数据，未识别出的字段留空。
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PaperMetadata {
    pub title: String,
    pub authors: String,
    pub year: Option<i64>,
    pub total_pages: Option<i64>,
}

/// 对一个 PDF 文件做元数据识别。永不失败：识别不出即留空。
pub fn extract_metadata(pdf_path: &Path) -> PaperMetadata {
    let mut meta = PaperMetadata::default();

    if let Ok(doc) = lopdf::Document::load(pdf_path) {
        apply_info_dict(&mut meta, &doc);
        meta.total_pages = page_count(&doc);
    }

    let first_page = first_page_text(pdf_path);
    if !first_page.is_empty() {
        // 年份优先级：arXiv 编号（首发年）→ Info 创建日期 → 首页扫描。
        meta.year = year_from_arxiv_stamp(&first_page)
            .or(meta.year)
            .or_else(|| year_from_text(&first_page));
        if meta.title.is_empty()
            && let Some(title) = title_from_text(&first_page)
        {
            if meta.authors.is_empty() {
                meta.authors = authors_from_text(&first_page, &title);
            }
            meta.title = title;
        }
    }
    meta
}

/// 把 Info 字典里的 Title/Author/CreationDate 填进 meta（有值才覆盖语义由调用方保证：meta 初始为空）。
fn apply_info_dict(meta: &mut PaperMetadata, doc: &lopdf::Document) {
    let info_dict = doc
        .trailer
        .get(b"Info")
        .ok()
        .and_then(|obj| obj.as_reference().ok())
        .and_then(|id| doc.get_object(id).ok())
        .and_then(|obj| obj.as_dict().ok());
    let Some(info) = info_dict else { return };

    if let Some(title) = info
        .get(b"Title")
        .ok()
        .and_then(pdf_string)
        .filter(|s| is_usable_title(s))
    {
        meta.title = title;
    }
    if let Some(author) = info
        .get(b"Author")
        .ok()
        .and_then(pdf_string)
        .filter(|s| !s.trim().is_empty())
    {
        meta.authors = author.trim().to_string();
    }
    if meta.year.is_none()
        && let Some(date) = info.get(b"CreationDate").ok().and_then(pdf_string)
    {
        meta.year = year_from_pdf_date(&date);
    }
}

/// 页数：Catalog → Pages → Count。
fn page_count(doc: &lopdf::Document) -> Option<i64> {
    let root = doc.trailer.get(b"Root").ok()?.as_reference().ok()?;
    let pages_ref = doc
        .get_object(root)
        .ok()?
        .as_dict()
        .ok()?
        .get(b"Pages")
        .ok()?
        .as_reference()
        .ok()?;
    doc.get_object(pages_ref)
        .ok()?
        .as_dict()
        .ok()?
        .get(b"Count")
        .ok()?
        .as_i64()
        .ok()
}

/// 提取首页文本（pdf-extract 输出以 \f 分页，取第一段）。
///
/// pdf-extract 对个别排版（如 Type3 字体缺 Widths）会直接 panic，
/// 捕获后按"识别失败"降级；同时临时静音 panic 输出，避免吓人的
/// 崩溃消息刷屏（识别失败在这套流程里是正常降级路径）。
fn first_page_text(pdf_path: &Path) -> String {
    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(|_| {}));
    let result = std::panic::catch_unwind(|| pdf_extract::extract_text(pdf_path));
    std::panic::set_hook(prev_hook);
    match result {
        Ok(Ok(text)) => text.split('\x0C').next().unwrap_or("").to_string(),
        _ => String::new(),
    }
}

/// 解码 PDF 字符串对象：ASCII/UTF-8 直取；UTF-16BE（FE FF 开头）手动解码。
fn pdf_string(obj: &lopdf::Object) -> Option<String> {
    let bytes = match obj {
        lopdf::Object::String(bytes, _) => bytes,
        _ => return None,
    };
    if bytes.len() >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF {
        let units: Vec<u16> = bytes[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_be_bytes(*pair))
            .collect();
        Some(String::from_utf16_lossy(&units))
    } else {
        String::from_utf8_lossy(bytes).into_owned().into()
    }
}

/// Info 标题是否可用：太短或明显是排版工具/预印本痕迹的一律不要。
fn is_usable_title(raw: &str) -> bool {
    let title = raw.trim();
    let lower = title.to_lowercase();
    title.chars().count() >= 4
        && !lower.contains("microsoft word")
        && !lower.contains("arxiv:")
        && !lower.contains("untitled")
        && !lower.ends_with(".tex")
        && !lower.ends_with(".doc")
        && !lower.ends_with(".docx")
        && !lower.ends_with(".indd")
}

/// 首页文本规则找标题：Abstract 之前、过滤噪声后的首个标题行（可合并小写开头的续行）。
/// 含逗号的行不作为标题候选——真正的标题行很少带逗号，而 license 声明、
/// 作者列表、单位信息几乎都带；宁可识别不出留空，不把噪声行当标题。
fn title_from_text(first_page: &str) -> Option<String> {
    let lines: Vec<&str> = first_page
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();

    let abstract_idx = lines
        .iter()
        .position(|line| {
            let lower = line.to_lowercase();
            lower == "abstract" || lower.starts_with("abstract") || lower.starts_with("摘")
        })
        .unwrap_or(lines.len().min(30));

    let mut merged: Option<String> = None;
    for line in lines.iter().take(abstract_idx) {
        if is_noise_line(line) || line.contains(',') || line.ends_with('.') {
            // 标题行不以句号结尾——句号结尾的行是正文/声明片段（如授权文本续行）。
            continue;
        }
        match &mut merged {
            None => merged = Some((*line).to_string()),
            Some(title) => {
                // 续行合并：标题行未以句读结尾，且满足其一——
                //   1) 下一行以小写开头（跨行标题常见形态）；
                //   2) 标题行以介词/连词收尾（"… for / of / and" 是强续行信号，续行不论大小写都并）。
                let open_ended = !title.ends_with(['.', '!', '?', ':']);
                let lower_title = title.to_lowercase();
                let ends_with_connector = TITLE_CONNECTOR_ENDINGS
                    .iter()
                    .any(|suffix| lower_title.ends_with(suffix));
                let continues = line.starts_with(|c: char| c.is_lowercase()) || ends_with_connector;
                if open_ended && continues {
                    title.push(' ');
                    title.push_str(line);
                } else {
                    break;
                }
            }
        }
        if merged.as_ref().is_some_and(|t| t.chars().count() >= 120) {
            break; // 合并过头了，标题不会这么长。
        }
    }
    merged.filter(|title| title.chars().count() >= 8)
}

/// arXiv 预印本戳、页码、URL/邮箱、版权/授权声明——都不能当标题。
fn is_noise_line(line: &str) -> bool {
    let lower = line.to_lowercase();
    lower.starts_with("arxiv:")
        || line.chars().all(|c| c.is_ascii_digit())
        || lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("www.")
        || (line.contains('@') && line.contains('.'))
        || line.chars().all(|c| !c.is_alphanumeric())
        || lower.starts_with("doi:")
        || LEGALESE_MARKERS.iter().any(|marker| lower.contains(marker))
}

/// 版权/授权声明里常见、而论文标题里几乎不会出现的词。
/// "inserted by the editor" 是 Springer 期刊模板的标题占位行。
const LEGALESE_MARKERS: &[&str] = &[
    "permission",
    "copyright",
    "hereby",
    "grants permission",
    "reproduce the",
    "licensed under",
    "creative commons",
    "inserted by the editor",
];

/// 标题跨行时，上一行以这些介词/连词收尾是强续行信号（带前导空格做整词匹配）。
const TITLE_CONNECTOR_ENDINGS: &[&str] = &[
    " for", " of", " and", " the", " in", " on", " with", " to", " from", " by", " at", " a",
    " an", " versus",
];

/// 作者兜底：跳过标题的全部组成行（跨行标题逐行比对），取其后的第一条非噪声行。
fn authors_from_text(first_page: &str, title: &str) -> String {
    let lines: Vec<&str> = first_page
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();

    for line in &lines {
        let lower = line.to_lowercase();
        // 属于标题的行（跨行标题的每一部分）先跳过，不锚定也不当作者。
        if *line == title || title.starts_with(line) || title.ends_with(line) {
            continue;
        }
        if lower.starts_with("abstract") {
            break;
        }
        // 句号结尾的行是正文/声明片段，也不会是作者行。
        if is_noise_line(line) || line.ends_with('.') || line.chars().count() < 4 {
            continue;
        }
        return (*line).to_string();
    }
    String::new()
}

/// 从 "arXiv:1706.03762v7 [cs.CL] ..." 戳提取年份（YYMM → 20YY）。
fn year_from_arxiv_stamp(text: &str) -> Option<i64> {
    let idx = text.find("arXiv:")?;
    let rest = &text[idx + 6..];
    let digits: String = rest
        .chars()
        .filter(|c| c.is_ascii_digit())
        .take(4)
        .collect();
    if digits.len() < 4 {
        return None;
    }
    let yy: i64 = digits[..2].parse().ok()?;
    let year = 2000 + yy;
    (1950..=2100).contains(&year).then_some(year)
}

/// PDF 日期 "D:20241231..." / "2024-12-31" → 年份。
fn year_from_pdf_date(date: &str) -> Option<i64> {
    let digits: String = date
        .chars()
        .filter(|c| c.is_ascii_digit())
        .take(4)
        .collect();
    if digits.len() < 4 {
        return None;
    }
    let year: i64 = digits.parse().ok()?;
    (1950..=2100).contains(&year).then_some(year)
}

/// 首页文本年份正则（等价实现）：首个合理的 19xx/20xx 四位数。
fn year_from_text(text: &str) -> Option<i64> {
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i + 4 <= chars.len() {
        if chars[i].is_ascii_digit()
            && chars[i + 1].is_ascii_digit()
            && chars[i + 2].is_ascii_digit()
            && chars[i + 3].is_ascii_digit()
        {
            let year: i64 = chars[i..i + 4].iter().collect::<String>().parse().ok()?;
            if (1950..=2100).contains(&year) {
                return Some(year);
            }
            i += 4;
        } else {
            i += 1;
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn fixture(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures")
            .join(name)
    }

    /// T2.4 验收：5 篇真实英文论文标题识别 ≥4（这里要求 5/5 固化）。
    #[test]
    fn extracts_titles_from_five_real_papers() {
        let expected = [
            ("1406.2661.pdf", "Generative Adversarial Nets"),
            (
                "1810.04805.pdf",
                "BERT: Pre-training of Deep Bidirectional Transformers for Language Understanding",
            ),
            (
                "1512.03385.pdf",
                "Deep Residual Learning for Image Recognition",
            ),
            ("1706.03762.pdf", "Attention Is All You Need"),
            (
                "1412.6980.pdf",
                "Adam: A Method for Stochastic Optimization",
            ),
        ];
        let mut recognized = 0;
        for (file, want_title) in expected {
            let meta = extract_metadata(&fixture(file));
            assert_eq!(meta.title, want_title, "title mismatch for {file}");
            assert!(
                !meta.authors.is_empty(),
                "authors should be extracted for {file}"
            );
            recognized += 1;
        }
        assert!(
            recognized >= 4,
            "acceptance requires >= 4/5, got {recognized}"
        );
    }

    #[test]
    fn extracts_year_and_page_count_from_fixtures() {
        let cases = [
            ("1406.2661.pdf", Some(2014), Some(9)),
            ("1810.04805.pdf", Some(2018), Some(16)),
            ("1512.03385.pdf", Some(2015), Some(12)),
            ("1706.03762.pdf", Some(2017), Some(15)),
            ("1412.6980.pdf", Some(2014), Some(15)),
        ];
        for (file, year, pages) in cases {
            let meta = extract_metadata(&fixture(file));
            assert_eq!(meta.year, year, "year mismatch for {file}");
            assert_eq!(meta.total_pages, pages, "page count mismatch for {file}");
        }
    }

    #[test]
    fn info_title_rejects_tool_and_stamp_artifacts() {
        assert!(!is_usable_title("Microsoft Word - main.tex"));
        assert!(!is_usable_title("arXiv:1706.03762v7"));
        assert!(!is_usable_title("untitled"));
        assert!(!is_usable_title("ab"));
        assert!(is_usable_title("Attention Is All You Need"));
    }

    #[test]
    fn title_from_text_merges_wrapped_lines_and_skips_noise() {
        let text = "arXiv:1706.03762v7 [cs.CL] 10 Sep 2024\n\
                    A Study of Deep\n\
                    residual structures\n\
                    in image recognition\n\
                    12\n\
                    https://example.com\n\
                    Abstract\n\
                    We study deep residual structures.";
        let title = title_from_text(text).expect("title");
        assert_eq!(
            title,
            "A Study of Deep residual structures in image recognition"
        );
    }

    #[test]
    fn title_from_text_merges_uppercase_continuation_after_connector() {
        // 上一行以介词收尾时，续行即使大写开头也要合并。
        let text = "BERT: Pre-training of Deep Bidirectional Transformers for\n\
                    Language Understanding\n\
                    Abstract\n\
                    Body.";
        assert_eq!(
            title_from_text(text).as_deref(),
            Some(
                "BERT: Pre-training of Deep Bidirectional Transformers for Language Understanding"
            )
        );
    }

    #[test]
    fn title_from_text_ignores_license_and_comma_lines() {
        let text = "Provided proper attribution is provided, Google hereby grants permission to\n\
                    reproduce the tables and figures.\n\
                    scholarly works.\n\
                    Attention Is All You Need\n\
                    Abstract\n\
                    Body.";
        assert_eq!(
            title_from_text(text).as_deref(),
            Some("Attention Is All You Need")
        );
    }

    #[test]
    fn title_from_text_returns_none_without_usable_line() {
        assert_eq!(title_from_text("Abstract\nOnly body text here."), None);
        assert_eq!(title_from_text(""), None);
    }

    #[test]
    fn year_regex_ignores_implausible_numbers() {
        assert_eq!(year_from_text("in 1899 and 2150 nothing matches"), None);
        assert_eq!(year_from_text("published in 2021"), Some(2021));
        assert_eq!(
            year_from_arxiv_stamp("arXiv:1412.6980v9 30 Jan 2015"),
            Some(2014)
        );
        assert_eq!(year_from_pdf_date("D:20241231235959"), Some(2024));
        assert_eq!(year_from_pdf_date("D:9"), None);
    }

    #[test]
    fn pdf_string_decodes_utf16be() {
        let encoded: Vec<u8> = std::iter::once(0xFEu8)
            .chain(std::iter::once(0xFFu8))
            .chain("标题".chars().flat_map(|c| (c as u16).to_be_bytes()))
            .collect();
        assert_eq!(
            pdf_string(&lopdf::Object::String(
                encoded,
                lopdf::StringFormat::Literal
            ))
            .as_deref(),
            Some("标题")
        );
    }
}
