//! 对话会话（M5 T6.3，二期 C1 起由会话表驱动）。
//!
//! 会话分文献会话（挂在某篇文献下）和工作台会话（不绑定文献）两种；消息成对写入
//! （user 先、assistant 后），思考内容（reasoning）与工具调用（tool_calls）单独存，
//! 与正文永不混存。上下文组装见 [`crate::llm::context`]。

use rusqlite::Connection;
use serde::Serialize;

/// 一个会话。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSessionRecord {
    pub id: i64,
    /// 文献会话挂的文献；工作台会话是 None。
    pub paper_id: Option<i64>,
    /// paper | workspace
    pub kind: String,
    pub title: String,
    /// auto | pi | claude | direct（回答方式随会话保存）。
    pub backend: String,
    /// 外接 agent 的会话号（claude 的 `--resume`）；没用过是空串。
    pub agent_session_id: String,
    /// 作用域（三期 R4/T2 起）：document=本文件 / directory=本目录 / software=全部文献。
    /// 老会话由迁移 0013 回填；这里读出来给前端与桥层用。
    pub scope: String,
    /// 目录级会话绑定的目录；其余为 None。
    pub collection_id: Option<i64>,
    pub created_at: String,
    pub updated_at: String,
}

/// 一条已保存的消息。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageRecord {
    pub id: i64,
    pub session_id: i64,
    /// 冗余的展示字段（工作台会话为 None）；归属以 session_id 为准。
    pub paper_id: Option<i64>,
    /// user / assistant
    pub role: String,
    /// 正文（Markdown）。
    pub content: String,
    /// 思考过程；无则为空串。
    pub reasoning: String,
    /// 工具调用记录（二期 D 起写入）：JSON 数组文本，元素 {name, summary, ok, brief}。
    /// 只给界面渲染卡片用，不进模型上下文。
    pub tool_calls: String,
    /// 这条回答用的后端（pi / claude / direct；二期 E8 起写入，老消息与提问是 None）。
    pub backend: Option<String>,
    /// 这条回答用的模型名（后端事件里读到的；老消息是 None）。
    pub model: Option<String>,
    pub created_at: String,
}

/// 会话的后端取值（与应用层的选择一致）。
pub const SESSION_BACKENDS: [&str; 4] = ["auto", "pi", "claude", "direct"];

/// 新建会话。文献会话要给 paper_id，工作台会话给 None。
///
/// 作用域（R4/T2 起）：paper 会话恒为 document；workspace 会话可以是 software（头脑风暴，
/// 默认）或 directory（绑定 collection_id 的目录级会话——首页带附件发送建的那种）。
pub fn create_session(
    conn: &Connection,
    kind: &str,
    paper_id: Option<i64>,
    title: &str,
    scope: Option<&str>,
    collection_id: Option<i64>,
) -> Result<ChatSessionRecord, String> {
    if kind != "paper" && kind != "workspace" {
        return Err(format!("未知的会话类型：{kind}"));
    }
    if kind == "paper" && paper_id.is_none() {
        return Err("文献会话必须绑定一篇文献".to_string());
    }
    if kind == "workspace" && paper_id.is_some() {
        return Err("工作台会话不绑定文献".to_string());
    }
    let (scope, collection_id) = match (kind, scope, collection_id) {
        ("paper", None | Some("document"), None) => ("document", None),
        ("paper", Some(other), _) => {
            return Err(format!("文献会话的作用域是 document，不接受 {other}"));
        }
        ("paper", _, Some(_)) => {
            return Err("文献会话不绑定目录".to_string());
        }
        ("workspace", None | Some("software"), None) => ("software", None),
        ("workspace", Some("directory"), Some(collection)) => {
            let exists = conn
                .query_row(
                    "SELECT id FROM collections WHERE id = ?1",
                    [collection],
                    |r| r.get::<_, i64>(0),
                )
                .is_ok();
            if !exists {
                return Err(format!("目录不存在：id={collection}"));
            }
            ("directory", Some(collection))
        }
        ("workspace", Some("directory"), None) => {
            return Err("目录级会话必须绑定目录".to_string());
        }
        ("workspace", Some("document"), _) => {
            return Err("document 作用域属于文献会话".to_string());
        }
        ("workspace", Some(other), _) => {
            return Err(format!("未知的作用域：{other}"));
        }
        _ => return Err("目录级会话必须绑定目录".to_string()),
    };
    let title = title.trim();
    let title = if title.is_empty() { "新会话" } else { title };
    conn.execute(
        "INSERT INTO chat_sessions(paper_id, kind, title, scope, collection_id)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![paper_id, kind, title, scope, collection_id],
    )
    .map_err(|e| format!("新建会话失败：{e}"))?;
    fetch_session(conn, conn.last_insert_rowid()).ok_or_else(|| "新建后读取失败".to_string())
}

