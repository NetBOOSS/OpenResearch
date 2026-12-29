//! 书签（PDF 目录项）的中文译名兜底（五期 P5B2/D2，owner 反馈 5 后半）。
//!
//! 论文的小节标题大多能从整篇译文的段落缓存里零成本配到中文名（前端
//! `reader/outlineZh.ts`：去编号后与同页短段落逐字相等）。配不上的走这里：一篇的书签
//! 标题整篇一次批量调用译出来（名单进、JSON 出，与 `brain/zh.rs` 的实体译名同一套路），
//! 按标题哈希存进 `outline_zh`；下次再开书签栏直接查表，不再调模型。
//!
//! - 缓存不按文献分区：不同论文里同一个标题共用一条（键是规范化标题的哈希）。
//! - 已有译名不覆盖：先落库的为准。
//! - 一批失败只报错、不落半截；模型没给译名（空串）的标题不存，下次还会再问。
//! - 纯中文、纯数字的标题没有可译的东西，不送。

use std::collections::{BTreeMap, HashMap};

use rusqlite::{Connection, OptionalExtension};
use sha2::{Digest, Sha256};

use crate::db::Db;
use crate::llm::{self, ChatOptions, Endpoint};

/// 一次请求里最多放多少个标题（去重后）。一篇论文配不上的书签通常只有几条到几十条，
/// 正常情况下一整篇就是一次调用；这是给几百条书签的大文档兜的上限。
pub const BATCH_TITLES: usize = 60;

/// 标题的规范化，与前端 `normalizeOutlineTitle` 同一个口径：所有空白串压成一个空格、去首尾。
pub fn normalize_title(title: &str) -> String {
    title.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 标题哈希：规范化标题的 SHA-256 十六进制，`outline_zh` 的主键。
pub fn title_hash(title: &str) -> String {
    let digest = Sha256::digest(normalize_title(title).as_bytes());
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
}

/// 这条标题有没有可译的东西：规范化后非空，且带拉丁字母（纯中文、纯数字符号的不送）。
fn is_translatable(title: &str) -> bool {
    !title.is_empty() && title.chars().any(|c| c.is_ascii_alphabetic())
}

/// 缓存里这些标题（规范化后的）已有的译名。
fn cached_map(conn: &Connection, titles: &[String]) -> Result<HashMap<String, String>, String> {
    let mut found = HashMap::new();
    for title in titles {
        let stored: Option<String> = conn
            .query_row(
                "SELECT zh FROM outline_zh WHERE title_hash = ?1",
                [title_hash(title)],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("读取书签译名失败：{e}"))?;
        if let Some(zh) = stored
            && !zh.is_empty()
        {
            found.insert(title.clone(), zh);
        }
    }
    Ok(found)
}

/// 落库：没有的插入，已有的不覆盖。返回新写入的行数。
fn store(conn: &Connection, pairs: &[(&str, &str)]) -> Result<usize, String> {
    let mut written = 0;
    for (title, zh) in pairs {
        written += conn
            .execute(
                "INSERT OR IGNORE INTO outline_zh(title_hash, title, zh) VALUES (?1, ?2, ?3)",
                rusqlite::params![title_hash(title), title, zh],
            )
            .map_err(|e| format!("保存书签译名失败：{e}"))?;
    }
    Ok(written)
}

/// 挖出回复里的 JSON 对象（容忍围栏与前后解释，与实体译名同一套退路）。
fn json_object(text: &str) -> Result<serde_json::Value, String> {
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
        .and_then(|(start, end)| (end > start).then(|| unfenced[start..=end].to_string()))
        .ok_or_else(|| "书签译名返回的不是 JSON".to_string())?;
    serde_json::from_str(&candidate).map_err(|e| format!("书签译名 JSON 不合法：{e}"))
}

/// 一次批量调用：`titles` 不超过 [`BATCH_TITLES`] 条，返回与它一一对应的译名
/// （模型没给、或给了空串的是 None）。
async fn translate_batch(
    endpoint: &Endpoint,
    titles: &[String],
) -> Result<Vec<Option<String>>, String> {
    // 一次调用：编号名单进去，{编号: 译名} 出来。章节标题里的编号原样留着，只译标题文字。
    let numbered = titles
        .iter()
        .enumerate()
        .map(|(index, title)| format!("{}. {title}", index + 1))
        .collect::<Vec<_>>()
        .join("\n");
    let messages = vec![
        llm::ChatMessage::system(concat!(
            "把编号名单里的论文章节标题（PDF 书签）翻译成中文：学术术语按通行译法，",
            "标题里的编号（如 1、2.3、A.1）原样保留，只译标题文字。",
            "只输出紧凑 JSON：{\"o\":{\"1\":\"译名\",\"2\":\"译名\"}}，键是原编号；",
            "标题本身已是中文或实在无法翻译的给空串。不要输出别的任何内容。"
        )),
        llm::ChatMessage::user(numbered),
    ];
    let options = ChatOptions {
        max_tokens: Some(4000),
        disable_thinking: true,
        timeout: std::time::Duration::from_secs(180),
        ..ChatOptions::default()
    };
    let outcome = llm::chat_once(endpoint, &messages, &options)
        .await
        .map_err(|e| format!("书签译名调用失败：{e}"))?;
    let parsed = json_object(&outcome.content)?;
    let table = parsed
        .get("o")
        .and_then(|value| value.as_object())
        .ok_or_else(|| "书签译名 JSON 里没有 o 表".to_string())?;
    Ok(titles
        .iter()
        .enumerate()
        .map(|(index, _)| {
            table
                .get(&(index + 1).to_string())
                .and_then(|value| value.as_str())
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_string)
        })
        .collect())
}

