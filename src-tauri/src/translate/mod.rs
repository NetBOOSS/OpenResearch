//! 整篇翻译引擎（T6.4）：分段切分、逐段翻译入缓存、失败段可单独重译。
//!
//! 缓存按内容指纹对齐（P3R4-C/C1）：一行 = `(paper_id, segment_index)`，段号只是
//! 显示与寻址（对照视图的行号、进度事件的落点），不再是缓存身份——段落顺序变化、
//! 增删段之后，原文没变的段落照样命中旧译文，只有内容真的变了的段才重译。
//! 指纹是段落规范化文本（空白串压成一个空格、去首尾）的 SHA-256：
//! 拼行/分段侧的微小空白差异（词间补不补空格）不再误伤缓存。旧库里按段号存的行
//! `source_hash` 是未规范化的原文哈希，配对时指纹一律由 `source_text` 现算
//! （查询侧回填，幂等、无需迁移）；行落库时 `source_hash` 顺手写成新指纹。
//! 同时在飞的请求数受并发度约束（默认 2，可在设置里调），
//! 每完成一段就回调一次 [`translate_all`] 的 `on_done`，调用方据此写库、报进度。
//! 译文可疑（顺着往下写、整段没翻译）的段会开着思考重来一次，见 [`looks_untranslated_or_runaway`]。

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use rusqlite::Connection;
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::llm::context::PaperContext;
use crate::llm::segment::{starts_mid_sentence, Segment};
use crate::llm::{self, ChatMessage, ChatOptions, Endpoint, LlmError, prompts};

/// 整篇翻译的默认并发段数。本地引擎吞吐有限，太高只会互相拖慢。
pub const DEFAULT_CONCURRENCY: usize = 2;
/// 设置表里的并发度键。
pub const SETTING_CONCURRENCY: &str = "translation_concurrency";

/// 每篇文献这一轮整篇翻译的「取消」开关（v0.4.6/#8）。
///
/// 命令开始时登记一枚，[`cancel_translate_paper`](crate::commands::cancel_translate_paper)
/// 拨它；翻译循环在派下一段之前看一眼，取消后掐掉在飞的请求并正常返回（已译完的段
/// 逐段落库，所以保留）。取消是读者主动收手，不算失败：命令返回这一轮的段落缓存。
#[derive(Debug, Default)]
pub struct TranslationCancels {
    running: Mutex<HashMap<i64, Arc<AtomicBool>>>,
}

impl TranslationCancels {
    /// 登记一轮翻译，发它的取消开关。
    pub fn begin(&self, paper_id: i64) -> Arc<AtomicBool> {
        let token = Arc::new(AtomicBool::new(false));
        self.running
            .lock()
            .expect("translate cancels lock")
            .insert(paper_id, Arc::clone(&token));
        token
    }

    /// 请求取消这一篇正在跑的那一轮；没有在跑就返回 false。
    pub fn cancel(&self, paper_id: i64) -> bool {
        match self.running.lock().expect("translate cancels lock").get(&paper_id) {
            Some(token) => {
                token.store(true, Ordering::SeqCst);
                true
            }
            None => false,
        }
    }

    /// 这一轮收尾：只摘掉自己那枚（期间可能已经换了新的一轮）。
    pub fn finish(&self, paper_id: i64, token: &Arc<AtomicBool>) {
        let mut running = self.running.lock().expect("translate cancels lock");
        if running
            .get(&paper_id)
            .is_some_and(|current| Arc::ptr_eq(current, token))
        {
            running.remove(&paper_id);
        }
    }
}

/// 一段的缓存状态（与前端展示对应）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationSegment {
    pub paper_id: i64,
    pub segment_index: i64,
    pub source_text: String,
    pub translated_text: String,
    /// pending / running / done / failed
    pub status: String,
    pub model: String,
    pub updated_at: String,
}

fn sha256_hex(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
}

/// 段落规范化文本：所有空白串（空格、换行、制表符）压成一个空格，去首尾空白。
/// 指纹的稳定性靠它——行拼接侧「词间补不补空格」这类微小差异不再改变段落身份；
/// 真正改了内容的段落（增删字符、上下标挪位）规范化之后照旧对不上，照旧重译。
pub fn normalize_source(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 段落的内容指纹：规范化文本的 SHA-256（缓存身份，与段号无关）。
pub fn source_fingerprint(text: &str) -> String {
    sha256_hex(&normalize_source(text))
}

/// 读出某文献的全部段落缓存（按段序升序；还没有任何缓存时为空）。
pub fn list_segments(conn: &Connection, paper_id: i64) -> Result<Vec<TranslationSegment>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT paper_id, segment_index, source_text, translated_text, status, model, updated_at
             FROM translations WHERE paper_id = ?1 ORDER BY segment_index",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([paper_id], row_to_segment)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// 一行旧缓存（按内容配对时在内存里搬动；source_text 只用来现算指纹）。
struct CachedRow {
    translated_text: String,
    status: String,
    model: String,
    created_at: String,
    updated_at: String,
}

/// 队列里取一条可复用的行：只有带着译文的完成段才算数，其余（pending/running/failed、
/// 空译文）用不上就丢弃——它们本来也要重译。
fn take_reusable(queue: &mut VecDeque<CachedRow>) -> Option<CachedRow> {
    while let Some(row) = queue.pop_front() {
        if row.status == "done" && !row.translated_text.is_empty() {
            return Some(row);
        }
    }
    None
}

/// 把切分结果与缓存按内容指纹对齐（P3R4-C/C1）：
/// - 段落原文（规范化后）在旧缓存里出现过、带着译文 → 保留译文，搬到新段号（不重译）；
/// - 对不上的段（内容变了、新增的段、上次失败/没译的段）→ 插入 pending；
/// - 旧缓存里新全文里不再出现的内容 → 删除。
///
/// 段落顺序变化、增删段只影响段号（显示用），不影响命中；改一段只重译那一段。
/// 指纹由 `source_text` 现算，不信任库里存的 `source_hash`（旧库是未规范化原文的哈希），
/// 所以旧库按段号存的缓存不用迁移就能对上；重写落库时把新指纹写回去，跑过一遍即回填。
/// 返回需要翻译的段序。
pub fn sync_segments(
    conn: &Connection,
    paper_id: i64,
    segments: &[Segment],
) -> Result<Vec<usize>, String> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("开启事务失败：{e}"))?;

    let (mut by_fingerprint, _) = cache_queues(&tx, paper_id)?;

    // 新段落列表的每一行：指纹、原文，和配上的旧译文（没有就待译）。
    let mut pending = Vec::new();
    let mut rows = Vec::with_capacity(segments.len());
    for segment in segments {
        let hash = source_fingerprint(&segment.text);
        let cached = by_fingerprint.get_mut(&hash).and_then(take_reusable);
        if cached.is_none() {
            pending.push(segment.index);
        }
        rows.push((segment.index, hash, &segment.text, cached));
    }

    // 整表重写：行跟着新的段落列表走（段号是显示与寻址，不是缓存身份）。
    tx.execute("DELETE FROM translations WHERE paper_id = ?1", [paper_id])
        .map_err(|e| format!("同步段落失败：{e}"))?;
    for (index, hash, text, cached) in rows.iter() {
        match cached {
            Some(old) => {
                tx.execute(
                    "INSERT INTO translations(paper_id, segment_index, source_hash, source_text,
                                              translated_text, status, model, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, 'done', ?6, ?7, ?8)",
                    rusqlite::params![
                        paper_id,
                        *index as i64,
                        hash,
                        text,
                        old.translated_text,
                        old.model,
                        old.created_at,
                        old.updated_at
                    ],
                )
                .map_err(|e| format!("同步段落失败：{e}"))?;
            }
            None => {
                tx.execute(
                    "INSERT INTO translations(paper_id, segment_index, source_hash, source_text, status)
                     VALUES (?1, ?2, ?3, ?4, 'pending')",
                    rusqlite::params![paper_id, *index as i64, hash, text],
                )
                .map_err(|e| format!("同步段落失败：{e}"))?;
            }
        }
    }
    tx.commit().map_err(|e| format!("同步段落失败：{e}"))?;
    Ok(pending)
}