/// 会话列表。给了文献：该文献的会话 + 工作台会话；没给：只有工作台会话。
/// 按最近使用排在前面（updated_at 只有秒级精度，再按 id 排稳序）。
pub fn list_sessions(
    conn: &Connection,
    paper_id: Option<i64>,
) -> Result<Vec<ChatSessionRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, paper_id, kind, title, backend, agent_session_id, scope, collection_id,
                    created_at, updated_at
             FROM chat_sessions
             WHERE (?1 IS NULL AND kind = 'workspace')
                OR (?1 IS NOT NULL AND (paper_id = ?1 OR kind = 'workspace'))
             ORDER BY updated_at DESC, id DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(rusqlite::params![paper_id], row_to_session)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

pub fn get_session(conn: &Connection, id: i64) -> Option<ChatSessionRecord> {
    fetch_session(conn, id)
}

/// 重命名会话。
pub fn rename_session(conn: &Connection, id: i64, title: &str) -> Result<(), String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("会话名称不能为空".to_string());
    }
    let changed = conn
        .execute(
            "UPDATE chat_sessions SET title = ?1, updated_at = datetime('now') WHERE id = ?2",
            rusqlite::params![title, id],
        )
        .map_err(|e| format!("重命名失败：{e}"))?;
    if changed == 0 {
        return Err(format!("会话不存在：id={id}"));
    }
    Ok(())
}

/// 删除会话（连同消息；压缩状态由调用方一并清掉）。
pub fn delete_session(conn: &Connection, id: i64) -> Result<(), String> {
    conn.execute("DELETE FROM chat_messages WHERE session_id = ?1", [id])
        .map_err(|e| format!("删除消息失败：{e}"))?;
    let changed = conn
        .execute("DELETE FROM chat_sessions WHERE id = ?1", [id])
        .map_err(|e| format!("删除会话失败：{e}"))?;
    if changed == 0 {
        return Err(format!("会话不存在：id={id}"));
    }
    Ok(())
}

/// 会话的回答方式（随会话保存，选会话时读回）。
pub fn set_session_backend(conn: &Connection, id: i64, backend: &str) -> Result<(), String> {
    if !SESSION_BACKENDS.contains(&backend) {
        return Err(format!("未知的回答方式：{backend}"));
    }
    let changed = conn
        .execute(
            "UPDATE chat_sessions SET backend = ?1 WHERE id = ?2",
            rusqlite::params![backend, id],
        )
        .map_err(|e| format!("保存回答方式失败：{e}"))?;
    if changed == 0 {
        return Err(format!("会话不存在：id={id}"));
    }
    Ok(())
}

/// 记下外接 agent 的会话号（claude 的 `--resume` 用）。
pub fn set_session_agent_session_id(
    conn: &Connection,
    id: i64,
    agent_session_id: &str,
) -> Result<(), String> {
    conn.execute(
        "UPDATE chat_sessions SET agent_session_id = ?1 WHERE id = ?2",
        rusqlite::params![agent_session_id, id],
    )
    .map_err(|e| format!("保存 agent 会话号失败：{e}"))?;
    Ok(())
}

/// 历史消息（按时间升序），供组装对话上下文。
pub fn list_messages(conn: &Connection, session_id: i64) -> Result<Vec<ChatMessageRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, session_id, paper_id, role, content, reasoning, tool_calls, backend, model, created_at
             FROM chat_messages
             WHERE session_id = ?1
             ORDER BY id",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([session_id], row_to_record)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// 追加一条消息（会话的 updated_at 一并刷新）。没有工具调用记录的便捷入口。
pub fn append_message(
    conn: &Connection,
    session_id: i64,
    role: &str,
    content: &str,
    reasoning: &str,
) -> Result<ChatMessageRecord, String> {
    append_message_with_turn(conn, session_id, role, content, reasoning, "", None, None)
}

