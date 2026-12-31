//! 脉络页每一节的小结与要点（五期 E-2，P5E2/F3）。
//!
//! 一节一次调用：输入是这一节自己的正文——前端按版面块切好、按段编号送来（有译文的段用
//! 译文，没有的用英文原文）；输出是结构化 JSON：一句话小结、0–8 条要点，每条带来源段号。
//!
//! 防编造（[`validate`]）：要点落不到来源段的不显示（段号越界的丢掉；标错段号但别的段里
//! 有依据的改挂到那一段）；要点里的数字必须出自所标的那一段；点名的事物（模型名、数据集名、
//! 缩写）和公式里的希腊字母那一段里也得有；英文输入还比对该段的实词，中文输入比对字符二元组
//! 重合度——结论必须
//! 出自输入。小结里的数字和点名的事物在整节里找不到的，小结不显示。要点超过 40 个字的先让
//! 模型带着那几条重写一遍（[`generate`]，只重问一次），还超的整条不采用，不截断（在分句处截出来
//! 的是半句话：第 9 篇首轮 112 条里有 8 条截成了残句）。
//!
//! 缓存在 `outline_digest` 表，按「文献 + 节 + 输入内容指纹」存：前端打开文献时把节目录和
//! 指纹报上来（[`sync`]），缺输入的节补送段落（[`put_inputs`]）；后台 worker（queue.rs 的
//! 同一个循环）一节一节地生成（[`step`]）。参考文献、致谢这类节点前端不报，不生成。
//! 重抽知识图谱不改这里的输入，要点不重复生成；重译后输入变了的节指纹跟着变，重新生成。
//!
//! 设置里的「自动生成要点」开关（五期 E-2/F6，[`SETTING_AUTO_DIGEST`]，缺省关——v0.4.7 验收
//! 修复：脉络要点默认不自动生成）：关着时 [`step`] 只认领读者点过的节（[`request_paper`]：
//! 在知识页 / 脉络页对这一篇点「立即抽取」「重新抽取」，或对某一节点「重试」，行上 `manual = 1`），
//! 其余排队的节原地等着；已经生成的要点照常显示。
//!
//! 丢了什么有记录（五期 E-2/F8）：生成一节时没被采用的要点、被拒的小结原稿，连同原因
//! （[`Dropped`]）存在这一行的 `dropped_json` 里。界面不显示，只供调质量时查询。

use std::collections::HashSet;

use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::db::Db;
use crate::llm::{self, ChatMessage, ChatOptions, Endpoint};

/// 设置键：「自动生成要点」（"on"/"off"，缺省 off）。关着时后台只生成读者点过的篇 / 节。
pub const SETTING_AUTO_DIGEST: &str = "brain.auto_digest";
/// 一节最多记这么多条丢掉的东西（够看清这一节是怎么变薄的就行，行不能无限长）。
pub const MAX_DROPPED: usize = 12;
/// 丢掉的那一条留多少字。
const MAX_DROPPED_CHARS: usize = 200;
/// 单节最多试这么多次；都失败就标 failed，等读者点「重试」。
pub const MAX_ATTEMPTS: i64 = 3;
/// 要点条数上限（v0.4.3 C 线第 6 条放宽到 8；界面上前 5 条直接显示、其余折叠进「展开更多」）。
pub const MAX_POINTS: usize = 8;
/// 「数据与结果」里数据集 / 结果各自的条数上限（v0.4.3 C 线第 5 条）。
pub const MAX_DATASETS: usize = 8;
pub const MAX_RESULTS: usize = 8;
/// 缓存行的 schema 版本：版本对不上就当作没生成过，整节重新生成（不硬解析旧缓存）。
/// v1 = v0.4.2 及以前（只有小结与要点）；v2 = 加了「数据与结果」（v0.4.3 C 线第 5 条）。
pub const SCHEMA_VERSION: i64 = 2;
/// 一条要点的字数上限。
pub const MAX_POINT_CHARS: usize = 40;
/// 小结留的上限（展示上是一句话；模型偶尔写长，超了截断）。
pub const MAX_SUMMARY_CHARS: usize = 160;
/// 失败原因留多少字。
const MAX_ERROR_CHARS: usize = 300;

/// 前端报上来的一个节：键、标题、层级、目录顺序、输入指纹。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestItem {
    pub key: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub level: i64,
    #[serde(default)]
    pub position: i64,
    #[serde(default)]
    pub fingerprint: String,
}

/// 前端补送的一个节的输入：编号段落（下标 + 1 就是段号）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestInput {
    pub key: String,
    pub fingerprint: String,
    pub paragraphs: Vec<String>,
}

/// 一条要点：文字与来源段号（1 起）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestPoint {
    pub text: String,
    pub source: usize,
}

/// 这一节明确用到的数据集：名称照原文（通常英文不强行中译）+ 所引段落。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestDataset {
    pub name: String,
    pub source: usize,
}

/// 一条实验结果：指标名 + 数值 + 所引段落。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestResult {
    pub metric: String,
    pub value: String,
    pub source: usize,
}

/// 一条没被采用的东西（五期 E-2/F8）：生成这一节时丢掉的要点，或者被拒的小结原稿。
/// 存在要点缓存行的 `dropped_json` 里，界面不显示；调质量时查「丢了哪一条、因为什么丢」。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Dropped {
    /// `point` = 一条要点；`summary` = 被拒的小结原稿；
    /// `dataset` = 一条数据集；`result` = 一条实验结果（v0.4.3 C 线）。
    pub kind: String,
    /// `overlong` = 改写了一遍还超过 40 个字（或者改写那一回没把它改出来）；
    /// `unsupported` = 所标的那一段和别的段里都找不到依据（防编造校验没过）；
    /// `duplicate` = 与前面留下来的重复；`extra` = 超出条数的上限。
    pub reason: String,
    pub text: String,
    /// 模型自己标的来源段号（小结没有段号，是 0）。
    pub source: usize,
}

impl Dropped {
    fn point(reason: &str, text: &str, source: usize) -> Dropped {
        Dropped {
            kind: "point".to_string(),
            reason: reason.to_string(),
            text: clamp_chars(text, MAX_DROPPED_CHARS),
            source,
        }
    }

    fn dataset(reason: &str, text: &str, source: usize) -> Dropped {
        Dropped {
            kind: "dataset".to_string(),
            reason: reason.to_string(),
            text: clamp_chars(text, MAX_DROPPED_CHARS),
            source,
        }
    }

    fn result(reason: &str, text: &str, source: usize) -> Dropped {
        Dropped {
            kind: "result".to_string(),
            reason: reason.to_string(),
            text: clamp_chars(text, MAX_DROPPED_CHARS),
            source,
        }
    }

    fn summary(text: &str) -> Dropped {
        Dropped {
            kind: "summary".to_string(),
            reason: "unsupported".to_string(),
            text: clamp_chars(text, MAX_DROPPED_CHARS),
            source: 0,
        }
    }
}

/// 模型输出解析并校验后的结果。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ParsedDigest {
    pub summary: String,
    pub points: Vec<DigestPoint>,
    pub datasets: Vec<DigestDataset>,
    pub results: Vec<DigestResult>,
}

/// 一个节此刻的状态（给前端）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestState {
    pub key: String,
    /// todo / queued / running / done / failed。
    pub status: String,
    pub summary: String,
    pub points: Vec<DigestPoint>,
    pub datasets: Vec<DigestDataset>,
    pub results: Vec<DigestResult>,
    pub attempts: i64,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestStatus {
    /// 有没有启用中的模型配置：没有时要点生成不了（术语、标记、关系照常）。
    pub model_configured: bool,
    /// 设置里的「自动生成要点」开着吗（五期 E-2/F6）：关着时只有读者点过的节在生成（见
    /// `manual_pending`），其余排队的节等着。
    pub auto_digest: bool,
    /// 读者点过、还在排队 / 正在生成的节数（v0.4.7）：「自动生成要点」关着时也有人在做，
    /// 前端据此决定要不要报进度、按快节奏刷新。
    pub manual_pending: usize,
    pub items: Vec<DigestState>,
}

/// [`sync`] 的回执：这篇各状态的节数，以及还缺输入的节（前端接着补送）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub model_configured: bool,
    pub total: usize,
    pub todo: usize,
    pub queued: usize,
    pub running: usize,
    pub done: usize,
    pub failed: usize,
    pub missing_input: Vec<String>,
}

// ── 提示词与解析（纯函数）────────────────────────────────────────

/// 一次调用的消息：系统段写死要求，用户段是节标题 + 编号的段落。
pub fn build_messages(title: &str, paragraphs: &[String]) -> Vec<ChatMessage> {
    let body = paragraphs
        .iter()
        .enumerate()
        .map(|(index, text)| format!("[{}] {}", index + 1, text.trim()))
        .collect::<Vec<_>>()
        .join("\n");
    vec![
        ChatMessage::system(concat!(
            "你是论文阅读助手。给你论文其中一节的标题和这一节的正文（按段落编号，每段以 [n] 开头；",
            "可能是中文译文，也可能是英文原文）。读懂后只输出一个紧凑 JSON 对象，不要输出别的任何内容：",
            "{\"s\":\"一句话小结\",\"p\":[{\"t\":\"要点\",\"n\":1}],",
            "\"d\":[{\"name\":\"数据集名\",\"n\":1}],\"r\":[{\"m\":\"指标名\",\"v\":\"数值\",\"n\":1}]}",
            "要求：",
            "- s：一句话概括这一节讲了什么，不超过 60 个字。",
            "- p：0 到 8 条要点，按正文顺序；写这一节明确说了的事实、方法或结论。",
            "每条必须短：不超过 40 个字（汉字、字母、数字、标点都算，写之前数一遍）；",
            "一条只说一件事，放不下的细节不要硬塞，宁可少写几条；超过 40 个字的不要输出。",
            "正文很短就少写或不写，不凑数；「本节介绍了方法」这类没有信息的话不要当要点。",
            "- 每条要点必须能在所标的那一段（n 是段号）里找到全部依据：数字、名称、结论都原样出自那一段；",
            "不许推测，不许补入这一节没有的信息，不许把别段的内容算到这一段头上。",
            "- d：这一节明确说用到哪些数据集，就把数据集名照原文（通常英文，不强行中译）列出来，",
            "一条一个，n 是提到它的段号；正文没有提数据集就不输出 d。",
            "- r：这一节有实验结果或指标（指标名加数值，例如「macro-F1 64.46%」）就逐条列出：",
            "m 是指标名，v 是数值（百分号、正负号、上下标照原文写），n 是数值所在段的段号；",
            "没有实验结果就不输出 r。",
            "- d 和 r 的每一条也必须能在所标的那一段里找到依据：数据集名、指标名、数值都原样出自那一段；",
            "不许推测，不许把别段的内容算到这一段头上，不许编没有的数据集和数值。",
            "- 术语、模型名、数据集名、缩写保留原文（英文）写法；其余用简体中文。",
            "示例（只是格式和长度的样子）：{\"s\":\"这一节讲了方法的三步流程。\",\"p\":[{\"t\":\"先用检索子图圈定候选实体。\",\"n\":2}],\"d\":[{\"name\":\"AVeriTeC\",\"n\":2}],\"r\":[{\"m\":\"macro-F1\",\"v\":\"64.46%\",\"n\":3}]}",
        )),
        ChatMessage::user(format!("节标题：{}\n{body}", title.trim())),
    ]
}

/// 从回复里取出 JSON 对象（容忍代码围栏和前后的话）。
fn json_object(text: &str) -> Result<Value, String> {
    let text = text.trim();
    let unfenced = text
        .find("```")
        .map(|start| {
            let after = &text[start + 3..];
            let body = after.find('\n').map(|n| &after[n + 1..]).unwrap_or(after);
            body.rfind("```")
                .map(|end| &body[..end])
                .unwrap_or(body)
                .trim()
        })
        .unwrap_or(text);
    let candidate = unfenced
        .find('{')
        .zip(unfenced.rfind('}'))
        .filter(|(start, end)| end > start)
        .map(|(start, end)| &unfenced[start..=end])
        .ok_or_else(|| {
            // 带上回复的开头：排查时看得出模型回的是什么（围栏、开场白、被截断的半截）。
            let head: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
            format!(
                "要点生成返回的不是 JSON：{}",
                head.chars().take(80).collect::<String>()
            )
        })?;
    serde_json::from_str(candidate).map_err(|e| format!("要点生成的 JSON 不合法：{e}"))
}

fn field<'a>(item: &'a Value, names: &[&str]) -> Option<&'a Value> {
    names.iter().find_map(|name| item.get(name))
}

/// 解析模型的回复并校验（见 [`validate`]）。回复里没有 JSON 对象才是错误；要点被防编造
/// 规则剔掉不算错误（那一节就是少几条要点）。
pub fn parse_digest(reply: &str, paragraphs: &[String]) -> Result<ParsedDigest, String> {
    Ok(validate(parse_reply(reply)?, paragraphs))
}

/// 段号字段的读法：数字或数字串；给了却读不懂的按 0（落不到来源段）。
fn source_of(item: &Value) -> usize {
    let raw = match field(item, &["n", "source"]) {
        Some(Value::Number(number)) => number.as_u64(),
        Some(Value::String(text)) => text.trim().parse::<u64>().ok(),
        _ => None,
    };
    usize::try_from(raw.unwrap_or(0)).unwrap_or(usize::MAX)
}

/// 从回复里取出小结和要点——没校验过的那一稿（[`generate`] 要先看它有没有超长的要点）。
fn parse_reply(reply: &str) -> Result<ParsedDigest, String> {
    let value = json_object(reply)?;
    let summary = field(&value, &["s", "summary"])
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let raw_points = field(&value, &["p", "points"])
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let points = raw_points
        .iter()
        .map(|item| {
            let text = field(item, &["t", "text"])
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            DigestPoint {
                text,
                source: source_of(item),
            }
        })
        .collect();
    // 「数据与结果」（v0.4.3 C 线第 5 条）：d 是数据集（name 照原文），r 是实验结果
    // （m 指标名、v 数值）；形状不对的条目按没有处理，交给校验那一档兜底。
    let datasets = field(&value, &["d", "datasets"])
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .iter()
        .map(|item| DigestDataset {
            name: field(item, &["name", "n"])
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string(),
            source: source_of(item),
        })
        .collect();
    let results = field(&value, &["r", "results"])
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .iter()
        .map(|item| DigestResult {
            metric: field(item, &["m", "metric", "name"])
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string(),
            value: field(item, &["v", "value"])
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string(),
            source: source_of(item),
        })
        .collect();
    Ok(ParsedDigest {
        summary,
        points,
        datasets,
        results,
    })
}

fn squash(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn clamp_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    format!("{}…", text.chars().take(max).collect::<String>())
}

