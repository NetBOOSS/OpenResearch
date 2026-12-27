//! 对话会话（M5 T6.3，二期 C1 起由会话表驱动）。
//!
//! 会话分文献会话（挂在某篇文献下）和工作台会话（不绑定文献）两种；消息成对写入
//! （user 先、assistant 后），思考内容（reasoning）与工具调用（tool_calls）单独存，
//! 与正文永不混存。上下文组装见 [`crate::llm::context`]。

use base64::Engine as _;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};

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
    /// 这个会话单独选过的权限档（三期 R5-A/A4；[`PermissionLevel::as_str`] 的值）；
    /// None = 没选过，跟设置里的默认档。真正生效的是 [`effective_permission`]。
    pub permission: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// 一条消息最多带几张图（三期 R5-A/A3）：多图是给「几张图对照着问」用的，不是相册。
pub const MAX_IMAGES_PER_MESSAGE: usize = 4;
/// 一张图编码后（base64 之前）最多多大。前端发之前已经缩到最长边 1568px、压成 JPEG / PNG，
/// 正常一张几十到几百 KB；留到 3 MB 是给高分辨率的 PNG 截图（小字要看得清）。
pub const MAX_IMAGE_BYTES: usize = 3 * 1024 * 1024;
/// 认这几种图片格式（与前端 imageInput.ts 的 ACCEPTED_TYPES 一致；与 pi-ai 编成 image_url 的口径一致）。
pub const IMAGE_MIME_TYPES: [&str; 4] = ["image/png", "image/jpeg", "image/webp", "image/gif"];

/// 一张随提问发的图片（三期 R5-A/A3）。存库（chat_messages.images 的 JSON 元素）、发给
/// sidecar（turn 消息与历史消息里的 images）、前端传来（agent_send 的 images）是同一个形状：
/// `data` 是不带前缀的 base64，`mimeType` 是 PNG / JPEG / WebP / GIF 之一。
///
/// 不派生 `Debug`：那会把整段 base64 打进日志。手写的实现只说格式和长度。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatImage {
    pub mime_type: String,
    pub data: String,
}

impl std::fmt::Debug for ChatImage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChatImage")
            .field("mime_type", &self.mime_type)
            .field("data_chars", &self.data.len())
            .finish()
    }
}

/// 一批图片能不能发：张数、格式、是不是合法的 base64、单张大小。错误文案直接给读者看。
pub fn validate_images(images: &[ChatImage]) -> Result<(), String> {
    if images.len() > MAX_IMAGES_PER_MESSAGE {
        return Err(format!(
            "一次最多发 {MAX_IMAGES_PER_MESSAGE} 张图片（这次 {} 张）。",
            images.len()
        ));
    }
    for (index, image) in images.iter().enumerate() {
        if !IMAGE_MIME_TYPES.contains(&image.mime_type.as_str()) {
            return Err(format!(
                "第 {} 张图片的格式不支持（{}）。支持 PNG / JPEG / WebP / GIF。",
                index + 1,
                image.mime_type
            ));
        }
        let Ok(bytes) = base64::prelude::BASE64_STANDARD.decode(&image.data) else {
            return Err(format!("第 {} 张图片的数据不是合法的 base64。", index + 1));
        };
        if bytes.is_empty() {
            return Err(format!("第 {} 张图片是空的。", index + 1));
        }
        if bytes.len() > MAX_IMAGE_BYTES {
            return Err(format!(
                "第 {} 张图片太大（{} MB），最多 {} MB。",
                index + 1,
                bytes.len() / (1024 * 1024),
                MAX_IMAGE_BYTES / (1024 * 1024)
            ));
        }
    }
    Ok(())
}

/// 存库用的图片 JSON（空数组落空串，历史里读出来好判）。
pub fn images_json(images: &[ChatImage]) -> String {
    if images.is_empty() {
        return String::new();
    }
    serde_json::to_string(images).unwrap_or_default()
}