/// 旧缓存按指纹排队：同文段落（重复的短段）各占一队，逐个配对，译文只用一次。
/// 第二个返回值是其中用不上的行数（pending/running/failed、空译文）：它们占着队列的位置，
/// [`take_reusable`] 取到时会丢掉，本来也要重译。
fn cache_queues(
    conn: &Connection,
    paper_id: i64,
) -> Result<(HashMap<String, VecDeque<CachedRow>>, usize), String> {
    let mut by_fingerprint: HashMap<String, VecDeque<CachedRow>> = HashMap::new();
    let mut stmt = conn
        .prepare(
            "SELECT source_text, translated_text, status, model, created_at, updated_at
             FROM translations WHERE paper_id = ?1",
        )
        .map_err(|e| format!("读取段落缓存失败：{e}"))?;
    let rows = stmt
        .query_map([paper_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                CachedRow {
                    translated_text: row.get(1)?,
                    status: row.get(2)?,
                    model: row.get(3)?,
                    created_at: row.get(4)?,
                    updated_at: row.get(5)?,
                },
            ))
        })
        .map_err(|e| format!("读取段落缓存失败：{e}"))?;
    let mut unusable = 0;
    for row in rows {
        let (source_text, cached) = row.map_err(|e| format!("读取段落缓存失败：{e}"))?;
        if cached.status != "done" || cached.translated_text.is_empty() {
            unusable += 1;
        }
        by_fingerprint
            .entry(source_fingerprint(&source_text))
            .or_default()
            .push_back(cached);
    }
    Ok((by_fingerprint, unusable))
}

/// 对账的读数（P5B2/C1）：按现在的切分把全文切一遍、与缓存配过一遍之后的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResyncPlan {
    /// 缓存里的段数。
    pub cached: usize,
    /// 其中用不上的行数（待译、失败、空译文）。
    pub unfinished: usize,
    /// 按现在的切分配对之后还要译的段数。
    pub pending: usize,
}

impl ResyncPlan {
    /// 界面自己不会接着译、其实还差几段：缓存全译完了（没有待译或失败的段能让翻译按钮亮起来），
    /// 按现在的切法却有段对不上。
    pub fn needs_resync(self) -> bool {
        self.cached > 0 && self.unfinished == 0 && self.pending > 0
    }
}

/// 只读对账（不写库）：[`sync_segments`] 会怎么配对、会留下几段待译。
pub fn resync_plan(
    conn: &Connection,
    paper_id: i64,
    segments: &[Segment],
) -> Result<ResyncPlan, String> {
    let (mut by_fingerprint, unfinished) = cache_queues(conn, paper_id)?;
    let cached: usize = by_fingerprint.values().map(VecDeque::len).sum();
    let pending = segments
        .iter()
        .filter(|segment| {
            by_fingerprint
                .get_mut(&source_fingerprint(&segment.text))
                .and_then(take_reusable)
                .is_none()
        })
        .count();
    Ok(ResyncPlan {
        cached,
        unfinished,
        pending,
    })
}

/// 标记一段为 running（重开时把上次中断的 running 段复位由 [`reset_running`] 处理）。
pub fn set_status(
    conn: &Connection,
    paper_id: i64,
    segment_index: i64,
    status: &str,
) -> Result<(), String> {
    conn.execute(
        "UPDATE translations SET status = ?3, updated_at = datetime('now')
         WHERE paper_id = ?1 AND segment_index = ?2",
        rusqlite::params![paper_id, segment_index, status],
    )
    .map_err(|e| format!("更新段落状态失败：{e}"))?;
    Ok(())
}

/// 保存一段译文。
pub fn save_translation(
    conn: &Connection,
    paper_id: i64,
    segment_index: i64,
    translated: &str,
    model: &str,
) -> Result<(), String> {
    if translated.trim().is_empty() {
        return Err(String::from("译文为空，不能标记为成功。"));
    }
    conn.execute(
        "UPDATE translations
         SET translated_text = ?3, status = 'done', model = ?4, updated_at = datetime('now')
         WHERE paper_id = ?1 AND segment_index = ?2",
        rusqlite::params![paper_id, segment_index, translated, model],
    )
    .map_err(|e| format!("保存译文失败：{e}"))?;
    Ok(())
}

/// 进程上次中断可能留下 running 段：使用前复位为 pending。
pub fn reset_running(conn: &Connection, paper_id: i64) -> Result<usize, String> {
    conn.execute(
        "UPDATE translations SET status = 'pending' WHERE paper_id = ?1 AND status = 'running'",
        [paper_id],
    )
    .map_err(|e| format!("复位中断段落失败：{e}"))
}

/// 把这篇文献的所有旧译文作废：重翻时后端不再按原文指纹复用它们。
/// 段落原文先由 [`sync_segments`] 按当前全文重写；这里只负责把旧结果放回待译状态。
pub fn invalidate_translations(conn: &Connection, paper_id: i64) -> Result<usize, String> {
    conn.execute(
        "UPDATE translations
         SET translated_text = '', status = 'pending', model = '', updated_at = datetime('now')
         WHERE paper_id = ?1",
        [paper_id],
    )
    .map_err(|e| format!("作废旧译文失败：{e}"))
}

/// 一段翻译任务（prompt 在派发前就绪，任务里只做网络请求）。
#[derive(Debug, Clone)]
pub struct TranslateJob {
    pub index: usize,
    pub prompt: String,
    /// 这一段的原文：译文是否可疑要拿它对照。
    pub source: String,
}

/// 为每段构建 user prompt（含段号与一段「上文说明」，帮助术语衔接）。
///
/// 上文说明有三种（P5B2/C1）：第一段；从句子中间起头的半句（接不上段的那种）——这时不带上段
/// 结尾，只说明它是接续：带上结尾，模型会把结尾连着译一遍，续排的段就把上一段的内容又输出一次；
/// 其余带上段结尾 60 个字符，注明不必翻译。
pub fn build_job(segments: &[Segment], index: usize) -> TranslateJob {
    build_job_with_note(segments, index, JobNote::Context)
}

/// 这一段的 prompt 里上文说明写什么。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JobNote {
    /// 按常规：第一段 / 接续半句 / 带上段结尾。
    Context,
    /// 收尾复查重译：上一版译文把上一段的内容又译了一遍，提醒别重复。
    Repair,
}

fn build_job_with_note(segments: &[Segment], index: usize, note: JobNote) -> TranslateJob {
    let segment = &segments[index];
    let prev_note = match note {
        JobNote::Repair => {
            "（注意：本段上一版译文把上一段的内容又译了一遍。只译本段自己的文字，不要重复上一段已经译出的内容，也不要补译上一段的结尾。）"
        }
        JobNote::Context if starts_mid_sentence(&segment.text) => {
            "（本段从上一段的句子中间接续：只译本段自己的文字。上一段已经译过，不要补译它的结尾，也不要重复它的内容。）"
        }
        JobNote::Context if index == 0 => "（这是第一段）",
        JobNote::Context => {
            let tail: String = segments[index - 1]
                .text
                .chars()
                .rev()
                .take(60)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect();
            return prompt_of(segments, index, &format!("（上段结尾，仅供衔接参考，不必翻译：…{tail}）"));
        }
    };
    prompt_of(segments, index, prev_note)
}

fn prompt_of(segments: &[Segment], index: usize, prev_note: &str) -> TranslateJob {
    let segment = &segments[index];
    let prompt = prompts::fill(
        prompts::translation().user("paragraph").unwrap_or_default(),
        &[
            ("index", &(index + 1).to_string()),
            ("total", &segments.len().to_string()),
            ("prev_note", prev_note),
            ("source", segment.text.as_str()),
        ],
    );
    TranslateJob {
        index,
        prompt,
        source: segment.text.clone(),
    }
}

/// 收尾复查用的重译任务（见 [`leaks_previous`]）。
pub fn build_repair_job(segments: &[Segment], index: usize) -> TranslateJob {
    build_job_with_note(segments, index, JobNote::Repair)
}