fn is_cjk(ch: char) -> bool {
    matches!(ch, '\u{3400}'..='\u{4DBF}' | '\u{4E00}'..='\u{9FFF}' | '\u{F900}'..='\u{FAFF}')
}

/// 文本里的数字，表驱动（F9）。认的写法：
/// 单值 `83`、小数 `12.4`、百分数 `83.1%`（% 不进数里）、负数 `-2.5` / `−2.5`（负号是贴着
/// 数字的减号，记不进数里——比对认的是数值本身，一边带号一边不带是同一个数）、
/// 千分位 `1,000`、区间 `"[0,1]"` / `"(0,1)"` / `"[0, 1]"`（括号只是围着，认出来是里面
/// 的两个数）。区间和千分位分得开靠一条规则：**千分位的逗号后面必须正好是三位数**
/// （`1,000`、`12,345`、`1,000,000` 算；`0,1`、`12,34`、`12,3456` 不算，是两个独立的数）。
/// 第 9 篇有三条对的要点（「范围[0,1]」「¯W∈[0.36,0.51]」）冤枉在这里，见验收报告十四。
pub fn numbers_in(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut numbers = Vec::new();
    let mut current = String::new();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch.is_ascii_digit() {
            current.push(ch);
            i += 1;
        } else if !current.is_empty() {
            // 数字中途遇到符号：小数点后面得跟数字（句尾的「12.」不算），千分位的逗号按上面的规则认。
            // 负号、百分号这类不接着读的符号本来就在这里断开——负号记不进数里。
            let continues = match ch {
                '.' => chars.get(i + 1).is_some_and(|next| next.is_ascii_digit()),
                ',' => thousands_comma(&chars, i),
                _ => false,
            };
            if continues {
                current.push(ch);
                i += 1;
            } else {
                numbers.push(std::mem::take(&mut current));
                i += 1;
            }
        } else {
            i += 1;
        }
    }
    if !current.is_empty() {
        numbers.push(current);
    }
    numbers
}

/// `chars[i]` 是不是千分位的逗号：后面正好三位数字，而且这三位后面不能再是数字
/// （`1,000`、`12,345` 算；`0,1`、`12,34`、`12,3456` 不算）。区间 `[1,000, 2,000]` 里的
/// 千分位也认：逗号后面三位数，再往后是分隔的逗号加空格，那一位不是数字，所以
/// 第一个逗号仍算千分位，数在「1,000」处结束，接着认出「2,000」。
fn thousands_comma(chars: &[char], i: usize) -> bool {
    chars
        .get(i + 1..i + 4)
        .is_some_and(|group| group.iter().all(|ch| ch.is_ascii_digit()))
        && !chars.get(i + 4).is_some_and(|ch| ch.is_ascii_digit())
}

fn is_word_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '-' || ch == '_'
}

/// 拉丁字母的词（可带数字、连字符、下划线）：`H-GBF`、`AVeriTeC`、`GPT-4.1`。
fn latin_words(text: &str) -> Vec<String> {
    text.split(|ch| !is_word_char(ch))
        .filter(|word| word.chars().any(|ch| ch.is_ascii_alphabetic()) && word.chars().count() >= 2)
        .map(str::to_string)
        .collect()
}

/// 太常见的缩写，不算「点名的事物」：译文里常写成中文（LLM → 大语言模型），模型在小结里
/// 照样会写缩写，拿它去原文里对只会冤枉好的小结（第 9 篇的 3.1 就是这样丢了小结）。
const GENERIC_ACRONYMS: [&str; 15] = [
    "llm", "llms", "rag", "kg", "kgs", "api", "ai", "gpu", "cpu", "pdf", "url", "nlp", "ml",
    "qa", "io",
];

/// 一个拉丁词是不是「点名的事物」：带数字（F1、GPT-4.1）、中间有大写（AVeriTeC、GraphRAG）、
/// 整个大写（GBF、BBA）——但只是通用缩写的（LLM、RAG）不算；首字母大写的专有名词
/// （Yager、Wikidata、Smets）也算。第 9 篇的出处核对里有三条把别的段落里的名字写进了这一段的
/// 要点（「…并查询 Wikidata 补充」挂在了一个只讲例子的段上）：点了名，那一段里就得有这个名字。
/// 小写的普通英文单词不点名，不查。
fn is_term(word: &str) -> bool {
    if GENERIC_ACRONYMS.contains(&word.to_lowercase().as_str()) {
        return false;
    }
    let letters: Vec<char> = word.chars().collect();
    letters.iter().any(|ch| ch.is_ascii_digit())
        || letters.iter().skip(1).any(|ch| ch.is_ascii_uppercase())
        || (letters.len() >= 2 && letters.iter().all(|ch| ch.is_ascii_uppercase()))
        || is_proper_name(word)
}

/// 首字母大写、其余都是小写的词：Yager、Wikidata。英文句子开头的普通单词（The、Table）
/// 也是这个形状——虚词不点名，别的靠 [`leading_english_word`] 在句子开头豁免。
fn is_proper_name(word: &str) -> bool {
    if COMMON_WORDS.contains(&word.to_lowercase().as_str()) {
        return false;
    }
    let mut letters = word.chars();
    letters.next().is_some_and(|ch| ch.is_ascii_uppercase())
        && letters.all(|ch| ch.is_ascii_lowercase())
        && word.chars().count() >= 3
}

/// 英文里句首会大写的虚词：它们不是名字。
const COMMON_WORDS: [&str; 24] = [
    "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "by", "with", "as", "at", "is",
    "are", "was", "were", "be", "it", "its", "we", "our", "per",
];

/// 这段文字开头的那个拉丁词，如果后面（到第一个汉字为止）还有小写字母——英文句子的开头
/// （「Table 1 shows…」「Experiments cover…」）——就把它返回来：那个词的大写是语法要的，不算点名。
/// 要点以中文开头、或头一个拉丁词后面直接就是汉字 / 大写字母的（「Yager 规则…」「Gold 上…」
/// 「Vanilla LLM 基线…」）不在这个豁免里。
fn leading_english_word(text: &str) -> Option<&str> {
    let trimmed = text.trim_start();
    let end = trimmed
        .char_indices()
        .find(|(_, ch)| !is_word_char(*ch))
        .map_or(trimmed.len(), |(at, _)| at);
    let word = &trimmed[..end];
    if !word.chars().any(|ch| ch.is_ascii_alphabetic()) {
        return None;
    }
    let english_tail: String = trimmed[end..]
        .chars()
        .take_while(|ch| !is_cjk(*ch))
        .collect();
    english_tail.chars().any(|ch| ch.is_ascii_lowercase()).then_some(word)
}

/// 英文实词比对时不算的词：虚词和报结论用的动词（时态、说法常和原文不一样）。
fn is_fill_word(word: &str) -> bool {
    matches!(
        word,
        "this"
            | "that"
            | "these"
            | "those"
            | "with"
            | "from"
            | "into"
            | "than"
            | "have"
            | "been"
            | "were"
            | "over"
            | "both"
            | "each"
            | "while"
            | "where"
            | "when"
            | "also"
            | "only"
            | "such"
            | "then"
            | "them"
            | "they"
            | "their"
            | "thus"
            | "hence"
            | "upon"
            | "uses"
            | "used"
            | "using"
            | "show"
            | "shows"
            | "shown"
            | "which"
            | "based"
            | "achieve"
            | "achieves"
            | "achieved"
            | "outperform"
            | "outperforms"
            | "outperformed"
            | "improve"
            | "improves"
            | "improved"
            | "propose"
            | "proposes"
            | "proposed"
            | "introduce"
            | "introduces"
            | "introduced"
            | "evaluate"
            | "evaluates"
            | "evaluated"
            | "present"
            | "presents"
            | "presented"
            | "reach"
            | "reaches"
            | "reached"
    )
}

/// 英文实词的粗词干（小写、去尾）：`reaches` 与 `reached` 都算 `reach`。
fn stem(word: &str) -> String {
    word.to_lowercase().chars().take(5).collect()
}

/// 文本里含汉字的字符二元组：比较两句话讲的是不是一回事用的。
fn cjk_bigrams(text: &str) -> HashSet<(char, char)> {
    let chars: Vec<char> = text.chars().filter(|ch| ch.is_alphanumeric()).collect();
    chars
        .windows(2)
        .filter(|pair| is_cjk(pair[0]) || is_cjk(pair[1]))
        .map(|pair| (pair[0], pair[1]))
        .collect()
}

/// 一段文本里可供比对的事实：数字、拉丁词、希腊字母、英文实词的词干、含汉字的字符二元组。
struct Facts {
    numbers: HashSet<String>,
    lower: String,
    has_latin: bool,
    has_cjk: bool,
    bigrams: HashSet<(char, char)>,
    stems: HashSet<String>,
    /// 这一段里出现过的希腊字母（公式里的 λφ、γφ、κ 这类符号）。
    greek: HashSet<char>,
}

impl Facts {
    fn of(text: &str) -> Facts {
        Facts {
            numbers: numbers_in(text)
                .iter()
                .map(|number| number.replace(',', ""))
                .collect(),
            lower: text.to_lowercase(),
            has_latin: text.chars().any(|ch| ch.is_ascii_alphabetic()),
            has_cjk: text.chars().any(is_cjk),
            bigrams: cjk_bigrams(text),
            stems: text
                .split(|ch: char| !ch.is_ascii_alphabetic())
                .filter(|word| word.len() >= 3 && !is_fill_word(&word.to_lowercase()))
                .map(stem)
                .collect(),
            greek: greek_in(text),
        }
    }

    /// 一个数在这段里有没有：相等，或这段的数以它起头（要点写 `64`，原文 `64.46`）。
    fn has_number(&self, number: &str) -> bool {
        let compact = number.replace(',', "");
        self.numbers.iter().any(|found| found.starts_with(&compact))
    }

    fn has_word(&self, word: &str) -> bool {
        self.lower.contains(&word.to_lowercase())
    }

    /// 要点里的数字、点名的事物、希腊字母是不是都在这段文本里。
    ///
    /// 希腊字母算「点名的事物」：第 9 篇的出处核对里有一条「复合 BBA 按 λφ = γφ·m̃φ({C, R})
    /// 混合…」挂在了讲组合算子的那一段——公式其实在下一小段。只比汉字的二元组，这种
    /// 符号多、汉字少的要点重合度很容易过线，所以符号本身也得在那一段里。
    fn names_supported(&self, text: &str) -> bool {
        numbers_in(text)
            .iter()
            .all(|number| self.has_number(number))
            && terms_in(text).iter().all(|word| self.has_word(word))
            && greek_in(text).is_subset(&self.greek)
    }
}

/// 希腊字母与希腊符号（λ、γ、κ、φ…）。
fn is_greek(ch: char) -> bool {
    matches!(ch, '\u{370}'..='\u{3FF}')
}

/// 同一个字母的几种写法并成一个（ϕ → φ、ϵ → ε、ϑ → θ、ϖ → π、ϱ → ρ、ς → σ、ϐ → β）。
fn normalize_greek(ch: char) -> char {
    match ch {
        '\u{3D5}' => '\u{3C6}',
        '\u{3F5}' => '\u{3B5}',
        '\u{3D1}' => '\u{3B8}',
        '\u{3D6}' => '\u{3C0}',
        '\u{3F1}' => '\u{3C1}',
        '\u{3C2}' => '\u{3C3}',
        '\u{3D0}' => '\u{3B2}',
        other => other,
    }
}

/// LaTeX 的希腊字母命令 → 字母（`\varphi` 这类变体也认）。
fn latex_greek(name: &str) -> Option<char> {
    let name = name.strip_prefix("var").unwrap_or(name);
    Some(match name {
        "alpha" => 'α',
        "beta" => 'β',
        "gamma" => 'γ',
        "delta" => 'δ',
        "epsilon" => 'ε',
        "zeta" => 'ζ',
        "eta" => 'η',
        "theta" => 'θ',
        "iota" => 'ι',
        "kappa" => 'κ',
        "lambda" => 'λ',
        "mu" => 'μ',
        "nu" => 'ν',
        "xi" => 'ξ',
        "pi" => 'π',
        "rho" => 'ρ',
        "sigma" => 'σ',
        "tau" => 'τ',
        "upsilon" => 'υ',
        "phi" => 'φ',
        "chi" => 'χ',
        "psi" => 'ψ',
        "omega" => 'ω',
        "Gamma" => 'Γ',
        "Delta" => 'Δ',
        "Theta" => 'Θ',
        "Lambda" => 'Λ',
        "Xi" => 'Ξ',
        "Pi" => 'Π',
        "Sigma" => 'Σ',
        "Upsilon" => 'Υ',
        "Phi" => 'Φ',
        "Psi" => 'Ψ',
        "Omega" => 'Ω',
        _ => return None,
    })
}

/// 文本里出现过的希腊字母：Unicode 写法的（γφ、κ、Θ），也有 LaTeX 写法的（`\gamma_\phi`）。
/// 译文缓存里公式常被译成 LaTeX，而要点里模型写的是 Unicode 字母——两种写法认成同一个符号
/// （第 9 篇「置信度参数」那一节：输入是 `\gamma_\phi`，要点写 γφ，四条都对得上）。
fn greek_in(text: &str) -> HashSet<char> {
    let chars: Vec<char> = text.chars().collect();
    let mut found = HashSet::new();
    let mut at = 0;
    while at < chars.len() {
        let ch = chars[at];
        if is_greek(ch) {
            found.insert(normalize_greek(ch));
            at += 1;
        } else if ch == '\\' {
            let start = at + 1;
            let mut end = start;
            while end < chars.len() && chars[end].is_ascii_alphabetic() {
                end += 1;
            }
            if let Some(letter) = (end > start)
                .then(|| chars[start..end].iter().collect::<String>())
                .and_then(|name| latex_greek(&name))
            {
                found.insert(letter);
            }
            at = end.max(start);
        } else {
            at += 1;
        }
    }
    found
}

/// 文字里点名的事物：是术语的拉丁词（英文句子开头那个词的大写是语法要的，不算）。
fn terms_in(text: &str) -> Vec<String> {
    // 英文句子开头那个词的大写是语法要的，不点名——只豁免「首字母大写」这一种形状的；
    // 带数字、中间有大写的（F1、AVeriTeC）在句子开头也是术语，照查。
    let lead = leading_english_word(text);
    latin_words(text)
        .into_iter()
        .filter(|word| is_term(word) && !(Some(word.as_str()) == lead && is_proper_name(word)))
        .collect()
}

/// 一条要点里能拿来对原文的东西：数字、点名的事物、希腊字母。
fn has_anchor(text: &str) -> bool {
    !numbers_in(text).is_empty() || !terms_in(text).is_empty() || !greek_in(text).is_empty()
}