/// 书签标题的中文名：缓存里已有的直接给，没有的整篇一次批量调用译出来再存。
///
/// 返回「标题 → 中文名」，键是调用方传进来的那个标题字符串（原样，不去空格不改大小写），
/// 调用方拿同一个字符串来查就行；没有译名的标题不在表里。入参里的重复项、纯中文 /
/// 空标题都跳过；同一批里规范化后相同的只问一次。
pub async fn translate_titles(
    db: &Db,
    endpoint: &Endpoint,
    titles: Vec<String>,
) -> Result<BTreeMap<String, String>, String> {
    // 去重：规范化后相同的只处理一次，记得它对应哪几个原始写法。
    let mut order: Vec<String> = Vec::new();
    let mut aliases: HashMap<String, Vec<String>> = HashMap::new();
    for title in titles {
        let key = normalize_title(&title);
        if !is_translatable(&key) {
            continue;
        }
        let known = aliases.entry(key.clone()).or_default();
        if known.is_empty() {
            order.push(key);
        }
        known.push(title);
    }

    let cached = {
        let conn = db.lock().map_err(|e| e.to_string())?;
        cached_map(&conn, &order)?
    };
    let missing: Vec<String> = order
        .iter()
        .filter(|title| !cached.contains_key(*title))
        .cloned()
        .collect();

    let mut fresh: HashMap<String, String> = HashMap::new();
    for chunk in missing.chunks(BATCH_TITLES.max(1)) {
        let translated = translate_batch(endpoint, chunk).await?;
        let pairs: Vec<(&str, &str)> = chunk
            .iter()
            .zip(translated.iter())
            .filter_map(|(title, zh)| zh.as_deref().map(|zh| (title.as_str(), zh)))
            .collect();
        // 一批译出来的要么全落库、要么一条都不落（落库出错就把这一批的结果整个丢掉）。
        let conn = db.lock().map_err(|e| e.to_string())?;
        store(&conn, &pairs)?;
        drop(conn);
        for (title, zh) in pairs {
            fresh.insert(title.to_string(), zh.to_string());
        }
    }

    let mut result = BTreeMap::new();
    for key in order {
        if let Some(zh) = cached.get(&key).or_else(|| fresh.get(&key)) {
            for alias in &aliases[&key] {
                result.insert(alias.clone(), zh.clone());
            }
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::mock::{MockServer, RecordedRequest, Scripted};

    fn setup() -> Db {
        let conn = Connection::open_in_memory().expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        Db::new(conn)
    }

    fn endpoint_of(server: &MockServer) -> Endpoint {
        Endpoint::new(format!("{}/v1", server.base_url), "k", "m")
    }

    /// 回一条 JSON 正文（content 是 `zh.to_string()`）。
    fn reply(zh: serde_json::Value) -> Scripted {
        let body = serde_json::json!({
            "choices": [{"message": {"role": "assistant", "content": zh.to_string()}}],
            "usage": {"prompt_tokens": 120, "completion_tokens": 30},
        });
        Scripted::json(200, &body.to_string())
    }

    /// 假服务：照请求里的编号名单回「译名N」，并记下每一批送来的标题。
    fn echo_server() -> (
        MockServer,
        std::sync::Arc<std::sync::Mutex<Vec<Vec<String>>>>,
    ) {
        let batches = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = std::sync::Arc::clone(&batches);
        let server = MockServer::start(move |request: &RecordedRequest| {
            let prompt = request.json()["messages"][1]["content"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            let titles: Vec<String> = prompt
                .lines()
                .filter_map(|line| line.split_once(". ").map(|(_, title)| title.to_string()))
                .collect();
            sink.lock().expect("batches lock").push(titles.clone());
            let table: serde_json::Map<String, serde_json::Value> = titles
                .iter()
                .enumerate()
                .map(|(index, _)| {
                    (
                        (index + 1).to_string(),
                        serde_json::Value::String(format!("译名{}", index + 1)),
                    )
                })
                .collect();
            reply(serde_json::json!({ "o": table }))
        });
        (server, batches)
    }

    fn sent(server: &MockServer) -> Vec<String> {
        server
            .requests()
            .iter()
            .map(|request| {
                request.json()["messages"][1]["content"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string()
            })
            .collect()
    }

    fn stored(conn: &Connection) -> Vec<(String, String)> {
        conn.prepare("SELECT title, zh FROM outline_zh ORDER BY title")
            .expect("prepare")
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .expect("query")
            .collect::<Result<Vec<_>, _>>()
            .expect("rows")
    }

    /// 标题哈希：空白压一后算，同一个标题不同写法是同一个键。
    #[test]
    fn title_hash_normalizes_whitespace() {
        assert_eq!(title_hash("Related Work"), title_hash(" Related\n\tWork  "));
        assert_ne!(title_hash("Related Work"), title_hash("Related  Workx"));
        assert_eq!(title_hash("A.4.1 Indirect Entity Identification").len(), 64);
        assert_eq!(
            normalize_title("  3.1\u{3000}Textual\n and  semantic "),
            "3.1 Textual and semantic"
        );
    }

    /// 头一回：整篇一次调用，译出来的落库；第二回同样的标题不再调模型，只问新来的那条。
    #[tokio::test]
    async fn uncached_titles_are_translated_once_then_served_from_the_cache() {
        let db = setup();
        let (server, batches) = echo_server();
        let endpoint = endpoint_of(&server);

        let first = translate_titles(
            &db,
            &endpoint,
            vec!["1 Introduction".to_string(), "Related Work".to_string()],
        )
        .await
        .expect("first");
        assert_eq!(
            first.into_iter().collect::<Vec<_>>(),
            [
                ("1 Introduction".to_string(), "译名1".to_string()),
                ("Related Work".to_string(), "译名2".to_string())
            ]
        );
        assert_eq!(server.requests().len(), 1, "整篇一次调用");
        {
            let conn = db.lock().expect("lock");
            assert_eq!(
                stored(&conn),
                [
                    ("1 Introduction".to_string(), "译名1".to_string()),
                    ("Related Work".to_string(), "译名2".to_string())
                ]
            );
        }

        // 第二回：两条已缓存 + 一条新的。请求里只该有新来的那条。
        let second = translate_titles(
            &db,
            &endpoint,
            vec![
                "1 Introduction".to_string(),
                "Related Work".to_string(),
                "Experiments".to_string(),
            ],
        )
        .await
        .expect("second");
        // 两回合计两次请求：第二回的请求里只有新来的那条（缓存里有的不再送）。
        let prompts = sent(&server);
        assert_eq!(prompts.len(), 2, "第二回只为新来的那条调模型");
        assert_eq!(prompts[1], "1. Experiments");
        let conn = db.lock().expect("lock");
        assert_eq!(
            second.into_iter().collect::<Vec<_>>(),
            [
                ("1 Introduction".to_string(), "译名1".to_string()),
                ("Experiments".to_string(), "译名1".to_string()),
                ("Related Work".to_string(), "译名2".to_string())
            ]
        );
        drop(conn);
        // 假服务收到的前一批是那两条已缓存的。
        let batches = batches.lock().expect("batches lock").clone();
        assert_eq!(
            batches[0],
            vec!["1 Introduction".to_string(), "Related Work".to_string()]
        );
        assert_eq!(batches[1], vec!["Experiments".to_string()]);
    }

    /// 已有译名不覆盖：库里先存下的那个为准（模型后来给了别的译法也不换）。
    #[tokio::test]
    async fn existing_translations_are_never_overwritten() {
        let db = setup();
        {
            let conn = db.lock().expect("lock");
            store(&conn, &[("Related Work", "相关工作（先落库）")]).expect("seed");
        }
        let (server, _) = echo_server();
        let endpoint = endpoint_of(&server);

        let result = translate_titles(
            &db,
            &endpoint,
            vec!["Related Work".to_string(), "Conclusion".to_string()],
        )
        .await
        .expect("translate");
        assert_eq!(
            result.into_iter().collect::<Vec<_>>(),
            [
                ("Conclusion".to_string(), "译名1".to_string()),
                ("Related Work".to_string(), "相关工作（先落库）".to_string())
            ]
        );
        let conn = db.lock().expect("lock");
        assert_eq!(
            stored(&conn),
            [
                ("Conclusion".to_string(), "译名1".to_string()),
                ("Related Work".to_string(), "相关工作（先落库）".to_string())
            ]
        );
    }

    /// 落库这一层自己也不覆盖：走缓存的路径根本到不了它（已缓存的标题不再送模型），
    /// 所以直接压这里——两处同时译到同一个标题（并发）时，后落库的不换掉先落库的。
    /// 空白写法不同、哈希相同的标题算同一行；返回值是新写入的行数。
    #[test]
    fn store_never_overwrites_an_existing_row() {
        let db = setup();
        let conn = db.lock().expect("lock");
        assert_eq!(
            store(&conn, &[("Related Work", "先落库的")]).expect("store"),
            1
        );
        assert_eq!(
            store(&conn, &[("Related Work", "后来的"), ("Conclusion", "结论")])
                .expect("store again"),
            1,
            "只有新标题写进去"
        );
        assert_eq!(
            stored(&conn),
            [
                ("Conclusion".to_string(), "结论".to_string()),
                ("Related Work".to_string(), "先落库的".to_string())
            ]
        );
        assert_eq!(
            store(&conn, &[(" Related\n Work ", "换个写法")]).expect("store alias"),
            0,
            "空白写法不同也是同一行"
        );
        let zh: String = conn
            .query_row(
                "SELECT zh FROM outline_zh WHERE title_hash = ?1",
                [title_hash("Related Work")],
                |row| row.get(0),
            )
            .expect("row");
        assert_eq!(zh, "先落库的");
    }

    /// 重复的、纯中文的、空的标题不送；返回的键是调用方传进来的原样写法。
    #[tokio::test]
    async fn duplicates_and_untranslatable_titles_are_skipped_and_keys_echo_the_input() {
        let db = setup();
        let (server, _) = echo_server();
        let endpoint = endpoint_of(&server);

        let result = translate_titles(
            &db,
            &endpoint,
            vec![
                "Related Work".to_string(),
                " Related\n Work ".to_string(),
                "RELATED WORK".to_string(),
                "3 结论".to_string(),
                "42".to_string(),
                "   ".to_string(),
            ],
        )
        .await
        .expect("translate");
        assert_eq!(
            result.into_iter().collect::<Vec<_>>(),
            [
                (" Related\n Work ".to_string(), "译名1".to_string()),
                ("RELATED WORK".to_string(), "译名2".to_string()),
                ("Related Work".to_string(), "译名1".to_string())
            ],
            "大小写不同算两个标题；空白不同算同一个（BTreeMap 按字节序：行首空格排在字母前）"
        );
        let prompts = sent(&server);
        assert_eq!(prompts.len(), 1);
        assert!(prompts[0].contains("1. Related Work"), "{}", prompts[0]);
        assert!(prompts[0].contains("2. RELATED WORK"), "{}", prompts[0]);
        assert!(!prompts[0].contains("结论"), "纯中文标题不送");
        let conn = db.lock().expect("lock");
        assert_eq!(stored(&conn).len(), 2);
    }

    /// 超过一批上限分成几次请求，每批都不超过上限，全都译出来。
    #[tokio::test]
    async fn more_titles_than_one_batch_are_split_into_chunks() {
        let db = setup();
        let (server, _) = echo_server();
        let endpoint = endpoint_of(&server);
        let titles: Vec<String> = (0..130)
            .map(|index| format!("Section Heading {index}"))
            .collect();

        let result = translate_titles(&db, &endpoint, titles.clone())
            .await
            .expect("translate");
        assert_eq!(result.len(), 130, "一条不少");
        let prompts = sent(&server);
        assert_eq!(prompts.len(), 3, "60 + 60 + 10");
        for (index, prompt) in prompts.iter().enumerate() {
            let lines = prompt.lines().count();
            assert!(lines <= BATCH_TITLES, "第 {} 批有 {lines} 条", index + 1);
        }
        assert_eq!(prompts[2].lines().count(), 10);
        assert_eq!(result["Section Heading 0"], "译名1");
        assert_eq!(
            result["Section Heading 129"], "译名10",
            "最后一批的第 10 条"
        );
        let conn = db.lock().expect("lock");
        assert_eq!(stored(&conn).len(), 130);
    }

    /// 模型没给译名（缺键 / 空串 / 不是字符串）的标题：不落库，也不在结果里。
    #[tokio::test]
    async fn empty_or_missing_entries_are_not_stored() {
        let db = setup();
        let server = MockServer::start(move |_| {
            reply(serde_json::json!({ "o": { "1": "引言", "2": "", "3": "  ", "5": 7 } }))
        });
        let endpoint = endpoint_of(&server);

        let result = translate_titles(
            &db,
            &endpoint,
            vec![
                "Introduction".to_string(),
                "A".to_string(),
                "B".to_string(),
                "C".to_string(),
                "D".to_string(),
            ],
        )
        .await
        .expect("translate");
        assert_eq!(
            result.into_iter().collect::<Vec<_>>(),
            [("Introduction".to_string(), "引言".to_string())]
        );
        let conn = db.lock().expect("lock");
        assert_eq!(
            stored(&conn),
            [("Introduction".to_string(), "引言".to_string())]
        );
    }

    /// 回的不是 JSON：报错，一条都不落库（下一回还会再问）。
    #[tokio::test]
    async fn a_bad_reply_is_an_error_and_stores_nothing() {
        let db = setup();
        let server =
            MockServer::start(move |_| reply(serde_json::json!("抱歉，我无法完成这个请求。")));
        let endpoint = endpoint_of(&server);
        let error = translate_titles(&db, &endpoint, vec!["Related Work".to_string()])
            .await
            .unwrap_err();
        assert!(error.contains("书签译名"), "{error}");
        let conn = db.lock().expect("lock");
        assert!(stored(&conn).is_empty(), "出错不落半截");
    }

    /// 围栏、前后带解释文字的回复照样认；服务端出错（500）原样报错。
    #[tokio::test]
    async fn fenced_replies_are_accepted_and_server_errors_are_reported() {
        let db = setup();
        let server = MockServer::start(move |_| {
            Scripted::json(
                200,
                &serde_json::json!({
                    "choices": [{"message": {"role": "assistant", "content":
                        "好的，译名如下：\n```json\n{\"o\":{\"1\":\"相关工作\"}}\n```\n希望有帮助。"}}]
                })
                .to_string(),
            )
        });
        let endpoint = endpoint_of(&server);
        let result = translate_titles(&db, &endpoint, vec!["Related Work".to_string()])
            .await
            .expect("fenced");
        assert_eq!(result["Related Work"], "相关工作");

        let failing = MockServer::start(move |_| Scripted::json(500, "boom"));
        let error = translate_titles(&db, &endpoint_of(&failing), vec!["Conclusion".to_string()])
            .await
            .unwrap_err();
        assert!(error.contains("书签译名调用失败"), "{error}");
    }

    /// 没有可译的标题：不调模型，回空表。
    #[tokio::test]
    async fn nothing_translatable_means_no_request() {
        let db = setup();
        let (server, _) = echo_server();
        let result = translate_titles(&db, &endpoint_of(&server), vec!["3 结论".to_string()])
            .await
            .expect("translate");
        assert!(result.is_empty());
        assert_eq!(server.requests().len(), 0);
    }

    #[test]
    fn json_object_tolerates_fences_and_prose() {
        let parsed = json_object("前言 ```json\n{\"o\":{}}\n``` 后记").expect("parse");
        assert!(parsed.get("o").is_some());
        assert!(json_object("完全没有对象").is_err());
        assert!(json_object("}{").is_err());
    }
}