/// 一段完成（或失败）的事件。
#[derive(Debug, Clone)]
pub struct SegmentOutcome {
    pub index: usize,
    pub translated: Result<String, LlmError>,
}

/// 整篇翻译过程中的一个事件（同步回调，按发生顺序）。
#[derive(Debug, Clone)]
pub enum SegmentEvent {
    /// 这一段刚派发出去，开始翻译。界面据此区分「正在译」和「排队中」。
    Started(usize),
    /// 这一段完成（或失败）。
    Done(SegmentOutcome),
}

/// 翻译全部待译段：最多 `concurrency` 段同时请求，每段完成就同步调用 `on_done`。
///
/// 只关心结果时用这个；要知道哪些段正在跑，用 [`translate_all_with_events`]。
pub async fn translate_all<F>(
    endpoint: &Endpoint,
    jobs: Vec<TranslateJob>,
    concurrency: usize,
    disable_thinking: bool,
    mut on_done: F,
) -> Result<(), LlmError>
where
    F: FnMut(SegmentOutcome),
{
    translate_all_with_events(endpoint, jobs, concurrency, disable_thinking, |event| {
        if let SegmentEvent::Done(outcome) = event {
            on_done(outcome);
        }
    })
    .await
}

/// 同 [`translate_all`]，但每段派发出去时也回调一次（[`SegmentEvent::Started`]）。
///
/// 单段失败不中断整体：失败段标记出来可以单独重译。回调里不要 `await`。
/// `disable_thinking`：让思考模型直接给译文（见 [`crate::llm::ChatOptions`]）。
pub async fn translate_all_with_events<F>(
    endpoint: &Endpoint,
    jobs: Vec<TranslateJob>,
    concurrency: usize,
    disable_thinking: bool,
    on_event: F,
) -> Result<(), LlmError>
where
    F: FnMut(SegmentEvent),
{
    translate_all_with_events_cancellable(
        endpoint,
        jobs,
        concurrency,
        disable_thinking,
        Arc::new(AtomicBool::new(false)),
        on_event,
    )
    .await
}

/// 同 [`translate_all_with_events`]，但中途可以取消（v0.4.6/#8 的「翻译中 · 取消」）。
///
/// 每次派下一段之前看一眼 `cancelled`；拨了就掐掉在飞的任务并返回 `Ok(())`。已经完成的段
/// 照常回调过、落过库，所以取消之后它们留在缓存里（「保留已译页」）。
pub async fn translate_all_with_events_cancellable<F>(
    endpoint: &Endpoint,
    jobs: Vec<TranslateJob>,
    concurrency: usize,
    disable_thinking: bool,
    cancelled: Arc<AtomicBool>,
    mut on_event: F,
) -> Result<(), LlmError>
where
    F: FnMut(SegmentEvent),
{
    let concurrency = concurrency.max(1);
    let total = jobs.len();
    if total == 0 {
        return Ok(());
    }
    let endpoint = endpoint.clone();
    let system = prompts::translation().system.clone();

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut next = 0usize;
    let mut in_flight = 0usize;
    let mut finished = 0usize;
    let mut tasks: Vec<tokio::task::JoinHandle<()>> = Vec::new();
    let cancelled_now = || cancelled.load(Ordering::SeqCst);
    while finished < total {
        while in_flight < concurrency && next < total && !cancelled_now() {
            let job = jobs[next].clone();
            let tx = tx.clone();
            let endpoint = endpoint.clone();
            let system = system.clone();
            in_flight += 1;
            next += 1;
            on_event(SegmentEvent::Started(job.index));
            tasks.push(tokio::spawn(async move {
                let translated = translate_text(
                    &endpoint,
                    &system,
                    &job.prompt,
                    &job.source,
                    disable_thinking,
                )
                .await;
                let _ = tx.send(SegmentOutcome {
                    index: job.index,
                    translated,
                });
            }));
        }
        if cancelled_now() {
            for task in tasks {
                task.abort();
            }
            return Ok(());
        }
        // 等下一段的结果时每 100ms 看一眼取消：在飞的请求可能要跑几十秒，读者点「取消」
        // 不能等到它自己回来。取消后掐掉在飞的任务、正常返回（已译的段留在缓存里）。
        match tokio::time::timeout(std::time::Duration::from_millis(100), rx.recv()).await {
            Ok(Some(outcome)) => {
                in_flight -= 1;
                finished += 1;
                tasks.retain(|task| !task.is_finished());
                on_event(SegmentEvent::Done(outcome));
            }
            Ok(None) => break,
            Err(_) => {
                if cancelled_now() {
                    for task in tasks {
                        task.abort();
                    }
                    return Ok(());
                }
            }
        }
    }
    Ok(())
}

/// 翻译请求的参数：低温度求稳。`disable_thinking` 为真时让模型直接给译文、不先思考——
/// 翻译一段用不着长篇推理：思考模型会先想再写，每段都要多等一轮，整篇几百段就攒成了分钟。
fn options(disable_thinking: bool) -> ChatOptions {
    ChatOptions {
        // 译文长度不可预估（关不掉思考的模型还会先思考）：不设 token 上限，靠读超时兜底。
        max_tokens: None,
        temperature: Some(0.1),
        disable_thinking,
        read_timeout: None,
        timeout: std::time::Duration::from_secs(300),
    }
}

/// 译文要不要重来一次。
///
/// 关掉思考直译时，模型偶尔出两种错（都是真实冒烟里见过的）：
/// - **顺着往下写**：译完一行标题，接着编出一段根本不属于这篇论文的英文正文；
/// - **整段没翻译**：把一条参考文献原样吐回来。
///
/// 两种都好认：前者是连续一长串原文里没有的英文单词，后者是译文里一个汉字都没有、
/// 而原文是一整句英文。公式、表格数据行、半译的参考文献（题名留英文）都不算。
pub fn looks_untranslated_or_runaway(source: &str, translated: &str) -> bool {
    let source_words: HashSet<String> = latin_words(source)
        .map(|word| word.to_lowercase())
        .collect();
    let mut has_chinese = false;
    let mut runaway = false;
    // 当前这一串连续英文单词；遇到非 ASCII 字符（汉字、中文标点）就断开。
    let mut run: Vec<String> = Vec::new();
    let mut word = String::new();
    for c in translated.chars() {
        if c.is_ascii_alphabetic() {
            word.push(c);
            continue;
        }
        if !word.is_empty() {
            run.push(std::mem::take(&mut word));
        }
        if c.is_ascii() {
            continue; // 空格、标点、数字：不隔断这一串。
        }
        has_chinese |= is_han(c);
        runaway |= is_runaway(&run, &source_words);
        run.clear();
    }
    runaway |= is_runaway(&run, &source_words);
    runaway || (!has_chinese && source_words.len() >= 8)
}

fn is_han(c: char) -> bool {
    ('\u{4e00}'..='\u{9fff}').contains(&c)
}

/// 一串连续英文单词（≥ 10 个）里，原文中找不到的过半：模型在自己写正文。
fn is_runaway(run: &[String], source_words: &HashSet<String>) -> bool {
    run.len() >= 10
        && run
            .iter()
            .filter(|word| !source_words.contains(&word.to_lowercase()))
            .count()
            * 2
            > run.len()
}

/// 英文单词（只认 ASCII 字母；带连字符的词拆成两个）。
fn latin_words(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| !c.is_ascii_alphabetic())
        .filter(|word| !word.is_empty())
}

/// 一段的译文：先按给定方式直译；结果可疑、而且换得了方式时，开着思考重来一次。
///
/// 重来这一下值得花：思考模式下模型先想清楚「这只是一行标题 / 这是一条参考文献」，
/// 实测两种错都能改对。重来之后仍然可疑，就留短的那个——错的内容少一些。
async fn translate_text(
    endpoint: &Endpoint,
    system: &str,
    prompt: &str,
    source: &str,
    disable_thinking: bool,
) -> Result<String, LlmError> {
    let messages = [ChatMessage::system(system), ChatMessage::user(prompt)];
    let first = llm::chat_once(endpoint, &messages, &options(disable_thinking))
        .await?
        .content;
    if !disable_thinking || !looks_untranslated_or_runaway(source, &first) {
        return Ok(first);
    }
    let second = llm::chat_once(endpoint, &messages, &options(false))
        .await?
        .content;
    let still_wrong = looks_untranslated_or_runaway(source, &second);
    Ok(
        if still_wrong && second.chars().count() > first.chars().count() {
            first
        } else {
            second
        },
    )
}