/// 一条要点的依据是不是都在这一段里。数字和点名的事物在任何情况下都必须出自这一段；
/// 除此之外按输入的语言再比一次内容：
/// - 输入是中文（译文）、要点也是中文：要点与这一段的字符二元组重合度不到两成，认定不是出自这一段；
/// - 输入是英文、要点也是英文：要点里的英文实词过半要在这段里找得到（按粗词干）；
/// - 比不了的（比如英文输入、中文要点）：要点至少带一个数字或点名的事物，光有说法的不算有依据。
fn point_supported(point: &str, paragraph: &Facts) -> bool {
    if !paragraph.names_supported(point) {
        return false;
    }
    let cjk_chars = point.chars().filter(|ch| is_cjk(*ch)).count();
    if paragraph.has_cjk && cjk_chars >= 2 {
        let mine = cjk_bigrams(point);
        let shared = mine
            .iter()
            .filter(|pair| paragraph.bigrams.contains(*pair))
            .count();
        return mine.len() < 4 || shared * 5 >= mine.len();
    }
    let content: Vec<String> = point
        .split(|ch: char| !ch.is_ascii_alphabetic())
        .filter(|word| word.len() >= 4 && !is_fill_word(&word.to_lowercase()))
        .map(stem)
        .collect();
    if paragraph.has_latin && content.len() >= 2 {
        let matched = content
            .iter()
            .filter(|word| paragraph.stems.contains(*word))
            .count();
        return matched * 2 >= content.len();
    }
    has_anchor(point)
}

/// 防编造校验：段号越界的丢、超长的丢、重复的丢、整节里都找不到依据的丢；最多 8 条；
/// 小结里的数字和点名的事物在整节里找不到就不显示小结；小结截到上限。
pub fn validate(parsed: ParsedDigest, paragraphs: &[String]) -> ParsedDigest {
    validate_with_dropped(parsed, paragraphs).0
}

/// 与 [`validate`] 相同，另外把丢了的东西逐条交出来（五期 E-2/F8）：调质量时要看得到
/// 「丢了哪一条、因为什么丢」。留不下的小结原稿也在里面。
pub fn validate_with_dropped(
    parsed: ParsedDigest,
    paragraphs: &[String],
) -> (ParsedDigest, Vec<Dropped>) {
    let facts: Vec<Facts> = paragraphs.iter().map(|text| Facts::of(text)).collect();
    let whole = Facts::of(&paragraphs.join("\n"));
    let mut dropped = Vec::new();
    let summary = squash(&parsed.summary);
    let summary = if whole.names_supported(&summary) {
        clamp_chars(&summary, MAX_SUMMARY_CHARS)
    } else {
        dropped.push(Dropped::summary(&summary));
        String::new()
    };
    let mut points = Vec::new();
    for point in parsed.points {
        // 没有文字的条目没什么可记的，直接跳过（后面几档判断都当它不存在）。
        if point.text.trim().is_empty() {
            continue;
        }
        if points.len() >= MAX_POINTS {
            record(
                &mut dropped,
                Dropped::point("extra", &squash(&point.text), point.source),
            );
            continue;
        }
        let text = squash(&point.text);
        // 超过 40 个字的整条不要，不截：在分句处截出来的是半句话——第 9 篇首轮 112 条里有 8 条
        // 截成了残句（「输出限定为 CONFIRMED、REJECTED」漏了第三种结果，「实验在 Intel(R) Xeon」
        // 没了下半句）。到这里还超的，是 [`generate`] 让模型重写了一遍以后仍然超的那几条。
        if over_limit(&text) {
            record(
                &mut dropped,
                Dropped::point("overlong", &text, point.source),
            );
            continue;
        }
        if points.iter().any(|kept: &DigestPoint| kept.text == text) {
            record(
                &mut dropped,
                Dropped::point("duplicate", &text, point.source),
            );
            continue;
        }
        // 先看它自己标的段；标错了（别的段里有依据）就改挂到那一段；都没有依据的丢掉。
        let source = std::iter::once(point.source)
            .chain(1..=facts.len())
            .filter(|source| (1..=facts.len()).contains(source))
            .find(|source| point_supported(&text, &facts[source - 1]));
        let Some(source) = source else {
            record(
                &mut dropped,
                Dropped::point("unsupported", &text, point.source),
            );
            continue;
        };
        points.push(DigestPoint { text, source });
    }
    // 「数据与结果」（v0.4.3 C 线第 5 条）：与要点同一套防编造——数据集名、指标名、数值必须
    // 真的出自所标的那一段；找不到依据的记 unsupported，重复的记 duplicate，超上限的记 extra。
    let mut datasets = Vec::new();
    for dataset in parsed.datasets {
        let name = squash(&dataset.name);
        if name.is_empty() {
            continue;
        }
        if datasets.len() >= MAX_DATASETS {
            record(&mut dropped, Dropped::dataset("extra", &name, dataset.source));
            continue;
        }
        if datasets
            .iter()
            .any(|kept: &DigestDataset| kept.name.eq_ignore_ascii_case(&name))
        {
            record(&mut dropped, Dropped::dataset("duplicate", &name, dataset.source));
            continue;
        }
        let source = std::iter::once(dataset.source)
            .chain(1..=facts.len())
            .filter(|source| (1..=facts.len()).contains(source))
            .find(|source| dataset_supported(&name, &facts[source - 1]));
        let Some(source) = source else {
            record(&mut dropped, Dropped::dataset("unsupported", &name, dataset.source));
            continue;
        };
        datasets.push(DigestDataset { name, source });
    }
    let mut results = Vec::new();
    for result in parsed.results {
        let metric = squash(&result.metric);
        let value = squash(&result.value);
        if metric.is_empty() || value.is_empty() {
            continue;
        }
        if results.len() >= MAX_RESULTS {
            record(
                &mut dropped,
                Dropped::result("extra", &format!("{metric} {value}"), result.source),
            );
            continue;
        }
        if results
            .iter()
            .any(|kept: &DigestResult| kept.metric == metric && kept.value == value)
        {
            record(
                &mut dropped,
                Dropped::result("duplicate", &format!("{metric} {value}"), result.source),
            );
            continue;
        }
        let source = std::iter::once(result.source)
            .chain(1..=facts.len())
            .filter(|source| (1..=facts.len()).contains(source))
            .find(|source| result_supported(&metric, &value, &facts[source - 1]));
        let Some(source) = source else {
            record(
                &mut dropped,
                Dropped::result("unsupported", &format!("{metric} {value}"), result.source),
            );
            continue;
        };
        results.push(DigestResult { metric, value, source });
    }
    (
        ParsedDigest {
            summary,
            points,
            datasets,
            results,
        },
        dropped,
    )
}

/// 数据集名的每个词（字母数字段或连续汉字）都在这一段里：名称通常英文多词，允许
/// 断词、连字符与空白上的差异。
fn dataset_supported(name: &str, paragraph: &Facts) -> bool {
    let tokens: Vec<&str> = name
        .split(|ch: char| !(ch.is_ascii_alphanumeric() || is_cjk(ch)))
        .filter(|token| !token.is_empty())
        .collect();
    !tokens.is_empty() && tokens.iter().all(|token| paragraph.has_word(token))
}

/// 实验结果：指标名的词都在、数值里的数（[`numbers_in`]）都在这一段里。
fn result_supported(metric: &str, value: &str, paragraph: &Facts) -> bool {
    dataset_supported(metric, paragraph)
        && numbers_in(value)
            .iter()
            .all(|number| paragraph.has_number(number))
}

/// 记一条丢掉的东西；到了上限就不再记（行不能无限长，前面这些已经够看出是怎么变薄的）。
fn record(dropped: &mut Vec<Dropped>, entry: Dropped) {
    if dropped.len() < MAX_DROPPED {
        dropped.push(entry);
    }
}

/// 一次调用的输出上限（token）。正文本身几百个 token 就够；给到这么多是留给思考的——关不掉
/// 思考的模型（服务端不认「关思考」的参数时，llm 那一层先降到 low 档重发，low 也不认才去掉
/// 参数、等于按默认档思考）先把上限花在思考上，给小了正文就是空的（五期 E-2 第 9 篇实测：
/// 智谱 glm-5.3-flash 关思考被 400 拒了，900 个 token 全成了思考；默认档下一节思考两千到
/// 七千多个 token）。
/// 要点这一类调用对智谱改发 reasoning_effort: low（provider::digest_thinking_style），平时用不到这么多。
pub const OUTPUT_BUDGET_TOKENS: u32 = 16000;

/// 一次调用的产出：校验过的小结与要点，连同这一回的用量（服务端没报就是 None），
/// 以及这一节丢掉的东西（五期 E-2/F8）。
pub struct Generated {
    pub digest: ParsedDigest,
    pub usage: Option<llm::TokenUsage>,
    pub dropped: Vec<Dropped>,
}

/// 生成一个节的小结与要点（校验过的那一稿）：一次调用；有超长的要点时，只让模型把那几条
/// 改写一遍，再问一次。
///
/// 模型偶尔不守「每条不超过 40 个字」（思考压得低的模型更常这样，第 9 篇实测约四成的要点超）。
/// 超了的不截——在分句处截出来的是半句话（截出过「输出限定为 CONFIRMED、REJECTED」，漏了第三种
/// 结果）——而是把那几条单独拎出来让它改写到 40 个字以内，改好的放回原位；改写以后还超的、
/// 或者改得没有依据的，整条不采用（见 [`validate`]）。别处没超的要点一个字不动。
/// 丢了什么记在 [`Generated::dropped`]：校验时丢的那几条，加上改写那一回没有改出来的超长原稿
/// （它们在校验以前就不在名单里了，校验看不见）。
pub async fn generate(
    endpoint: &Endpoint,
    title: &str,
    paragraphs: &[String],
) -> Result<Generated, String> {
    let options = ChatOptions {
        max_tokens: Some(OUTPUT_BUDGET_TOKENS),
        disable_thinking: true,
        timeout: std::time::Duration::from_secs(600),
        ..ChatOptions::default()
    };
    let messages = build_messages(title, paragraphs);
    let first = ask(endpoint, &messages, &options).await?;
    let draft = parse_reply(&first.content)?;
    let mut usage = first.usage;
    let over: Vec<usize> = draft
        .points
        .iter()
        .enumerate()
        .filter(|(_, point)| over_limit(&squash(&point.text)))
        .map(|(index, _)| index)
        .collect();
    let mut lost = Vec::new();
    let points = if over.is_empty() {
        draft.points
    } else {
        let mut again = messages;
        again.push(ChatMessage::assistant(first.content.clone()));
        let long: Vec<DigestPoint> = over.iter().map(|&index| draft.points[index].clone()).collect();
        again.push(ChatMessage::user(rewrite_request(&long)));
        // 第二回没成（调用失败、回空、不是 JSON）：就用第一稿，超长的那几条不采用。
        let rewritten = match ask(endpoint, &again, &options).await {
            Ok(second) => {
                usage = add_usage(usage, second.usage);
                parse_reply(&second.content)
                    .map(|redone| redone.points)
                    .unwrap_or_default()
            }
            Err(_) => Vec::new(),
        };
        let (spliced, missing) = splice_with_losses(draft.points, &over, rewritten);
        lost = missing;
        spliced
    };
    let (digest, mut dropped) = validate_with_dropped(
        ParsedDigest {
            summary: draft.summary,
            points,
            datasets: draft.datasets,
            results: draft.results,
        },
        paragraphs,
    );
    // 改写那一回没有顶上来的超长原稿：就这样丢了，也记一笔。
    for point in lost {
        record(
            &mut dropped,
            Dropped::point("overlong", &squash(&point.text), point.source),
        );
    }
    Ok(Generated {
        digest,
        usage,
        dropped,
    })
}

/// 把第一稿里超长的那几条（`over` 是它们的下标）换成改写以后的：段号跟得上的放回原条目的
/// 位置上；段号变了的按段号插进正文顺序里。文字重复的只留第一条。
///
/// 另外交出没有改写顶上来的超长原稿：改写那一回没把它改出来，这一条就从名单里消失了——
/// 校验看不见它，得在这里记下来（五期 E-2/F8）。换了段号的改写也算顶上来了一条（按条数相抵）。
fn splice_with_losses(
    mut points: Vec<DigestPoint>,
    over: &[usize],
    rewritten: Vec<DigestPoint>,
) -> (Vec<DigestPoint>, Vec<DigestPoint>) {
    let mut rest = rewritten;
    let mut seen = HashSet::new();
    let mut result: Vec<DigestPoint> = Vec::new();
    let mut lost = Vec::new();
    for (index, point) in points.drain(..).enumerate() {
        if over.contains(&index) {
            // 这一条的改写：段号相同的那些。
            let mine: Vec<DigestPoint> = rest
                .iter()
                .filter(|item| item.source == point.source)
                .cloned()
                .collect();
            rest.retain(|item| item.source != point.source);
            if mine.is_empty() {
                lost.push(point);
            }
            result.extend(mine);
        } else {
            result.push(point);
        }
    }
    // 换了段号的改写也算顶上来了一条：按条数与没对上的原稿相抵（先到先配）。
    let covered = lost.len().min(rest.len());
    lost.drain(..covered);
    for point in rest {
        let at = result
            .iter()
            .position(|kept| kept.source > point.source)
            .unwrap_or(result.len());
        result.insert(at, point);
    }
    result.retain(|point| seen.insert(point.text.clone()));
    (result, lost)
}

/// 发一回；回空正文（思考把输出上限花光了）按失败报。
async fn ask(
    endpoint: &Endpoint,
    messages: &[ChatMessage],
    options: &ChatOptions,
) -> Result<llm::ChatOutcome, String> {
    let outcome = llm::chat_once(endpoint, messages, options)
        .await
        .map_err(|e| format!("要点生成调用失败：{e}"))?;
    if outcome.content.trim().is_empty() {
        return Err(
            if outcome.finish_reason.as_deref() == Some("length") {
                "模型把输出上限都花在思考上了，没有给出正文"
            } else {
                "模型没有给出正文"
            }
            .to_string(),
        );
    }
    Ok(outcome)
}

/// 一条要点是不是超过了字数上限（空白压平以后数）。
fn over_limit(text: &str) -> bool {
    text.chars().count() > MAX_POINT_CHARS
}

/// 改写那一回的追问：把超长的那几条连段号一起列出来。
fn rewrite_request(over: &[DigestPoint]) -> String {
    let listed = over
        .iter()
        .map(|point| format!("- 第 {} 段：「{}」", point.source, point.text))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "上面有 {} 条要点超过了 40 个字：\n{listed}\n把这几条各改写成不超过 40 个字的一条\
         （放不下就拆成两条）；数字、名称、段号都不要改，不要为了凑短删掉数字和名称。\
         照原格式只输出改写以后的这几条，小结不用再写：{{\"p\":[{{\"t\":\"…\",\"n\":1}}]}}",
        over.len()
    )
}