/// 从存库的 JSON 读回图片。空串、老数据、坏 JSON 一律当成没有图片（不让一条坏记录挡住整个会话）。
pub fn images_of(json: &str) -> Vec<ChatImage> {
    if json.is_empty() {
        return Vec::new();
    }
    serde_json::from_str(json).unwrap_or_default()
}

/// 拖进来的图片原文件最多多大（缩图在浏览器里做，原文件只是读进来那一刻占内存）。
pub const MAX_IMAGE_FILE_BYTES: u64 = 25 * 1024 * 1024;

/// 按文件头认图片格式（不看扩展名：扩展名可以乱写）。四种之外返回 None。
pub fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

/// 读一张本地的图片文件，给前端去缩图（三期 R5-A/A3：Tauri 的拖放只给路径，文件内容要后端读）。
/// 文件不存在、太大、不是四种图片之一，都报一句读者看得懂的话。
pub fn read_image_file(path: &str) -> Result<ChatImage, String> {
    let metadata = std::fs::metadata(path)
        .map_err(|_| "读不到这个文件（可能已经被移走或删除）。".to_string())?;
    if !metadata.is_file() {
        return Err("这是一份目录或别的特殊文件，不是图片。".to_string());
    }
    if metadata.len() > MAX_IMAGE_FILE_BYTES {
        return Err(format!(
            "图片文件太大（{} MB），最多 {} MB。",
            metadata.len() / (1024 * 1024),
            MAX_IMAGE_FILE_BYTES / (1024 * 1024)
        ));
    }
    let bytes =
        std::fs::read(path).map_err(|_| "读不到这个文件（可能已经被移走或删除）。".to_string())?;
    let mime_type = sniff_image_mime(&bytes)
        .ok_or_else(|| "暂不支持这种图片格式（支持 PNG / JPEG / WebP / GIF）。".to_string())?;
    Ok(ChatImage {
        mime_type: mime_type.to_string(),
        data: base64::prelude::BASE64_STANDARD.encode(bytes),
    })
}

/// 一条已保存的消息。
#[derive(Clone, PartialEq, Eq, Serialize)]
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
    /// 这条提问带的图片（三期 R5-A/A3 起写入）：JSON 数组文本，元素 {mimeType, data}
    /// （见 [`images_of`]）；没有图片与老消息是空串。
    pub images: String,
    /// 模型有没有看到这条消息里的图片。false = 当前模型或通道不支持图片，图片没有随请求
    /// 发出（界面照常显示图片并标出来；拼历史时也不再带它们）。没有图片的消息恒为 true。
    pub images_seen: bool,
    pub created_at: String,
}

/// 手写的 `Debug`：`images` 里是整段 base64，只打长度（与 [`ChatImage`] 同样的处理）。
impl std::fmt::Debug for ChatMessageRecord {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChatMessageRecord")
            .field("id", &self.id)
            .field("session_id", &self.session_id)
            .field("paper_id", &self.paper_id)
            .field("role", &self.role)
            .field("content", &self.content)
            .field("reasoning", &self.reasoning)
            .field("tool_calls", &self.tool_calls)
            .field("backend", &self.backend)
            .field("model", &self.model)
            .field("images", &format_args!("{} chars", self.images.len()))
            .field("images_seen", &self.images_seen)
            .field("created_at", &self.created_at)
            .finish()
    }
}

/// 会话的后端取值（与应用层的选择一致）。
pub const SESSION_BACKENDS: [&str; 4] = ["auto", "pi", "claude", "direct"];

// ---------- 权限档（三期 R5-A/A4，owner 验收意见 18） ----------

