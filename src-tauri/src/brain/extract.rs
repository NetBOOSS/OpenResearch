//! 抽取件里的纯函数侧：分段、提示词、回复解析、归一。
//!
//! 全部无副作用，方便单测；真正发起模型调用与落库的组合在 [`super`] 的运行件里。

use crate::llm::ChatMessage;
use crate::paper::pages::PageTextRecord;
use serde::Serialize;
use sha2::{Digest, Sha256};

/// 一段抽取输入。`no` 是全篇统一编号（1 起），`page` 是它所属的页码。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Segment {
    pub no: i64,
    pub page: i64,
    pub text: String,
}

/// 分段的默认目标长度（字符数）。段落按空行切开后向目标长度凑段；
/// 超长段落按句子硬切，分段不跨页。
pub const SEGMENT_TARGET_CHARS: usize = 2800;

/// 单段硬上限：一段再长也按这个尺寸切成多段，避免请求过大。
pub const SEGMENT_MAX_CHARS: usize = 4200;

/// 把页级文本缓存切成抽取分段。
///
/// 规则：段内按空行分块（`paper_pages` 的文本由前端规整管线回传，段落以空行分隔）；
/// 逐块向目标长度凑，凑不下就开新段；单块超过硬上限时按句子边界硬切；**分段不跨页**，
/// 保证每段的页码出处是精确的。段号全篇连续递增。
pub fn segment_pages(pages: &[PageTextRecord], target_chars: usize) -> Vec<Segment> {
    let mut segments = Vec::new();
    let mut no: i64 = 0;
    walk_segments(pages, target_chars, |page, _start, _end, text| {
        push_segment(&mut segments, &mut no, page, text)
    });
    segments
}

/// 一个抽取段在页文本里的范围（五期 E-2，P5E2/F1 的归节要用）：偏移是这一页规整页文本里的
/// 字节下标（`page.text` 的切片下标），`end` 不含。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentSpan {
    pub no: i64,
    pub page: i64,
    pub start: usize,
    pub end: usize,
}

/// 与 [`segment_pages`] 同一次切分，只是报出每段在页文本里的范围（段号一一对应）。
/// 脉络页把关系按「来源段所在的块」归到节里，要的就是这个范围（命令 kg_segment_spans）。
pub fn segment_spans(pages: &[PageTextRecord], target_chars: usize) -> Vec<SegmentSpan> {
    let mut spans = Vec::new();
    let mut no: i64 = 0;
    walk_segments(pages, target_chars, |page, start, end, _text| {
        no += 1;
        spans.push(SegmentSpan {
            no,
            page,
            start,
            end,
        })
    });
    spans
}

/// 切分的本体：对每个切出来的段回调一次（页码、它在页文本里的起止、段的文本）。
/// [`segment_pages`] 与 [`segment_spans`] 都从它走，两边的段号与切法不会各走各的。
///
/// 凑段的代码与改造前（只有 `segment_pages` 的那一版）逐行相同，只是多记了每个段的范围；
/// 测试里 `segment_pages_matches_the_pre_refactor_cut` 拿旧实现做差分。
fn walk_segments(
    pages: &[PageTextRecord],
    target_chars: usize,
    mut emit: impl FnMut(i64, usize, usize, &str),
) {
    for page in pages {
        let text = page.text.as_str();
        // 当前正在凑的那一段落在页文本里的 [from, to)：第一块的开头到最后一块的结尾。
        let (mut from, mut to) = (0usize, 0usize);
        // 一段凑完了：报出它的范围（两头去掉空白）和文本。
        let mut flush = |current: &str, from: usize, to: usize| {
            let raw = &text[from..to];
            let start = from + raw.len() - raw.trim_start().len();
            let end = from + raw.trim_end().len();
            emit(page.page_no, start, end, current);
        };
        let mut current = String::new();
        for (start, end, block) in paragraph_blocks_with_offsets(text) {
            if !current.is_empty() && current.chars().count() + block.chars().count() > target_chars
            {
                flush(&current, from, to);
                current.clear();
            }
            if block.chars().count() > SEGMENT_MAX_CHARS {
                // 超长块（如整页表格被抽成一段）：按句子硬切后逐片入段。
                let mut piece_start = start;
                for piece in hard_split(block, target_chars) {
                    if !current.is_empty() {
                        flush(&current, from, to);
                        current.clear();
                    }
                    from = piece_start;
                    to = piece_start + piece.len();
                    current.push_str(&piece);
                    piece_start = to;
                }
                continue;
            }
            if current.is_empty() {
                from = start;
            } else {
                current.push_str("\n\n");
            }
            current.push_str(block);
            to = end;
        }
        if !current.is_empty() {
            flush(&current, from, to);
        }
    }
}

/// 按空行切块，去掉首尾空白，空块丢弃；连同每块在原文里的起止下标（去首尾空白后的范围）。
fn paragraph_blocks_with_offsets(text: &str) -> Vec<(usize, usize, &str)> {
    let mut blocks = Vec::new();
    let mut at = 0;
    for part in text.split("\n\n") {
        let start = at + part.len() - part.trim_start().len();
        let end = at + part.trim_end().len();
        let block = &text[start..end];
        if !block.is_empty() {
            blocks.push((start, end, block));
        }
        at += part.len() + 2;
    }
    blocks
}

/// 在句子边界把超长块切成不超过 `limit` 字符的片段；单句仍超限（无标点长串）时按字符硬切。
fn hard_split(block: &str, limit: usize) -> Vec<String> {
    let mut pieces = Vec::new();
    let mut current = String::new();
    for sentence in split_sentences(block) {
        if !current.is_empty() && current.chars().count() + sentence.chars().count() > limit {
            pieces.push(std::mem::take(&mut current));
        }
        current.push_str(&sentence);
    }
    if !current.is_empty() {
        pieces.push(current);
    }
    pieces
        .into_iter()
        .flat_map(|piece| {
            if piece.chars().count() <= limit {
                return vec![piece];
            }
            let chars: Vec<char> = piece.chars().collect();
            chars.chunks(limit).map(|chunk| chunk.iter().collect()).collect()
        })
        .collect()
}