/// 追加一条消息，带上这一轮的工具调用记录（`tool_calls` 是 JSON 数组文本，二期 D 起写入；
/// 界面按它渲染「检索了 3 篇」这类卡片，模型上下文不带它）。
pub fn append_message_with_tools(
    conn: &Connection,
    session_id: i64,
    role: &str,
    content: &str,
    reasoning: &str,
    tool_calls: &str,
) -> Result<ChatMessageRecord, String> {
    append_message_with_turn(
        conn, session_id, role, content, reasoning, tool_calls, None, None,
    )
}

/// 追加一条消息，带上工具记录与这一轮的后端 / 模型名（二期 E8：历史消息要标出是谁答的）。
#[allow(clippy::too_many_arguments)] // 参数就是一条消息的字段，再包一层结构反而绕
pub fn append_message_with_turn(
    conn: &Connection,
    session_id: i64,
    role: &str,
    content: &str,
    reasoning: &str,
    tool_calls: &str,
    backend: Option<&str>,
    model: Option<&str>,
) -> Result<ChatMessageRecord, String> {
    conn.execute(
        "INSERT INTO chat_messages(paper_id, session_id, role, content, reasoning, tool_calls, backend, model)
         SELECT s.paper_id, s.id, ?2, ?3, ?4, ?5, ?6, ?7
         FROM chat_sessions s WHERE s.id = ?1",
        rusqlite::params![session_id, role, content, reasoning, tool_calls, backend, model],
    )
    .map_err(|e| format!("保存消息失败：{e}"))?;
    if conn.changes() == 0 {
        return Err(format!("会话不存在：id={session_id}"));
    }
    let _ = conn.execute(
        "UPDATE chat_sessions SET updated_at = datetime('now') WHERE id = ?1",
        [session_id],
    );
    // INSERT…SELECT 不更新 last_insert_rowid：按会话里最大的一条取回。
    conn.query_row(
        "SELECT id, session_id, paper_id, role, content, reasoning, tool_calls, backend, model, created_at
         FROM chat_messages WHERE session_id = ?1 ORDER BY id DESC LIMIT 1",
        [session_id],
        row_to_record,
    )
    .map_err(|e| format!("保存后读取失败：{e}"))
}

/// 清空一个会话的消息（压缩状态由调用方一并清掉）。claude 那边的会话号一并作废：历史
/// 都没了，下一轮要是还 `--resume`，claude 会记得一份界面上已经看不到的对话。
pub fn clear_messages(conn: &Connection, session_id: i64) -> Result<(), String> {
    conn.execute(
        "DELETE FROM chat_messages WHERE session_id = ?1",
        [session_id],
    )
    .map_err(|e| format!("清空会话失败：{e}"))?;
    conn.execute(
        "UPDATE chat_sessions SET agent_session_id = '' WHERE id = ?1",
        [session_id],
    )
    .map_err(|e| format!("清空会话失败：{e}"))?;
    Ok(())
}

fn fetch_session(conn: &Connection, id: i64) -> Option<ChatSessionRecord> {
    conn.query_row(
        "SELECT id, paper_id, kind, title, backend, agent_session_id, scope, collection_id,
                created_at, updated_at
         FROM chat_sessions WHERE id = ?1",
        [id],
        row_to_session,
    )
    .ok()
}