/// 两回的用量相加（服务端哪一回没报，那一回按 0 算）。
fn add_usage(
    first: Option<llm::TokenUsage>,
    second: Option<llm::TokenUsage>,
) -> Option<llm::TokenUsage> {
    let sum = |a: Option<u64>, b: Option<u64>| Some(a.unwrap_or(0) + b.unwrap_or(0));
    match (first, second) {
        (None, None) => None,
        (a, b) => Some(llm::TokenUsage {
            prompt_tokens: sum(
                a.as_ref().and_then(|usage| usage.prompt_tokens),
                b.as_ref().and_then(|usage| usage.prompt_tokens),
            ),
            completion_tokens: sum(
                a.as_ref().and_then(|usage| usage.completion_tokens),
                b.as_ref().and_then(|usage| usage.completion_tokens),
            ),
            total_tokens: sum(
                a.as_ref().and_then(|usage| usage.total_tokens),
                b.as_ref().and_then(|usage| usage.total_tokens),
            ),
        }),
    }
}

// ── 库表 ─────────────────────────────────────────────────────────

fn model_configured(conn: &Connection) -> bool {
    crate::provider::get_active_provider(conn)
        .ok()
        .flatten()
        .is_some()
}

/// 设置里的「自动生成要点」开着吗（没设过按关着算：v0.4.7 起默认不自动生成）。
pub fn auto_digest_on(conn: &Connection) -> bool {
    crate::settings::get_setting(conn, SETTING_AUTO_DIGEST)
        .ok()
        .flatten()
        .as_deref()
        == Some("on")
}

fn counts_of(conn: &Connection, paper_id: i64) -> Result<SyncReport, String> {
    let mut report = SyncReport {
        model_configured: model_configured(conn),
        ..SyncReport::default()
    };
    let mut stmt = conn
        .prepare(
            "SELECT section_key, status FROM outline_digest WHERE paper_id = ?1
             ORDER BY position, id",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([paper_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (key, status) = row.map_err(|e| e.to_string())?;
        report.total += 1;
        match status.as_str() {
            "todo" => {
                report.todo += 1;
                report.missing_input.push(key);
            }
            "queued" => report.queued += 1,
            "running" => report.running += 1,
            "done" => report.done += 1,
            _ => report.failed += 1,
        }
    }
    Ok(report)
}