/// 按中英句末标点切句，标点留在句内。
fn split_sentences(text: &str) -> Vec<String> {
    let mut sentences = Vec::new();
    let mut current = String::new();
    for ch in text.chars() {
        current.push(ch);
        if matches!(ch, '.' | '!' | '?' | '。' | '！' | '？') {
            sentences.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        sentences.push(current);
    }
    sentences
}

fn push_segment(segments: &mut Vec<Segment>, no: &mut i64, page: i64, text: &str) {
    *no += 1;
    segments.push(Segment {
        no: *no,
        page,
        text: text.trim().to_string(),
    });
}

/// 一篇文献的内容指纹：各页文本哈希再哈希。页文本任何一页变了，指纹就变。
pub fn content_fingerprint(pages: &[PageTextRecord]) -> String {
    let mut hasher = Sha256::new();
    for page in pages {
        hasher.update(page.page_no.to_le_bytes());
        hasher.update(sha256_hex(page.text.as_bytes()).as_bytes());
    }
    hex(&hasher.finalize())
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

fn hex(digest: &[u8]) -> String {
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// 抽取提示词（M1 成本压缩版：系统段约为 spike 时的一半，输出用短键与一位小数，
/// 实测每篇 token 较 spike 降四成上下——读数见 P4M1 报告）。谓词约束成中文短词，
/// 是归一表能生效的前提；引用编号不当实体的约束是噪声过滤的 prompt 侧一半。
pub fn build_messages(paper_title: &str, segment: &Segment) -> Vec<ChatMessage> {
    vec![
        ChatMessage::system(concat!(
            "从文献片段抽取知识图谱三元组，只输出紧凑 JSON。规则：",
            "实体=片段中出现的方法/模型/数据集/指标/任务/概念，保留原文写法；",
            "谓词=不超过 6 字的中文动词（如 提出、使用、基于、属于、包含、解决、扩展、优于、评估于、训练于）；",
            "只抽片段明确支持的事实；每段最多 12 条，优先核心方法间的关系；",
            "Table/Figure/Equation/Section 编号、页码、脚注标记不是实体；",
            "英文实体附中文译名（zs/zo，学术名词按通行译法；实体本身是中文则留空 \"\")。",
            "输出格式（紧凑、无空格换行、c 一位小数）：",
            "{\"t\":[{\"s\":\"实体\",\"zs\":\"中文译名\",\"p\":\"谓词\",\"o\":\"实体\",\"zo\":\"中文译名\",\"c\":0.9}]}"
        )),
        ChatMessage::user(format!(
            "《{paper_title}》{}段/{}页：\n{}",
            segment.no, segment.page, segment.text
        )),
    ]
}

/// 引用噪声的头词（编号坐标）：表、图、节、式、附录、算法、脚注、章、页。
const REFERENCE_HEADS: [&str; 21] = [
    "table",
    "tables",
    "figure",
    "figures",
    "fig",
    "figs",
    "section",
    "sec",
    "eq",
    "eqs",
    "equation",
    "equations",
    "appendix",
    "appendices",
    "algorithm",
    "algorithms",
    "alg",
    "footnote",
    "chapter",
    "page",
    "pp",
];

/// 编号了的陈述（五期 B1/B2，owner 反馈 8 顺手项）：Proposition / Theorem / Lemma / Definition
/// 加编号，同样是文献内部的引用坐标。不带编号的词组（Theorem proving）是真实体，不受影响。
const STATEMENT_HEADS: [&str; 8] = [
    "proposition",
    "propositions",
    "theorem",
    "theorems",
    "lemma",
    "lemmas",
    "definition",
    "definitions",
];

/// 引用噪声判定（M1，spike 遗留）：Table 4、Fig. 3a、Figure 12、Section 2.1、
/// Eq. (5)、Appendix A、Algorithm 2、页码/式号这类「文献内部坐标」不当实体；
/// Proposition 3、Theorem 1、Lemma 2.1、Definition 5 这类编号了的陈述同理。
/// 纯数字（页码、年份单独出现）也算。单靠规则放过真实体（如 Lou Seal）。
pub fn is_reference_noise(entity: &str) -> bool {
    noise_rule(entity, |head, tail| {
        is_numbered_coordinate(head, tail) || is_numbered_statement(head, tail)
    })
}

/// 判定主体：纯数字、裸单字母直接算；否则切成「头词 + 尾巴」，是不是编号交给 `numbered`
/// （新旧两版规则各自给，回归测试里对夹具逐条比对）。
fn noise_rule(entity: &str, numbered: impl Fn(&str, &str) -> bool) -> bool {
    // 纯数字（页码、年份单独出现）：去掉全部空白后判断。
    let compact: String = entity
        .trim()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    if compact.is_empty() {
        return true;
    }
    if compact.chars().all(|c| c.is_ascii_digit()) {
        return true; // 42 / 2014
    }
    // 单个 ASCII 字母（M4 收官轮）：全库已抽数据里 top 实体还有 R（13 次）、M（5 次）
    // 这类「裸单字母符号」——在正文里是数学记号，当图节点没有辨识度。
    // 多字母缩写（H-GBF、GBF）不受影响。
    if compact.chars().count() == 1 && compact.chars().all(|c| c.is_ascii_alphabetic()) {
        return true;
    }
    // 头词 + 号码：按第一处空白切开（保留内部空白，"Appendix A" 才切得开）。
    let normalized: String = entity.split_whitespace().collect::<Vec<_>>().join(" ");
    let lower = normalized.to_lowercase();
    let (head, tail) = match lower.split_once(' ') {
        Some((head, tail)) => (head.trim_end_matches('.').to_string(), tail.to_string()),
        None => {
            // 没空白（"table4"/"fig3"）：按字母前缀切。
            let compact_lower = compact.to_lowercase();
            let head_len = compact_lower
                .chars()
                .take_while(|c| c.is_ascii_alphabetic())
                .count();
            if head_len == 0 || head_len == compact_lower.chars().count() {
                return false; // 纯数字已查过；纯单词放过
            }
            (
                compact_lower[..head_len].to_string(),
                compact_lower[head_len..].to_string(),
            )
        }
    };
    numbered(&head, &tail)
}

/// 原有的编号坐标：头词在表里，尾巴是个号码（4、2.1、(3)、IV、a）。
fn is_numbered_coordinate(head: &str, tail: &str) -> bool {
    REFERENCE_HEADS.contains(&head) && tail_is_number(tail, false)
}

/// 编号了的陈述：头词是 Proposition / Theorem / Lemma / Definition，尾巴以号码开头，
/// 后面可以跟着括注里的标题（「Proposition 3 (Hard support collapse)」）。
fn is_numbered_statement(head: &str, tail: &str) -> bool {
    STATEMENT_HEADS.contains(&head) && tail_is_number(tail, true)
}

/// 尾巴只允许 数字/小写字母/点/横线/逗号/括号（陈述类还允许空格，留给括注里的标题），
/// 且要么带数字（4、2.1、(3)），要么是 ≤4 个小写字母（罗马数字 IV、单字母后缀 a）。
fn tail_is_number(tail: &str, allow_title: bool) -> bool {
    let chars_ok = tail.chars().all(|c| {
        c.is_ascii_digit()
            || c.is_ascii_lowercase()
            || matches!(c, '.' | '-' | ',' | '(' | ')')
            || (allow_title && c == ' ')
    });
    let has_digit = tail.chars().any(|c| c.is_ascii_digit());
    let short_letters = tail.len() <= 4 && tail.chars().all(|c| c.is_ascii_lowercase());
    chars_ok && (has_digit || short_letters)
}

/// 解析出的一条三元组（出处由调用方按段号补上）。
#[derive(Debug, Clone, PartialEq)]
pub struct ParsedTriple {
    pub subject: String,
    pub predicate: String,
    pub object: String,
    pub confidence: f64,
    /// 主语实体的中文译名（模型没给 / 本身是中文时为空串）。
    pub subject_zh: String,
    /// 宾语实体的中文译名。
    pub object_zh: String,
}

/// 模型回复解析的失败计数：跳过了几条不合格的条目（含被引用噪声过滤拦下的）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParseReport {
    pub parsed: usize,
    pub skipped: usize,
    /// 其中被引用噪声规则拦下的条目数（Table/Figure/式号一类不当实体）。
    pub noise: usize,
}

/// 解析模型回复里的三元组。容忍前后缀解释文字与 Markdown 代码块围栏；
/// 键名两头都认：M1 起的短键（`t/s/p/o/c`）与 spike 时的长键（`triples/subject/...`）。
/// 字段缺失、实体为空、自环、引用噪声实体的条目跳过并计数。
pub fn parse_triples(reply: &str) -> (Vec<ParsedTriple>, ParseReport) {
    let Some(value) = extract_json(reply) else {
        return (Vec::new(), ParseReport::default());
    };
    let items = value
        .get("t")
        .or_else(|| value.get("triples"))
        .and_then(|triples| triples.as_array())
        .cloned()
        .or_else(|| value.as_array().cloned())
        .unwrap_or_default();

    let mut triples = Vec::new();
    let mut report = ParseReport::default();
    for item in items {
        let field = |names: [&str; 2]| clean_field(names.iter().find_map(|n| item.get(*n).and_then(Value::as_str)));
        let (Some(subject), Some(predicate), Some(object)) =
            (field(["s", "subject"]), field(["p", "predicate"]), field(["o", "object"]))
        else {
            report.skipped += 1;
            continue;
        };
        if normalize_entity(&subject) == normalize_entity(&object) {
            report.skipped += 1;
            continue;
        }
        if is_reference_noise(&subject) || is_reference_noise(&object) {
            report.skipped += 1;
            report.noise += 1;
            continue;
        }
        let confidence = item
            .get("c")
            .or_else(|| item.get("confidence"))
            .or_else(|| item.get("conf"));
        // 中文译名（五期 UX1/G3）：zs/zo 短键；兜底认 name_zh（模型偶尔写全键）。
        let zh = |keys: [&str; 2]| -> String {
            keys.iter()
                .find_map(|key| item.get(*key).and_then(Value::as_str))
                .map(|text| text.trim().to_string())
                .filter(|text| !text.is_empty())
                .unwrap_or_default()
        };
        triples.push(ParsedTriple {
            subject,
            predicate,
            object,
            confidence: clamp_confidence(confidence),
            subject_zh: zh(["zs", "name_zh"]),
            object_zh: zh(["zo", "object_zh"]),
        });
    }
    report.parsed = triples.len();
    (triples, report)
}

use serde_json::Value;

/// 从回复文本里挖出 JSON：先整串，再去掉 ``` 围栏，再退到首个 `{`/`[` 到末个 `}`/`]` 的子串。
fn extract_json(reply: &str) -> Option<Value> {
    let trimmed = reply.trim();
    let unfenced = strip_code_fence(trimmed);
    let candidates = [Some(unfenced.trim().to_string()), first_last_brackets(unfenced)]
        .into_iter()
        .flatten();
    for candidate in candidates {
        if let Ok(value) = serde_json::from_str::<Value>(&candidate) {
            return Some(value);
        }
    }
    None
}

/// 去掉 Markdown 代码块围栏（```json … ```）；没有围栏则原样返回。
fn strip_code_fence(text: &str) -> &str {
    let Some(start) = text.find("```") else {
        return text;
    };
    let after_open = &text[start + 3..];
    // 跳过开栏行（可能是 json、jsonc 或空）。
    let body_start = after_open.find('\n').map(|n| n + 1).unwrap_or(0);
    let body = &after_open[body_start..];
    let end = body.rfind("```").unwrap_or(body.len());
    body[..end].trim()
}

/// 首个 `{`/`[` 到末个 `}`/`]` 的子串（模型爱在 JSON 前后加说明文字时的退路）。
fn first_last_brackets(text: &str) -> Option<String> {
    let start = text.find(['{', '['])?;
    let end = text.rfind(['}', ']'])?;
    if end <= start {
        return None;
    }
    Some(text[start..=end].to_string())
}

/// 字段清洗：去掉首尾引号、句末标点与空白；内部空白折叠成单空格。
fn clean_field(raw: Option<&str>) -> Option<String> {
    let raw = raw?.trim();
    let raw = raw
        .trim_matches(|c: char| c == '"' || c == '\'' || c == '`')
        .trim();
    let cleaned: String = raw
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_end_matches(['.', '。', ';', '；', ','])
        .trim()
        .to_string();
    if cleaned.is_empty() || cleaned.contains('\n') || cleaned.chars().count() > 80 {
        return None;
    }
    Some(cleaned)
}

fn clamp_confidence(value: Option<&Value>) -> f64 {
    let raw = value
        .and_then(Value::as_f64)
        .or_else(|| value.and_then(Value::as_str).and_then(|s| s.parse().ok()))
        .unwrap_or(0.5);
    raw.clamp(0.0, 1.0)
}

/// 谓词同义归一表：键是归一形式，值是会归到它的同义词（含英文常见写法）。
/// 匹配前先做基础归一（去空白、ASCII 小写），表里只写精确同义词。
const PREDICATE_SYNONYMS: &[(&str, &[&str])] = &[
    ("使用", &["采用", "利用", "应用", "运用", "借助", "uses", "used"]),
    ("提出", &["介绍", "呈现", "给出", "提议", "proposes", "proposed", "introduces", "presents"]),
    ("基于", &["建立在", "构建于", "依赖于", "based on", "builds on"]),
    ("属于", &["是", "为", "是一种", "is a", "is an"]),
    ("包含", &["包括", "含有", "组成", "includes", "consists of"]),
    ("实现", &["达到", "做到", "achieves"]),
    ("优于", &["超过", "好于", "胜过", "outperforms", "surpasses"]),
    ("评估", &["测评", "评测", "检验", "evaluates"]),
    ("解决", &["处理", "应对", "缓解", "addresses", "solves"]),
    ("扩展", &["推广", "泛化", "extends", "generalizes"]),
    ("训练于", &["trained on"]),
    ("评估于", &["tested on", "评分于", "scored on"]),
    // M2 扩充（依据 M1 两篇实际输出的谓词全表，见 P4M2 报告）：只收语义同义的。
    ("用于", &["适用", "适用于", "used for", "applied to"]),
    ("需要", &["要求", "requires"]),
    ("表示", &["表达", "表征为", "denotes"]),
    ("产生", &["生成", "generates"]),
    ("构建", &["构造", "constructs"]),
    ("提供", &["给予", "provides"]),
    ("表明", &["指出", "indicates"]),
    ("移除", &["丢弃", "去除", "removes"]),
    ("转换", &["转化为", "转换为"]),
];

/// 同一批实体内的轻量归并表（M2 T2，规则 + 单测，不改语义）：
///
/// 1. **单复数**：`xs` 与 `x` 同时在批内、`x` ≥4 字符 → `xs` 折到 `x`。
///    存在性护栏保证 `boxes` 不会折成不存在的 `boxe`。
/// 2. **抄写缺字**：短名是长名的子序列、长名只多 ≤2 字符、短名 ≥10 字符 →
///    短名折到长名（长名多半是拼写完整的那个）。长度护栏挡住 `facts ⊂ facts-core`、
///    `posterior ⊂ posterior-π-r` 一类短名假阳性。实测抓到
///    「Dempster–Shaf(eration) valuation network」这种抄掉两个字母的变体。
///
/// 规则 1 先跑，折过的名字不再进规则 2（`supportregions` 已折走，不会再反向
/// 把 `supportregion` 折回去）。返回 norm → 归并目标 的映射（不含自身映射）。
pub fn entity_fold_map(norms: &[String]) -> std::collections::HashMap<String, String> {
    use std::collections::{HashMap, HashSet};

    let mut folds: HashMap<String, String> = HashMap::new();
    let mut live: HashSet<&String> = norms.iter().collect();

    // 规则 1：单复数。
    for norm in norms {
        let count = norm.chars().count();
        if norm.ends_with('s') && count >= 5 {
            let stripped: String = norm.chars().take(count - 1).collect();
            if stripped.chars().count() >= 4 && live.contains(&stripped) {
                folds.insert(norm.clone(), stripped);
            }
        }
    }
    for folded in folds.keys() {
        live.remove(folded);
    }

    // 规则 2：抄写缺字（按前 6 字符分桶，桶内两两比）。
    let mut buckets: HashMap<String, Vec<&String>> = HashMap::new();
    for norm in &live {
        if norm.chars().count() >= 10 {
            let prefix: String = norm.chars().take(6).collect();
            buckets.entry(prefix).or_default().push(norm);
        }
    }
    for mut bucket in buckets.into_values() {
        bucket.sort(); // 决定论：同样的输入永远得到同样的归并表。
        for short in &bucket {
            for long in &bucket {
                if short == long {
                    continue;
                }
                let (ls, ll) = (short.chars().count(), long.chars().count());
                if ls < ll && ll - ls <= 2 && is_subsequence(short, long) {
                    folds
                        .entry((*short).clone())
                        .or_insert_with(|| (*long).clone());
                }
            }
        }
    }

    // 路径压缩：a→b、b→c 时 a 直接折到 c。
    let resolve = |start: &str| -> String {
        let mut current = start.to_string();
        let mut hops = 0;
        while let Some(next) = folds.get(&current) {
            current = next.clone();
            hops += 1;
            if hops > 8 {
                break; // 规则上构不成环，防御性兜底。
            }
        }
        current
    };
    folds
        .keys()
        .cloned()
        .map(|key| {
            let target = resolve(&key);
            (key, target)
        })
        .collect()
}

/// `short` 的字符按顺序都出现在 `long` 里（子序列）。
fn is_subsequence(short: &str, long: &str) -> bool {
    let mut rest = long.chars();
    short.chars().all(|c| rest.any(|l| l == c))
}

/// 谓词归一：去首尾空白、ASCII 转小写、空白折叠；含中日韩字符时去净空白
///（中文谓词不该有空格），纯 ASCII 保留单词间单空格。再查同义表，表外原样返回。
pub fn normalize_predicate(predicate: &str) -> String {
    let lower = predicate.trim().to_lowercase();
    let collapsed = lower.split_whitespace().collect::<Vec<_>>().join(" ");
    let base = if collapsed.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)) {
        collapsed.chars().filter(|c| !c.is_whitespace()).collect()
    } else {
        collapsed
    };
    for (canonical, synonyms) in PREDICATE_SYNONYMS {
        if base == *canonical || synonyms.iter().any(|s| base == *s) {
            return (*canonical).to_string();
        }
    }
    base
}