fn row_to_session(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChatSessionRecord> {
    Ok(ChatSessionRecord {
        id: row.get(0)?,
        paper_id: row.get(1)?,
        kind: row.get(2)?,
        title: row.get(3)?,
        backend: row.get(4)?,
        agent_session_id: row.get(5)?,
        scope: row.get(6)?,
        collection_id: row.get(7)?,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
    })
}

fn row_to_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChatMessageRecord> {
    Ok(ChatMessageRecord {
        id: row.get(0)?,
        session_id: row.get(1)?,
        paper_id: row.get(2)?,
        role: row.get(3)?,
        content: row.get(4)?,
        reasoning: row.get(5)?,
        tool_calls: row.get(6)?,
        backend: row.get(7)?,
        model: row.get(8)?,
        created_at: row.get(9)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (Connection, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = Connection::open(dir.path().join("t.db")).expect("open");
        crate::db::migrations::run_migrations(&conn).expect("migrate");
        conn.execute_batch(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (1, 'p', 'papers/a.pdf', 'h', 1);",
        )
        .expect("seed");
        (conn, dir)
    }

    /// R4/T2 起的作用域：paper 会话恒为 document；workspace 会话 software（默认）或
    /// directory（必须绑目录）；绑定的目录级会话从读出来到列表都在。
    #[test]
    fn session_scope_rules_and_directory_binding() {
        let (conn, _dir) = setup();
        conn.execute_batch("INSERT INTO collections(id, name) VALUES (3, '知识图谱');")
            .expect("seed collection");

        // paper 会话：默认与显式 document 都行，别的拒绝；不绑目录。
        let paper = create_session(&conn, "paper", Some(1), "p", None, None).expect("create");
        assert_eq!(paper.scope, "document");
        assert_eq!(paper.collection_id, None);
        create_session(&conn, "paper", Some(1), "p", Some("document"), None).expect("explicit");
        assert!(create_session(&conn, "paper", Some(1), "p", Some("software"), None).is_err());
        assert!(create_session(&conn, "paper", Some(1), "p", None, Some(3)).is_err());

        // workspace 会话：默认 software；directory 要绑真目录；乱写的拒绝。
        let workspace = create_session(&conn, "workspace", None, "w", None, None).expect("create");
        assert_eq!(workspace.scope, "software");
        assert!(create_session(&conn, "workspace", None, "w", Some("document"), None).is_err());
        assert!(create_session(&conn, "workspace", None, "w", Some("directory"), None).is_err());
        assert!(
            create_session(&conn, "workspace", None, "w", Some("directory"), Some(99)).is_err()
        );
        assert!(create_session(&conn, "workspace", None, "w", Some("galaxy"), None).is_err());

        let directory = create_session(
            &conn,
            "workspace",
            None,
            "目录会话",
            Some("directory"),
            Some(3),
        )
        .expect("directory");
        assert_eq!(directory.scope, "directory");
        assert_eq!(directory.collection_id, Some(3));

        // 工作台列表（右栏 AI 助手没开文献时列的那份；R5-A/A2 之前左栏「科研对话」分组
        // 也读它）：两个 workspace 会话都在（software + directory）；paper 会话不进来。
        let list = list_sessions(&conn, None).expect("list");
        assert_eq!(list.len(), 2);
        assert!(list.iter().all(|s| s.scope != "document"));
    }

    #[test]
    fn sessions_crud_and_scoping() {
        let (conn, _dir) = setup();
        let paper =
            create_session(&conn, "paper", Some(1), "第一篇的会话", None, None).expect("create");
        let workspace = create_session(&conn, "workspace", None, "", None, None).expect("create");
        // 空标题用默认名。
        assert_eq!(workspace.title, "新会话");
        assert_eq!(paper.kind, "paper");
        assert_eq!(paper.backend, "auto");

        // 文献视角：该文献的会话 + 工作台会话；无文献视角：只有工作台会话。
        let for_paper = list_sessions(&conn, Some(1)).expect("list");
        assert_eq!(for_paper.len(), 2);
        let workspace_only = list_sessions(&conn, None).expect("list");
        assert_eq!(workspace_only.len(), 1);
        assert_eq!(workspace_only[0].id, workspace.id);

        // 最近用的排前面（秒级精度下靠 id 稳序）。
        append_message(&conn, workspace.id, "user", "你好", "").expect("append");
        assert_eq!(
            list_sessions(&conn, Some(1)).expect("list")[0].id,
            workspace.id
        );

        rename_session(&conn, paper.id, "改名了").expect("rename");
        assert_eq!(get_session(&conn, paper.id).expect("get").title, "改名了");
        assert!(rename_session(&conn, paper.id, "  ").is_err());

        set_session_backend(&conn, paper.id, "claude").expect("backend");
        set_session_agent_session_id(&conn, paper.id, "abc-123").expect("agent id");
        let reloaded = get_session(&conn, paper.id).expect("get");
        assert_eq!(
            (
                reloaded.backend.as_str(),
                reloaded.agent_session_id.as_str()
            ),
            ("claude", "abc-123")
        );
        assert!(set_session_backend(&conn, paper.id, "gpt").is_err());

        // 类型约束。
        assert!(create_session(&conn, "paper", None, "x", None, None).is_err());
        assert!(create_session(&conn, "workspace", Some(1), "x", None, None).is_err());
        assert!(create_session(&conn, "diary", None, "x", None, None).is_err());
    }

    #[test]
    fn messages_roundtrip_in_order_and_per_session() {
        let (conn, _dir) = setup();
        let a = create_session(&conn, "paper", Some(1), "a", None, None).expect("create");
        let b = create_session(&conn, "paper", Some(1), "b", None, None).expect("create");
        append_message(&conn, a.id, "user", "你好", "").expect("append user");
        append_message(&conn, a.id, "assistant", "pong", "想了一下").expect("append ai");

        let history = list_messages(&conn, a.id).expect("list");
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].role, "user");
        assert_eq!(history[0].content, "你好");
        assert_eq!(history[1].reasoning, "想了一下");
        assert_eq!(history[1].tool_calls, "");
        assert_eq!(history[1].paper_id, Some(1));
        // id 升序 = 时间顺序。
        assert!(history[0].id < history[1].id);

        // 不同会话互不干扰。
        append_message(&conn, b.id, "user", "x", "").expect("append");
        assert_eq!(list_messages(&conn, b.id).expect("list").len(), 1);
        assert_eq!(list_messages(&conn, a.id).expect("list").len(), 2);

        // 工作台会话：消息的 paper_id 是 NULL。
        let workspace = create_session(&conn, "workspace", None, "w", None, None).expect("create");
        append_message(&conn, workspace.id, "user", "跨文献的问题", "").expect("append");
        let message = &list_messages(&conn, workspace.id).expect("list")[0];
        assert_eq!(message.paper_id, None);

        // 清空只清这个会话；claude 那边的会话号一并作废（历史没了，不能再 --resume 接上）。
        set_session_agent_session_id(&conn, a.id, "claude-1").expect("agent id");
        clear_messages(&conn, a.id).expect("clear");
        assert!(list_messages(&conn, a.id).expect("list").is_empty());
        assert_eq!(get_session(&conn, a.id).expect("get").agent_session_id, "");
        assert_eq!(list_messages(&conn, b.id).expect("list").len(), 1);

        // 不存在的会话写不进去。
        assert!(append_message(&conn, 99, "user", "x", "").is_err());
    }

    #[test]
    fn delete_session_removes_its_messages_only() {
        let (conn, _dir) = setup();
        let a = create_session(&conn, "paper", Some(1), "a", None, None).expect("create");
        let b = create_session(&conn, "paper", Some(1), "b", None, None).expect("create");
        append_message(&conn, a.id, "user", "a1", "").expect("append");
        append_message(&conn, b.id, "user", "b1", "").expect("append");

        delete_session(&conn, a.id).expect("delete");
        assert!(list_messages(&conn, a.id).expect("list").is_empty());
        assert_eq!(list_messages(&conn, b.id).expect("list").len(), 1);
        assert!(get_session(&conn, a.id).is_none());
        assert!(delete_session(&conn, a.id).is_err());
    }

    #[test]
    fn cascade_delete_with_paper() {
        let (conn, _dir) = setup();
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        let a = create_session(&conn, "paper", Some(1), "a", None, None).expect("create");
        append_message(&conn, a.id, "user", "a", "").expect("append");
        let workspace = create_session(&conn, "workspace", None, "w", None, None).expect("create");
        append_message(&conn, workspace.id, "user", "w", "").expect("append");
        conn.execute("DELETE FROM papers WHERE id = 1", [])
            .expect("delete");
        // 会话与消息都跟着文献走（外键级联）；工作台会话不受影响。
        assert!(get_session(&conn, a.id).is_none());
        let orphans: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM chat_messages WHERE paper_id = 1 OR session_id = ?1",
                [a.id],
                |r| r.get(0),
            )
            .expect("count");
        assert_eq!(orphans, 0);
        assert_eq!(list_messages(&conn, workspace.id).expect("list").len(), 1);
    }

    /// 二期 E8 打磨项：助手消息带后端与模型名（界面据此标注历史消息），提问与老消息是 None。
    #[test]
    fn assistant_messages_carry_backend_and_model() {
        let (conn, _dir) = setup();
        let session = create_session(&conn, "paper", Some(1), "s", None, None).expect("create");
        append_message(&conn, session.id, "user", "问", "").expect("user");
        append_message_with_turn(
            &conn,
            session.id,
            "assistant",
            "答",
            "",
            "[]",
            Some("pi"),
            Some("qwen-test"),
        )
        .expect("assistant");

        let messages = list_messages(&conn, session.id).expect("list");
        assert_eq!(messages.len(), 2);
        assert_eq!(
            (messages[0].backend.as_deref(), messages[0].model.as_deref()),
            (None, None),
            "提问不带后端"
        );
        assert_eq!(
            (messages[1].backend.as_deref(), messages[1].model.as_deref()),
            (Some("pi"), Some("qwen-test"))
        );
    }
}