/// 前端打开文献（或节目录变了）时报一次：节目录 + 每节的输入指纹。
///
/// 指纹没变的节原样留着（已生成的继续有效、失败的等读者重试）；指纹变了的节清掉旧结果、
/// 回到 todo（等前端补送段落）。目录里已经没有的节删掉。`current_key` 是当前所在的节：
/// 它排在队列最前面。返回各状态的节数与还缺输入的节。
pub fn sync(
    conn: &Connection,
    paper_id: i64,
    items: &[DigestItem],
    current_key: Option<&str>,
) -> Result<SyncReport, String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    if items.is_empty() {
        tx.execute("DELETE FROM outline_digest WHERE paper_id = ?1", [paper_id])
            .map_err(|e| e.to_string())?;
    } else {
        let placeholders = (2..=items.len() + 1)
            .map(|index| format!("?{index}"))
            .collect::<Vec<_>>()
            .join(", ");
        let mut params: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(paper_id)];
        params.extend(
            items
                .iter()
                .map(|item| Box::new(item.key.clone()) as Box<dyn rusqlite::ToSql>),
        );
        tx.execute(
            &format!(
                "DELETE FROM outline_digest
                 WHERE paper_id = ?1 AND section_key NOT IN ({placeholders})"
            ),
            rusqlite::params_from_iter(params),
        )
        .map_err(|e| e.to_string())?;
    }
    for item in items {
        let boost = i64::from(current_key == Some(item.key.as_str()));
        tx.execute(
            "INSERT INTO outline_digest(paper_id, section_key, title, level, position, fingerprint, boost, schema_version)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 2)
             ON CONFLICT(paper_id, section_key) DO UPDATE SET
                 title = excluded.title,
                 level = excluded.level,
                 position = excluded.position,
                 boost = excluded.boost,
                 fingerprint = excluded.fingerprint,
                 paragraphs_json = CASE WHEN outline_digest.fingerprint = excluded.fingerprint
                                        THEN outline_digest.paragraphs_json ELSE '' END,
                 status = CASE WHEN outline_digest.fingerprint = excluded.fingerprint
                               AND outline_digest.schema_version = 2
                               THEN outline_digest.status ELSE 'todo' END,
                 attempts = CASE WHEN outline_digest.fingerprint = excluded.fingerprint
                                 AND outline_digest.schema_version = 2
                                 THEN outline_digest.attempts ELSE 0 END,
                 summary = CASE WHEN outline_digest.fingerprint = excluded.fingerprint
                                AND outline_digest.schema_version = 2
                                THEN outline_digest.summary ELSE '' END,
                 points_json = CASE WHEN outline_digest.fingerprint = excluded.fingerprint
                                    AND outline_digest.schema_version = 2
                                    THEN outline_digest.points_json ELSE '[]' END,
                 datasets_json = CASE WHEN outline_digest.fingerprint = excluded.fingerprint
                                      AND outline_digest.schema_version = 2
                                      THEN outline_digest.datasets_json ELSE '[]' END,
                 results_json = CASE WHEN outline_digest.fingerprint = excluded.fingerprint
                                     AND outline_digest.schema_version = 2
                                     THEN outline_digest.results_json ELSE '[]' END,
                 dropped_json = CASE WHEN outline_digest.fingerprint = excluded.fingerprint
                                     AND outline_digest.schema_version = 2
                                     THEN outline_digest.dropped_json ELSE '[]' END,
                 error = CASE WHEN outline_digest.fingerprint = excluded.fingerprint
                              AND outline_digest.schema_version = 2
                              THEN outline_digest.error ELSE '' END,
                 updated_at = CASE WHEN outline_digest.fingerprint = excluded.fingerprint
                                   AND outline_digest.schema_version = 2
                                   THEN outline_digest.updated_at ELSE datetime('now') END",
            rusqlite::params![
                paper_id,
                item.key,
                item.title,
                item.level,
                item.position,
                item.fingerprint,
                boost
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    let report = counts_of(&tx, paper_id)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(report)
}

/// 前端补送输入：还在等输入（todo）、指纹对得上的节进入队列。返回送到的节数
/// （段落为空的不算——那一节没有正文可写）。
pub fn put_inputs(
    conn: &Connection,
    paper_id: i64,
    inputs: &[DigestInput],
) -> Result<usize, String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut sent = 0;
    for input in inputs.iter().filter(|input| !input.paragraphs.is_empty()) {
        let paragraphs = serde_json::to_string(&input.paragraphs).map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO outline_digest(paper_id, section_key, fingerprint, paragraphs_json, status)
             VALUES (?1, ?2, ?3, ?4, 'queued')
             ON CONFLICT(paper_id, section_key) DO UPDATE SET
                 paragraphs_json = CASE WHEN outline_digest.status = 'todo'
                                            AND outline_digest.fingerprint = excluded.fingerprint
                                        THEN excluded.paragraphs_json
                                        ELSE outline_digest.paragraphs_json END,
                 status = CASE WHEN outline_digest.status = 'todo'
                                   AND outline_digest.fingerprint = excluded.fingerprint
                               THEN 'queued' ELSE outline_digest.status END,
                 attempts = CASE WHEN outline_digest.status = 'todo'
                                    AND outline_digest.fingerprint = excluded.fingerprint
                                 THEN 0 ELSE outline_digest.attempts END,
                 updated_at = CASE WHEN outline_digest.status = 'todo'
                                      AND outline_digest.fingerprint = excluded.fingerprint
                                   THEN datetime('now') ELSE outline_digest.updated_at END",
            rusqlite::params![paper_id, input.key, input.fingerprint, paragraphs],
        )
        .map_err(|e| e.to_string())?;
        sent += 1;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(sent)
}

/// 读者点了「重试」：失败的节重新排队（只对有输入的节）。读者点的，算手动节：
/// 「自动生成要点」关着时 worker 也认领它（v0.4.7）。
pub fn retry(conn: &Connection, paper_id: i64, key: &str) -> Result<(), String> {
    let changed = conn
        .execute(
            "UPDATE outline_digest
             SET status = 'queued', manual = 1, attempts = 0, error = '', dropped_json = '[]',
                 updated_at = datetime('now')
             WHERE paper_id = ?1 AND section_key = ?2 AND status = 'failed' AND paragraphs_json != ''",
            rusqlite::params![paper_id, key],
        )
        .map_err(|e| e.to_string())?;
    if changed == 0 {
        return Err(format!("这一节没有可重试的要点生成：{key}"));
    }
    Ok(())
}

/// 读者对这一篇点了手动抽取（v0.4.7：知识页 / 脉络页的「立即抽取」「重新抽取」）：
/// 这一篇还没有要点的节标成手动节——失败的节重新排队（与 [`retry`] 同一语义），排队 / 等输入的
/// 节只记上「读者要它」。之后 [`step`] 在「自动生成要点」关着时也认领这些节；done 的节不动
/// （指纹去重本来就挡着，别把生成过的重跑一遍）。返回标了几节。
pub fn request_paper(conn: &Connection, paper_id: i64) -> Result<usize, String> {
    conn.execute(
        "UPDATE outline_digest
         SET status = CASE WHEN status = 'failed' THEN 'queued' ELSE status END,
             manual = 1,
             attempts = CASE WHEN status = 'failed' THEN 0 ELSE attempts END,
             error = CASE WHEN status = 'failed' THEN '' ELSE error END,
             dropped_json = CASE WHEN status = 'failed' THEN '[]' ELSE dropped_json END,
             updated_at = CASE WHEN status = 'failed' THEN datetime('now') ELSE updated_at END
         WHERE paper_id = ?1 AND status IN ('todo', 'queued', 'failed')",
        [paper_id],
    )
    .map_err(|e| format!("标记手动要点失败：{e}"))
}

/// 当前所在的节换了：它（如果还在排队）排到最前面。
pub fn focus(conn: &Connection, paper_id: i64, key: &str) -> Result<(), String> {
    conn.execute(
        "UPDATE outline_digest
         SET boost = CASE WHEN section_key = ?2 THEN 1 ELSE 0 END, updated_at = datetime('now')
         WHERE paper_id = ?1 AND status IN ('todo', 'queued')",
        rusqlite::params![paper_id, key],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 这篇各节此刻的状态（按目录顺序）。
pub fn status(conn: &Connection, paper_id: i64) -> Result<DigestStatus, String> {
    let mut stmt = conn
        .prepare(
            "SELECT section_key, status, summary, points_json, datasets_json, results_json, attempts, error
             FROM outline_digest WHERE paper_id = ?1 ORDER BY position, id",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([paper_id], |row| {
            Ok(DigestState {
                key: row.get(0)?,
                status: row.get(1)?,
                summary: row.get(2)?,
                points: serde_json::from_str(&row.get::<_, String>(3)?).unwrap_or_default(),
                datasets: serde_json::from_str(&row.get::<_, String>(4)?).unwrap_or_default(),
                results: serde_json::from_str(&row.get::<_, String>(5)?).unwrap_or_default(),
                attempts: row.get(6)?,
                error: row.get(7)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let items = rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    let manual_pending = conn
        .query_row(
            "SELECT COUNT(*) FROM outline_digest
             WHERE paper_id = ?1 AND manual = 1 AND status IN ('queued', 'running')",
            [paper_id],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| e.to_string())? as usize;
    Ok(DigestStatus {
        model_configured: model_configured(conn),
        auto_digest: auto_digest_on(conn),
        manual_pending,
        items,
    })
}

/// worker 启动时调：上一次运行中途退出的「正在生成」放回队列。
pub fn recover(conn: &Connection) {
    let _ = conn.execute(
        "UPDATE outline_digest SET status = 'queued' WHERE status = 'running'",
        [],
    );
}

struct Job {
    id: i64,
    title: String,
    fingerprint: String,
    paragraphs_json: String,
    attempts: i64,
}

/// 认领下一个排队的节（当前所在的节优先，其余按目录顺序）。没有活返回 None。
/// `auto` = 「自动生成要点」开着：关着时只认领读者点过的节（`manual = 1`，见 [`request_paper`]）。
fn claim(conn: &Connection, auto: bool) -> Result<Option<Job>, String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let job = tx
        .query_row(
            "SELECT id, title, fingerprint, paragraphs_json, attempts FROM outline_digest
             WHERE status = 'queued' AND paragraphs_json != '' AND (?1 OR manual = 1)
             ORDER BY boost DESC, position, id LIMIT 1",
            [auto],
            |row| {
                Ok(Job {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    fingerprint: row.get(2)?,
                    paragraphs_json: row.get(3)?,
                    attempts: row.get(4)?,
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(job) = &job {
        tx.execute(
            "UPDATE outline_digest SET status = 'running', updated_at = datetime('now') WHERE id = ?1",
            [job.id],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(job)
}

/// 后台跑一步：有排队的节就生成一个（返回 true 让循环立即再试）；没有活返回 false。
/// 设置里的「自动生成要点」关着时只认领读者点过的节（v0.4.7，[`request_paper`]）；其余排队的节
/// 原地等着，开关再打开循环自己会接着做。
/// 失败的节记一次尝试：没到上限放回队列，到了标 failed。
pub async fn step(db: &Db, endpoint: &Endpoint) -> bool {
    let job = {
        let Ok(conn) = db.lock() else {
            return false;
        };
        match claim(&conn, auto_digest_on(&conn)) {
            Ok(job) => job,
            Err(_) => return false,
        }
    };
    let Some(job) = job else {
        return false;
    };
    let paragraphs: Vec<String> = serde_json::from_str(&job.paragraphs_json).unwrap_or_default();
    let started = std::time::Instant::now();
    let outcome = generate(endpoint, &job.title, &paragraphs).await;
    let elapsed_ms = started.elapsed().as_millis() as i64;
    let Ok(conn) = db.lock() else {
        return true;
    };
    // 两个写回都带着「指纹还是认领时的那一个」：生成期间这一节重译了，这份结果作废。
    match outcome {
        Ok(generated) => {
            let digest = generated.digest;
            let points = serde_json::to_string(&digest.points).unwrap_or_else(|_| "[]".to_string());
            let datasets =
                serde_json::to_string(&digest.datasets).unwrap_or_else(|_| "[]".to_string());
            let results =
                serde_json::to_string(&digest.results).unwrap_or_else(|_| "[]".to_string());
            // 丢了什么一并记下（五期 E-2/F8）：调质量时看得到这一节是怎么变薄的。
            let dropped =
                serde_json::to_string(&generated.dropped).unwrap_or_else(|_| "[]".to_string());
            // 用量记下来（服务端没报是 0）：排查「怎么这么慢 / 这么贵」用。
            let tokens = |value: Option<u64>| value.and_then(|v| i64::try_from(v).ok()).unwrap_or(0);
            let _ = conn.execute(
                "UPDATE outline_digest
                 SET status = 'done', summary = ?2, points_json = ?3, model = ?4, error = '',
                     datasets_json = ?6, results_json = ?7, schema_version = ?8,
                     prompt_tokens = ?9, completion_tokens = ?10, elapsed_ms = ?11, dropped_json = ?12,
                     manual = 0, updated_at = datetime('now')
                 WHERE id = ?1 AND fingerprint = ?5",
                rusqlite::params![
                    job.id,
                    digest.summary,
                    points,
                    endpoint.model,
                    job.fingerprint,
                    datasets,
                    results,
                    SCHEMA_VERSION,
                    tokens(generated.usage.as_ref().and_then(|usage| usage.prompt_tokens)),
                    tokens(generated.usage.as_ref().and_then(|usage| usage.completion_tokens)),
                    elapsed_ms,
                    dropped
                ],
            );
        }
        Err(message) => {
            let attempts = job.attempts + 1;
            let status = if attempts >= MAX_ATTEMPTS {
                "failed"
            } else {
                "queued"
            };
            // 读者点的这一节没生成出来：没到上限还放回队列接着试（manual 留着）；到了上限标 failed，
            // 这一次的手动请求算用掉了（读者再点「重试」重新算）。
            let manual = i64::from(status == "queued");
            // 这一回没生成出来，没有「丢了什么」可记；上一回留下的清掉。
            let _ = conn.execute(
                "UPDATE outline_digest
                 SET status = ?2, attempts = ?3, error = ?4, elapsed_ms = ?6, dropped_json = '[]',
                     manual = ?7,
                     updated_at = datetime('now')
                 WHERE id = ?1 AND fingerprint = ?5",
                rusqlite::params![
                    job.id,
                    status,
                    attempts,
                    clamp_chars(&message, MAX_ERROR_CHARS),
                    job.fingerprint,
                    elapsed_ms,
                    manual
                ],
            );
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::mock::{MockServer, RecordedRequest, Scripted};
    use std::sync::Arc;

    fn setup() -> Db {
        let conn = Connection::open_in_memory().expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        // 这些用例测的多是产线本身（开着的时候怎么生成）：先明确打开「自动生成要点」。
        // 缺省是关的，由 the_auto_digest_switch_pauses_the_queue 与 request_paper_* 守着。
        crate::settings::set_setting(&conn, SETTING_AUTO_DIGEST, "on").expect("auto digest on");
        Db::new(conn)
    }

    fn seed_paper(conn: &Connection, id: i64) {
        conn.execute(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (?1, ?2, ?3, ?4, 1)",
            rusqlite::params![
                id,
                format!("论文{id}"),
                format!("papers/{id}.pdf"),
                format!("h{id}")
            ],
        )
        .expect("seed paper");
    }

    fn item(key: &str, position: i64, fingerprint: &str) -> DigestItem {
        DigestItem {
            key: key.to_string(),
            title: format!("节 {key}"),
            level: 0,
            position,
            fingerprint: fingerprint.to_string(),
        }
    }

    fn input(key: &str, fingerprint: &str, paragraphs: &[&str]) -> DigestInput {
        DigestInput {
            key: key.to_string(),
            fingerprint: fingerprint.to_string(),
            paragraphs: paragraphs.iter().map(|text| text.to_string()).collect(),
        }
    }

    fn endpoint_of(server: &MockServer) -> Endpoint {
        Endpoint::new(format!("{}/v1", server.base_url), "k", "m")
    }

    /// 回一条 JSON 正文（content 是 `content.to_string()`）。
    fn reply(content: &Value) -> Scripted {
        let body = serde_json::json!({
            "choices": [{"message": {"role": "assistant", "content": content.to_string()}}],
            "usage": {"prompt_tokens": 120, "completion_tokens": 30},
        });
        Scripted::json(200, &body.to_string())
    }

    /// 各节的状态，写成 `键:状态`。
    fn status_of(conn: &Connection, paper_id: i64) -> Vec<String> {
        status(conn, paper_id)
            .expect("status")
            .items
            .into_iter()
            .map(|item| format!("{}:{}", item.key, item.status))
            .collect()
    }

    /// 各节的 boost（当前所在的节是不是排前面），写成 `键:boost`。
    fn boosts_of(conn: &Connection) -> Vec<String> {
        conn.prepare("SELECT section_key, boost FROM outline_digest ORDER BY position")
            .expect("prepare")
            .query_map([], |row| {
                Ok(format!(
                    "{}:{}",
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?
                ))
            })
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("rows")
    }

    #[test]
    fn prompt_carries_title_and_numbered_paragraphs() {
        let messages = build_messages(
            "3 Method",
            &["First para.".to_string(), "第二段。".to_string()],
        );
        assert!(messages[0].content.contains("只输出一个紧凑 JSON"));
        assert!(messages[0].content.contains("不许推测"));
        assert!(messages[1].content.contains("节标题：3 Method"));
        assert!(messages[1].content.contains("[1] First para."));
        assert!(messages[1].content.contains("[2] 第二段。"));
    }

    #[test]
    fn parse_accepts_fenced_json_and_alias_keys() {
        let paragraphs = vec!["在 AVeriTeC 上 macro-F1 为 83.1%。".to_string()];
        let reply = "说明\n```json\n{\"summary\":\"方法概述\",\"points\":[{\"text\":\"macro-F1 为 83.1%\",\"source\":\"1\"}],\"datasets\":[{\"name\":\"AVeriTeC\",\"n\":1}],\"results\":[{\"metric\":\"macro-F1\",\"value\":\"83.1%\",\"n\":1}]}\n```";
        let parsed = parse_digest(reply, &paragraphs).expect("parse");
        assert_eq!(
            parsed,
            ParsedDigest {
                summary: "方法概述".to_string(),
                points: vec![DigestPoint {
                    text: "macro-F1 为 83.1%".to_string(),
                    source: 1
                }],
                datasets: vec![DigestDataset {
                    name: "AVeriTeC".to_string(),
                    source: 1,
                }],
                results: vec![DigestResult {
                    metric: "macro-F1".to_string(),
                    value: "83.1%".to_string(),
                    source: 1,
                }],
            }
        );
        // d / r 整个缺席（老格式、正文里没有数据集）：按空处理，不算错。
        let plain = parse_digest(
            "{\"s\":\"小结\",\"p\":[{\"t\":\"macro-F1 为 83.1%\",\"n\":1}]}",
            &paragraphs,
        )
        .expect("parse");
        assert!(plain.datasets.is_empty() && plain.results.is_empty());
        assert!(parse_digest("没有对象", &paragraphs).is_err());
        assert!(parse_digest("{\"s\": 截断", &paragraphs).is_err());
    }

    /// 表驱动：防编造规则逐条（期望写成 `要点@段号`）。
    #[test]
    fn validation_table() {
        let paragraphs = [
            "H-GBF 在 AVeriTeC 上取得 64.46% 的 F1， compared with Vanilla 的 62.9%。".to_string(),
            "我们在四个基准上做了实验，结果表明检索到的三元组质量决定融合的效果。".to_string(),
            "The gold labels cover 1,000 claims in total.".to_string(),
            "H-GBF achieves an F1 score of 64.46% on AVeriTeC, compared with the vanilla baseline."
                .to_string(),
            "复合节点的 BBA 按 λφ = γφ · m̃φ({C, R}) 混合估计与算子界。".to_string(),
            "置信度 \\gamma_\\phi 由组标识符提供，并出现两次：一次在混合权重 \\lambda_\\phi 中。"
                .to_string(),
            "Yager 规则在冲突最多的基准上能区分冲突与无知。".to_string(),
            "κ 是取值 [0, 1] 的反驳极性归一化计数；¯W 落在 [0.36, 0.51]。".to_string(),
        ];
        let point = |text: &str, source: usize| DigestPoint {
            text: text.to_string(),
            source,
        };
        let kept = |points: Vec<DigestPoint>| -> Vec<String> {
            validate(
                ParsedDigest {
                    summary: String::new(),
                    points,
                    ..ParsedDigest::default()
                },
                &paragraphs,
            )
            .points
            .into_iter()
            .map(|point| format!("{}@{}", point.text, point.source))
            .collect()
        };
        // 正好压在上限上的一条（40 个字）：照留。
        let exactly = "实验表明检索到的三元组质量决定融合的效果，四个基准上都是这样的实验结果也都一致的";
        assert_eq!(exactly.chars().count(), MAX_POINT_CHARS);
        let cases: Vec<(&str, Vec<DigestPoint>, Vec<&str>)> = vec![
            (
                "正好 40 个字：留",
                vec![point(exactly, 2)],
                vec![
                    "实验表明检索到的三元组质量决定融合的效果，四个基准上都是这样的实验结果也都一致的@2",
                ],
            ),
            (
                "超长的不截：截出来会漏掉枚举的后项（第 9 篇实测截出过「输出限定为 CONFIRMED、REJECTED」）",
                vec![point(
                    "输出限定为 CONFIRMED、REJECTED、INSUFFICIENT EVIDENCE 三种判定结果",
                    1,
                )],
                vec![],
            ),
            (
                "段号 0（没给）：整节里找依据",
                vec![point("The F1 为 64.46%", 0)],
                vec!["The F1 为 64.46%@1"],
            ),
            (
                "段号越界：整节里找依据",
                vec![point("金标覆盖 1,000 条声明", 9)],
                vec!["金标覆盖 1,000 条声明@3"],
            ),
            (
                "数字、名称都出自那一段：留",
                vec![point("H-GBF 在 AVeriTeC 上 F1 达 64.46%", 1)],
                vec!["H-GBF 在 AVeriTeC 上 F1 达 64.46%@1"],
            ),
            (
                "数字那一段里没有、别的段里也没有：丢",
                vec![point("H-GBF 的 F1 为 70%", 1)],
                vec![],
            ),
            (
                "要点写整数、原文是小数：留",
                vec![point("H-GBF 的 F1 为 64%", 1)],
                vec!["H-GBF 的 F1 为 64%@1"],
            ),
            (
                "千分位的数两种写法都认",
                vec![point("金标覆盖 1,000 条声明", 3), point("共 1000 条", 3)],
                vec!["金标覆盖 1,000 条声明@3", "共 1000 条@3"],
            ),
            (
                "区间 [0,1] 对上原文 [0, 1]：留（第 9 篇冤枉的三条就是这种）",
                vec![point("κ为反驳极性三元组归一化计数，范围[0,1]", 8)],
                vec!["κ为反驳极性三元组归一化计数，范围[0,1]@8"],
            ),
            (
                "区间里是小数的也一样：留",
                vec![point("¯W∈[0.36,0.51]", 8)],
                vec!["¯W∈[0.36,0.51]@8"],
            ),
            (
                "区间里的数哪一段都没有：丢",
                vec![point("κ固定于 [2,7]", 1)],
                vec![],
            ),
            (
                "点名的事物哪一段都没有：丢",
                vec![point("GraphRAG 的 F1 为 64.46%", 1)],
                vec![],
            ),
            (
                "普通英文单词不算点名",
                vec![point("The F1 为 64.46%", 1)],
                vec!["The F1 为 64.46%@1"],
            ),
            (
                "中文段落：重合度够的留",
                vec![point("实验表明三元组质量决定融合效果", 2)],
                vec!["实验表明三元组质量决定融合效果@2"],
            ),
            (
                "中文段落：重合度不够（编的）丢，也不往英文段上挂",
                vec![point("作者声明这项工作没有局限", 2)],
                vec![],
            ),
            (
                "英文段落：实词过半对得上留",
                vec![point("F1 score 64.46% on AVeriTeC", 4)],
                vec!["F1 score 64.46% on AVeriTeC@4"],
            ),
            (
                "英文段落：实词对不上丢，也不往中文段上挂",
                vec![point("Experiments cover overall robustness", 4)],
                vec![],
            ),
            ("空要点：丢", vec![point("   ", 2)], vec![]),
            ("超过 40 字：整条不要", vec![point(&"很".repeat(41), 2)], vec![]),
            (
                "超过 40 字：分句处截下来的那一截也不要（哪怕那一截单独看有依据）",
                vec![point(&format!("金标覆盖 1,000 条声明，{}", "很".repeat(27)), 3)],
                vec![],
            ),
            (
                "重复的只留一条",
                vec![point("The F1 为 64.46%", 1), point("The F1 为 64.46%", 1)],
                vec!["The F1 为 64.46%@1"],
            ),
            (
                "标错了段号、别的段里有依据：改挂到那一段",
                vec![point("金标覆盖 1,000 条声明", 1)],
                vec!["金标覆盖 1,000 条声明@3"],
            ),
            (
                "要点里的希腊字母那一段里没有：改挂到有的那一段",
                vec![point("复合 BBA 按 λφ = γφ 混合估计", 1)],
                vec!["复合 BBA 按 λφ = γφ 混合估计@5"],
            ),
            (
                "要点里的希腊字母哪一段都没有：汉字重合得再多也丢",
                vec![point("实验表明κ决定融合的效果", 2)],
                vec![],
            ),
            (
                "译文把公式写成 LaTeX（\\gamma_\\phi）：要点里写 γφ 也认，同一个符号",
                vec![point("置信度γφ出现两次，混合权重λφ中也有", 6)],
                vec!["置信度γφ出现两次，混合权重λφ中也有@6"],
            ),
            (
                "首字母大写的专有名词也算点名：那一段里没有，改挂到有的那一段",
                vec![point("Yager 规则能区分冲突与无知", 2)],
                vec!["Yager 规则能区分冲突与无知@7"],
            ),
            (
                "专有名词哪一段都没有：汉字重合得再多也丢",
                vec![point("Smets 规则决定融合的效果", 2)],
                vec![],
            ),
            (
                "英文句子开头的普通单词不点名（Table 是句首大写；不在句首的 Table 下一格见）",
                vec![point("Table 1 covers 1,000 gold claims", 3)],
                vec!["Table 1 covers 1,000 gold claims@3"],
            ),
            (
                "不在句子开头的大写普通单词照旧点名：那一段里没有 Table 就不挂在这一段",
                vec![point("金标覆盖 1,000 条声明，见 Table 1", 3)],
                vec![],
            ),
            (
                "英文句子开头的术语（带数字）照查：那一段里没有就丢",
                vec![point("GPT-4.1 achieves an F1 score of 64.46%", 4)],
                vec![],
            ),
        ];
        for (name, points, expected) in cases {
            assert_eq!(kept(points), expected, "{name}");
        }
        // 最多 8 条：放宽以后（v0.4.3 C 线第 6 条）第 9 条起才算超出上限。
        let nine: Vec<DigestPoint> = ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛", "壬"]
            .iter()
            .map(|mark| point(&format!("The F1 为 64.46% {mark}"), 1))
            .collect();
        let kept_nine = kept(nine);
        assert_eq!(kept_nine.len(), MAX_POINTS);
        assert_eq!(kept_nine.last().map(String::as_str), Some("The F1 为 64.46% 辛@1"));
    }

    #[test]
    fn summary_needs_every_number_and_name_in_the_section() {
        let paragraphs = vec!["H-GBF 在 AVeriTeC 上取得 64.46% 的 F1。".to_string()];
        let summary_of = |summary: &str| {
            validate(
                ParsedDigest {
                    summary: summary.to_string(),
                    points: vec![],
                    ..ParsedDigest::default()
                },
                &paragraphs,
            )
            .summary
        };
        assert_eq!(
            summary_of("H-GBF 在 AVeriTeC 上取得 64.46% 的 F1"),
            "H-GBF 在 AVeriTeC 上取得 64.46% 的 F1"
        );
        assert_eq!(summary_of("提出 H-GBF，F1 达 64%"), "提出 H-GBF，F1 达 64%");
        // 通用缩写不点名：这一节里没出现过 LLM 这三个字母，小结里写了也不丢。
        assert_eq!(
            summary_of("H-GBF 配合 LLM 在 AVeriTeC 上取得 64.46% 的 F1"),
            "H-GBF 配合 LLM 在 AVeriTeC 上取得 64.46% 的 F1"
        );
        assert_eq!(summary_of("F1 达到 70%"), "", "数字不在整节里");
        assert_eq!(summary_of("提出 GraphRAG"), "", "名称不在整节里");
        assert_eq!(summary_of("  小结\n\n  有   空白  "), "小结 有 空白");
        let clamped = summary_of(&"长".repeat(200));
        assert_eq!(clamped.chars().count(), MAX_SUMMARY_CHARS + 1);
    }

    #[test]
    fn numbers_and_terms_are_recognized() {
        assert_eq!(
            numbers_in("83.1% vs 12,000; 在 2024."),
            ["83.1", "12,000", "2024"]
        );
        assert_eq!(numbers_in("第 3 章、12. 的"), ["3", "12"]);
        assert_eq!(numbers_in("没有数字"), Vec::<String>::new());
        for term in ["H-GBF", "AVeriTeC", "GPT-4.1", "GBF", "BBA", "F1", "NEI"] {
            assert!(is_term(term), "{term}");
        }
        // 通用缩写不算点名：译文里常写成中文（大语言模型），小结里写 LLM 不算编造；
        // 句首会大写的虚词也不点名。
        for plain in ["claims", "The", "score", "a", "In", "With", "LLM", "LLMs", "RAG", "KG"] {
            assert!(!is_term(plain), "{plain}");
        }
        // 首字母大写的专有名词点名（Gctx、Vanilla 也是这个形状）。
        for name in ["Yager", "Wikidata", "Smets", "Gctx", "Vanilla", "Table"] {
            assert!(is_term(name), "{name}");
        }
    }

    /// 表驱动：数字的每种写法（P5E2/F9）。
    #[test]
    fn number_forms_table() {
        // 单值 / 小数 / 百分数 / 负号（记不进数里）。
        assert_eq!(numbers_in("准确率 83.1%"), ["83.1"]);
        assert_eq!(numbers_in("−0.2 到 0.8 之间"), ["0.2", "0.8"]);
        assert_eq!(numbers_in("下降 -2.5%"), ["2.5"]);
        assert_eq!(numbers_in("下降 3-5 个点"), ["3", "5"]);
        // 区间的三种括号、带不带空格，认出来都是里面的两个数。
        assert_eq!(numbers_in("范围[0,1]，无需额外调用"), ["0", "1"]);
        assert_eq!(numbers_in("开区间 (0,1)"), ["0", "1"]);
        assert_eq!(numbers_in("固定于 [0, 1]"), ["0", "1"]);
        assert_eq!(numbers_in("¯W∈[0.36,0.51]"), ["0.36", "0.51"]);
        // 千分位还是千分位：逗号后面必须正好三位数。
        assert_eq!(numbers_in("1,000 条与 12,345 条"), ["1,000", "12,345"]);
        assert_eq!(numbers_in("共 1,000,000 条"), ["1,000,000"]);
        assert_eq!(numbers_in("[1,000, 2,000]"), ["1,000", "2,000"]);
        assert_eq!(numbers_in("12,34 条"), ["12", "34"]);
        assert_eq!(numbers_in("12,3456 条"), ["12", "3456"]);
        // 句尾的小数点、旧用例照旧。
        assert_eq!(
            numbers_in("83.1% vs 12,000; 在 2024."),
            ["83.1", "12,000", "2024"]
        );
        assert_eq!(numbers_in("第 3 章、12. 的"), ["3", "12"]);
    }

    #[test]
    fn sync_keeps_done_rows_and_resets_changed_fingerprints() {
        let db = setup();
        let conn = db.lock().expect("lock");
        seed_paper(&conn, 1);
        let report = sync(
            &conn,
            1,
            &[item("a", 0, "fp1"), item("b", 1, "fp2")],
            Some("b"),
        )
        .expect("sync");
        assert_eq!(
            report,
            SyncReport {
                total: 2,
                todo: 2,
                missing_input: vec!["a".to_string(), "b".to_string()],
                ..SyncReport::default()
            }
        );
        // 补送输入：入队，当前所在的节排前面。
        assert_eq!(
            put_inputs(
                &conn,
                1,
                &[input("a", "fp1", &["正文"]), input("b", "fp2", &["正文"])]
            )
            .expect("put"),
            2
        );
        assert_eq!(status_of(&conn, 1), vec!["a:queued", "b:queued"]);
        assert_eq!(boosts_of(&conn), vec!["a:0", "b:1"]);
        // 指纹没变、schema 版本也是现在的（2）：状态原样（已完成的继续有效）。
        conn.execute(
            "UPDATE outline_digest SET status = 'done', summary = '旧小结', schema_version = 2
             WHERE section_key = 'a'",
            [],
        )
        .expect("done");
        let again =
            sync(&conn, 1, &[item("a", 0, "fp1"), item("b", 1, "fp2")], None).expect("sync");
        assert_eq!((again.done, again.queued), (1, 1));
        assert_eq!(status(&conn, 1).expect("status").items[0].summary, "旧小结");
        // 版本还是 1（v0.4.2 生成的旧缓存）的完成行：指纹没变也重新排队——不硬解析旧缓存。
        conn.execute(
            "UPDATE outline_digest SET status = 'done', summary = '旧小结', schema_version = 1
             WHERE section_key = 'a'",
            [],
        )
        .expect("v1");
        let old =
            sync(&conn, 1, &[item("a", 0, "fp1"), item("b", 1, "fp2")], None).expect("sync");
        assert_eq!((old.done, old.todo), (0, 1));
        assert_eq!(status(&conn, 1).expect("status").items[0].summary, "");
        // 指纹变了：清掉旧结果、回到 todo，等前端补送。
        let changed = sync(
            &conn,
            1,
            &[item("a", 0, "fp-new"), item("b", 1, "fp2")],
            None,
        )
        .expect("sync");
        assert_eq!((changed.todo, changed.done), (1, 0));
        assert_eq!(status(&conn, 1).expect("status").items[0].summary, "");
        // 指纹对不上的输入不入队；段落为空的输入不算。
        assert_eq!(
            put_inputs(&conn, 1, &[input("a", "fp1", &["过时的正文"])]).expect("put"),
            1
        );
        assert_eq!(status_of(&conn, 1), vec!["a:todo", "b:queued"]);
        assert_eq!(
            put_inputs(&conn, 1, &[input("a", "fp-new", &[])]).expect("put"),
            0
        );
        // 目录里没有的节删掉；目录空了整篇清空。
        sync(&conn, 1, &[item("a", 0, "fp-new")], None).expect("sync");
        assert_eq!(status_of(&conn, 1), vec!["a:todo"]);
        sync(&conn, 1, &[], None).expect("sync");
        assert!(status_of(&conn, 1).is_empty());
    }

    #[test]
    fn focus_and_retry_only_touch_waiting_or_failed_rows() {
        let db = setup();
        let conn = db.lock().expect("lock");
        seed_paper(&conn, 1);
        sync(&conn, 1, &[item("a", 0, "fp"), item("b", 1, "fp")], None).expect("sync");
        put_inputs(
            &conn,
            1,
            &[input("a", "fp", &["正文"]), input("b", "fp", &["正文"])],
        )
        .expect("put");
        focus(&conn, 1, "a").expect("focus");
        assert_eq!(boosts_of(&conn), vec!["a:1", "b:0"]);
        // 不是失败状态的节重试报错。
        assert!(retry(&conn, 1, "a").is_err());
        conn.execute(
            "UPDATE outline_digest SET status = 'failed', attempts = 3 WHERE section_key = 'a'",
            [],
        )
        .expect("failed");
        retry(&conn, 1, "a").expect("retry");
        let items = status(&conn, 1).expect("status").items;
        assert_eq!(
            items
                .iter()
                .map(|item| item.status.as_str())
                .collect::<Vec<_>>(),
            vec!["queued", "queued"]
        );
        assert_eq!(items[0].attempts, 0);
    }

    #[test]
    fn recover_puts_running_rows_back() {
        let db = setup();
        let conn = db.lock().expect("lock");
        seed_paper(&conn, 1);
        sync(&conn, 1, &[item("a", 0, "fp")], None).expect("sync");
        put_inputs(&conn, 1, &[input("a", "fp", &["正文"])]).expect("put");
        conn.execute("UPDATE outline_digest SET status = 'running'", [])
            .expect("running");
        recover(&conn);
        assert_eq!(status_of(&conn, 1), vec!["a:queued"]);
    }

    /// 假服务：把请求里的节标题回成小结，方便看 worker 真的把哪一节送出去了。
    fn echo_server() -> (MockServer, Arc<std::sync::Mutex<Vec<String>>>) {
        let titles = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = Arc::clone(&titles);
        let server = MockServer::start(move |request: &RecordedRequest| {
            let prompt = request.json()["messages"][1]["content"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            let title = prompt
                .lines()
                .next()
                .and_then(|line| line.strip_prefix("节标题："))
                .unwrap_or("")
                .to_string();
            sink.lock().expect("titles").push(title.clone());
            reply(
                &serde_json::json!({"s": format!("小结：{title}"), "p": [{"t": "正文很长", "n": 1}]}),
            )
        });
        (server, titles)
    }

    /// 一个节一次调用，输入是这一节自己的编号段落；当前所在的节先出；做完的节状态是 done。
    #[tokio::test]
    async fn step_generates_one_section_per_call_current_first() {
        let db = setup();
        {
            let conn = db.lock().expect("lock");
            seed_paper(&conn, 1);
            sync(
                &conn,
                1,
                &[item("a", 0, "fp"), item("b", 1, "fp")],
                Some("b"),
            )
            .expect("sync");
            put_inputs(
                &conn,
                1,
                &[
                    input("a", "fp", &["A 的正文。"]),
                    input("b", "fp", &["B 的正文。"]),
                ],
            )
            .expect("put");
        }
        let (server, titles) = echo_server();
        let endpoint = endpoint_of(&server);
        assert!(step(&db, &endpoint).await);
        assert_eq!(*titles.lock().expect("titles"), vec!["节 b"]);
        assert!(step(&db, &endpoint).await);
        assert_eq!(*titles.lock().expect("titles"), vec!["节 b", "节 a"]);
        // 没有活了：返回 false，不再调模型。
        assert!(!step(&db, &endpoint).await);
        assert_eq!(server.requests().len(), 2);
        // 送出去的是这一节自己的段落。
        let first = server.requests()[0].json()["messages"][1]["content"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        assert!(first.contains("节标题：节 b"));
        assert!(first.contains("[1] B 的正文。"));
        assert!(!first.contains("A 的正文"));
        let conn = db.lock().expect("lock");
        let items = status(&conn, 1).expect("status").items;
        assert_eq!(
            items
                .iter()
                .map(|item| (item.key.as_str(), item.status.as_str()))
                .collect::<Vec<_>>(),
            vec![("a", "done"), ("b", "done")]
        );
        assert_eq!(items[1].summary, "小结：节 b");
        assert_eq!(
            items[1].points,
            vec![DigestPoint {
                text: "正文很长".to_string(),
                source: 1
            }]
        );
        let recorded: (String, i64, i64) = conn
            .query_row(
                "SELECT model, prompt_tokens, completion_tokens FROM outline_digest WHERE section_key = 'b'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("recorded");
        // 用的哪个模型、这一回的用量都记下了。
        assert_eq!(recorded, ("m".to_string(), 120, 30));
    }

    /// 改写后的条目放回原来那条的位置上；段号变了的按段号插进正文顺序；文字重复的只留一条。
    #[test]
    fn rewritten_points_go_back_where_the_long_one_was() {
        let point = |text: &str, source: usize| DigestPoint {
            text: text.to_string(),
            source,
        };
        let long = |head: &str| format!("{head}{}", "很长".repeat(20));
        let points = vec![
            point("甲一", 1),
            point(&long("乙"), 3),
            point("丙二", 5),
            point(&long("丁"), 6),
        ];
        let (out, lost) = splice_with_losses(
            points,
            &[1, 3],
            vec![
                point("乙改一", 3),
                point("乙改二", 3),
                point("甲一", 1),
                point("丁改了段号", 9),
            ],
        );
        // 两条超长的都有改写顶上来（丁那条换了段号）：没有丢的。
        assert!(lost.is_empty());
        assert_eq!(
            out,
            vec![
                point("甲一", 1),
                point("乙改一", 3),
                point("乙改二", 3),
                point("丙二", 5),
                point("丁改了段号", 9),
            ]
        );

        // 改写那一回只改出来一条：没被改写顶上来的那条原稿交出来，调用方记进「丢了什么」。
        let (out, lost) = splice_with_losses(
            vec![point(&long("乙"), 3), point(&long("丁"), 6)],
            &[0, 1],
            vec![point("乙改了", 3)],
        );
        assert_eq!(out, vec![point("乙改了", 3)]);
        assert_eq!(lost, vec![point(&long("丁"), 6)]);

        // 换了段号的改写也算顶上来了一条：两条超长的，一条改回原段号、一条改了段号，都不算丢。
        let (out, lost) = splice_with_losses(
            vec![point(&long("乙"), 3), point(&long("丁"), 6)],
            &[0, 1],
            vec![point("乙改了", 3), point("丁改了段号", 9)],
        );
        assert_eq!(out, vec![point("乙改了", 3), point("丁改了段号", 9)]);
        assert!(lost.is_empty());
    }

    /// 模型不守 40 个字：只让它把超长的那几条改写一遍，改好的放回原位；改写以后还超的整条不采用，
    /// 不问第三回。
    #[tokio::test]
    async fn an_over_long_point_is_rewritten_once() {
        let db = setup();
        {
            let conn = db.lock().expect("lock");
            seed_paper(&conn, 1);
            sync(&conn, 1, &[item("a", 0, "fp"), item("b", 1, "fp")], None).expect("sync");
            put_inputs(
                &conn,
                1,
                &[
                    input("a", "fp", &["不长的要点出自这里。改短以后的第一条也出自这里。"]),
                    input("b", "fp", &["还是很长长长长。"]),
                ],
            )
            .expect("put");
        }
        use std::sync::atomic::{AtomicUsize, Ordering};
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&calls);
        let long = format!("很长{}", "长".repeat(45));
        let server = MockServer::start(move |_request: &RecordedRequest| {
            let long = long.clone();
            match seen.fetch_add(1, Ordering::SeqCst) {
                // 第一节：头一稿有一条超长，重写的那一稿合规。
                0 => reply(&serde_json::json!(
                    {"s": "小结甲。", "p": [{"t": long, "n": 1}, {"t": "不长的要点", "n": 1}]}
                )),
                1 => reply(&serde_json::json!(
                    {"s": "小结甲。", "p": [{"t": "改短以后的第一条", "n": 1}, {"t": "不长的要点", "n": 1}]}
                )),
                // 第二节：两稿都超。
                2 | 3 => reply(&serde_json::json!(
                    {"s": "小结乙。", "p": [{"t": format!("还是很长{}", "长".repeat(45)), "n": 1}]}
                )),
                _ => Scripted::json(500, "不该有第三回"),
            }
        });
        let endpoint = endpoint_of(&server);
        assert!(step(&db, &endpoint).await);
        assert!(step(&db, &endpoint).await);
        assert!(!step(&db, &endpoint).await);
        assert_eq!(calls.load(Ordering::SeqCst), 4);
        let requests = server.requests();
        // 重写那一回：头一稿作为 assistant 消息带着，追问里连段号点名了超长的那一条，只要改写后的几条。
        let again = requests[1].json();
        assert_eq!(again["messages"].as_array().map(Vec::len), Some(4));
        assert_eq!(again["messages"][2]["role"], "assistant");
        assert!(again["messages"][2]["content"].as_str().unwrap_or("").contains("很长长"));
        let prompt = again["messages"][3]["content"].as_str().unwrap_or("");
        assert!(prompt.starts_with(
            "上面有 1 条要点超过了 40 个字：\n- 第 1 段：「很长长"
        ));
        assert!(prompt.contains("只输出改写以后的这几条"));
        let conn = db.lock().expect("lock");
        let items = status(&conn, 1).expect("status").items;
        assert_eq!(
            items
                .iter()
                .map(|item| (item.key.as_str(), item.status.as_str()))
                .collect::<Vec<_>>(),
            vec![("a", "done"), ("b", "done")]
        );
        // 第一节：没超的那条原样留着，超长的那条换成了改写以后的；第二节两稿都超，一条不留。
        assert_eq!(
            items[0].points,
            vec![
                DigestPoint {
                    text: "改短以后的第一条".to_string(),
                    source: 1
                },
                DigestPoint {
                    text: "不长的要点".to_string(),
                    source: 1
                },
            ]
        );
        assert!(items[1].points.is_empty());
        let recorded: (i64, i64) = conn
            .query_row(
                "SELECT prompt_tokens, completion_tokens FROM outline_digest WHERE section_key = 'a'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("recorded");
        // 两回的用量都记在它名下。
        assert_eq!(recorded, (240, 60));
    }

    #[tokio::test]
    async fn step_fails_a_section_after_three_attempts() {
        let db = setup();
        {
            let conn = db.lock().expect("lock");
            seed_paper(&conn, 1);
            sync(&conn, 1, &[item("a", 0, "fp"), item("b", 1, "fp")], None).expect("sync");
            put_inputs(
                &conn,
                1,
                &[input("a", "fp", &["正文。"]), input("b", "fp", &["正文。"])],
            )
            .expect("put");
        }
        // a 节每次都回一段不是 JSON 的话：三次之后标 failed；b 节不受影响。
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = Arc::clone(&calls);
        let server = MockServer::start(move |request: &RecordedRequest| {
            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let prompt = request.json()["messages"][1]["content"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            if prompt.contains("节 a") {
                Scripted::json(
                    200,
                    "{\"choices\":[{\"message\":{\"role\":\"assistant\",\"content\":\"抱歉，这一节我读不懂。\"}}]}",
                )
            } else {
                reply(&serde_json::json!({"s": "B 的小结", "p": []}))
            }
        });
        let endpoint = endpoint_of(&server);
        for _ in 0..4 {
            assert!(step(&db, &endpoint).await);
        }
        assert!(!step(&db, &endpoint).await, "都处理完之后不再认领");
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 4);
        let conn = db.lock().expect("lock");
        let items = status(&conn, 1).expect("status").items;
        assert_eq!((items[0].status.as_str(), items[0].attempts), ("failed", 3));
        assert!(items[0].error.contains("要点"), "{}", items[0].error);
        assert!(items[0].summary.is_empty());
        assert_eq!(
            (items[1].status.as_str(), items[1].summary.as_str()),
            ("done", "B 的小结")
        );
        // 读者点重试：回到队列，attempts 归零。
        retry(&conn, 1, "a").expect("retry");
        let items = status(&conn, 1).expect("status").items;
        assert_eq!((items[0].status.as_str(), items[0].attempts), ("queued", 0));
    }

    /// 模型把输出上限都花在思考上、正文是空的（关不掉思考的服务会这样）：按失败记，不当成
    /// 「这一节没有要点」；请求里的输出上限要给得够大（OUTPUT_BUDGET_TOKENS）。
    #[tokio::test]
    async fn empty_reply_is_a_failure_not_an_empty_digest() {
        let db = setup();
        {
            let conn = db.lock().expect("lock");
            seed_paper(&conn, 1);
            sync(&conn, 1, &[item("a", 0, "fp")], None).expect("sync");
            put_inputs(&conn, 1, &[input("a", "fp", &["正文。"])]).expect("put");
        }
        let server = MockServer::start(move |_request: &RecordedRequest| {
            Scripted::json(
                200,
                "{\"choices\":[{\"message\":{\"role\":\"assistant\",\"content\":\"\"},\"finish_reason\":\"length\"}]}",
            )
        });
        // 关思考的写法按端点的来：这里照智谱 / DeepSeek 的那一种给。
        let endpoint = endpoint_of(&server)
            .with_thinking_style(crate::llm::ThinkingStyle::ThinkingDisabled);
        for _ in 0..3 {
            assert!(step(&db, &endpoint).await);
        }
        assert!(!step(&db, &endpoint).await);
        let conn = db.lock().expect("lock");
        let items = status(&conn, 1).expect("status").items;
        assert_eq!(items[0].status, "failed");
        assert!(items[0].error.contains("思考"), "{}", items[0].error);
        assert!(items[0].points.is_empty());
        // 请求带着给足的输出上限和「关思考」。
        let body = server.requests()[0].json();
        assert_eq!(body["max_tokens"], OUTPUT_BUDGET_TOKENS);
        assert_eq!(body["thinking"]["type"], "disabled");
    }

    /// 生成期间这一节的输入变了（重译了）：这一份结果作废，那一节等新输入。
    #[tokio::test]
    async fn step_discards_results_for_a_superseded_input() {
        let db = Arc::new(setup());
        {
            let conn = db.lock().expect("lock");
            seed_paper(&conn, 1);
            sync(&conn, 1, &[item("a", 0, "old")], None).expect("sync");
            put_inputs(&conn, 1, &[input("a", "old", &["旧正文。"])]).expect("put");
        }
        let raced = Arc::clone(&db);
        let server = MockServer::start(move |_request: &RecordedRequest| {
            // 调用在途时，前端报上来新的指纹。
            let db = Arc::clone(&raced);
            std::thread::spawn(move || {
                let conn = db.lock().expect("lock");
                sync(&conn, 1, &[item("a", 0, "new")], None).expect("sync");
            });
            std::thread::sleep(std::time::Duration::from_millis(80));
            reply(&serde_json::json!({"s": "过时的小结", "p": []}))
        });
        let endpoint = endpoint_of(&server);
        assert!(step(&db, &endpoint).await);
        // 没有活了：那一节是 todo（等新输入），不是 queued。
        assert!(!step(&db, &endpoint).await);
        let conn = db.lock().expect("lock");
        let items = status(&conn, 1).expect("status").items;
        assert_eq!(
            (items[0].status.as_str(), items[0].summary.as_str()),
            ("todo", "")
        );
        assert_eq!(
            sync(&conn, 1, &[item("a", 0, "new")], None)
                .expect("sync")
                .missing_input,
            vec!["a"]
        );
    }

    #[test]
    fn model_configured_follows_the_active_provider() {
        let db = setup();
        let conn = db.lock().expect("lock");
        seed_paper(&conn, 1);
        assert!(!status(&conn, 1).expect("status").model_configured);
        assert!(
            !sync(&conn, 1, &[item("a", 0, "fp")], None)
                .expect("sync")
                .model_configured
        );
        conn.execute(
            "INSERT INTO model_providers(name, provider_type, base_url, api_key, model, is_active)
             VALUES ('测试', 'custom', 'http://127.0.0.1:1/v1', '', 'm', 1)",
            [],
        )
        .expect("provider");
        assert!(status(&conn, 1).expect("status").model_configured);
    }

    /// 「自动生成要点」缺省关（v0.4.7）：排队的节原地等着、不调模型，状态里报出来；
    /// 打开以后，循环接着做（五期 E-2/F6 的开关语义不变）。
    #[tokio::test]
    async fn the_auto_digest_switch_pauses_the_queue() {
        let db = setup();
        {
            let conn = db.lock().expect("lock");
            seed_paper(&conn, 1);
            // setup() 为了其他用例把开关打开了；这一例要看的是缺省值，先清掉设置。
            conn.execute("DELETE FROM settings WHERE key = ?1", [SETTING_AUTO_DIGEST])
                .expect("clear setting");
            assert!(!auto_digest_on(&conn), "缺省关着：脉络要点默认不自动生成");
            let readout = status(&conn, 1).expect("status");
            assert!(!readout.auto_digest);
            assert_eq!(readout.manual_pending, 0);
            sync(&conn, 1, &[item("a", 0, "fp")], None).expect("sync");
            put_inputs(&conn, 1, &[input("a", "fp", &["正文。"])]).expect("put");
            assert!(!status(&conn, 1).expect("status").auto_digest);
        }
        let (server, _titles) = echo_server();
        let endpoint = endpoint_of(&server);
        assert!(!step(&db, &endpoint).await, "开关关着、没人点过：不认领");
        assert!(server.requests().is_empty(), "没有调模型");
        {
            let conn = db.lock().expect("lock");
            assert_eq!(status_of(&conn, 1), vec!["a:queued"]);
            crate::settings::set_setting(&conn, SETTING_AUTO_DIGEST, "on").expect("on");
        }
        assert!(step(&db, &endpoint).await);
        assert!(!step(&db, &endpoint).await);
        assert_eq!(server.requests().len(), 1);
        assert_eq!(status_of(&db.lock().expect("lock"), 1), vec!["a:done"]);
    }

    /// v0.4.7：开关关着（缺省），读者对这一篇点了「立即抽取」——这一篇的节生成，别的篇不动；
    /// 生成过的节 manual 清回 0，再点一次不重跑 done 的节。
    #[tokio::test]
    async fn request_paper_generates_this_paper_while_the_switch_is_off() {
        let db = setup();
        {
            let conn = db.lock().expect("lock");
            seed_paper(&conn, 1);
            seed_paper(&conn, 2);
            crate::settings::set_setting(&conn, SETTING_AUTO_DIGEST, "off").expect("off");
            sync(&conn, 1, &[item("a", 0, "fp"), item("b", 1, "fp")], None).expect("sync 1");
            sync(&conn, 2, &[item("x", 0, "fp")], None).expect("sync 2");
            put_inputs(
                &conn,
                1,
                &[input("a", "fp", &["正文。"]), input("b", "fp", &["正文。"])],
            )
            .expect("put 1");
            put_inputs(&conn, 2, &[input("x", "fp", &["正文。"])]).expect("put 2");
            assert_eq!(status_of(&conn, 1), vec!["a:queued", "b:queued"]);
        }
        let (server, titles) = echo_server();
        let endpoint = endpoint_of(&server);
        assert!(!step(&db, &endpoint).await, "开关关着、没人点过：两篇都不动");
        assert!(server.requests().is_empty());

        // 读者在第 1 篇上点了「立即抽取」：两节都标成手动；第 2 篇不受影响。
        {
            let conn = db.lock().expect("lock");
            assert_eq!(request_paper(&conn, 1).expect("request"), 2);
            let readout = status(&conn, 1).expect("status");
            assert!(!readout.auto_digest);
            assert_eq!(readout.manual_pending, 2, "关着时也报得出有人在等");
            assert_eq!(status(&conn, 2).expect("status").manual_pending, 0);
        }
        assert!(step(&db, &endpoint).await);
        assert!(step(&db, &endpoint).await);
        assert!(!step(&db, &endpoint).await, "第 1 篇做完、第 2 篇没点过：没有活");
        assert_eq!(*titles.lock().expect("titles"), vec!["节 a", "节 b"]);
        {
            let conn = db.lock().expect("lock");
            assert_eq!(status_of(&conn, 1), vec!["a:done", "b:done"]);
            assert_eq!(status_of(&conn, 2), vec!["x:queued"], "没点过的篇原地等着");
            assert_eq!(status(&conn, 1).expect("status").manual_pending, 0);
            let manuals: i64 = conn
                .query_row(
                    "SELECT COALESCE(SUM(manual), 0) FROM outline_digest WHERE paper_id = 1",
                    [],
                    |r| r.get(0),
                )
                .expect("manual sum");
            assert_eq!(manuals, 0, "生成过一次，手动标记用掉");
        }

        // 再点一次（「重新抽取」）：done 的节不重跑；请求标 0 节。
        {
            let conn = db.lock().expect("lock");
            assert_eq!(request_paper(&conn, 1).expect("request again"), 0);
        }
        assert!(!step(&db, &endpoint).await);
        assert_eq!(server.requests().len(), 2);
    }

    /// v0.4.7：开关关着时某一节「重试」也算读者点的——重新排队并被认领。
    #[tokio::test]
    async fn retry_works_while_the_switch_is_off() {
        let db = setup();
        {
            let conn = db.lock().expect("lock");
            seed_paper(&conn, 1);
            crate::settings::set_setting(&conn, SETTING_AUTO_DIGEST, "off").expect("off");
            sync(&conn, 1, &[item("a", 0, "fp")], None).expect("sync");
            put_inputs(&conn, 1, &[input("a", "fp", &["正文。"])]).expect("put");
            conn.execute(
                "UPDATE outline_digest SET status = 'failed', attempts = 3, error = '模型超时'
                 WHERE paper_id = 1 AND section_key = 'a'",
                [],
            )
            .expect("seed failed");
        }
        let (server, _titles) = echo_server();
        let endpoint = endpoint_of(&server);
        assert!(!step(&db, &endpoint).await, "failed 的节没人点重试：不认领");
        {
            let conn = db.lock().expect("lock");
            retry(&conn, 1, "a").expect("retry");
            assert_eq!(status_of(&conn, 1), vec!["a:queued"]);
            assert_eq!(status(&conn, 1).expect("status").manual_pending, 1);
        }
        assert!(step(&db, &endpoint).await);
        assert!(!step(&db, &endpoint).await);
        assert_eq!(server.requests().len(), 1);
        assert_eq!(status_of(&db.lock().expect("lock"), 1), vec!["a:done"]);
    }

    /// 这一节缓存行上记的「丢了什么」（JSON 原样）；没丢过是空数组。
    fn dropped_of(conn: &Connection, key: &str) -> String {
        conn.query_row(
            "SELECT dropped_json FROM outline_digest WHERE section_key = ?1",
            [key],
            |row| row.get(0),
        )
        .expect("dropped")
    }

    /// 请求问的是哪一节、是不是改写那一回（改写时带着头一稿和追问，共 4 条消息）。
    fn ask_of(request: &RecordedRequest) -> (String, bool) {
        let messages = request.json()["messages"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let title = messages
            .get(1)
            .and_then(|message| message["content"].as_str())
            .and_then(|content| content.lines().next())
            .and_then(|line| line.strip_prefix("节标题："))
            .unwrap_or("")
            .to_string();
        (title, messages.len() == 4)
    }

    /// 校验时丢的每一条都带着原因交出来（P5E2/F8）：没过校验的、重复的、超长的、超出 5 条上限的，
    /// 连同被拒的小结原稿；没有文字的条目不记。
    #[test]
    fn validate_records_what_it_drops() {
        let point = |text: &str, source: usize| DigestPoint {
            text: text.to_string(),
            source,
        };
        let long = format!("AVeriTeC 上取得 85.1% 的准确率{}", "，很长".repeat(12));
        let parsed = ParsedDigest {
            summary: "在 PubHealth 上取得 90% 的准确率".to_string(),
            points: vec![
                point("准确率是 99.9%", 1),
                point("AVeriTeC 上取得 85.1% 的准确率", 1),
                point("AVeriTeC 上取得 85.1% 的准确率", 1),
                point(&long, 1),
                point("AVeriTeC 上的准确率 85.1%", 1),
                point("85.1% 出自 AVeriTeC", 1),
                point("AVeriTeC 准确率 85.1%", 1),
                // 前面留下 8 条（第二条与第三条重复，只算一条）；再往后的是超出上限的。
                point("准确率 85.1% 来自 AVeriTeC", 1),
                point("AVeriTeC 的准确率是 85.1%", 1),
                point("准确率在 AVeriTeC 上是 85.1%", 1),
                point("AVeriTeC 上 85.1% 的准确率没错", 1),
                point("AVeriTeC 准确率 85.1% 再说一遍", 1),
                point("   ", 1),
            ],
            ..ParsedDigest::default()
        };
        let (digest, dropped) = validate_with_dropped(
            parsed,
            &["方法在 AVeriTeC 上取得 85.1% 的准确率。".to_string()],
        );
        assert_eq!(digest.summary, "");
        assert_eq!(digest.points.len(), MAX_POINTS);
        assert_eq!(
            dropped,
            vec![
                Dropped::summary("在 PubHealth 上取得 90% 的准确率"),
                Dropped::point("unsupported", "准确率是 99.9%", 1),
                Dropped::point("duplicate", "AVeriTeC 上取得 85.1% 的准确率", 1),
                Dropped::point("overlong", &long, 1),
                Dropped::point("extra", "AVeriTeC 准确率 85.1% 再说一遍", 1),
            ]
        );
        // 记录有上限：再多的也只留前 12 条。
        let many = ParsedDigest {
            summary: String::new(),
            points: (0..20)
                .map(|at| point(&format!("没有依据的 {at}%"), 1))
                .collect(),
            ..ParsedDigest::default()
        };
        let (_, dropped) = validate_with_dropped(many, &["正文。".to_string()]);
        assert_eq!(dropped.len(), MAX_DROPPED);
    }

    /// 「数据与结果」（v0.4.3 C 线第 5 条）：与要点同一套防编造——数据集名、指标名、数值
    /// 必须真的出自所标的那一段；找不到依据的丢、重复的丢、超上限的丢。
    #[test]
    fn datasets_and_results_are_validated() {
        let paragraphs = vec![
            "我们在 AVeriTeC 与 PubHealth 两个基准上评估，AVeriTeC 的 gold labels 有 1,000 条。"
                .to_string(),
            "H-GBF 的 macro-F1 达到 64.46%，比 Vanilla 的 62.9% 高。".to_string(),
            "训练语料来自 D1、D2、D3、D4、D5、D6、D7、D8、D9。".to_string(),
        ];
        let check = |datasets: Vec<DigestDataset>, results: Vec<DigestResult>| {
            let (parsed, dropped) = validate_with_dropped(
                ParsedDigest {
                    summary: String::new(),
                    points: vec![],
                    datasets,
                    results,
                },
                &paragraphs,
            );
            (
                parsed
                    .datasets
                    .iter()
                    .map(|dataset| format!("{}@{}", dataset.name, dataset.source))
                    .collect::<Vec<_>>(),
                parsed
                    .results
                    .iter()
                    .map(|result| format!("{} {}@{}", result.metric, result.value, result.source))
                    .collect::<Vec<_>>(),
                dropped,
            )
        };
        // 名称、数值都出自所标的段：留。
        let (datasets, results, dropped) = check(
            vec![
                DigestDataset {
                    name: "AVeriTeC".to_string(),
                    source: 1,
                },
                DigestDataset {
                    name: "PubHealth".to_string(),
                    source: 1,
                },
            ],
            vec![DigestResult {
                metric: "macro-F1".to_string(),
                value: "64.46%".to_string(),
                source: 2,
            }],
        );
        assert_eq!(datasets, ["AVeriTeC@1", "PubHealth@1"]);
        assert_eq!(results, ["macro-F1 64.46%@2"]);
        assert!(dropped.is_empty());
        // 编的数据集与数值：丢，理由 unsupported（名称与数值必须原样出自那一段）。
        // 「AVeriTeC Compute」半个名字在、半个不在：名称的每个词都得对得上，不许只对一半。
        let (datasets, results, dropped) = check(
            vec![
                DigestDataset {
                    name: "FakeBench".to_string(),
                    source: 1,
                },
                DigestDataset {
                    name: "AVeriTeC Compute".to_string(),
                    source: 1,
                },
            ],
            vec![DigestResult {
                metric: "macro-F1".to_string(),
                value: "99.9%".to_string(),
                source: 2,
            }],
        );
        assert!(datasets.is_empty());
        assert!(results.is_empty());
        assert_eq!(
            dropped,
            vec![
                Dropped::dataset("unsupported", "FakeBench", 1),
                Dropped::dataset("unsupported", "AVeriTeC Compute", 1),
                Dropped::result("unsupported", "macro-F1 99.9%", 2),
            ]
        );
        // 重复（大小写不同也算）：留第一条。
        let (datasets, _, dropped) = check(
            vec![
                DigestDataset {
                    name: "averitec".to_string(),
                    source: 1,
                },
                DigestDataset {
                    name: "AVeriTeC".to_string(),
                    source: 1,
                },
            ],
            vec![],
        );
        assert_eq!(datasets, ["averitec@1"]);
        assert_eq!(dropped, vec![Dropped::dataset("duplicate", "AVeriTeC", 1)]);
        // 上限 8：第 9 条起记 extra（九个数据集名称都出自第 3 段）。
        let nine: Vec<DigestDataset> = ["D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8", "D9"]
            .iter()
            .map(|name| DigestDataset {
                name: (*name).to_string(),
                source: 3,
            })
            .collect();
        let (datasets, _, dropped) = check(nine, vec![]);
        assert_eq!(datasets.len(), MAX_DATASETS);
        assert_eq!(dropped.len(), 1);
        assert_eq!(dropped[0].reason, "extra");
        assert_eq!(dropped[0].kind, "dataset");
    }

    /// 丢了的东西记在缓存行上（P5E2/F8）：改写以后还超的、没过校验的、改写那一回没改出来的超长原稿、
    /// 被拒的小结原稿。输入变了、读者重试、这一回没生成出来的时候清掉。
    #[tokio::test]
    async fn a_section_keeps_what_it_dropped() {
        let db = setup();
        {
            let conn = db.lock().expect("lock");
            seed_paper(&conn, 1);
            sync(
                &conn,
                1,
                &[item("a", 0, "fp"), item("b", 1, "fp"), item("c", 2, "fp")],
                None,
            )
            .expect("sync");
            put_inputs(
                &conn,
                1,
                &[
                    input("a", "fp", &["正文甲。"]),
                    input("b", "fp", &["正文乙。"]),
                    input("c", "fp", &["正文丙。"]),
                ],
            )
            .expect("put");
            // 建行时不写这一列：读出来是空数组。
            assert_eq!(dropped_of(&conn, "a"), "[]");
        }
        let long = format!("很长{}", "长".repeat(45));
        let still = format!("改短以后还是很长{}", "长".repeat(40));
        let (long_text, still_text) = (long.clone(), still.clone());
        let a_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = Arc::clone(&a_calls);
        let server = MockServer::start(move |request: &RecordedRequest| {
            let long = long.clone();
            let still = still.clone();
            let (title, rewriting) = ask_of(request);
            match (title.as_str(), rewriting) {
                // 甲：一条超长的改写以后还超，另一条没有依据。第一轮过后服务端出错。
                ("节 a", false)
                    if counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst) < 1 =>
                {
                    reply(&serde_json::json!(
                        {"s": "小结甲。", "p": [{"t": long, "n": 1}, {"t": "没有依据的 99%", "n": 1}]}
                    ))
                }
                ("节 a", true) => reply(&serde_json::json!({"p": [{"t": still, "n": 1}]})),
                ("节 a", false) => Scripted::json(500, "服务端出错"),
                // 乙：改写那一回什么都没给，超长的原稿就这样丢了。
                ("节 b", false) => reply(
                    &serde_json::json!({"s": "小结乙。", "p": [{"t": long, "n": 1}, {"t": "正文很长", "n": 1}]}),
                ),
                ("节 b", true) => reply(&serde_json::json!({"p": []})),
                // 丙：小结里有整节找不到的数字，小结不显示。
                ("节 c", _) => reply(
                    &serde_json::json!({"s": "在 PubHealth 上取得 90% 的准确率", "p": [{"t": "正文很长", "n": 1}]}),
                ),
                _ => Scripted::json(500, "不该再问了"),
            }
        });
        let endpoint = endpoint_of(&server);
        for _ in 0..3 {
            assert!(step(&db, &endpoint).await);
        }
        assert!(!step(&db, &endpoint).await);
        {
            let conn = db.lock().expect("lock");
            let items = status(&conn, 1).expect("status").items;
            assert!(items.iter().all(|item| item.status == "done"));
            // 甲：改写以后还超的那条记改写以后的话，没过校验的那条原样记下。
            assert!(items[0].points.is_empty());
            assert_eq!(
                read_dropped(&dropped_of(&conn, "a")),
                vec![
                    Dropped::point("overlong", &still_text, 1),
                    Dropped::point("unsupported", "没有依据的 99%", 1),
                ]
            );
            // 乙：改写那一回没改出来的超长原稿也记下了；没超的那条照常留着。
            assert_eq!(
                items[1].points,
                vec![DigestPoint {
                    text: "正文很长".to_string(),
                    source: 1
                }]
            );
            assert_eq!(
                read_dropped(&dropped_of(&conn, "b")),
                vec![Dropped::point("overlong", &long_text, 1)]
            );
            // 丙：被拒的小结原稿。
            assert_eq!(items[2].summary, "");
            assert_eq!(
                read_dropped(&dropped_of(&conn, "c")),
                vec![Dropped::summary("在 PubHealth 上取得 90% 的准确率")]
            );
        }
        let stale = r#"[{"kind":"point","reason":"overlong","text":"上一回的记录","source":1}]"#;
        {
            let conn = db.lock().expect("lock");
            // 输入变了：这一节回到 todo，上一份的记录清掉。
            sync(
                &conn,
                1,
                &[
                    item("a", 0, "fp-new"),
                    item("b", 1, "fp"),
                    item("c", 2, "fp"),
                ],
                None,
            )
            .expect("sync");
            assert_eq!(dropped_of(&conn, "a"), "[]");
            put_inputs(&conn, 1, &[input("a", "fp-new", &["正文甲。"])]).expect("put");
            // 这一回没生成出来：清掉，不留下上一回的。
            conn.execute(
                "UPDATE outline_digest SET dropped_json = ?1 WHERE section_key = 'a'",
                [stale],
            )
            .expect("stale");
        }
        assert!(step(&db, &endpoint).await);
        {
            let conn = db.lock().expect("lock");
            let items = status(&conn, 1).expect("status").items;
            assert_eq!((items[0].status.as_str(), items[0].attempts), ("queued", 1));
            assert_eq!(dropped_of(&conn, "a"), "[]");
            // 读者点重试：记录也从头来。
            conn.execute(
                "UPDATE outline_digest SET status = 'failed', attempts = 3, dropped_json = ?1
                 WHERE section_key = 'a'",
                [stale],
            )
            .expect("failed");
            retry(&conn, 1, "a").expect("retry");
            assert_eq!(dropped_of(&conn, "a"), "[]");
        }
    }

    fn read_dropped(json: &str) -> Vec<Dropped> {
        serde_json::from_str(json).expect("dropped json")
    }
}