/// 翻译一段已备好的任务（整篇里的重译、收尾复查用）：同步等待结果。
pub async fn translate_job(
    endpoint: &Endpoint,
    job: &TranslateJob,
    disable_thinking: bool,
) -> Result<String, LlmError> {
    translate_text(
        endpoint,
        &prompts::translation().system,
        &job.prompt,
        &job.source,
        disable_thinking,
    )
    .await
}

/// 翻译单段（重译用）：同步等待结果。
pub async fn translate_one(
    endpoint: &Endpoint,
    segments: &[Segment],
    index: usize,
    disable_thinking: bool,
) -> Result<String, LlmError> {
    let job = build_job(segments, index);
    translate_job(endpoint, &job, disable_thinking).await
}

/// 收尾复查的判定（P5B2/C1）：下一段的译文开头，是不是把上一段的译文整段又译了一遍。
///
/// 接不上段的半句（被表格、图表题隔开）各自送译时，续排的那段偶尔会把上段结尾连着译出来：
/// 上一段「基于图的 RAG：若干基于图的方」，下一段「基于图的 RAG：若干基于图的方法通过……」。
/// 只认这种最整齐的重复：上一段译文去掉空白、标点之后不少于 6 个字，并且整段是下一段译文
/// （同样规范化）的开头。两段原文规范化后相同的（重复的短段各自成译）不算。
pub fn leaks_previous(
    previous_source: &str,
    previous: &str,
    next_source: &str,
    next: &str,
) -> bool {
    let needle = compact(previous);
    needle.chars().count() >= LEAK_MIN_CHARS
        && compact(previous_source) != compact(next_source)
        && compact(next).starts_with(&needle)
}

/// 算得上「又译了一遍」的最短长度（规范化后的字符数）：再短的（「摘要」「见表 1」）各段开头相同很常见。
const LEAK_MIN_CHARS: usize = 6;

/// 只留字母与数字（汉字算字母）：空白、标点、公式记号的差别不影响比较。
fn compact(text: &str) -> String {
    text.chars().filter(|c| c.is_alphanumeric()).collect()
}

/// 缓存里需要收尾复查重译的段：与上一段之间 [`leaks_previous`] 成立的下一段。
/// 只看带着译文的完成段；上一段没译完的不比。
pub fn leaking_segment_indexes(conn: &Connection, paper_id: i64) -> Result<Vec<usize>, String> {
    let rows = list_segments(conn, paper_id)?;
    let ready = |row: &TranslationSegment| row.status == "done" && !row.translated_text.trim().is_empty();
    Ok(rows
        .windows(2)
        .filter(|pair| pair.iter().all(ready))
        .filter(|pair| {
            leaks_previous(
                &pair[0].source_text,
                &pair[0].translated_text,
                &pair[1].source_text,
                &pair[1].translated_text,
            )
        })
        .filter_map(|pair| usize::try_from(pair[1].segment_index).ok())
        .collect())
}

fn row_to_segment(row: &rusqlite::Row<'_>) -> rusqlite::Result<TranslationSegment> {
    Ok(TranslationSegment {
        paper_id: row.get(0)?,
        segment_index: row.get(1)?,
        source_text: row.get(2)?,
        translated_text: row.get(3)?,
        status: row.get(4)?,
        model: row.get(5)?,
        updated_at: row.get(6)?,
    })
}

/// 从设置读并发度（缺省或非法时用默认值）。
pub fn concurrency_from_setting(value: Option<&str>) -> usize {
    value
        .and_then(|v| v.trim().parse::<usize>().ok())
        .filter(|n| (1..=8).contains(n))
        .unwrap_or(DEFAULT_CONCURRENCY)
}