/// 会话的权限档，从严到宽。工具桥按它决定写工具与联网检索执行前要不要先弹确认框
/// （矩阵在 `bridge::tools::needs_confirmation`）；系统提示里也照它说一遍。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum PermissionLevel {
    /// 1 请求批准：写笔记、入库、联网检索逐次确认（原来的行为）。
    Ask,
    /// 2 接受编辑：写笔记自动通过；入库、联网检索仍确认。
    AcceptEdits,
    /// 3 替我批准：写操作都自动通过；联网检索仍确认。
    ApproveForMe,
    /// 4 完全访问：全部自动通过，含联网检索。
    FullAccess,
}

/// 四档，按菜单里的次序。
pub const PERMISSION_LEVELS: [PermissionLevel; 4] = [
    PermissionLevel::Ask,
    PermissionLevel::AcceptEdits,
    PermissionLevel::ApproveForMe,
    PermissionLevel::FullAccess,
];

/// 设置表里的键：新会话默认的权限档（没存 = ask）。设置页的「对话」分区写它。
pub const PERMISSION_SETTING_KEY: &str = "agent_permission";

impl PermissionLevel {
    /// 存库 / 设置表 / 前端接口里的写法。
    pub fn as_str(self) -> &'static str {
        match self {
            PermissionLevel::Ask => "ask",
            PermissionLevel::AcceptEdits => "accept_edits",
            PermissionLevel::ApproveForMe => "approve_for_me",
            PermissionLevel::FullAccess => "full_access",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        PERMISSION_LEVELS
            .into_iter()
            .find(|level| level.as_str() == raw)
    }

    /// 菜单里的名字（照 owner 的说法）。
    pub fn label(self) -> &'static str {
        match self {
            PermissionLevel::Ask => "请求批准",
            PermissionLevel::AcceptEdits => "接受编辑",
            PermissionLevel::ApproveForMe => "替我批准",
            PermissionLevel::FullAccess => "完全访问",
        }
    }

    /// 这一档下哪些会先问读者（系统提示里的【权限】一段用）。
    pub fn rule(self) -> &'static str {
        match self {
            PermissionLevel::Ask => {
                "存笔记、入库、联网检索每一步都会先弹确认框问读者，同意了才执行。"
            }
            PermissionLevel::AcceptEdits => {
                "存笔记不用确认、直接做；入库和联网检索会先弹确认框问读者，同意了才执行。"
            }
            PermissionLevel::ApproveForMe => {
                "存笔记、入库都不用确认、直接做；联网检索会先弹确认框问读者，同意了才执行。"
            }
            PermissionLevel::FullAccess => "存笔记、入库、联网检索都不用确认、直接做。",
        }
    }

    /// 写操作会不会自动通过（3、4 档）：界面上为它常驻一条提示。
    pub fn approves_automatically(self) -> bool {
        self >= PermissionLevel::ApproveForMe
    }
}

/// 设置里的默认权限档（没存、存了认不出的值都按 ask）。
pub fn default_permission(conn: &Connection) -> PermissionLevel {
    crate::settings::get_setting(conn, PERMISSION_SETTING_KEY)
        .ok()
        .flatten()
        .and_then(|raw| PermissionLevel::parse(&raw))
        .unwrap_or(PermissionLevel::Ask)
}

/// 这一会话实际生效的权限档：会话里单独选过就用它，没选过跟设置里的默认档。会话查不到
/// （已删 / 调用方没带 id）也按默认档。工具桥每次调用都读一遍：菜单里换了档，下一次
/// 工具调用立刻按新档办，不用等下一轮。
pub fn effective_permission(conn: &Connection, session_id: Option<i64>) -> PermissionLevel {
    session_id
        .and_then(|id| {
            conn.query_row(
                "SELECT permission FROM chat_sessions WHERE id = ?1",
                [id],
                |row| row.get::<_, Option<String>>(0),
            )
            .ok()
        })
        .flatten()
        .and_then(|raw| PermissionLevel::parse(&raw))
        .unwrap_or_else(|| default_permission(conn))
}