/// 实体归一名（去重键）：全角折半角、小写、只留字母数字与中日韩字符、去空白。
/// 例：「R-GCN」「RGCN」「ｒ－ｇｃｎ」（全角）都归到 `rgcn`。
pub fn normalize_entity(name: &str) -> String {
    name.chars()
        .filter_map(|c| {
            // 全角 ASCII（Ｕ+FF01..=FF5E）折成半角：常见于模型抄写实体时混入全角字符。
            let c = if ('\u{ff01}'..='\u{ff5e}').contains(&c) {
                char::from_u32(c as u32 - 0xfee0).unwrap_or(c)
            } else {
                c
            };
            let lower = c.to_lowercase().next().unwrap_or(c);
            if lower.is_ascii_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(&lower) {
                Some(lower)
            } else {
                None
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(no: i64, text: &str) -> PageTextRecord {
        PageTextRecord {
            page_no: no,
            text: text.into(),
        }
    }

    #[test]
    fn segmentation_groups_paragraphs_within_a_page() {
        let para = |n: usize| format!("段落{n}。{}", "内容".repeat(120));
        let text = format!("{}\n\n{}\n\n{}", para(1), para(2), para(3));
        // 目标长度放得下前两段、放不下第三段：切成两段，段号连续、页码正确。
        let target = para(1).chars().count() + para(2).chars().count() + 10;
        let segments = segment_pages(&[page(4, &text)], target);
        assert_eq!(segments.len(), 2, "{segments:?}");
        assert_eq!(segments[0].no, 1);
        assert_eq!(segments[0].page, 4);
        assert!(segments[0].text.contains("段落1"));
        assert!(segments[0].text.contains("段落2"));
        assert!(segments[1].text.contains("段落3"));
        assert!(!segments[1].text.contains("段落1"));
        assert_eq!(segments[1].no, 2);
    }

    #[test]
    fn segmentation_never_crosses_pages_and_numbers_continue() {
        let short = "短页内容。";
        let segments = segment_pages(&[page(1, short), page(2, short)], 2800);
        assert_eq!(segments.len(), 2, "每页各自成段");
        assert_eq!((segments[0].no, segments[0].page), (1, 1));
        assert_eq!((segments[1].no, segments[1].page), (2, 2));
    }

    #[test]
    fn oversized_single_paragraph_is_hard_split_at_sentences() {
        let sentence = "This is one sentence about method X. ";
        let long = sentence.repeat(400); // ~13k 字符，远超硬上限
        let segments = segment_pages(&[page(1, &long)], 2800);
        assert!(segments.len() >= 3, "应当被切成多段：{}", segments.len());
        for segment in &segments {
            assert!(
                segment.text.chars().count() <= 4200,
                "每段不超过硬上限：{}",
                segment.text.chars().count()
            );
        }
    }

    /// 改造前的 `segment_pages`（main 上那一版，语句逐行照抄；`hard_split`、`split_sentences`、
    /// `push_segment` 三个帮手没改过，直接用）：拿它给共享切分做差分。
    fn legacy_segment_pages(pages: &[PageTextRecord], target_chars: usize) -> Vec<Segment> {
        let mut segments = Vec::new();
        let mut no: i64 = 0;
        for page in pages {
            let blocks: Vec<String> = page
                .text
                .split("\n\n")
                .map(str::trim)
                .filter(|block| !block.is_empty())
                .map(str::to_string)
                .collect();
            let mut current = String::new();
            for block in blocks {
                if !current.is_empty() && current.chars().count() + block.chars().count() > target_chars
                {
                    push_segment(&mut segments, &mut no, page.page_no, &current);
                    current.clear();
                }
                if block.chars().count() > SEGMENT_MAX_CHARS {
                    for piece in hard_split(&block, target_chars) {
                        if !current.is_empty() {
                            push_segment(&mut segments, &mut no, page.page_no, &current);
                            current.clear();
                        }
                        current.push_str(&piece);
                    }
                    continue;
                }
                if !current.is_empty() {
                    current.push_str("\n\n");
                }
                current.push_str(&block);
            }
            if !current.is_empty() {
                push_segment(&mut segments, &mut no, page.page_no, &current);
            }
        }
        segments
    }

    /// 差分（P5E2/F1）：抽取分段改走共享切分之后，切出来的段与改造前逐字相同——
    /// 抽取的输入一个字都不能变，变的只有「顺便记下每段的范围」。
    #[test]
    fn segment_pages_matches_the_pre_refactor_cut() {
        let para = |n: usize| format!("段落{n}。{}", "内容".repeat(40));
        let pages = vec![
            page(1, &format!("  {}\n\n{}\n\n{}  ", para(1), para(2), para(3))),
            page(2, &"This is one sentence about X. ".repeat(400)),
            page(3, &format!("{}\n\n\n\n{}\n\n \n{}\n\n", para(11), para(12), para(13))),
            page(4, &format!("{}\n\n{}", para(21), "很".repeat(5000))),
            page(5, ""),
            page(6, "短页。"),
            page(7, &format!("{}\n\n{}", para(31), para(32))),
        ];
        // 目标长度凑着「刚好卡在把块间空行算进去 / 不算进去会切得不一样」的边界（270、271）。
        let mut compared = 0;
        for target in [1usize, 50, 150, 180, 270, 271, 1000, 2800, usize::MAX] {
            let actual = segment_pages(&pages, target);
            assert_eq!(
                actual,
                legacy_segment_pages(&pages, target),
                "目标长度 {target}"
            );
            compared += actual.len();
        }
        assert!(compared > 300, "夹具要切出足够多的段：{compared}");
    }

    /// 五期 E-2（P5E2/F1）：segment_spans 与 segment_pages 是同一次切分——段号、页码一一对应；
    /// 每个范围盖住那一段的文本（块之间多出来的空行不算），两头落在段落自己的头尾上；
    /// 同一页的范围按顺序排、互不重叠。
    #[test]
    fn segment_spans_match_the_segments() {
        let para = |n: usize| format!("段落{n}。{}", "内容".repeat(40));
        let text1 = format!("  {}\n\n{}\n\n{}  ", para(1), para(2), para(3));
        let text2 = "This is one sentence about X. ".repeat(400);
        let text3 = format!("{}\n\n\n\n{}\n\n \n{}\n\n", para(11), para(12), para(13));
        let pages = vec![
            page(1, &text1),
            page(2, &text2),
            page(3, &text3),
            page(4, &format!("{}\n\n{}", para(21), "很".repeat(5000))),
            page(5, "短页。"),
        ];
        let segments = segment_pages(&pages, 150);
        let spans = segment_spans(&pages, 150);
        assert_eq!(segments.len(), spans.len(), "{segments:?} 对 {spans:?}");
        assert!(spans.len() > 80, "夹具要切出足够多的段：{}", spans.len());
        let without_space =
            |text: &str| text.chars().filter(|ch| !ch.is_whitespace()).collect::<String>();
        for (segment, span) in segments.iter().zip(spans.iter()) {
            assert_eq!((segment.no, segment.page), (span.no, span.page));
            let page_text = &pages[(span.page - 1) as usize].text;
            let covered = &page_text[span.start..span.end];
            assert_eq!(
                without_space(covered),
                without_space(&segment.text),
                "段 {}",
                segment.no
            );
            assert!(covered.starts_with(|ch: char| !ch.is_whitespace()), "段 {}", segment.no);
            assert!(covered.ends_with(|ch: char| !ch.is_whitespace()), "段 {}", segment.no);
        }
        for pair in spans.windows(2) {
            if pair[0].page == pair[1].page {
                assert!(pair[0].end <= pair[1].start, "{pair:?}");
            } else {
                assert!(pair[0].page < pair[1].page, "{pair:?}");
            }
        }
        // 每一页的范围首尾相接（中间只隔着段与段之间的空行），盖住这一页去掉首尾空白后的内容。
        let covered_on = |page_no: i64| -> usize {
            spans
                .iter()
                .filter(|span| span.page == page_no)
                .map(|span| span.end - span.start)
                .sum()
        };
        assert_eq!(
            covered_on(1),
            text1.trim().len() - 4,
            "第 1 页：只少了两处分段的空行"
        );
        assert_eq!(
            covered_on(3),
            text3.trim().len() - 4 - 4,
            "第 3 页：只少了两处分段的空行（四个换行；换行、换行、空格、换行）"
        );
        // 第 2 页硬切成多片：片与片之间只少句间的空格（每段至多少自己起头的那一个）。
        let pieces = spans.iter().filter(|span| span.page == 2).count();
        let dropped = text2.trim().len() - covered_on(2);
        assert!(
            dropped < pieces,
            "少掉的只是 {dropped} 个句间空格（{pieces} 片）"
        );
    }

    #[test]
    fn fingerprint_changes_with_any_page_text() {
        let pages = vec![page(1, "alpha"), page(2, "beta")];
        let first = content_fingerprint(&pages);
        assert_eq!(first, content_fingerprint(&pages), "同内容指纹稳定");
        let changed = content_fingerprint(&[page(1, "alpha"), page(2, "beta2")]);
        assert_ne!(first, changed);
        let reordered = content_fingerprint(&[page(2, "beta"), page(1, "alpha")]);
        assert_ne!(first, reordered, "页序也参与指纹");
    }

    #[test]
    fn prompt_mentions_segment_number_page_and_title() {
        let messages = build_messages(
            "Grounding LLM Reasoning",
            &Segment {
                no: 7,
                page: 3,
                text: "正文".into(),
            },
        );
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].role, "system");
        assert!(messages[1].content.contains("7段"), "{}", messages[1].content);
        assert!(messages[1].content.contains("3页"));
        assert!(messages[1].content.contains("Grounding LLM Reasoning"));
        // 五期 UX1/G3：输出格式带中文译名键。
        assert!(messages[0].content.contains("zs"), "{}", messages[0].content);
    }

    #[test]
    fn parses_clean_json_and_tracks_skips() {
        let reply = r#"{"triples":[
            {"subject":"R-GCN","predicate":"采用","object":"message passing","confidence":0.9},
            {"subject":"FB15k-237","predicate":"","object":"dataset","confidence":0.8},
            {"subject":"R-GCN","predicate":"使用","object":"R-GCN","confidence":0.7}
        ]}"#;
        let (triples, report) = parse_triples(reply);
        assert_eq!(triples.len(), 1, "{triples:?}");
        assert_eq!(report, ParseReport { parsed: 1, skipped: 2, noise: 0 });
        assert_eq!(triples[0].subject, "R-GCN");
        assert_eq!(triples[0].confidence, 0.9);
    }

    #[test]
    fn parses_json_with_fences_and_prose_around_it() {
        let reply = "好的，以下是抽取结果：\n```json\n{\"triples\":[{\"subject\":\"LLM\", \"predicate\":\"基于\", \"object\":\"Transformer\", \"confidence\":\"0.85\"}]}\n```\n希望有帮助。";
        let (triples, report) = parse_triples(reply);
        assert_eq!(report.skipped, 0);
        assert_eq!(triples.len(), 1);
        assert_eq!(triples[0].confidence, 0.85, "字符串数字也能读");
    }

    #[test]
    fn parses_bare_array_reply() {
        let reply = r#"[{"subject":"ARG","predicate":"proposes","object":"Beam search","confidence":1.7}]"#;
        let (triples, report) = parse_triples(reply);
        assert_eq!(report.parsed, 1);
        assert_eq!(triples[0].confidence, 1.0, "越界置信度夹回 1");
        assert_eq!(triples[0].predicate, "proposes");
    }

    #[test]
    fn garbage_reply_yields_nothing_without_panicking() {
        let (triples, report) = parse_triples("模型今天不想说 JSON");
        assert!(triples.is_empty());
        assert_eq!(report.parsed + report.skipped, 0);
    }

    #[test]
    fn long_or_multiline_entities_are_rejected() {
        let long = "x".repeat(90);
        let reply = format!(r#"{{"triples":[{{"subject":"{long}","predicate":"使用","object":"y","confidence":0.5}}]}}"#);
        let (triples, report) = parse_triples(&reply);
        assert!(triples.is_empty());
        assert_eq!(report.skipped, 1);
    }

    #[test]
    fn predicate_synonyms_collapse_to_canonical_form() {
        assert_eq!(normalize_predicate("采用"), "使用");
        assert_eq!(normalize_predicate(" 利用 "), "使用");
        assert_eq!(normalize_predicate("Uses"), "使用");
        assert_eq!(normalize_predicate("outperforms"), "优于");
        assert_eq!(normalize_predicate("based on"), "基于");
        assert_eq!(normalize_predicate("提出 "), "提出");
        // M2 扩充的组（依据 M1 两篇的实际谓词全表）。
        assert_eq!(normalize_predicate("适用于"), "用于");
        assert_eq!(normalize_predicate("适用"), "用于");
        assert_eq!(normalize_predicate("要求"), "需要");
        assert_eq!(normalize_predicate("表征为"), "表示");
        assert_eq!(normalize_predicate("生成"), "产生");
        assert_eq!(normalize_predicate("构造"), "构建");
        assert_eq!(normalize_predicate("评分于"), "评估于");
        assert_eq!(normalize_predicate("提议"), "提出");
        assert_eq!(normalize_predicate("丢弃"), "移除");
        assert_eq!(normalize_predicate("转化为"), "转换");
        // 语义不同的近邻不并：「评估」与「评估于」是两行。
        assert_eq!(normalize_predicate("评估"), "评估");
        assert_eq!(normalize_predicate("评估于"), "评估于");
        // 表外谓词：基础归一后原样保留。
        assert_eq!(normalize_predicate(" 引 用 "), "引用");
        assert_eq!(normalize_predicate("Fails On"), "fails on");
    }

    #[test]
    fn entity_normal_form_ignores_case_punct_and_spaces() {
        assert_eq!(normalize_entity("R-GCN"), "rgcn");
        assert_eq!(normalize_entity("RGCN"), "rgcn");
        assert_eq!(normalize_entity("Knowledge Graph"), "knowledgegraph");
        assert_eq!(normalize_entity("知识图谱"), "知识图谱");
        assert_eq!(normalize_entity("Qwen2.5-72B"), "qwen2572b");
        // M2：全角字母数字折半角（模型抄写实体时混入全角字符）。
        assert_eq!(normalize_entity("Ｒ－ＧＣＮ"), "rgcn");
        assert_eq!(normalize_entity("ＦＢ15ｋ－237"), "fb15k237");
    }

    #[test]
    fn entity_fold_merges_plural_and_transcription_drops() {
        // 单复数：xs 与 x 并存 → 折到 x。
        let norms: Vec<String> = ["supportregion", "supportregions", "claim", "claims"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let folds = entity_fold_map(&norms);
        assert_eq!(folds.get("supportregions").map(String::as_str), Some("supportregion"));
        assert_eq!(folds.get("claims").map(String::as_str), Some("claim"));
        assert!(!folds.contains_key("supportregion"), "单数不该被折走");

        // 抄写缺字：短名是长名子序列、只差 ≤2 字、短名 ≥10 → 折到长名。
        let norms: Vec<String> = [
            "dempstershafvaluationnetwork",
            "dempstershafervaluationnetwork",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let folds = entity_fold_map(&norms);
        assert_eq!(
            folds.get("dempstershafvaluationnetwork").map(String::as_str),
            Some("dempstershafervaluationnetwork"),
            "抄掉 er 的变体要并回完整拼写"
        );
    }

    #[test]
    fn entity_fold_does_not_merge_distinct_concepts() {
        // 前缀关系但长度差大：不同概念（prior / prior mass、facts / FActScore）。
        let norms: Vec<String> = [
            "prior",
            "priormass",
            "facts",
            "factscore",
            "conflict",
            "conflictmass",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let folds = entity_fold_map(&norms);
        assert!(folds.is_empty(), "这六个都是各自成立的概念：{folds:?}");

        // 子序列差 ≤2 但短名 <10：不并（posterior-π-r、temporal-μ0 一类）。
        let norms: Vec<String> = ["posterior", "posteriorπr", "temporal", "temporalμ0"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert!(entity_fold_map(&norms).is_empty());

        // 复数折走后不进规则 2：supportregions → supportregion，单数本身不动。
        let norms: Vec<String> = ["supportregion", "supportregions"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let folds = entity_fold_map(&norms);
        assert_eq!(
            folds.get("supportregions").map(String::as_str),
            Some("supportregion")
        );
        assert!(!folds.contains_key("supportregion"));
    }

    #[test]
    fn real_page_text_segments_into_reasonable_sizes() {
        // 页级缓存的真实形态：空行分段、段内有换行。取一段仿真的双栏文本。
        let text = "Figure 1: Evidence-relative geometric grounding. The observed state.\n\nthe observed evidence must make the same decision in both worlds. It cannot.\n\nWe develop a theoretical perspective.";
        let segments = segment_pages(&[page(2, text)], 2800);
        assert_eq!(segments.len(), 1);
        assert_eq!(segments[0].page, 2);
        assert!(segments[0].text.starts_with("Figure 1"));
    }

    #[test]
    fn parses_chinese_names_in_both_key_styles() {
        // 短键 zs/zo（五期 UX1/G3 的提示词格式）。
        let reply = r#"{"t":[
            {"s":"Graph-RAG","zs":"图检索增强生成","p":"使用","o":"LLM","zo":"大语言模型","c":0.9},
            {"s":"PubHealth","name_zh":"公共健康数据集","p":"评估于","o":"H-GBF","c":0.8}
        ]}"#;
        let (triples, report) = parse_triples(reply);
        assert_eq!(report.parsed, 2);
        assert_eq!(triples[0].subject_zh, "图检索增强生成");
        assert_eq!(triples[0].object_zh, "大语言模型");
        // 兜底长键 name_zh 认主语；没有的字段是空串。
        assert_eq!(triples[1].subject_zh, "公共健康数据集");
        assert_eq!(triples[1].object_zh, "");
    }

    #[test]
    fn parses_short_key_format_with_noise_filtering() {
        let reply = r#"{"t":[
            {"s":"R-GCN","p":"采用","o":"Table 4","c":0.9},
            {"s":"Fig. 3a","p":"使用","o":"message passing","c":0.8},
            {"s":"R-GCN","p":"使用","o":"message passing","c":0.95}
        ]}"#;
        let (triples, report) = parse_triples(reply);
        assert_eq!(triples.len(), 1, "两条引用噪声被拦下：{triples:?}");
        assert_eq!(
            report,
            ParseReport {
                parsed: 1,
                skipped: 2,
                noise: 2
            }
        );
        assert_eq!(triples[0].confidence, 0.95);
    }

    #[test]
    fn reference_noise_rules() {
        for noise in [
            "Table 4",
            "R", // M4 收官轮：裸单字母符号（正文的数学记号）不当实体
            "m",
            "table4",
            "Table 4a",
            "Fig. 3a",
            "Figure 12",
            "Section 2.1",
            "Eq. (5)",
            "Equation 3",
            "Appendix A",
            "Algorithm 2",
            "Page 7",
            "42",
            "2014",
            "footnote 3",
            // 五期 B1/B2：编号了的陈述也是文献内部的引用坐标。
            "Proposition 3",
            "Proposition 3 (Hard support collapse)",
            "Propositions 3 and 4",
            "Theorem 1",
            "Theorem 2",
            "Lemma 2.1",
            "Lemma IV",
            "Definition 5",
        ] {
            assert!(is_reference_noise(noise), "应当拦下：{noise}");
        }
        for real in [
            "R-GCN",
            "Lou Seal",
            "message passing",
            "2014 WORLD SERIES",
            "FB15k-237",
            "知识图谱",
            "Table Tennis",   // 头词是 Table 但尾巴是单词：放过（真实体优先）
            "Transfer-learning",
            "Qwen2.5-72B",
            "Theorem proving", // 不带编号的词组是真实体
            "Propositional reasoning",
            "Definition extraction",
            "Lemma",
        ] {
            assert!(!is_reference_noise(real), "不该拦下：{real}");
        }
    }

    /// 回归（五期 B1/B2 白名单补充）：一条回复里真实体与新旧噪声混着。解析结果**逐条**等于
    /// 真实体那几条（字段一个个比），少掉的恰好是引用噪声，一条不多一条不少。
    #[test]
    fn parse_keeps_every_real_triple_and_drops_only_reference_noise() {
        let real: [(&str, &str, &str, f64); 5] = [
            ("R-GCN", "采用", "message passing", 0.95),
            ("GCN", "等价于", "1-dimensional Weisfeiler-Lehman", 0.9),
            ("Theorem proving", "属于", "Propositional reasoning", 0.85),
            ("Table Tennis", "评估于", "Definition extraction", 0.8),
            ("message passing", "基于", "R-GCN", 0.7),
        ];
        let noise = [
            "Proposition 3",
            "Proposition 3 (Hard support collapse)",
            "Theorem 1",
            "Lemma 2.1",
            "Lemma IV",
            "Definition 5",
            "Table 4",
            "Fig. 3a",
            "Section 2.1",
            "Eq. (5)",
            "Appendix D.1",
            "Algorithm 2",
            "Page 7",
        ];
        let mut items = Vec::new();
        for (subject, predicate, object, confidence) in real {
            items.push(format!(
                r#"{{"s":"{subject}","zs":"主语译名","p":"{predicate}","o":"{object}","zo":"宾语译名","c":{confidence}}}"#
            ));
        }
        // 每条噪声各出两条：当主语、当宾语。
        for entity in noise {
            items.push(format!(
                r#"{{"s":"{entity}","p":"使用","o":"message passing","c":0.5}}"#
            ));
            items.push(format!(r#"{{"s":"R-GCN","p":"基于","o":"{entity}","c":0.5}}"#));
        }
        let reply = format!(r#"{{"t":[{}]}}"#, items.join(","));
        let (triples, report) = parse_triples(&reply);
        let expected: Vec<ParsedTriple> = real
            .iter()
            .map(|(subject, predicate, object, confidence)| ParsedTriple {
                subject: subject.to_string(),
                predicate: predicate.to_string(),
                object: object.to_string(),
                confidence: *confidence,
                subject_zh: "主语译名".to_string(),
                object_zh: "宾语译名".to_string(),
            })
            .collect();
        assert_eq!(triples, expected, "真实体逐条原样保留");
        assert_eq!(
            report,
            ParseReport {
                parsed: real.len(),
                skipped: noise.len() * 2,
                noise: noise.len() * 2,
            }
        );
    }

    /// 回归（五期 B1/B2 白名单补充）：对现有夹具（真实抽取产出的图谱）里的每一条三元组逐条
    /// 比对新旧判定。新规则多拦下的，恰好是碰了 Proposition / Theorem / Lemma / Definition
    /// 实体的那几条（而且夹具里每个这样的实体都有份）；其余三元组与实体的判定一条不变。
    #[test]
    fn fixtures_differ_only_on_numbered_statement_entities() {
        // 补充之前的规则：只认编号坐标那一批头词。
        let before = |entity: &str| noise_rule(entity, is_numbered_coordinate);
        // 「陈述类实体」的独立判法（不借用被测函数的部件）：首词是那四个词之一。
        let statement_like = |entity: &str| {
            entity
                .split_whitespace()
                .next()
                .map(|word| {
                    matches!(
                        word.trim_end_matches('.').to_lowercase().as_str(),
                        "proposition"
                            | "propositions"
                            | "theorem"
                            | "theorems"
                            | "lemma"
                            | "lemmas"
                            | "definition"
                            | "definitions"
                    )
                })
                .unwrap_or(false)
        };
        for file in ["p4s-graph-both.json", "p4m1-graph.json"] {
            let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../docs/reports/assets")
                .join(file);
            let text = std::fs::read_to_string(&path).unwrap_or_else(|cause| panic!("读夹具 {file}：{cause}"));
            let graph: Value = serde_json::from_str(&text).unwrap_or_else(|cause| panic!("夹具 {file} 不是 JSON：{cause}"));
            let names: std::collections::HashMap<String, String> = graph["nodes"]
                .as_array()
                .expect("nodes")
                .iter()
                .map(|node| {
                    (
                        node["key"].as_str().expect("key").to_string(),
                        node["name"].as_str().expect("name").to_string(),
                    )
                })
                .collect();
            let links = graph["links"].as_array().expect("links");
            let mut kept_both = 0usize;
            let mut dropped_both = 0usize;
            let mut newly_dropped: Vec<String> = Vec::new();
            let mut touched_statements: std::collections::BTreeSet<String> = Default::default();
            let mut unexpected: Vec<String> = Vec::new();
            for link in links {
                let subject = &names[link["source"].as_str().expect("source")];
                let object = &names[link["target"].as_str().expect("target")];
                let triple = format!("{subject} —{}→ {object}", link["predicate"].as_str().unwrap_or(""));
                let was_noise = before(subject) || before(object);
                let is_noise = is_reference_noise(subject) || is_reference_noise(object);
                match (was_noise, is_noise) {
                    (true, true) => dropped_both += 1,
                    (false, false) => kept_both += 1,
                    (true, false) => unexpected.push(format!("新规则放过了原来拦的：{triple}")),
                    (false, true) => {
                        for entity in [subject, object] {
                            if statement_like(entity) {
                                touched_statements.insert(entity.clone());
                            }
                        }
                        if statement_like(subject) || statement_like(object) {
                            newly_dropped.push(triple);
                        } else {
                            unexpected.push(format!("新规则多拦了不该拦的：{triple}"));
                        }
                    }
                }
                // 实体层面：不是陈述类的实体，新旧判定必须一致。
                for entity in [subject, object] {
                    if !statement_like(entity) {
                        assert_eq!(
                            before(entity),
                            is_reference_noise(entity),
                            "{file}：实体「{entity}」的判定变了"
                        );
                    }
                }
            }
            assert!(unexpected.is_empty(), "{file}：{}", unexpected.join("；"));
            let statements_in_fixture: std::collections::BTreeSet<String> =
                names.values().filter(|name| statement_like(name)).cloned().collect();
            assert!(!statements_in_fixture.is_empty(), "{file} 里本该有编号了的陈述实体");
            assert_eq!(
                touched_statements, statements_in_fixture,
                "{file}：多拦下的三元组恰好覆盖全部陈述类实体"
            );
            println!(
                "{file}：共 {} 条三元组；新旧都留下 {kept_both} 条、新旧都拦下 {dropped_both} 条；\
                 新规则多拦下 {} 条（{} 个陈述类实体），其余一条不变",
                links.len(),
                newly_dropped.len(),
                statements_in_fixture.len()
            );
        }
    }
}