/// 文献上下文（供报告/展示用，引擎本身不依赖它）。
pub fn paper_context_of(paper: &crate::paper::list::PaperRecord) -> PaperContext {
    PaperContext {
        title: paper.title.clone(),
        authors: paper.authors.clone(),
        year: paper.year,
        journal: paper.journal.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::mock::{MockServer, RecordedRequest, Scripted};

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

    fn segments_from(text: &str) -> Vec<Segment> {
        crate::llm::segment::split_into_segments(text)
    }

    /// 真实数据的证据读数（P3R4-C/C1，`cargo test -- --ignored` 手动跑，CI 跳过）。
    ///
    /// 从环境变量拿两份数据：`P3R4C_FULLTEXT`（整篇全文）与 `P3R4C_TRANSLATIONS`
    /// （旧库按段号存的段落缓存 JSON 数组：segment_index / source_hash / source_text /
    /// translated_text / status / model）。把旧缓存原样灌进临时库，用给定全文跑一遍
    /// [`sync_segments`]，报告：切出几段、命中几段（保留译文）、待译几段。
    /// 数据只读、库在临时目录里，不碰真实应用库。
    #[test]
    #[ignore = "需要 P3R4C_FULLTEXT / P3R4C_TRANSLATIONS 指向真实导出数据"]
    fn real_data_sync_report() {
        let fulltext_path = std::env::var("P3R4C_FULLTEXT").expect("P3R4C_FULLTEXT");
        let cache_path = std::env::var("P3R4C_TRANSLATIONS").expect("P3R4C_TRANSLATIONS");
        let fulltext = std::fs::read_to_string(&fulltext_path).expect("read fulltext");
        let cached: Vec<serde_json::Value> =
            serde_json::from_str(&std::fs::read_to_string(&cache_path).expect("read cache"))
                .expect("parse cache");

        let (conn, _dir) = setup();
        conn.execute_batch("DELETE FROM translations WHERE paper_id = 1")
            .expect("clear");
        for row in &cached {
            conn.execute(
                "INSERT INTO translations(paper_id, segment_index, source_hash, source_text, translated_text, status, model)
                 VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6)",
                rusqlite::params![
                    row["segment_index"].as_i64().expect("segment_index"),
                    row["source_hash"].as_str().expect("source_hash"),
                    row["source_text"].as_str().expect("source_text"),
                    row["translated_text"].as_str().expect("translated_text"),
                    row["status"].as_str().expect("status"),
                    row["model"].as_str().expect("model"),
                ],
            )
            .expect("seed row");
        }
        let cached_rows = list_segments(&conn, 1).expect("list");
        println!("旧缓存：{} 段（按段号存的原始行）", cached_rows.len());

        let segments = segments_from(&fulltext);
        println!("新全文切出：{} 段", segments.len());
        let pending = sync_segments(&conn, 1, &segments).expect("sync");
        let after = list_segments(&conn, 1).expect("list after");
        let done = after
            .iter()
            .filter(|segment| segment.status == "done" && !segment.translated_text.is_empty())
            .count();
        // 命中的译文必须一字不差还是旧缓存里的那一条（同指纹的旧段落里随便抽一条对得上即可）。
        let old_texts: std::collections::HashMap<&str, &str> = cached_rows
            .iter()
            .map(|row| (row.source_text.as_str(), row.translated_text.as_str()))
            .collect();
        let carried_intact = after
            .iter()
            .filter(|segment| segment.status == "done")
            .filter(|segment| {
                old_texts
                    .get(segment.source_text.as_str())
                    .is_some_and(|old| *old == segment.translated_text)
            })
            .count();
        println!(
            "同步后：命中保留 {done} 段（其中与旧缓存译文逐字一致 {carried_intact} 段）、待译 {} 段",
            pending.len()
        );
        println!("待译段号：{:?}", pending);
    }

    fn status_of(conn: &Connection, index: i64) -> (String, String) {
        conn.query_row(
            "SELECT status, translated_text FROM translations WHERE paper_id = 1 AND segment_index = ?1",
            [index],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("row")
    }

    #[test]
    fn sync_inserts_pending_and_keeps_done_segments() {
        let (conn, _dir) = setup();
        let segments = segments_from("第一段。\n\n第二段。");
        let pending = sync_segments(&conn, 1, &segments).expect("sync");
        assert_eq!(pending, vec![0, 1]);
        assert_eq!(status_of(&conn, 0).0, "pending");

        save_translation(&conn, 1, 0, "译好的第一段", "m").expect("save");
        save_translation(&conn, 1, 1, "译好的第二段", "m").expect("save");

        // 同样的全文再同步：两段都复用，不需要重译。
        let pending = sync_segments(&conn, 1, &segments).expect("sync");
        assert!(pending.is_empty(), "{pending:?}");
        assert_eq!(status_of(&conn, 0).1, "译好的第一段");

        // 改了第二段的原文：只有它变回 pending。
        let changed = segments_from("第一段。\n\n第二段（改动后）。");
        let pending = sync_segments(&conn, 1, &changed).expect("sync");
        assert_eq!(pending, vec![1]);
        assert_eq!(status_of(&conn, 0).1, "译好的第一段");
        assert_eq!(status_of(&conn, 1).0, "pending");
    }

    #[test]
    fn sync_removes_trailing_segments_when_text_shrinks() {
        let (conn, _dir) = setup();
        let long = segments_from("一。\n\n二。\n\n三。");
        sync_segments(&conn, 1, &long).expect("sync");
        assert_eq!(list_segments(&conn, 1).expect("list").len(), 3);

        let short = segments_from("一。\n\n二。");
        sync_segments(&conn, 1, &short).expect("sync");
        let stored = list_segments(&conn, 1).expect("list");
        assert_eq!(stored.len(), 2);
        assert_eq!(stored[1].source_text, "二。");
    }

    fn hash_of(conn: &Connection, index: i64) -> String {
        conn.query_row(
            "SELECT source_hash FROM translations WHERE paper_id = 1 AND segment_index = ?1",
            [index],
            |row| row.get(0),
        )
        .expect("row")
    }

    #[test]
    fn sync_keeps_translations_when_paragraph_order_changes() {
        let (conn, _dir) = setup();
        let segments = segments_from("第一段。\n\n第二段。\n\n第三段。");
        sync_segments(&conn, 1, &segments).expect("sync");
        save_translation(&conn, 1, 0, "译一", "m").expect("save");
        save_translation(&conn, 1, 1, "译二", "m").expect("save");
        save_translation(&conn, 1, 2, "译三", "m").expect("save");

        // 段落顺序变化：段号全乱，原文没变，译文跟着内容走。
        let reordered = segments_from("第三段。\n\n第一段。\n\n第二段。");
        let pending = sync_segments(&conn, 1, &reordered).expect("sync");
        assert!(pending.is_empty(), "{pending:?}");
        assert_eq!(status_of(&conn, 0).1, "译三");
        assert_eq!(status_of(&conn, 1).1, "译一");
        assert_eq!(status_of(&conn, 2).1, "译二");
    }

    #[test]
    fn sync_hits_cache_across_insert_and_delete() {
        let (conn, _dir) = setup();
        let segments = segments_from("第一段。\n\n第二段。\n\n第三段。");
        sync_segments(&conn, 1, &segments).expect("sync");
        for index in 0..3 {
            save_translation(&conn, 1, index, &format!("译{index}"), "m").expect("save");
        }

        // 中间删一段、插一段新段：没变的段照常命中，新段待译，被删的段清理掉。
        let changed = segments_from("第一段。\n\n新插的段。\n\n第三段。");
        let pending = sync_segments(&conn, 1, &changed).expect("sync");
        assert_eq!(pending, vec![1]);
        assert_eq!(status_of(&conn, 0).1, "译0");
        assert_eq!(status_of(&conn, 1), ("pending".to_string(), "".to_string()));
        assert_eq!(status_of(&conn, 2).1, "译2");
        let stored = list_segments(&conn, 1).expect("list");
        assert_eq!(stored.len(), 3);
        assert_eq!(stored[1].source_text, "新插的段。");
    }

    #[test]
    fn sync_ignores_whitespace_differences() {
        let (conn, _dir) = setup();
        // 行拼接的微小空白差异（词间多了一个空格、换行折叠）不改变段落身份。
        let segments = segments_from("折行\n相接  多了一个空格的段落。");
        assert_eq!(segments.len(), 1);
        sync_segments(&conn, 1, &segments).expect("sync");
        save_translation(&conn, 1, 0, "译文", "m").expect("save");

        let respaced = segments_from("折行 相接 多了一个空格的段落。");
        let pending = sync_segments(&conn, 1, &respaced).expect("sync");
        assert!(pending.is_empty(), "{pending:?}");
        assert_eq!(status_of(&conn, 0).1, "译文");
        // 落库的是规范化后的新指纹（幂等回填）。
        assert_eq!(
            hash_of(&conn, 0),
            source_fingerprint("折行 相接 多了一个空格的段落。")
        );
    }

    #[test]
    fn sync_matches_old_by_index_rows_by_recomputed_fingerprint() {
        let (conn, _dir) = setup();
        // 旧库按段号存缓存：source_hash 是未规范化原文的哈希，与内容指纹对不上号。
        conn.execute(
            "INSERT INTO translations(paper_id, segment_index, source_hash, source_text, translated_text, status, model)
             VALUES (1, 0, 'legacy-raw-hash', 'where N r  i denotes the set', '旧缓存译文', 'done', 'old-model')",
            [],
        )
        .expect("seed legacy");

        // 配对只看 source_text 现算的指纹：旧行不用迁移就能命中，译文与模型一并保留。
        let segments = segments_from("where N r i denotes\nthe set");
        let pending = sync_segments(&conn, 1, &segments).expect("sync");
        assert!(pending.is_empty(), "{pending:?}");
        assert_eq!(
            status_of(&conn, 0),
            ("done".to_string(), "旧缓存译文".to_string())
        );
        let stored = list_segments(&conn, 1).expect("list");
        assert_eq!(stored[0].model, "old-model");
        // 回填：行上落库的 source_hash 已换成内容指纹。
        assert_eq!(
            hash_of(&conn, 0),
            source_fingerprint("where N r i denotes the set")
        );
    }

    #[test]
    fn sync_reuses_each_cached_translation_once_for_duplicate_texts() {
        let (conn, _dir) = setup();
        let segments = segments_from("同文段。\n\n别的段。");
        sync_segments(&conn, 1, &segments).expect("sync");
        save_translation(&conn, 1, 0, "译文一", "m").expect("save");
        save_translation(&conn, 1, 1, "译文二", "m").expect("save");

        // 同文段落出现两次：旧译文只有一份，第二份待译；别的段照常命中。
        let duplicated = segments_from("同文段。\n\n同文段。\n\n别的段。");
        let pending = sync_segments(&conn, 1, &duplicated).expect("sync");
        assert_eq!(pending, vec![1]);
        assert_eq!(status_of(&conn, 0).1, "译文一");
        assert_eq!(status_of(&conn, 1).0, "pending");
        assert_eq!(status_of(&conn, 2).1, "译文二");
    }

    #[test]
    fn save_translation_rejects_empty_translations() {
        let (conn, _dir) = setup();
        let segments = segments_from("一段。\n\n二段。");
        sync_segments(&conn, 1, &segments).expect("sync");

        let error = save_translation(&conn, 1, 0, "", "m").expect_err("empty translation");
        assert_eq!(error, "译文为空，不能标记为成功。");
        let error = save_translation(&conn, 1, 1, " \r\n\t ", "m").expect_err("blank translation");
        assert_eq!(error, "译文为空，不能标记为成功。");

        let rows = list_segments(&conn, 1).expect("list");
        assert_eq!(
            rows.iter().map(|row| row.status.as_str()).collect::<Vec<_>>(),
            ["pending", "pending"]
        );
        assert!(rows.iter().all(|row| row.translated_text.is_empty()));
    }

    #[test]
    fn fingerprint_normalizes_whitespace_only() {
        assert_eq!(
            source_fingerprint("a  b\n\nc\t d"),
            source_fingerprint("a b c d")
        );
        assert_ne!(source_fingerprint("a b"), source_fingerprint("a c"));
    }

    #[test]
    fn failed_segments_are_retried_on_sync() {
        let (conn, _dir) = setup();
        let segments = segments_from("一。\n\n二。");
        sync_segments(&conn, 1, &segments).expect("sync");
        save_translation(&conn, 1, 0, "译文一", "m").expect("save");
        save_translation(&conn, 1, 1, "译文二", "m").expect("save");
        set_status(&conn, 1, 0, "failed").expect("fail");
        // 与已完成的段混在一起时：只有失败的那段重新排队。
        let pending = sync_segments(&conn, 1, &segments).expect("sync");
        assert_eq!(pending, vec![0]);
        // 从未翻译过的段（pending）照常排队。
        set_status(&conn, 1, 1, "pending").expect("reset");
        let pending = sync_segments(&conn, 1, &segments).expect("sync");
        assert_eq!(pending, vec![0, 1]);
    }

    #[test]
    fn interrupted_running_segments_reset_to_pending() {
        let (conn, _dir) = setup();
        let segments = segments_from("一。\n\n二。");
        sync_segments(&conn, 1, &segments).expect("sync");
        set_status(&conn, 1, 0, "running").expect("running");
        assert_eq!(reset_running(&conn, 1).expect("reset"), 1);
        assert_eq!(status_of(&conn, 0).0, "pending");
    }

    #[test]
    fn build_job_references_previous_segment_tail() {
        let segments = segments_from("First paragraph content here.\n\nSecond paragraph content.");
        let job = build_job(&segments, 1);
        assert!(job.prompt.contains("第 2 段 / 共 2 段"), "{}", job.prompt);
        assert!(
            job.prompt.contains("First paragraph content here."),
            "{}",
            job.prompt
        );
        assert!(job.prompt.contains("Second paragraph content."));
        let first = build_job(&segments, 0);
        assert!(first.prompt.contains("这是第一段"), "{}", first.prompt);
        // 常规的段：上段结尾整句写在上文说明里，注明不必翻译。
        assert!(
            job.prompt.contains("（上段结尾，仅供衔接参考，不必翻译：…First paragraph content here.）"),
            "{}",
            job.prompt
        );
    }

    #[test]
    fn build_job_keeps_the_previous_tail_away_from_continuations() {
        // 从句子中间起头的半句（被图表题隔开、接不上段的那种）：带上段结尾，模型会把它连着译一遍。
        let segments = segments_from(
            "Table 1: Accuracy on the three benchmarks\n\nwhere the best model is shown in bold for each row.",
        );
        assert_eq!(segments.len(), 2, "{segments:?}");
        let job = build_job(&segments, 1);
        assert!(
            job.prompt.contains("本段从上一段的句子中间接续：只译本段自己的文字"),
            "{}",
            job.prompt
        );
        assert!(!job.prompt.contains("Accuracy on the three benchmarks"), "{}", job.prompt);
        assert!(!job.prompt.contains("上段结尾"), "{}", job.prompt);
        assert!(job.prompt.contains("where the best model is shown in bold for each row."));
    }

    #[test]
    fn repair_job_asks_not_to_repeat_the_previous_segment() {
        let segments = segments_from("一。\n\n二段。");
        let job = build_repair_job(&segments, 1);
        assert!(job.prompt.contains("上一版译文把上一段的内容又译了一遍"), "{}", job.prompt);
        assert!(!job.prompt.contains("上段结尾，仅供衔接参考"), "{}", job.prompt);
        assert!(job.prompt.contains("二段。"));
        assert_eq!(job.index, 1);
    }

    #[test]
    fn leaks_are_judged_on_normalized_prefixes() {
        // 第 9 篇 33→34：上一段译文整段出现在下一段译文开头。
        assert!(leaks_previous(
            "Graph-based RAGs: Several Graph-based ap-",
            "基于图的 RAG：若干基于图的方",
            "proaches provide factual grounding to LLMs by retrieving a related subgraph.",
            "基于图的 RAG：若干基于图的方法通过在上下文窗口中检索相关子图，为 LLM 提供事实依据。"
        ));
        // 标点、空白、公式记号的差别不影响比较。
        assert!(leaks_previous(
            "where $N_r$",
            "其中 $N_r$ 表示",
            "i denotes the set of neighbors.",
            "其中 $N_r$ 表示邻居的集合。"
        ));
        // 不足 6 个字的短译文（「摘要」「见表 1」）各段开头相同很常见：不算。
        assert!(!leaks_previous(
            "Abstract",
            "摘要",
            "In this paper we propose",
            "摘要：本文提出了一种方法"
        ));
        // 重复出现在下一段中间而不是开头：不算。
        assert!(!leaks_previous(
            "Intro",
            "引言部分内容较多",
            "Body",
            "正文内容之后才是引言部分内容较多的说明"
        ));
        // 两段原文相同的（重复的短段各自成译）：不算。
        assert!(!leaks_previous("Same", "同样的短段落", "Same", "同样的短段落。"));
    }

    #[test]
    fn leaking_pairs_report_the_second_segment() {
        let (conn, _dir) = setup();
        let segments = segments_from(
            "Graph-based RAGs: Overview\n\nand the baselines are listed below in the table for reference.",
        );
        assert_eq!(segments.len(), 2, "{segments:?}");
        sync_segments(&conn, 1, &segments).expect("sync");
        save_translation(&conn, 1, 0, "基于图的 RAG：概览", "m").expect("save");
        save_translation(&conn, 1, 1, "基于图的 RAG：概览，基线列在下表。", "m").expect("save");
        assert_eq!(leaking_segment_indexes(&conn, 1).expect("leaks"), vec![1]);

        // 上一段没带着可用的译文：这一对不比。
        set_status(&conn, 1, 0, "failed").expect("fail");
        assert_eq!(leaking_segment_indexes(&conn, 1).expect("leaks"), Vec::<usize>::new());
        set_status(&conn, 1, 0, "done").expect("restore");

        // 译文不再重复：没有要重译的。
        save_translation(&conn, 1, 0, "概览。", "m").expect("save");
        assert_eq!(leaking_segment_indexes(&conn, 1).expect("leaks"), Vec::<usize>::new());
    }

    #[test]
    fn resync_plan_reports_segments_the_cached_split_lacks() {
        let (conn, _dir) = setup();
        // 旧缓存：两个半句各成一段，都译完了（切法改了之后它们会并成一段）。
        let old = segments_from("A first full sentence sits here.\n\nwhere the second half starts small and goes on.");
        assert_eq!(old.len(), 2, "{old:?}");
        sync_segments(&conn, 1, &old).expect("sync");
        save_translation(&conn, 1, 0, "第一句。", "m").expect("save");
        save_translation(&conn, 1, 1, "其中下半句从这里开始。", "m").expect("save");

        // 切法没变：全部对得上。
        let same = resync_plan(&conn, 1, &old).expect("plan");
        assert_eq!(
            same,
            ResyncPlan {
                cached: 2,
                unfinished: 0,
                pending: 0
            }
        );
        assert!(!same.needs_resync());

        // 切法变了：两个半句并成一段、后面又多出一段——缓存全译完了，却有两段对不上。
        let merged = vec![
            Segment {
                index: 0,
                text: "A first full sentence sits here. where the second half starts small and goes on.".to_string(),
            },
            Segment {
                index: 1,
                text: "A newly added paragraph.".to_string(),
            },
        ];
        let changed = resync_plan(&conn, 1, &merged).expect("plan");
        assert_eq!(
            changed,
            ResyncPlan {
                cached: 2,
                unfinished: 0,
                pending: 2
            }
        );
        assert!(changed.needs_resync());
        // 对账不写库：缓存原样。
        assert_eq!(list_segments(&conn, 1).expect("list").len(), 2);

        // 缓存里还有没译完的段：翻译按钮本来就亮着，走正常流程，不用对账来催。
        set_status(&conn, 1, 1, "failed").expect("fail");
        let unfinished = resync_plan(&conn, 1, &merged).expect("plan");
        assert_eq!(unfinished.unfinished, 1);
        assert!(!unfinished.needs_resync());

        // 还没有缓存：不算。
        let empty = resync_plan(&conn, 99, &merged).expect("plan");
        assert_eq!(empty, ResyncPlan { cached: 0, unfinished: 0, pending: 2 });
        assert!(!empty.needs_resync());
    }

    #[tokio::test]
    async fn translate_all_respects_the_concurrency_limit_and_reports_each_segment() {
        let server = MockServer::start(move |_| Scripted {
            // 每个响应都慢一点，让并发窗口可观测。
            delay_before: std::time::Duration::from_millis(120),
            ..Scripted::json(
                200,
                r#"{"choices":[{"message":{"role":"assistant","content":"译文"},"finish_reason":"stop"}]}"#,
            )
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "", "test-model");
        let jobs = (0..5)
            .map(|i| {
                build_job(
                    &segments_from("一段。\n\n二段。\n\n三段。\n\n四段。\n\n五段。"),
                    i,
                )
            })
            .collect::<Vec<_>>();

        let mut reported = Vec::new();
        translate_all(&endpoint, jobs, 2, false, |outcome| {
            reported.push((outcome.index, outcome.translated.is_ok()));
        })
        .await
        .expect("translate");

        assert_eq!(reported.len(), 5);
        assert!(reported.iter().all(|(_, ok)| *ok), "{reported:?}");
        // 并发被压在 2：峰值不能超过限制。
        assert!(
            server.peak_concurrency() <= 2,
            "peak = {}",
            server.peak_concurrency()
        );
        assert!(
            server.peak_concurrency() >= 2,
            "限制为 2 时应真正并发（peak = {}）",
            server.peak_concurrency()
        );
        // 5 段全部完成。
        assert_eq!(server.requests().len(), 5);
    }

    #[tokio::test]
    async fn cancelling_stops_dispatching_and_keeps_finished_segments() {
        let server = MockServer::start(move |_| Scripted {
            delay_before: std::time::Duration::from_millis(80),
            ..Scripted::json(
                200,
                r#"{"choices":[{"message":{"role":"assistant","content":"译文"},"finish_reason":"stop"}]}"#,
            )
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "", "test-model");
        let jobs = (0..6)
            .map(|i| {
                build_job(
                    &segments_from("一段。\n\n二段。\n\n三段。\n\n四段。\n\n五段。\n\n六段。"),
                    i,
                )
            })
            .collect::<Vec<_>>();
        let cancelled = Arc::new(AtomicBool::new(false));
        let trigger = Arc::clone(&cancelled);
        let mut finished = Vec::new();

        translate_all_with_events_cancellable(
            &endpoint,
            jobs,
            2,
            false,
            Arc::clone(&cancelled),
            |event| {
                if let SegmentEvent::Done(outcome) = event {
                    finished.push(outcome.index);
                    // 第一段一完成就喊停：后面排着的段不该再派出去。
                    trigger.store(true, Ordering::SeqCst);
                }
            },
        )
        .await
        .expect("cancelled translate is not an error");

        assert_eq!(finished.len(), 1, "{finished:?}");
        // 并发度 2：停手前最多只有两条请求上路，剩下四段没有发出去。
        assert!(server.requests().len() <= 2, "{}", server.requests().len());
    }

    #[tokio::test]
    async fn cancelling_interrupts_an_in_flight_request() {
        let server = MockServer::start(move |_| Scripted {
            delay_before: std::time::Duration::from_secs(2),
            ..Scripted::json(
                200,
                r#"{"choices":[{"message":{"role":"assistant","content":"译文"},"finish_reason":"stop"}]}"#,
            )
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "", "test-model");
        let jobs = (0..3)
            .map(|i| build_job(&segments_from("一段。\n\n二段。\n\n三段。"), i))
            .collect::<Vec<_>>();
        let cancelled = Arc::new(AtomicBool::new(false));
        let trigger = Arc::clone(&cancelled);
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            trigger.store(true, Ordering::SeqCst);
        });

        let started = std::time::Instant::now();
        translate_all_with_events_cancellable(
            &endpoint,
            jobs,
            2,
            false,
            Arc::clone(&cancelled),
            |_| {},
        )
        .await
        .expect("cancelled translate is not an error");

        // 请求本身要 2 秒；取消不能等它自己回来（100ms 轮询 + 掐断）。
        assert!(
            started.elapsed() < std::time::Duration::from_secs(1),
            "取消太慢：{:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn translate_all_failure_does_not_stop_other_segments() {
        let server = MockServer::start(move |request| {
            let body = request.json();
            let is_second = body["messages"][1]["content"]
                .as_str()
                .is_some_and(|text| text.contains("第 2 段"));
            if is_second {
                Scripted::json(500, r#"{"error":{"message":"boom"}}"#)
            } else {
                Scripted::json(
                    200,
                    r#"{"choices":[{"message":{"role":"assistant","content":"译文"},"finish_reason":"stop"}]}"#,
                )
            }
        });
        let endpoint = Endpoint::new(format!("{}/v1", server.base_url), "", "test-model");
        let jobs = (0..3)
            .map(|i| build_job(&segments_from("一段。\n\n二段。\n\n三段。"), i))
            .collect::<Vec<_>>();

        let mut outcomes = Vec::new();
        translate_all(&endpoint, jobs, 3, false, |outcome| outcomes.push(outcome))
            .await
            .expect("translate");

        assert_eq!(outcomes.len(), 3);
        let failed = outcomes
            .iter()
            .filter(|o| o.translated.is_err())
            .map(|o| o.index)
            .collect::<Vec<_>>();
        assert_eq!(failed, vec![1], "只有第 2 段失败");
        assert!(
            outcomes
                .iter()
                .filter(|o| o.index != 1)
                .all(|o| o.translated.is_ok())
        );
    }

    #[tokio::test]
    async fn segments_report_when_they_start_and_when_they_finish() {
        // 每个请求都要等一会儿：并发 2 时，第 3 段要等前两段里有一段完成才会派发。
        let server = MockServer::start(move |_| {
            let mut scripted = answer("译文");
            scripted.delay_before = std::time::Duration::from_millis(60);
            scripted
        });
        let endpoint = endpoint_of(&server);
        let jobs = (0..3)
            .map(|i| build_job(&segments_from("一段。\n\n二段。\n\n三段。"), i))
            .collect::<Vec<_>>();
        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = std::sync::Arc::clone(&events);

        translate_all_with_events(&endpoint, jobs, 2, true, |event| {
            let label = match &event {
                SegmentEvent::Started(index) => format!("start {index}"),
                SegmentEvent::Done(outcome) => format!("done {}", outcome.index),
            };
            sink.lock().expect("events lock").push(label);
        })
        .await
        .expect("translate");

        let events = events.lock().expect("events lock").clone();
        assert_eq!(events.len(), 6, "{events:?}");
        // 先派发并发度允许的两段；之后每完成一段，才派发下一段。
        assert_eq!(&events[..2], &["start 0", "start 1"], "{events:?}");
        assert!(events[2].starts_with("done "), "{events:?}");
        assert_eq!(events[3], "start 2", "{events:?}");
        assert!(
            events[4..].iter().all(|event| event.starts_with("done ")),
            "{events:?}"
        );
    }

    #[tokio::test]
    async fn translation_requests_can_skip_thinking() {
        let server = MockServer::start(move |_| {
            Scripted::json(
                200,
                r#"{"choices":[{"message":{"role":"assistant","content":"译文"},"finish_reason":"stop"}]}"#,
            )
        });
        let segments = segments_from("一段。\n\n二段。");
        let jobs = (0..2).map(|i| build_job(&segments, i)).collect::<Vec<_>>();

        translate_all(&endpoint_of(&server), jobs, 2, true, |_| {})
            .await
            .expect("translate");
        translate_one(&endpoint_of(&server), &segments, 0, true)
            .await
            .expect("translate one");

        // 整篇与单段重译的请求都带上「不思考」。
        assert_eq!(server.requests().len(), 3);
        for request in server.requests() {
            assert_eq!(
                request.json()["chat_template_kwargs"],
                serde_json::json!({ "enable_thinking": false })
            );
        }
    }

    /// mock 的正常应答，正文换成 `content`。
    fn answer(content: &'static str) -> Scripted {
        Scripted::json(
            200,
            &serde_json::json!({
                "choices": [{
                    "message": { "role": "assistant", "content": content },
                    "finish_reason": "stop"
                }]
            })
            .to_string(),
        )
    }

    /// 按 Splash 的写法关思考的端点（`chat_template_kwargs`）。
    fn endpoint_of(server: &MockServer) -> Endpoint {
        Endpoint::new(format!("{}/v1", server.base_url), "", "test-model")
            .with_thinking_style(crate::llm::ThinkingStyle::ChatTemplateKwargs)
    }

    /// 这条请求带没带「不思考」。
    fn is_thinking_off(request: &RecordedRequest) -> bool {
        request.json().get("chat_template_kwargs").is_some()
    }

    const HEADING: &str = "3. METHODOLOGY";
    /// 模型顺着标题往下写：编出一段原文里没有的英文正文（真实冒烟里出现过）。
    const RUNAWAY: &str = "3. 方法\n\nThe proposed model is named as the \"Deep Complex-valued Neural Network\" (DeepCVNN). The architecture of the DeepCVNN is shown in Fig. 2. The DeepCVNN consists of an input layer, several complex-valued hidden layers and an output layer.";
    /// 一条参考文献，原样吐回来就是没翻译。
    const REFERENCE: &str = "[5] Wenhan Xiong, Mo Yu, Shiyu Chang, Xiaoxiao Guo, and William Yang Wang, “One-shot relational learning for knowledge graphs,” arXiv preprint arXiv:1808.09040, 2018.";
    const REFERENCE_TRANSLATED: &str = "[5] Wenhan Xiong、Mo Yu、Shiyu Chang、Xiaoxiao Guo 与 William Yang Wang，「知识图谱的单次关系学习（One-shot relational learning for knowledge graphs）」，arXiv 预印本 arXiv:1808.09040，2018。";

    #[test]
    fn runaway_continuation_and_untranslated_prose_look_wrong() {
        assert!(looks_untranslated_or_runaway(HEADING, RUNAWAY));
        assert!(looks_untranslated_or_runaway(REFERENCE, REFERENCE));
    }

    #[test]
    fn formulas_tables_and_partly_translated_entries_look_fine() {
        for (source, translated) in [
            (
                "NELL MRR Hits@10 Hits@5 Hits@1",
                "NELL MRR Hits@10 Hits@5 Hits@1",
            ),
            (
                "GMatching [5] 0.176 0.294 0.233 0.113",
                "GMatching [5] 0.176 0.294 0.233 0.113",
            ),
            (
                "score = TransE( hq , r, tc)",
                "$$\\text{score} = \\text{TransE}(h_q, r, t_c)$$",
            ),
            (
                "3.2. Diffusion Processor",
                "3.2. 扩散处理器（Diffusion Processor）",
            ),
            (REFERENCE, REFERENCE_TRANSLATED),
            (
                "Knowledge Graphs have become fundamental infrastructure.",
                "知识图谱已成为基础性基础设施",
            ),
        ] {
            assert!(
                !looks_untranslated_or_runaway(source, translated),
                "{translated}"
            );
        }
    }

    #[tokio::test]
    async fn runaway_translation_is_retried_with_thinking() {
        let server = MockServer::start(move |request| {
            if is_thinking_off(request) {
                answer(RUNAWAY)
            } else {
                answer("3. 方法")
            }
        });
        let endpoint = endpoint_of(&server);
        let segments = segments_from("Introduction text.\n\n3. METHODOLOGY");
        assert_eq!(segments.len(), 2, "{segments:?}");

        let translated = translate_one(&endpoint, &segments, 1, true)
            .await
            .expect("translate one");

        assert_eq!(translated, "3. 方法");
        let requests = server.requests();
        assert_eq!(requests.len(), 2, "可疑的译文要重来一次");
        assert!(
            !is_thinking_off(&requests[1]),
            "重来时开着思考：模型想过一轮才不会顺着往下写"
        );
    }

    #[tokio::test]
    async fn untranslated_prose_is_retried_with_thinking() {
        let server = MockServer::start(move |request| {
            if is_thinking_off(request) {
                answer(REFERENCE)
            } else {
                answer(REFERENCE_TRANSLATED)
            }
        });
        let endpoint = endpoint_of(&server);
        let segments = segments_from(&format!("Introduction text.\n\n{REFERENCE}"));

        let translated = translate_one(&endpoint, &segments, 1, true)
            .await
            .expect("translate one");

        assert_eq!(translated, REFERENCE_TRANSLATED);
        assert_eq!(server.requests().len(), 2);
    }

    #[tokio::test]
    async fn clean_translation_is_asked_once() {
        let server = MockServer::start(move |_| answer("译文"));
        let endpoint = endpoint_of(&server);
        let segments = segments_from("First paragraph.\n\nSecond paragraph.");
        let jobs = (0..2).map(|i| build_job(&segments, i)).collect::<Vec<_>>();

        translate_all(&endpoint, jobs, 2, true, |_| {})
            .await
            .expect("translate");
        translate_one(&endpoint, &segments, 0, true)
            .await
            .expect("translate one");

        assert_eq!(server.requests().len(), 3, "正常的译文不该重来");
    }

    #[tokio::test]
    async fn no_retry_when_thinking_was_not_disabled() {
        let server = MockServer::start(move |_| answer(RUNAWAY));
        let endpoint = endpoint_of(&server);
        let segments = segments_from("Introduction text.\n\n3. METHODOLOGY");

        let translated = translate_one(&endpoint, &segments, 1, false)
            .await
            .expect("translate one");

        assert_eq!(translated, RUNAWAY);
        assert_eq!(
            server.requests().len(),
            1,
            "这次本来就是开着思考译的，无从重来"
        );
    }

    #[tokio::test]
    async fn whole_paper_retries_suspicious_segments_too() {
        let server = MockServer::start(move |request| {
            let body = request.json();
            let is_heading = body["messages"][1]["content"]
                .as_str()
                .is_some_and(|text| text.contains("第 2 段"));
            match (is_heading, is_thinking_off(request)) {
                (true, true) => answer(RUNAWAY),
                (true, false) => answer("3. 方法"),
                (false, _) => answer("译文"),
            }
        });
        let endpoint = endpoint_of(&server);
        let segments = segments_from("Introduction text.\n\n3. METHODOLOGY");
        let jobs = (0..2).map(|i| build_job(&segments, i)).collect::<Vec<_>>();

        let mut outcomes = Vec::new();
        translate_all(&endpoint, jobs, 2, true, |outcome| outcomes.push(outcome))
            .await
            .expect("translate");

        outcomes.sort_by_key(|outcome| outcome.index);
        let translated = outcomes
            .iter()
            .map(|outcome| outcome.translated.clone().expect("ok"))
            .collect::<Vec<_>>();
        assert_eq!(translated, ["译文", "3. 方法"]);
        // 标题那一段问了两次。
        assert_eq!(server.requests().len(), 3);
    }

    #[test]
    fn concurrency_setting_is_clamped() {
        assert_eq!(concurrency_from_setting(None), DEFAULT_CONCURRENCY);
        assert_eq!(concurrency_from_setting(Some("3")), 3);
        assert_eq!(concurrency_from_setting(Some("0")), DEFAULT_CONCURRENCY);
        assert_eq!(concurrency_from_setting(Some("99")), DEFAULT_CONCURRENCY);
        assert_eq!(concurrency_from_setting(Some("abc")), DEFAULT_CONCURRENCY);
        assert_eq!(concurrency_from_setting(Some(" 2 ")), 2);
    }
}