/// 前端 / 联调桥传来的权限档参数：不给（或空串）= 回到跟设置里的默认档；四档之外报错
/// （文案直接给读者看）。
pub fn permission_arg(raw: Option<&str>) -> Result<Option<PermissionLevel>, String> {
    match raw.map(str::trim).filter(|raw| !raw.is_empty()) {
        None => Ok(None),
        Some(raw) => PermissionLevel::parse(raw).map(Some).ok_or_else(|| {
            format!("未知的权限档：{raw}（ask / accept_edits / approve_for_me / full_access）")
        }),
    }
}

/// 改一个会话的权限档；None = 回到跟设置里的默认档。不动 updated_at（换一档不算
/// 「最近用过」，不打乱会话列表的次序）。
pub fn set_session_permission(
    conn: &Connection,
    id: i64,
    level: Option<PermissionLevel>,
) -> Result<(), String> {
    let changed = conn
        .execute(
            "UPDATE chat_sessions SET permission = ?1 WHERE id = ?2",
            rusqlite::params![level.map(PermissionLevel::as_str), id],
        )
        .map_err(|e| format!("修改权限档失败：{e}"))?;
    if changed == 0 {
        return Err("会话不存在，可能已被删除。".to_string());
    }
    Ok(())
}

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
                    permission, created_at, updated_at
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

/// 历史消息（按时间升序），供组装对话上下文。带图片的那几条，`images` 是 JSON 数组文本
/// （见 [`images_of`]）——界面照它显示，模型上下文按 [`images_seen`] 决定带不带。
pub fn list_messages(conn: &Connection, session_id: i64) -> Result<Vec<ChatMessageRecord>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {MESSAGE_COLUMNS}
             FROM chat_messages
             WHERE session_id = ?1
             ORDER BY id"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([session_id], row_to_record)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// 读消息用的列（与 [`row_to_record`] 的下标一一对应）。
const MESSAGE_COLUMNS: &str = "id, session_id, paper_id, role, content, reasoning, tool_calls, backend, model, images, \
     images_seen, created_at";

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

/// 追加一条提问，带上它附的图片（三期 R5-A/A3）。`images` 是 [`images_json`] 的产物
/// （空串 = 没有图片）；`images_seen` 记模型有没有看到这些图片（见 [`ChatMessageRecord::images_seen`]）。
pub fn append_user_message(
    conn: &Connection,
    session_id: i64,
    content: &str,
    images: &str,
    images_seen: bool,
) -> Result<ChatMessageRecord, String> {
    insert_message(
        conn,
        session_id,
        NewMessage {
            role: "user",
            content,
            reasoning: "",
            tool_calls: "",
            backend: None,
            model: None,
            images,
            images_seen,
        },
    )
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
/// 没有图片；要带图片的提问走 [`append_user_message`]。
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
    insert_message(
        conn,
        session_id,
        NewMessage {
            role,
            content,
            reasoning,
            tool_calls,
            backend,
            model,
            images: "",
            images_seen: true,
        },
    )
}

/// 一条待入库的消息（列与表一一对应）。
struct NewMessage<'a> {
    role: &'a str,
    content: &'a str,
    reasoning: &'a str,
    tool_calls: &'a str,
    backend: Option<&'a str>,
    model: Option<&'a str>,
    images: &'a str,
    images_seen: bool,
}

