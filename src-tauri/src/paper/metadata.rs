//! PDF 元数据识别（标题/作者/年份/页数）。
//!
//! 识别链路：PDF Info 字典 → 首页文本规则补全 → 年份正则。
//! 任何一步失败都静默降级（对应字段留空），导入绝不因识别失败而中断。
//! 具体实现在 T2.4 完成；导入服务（T2.3）依赖本模块的返回值。

use std::path::Path;

/// 从 PDF 识别出的元数据，未识别出的字段留空。
#[derive(Debug, Default, Clone)]
pub struct PaperMetadata {
    pub title: String,
    pub authors: String,
    pub year: Option<i64>,
    pub total_pages: Option<i64>,
}

/// 对一个 PDF 文件做元数据识别。永不失败：识别不出即留空。
pub fn extract_metadata(_pdf_path: &Path) -> PaperMetadata {
    // T2.4 实现：lopdf 读 Info 字典 + pdf-extract 首页文本规则 + 年份正则。
    PaperMetadata::default()
}