fn insert_message(
    conn: &Connection,
    session_id: i64,
    message: NewMessage<'_>,
) -> Result<ChatMessageRecord, String> {
    conn.execute(
        "INSERT INTO chat_messages(paper_id, session_id, role, content, reasoning, tool_calls,
                                    backend, model, images, images_seen)
         SELECT s.paper_id, s.id, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
         FROM chat_sessions s WHERE s.id = ?1",
        rusqlite::params![
            session_id,
            message.role,
            message.content,
            message.reasoning,
            message.tool_calls,
            message.backend,
            message.model,
            message.images,
            message.images_seen,
        ],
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
        &format!(
            "SELECT {MESSAGE_COLUMNS}
             FROM chat_messages WHERE session_id = ?1 ORDER BY id DESC LIMIT 1"
        ),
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
                permission, created_at, updated_at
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
        permission: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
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
        images: row.get(9)?,
        images_seen: row.get::<_, i64>(10)? != 0,
        created_at: row.get(11)?,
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
        // 二期 E8 的入口不带图片：images 是空串，images_seen 恒为 true。
        assert!(
            messages
                .iter()
                .all(|m| m.images.is_empty() && m.images_seen)
        );
    }

    /// 最小的合法 PNG（1×1 透明像素）。
    const TINY_PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

    /// 三期 R5-A/A3：提问可以带图片入库再读回（顺序、格式、base64 原样）；images_seen 记
    /// 模型有没有看到它们。
    #[test]
    fn user_messages_carry_images_and_whether_the_model_saw_them() {
        let (conn, _dir) = setup();
        let session = create_session(&conn, "workspace", None, "s", None, None).expect("create");
        let images = vec![
            ChatImage {
                mime_type: "image/png".into(),
                data: TINY_PNG.into(),
            },
            ChatImage {
                mime_type: "image/jpeg".into(),
                data: "/9j/4AAQSkZJRgABAQAAAQABAAD".into(),
            },
        ];
        let saved = append_user_message(
            &conn,
            session.id,
            "这张图说明了什么",
            &images_json(&images),
            true,
        )
        .expect("user with images");
        assert_eq!(saved.images, images_json(&images));
        assert!(saved.images_seen);
        // 不带图的提问、助手消息：images 是空串。
        append_user_message(&conn, session.id, "只有文字", "", true).expect("plain user");
        append_message(&conn, session.id, "assistant", "答", "").expect("assistant");
        // 模型没看到的图片：images_seen = false（图片照常存着，界面要显示）。
        let unseen = append_user_message(
            &conn,
            session.id,
            "IMGFAIL 这张图",
            &images_json(&images[..1]),
            false,
        )
        .expect("unseen images");

        let messages = list_messages(&conn, session.id).expect("list");
        assert_eq!(messages.len(), 4);
        assert_eq!(images_of(&messages[0].images), images);
        assert!(messages[0].images_seen);
        assert!(messages[1].images.is_empty());
        assert!(messages[2].images.is_empty() && messages[2].images_seen);
        assert_eq!(images_of(&messages[3].images), images[..1]);
        assert!(!messages[3].images_seen);
        assert_eq!(messages[3].id, unseen.id);
    }

    /// 存库的 images 列遇到空串、坏 JSON、形状不对，一律当成没有图片。
    #[test]
    fn images_of_tolerates_old_or_broken_rows() {
        assert!(images_of("").is_empty());
        assert!(images_of("not json").is_empty());
        assert!(images_of("{\"a\":1}").is_empty());
        assert_eq!(images_json(&[]), "");
        // Debug 不带 base64 正文。
        let image = ChatImage {
            mime_type: "image/png".into(),
            data: TINY_PNG.into(),
        };
        assert!(!format!("{image:?}").contains(TINY_PNG));
        assert!(format!("{image:?}").contains("image/png"));
    }

    /// 发之前的校验：张数、格式、base64 合法性、空图、单张大小。文案直接给读者看。
    #[test]
    fn image_validation_counts_format_and_size() {
        let image = |mime: &str, data: &str| ChatImage {
            mime_type: mime.into(),
            data: data.into(),
        };
        assert_eq!(validate_images(&[]), Ok(()));
        assert_eq!(validate_images(&[image("image/png", TINY_PNG)]), Ok(()));
        let four = vec![image("image/png", TINY_PNG); 4];
        assert_eq!(validate_images(&four), Ok(()));
        let five = vec![image("image/png", TINY_PNG); 5];
        assert_eq!(
            validate_images(&five),
            Err("一次最多发 4 张图片（这次 5 张）。".to_string())
        );
        assert_eq!(
            validate_images(&[image("image/heic", TINY_PNG)]),
            Err(
                "第 1 张图片的格式不支持（image/heic）。支持 PNG / JPEG / WebP / GIF。".to_string()
            )
        );
        assert_eq!(
            validate_images(&[
                image("image/png", TINY_PNG),
                image("image/png", "不是 base64")
            ]),
            Err("第 2 张图片的数据不是合法的 base64。".to_string())
        );
        assert_eq!(
            validate_images(&[image("image/png", "")]),
            Err("第 1 张图片是空的。".to_string())
        );
        let big = base64::prelude::BASE64_STANDARD.encode(vec![0u8; MAX_IMAGE_BYTES + 1]);
        assert_eq!(
            validate_images(&[image("image/png", &big)]),
            Err("第 1 张图片太大（3 MB），最多 3 MB。".to_string())
        );
        let fits = base64::prelude::BASE64_STANDARD.encode(vec![0u8; MAX_IMAGE_BYTES]);
        assert_eq!(validate_images(&[image("image/png", &fits)]), Ok(()));
    }

    /// 读拖进来的图片文件：按文件头认格式（扩展名不算数）；不是图片、不存在、太大都报人话。
    #[test]
    fn reading_an_image_file_sniffs_the_format_from_its_bytes() {
        assert_eq!(
            sniff_image_mime(b"\x89PNG\r\n\x1a\nxxxx"),
            Some("image/png")
        );
        assert_eq!(
            sniff_image_mime(b"\xff\xd8\xff\xe0xxxx"),
            Some("image/jpeg")
        );
        assert_eq!(sniff_image_mime(b"GIF89axxxx"), Some("image/gif"));
        assert_eq!(
            sniff_image_mime(b"RIFF\x04\x00\x00\x00WEBPVP8 "),
            Some("image/webp")
        );
        // RIFF 但不是 WEBP、认不出的、太短的。
        assert_eq!(sniff_image_mime(b"RIFF\x04\x00\x00\x00WAVEfmt "), None);
        assert_eq!(
            sniff_image_mime(b"\x00\x00\x00\x18ftypheic"),
            None,
            "HEIC 暂不支持"
        );
        assert_eq!(sniff_image_mime(b"RIFF"), None);
        assert_eq!(sniff_image_mime(b""), None);

        let dir = tempfile::tempdir().expect("tempdir");
        // 扩展名叫 .txt、内容是 PNG：认成 PNG（拖进来的截图常没有像样的扩展名）。
        let png = dir.path().join("截图.txt");
        std::fs::write(
            &png,
            base64::prelude::BASE64_STANDARD
                .decode(TINY_PNG)
                .expect("decode"),
        )
        .expect("write");
        let image = read_image_file(png.to_str().expect("utf8 path")).expect("read");
        assert_eq!(image.mime_type, "image/png");
        assert_eq!(image.data, TINY_PNG);
        // 不是图片。
        let text = dir.path().join("note.png");
        std::fs::write(&text, "just text").expect("write");
        assert_eq!(
            read_image_file(text.to_str().expect("utf8 path")),
            Err("暂不支持这种图片格式（支持 PNG / JPEG / WebP / GIF）。".to_string())
        );
        // 不存在；是目录。
        assert_eq!(
            read_image_file(dir.path().join("missing.png").to_str().expect("utf8 path")),
            Err("读不到这个文件（可能已经被移走或删除）。".to_string())
        );
        assert!(read_image_file(dir.path().to_str().expect("utf8 path")).is_err());
    }

    /// 三期 R5-A/A4：会话的权限档。没单独选过（NULL）的跟设置里的默认档（没存 = ask）；
    /// 单独选过的记住自己那一档，设置再改也不跟；换档不动 updated_at（不打乱列表次序）；
    /// 回到 NULL 又开始跟默认档；不存在的会话报错；查不到的会话按默认档。
    #[test]
    fn session_permission_follows_the_default_until_set_explicitly() {
        let (conn, _dir) = setup();
        let first = create_session(&conn, "workspace", None, "一", None, None).expect("会话 1");
        let second = create_session(&conn, "workspace", None, "二", None, None).expect("会话 2");
        assert_eq!(first.permission, None, "新会话没有单独选过档");

        // 都没选过：跟默认档（设置里没存 = 请求批准）；没有会话 id 也一样。
        assert_eq!(
            effective_permission(&conn, Some(first.id)),
            PermissionLevel::Ask
        );
        assert_eq!(effective_permission(&conn, None), PermissionLevel::Ask);
        assert_eq!(
            effective_permission(&conn, Some(9999)),
            PermissionLevel::Ask
        );

        // 设置里改成「接受编辑」：没选过的跟着变。
        crate::settings::set_setting(&conn, PERMISSION_SETTING_KEY, "accept_edits")
            .expect("setting");
        assert_eq!(
            effective_permission(&conn, Some(first.id)),
            PermissionLevel::AcceptEdits
        );

        // 会话二单独选了「完全访问」：记住自己那一档，设置再改也不跟。
        set_session_permission(&conn, second.id, Some(PermissionLevel::FullAccess)).expect("set");
        assert_eq!(
            get_session(&conn, second.id)
                .expect("会话 2")
                .permission
                .as_deref(),
            Some("full_access")
        );
        crate::settings::set_setting(&conn, PERMISSION_SETTING_KEY, "ask").expect("setting");
        assert_eq!(
            effective_permission(&conn, Some(first.id)),
            PermissionLevel::Ask
        );
        assert_eq!(
            effective_permission(&conn, Some(second.id)),
            PermissionLevel::FullAccess
        );

        // 换档不动 updated_at：会话列表还是「最近用过的在前」的次序。
        set_session_permission(&conn, second.id, Some(PermissionLevel::ApproveForMe)).expect("set");
        assert_eq!(
            get_session(&conn, second.id).expect("会话 2").updated_at,
            second.updated_at
        );
        assert_eq!(
            list_sessions(&conn, None).expect("list")[0].id,
            second.id,
            "换档不该把会话顶到最前"
        );

        // 回到跟默认档。
        set_session_permission(&conn, second.id, None).expect("clear");
        assert_eq!(
            get_session(&conn, second.id).expect("会话 2").permission,
            None
        );
        assert_eq!(
            effective_permission(&conn, Some(second.id)),
            PermissionLevel::Ask
        );

        // 设置里存了认不出的值：按 ask。
        crate::settings::set_setting(&conn, PERMISSION_SETTING_KEY, "yolo").expect("setting");
        assert_eq!(default_permission(&conn), PermissionLevel::Ask);
        // 不存在的会话：报错，不悄悄成功。
        assert!(set_session_permission(&conn, 9999, Some(PermissionLevel::Ask)).is_err());

        // 四档的名字与存法一一对应。
        assert_eq!(
            PERMISSION_LEVELS
                .iter()
                .map(|level| (level.as_str(), level.label()))
                .collect::<Vec<_>>(),
            [
                ("ask", "请求批准"),
                ("accept_edits", "接受编辑"),
                ("approve_for_me", "替我批准"),
                ("full_access", "完全访问")
            ]
        );
        assert_eq!(PermissionLevel::parse("nope"), None);
        // 前端传来的参数：不给 / 空串 = 跟默认档；四档之外报人话。
        assert_eq!(permission_arg(None), Ok(None));
        assert_eq!(permission_arg(Some("  ")), Ok(None));
        assert_eq!(
            permission_arg(Some("accept_edits")),
            Ok(Some(PermissionLevel::AcceptEdits))
        );
        assert!(
            permission_arg(Some("yolo"))
                .unwrap_err()
                .contains("未知的权限档：yolo")
        );
        assert!(!PermissionLevel::AcceptEdits.approves_automatically());
        assert!(PermissionLevel::ApproveForMe.approves_automatically());
    }
}
